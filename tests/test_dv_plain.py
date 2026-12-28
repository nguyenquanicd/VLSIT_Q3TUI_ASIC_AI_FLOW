"""The dv flow with the plain SystemVerilog testbench (flows/dv/plain/, the steps testplan, tb, simulate): fake LLM stages, fake tools (scripts standing in
for Verilator / Icarus / Yosys), no live LLM and no EDA tool."""

import contextlib
import json
import re
import sys
import textwrap
from pathlib import Path

import anyio
import pytest

from q3tui.llm import runtime
from q3tui.llm.runtime import StageResult
from q3tui.pipeline.base import StepFailed
from q3tui.pipeline.engine import Engine, EngineError
from q3tui.core.project import Project
from q3tui.flows.spec.lib import artifacts
from q3tui.flows.rtl.lib import rules_check, synth
from q3tui.flows.dv.plain import gen as tb_gen
from q3tui.flows.dv.plain import plan as tb_plan
from q3tui.flows.rtl.rtl.plan import RtlPlan, PlanModule, levels, plan_from_spec
from q3tui.flows.rtl.rtl.gen import VModuleResult
from q3tui.flows.dv.plain.plan import ReqFunctions, TbCase, TbExcluded, TbFinding, TbPlan, TbReview, TbUnitResult
from tests.fakes import FakeLLM
from tests.vlsit_fakes import register
from q3tui.steps import register_kind

register_kind("rtl_gen", "q3tui.flows.rtl.rtl.gen:RtlGenStep")

# -- fake tools -----------------------------------------------------------------------------------------------

LINT = '''
import sys
files = [l.strip() for l in open(sys.argv[1]) if l.strip()]
for f in files:
    text = open(f).read()
    if "LINT_WARN" in text:
        print(f"%Warning-UNUSED: {f}:3:1: Signal is not used: 'x'")
    if "LINT_ERR" in text:
        print(f"%Error: {f}:4:1: syntax error")
        sys.exit(1)
'''
SIM = '''
import glob, sys
files = []
for l in open(sys.argv[1]):
    l = l.strip()
    if l.startswith("+incdir+"):  # the test cases are `included from tb_top: look at them like the compiler does
        files += sorted(glob.glob(l[len("+incdir+"):] + "/tests/*.sv")) + glob.glob(l[len("+incdir+"):] + "/tb_coverage.svh")
    elif l and not l.startswith("+"):
        files.append(l)
for l in files:
    text = open(l).read()
    if "SYNTAX_ERR" in text:
        print(f"{l}:3: error: syntax error")
        sys.exit(1)
    if "RTL_ERR" in text:
        print(f"{l}:2: error: port i_x not found")
        sys.exit(1)
'''
SYNTH = '''
import re, sys
script = open(sys.argv[1]).read()
top = re.search(r"-top (\\w+)", script).group(1)
print("Yosys 0.58 (git sha1 abc)")
for f in re.findall(r"^read_verilog -sv (\\S+)", script, re.M):
    if "SYNTH_ERR" in open(f).read():
        print(f"ERROR: {f}:2: Unsupported construct")
        sys.exit(1)
print("   Number of cells:                 42")
print(f"   Chip area for module '\\\\{top}': 1234.5")
'''


@pytest.fixture(autouse=True)
def _no_host_tools(monkeypatch):
    """The tests never see this machine's own tools (/opt, /tools, $XYZ_HOME): what is installed where is the test's to say."""
    from q3tui.flows.dv.prepare import toolchain

    monkeypatch.setattr(toolchain, "_HOST", [])  # (the search's cache: nothing found)


@pytest.fixture
def tools_dir(tmp_path):
    d = tmp_path / "faketools"
    d.mkdir()
    (d / "lint.py").write_text(LINT)
    (d / "sim.py").write_text(SIM)
    (d / "synth.py").write_text(SYNTH)
    (d / "run.py").write_text(RUN)
    return d


RUN = """import sys
import os
tc, mode = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "pass")
if len(sys.argv) > 5:   # (the plusargs the run got after the role's own arguments: kept for the test to see)
    open(os.path.join(sys.argv[3], f"args_{tc}.txt"), "w").write(" ".join(sys.argv[5:]))
built = len(sys.argv) > 3 and os.path.isfile(os.path.join(sys.argv[3], "build/tb/programs/b.list"))
if mode != "nores":
    import glob
    src = glob.glob(os.path.join(sys.argv[3], "src/tb/tests", f"tc_{tc.split('-')[1]}_*.sv"))
    line = next((i for i, l in enumerate(open(src[0]), 1) if "`TC_CHECK" in l), 1) if src else 1
    print(f"TC_CHECKS {tc} n=1"); print(f"TC_HIT {tc} {src[0] if src else 'x.sv'}:{line} 1")
if mode == "nores":
    print("simulation ended")
elif mode == "noprog" and tc == "TC-002" and not built:   # (a VCS-style warning and the testbench's own message: the program was never built)
    print("Warning-[STASKW_CO] Cannot open file"); print("  The file 'build/tb/programs/b.list' could not be opened. No such file or directory")
    print(f"TC_DETAIL {tc} FAIL: build/tb/programs/b.list not found"); print(f"TC_RESULT {tc} FAIL")
elif mode == "stamp":   # (when each run started and ended: do they overlap)
    import time; t0 = time.time(); time.sleep(1.0)
    open(os.path.join(sys.argv[3], "stamps.txt"), "a").write(f"{tc} {t0} {time.time()}\\n"); print(f"TC_RESULT {tc} PASS")
elif mode == "slow" and tc == "TC-002":
    import time; time.sleep(30)
elif mode == "failslow":   # (TC-002 fails at once, TC-001 takes long)
    import time
    if tc == "TC-002":
        print(f"TC_DETAIL {tc} FAIL: still wrong"); print(f"TC_RESULT {tc} FAIL")
    else:
        time.sleep(30); print(f"TC_RESULT {tc} PASS")
elif mode == "mut":   # (a mutant: a test fails when the RTL it was compiled with carries the marker; sys.argv[4] is the workdir)
    fl = os.path.join(sys.argv[4], "filelist_tb_abs.f")
    rtl = [l.strip() for l in open(fl) if l.strip() and not l.startswith("+")] if os.path.isfile(fl) else []
    if any("MUT_CATCH" in open(f).read() for f in rtl if os.path.isfile(f)):
        print(f"TC_DETAIL {tc} FAIL: o_y wrong"); print(f"TC_RESULT {tc} FAIL")
    else:
        print(f"TC_RESULT {tc} PASS")
elif mode == "fail" or (mode == "failtc2" and tc == "TC-002"):
    print(f"TC_DETAIL {tc} FAIL: the checked value was wrong"); print(f"TC_RESULT {tc} FAIL")
else:
    cov = os.path.join(sys.argv[3], f"cov_{tc}.txt") if len(sys.argv) > 3 else ""   # (a test's functional coverage lines, set by the test)
    if cov and os.path.isfile(cov):
        print(open(cov).read().replace("<tc>", tc))
    print(f"TC_RESULT {tc} PASS")
"""


def tools_yaml(d: Path, synth_role=True, lint_role=True, run_mode="pass") -> str:
    py = sys.executable
    roles = [f"    run: {{cmd: '{py} {d}/run.py {{tc}} {run_mode} {{project}} {{workdir}}', parse: generic}}"]
    if lint_role:
        roles.append(f"    lint: {{cmd: '{py} {d}/lint.py {{filelist}} {{top}}', parse: verilator}}")
    roles.append(f"    sim: {{cmd: '{py} {d}/sim.py {{filelist}}', parse: iverilog}}")
    if synth_role:
        roles.append(f"    synth: {{cmd: '{py} {d}/synth.py {{script}}', parse: yosys}}")
    return "tools:\n  roles:\n" + "\n".join(roles) + "\n"


# -- the fake LLM's VLSIT stages -------------------------------------------------------------------------------

GOOD_RTL = """`default_nettype none
// Module : {name}
// REQ-IDs: {reqs}
module {name} #(
  parameter int unsigned PR_W = 8
) (
  input  logic            i_clk_core,
  input  logic            i_resetn_core,
  input  logic [PR_W-1:0] i_a,
  output logic [PR_W-1:0] o_y
);
  logic [PR_W-1:0] reg_q;
{insts}
  always_ff @(posedge i_clk_core or negedge i_resetn_core) begin : p_q
    if (!i_resetn_core) reg_q <= '0;
    else                reg_q <= i_a;
  end // {tags}
  assign o_y = reg_q;{extra}
endmodule
`default_nettype wire
"""


def _rtl_text(fake, name: str, bad: str | None) -> str:
    info = fake.vlsit_modules[name]
    insts = "".join(
        f"  {c} #(.PR_W(PR_W)) u_{c} (.i_clk_core(i_clk_core), .i_resetn_core(i_resetn_core), .i_a(i_a), .o_y());\n"
        for c in info["children"])
    extra = {"rule": "\n  initial begin end", "lint": "\n  // LINT_WARN", "synth": "\n  // SYNTH_ERR", None: ""}[bad]
    return GOOD_RTL.format(name=name, reqs=", ".join(info["reqs"]), insts=insts, tags=", ".join(info["reqs"]), extra=extra)


def _tc_text(path: Path, bad: bool) -> str:
    m = re.match(r"tc_(\d+)_(\w+)\.sv", path.name)
    tid, task = f"TC-{m.group(1)}", f"tc_{m.group(1)}_{m.group(2)}"
    cases = json.loads((path.parents[3] / "schemas/test_plan.json").read_text())["test_cases"]
    refs = next(c["req_ids"] for c in cases if c["tc_id"] == tid)
    return f"// {tid} | {', '.join(refs)}\ntask automatic {task}();\n  // FM1: q stuck\n  `TC_CHECK(dut_q === 1'b1, \"ok\")\n{'  SYNTAX_ERR' if bad else ''}endtask\n"


TB_TOP = """// tb_top
module tb_top;
  `include "tb_common.svh"
  `include "tb_tests.svh"
  initial begin
    `include "tb_run.svh"
    `TC_SUMMARY;
    $finish;
  end
endmodule
"""


@register
def vlsit_handler(fake, stage, emit):
    n = stage.name
    if not hasattr(fake, "vlsit_modules"):
        return None
    if n == "rtl_plan":
        fake.vlsit_plan_calls += 1
        return StageResult("", RtlPlan(top="top", modules=[
            PlanModule(name=k, description=k, req_ids=v["reqs"], instances=v["children"]) for k, v in fake.vlsit_modules.items()]), 0.0, 1, "s")
    if n.startswith("rtl_"):
        name = n[4:]
        bad = None
        if fake.vlsit_bad.get(name):
            bad_kind = fake.vlsit_bad[name][0]
            fake.vlsit_bad[name] = fake.vlsit_bad[name][1:] if len(fake.vlsit_bad[name]) > 1 else []
            bad = bad_kind
        if fake.vlsit_always_bad.get(name):
            bad = fake.vlsit_always_bad[name]
        stage.write_files[0].write_text(_rtl_text(fake, name, bad))
        return StageResult("", VModuleResult(summary=f"{name} done", requirements=fake.vlsit_modules[name]["reqs"],
                                             questions=fake.vlsit_questions.pop(name, [])), 0.01, 2, f"sess-{name}")
    if n == "dv_triage":
        fake.vlsit_triage_calls += 1
        if fake.vlsit_triage_verdicts is None:
            raise RuntimeError("no credentials")  # (the triage cannot run: the step reports the failure as it was)
        from q3tui.flows.dv.triage import DvTriage
        from q3tui.flows.rtl.lib.models import Verdict

        verdicts = fake.vlsit_triage_verdicts(stage) if callable(fake.vlsit_triage_verdicts) else fake.vlsit_triage_verdicts  # (a callable: per call, e.g. it runs the debug tools)
        built = [Verdict.model_construct(**{k: x for k, x in v.items() if k != "_unvalidated"}) if v.get("_unvalidated") else Verdict(**v) for v in verdicts]
        return StageResult("", DvTriage.model_construct(verdicts=built), 0.0, 1, "s")  # (`_unvalidated`: an answer that skipped validation)
    if n == "prepare_install":  # (`fake.vlsit_install`: tool → its recipe (steps, binary); a tool not in it gets no recipe)
        from q3tui.flows.rtl.lib.models import InstallPlan, ToolInstall

        fake.vlsit_install_prompts = [*getattr(fake, "vlsit_install_prompts", []), stage.prompt]
        asked = re.findall(r"^- `([^`]+)`", stage.prompt, re.M) or re.findall(r"^## `([^`]+)`", stage.prompt, re.M)
        rec = getattr(fake, "vlsit_install", {})
        return StageResult("", InstallPlan(tools=[ToolInstall(name=t, **rec.get(t, {"note": "fake: no recipe"})) for t in asked]), 0.0, 1, "s")
    if n == "prepare" or n.startswith("prepare_fix"):
        from q3tui.flows.rtl.lib.models import PrepareResult, TestInputs

        fake.vlsit_prepare_calls = getattr(fake, "vlsit_prepare_calls", 0) + 1
        bad = getattr(fake, "vlsit_prepare_bad", 0) > 0
        fake.vlsit_prepare_bad = max(0, getattr(fake, "vlsit_prepare_bad", 0) - 1)
        make = ("all:\n\tmkdir -p $(PROG_DIR)\n" if bad else
                "RV_CC ?= riscv64-unknown-elf-gcc\nSPIKE ?= spike\nall:\n\tmkdir -p $(PROG_DIR)\n\t$(RV_CC) -o $(PROG_DIR)/b.elf b.S\n"
                "\t$(SPIKE) $(PROG_DIR)/b.elf > $(PROG_DIR)/b.list\n")
        (stage.write_dirs[0] / "Makefile").write_text(make)
        (stage.write_dirs[0] / "b.S").write_text("_start: j _start\n")
        tests = getattr(fake, "vlsit_prepare_tests", [{"tc_id": "TC-002", "files": ["b.list"]}])
        tools = getattr(fake, "vlsit_prepare_tools", [{"name": "riscv64-unknown-elf-gcc", "var": "RV_CC", "purpose": "compiles b.S"}, {"name": "spike", "var": "SPIKE"}])
        return StageResult("", PrepareResult(prog_dir="build/tb/programs", tests=[TestInputs(**t) for t in tests], tools=tools), 0.0, 1, "s")
    if n == "tb_dvspec_coverage":  # (the coverage model: `fake.vlsit_coverage` — group name → its CovGroup dict, for the groups the prompt names)
        from q3tui.flows.dv.plain.coverage import CovGroup, CovModel

        fake.vlsit_coverage_prompts = [*getattr(fake, "vlsit_coverage_prompts", []), stage.prompt]
        want = re.findall(r"^## Group `(\w+)`", stage.prompt, re.M)
        have = getattr(fake, "vlsit_coverage", {})
        return StageResult("", CovModel(groups=[CovGroup.model_validate({**have[g], "name": g}) for g in want if g in have]), 0.0, 1, "s")
    if n in ("tb_dvspec", "tb_dvspec_update", "tb_dvspec_review"):
        # the DV spec: one section per call (and a strategy for each group named), an update / the review: the sections that change
        from q3tui.flows.dv.plain.dvspec import DvSection, DvSectionText, DvSpecText
        from q3tui.flows.dv.plain.plan import TbGroup

        fake.vlsit_dvspec_calls = getattr(fake, "vlsit_dvspec_calls", 0) + 1
        need = re.findall(r"^- `(\w+)`$", stage.prompt.split("Groups without a strategy")[-1], re.M) if "Groups without a strategy" in stage.prompt else []
        strat = [TbGroup(name=g, level="system", checker="spec values", method="directed", priority="high") for g in need]
        if n == "tb_dvspec":
            sid = re.search(r"Write section `(\w+)`", stage.prompt).group(1)
            return StageResult("", DvSectionText(body=f"{sid} of the fake", groups=strat), 0.0, 1, "s")
        if n == "tb_dvspec_review":
            return StageResult("", DvSpecText(), 0.0, 1, "s")
        ids = re.findall(r"^### `(\w+)`$", stage.prompt, re.M)
        return StageResult("", DvSpecText(sections=[DvSection(id=i, body=f"{i} updated") for i in ids[:1]], groups=strat), 0.0, 1, "s")
    if n in ("tb_plan", "tb_dvspec_groups") and stage.output_model is not None and stage.output_model.__name__ == "TbMatrix":
        # the matrix stage: one group with every requirement of the prompt; every cell n/a unless the test sets its own groups
        from q3tui.flows.dv.plain.plan import FUNCTION_KINDS, GROUP_KINDS, TbGroup, TbMatrix, TbNA

        fake.vlsit_tb_matrix_calls = getattr(fake, "vlsit_tb_matrix_calls", 0) + 1
        inv = getattr(fake, "vlsit_tb_inventory", [])
        inv = inv[0] if inv and isinstance(inv[0], list) else inv
        groups = getattr(fake, "vlsit_tb_groups", None)
        if groups is None:
            reqs = re.findall(r"^- (REQ-\S+) \[", stage.prompt, re.M)
            na = [TbNA(function=f, kind=k, reason="fake") for r in inv for f in r["functions"] for k in FUNCTION_KINDS]
            na += [TbNA(function="", kind=k, reason="fake") for k in GROUP_KINDS]
            groups = [TbGroup(name="main", title="all", req_ids=reqs, not_applicable=na)]
        else:
            groups = [TbGroup(**g) for g in groups]
        return StageResult("", TbMatrix(inventory=[ReqFunctions(**r) for r in inv], groups=groups,
                                        excluded=[TbExcluded(**e) for e in getattr(fake, "vlsit_tb_excluded", [])]), 0.0, 1, "s")
    if n == "tb_plan" or re.fullmatch(r"tb_plan_g\d+(_w\d+)?(_c\d+)?", n):
        fake.vlsit_tb_plan_calls += 1
        cases = fake.vlsit_tb_plans.pop(0) if len(fake.vlsit_tb_plans) > 1 else fake.vlsit_tb_plans[0]
        inv = getattr(fake, "vlsit_tb_inventory", [])
        inv = inv.pop(0) if inv and isinstance(inv[0], list) and len(inv) > 1 else (inv[0] if inv and isinstance(inv[0], list) else inv)
        from q3tui.flows.dv.plain.plan import TbGroupPlan, TbPlanPatch, TbRemoved

        if stage.output_model is TbGroupPlan:  # (a group's batch: its tests, new or resent)
            fake.vlsit_group_prompts = [*getattr(fake, "vlsit_group_prompts", []), stage.prompt]
            return StageResult("", TbGroupPlan(test_cases=[TbCase(**c) for c in cases],
                                               excluded=[TbExcluded(**e) for e in getattr(fake, "vlsit_tb_excluded", [])],
                                               coverage_unreachable=getattr(fake, "vlsit_cov_unreachable", [])), 0.0, 1, "s")

        if stage.output_model is TbPlanPatch:  # (an update: the fake re-sends its rows; the ones it no longer lists are removed)
            listed = {c.get("tc_id") for c in cases}
            prev = [m for m in re.findall(r"^- (TC-\d+) ", stage.prompt, re.M) if m not in listed]
            return StageResult("", TbPlanPatch(inventory=[ReqFunctions(**r) for r in inv], test_cases=[TbCase(**c) for c in cases],
                                               removed=[TbRemoved(tc_id=t) for t in prev],
                                               excluded=[TbExcluded(**e) for e in getattr(fake, "vlsit_tb_excluded", [])]), 0.0, 1, "s")
        return StageResult("", TbPlan(inventory=[ReqFunctions(**r) for r in inv], test_cases=[TbCase(**c) for c in cases],
                                      excluded=[TbExcluded(**e) for e in getattr(fake, "vlsit_tb_excluded", [])]), 0.0, 1, "s")
    if n.startswith(("tb_plan_questions", "tb_dvspec_questions")):
        from q3tui.flows.dv.plain.plan import QuestionSweep
        from q3tui.steps.common import Question

        rounds = getattr(fake, "vlsit_qa", [])
        out = rounds.pop(0) if rounds else []
        return StageResult("", QuestionSweep(questions=[Question(id="", blocking=False, default_assumption=q.get("default", ""), question=q["q"])
                                                        for q in out]), 0.0, 1, "s")
    if n.startswith("tb_plan_verify_"):  # (strict planning: a verifier vote; `vlsit_verdicts`: per call, the row ids it flags)
        from q3tui.flows.dv.plain.rigor import RowVerdict, TbVerdict

        flags = getattr(fake, "vlsit_verdicts", [])
        bad = flags.pop(0) if flags else set()
        ids = re.findall(r"^  - (c\d+) ", stage.prompt, re.M)
        return StageResult("", TbVerdict(rows=[RowVerdict(id=i, supported=i not in bad, can_fail=True, complete=True,
                                                          problem="the spec says otherwise" if i in bad else "") for i in ids]), 0.0, 1, "s")
    if n.startswith("tb_plan_review"):
        fake.vlsit_plan_review_calls = getattr(fake, "vlsit_plan_review_calls", 0) + 1
        found = getattr(fake, "vlsit_plan_review_findings", [])
        out = found.pop(0) if len(found) > 1 else (found[0] if found else [])
        return StageResult("", TbReview(findings=[TbFinding(**f) for f in out]), 0.0, 1, "s")
    if n in ("tb_top", "tb_top_fix"):
        top = next(d for d in stage.write_dirs if d.name == "tb_top.sv")  # (the environment writer: tb_top.sv and src/tb/env/)
        top.write_text(TB_TOP if not fake.vlsit_top_bad else "module tb_top; endmodule\n")
        if getattr(fake, "vlsit_env", None) is not None:  # (a component file of the environment: src/tb/env/<name>.svh)
            env = next(d for d in stage.write_dirs if d.name == "env")
            env.mkdir(parents=True, exist_ok=True)
            (env / "host_driver.svh").write_text("// host driver\ntask automatic host_write(input int a, input int d);\n  // drives the bus\nendtask\n")
            if fake.vlsit_env == "included":
                top.write_text(TB_TOP.replace('  `include "tb_tests.svh"', '  `include "env/host_driver.svh"\n  `include "tb_tests.svh"'))
        if n == "tb_top_fix" or fake.vlsit_top_bad:
            fake.vlsit_top_bad = max(0, fake.vlsit_top_bad - 1) if n == "tb_top" else fake.vlsit_top_bad
        if n == "tb_top_fix":
            top.write_text(TB_TOP if getattr(fake, "vlsit_env", None) is None else
                           TB_TOP.replace('  `include "tb_tests.svh"', '  `include "env/host_driver.svh"\n  `include "tb_tests.svh"'))
        if getattr(fake, "vlsit_cov_sample", True):  # (the coverage groups its prompt names: sampled from the top, like a monitor would)
            groups = sorted(set(re.findall(r"\bcov_(\w+?)_h\.sample\(", stage.prompt)))
            if groups:
                top.write_text(top.read_text().replace('  `include "tb_tests.svh"', "".join(f"  initial cov_{g}_h.sample({getattr(fake, 'vlsit_cov_value', 'seen_v')});\n" for g in groups)
                                                       + '  `include "tb_tests.svh"'))
        return StageResult("", TbUnitResult(summary="top"), 0.0, 1, "s")
    if n == "dv_mutants":
        from q3tui.flows.dv.plain.mutation import Mutant, MutantPlan

        fake.vlsit_mutant_calls = getattr(fake, "vlsit_mutant_calls", 0) + 1
        ms = getattr(fake, "vlsit_mutants", [])
        return StageResult("", MutantPlan(mutants=[Mutant(**m) for m in ms]), 0.0, 1, "s")
    if n == "dv_mutant_review":
        from q3tui.flows.dv.plain.mutation import SurvivorReview, SurvivorVerdict

        fake.vlsit_survivor_calls = getattr(fake, "vlsit_survivor_calls", 0) + 1
        return StageResult("", SurvivorReview(verdicts=[SurvivorVerdict(**v) for v in getattr(fake, "vlsit_survivors", [])]), 0.0, 1, "s")
    if n.startswith("tb_upd_"):  # (an update: an Edit of the file as it is, not a new one)
        fake.vlsit_upd_prompts = [*getattr(fake, "vlsit_upd_prompts", []), stage.prompt]
        for p in [f for f in stage.write_files if f.name != "NOTES.md"]:
            p.write_text(_tc_text(p, False).splitlines()[0] + "\n" + p.read_text().partition("\n")[2] + "// updated\n")
        return StageResult("", TbUnitResult(summary="updated"), 0.0, 1, "s")
    if n.startswith(("tb_review_", "tb_qa_")):
        from q3tui.flows.dv.plain.plan import TcFinding, TcReview

        fake.vlsit_review_calls = getattr(fake, "vlsit_review_calls", 0) + 1
        found = getattr(fake, "vlsit_review_findings", [])
        out = found.pop(0) if len(found) > 1 else (found[0] if found else [])
        return StageResult("", TcReview(findings=[TcFinding(**{k: v for k, v in f.items() if k != "severity"},
                                                            bug_passes=f.get("severity") == "must") for f in out]), 0.0, 1, "s")
    if n.startswith("tb_"):  # tb_g<k>, tb_fix_<stem>, tb_fix_g<k>
        for p in [f for f in stage.write_files if f.name != "NOTES.md"]:  # (a role session adds its notes file)
            bad = fake.vlsit_tc_bad.get(p.name, 0) > 0 and not n.startswith("tb_fix")
            if bad or fake.vlsit_tc_always_bad.get(p.name):
                fake.vlsit_tc_bad[p.name] = fake.vlsit_tc_bad.get(p.name, 1) - 1
            p.write_text(_tc_text(p, bad or bool(fake.vlsit_tc_always_bad.get(p.name))))
        return StageResult("", TbUnitResult(summary="tcs"), 0.0, 1, "s")
    return None


MODULES = {
    "leaf_a": {"reqs": ["REQ-001"], "children": []},
    "leaf_b": {"reqs": ["REQ-002"], "children": []},
    "top": {"reqs": ["REQ-003"], "children": ["leaf_a", "leaf_b"]},
}
REQS = {"REQ-001": "a is registered", "REQ-002": "b is registered", "REQ-003": "top ties them"}

FLOW = """name: t
steps:
  - {id: rtl, kind: rtl_gen, options: {rules: [rtl_rule.md]}}
  - {id: testplan, kind: dv_testplan, gate: auto, deps: []}
  - {id: tb, kind: dv_tb, gate: auto, deps: [rtl, testplan]}
  - {id: simulate, kind: dv_simulate, gate: auto, deps: [tb]}
"""


def spec_json(with_modules=True, reqs=None, hints=None):
    reqs = reqs or REQS
    d = {"metadata": {"ip_name": "demo", "spec_revision": "0.1", "phase": 1, "gate_status": "approved", "top_module": "top"},
         "requirements": [{"req_id": r, "text": t, "category": "functional", "ambiguity_score": 0.1,
                           **({"sva_hint": hints[r]} if hints and r in hints else {})} for r, t in reqs.items()],
         "parameters": []}
    if with_modules:
        d["modules"] = [{"name": k, "description": f"the {k}", "req_ids": v["reqs"], "instances": v["children"]} for k, v in MODULES.items()]
    return d


def config_json(**params):
    return {"metadata": {"ip_name": "demo", "spec_revision": "0.1", "phase": 2, "gate_status": "approved", "gate_2_approved": True},
            "parameters": {k: {"value": str(v), "default": str(v), "type": "int", "changed_from_default": False, "confirmed_by_user": True}
                           for k, v in (params or {"PR_W": 8}).items()}}


@pytest.fixture
def llm(monkeypatch):
    fake = FakeLLM()
    fake.vlsit_modules = {k: dict(v) for k, v in MODULES.items()}
    fake.vlsit_bad = {}
    fake.vlsit_always_bad = {}
    fake.vlsit_questions = {}
    fake.vlsit_plan_calls = 0
    fake.vlsit_tb_plan_calls = 0
    fake.vlsit_triage_calls = 0
    fake.vlsit_triage_verdicts = None
    fake.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "description": "a", "req_ids": ["REQ-001", "REQ-003"]},
                            {"tc_id": "TC-002", "name": "b_reg", "description": "b", "req_ids": ["REQ-002"]}]]
    fake.vlsit_top_bad = 0
    fake.vlsit_tc_bad = {}
    fake.vlsit_tc_always_bad = {}
    monkeypatch.setattr(runtime, "run_stage", fake)
    return fake


def make_engine(tmp_path, tools_dir, extra_cfg="", synth_role=True, lint_role=True, spec=None, config=None, run_mode="pass") -> Engine:
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: t}\n" + tools_yaml(tools_dir, synth_role, lint_role, run_mode) + extra_cfg)
    (tmp_path / "flows").mkdir(exist_ok=True)
    (tmp_path / "flows" / "t.yaml").write_text(FLOW)
    (tmp_path / "spec").mkdir(exist_ok=True)
    (tmp_path / "spec" / "spec.md").write_text("# demo spec\n")
    project = Project.open(tmp_path)
    artifacts.write(project, "structured_spec.json", spec or spec_json(), check=False)
    artifacts.write(project, "final_config.json", config or config_json(), check=False)
    return Engine(project)


def run_step(engine, name, **kw):
    return anyio.run(lambda: engine.run_step(engine.by_name[name], **kw))


def run_tb(engine, **kw):
    """The testbench of the plain_sv backend: its test plan (step testplan), then the testbench."""
    run_step(engine, "testplan", **kw)
    return run_step(engine, "tb", **kw)


def calls(llm, prefix):
    return [c for c in llm.calls if c.name.startswith(prefix)]


# -- rules ----------------------------------------------------------------------------------------------------

# -- rtl step ----------------------------------------------------------------------------------------------------

# -- tb step ------------------------------------------------------------------------------------------------------------

def with_rtl(tmp_path, eng, llm):
    run_step(eng, "rtl")


def test_tb_happy_path(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    tb = tmp_path / "src" / "tb"
    assert sorted(p.name for p in (tb / "tests").glob("*.sv")) == ["tc_001_a_reg.sv", "tc_002_b_reg.sv"]
    assert "`define TC_CHECK" in (tb / "tb_common.svh").read_text()
    assert (tb / "tb_tests.svh").read_text().count("`include") == 2
    run = (tb / "tb_run.svh").read_text()
    assert 'tc_id_s = "TC-001"; tc_fail_f = 0;\ntc_001_a_reg();\n`TC_REPORT\nend' in run and "$value$plusargs" in run
    fl = (tb / "filelist.f").read_text().split("\n")
    assert not [x for x in fl if "tests/tc_" in x] and "src/tb/tb_top.sv" in fl  # the test cases are included by tb_top, never sources
    assert fl.index("src/rtl/leaf_a.sv") < fl.index("+incdir+src/tb") < fl.index("src/tb/tb_top.sv")
    assert (tb / "run.sh").is_file()
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert artifacts.validate("selected_testplan.json", plan) == []
    assert plan["coverage"]["coverage_pct"] == 100.0 and plan["compile_check"]["status"] == "pass"
    assert plan["metadata"]["gate_4_approved"] is False and plan["result_format"] == "TC_RESULT <tc_id> PASS|FAIL"
    assert [t["compile_status"] for t in plan["test_cases"]] == ["pass", "pass"]
    # independence: spec + requirements only
    c = [c for c in llm.calls if c.name == "tb_plan"][0]
    rtl, sva = tmp_path / "src" / "rtl", tmp_path / "src" / "sva"
    assert rtl in c.deny_dirs and sva in c.deny_dirs and c.builtin_tools == ["Read", "Grep", "Glob"]
    g = calls(llm, "tb_g1")[0]
    assert rtl in g.deny_dirs and g.write_files == [tb / "tests" / "tc_001_a_reg.sv", tb / "tests" / "tc_002_b_reg.sv"]
    assert "REQ-001: a is registered" in g.prompt
    # Gate 4 (auto): approving records it in the artifact
    eng.approve("tb")
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert plan["metadata"]["gate_4_approved"] is True and plan["metadata"]["gate_4_at"]
    assert eng.evaluate(eng.by_name["tb"]).edited == []


def test_tb_conditional_test_cases_follow_the_configuration(tmp_path, tools_dir, llm):
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001", "REQ-003"]},
                           {"tc_id": "TC-002", "name": "m_ext", "req_ids": ["REQ-002"], "conditional_param": "PR_M_EXT_EN"}]]
    eng = make_engine(tmp_path, tools_dir, config=config_json(PR_W=8, PR_M_EXT_EN=0))
    run_tb(eng)
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert [(t["tc_id"], t["selected"]) for t in plan["test_cases"]] == [("TC-001", True), ("TC-002", False)]
    assert not (tmp_path / "src/tb/tests/tc_002_m_ext.sv").exists()
    assert plan["coverage"]["uncovered_req_ids"] == ["REQ-002"]      # never silent
    assert plan["compile_check"]["status"] == "skipped"              # (no RTL was written in this test)


def test_tb_uncovered_requirement_asks_again_then_blocks(tmp_path, tools_dir, llm):
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001"]}]]
    eng = make_engine(tmp_path, tools_dir)
    run_tb(eng)
    assert llm.vlsit_tb_plan_calls == 2 and "REQ-002: no test case covers it" in [c for c in llm.calls if c.name == "tb_plan_g1"][1].prompt
    qs = eng.by_name["testplan"].question_list(eng)
    assert len(qs) == 1 and qs[0]["blocking"] and "REQ-002, REQ-003" in qs[0]["question"] and eng.by_name["tb"].question_list(eng) == []
    # once answered, it is not asked again for the same requirements
    eng.answer(qs[0]["id"], "accept: SVA only")
    run_tb(eng)
    assert [q["status"] for q in eng.questions() if q["step"] == "testplan"] == ["answered"]
    # static / assumption requirements are not simulation coverage
    (tmp_path / "x").mkdir()
    eng2 = make_engine(tmp_path / "x", tools_dir, spec=spec_json(hints={"REQ-002": "static", "REQ-003": "assume"}))
    run_tb(eng2)
    assert [q for q in eng2.by_name["testplan"].question_list(eng2)] == []


def test_tb_compile_error_in_a_test_case_is_fixed(tmp_path, tools_dir, llm):
    llm.vlsit_tc_bad = {"tc_002_b_reg.sv": 1}
    eng = make_engine(tmp_path, tools_dir)
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    fix = calls(llm, "tb_fix_tc_002_b_reg")
    assert len(fix) == 1 and "syntax error" in fix[0].prompt and "SYNTAX_ERR" in fix[0].prompt
    assert fix[0].write_files == [tmp_path / "src/tb/tests/tc_002_b_reg.sv"]
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert plan["compile_check"]["status"] == "pass" and eng.by_name["tb"].question_list(eng) == []


def test_tb_persistent_compile_error_blocks_with_a_question(tmp_path, tools_dir, llm):
    llm.vlsit_tc_always_bad = {"tc_001_a_reg.sv": 1}
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {max_fix_attempts: 1}\n")
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert plan["compile_check"]["status"] == "fail" and plan["test_cases"][0]["compile_status"] == "fail"
    qs = eng.by_name["tb"].question_list(eng)
    assert len(qs) == 1 and qs[0]["blocking"] and "not compile" in qs[0]["question"]
    assert "not the RTL" in qs[0]["question"] and "Which side is wrong" not in qs[0]["question"]  # (a test case file: never the RTL's fault)
    assert eng.state.gates["tb"].for_questions or eng.state.gates["tb"].status == "open"   # the auto gate waits for the answer


def test_each_broken_file_gets_its_own_fix_budget_when_the_compiler_stops_at_the_first_error(tmp_path, tools_dir, llm):
    # rv32iv: the compiler showed one broken file per round; 3 rounds went to two files and the third was left as a question
    llm.vlsit_tc_bad = {"tc_001_a_reg.sv": 1, "tc_002_b_reg.sv": 1}
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {max_fix_attempts: 1}\n")
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    assert len(calls(llm, "tb_fix_tc_001_a_reg")) == 1 and len(calls(llm, "tb_fix_tc_002_b_reg")) == 1
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert plan["compile_check"]["status"] == "pass" and eng.by_name["tb"].question_list(eng) == []


def test_tb_error_inside_the_rtl_is_not_fixed_by_the_testbench(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    with_rtl(tmp_path, eng, llm)
    f = tmp_path / "src/rtl/leaf_a.sv"
    f.write_text(f.read_text() + "// RTL_ERR\n")
    n = len(llm.calls)
    run_tb(eng)
    assert not [c for c in llm.calls[n:] if c.name.startswith("tb_fix")]
    qs = eng.by_name["tb"].question_list(eng)
    assert qs and "leaf_a.sv" in qs[0]["question"]


def test_tb_top_contract_is_enforced(tmp_path, tools_dir, llm):
    llm.vlsit_top_bad = 1
    eng = make_engine(tmp_path, tools_dir)
    run_tb(eng)
    assert len(calls(llm, "tb_top_fix")) == 1 and "tb_tests.svh" in calls(llm, "tb_top_fix")[0].prompt
    assert tb_gen.top_problems((tmp_path / "src/tb/tb_top.sv").read_text()) == []


def test_tb_updates_only_what_changed(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    run_tb(eng)
    n = len(llm.calls)
    run_tb(eng)
    assert len(llm.calls) == n                                      # nothing changed
    eng.request_change("tb", "[tb:TC-002] also check the reset value")
    run_tb(eng)
    new = llm.calls[n:]
    # (the file exists: updated, never written again — a small session with what changed and the file, then reviewed)
    assert [c.name for c in new] == ["tb_upd_g1", "tb_review_g1"] and new[0].write_files == [tmp_path / "src/tb/tests/tc_002_b_reg.sv"]
    assert "tc_002_b_reg.sv" in new[1].prompt and "tc_001" not in new[1].prompt  # (the review reads only what was updated)
    assert "change request: also check the reset value" in new[0].prompt and "File hiện tại" in new[0].prompt
    assert not new[1].resume  # (outside team mode the reviewer is a fresh session)
    # a removed test case: its file goes (backed up)
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"]}]]
    eng.request_change("testplan", "merge the tests")  # (the plan is the testplan step's: tb then rewrites what changed)
    run_tb(eng)
    assert not (tmp_path / "src/tb/tests/tc_002_b_reg.sv").exists() and (tmp_path / "src/tb/tests/tc_001_a_reg.sv").exists()
    assert json.loads((tmp_path / "schemas/selected_testplan.json").read_text())["coverage"]["coverage_pct"] == 100.0


# -- a tool that fails by itself is not the design's fault (real run: `vcs -lint=all` made every lint exit 2 with no
#    diagnostic; the step spent ~$2.7 of fix rounds rewriting correct RTL) ----------------------------------------------

def test_a_compile_that_fails_without_an_error_line_is_the_tools_problem(tmp_path, tools_dir, llm):
    from q3tui.pipeline.base import StepFailed

    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "rtl")
    (tools_dir / "sim.py").write_text("import sys\nprint('Make exited with status 2')\nsys.exit(2)\n")
    with pytest.raises(StepFailed) as exc:
        with_rtl(tmp_path, eng, llm)
        run_tb(eng)
    assert "`sim` tool exited with rc=2" in str(exc.value)
    assert not [c for c in llm.calls if c.name.startswith("tb_fix")]



# -- the test plan is a step of its own ---------------------------------------------------------------------------------------

def test_the_dv_flow_has_the_testplan_step_with_a_human_gate():
    from q3tui import flows

    flow = flows.load_flow("dv")
    assert [s.id for s in flow.steps] == ["spec", "parse", "config", "dvspec", "testplan", "tb", "prepare", "simulate", "signoff"] and flows.validate(flow) == []
    assert flow.spec("dvspec").kind == "dv_spec" and flow.spec("dvspec").deps == ["config"] and flow.spec("dvspec").gate == "human"
    assert flow.spec("testplan").kind == "dv_testplan" and flow.spec("testplan").deps == ["dvspec"] and flow.spec("testplan").gate == "human"
    assert flow.gap_targets.get("dv_gap") == "dvspec" and "dvspec" in flow.sees["testplan"] and "dvspec" in flow.sees["tb"]
    assert flow.spec("tb").deps == ["testplan"]
    assert flow.spec("signoff").kind == "dv_signoff" and flow.spec("signoff").deps == ["simulate"] and flow.spec("signoff").gate == "human"


def test_tb_waits_for_the_test_plan_and_rewrites_only_what_the_plan_changed(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    assert "test plan is needed first" in eng.by_name["tb"].missing_input(eng)
    run_tb(eng)
    assert eng.by_name["tb"].missing_input(eng) is None
    n = len(llm.calls)
    # a plan that changes one test case: tb sees the changed input and rewrites that test case only
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001"]},
                           {"tc_id": "TC-002", "name": "b_reg", "req_ids": ["REQ-002", "REQ-003"], "description": "b and top, together"}]]
    eng.request_change("testplan", "check REQ-003 in the b test")
    run_tb(eng)
    new = [c.name for c in llm.calls[n:]]
    assert "tb_plan" in new and [c for c in new if c.startswith(("tb_g", "tb_upd"))] == ["tb_upd_g1"]  # (the changed test is updated, not rewritten)
    assert (tmp_path / "src/tb/tests/tc_001_a_reg.sv").is_file() and (tmp_path / "src/tb/tests/tc_002_b_reg.sv").is_file()


# -- the kind of testbench ---------------------------------------------------------------------------------------------------------------------

def test_the_testbench_kind_follows_the_option_and_the_vip():
    from q3tui.flows.dv import uvm

    assert uvm.testbench_kind({}) == "plain" and uvm.testbench_kind(None) == "plain"  # (auto: no VIP, any IP)
    assert uvm.testbench_kind({"vip_path": "vip/axi"}) == "uvm" and uvm.testbench_kind({"uvm_vip": {"vip": {"path": "v"}}}) == "uvm"
    assert uvm.testbench_kind({"testbench": "plain", "vip_path": "vip/axi"}) == "plain" and uvm.testbench_kind({"testbench": "uvm"}) == "uvm"
    with pytest.raises(uvm.OptionsError, match="testbench"):
        uvm.testbench_kind({"testbench": "vmm"})


# -- the simulate step: every test case runs, the status comes from its log ----------------------------------------------------------------------------------

def run_all(eng):
    with_rtl_and = eng
    run_step(eng, "rtl")
    run_tb(eng)


def test_simulate_runs_every_test_case_and_reads_the_status_from_the_log(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    sim = eng.by_name["simulate"]
    assert "testbench is not built yet" in sim.missing_input(eng)
    run_all(eng)
    assert sim.missing_input(eng) is None
    run_step(eng, "simulate")
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert [(e["name"], e["kind"], e["status"]) for e in ev] == [("TC-001", "run", "PASS"), ("TC-002", "run", "PASS")]
    assert all(e["log"].endswith(f"run_{e['name']}.log") for e in ev)
    md = (tmp_path / "reports" / "dv_test_results.md").read_text()
    assert "| TC-001 | `a_reg` | REQ-001, REQ-003 | PASS |" in md and "| TC-002 | `b_reg` | REQ-002 | PASS |" in md
    assert eng.evaluate(sim).status == "done"


@pytest.mark.parametrize("mode,why", [("failtc2", "the checked value was wrong"), ("nores", "no TC_RESULT line for TC-001")])
def test_a_test_case_that_fails_or_prints_no_result_is_a_fail_never_a_pass(tmp_path, tools_dir, llm, mode, why):
    eng = make_engine(tmp_path, tools_dir, run_mode=mode)
    run_all(eng)
    with pytest.raises(StepFailed, match="did not pass") as exc:
        run_step(eng, "simulate")
    assert why in str(exc.value) and "never a reason to change it" in str(exc.value)
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert "FAIL" in {e["status"] for e in ev} and any(e["status"] == "PASS" for e in ev) == (mode == "failtc2")


def test_a_test_whose_input_files_are_not_in_the_project_is_blocked_not_triaged(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir, run_mode="noprog")
    run_all(eng)
    run_step(eng, "simulate")                                               # blocked alone: the step is done, with a warning
    ev = {e["name"]: e for e in json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]}
    assert ev["TC-001"]["status"] == "PASS" and ev["TC-002"]["status"] == "BLOCKED" and "build/tb/programs/b.list" in ev["TC-002"]["note"]
    assert not [c for c in llm.calls if c.name == "dv_triage"] and not eng.state.feedback.get("tb")   # nothing handed back to the testbench
    assert "| TC-002 | `b_reg` | REQ-002 | BLOCKED |" in (tmp_path / "reports" / "dv_test_results.md").read_text()


def test_a_failing_test_whose_files_prepare_has_not_built_is_blocked_on_them(tmp_path):
    """rv32iv: no RISC-V toolchain, the system tests stopped on "a required plusarg is missing" (no file named in the log), went to the triage and
    came back as a question; the manifest said `not built` all along."""
    from types import SimpleNamespace
    from q3tui.flows.dv.plain.simulate import unbuilt_inputs

    (tmp_path / "sw_manifest.json").write_text(json.dumps({"tests": [
        {"tc_id": "TC-049", "files": ["imem.hex", "golden.txt"], "status": "not built", "missing": []},
        {"tc_id": "TC-050", "files": ["imem.hex"], "status": "missing", "missing": ["imem.hex"]},
        {"tc_id": "TC-051", "files": ["imem.hex"], "status": "ready", "missing": []},
        {"tc_id": "TC-052", "files": [], "external": ["data.bin"], "status": "external", "missing": []}]}))
    assert unbuilt_inputs(SimpleNamespace(schemas_dir=tmp_path)) == {"TC-049": ["imem.hex", "golden.txt"], "TC-050": ["imem.hex"]}
    assert unbuilt_inputs(SimpleNamespace(schemas_dir=tmp_path / "none")) == {}


def test_missing_inputs_are_files_that_exist_nowhere_in_the_project(tmp_path):
    from q3tui.flows.dv.plain.simulate import missing_inputs

    (tmp_path / "src/tb").mkdir(parents=True)
    (tmp_path / "src/tb/filelist.f").write_text("")
    log = ("The file '../src/tb/filelist.f' could not be opened.\n"                 # probed at a wrong relative path, but the file is there
           "The file 'build/tb/programs/a.list' could not be opened.\nTC_DETAIL TC-1 FAIL: ../build/tb/programs/a.list not found\n"
           "TC_DETAIL TC-1 FAIL: missing golden export (per stem .image.hex/.act1.hex/.logits.hex)\nTC_DETAIL TC-1 FAIL: read a.list: value 3, expected 4\n")
    assert missing_inputs(log, tmp_path) == ["../build/tb/programs/a.list"]   # (a list of suffixes is not a file)
    probed = ("Warning-[STASKW_CO] Cannot open file\n  The file 'build/tb/programs/p.xskip' could not be opened. No such file or directory\n"
              "TC_DETAIL TC-1 FAIL: x5 = 3, expected 4\n")
    assert missing_inputs(probed, tmp_path) == []                            # an optional file the test went on without is not why it failed
    assert missing_inputs("The file 'build/tb/programs/p.imem.hex' could not be opened.\n", tmp_path) == ["build/tb/programs/p.imem.hex"]  # (no TC_DETAIL: any line)


@pytest.mark.parametrize("jobs", [1, 2])
def test_the_simulations_run_in_parallel_up_to_sim_parallel_and_the_results_keep_the_plan_order(tmp_path, tools_dir, llm, jobs):
    eng = make_engine(tmp_path, tools_dir, run_mode="stamp", extra_cfg=f"tb: {{sim_parallel: {jobs}}}\n")
    run_all(eng)
    run_step(eng, "simulate")
    (a, a0, a1), (b, b0, b1) = sorted((t, float(x), float(y)) for t, x, y in (l.split() for l in (tmp_path / "stamps.txt").read_text().splitlines()))
    assert (max(a0, b0) < min(a1, b1)) == (jobs == 2)                        # overlapping only when two may run at once
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert [e["name"] for e in ev if e["kind"] == "run"] == ["TC-001", "TC-002"] and all(e["status"] == "PASS" for e in ev if e["kind"] == "run")


def test_every_test_has_its_status_while_the_tests_run_and_the_last_evidence_stays_until_they_end(tmp_path, tools_dir, llm, monkeypatch):
    from q3tui.flows.dv.plain import simulate as sim

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {sim_parallel: 1, rerun_passed: true}\n")
    run_all(eng)
    run_step(eng, "simulate")
    live = json.loads((tmp_path / "schemas" / "dv_test_results.json").read_text())
    assert [(t["tc_id"], t["status"], t["last"]) for t in live["tests"]] == [("TC-001", "PASS", None), ("TC-002", "PASS", None)] and live["ended"]
    assert live["tests"][0]["log"].endswith("run_TC-001.log") and live["tests"][0]["duration_s"] is not None
    seen, write = [], sim._Live.write

    def spy(self):
        write(self)
        seen.append((tuple(t["status"] for t in self.data["tests"]), (tmp_path / "schemas" / "dv_evidence.json").is_file()))

    monkeypatch.setattr(sim._Live, "write", spy)
    run_step(eng, "simulate")
    assert [s for s, _ in seen] == [("PENDING", "PENDING"), ("RUNNING", "PENDING"), ("PASS", "PENDING"), ("PASS", "RUNNING"), ("PASS", "PASS"), ("PASS", "PASS")]
    assert all(ev for _, ev in seen)                                         # the evidence of the run before is there until the tests are over
    first = [t["duration_s"] for t in live["tests"]]
    live = json.loads((tmp_path / "schemas" / "dv_test_results.json").read_text())
    assert [t["last"] for t in live["tests"]] == ["PASS", "PASS"]           # (the result of the run before)
    assert [t["est_s"] for t in live["tests"]] == first and live["jobs"] == 1 and live["order"] == ["TC-001", "TC-002"]   # (its time then: the estimate)


def test_without_a_run_before_the_estimate_is_the_evidence_s_time(tmp_path):
    from q3tui.flows.dv.plain import simulate as sim

    (tmp_path / "dv_evidence.json").write_text(json.dumps({"entries": [{"kind": "run", "name": "TC-001", "duration_s": 42.0},
                                                                       {"kind": "compile", "name": "TC-002", "duration_s": 9.0}]}))
    live = sim._Live(tmp_path / "dv_test_results.json", [{"tc_id": "TC-001"}, {"tc_id": "TC-002"}], jobs=4)
    assert [t["est_s"] for t in live.data["tests"]] == [42.0, None] and live.data["jobs"] == 4


def test_a_run_that_stops_leaves_its_unfinished_tests_not_run(tmp_path):
    from q3tui.flows.dv.plain import simulate as sim

    live = sim._Live(tmp_path / "dv_test_results.json", [{"tc_id": "TC-001"}, {"tc_id": "TC-002"}])
    live.set("TC-001", status="PASS")
    live.set("TC-002", status="RUNNING")
    live.close()
    data = json.loads((tmp_path / "dv_test_results.json").read_text())
    assert [t["status"] for t in data["tests"]] == ["PASS", "NOT_RUN"] and data["ended"]


def test_sim_parallel_defaults_to_80_percent_of_the_cores(monkeypatch):
    from q3tui.core.config import TBConfig

    monkeypatch.setattr("os.cpu_count", lambda: 24)
    assert TBConfig().sim_jobs() == 19 and TBConfig(sim_parallel=3).sim_jobs() == 3
    monkeypatch.setattr("os.cpu_count", lambda: 1)
    assert TBConfig().sim_jobs() == 1


def test_a_test_that_runs_past_the_time_limit_is_a_timeout_and_the_other_tests_still_run(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir, run_mode="slow")
    cfg = (tmp_path / "q3tui.yaml").read_text().replace("parse: generic}", "parse: generic, timeout_s: 2}", 1)
    (tmp_path / "q3tui.yaml").write_text(cfg)
    eng = Engine(Project.open(tmp_path))
    run_all(eng)
    run_step(eng, "simulate")                                               # not a broken tool: the step finishes
    ev = {e["name"]: e for e in json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]}
    assert ev["TC-001"]["status"] == "PASS" and ev["TC-002"]["status"] == "TIMEOUT" and "timeout_s" in ev["TC-002"]["note"]
    assert not [c for c in llm.calls if c.name == "dv_triage"] and not eng.state.feedback.get("tb")   # not judged, not handed back
    assert "| TC-002 | `b_reg` | REQ-002 | TIMEOUT |" in (tmp_path / "reports" / "dv_test_results.md").read_text()


def test_simulate_waits_for_a_compiled_testbench_and_a_run_tool(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    run_tb(eng)  # (no RTL yet: the compile check is skipped)
    assert "not compiled with the RTL" in eng.by_name["simulate"].missing_input(eng)
    run_step(eng, "rtl")
    run_tb(eng, regenerate=True) if False else run_step(eng, "tb")
    cfg = (tmp_path / "q3tui.yaml").read_text()
    (tmp_path / "q3tui.yaml").write_text("\n".join(l for l in cfg.splitlines() if not l.strip().startswith("run:")) + "\n")
    no_run = Engine(Project.open(tmp_path))
    assert "no tool for role 'run'" in no_run.by_name["simulate"].missing_input(no_run)


# -- a requirement no simulation can check is left out with its reason, not asked about -----------------------------------------------------------------

def test_a_requirement_the_planner_leaves_out_of_simulation_is_not_uncovered_and_not_a_question(tmp_path, tools_dir, llm):
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001"]}, {"tc_id": "TC-002", "name": "b_reg", "req_ids": ["REQ-002"]}]]
    llm.vlsit_tb_excluded = [{"req_id": "REQ-003", "reason": "a lint rule: closed by the lint step, not by simulating the DUT"}, {"req_id": "REQ-999", "reason": "unknown"}]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    assert llm.vlsit_tb_plan_calls == 1  # nothing uncovered: the planner is not asked again
    assert eng.by_name["testplan"].question_list(eng) == []  # no blocking question for REQ-003
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert plan["excluded"] == [{"req_id": "REQ-003", "reason": "a lint rule: closed by the lint step, not by simulating the DUT"}]  # (the unknown id is dropped)
    assert plan["coverage"]["uncovered_req_ids"] == [] and plan["coverage"]["excluded_req_ids"] == ["REQ-003"] and plan["coverage"]["coverage_pct"] == 100.0
    run_step(eng, "tb")  # the testbench takes the same view of coverage
    assert json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())["coverage"]["uncovered_req_ids"] == []


def test_a_requirement_a_test_case_covers_is_not_left_out_and_a_plain_uncovered_one_still_asks(tmp_path, tools_dir, llm):
    llm.vlsit_tb_excluded = [{"req_id": "REQ-001", "reason": "wrongly left out"}]  # (TC-001 checks REQ-001)
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert plan["excluded"] == [] and plan["coverage"]["coverage_pct"] == 100.0
    # a requirement that is neither covered nor left out: the planner is asked again, then the code's blocking question
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001"]}]]
    llm.vlsit_tb_excluded = []
    eng2 = make_engine(tmp_path / "x", tools_dir) if (tmp_path / "x").mkdir() is None else None
    run_step(eng2, "testplan")
    qs = eng2.by_name["testplan"].question_list(eng2)
    assert len(qs) == 1 and qs[0]["blocking"] and "REQ-002, REQ-003" in qs[0]["question"]


def test_the_plan_prompt_tells_a_testbench_choice_from_a_spec_gap():
    from q3tui.flows.dv.plain import task

    s = task.PLAN_SYSTEM
    assert "`design_choice`" in s and "spec_gap" in s and "không đổi spec và không đổi RTL" in s  # (how the testbench checks something stays in the plan)


def test_no_stage_is_denied_a_file_it_must_write(tmp_path, tools_dir, llm):
    """The fake LLM does not enforce the file guard, a real run does: a stage whose write_files / write_dirs sit inside its deny_dirs is blocked
    ("is not accessible to this stage"): the testbench folder was denied to the stages that write it."""
    eng = make_engine(tmp_path, tools_dir)
    llm.vlsit_top_bad = 1  # (the fix stages too)
    llm.vlsit_tc_bad = {"tc_002_b_reg.sv": 1}
    run_all(eng)
    writers = [c for c in llm.calls if c.write_files or c.write_dirs]
    assert {c.name for c in writers} >= {"tb_top", "tb_top_fix", "tb_g1"}
    for c in writers:
        targets = [*(c.write_files or []), *(c.write_dirs or [])]
        assert targets and not [(f, d) for f in targets for d in c.deny_dirs if Path(f).resolve().is_relative_to(Path(d).resolve())], c.name


# -- a failing test is judged: the testbench goes back to tb, the RTL to the rtl flow, the spec to you ---------------------------------------------------------

def failing(tmp_path, tools_dir, llm, verdicts, run_mode="failtc2"):
    llm.vlsit_triage_verdicts = verdicts
    eng = make_engine(tmp_path, tools_dir, run_mode=run_mode)
    run_all(eng)
    return eng


def test_a_testbench_bug_goes_back_to_tb_scoped_to_the_test_and_the_chain_runs_again(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "summary": "the check compares the wrong value", "request": "compare with the value the spec gives"}])
    run_step(eng, "simulate")  # (no failure: the fix is dispatched and the engine's loop runs it)
    assert llm.vlsit_triage_calls == 1
    fb = eng.state.feedback["tb"]
    assert len(fb) == 1 and fb[0].startswith("[tb:TC-002] From the simulation triage (TC-002): the check compares the wrong value compare with the value the spec gives")
    meta = eng.state.step_meta["simulate"]
    assert meta["loop"] is True and meta["rounds"] == 1
    report = json.loads((tmp_path / "schemas" / "dv_triage.json").read_text())
    assert report["round"] == 1 and report["verdicts"][0]["verdict"] == "tb_bug" and report["failures"][0]["id"] == "TC-002"
    # the loop: tb rewrites that test case only, the tests pass, the rounds start afresh
    (tmp_path / "q3tui.yaml").write_text((tmp_path / "q3tui.yaml").read_text().replace("failtc2", "pass"))
    eng2 = Engine(Project.open(tmp_path))
    n = len(llm.calls)
    run_step(eng2, "tb")
    new = [c for c in llm.calls[n:] if c.write_files]
    assert [c.name for c in new] == ["tb_upd_g1"] and new[0].write_files == [tmp_path / "src/tb/tests/tc_002_b_reg.sv"] and "compare with the value the spec gives" in new[0].prompt
    run_step(eng2, "simulate")
    assert eng2.state.step_meta["simulate"]["rounds"] == 0 and not eng2.state.step_meta["simulate"]["loop"] and "history" not in eng2.state.step_meta["simulate"]
    assert {e["name"]: e["status"] for e in json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]} == {"TC-001": "PASS", "TC-002": "PASS"}


def test_an_rtl_bug_is_handed_to_the_rtl_flow_and_the_step_waits(tmp_path, tools_dir, llm):
    from q3tui import flows

    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b is not registered", "request": "register b on the clock edge"}])
    with pytest.raises(StepFailed, match="handed to the rtl flow") as exc:
        run_step(eng, "simulate")
    assert "leaf_b" in str(exc.value) and "tb and simulate run on the new RTL" in str(exc.value)
    rtl_flow = Engine(Project.open(tmp_path), flow=flows.load_flow("rtl"))  # the other flow's engine reads the same state
    assert [f for f in rtl_flow.state.feedback.get("rtl", [])] == ["[rtl:leaf_b] From the simulation of the testbench (TC-002): b is not registered register b on the clock edge"]
    assert not eng.state.feedback.get("tb") and not eng.state.step_meta["simulate"].get("loop")  # (the testbench is not touched)


@pytest.mark.parametrize("verdict,kind", [("spec_issue", "spec_gap"), ("unsure", "design_choice")])
def test_a_spec_issue_or_an_unsure_verdict_is_a_blocking_question_and_nothing_changes(tmp_path, tools_dir, llm, verdict, kind):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": verdict, "summary": "the spec does not say when b is visible", "request": "assume one cycle"}])
    with pytest.raises(StepFailed, match="need your decision"):
        run_step(eng, "simulate")
    qs = eng.by_name["simulate"].question_list(eng)
    assert len(qs) == 1 and qs[0]["blocking"] and qs[0]["kind"] == kind and "TC-002" in qs[0]["question"] and qs[0]["default_assumption"] == "assume one cycle"
    assert not eng.state.feedback.get("tb") and not eng.state.feedback.get("rtl")


def test_the_failures_that_wait_for_one_decision_are_one_question_with_the_ways_to_settle_it_as_its_pick_list(tmp_path, tools_dir, llm):
    opts = [{"label": "Allow changing the generated block in place: a write commits at the PREADY = 1 edge", "description": "the spec stays", "impact": "no area change"},
            {"label": "Revise B16: a write commits at the edge ending the first ACCESS cycle", "description": "the spec follows the block", "impact": "hardware wins a same-cycle set"}]
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-001", "verdict": "spec_issue", "summary": "the write commits one edge early", "decision": "DEC-012", "options": opts},
                                             {"id": "TC-002", "verdict": "spec_issue", "summary": "the same early commit", "decision": "dec-012", "options": opts}], run_mode="fail")
    with pytest.raises(StepFailed, match="need your decision on SIM1"):
        run_step(eng, "simulate")
    (q,) = eng.by_name["simulate"].question_list(eng)
    assert q["question"].startswith("Tests TC-001, TC-002 (DEC-012): the write commits one edge early") and q["kind"] == "spec_gap" and q["blocking"]
    assert [o["label"] for o in q["options"]] == [o["label"] for o in opts] and q["options"][1]["impact"] == "hardware wins a same-cycle set"
    assert q["default_assumption"] == opts[0]["label"]                                 # (the recommended one: marked in the picker)


def test_the_same_testbench_fix_coming_back_is_a_question_not_another_round(tmp_path, tools_dir, llm):
    v = [{"id": "TC-002", "verdict": "tb_bug", "summary": "still the wrong value", "request": "use the spec's value"}]
    eng = failing(tmp_path, tools_dir, llm, v)
    run_step(eng, "simulate")
    run_step(eng, "simulate")  # (the same verdict again: handed over twice)
    with pytest.raises(StepFailed, match="need your decision"):  # the third time: it is not a thing another round settles
        run_step(eng, "simulate")
    qs = eng.by_name["simulate"].question_list(eng)
    assert len(qs) == 1 and "keeps failing" in qs[0]["question"] and qs[0]["kind"] == "design_choice"
    assert len(eng.state.feedback["tb"]) == 2


def _with_run_mode(tmp_path, mode: str) -> Engine:
    cfg = (tmp_path / "q3tui.yaml").read_text()
    (tmp_path / "q3tui.yaml").write_text(re.sub(r"(run\.py \{tc\} )\w+", rf"\g<1>{mode}", cfg))
    return Engine(Project.open(tmp_path))


@pytest.mark.parametrize("jobs", [1, 2])
def test_after_a_fix_the_tests_that_failed_run_first_and_one_that_fails_again_stops_the_others(tmp_path, tools_dir, llm, jobs, monkeypatch):
    import time

    from q3tui.flows.dv.plain import simulate as sim_mod

    monkeypatch.setattr(sim_mod, "STOP_WORTH_S", -1)  # (the tests left are long: stopping them saves time — when they are short, they finish:
    # test_a_test_that_fails_again_after_its_fix_stops_the_others_only_when_that_saves_real_time)

    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "tb_bug", "summary": "x", "request": "y"}]
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2", extra_cfg=f"tb: {{sim_parallel: {jobs}}}\n")
    run_all(eng)
    run_step(eng, "simulate")
    from q3tui.flows.dv.plain import simulate as sim

    assert sim.bad_before(tmp_path / "schemas" / "dv_test_results.json", {"TC-001", "TC-002"}) == {"TC-002": "FAIL"}
    eng = _with_run_mode(tmp_path, "failslow")                                     # (the fix did not work; TC-001 would take 30 s)
    t0 = time.monotonic()
    run_step(eng, "simulate")
    assert time.monotonic() - t0 < 15                                               # TC-001 was not waited for
    live = {t["tc_id"]: t for t in json.loads((tmp_path / "schemas" / "dv_test_results.json").read_text())["tests"]}
    assert live["TC-002"]["status"] == "FAIL" and live["TC-001"]["status"] == "NOT_RUN"
    assert live["TC-001"]["note"].startswith("not run:" if jobs == 1 else "stopped after") and "TC-002 failed again" in live["TC-001"]["note"]
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert [e["name"] for e in ev] == ["TC-002"]                                    # (a stopped run is no evidence)
    assert "NOT_RUN: stopped, or not started, because TC-002 failed again" in (tmp_path / "reports" / "dv_test_results.md").read_text()
    assert llm.vlsit_triage_calls == 2 and eng.state.step_meta["simulate"]["loop"] is True       # the fix loop goes on with TC-002


def test_after_a_fix_that_worked_the_other_tests_run_as_usual(tmp_path, tools_dir, llm):
    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "tb_bug", "summary": "x", "request": "y"}]
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2", extra_cfg="tb: {sim_parallel: 1}\n")
    run_all(eng)
    run_step(eng, "simulate")
    eng = _with_run_mode(tmp_path, "stamp")
    run_step(eng, "simulate")
    order = [ln.split()[0] for ln in (tmp_path / "stamps.txt").read_text().splitlines()]
    assert order == ["TC-002", "TC-001"]                                             # the one that failed before, first
    assert [t["status"] for t in json.loads((tmp_path / "schemas" / "dv_test_results.json").read_text())["tests"]] == ["PASS", "PASS"]


def test_what_failed_before_comes_from_the_status_file_also_after_a_run_that_was_stopped(tmp_path):
    from q3tui.flows.dv.plain import simulate as sim

    f = tmp_path / "dv_test_results.json"
    f.write_text(json.dumps({"ended": None, "tests": [
        {"tc_id": "TC-001", "status": "PASS", "last": "FAIL"},                      # fixed: not first any more
        {"tc_id": "TC-002", "status": "PENDING", "last": "FAIL"},                   # (the run was stopped before it: its result before)
        {"tc_id": "TC-003", "status": "FAIL", "last": "PASS"},
        {"tc_id": "TC-004", "status": "NOT_RUN", "last": "BLOCKED"},
        {"tc_id": "TC-005", "status": "RUNNING", "last": "PASS"},
        {"tc_id": "TC-009", "status": "FAIL", "last": None}]}))                      # (no longer in the plan)
    assert sim.bad_before(f, {"TC-001", "TC-002", "TC-003", "TC-004", "TC-005"}) == {"TC-002": "FAIL", "TC-003": "FAIL", "TC-004": "BLOCKED"}
    assert sim.bad_before(tmp_path / "none.json", {"TC-001"}) == {}


def test_a_stop_kills_a_running_tool(tmp_path):
    import threading
    import time

    from q3tui.eda.base import run_command

    stop = threading.Event()
    threading.Timer(0.5, stop.set).start()
    t0 = time.monotonic()
    rc, out, secs, timed_out = run_command([sys.executable, "-c", "import time; print('go', flush=True); time.sleep(30)"], tmp_path, tmp_path / "x.log", 60, stop=stop)
    assert time.monotonic() - t0 < 10 and rc is None and not timed_out and "stopped" in out


def test_the_fix_rounds_are_bounded(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "summary": "x", "request": "y"}])
    eng.project.cfg.pipeline.max_fix_iterations = 1
    run_step(eng, "simulate")
    with pytest.raises(StepFailed, match="still failing after 1 fix round"):
        run_step(eng, "simulate")


def test_without_a_triage_the_failure_is_reported_as_it_was(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, None)  # (no credentials)
    with pytest.raises(StepFailed, match="did not pass") as exc:
        run_step(eng, "simulate")
    assert "TC-002" in str(exc.value) and "the triage could not run" in str(exc.value) and llm.vlsit_triage_calls == 1


def test_the_triage_method_is_the_sim_triage_skill_and_yours_wins(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "summary": "x", "request": "y"}])
    run_step(eng, "simulate")
    (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
    assert "Read the skill `sim-triage`" in stage.system_prompt and "sim-triage" in stage.prompt and "flows/dv/skills/sim-triage/SKILL.md" in stage.prompt.replace("\\", "/")
    assert "TC-002" in stage.prompt and "log " in stage.prompt  # (the failing test and the end of its log)
    # (the spec and the requirements: the same for every triage — in the part of the system prompt the next triage reads from the prompt cache)
    assert "demo spec" in stage.shared and "## Requirements" in stage.shared and "demo spec" not in stage.prompt and "TC-002" not in stage.shared
    assert stage.builtin_tools == ["Read", "Grep", "Glob"] and tmp_path / "src" / "rtl" not in stage.deny_dirs and tmp_path / "src" / "tb" not in stage.deny_dirs  # (it may read the RTL and the testbench)
    mine = tmp_path / "config" / "skills" / "sim-triage"
    mine.mkdir(parents=True)
    (mine / "SKILL.md").write_text("---\nname: sim-triage\ndescription: my own triage rules\n---\n# mine\n")
    llm.calls.clear()
    run_step(Engine(Project.open(tmp_path)), "simulate")
    (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
    assert "my own triage rules" in stage.prompt and "config/skills/sim-triage/SKILL.md" in stage.prompt.replace("\\", "/")


def test_the_triage_knows_which_modules_are_generated_and_whether_they_may_be_changed(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "summary": "x", "request": "y"}])
    run_step(eng, "simulate")
    (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
    assert "## Generated RTL" not in stage.prompt                                    # (no generated module)
    (tmp_path / "src" / "rtl" / "csr").mkdir(parents=True, exist_ok=True)
    (tmp_path / "src" / "rtl" / "csr" / "provided.json").write_text(json.dumps({"m_blk_csr": {"kind": "csr", "parent": "top", "req_ids": [], "instances": []}}))
    for keep, said in ((False, "a bug in one is an rtl_bug for it"), (True, "they are never changed")):
        eng = Engine(Project.open(tmp_path))
        eng.project.cfg.pipeline.step_options["rtl"] = {"keep_generated": keep}
        llm.calls.clear()
        with contextlib.suppress(StepFailed):                                        # (the same verdict again: a question, after the triage)
            run_step(eng, "simulate")
        (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
        assert "## Generated RTL" in stage.prompt and "m_blk_csr" in stage.prompt and said in stage.prompt


# -- the test programs: prepare writes and builds them, simulate hands it the files a test could not read ------------------------------------------

FLOW_PREP = """name: t
steps:
  - {id: rtl, kind: rtl_gen, options: {rules: [rtl_rule.md]}}
  - {id: testplan, kind: dv_testplan, gate: auto, deps: []}
  - {id: tb, kind: dv_tb, gate: auto, deps: [rtl, testplan]}
  - {id: prepare, kind: dv_prepare, gate: auto, deps: [tb]}
  - {id: simulate, kind: dv_simulate, gate: auto, deps: [tb, prepare]}
"""


@pytest.fixture
def riscv(tmp_path):
    """A fake toolchain: gcc writes its -o file, spike prints a commit line, dtc is there."""
    d = tmp_path / "riscv" / "bin"
    d.mkdir(parents=True)
    scripts = {"riscv64-unknown-elf-gcc": '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then shift; echo elf > "$1"; fi; shift; done\n',
               "spike": "#!/bin/sh\necho 'core   0: 0x80000000 (0x0000006f) j pc + 0x0'\n", "dtc": "#!/bin/sh\nexit 0\n"}
    for n, text in scripts.items():
        (d / n).write_text(text)
        (d / n).chmod(0o755)
    return d


def prep_engine(tmp_path, tools_dir, riscv, roles=True, monkeypatch=None) -> Engine:
    extra = (f"    riscv_gcc: {{cmd: '{riscv}/riscv64-unknown-elf-gcc {{args}}'}}\n    iss: {{cmd: '{riscv}/spike {{args}}'}}\n"
             "    sw_build: {cmd: 'make -C {src} PROG_DIR={out} RISCV_PREFIX={riscv_prefix} SPIKE={spike}'}\n") if roles else ""
    eng = make_engine(tmp_path, tools_dir, run_mode="noprog")
    cfg = (tmp_path / "q3tui.yaml").read_text()
    (tmp_path / "q3tui.yaml").write_text(cfg.replace("    run: ", extra + "    run: ", 1))
    (tmp_path / "flows" / "t.yaml").write_text(FLOW_PREP)
    return Engine(Project.open(tmp_path))


def test_prepare_builds_the_files_the_tests_read_and_the_tests_then_run(tmp_path, tools_dir, llm, riscv):
    eng = prep_engine(tmp_path, tools_dir, riscv)
    run_all(eng)
    run_step(eng, "prepare")
    (stage,) = [c for c in llm.calls if c.name == "prepare"]
    assert stage.write_dirs == [tmp_path / "src" / "sw"] and tmp_path / "src" / "rtl" in stage.deny_dirs and tmp_path / "build" in stage.deny_dirs
    assert [t.name for t in stage.sdk_tools] == ["build"] and "tb_top.sv" in stage.prompt and "Build with the `build` tool" in stage.prompt
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    assert man["built"] and man["prog_dir"] == "build/tb/programs" and [(t["tc_id"], t["status"]) for t in man["tests"]] == [("TC-002", "ready")]
    assert (tmp_path / "build/tb/programs/b.list").read_text().startswith("core")
    run_step(eng, "simulate")
    ev = {e["name"]: e["status"] for e in json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]}
    assert ev == {"TC-001": "PASS", "TC-002": "PASS"}


def test_a_build_that_misses_a_file_gets_a_fix_round(tmp_path, tools_dir, llm, riscv):
    llm.vlsit_prepare_bad = 1
    eng = prep_engine(tmp_path, tools_dir, riscv)
    run_all(eng)
    run_step(eng, "prepare")
    fix = [c for c in llm.calls if c.name.startswith("prepare_fix")]
    assert len(fix) == 1 and "TC-002: b.list" in fix[0].prompt
    assert json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())["tests"][0]["status"] == "ready"


def test_without_the_tools_prepare_writes_the_sources_and_the_blocked_test_waits(tmp_path, tools_dir, llm, riscv, monkeypatch):
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("Q3TUI_HOME", str(tmp_path / "home"))
    eng = prep_engine(tmp_path, tools_dir, riscv, roles=False)
    run_all(eng)
    run_step(eng, "prepare")
    (stage,) = [c for c in llm.calls if c.name == "prepare"]
    assert not stage.sdk_tools and "no tool role 'sw_build'" in stage.prompt and (tmp_path / "src/sw/Makefile").is_file()
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    assert not man["built"] and man["tests"][0]["status"] == "not built" and any(p.startswith("riscv64-unknown-elf-gcc:") for p in man["problems"])
    run_step(eng, "simulate")                                               # TC-002 blocked; prepare cannot build: no change request
    assert not eng.state.feedback.get("prepare") and not eng.state.step_meta["simulate"].get("loop")


def test_prepare_asks_you_for_every_tool_its_build_lists_that_is_not_found(tmp_path, tools_dir, llm, riscv, monkeypatch):
    """rv32iv: the GCC was installed (not on PATH) and the Makefile never ran Spike, yet the build waited for a hardcoded GCC + Spike + dtc and only a
    warning said so: 16 tests stayed BLOCKED with nobody asked. The tools are the ones the LLM that wrote the Makefile lists (any IP's), each one not
    found is a question; a path in the answer becomes its role."""
    from q3tui.flows.dv.prepare import step as prep
    from q3tui.steps.common import load_answers, save_answer

    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("Q3TUI_HOME", str(tmp_path / "home"))
    llm.vlsit_prepare_tools = [{"name": "riscv64-unknown-elf-gcc", "var": "RV_CC", "purpose": "compiles b.S"}, {"name": "spike", "var": "SPIKE"},
                               {"name": "octave-xyz", "purpose": "the golden model"}]
    eng = prep_engine(tmp_path, tools_dir, riscv, roles=False)
    run_all(eng)
    run_step(eng, "prepare")
    step = eng.by_name["prepare"]

    def open_questions(eng):
        meta, ans = eng.state.step_meta["prepare"]["tool_questions"], load_answers(step._q_paths(eng)[1])
        return {meta[q.id]: q for q in step.questions_list(eng) if q.id in meta and q.id not in ans}

    qs = open_questions(eng)
    assert sorted(qs) == ["octave-xyz", "riscv64-unknown-elf-gcc", "spike", "sw_build"] and all(q.blocking for q in qs.values())
    assert "the golden model" in qs["octave-xyz"].question and prep.LEAVE in [o.label for o in qs["spike"].options]
    answers = step._q_paths(eng)[1]
    save_answer(answers, qs["sw_build"].id, prep.ADD_BUILD)
    save_answer(answers, qs["riscv64-unknown-elf-gcc"].id, f"it is in {riscv.parent}")  # (the folder above bin/; spike is found next to it)
    save_answer(answers, qs["octave-xyz"].id, "somewhere, I do not know")                 # (no path: asked again, saying so)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "prepare")
    roles = json.loads((tmp_path / "config" / "tools.json").read_text())["roles"]
    assert roles["riscv64-unknown-elf-gcc"]["cmd"] == f"{riscv}/riscv64-unknown-elf-gcc {{args}}" and roles["sw_build"]["cmd"].startswith("make ")
    qs = open_questions(eng)
    assert sorted(qs) == ["octave-xyz"] and "somewhere, I do not know" in qs["octave-xyz"].question
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    assert not man["built"] and man["tests"][0]["status"] == "not built" and man["toolchain"]["spike"] == str(riscv / "spike")
    save_answer(answers, qs["octave-xyz"].id, prep.LEAVE)                                 # (never asked again; still not built)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "prepare")
    assert open_questions(eng) == {} and not json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())["built"]
    llm.vlsit_prepare_tools = [t for t in llm.vlsit_prepare_tools if t["name"] != "octave-xyz"]  # (the Makefile no longer needs it: it builds)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "prepare")
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    assert man["built"] and man["tests"][0]["status"] == "ready"


def test_a_blocked_test_goes_to_prepare_scoped_to_it_until_it_keeps_coming_back(tmp_path, tools_dir, llm, riscv):
    llm.vlsit_prepare_tests = []                                            # prepare built nothing the tests read
    llm.vlsit_prepare_bad = 99
    eng = prep_engine(tmp_path, tools_dir, riscv)
    run_all(eng)
    run_step(eng, "prepare")
    run_step(eng, "simulate")
    fb = eng.state.feedback["prepare"]
    assert len(fb) == 1 and fb[0].startswith("[prepare:TC-002] From the simulation (TC-002): the test could not read build/tb/programs/b.list")
    assert eng.state.step_meta["simulate"]["loop"] is True
    for _ in range(3):
        run_step(eng, "prepare")
        run_step(eng, "simulate")
    assert eng.state.step_meta["simulate"]["prepare_history"] == {"TC-002": 2}   # (pipeline.escalate_after_repeats: then a warning only)


OWNER = """name: owner
steps:
  - {id: rtl, kind: rtl_gen, options: {rules: [rtl_rule.md]}}
"""


def owner_flow(root: Path) -> Engine:
    """The RTL is the `owner` flow's (one rtl step): the tb option handoff_flow names it."""
    (root / "flows" / "owner.yaml").write_text(OWNER)
    cfg = (root / "q3tui.yaml").read_text()
    (root / "q3tui.yaml").write_text(cfg.replace("pipeline: {flow: t}", "pipeline: {flow: t, step_options: {tb: {handoff_flow: owner}}}", 1))
    return Engine(Project.open(root))


def run_events(root: Path) -> list[dict]:
    return [json.loads(l) for d in sorted((root / ".q3tui" / "runs").iterdir()) for l in (d / "events.jsonl").read_text().splitlines()]


RTL_BUG = [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b late", "request": "register b"}]


def test_an_unattended_run_has_the_owner_flow_apply_an_rtl_fix_then_simulate_again_and_stops_when_the_rtl_did_not_change(tmp_path, tools_dir, llm):
    failing(tmp_path, tools_dir, llm, RTL_BUG)
    eng = owner_flow(tmp_path)
    eng.project.cfg.pipeline.auto_approve = True
    anyio.run(lambda: eng.run())
    ev = run_events(tmp_path)
    assert [e["step"] for e in ev if e["kind"] == "step_started"] == ["tb", "simulate", "rtl", "simulate"]  # the owner flow's rtl, in this run, then simulate again
    assert llm.vlsit_triage_calls == 2
    errors = [e["message"] for e in ev if e["kind"] == "error"]               # (the fake RTL step rewrote leaf_b as it was: no second owner run)
    assert any("the RTL did not change after the owner flow ran" in m and "run it (q3tui --flow owner run)" in m for m in errors)


def test_without_an_unattended_run_an_rtl_fix_waits_for_you_to_run_the_owner_flow(tmp_path, tools_dir, llm):
    failing(tmp_path, tools_dir, llm, RTL_BUG)
    eng = owner_flow(tmp_path)
    anyio.run(lambda: eng.run())
    ev = run_events(tmp_path)
    assert "rtl" not in [e["step"] for e in ev if e["kind"] == "step_started"] and eng.state.feedback.get("rtl")
    assert any("run it (q3tui --flow owner run)" in e["message"] for e in ev if e["kind"] == "error")


def test_a_testbench_bug_without_a_request_is_asked_again_and_never_becomes_a_question(tmp_path, tools_dir, llm):
    """rv32iv: three tb_bug verdicts with evidence and an empty `request` became questions with no options (SIM21-23)."""
    from pydantic import ValidationError
    from q3tui.flows.rtl.lib.models import Verdict

    with pytest.raises(ValidationError, match="needs `request`"):        # (run_stage re-asks in the same session on a validation error)
        Verdict(id="TC-002", verdict="tb_bug", summary="wrong pair", evidence="D1")
    Verdict(id="TC-002", verdict="unsure", summary="open")               # (an open decision needs no request)
    eng = failing(tmp_path, tools_dir, llm, [{"_unvalidated": True, "id": "TC-002", "verdict": "tb_bug", "summary": "the check reads the wrong pair",
                                              "evidence": "D1: the bubble is between 0x40 and 0x44"}])
    run_step(eng, "simulate")
    fb = eng.state.feedback["tb"]
    assert len(fb) == 1 and "Fix what this names, as the evidence shows: the check reads the wrong pair D1: the bubble is between 0x40 and 0x44" in fb[0]
    assert not [q for q in eng.questions() if q["id"].startswith("SIM")]


def test_a_fix_loop_under_auto_answer_does_not_approve_a_step_that_went_pending(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "summary": "wrong value", "request": "use the spec's value"},
                                             {"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b late", "request": "register b"},
                                             {"id": "TC-002", "verdict": "spec_issue", "summary": "the spec is silent", "request": "assume one cycle"}])
    eng = owner_flow(tmp_path)
    eng.project.cfg.pipeline.auto_answer = True                             # (rv32iv: fixes to tb and the rtl flow, a blocking question, auto-answer)
    anyio.run(lambda: eng.run())
    errors = [json.loads(l) for d in sorted((tmp_path / ".q3tui" / "runs").iterdir()) for l in (d / "events.jsonl").read_text().splitlines()]
    assert not [e for e in errors if e["kind"] == "error" and "cannot approve" in e.get("message", "")]
    assert llm.vlsit_triage_calls >= 2                                      # (the loop updated tb and ran simulate again)


def test_the_toolchain_is_found_by_role_or_by_a_search_and_set_up_into_tools_json(tmp_path, riscv, monkeypatch):
    from q3tui.flows.dv.prepare import toolchain

    monkeypatch.setenv("PATH", f"{riscv}:/usr/bin:/bin")
    tc = toolchain.find(None)
    assert tc.gcc == str(riscv / "riscv64-unknown-elf-gcc") and tc.prefix == str(riscv / "riscv64-unknown-elf-") and tc.spike and tc.dtc and tc.ready
    tools_json = tmp_path / "config" / "tools.json"
    tools_json.parent.mkdir()
    tools_json.write_text(json.dumps({"roles": {"iss": {"cmd": "mine {args}"}}}))
    assert toolchain.write_roles(tools_json, toolchain.roles_for(tc)) == ["riscv_gcc", "sw_build"]  # (yours is kept)
    roles = json.loads(tools_json.read_text())["roles"]
    assert roles["iss"]["cmd"] == "mine {args}" and str(riscv) in roles["sw_build"]["env"]["PATH"]
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("Q3TUI_HOME", str(tmp_path / "home"))
    none = toolchain.find(None)
    steps = [w for w, _, _ in toolchain.install_steps(none, tmp_path / "home" / "tools")]
    assert not none.ready and steps == ["GCC: download", "GCC: unpack", "dtc: clone", "dtc: build", "Spike: clone", "Spike: build", "riscv-tests: clone"]


# -- the simv is always the RTL as it is now ---------------------------------------------------------------------------------------------------------------------

def test_a_changed_rtl_makes_tb_stale_and_compile_again_without_its_llm(tmp_path, tools_dir, llm):
    """rv32iv_sm: the rtl flow fixed a module, `tb` stayed "up to date" (the RTL was not its input) and ten rounds of simulate ran a simv older than the fix."""
    from q3tui.flows.dv.plain import gen as tb_gen

    eng = make_engine(tmp_path, tools_dir)
    run_all(eng)
    work = tmp_path / "build/sim/tb"
    before = tb_gen.read_stamp(work)
    assert before == tb_gen.sources_hash(tmp_path, tmp_path / "src/tb", tmp_path / "src/rtl")
    assert eng.evaluate(eng.by_name["tb"]).status == "done"
    leaf = tmp_path / "src/rtl/leaf_b.sv"
    leaf.write_text(leaf.read_text() + "// fixed by the rtl flow\n")
    eng2 = Engine(Project.open(tmp_path))
    assert eng2.evaluate(eng2.by_name["tb"]).status == "stale"
    n = len(llm.calls)
    run_step(eng2, "tb")
    assert not [c for c in llm.calls[n:] if c.name.startswith("tb_")]  # (the testbench is not written again: only compiled)
    assert tb_gen.read_stamp(work) not in (None, before)
    stage_deny = [c for c in llm.calls if c.name.startswith("tb_")][0].deny_dirs
    assert any(Path(d).resolve() == (tmp_path / "src/rtl").resolve() for d in stage_deny)  # (the writers still never see the RTL)


def test_simulate_compiles_again_when_the_simv_is_older_than_the_rtl(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import gen as tb_gen

    eng = make_engine(tmp_path, tools_dir)
    run_all(eng)
    work = tmp_path / "build/sim/tb"
    (work / "compile.log").unlink()
    run_step(eng, "simulate")
    assert not (work / "compile.log").exists()  # (the stamp matches: not compiled again)
    leaf = tmp_path / "src/rtl/leaf_b.sv"
    leaf.write_text(leaf.read_text() + "// changed by hand\n")
    run_step(eng, "simulate")
    assert (work / "compile.log").is_file() and tb_gen.read_stamp(work) == tb_gen.sources_hash(tmp_path, tmp_path / "src/tb", tmp_path / "src/rtl")
    # (a changed compile command — the `sim` role's debug option dropped for a `sim_debug` role — is another build: the tests never run on the old one)
    (work / "compile.log").unlink()
    y = tmp_path / "q3tui.yaml"
    y.write_text(y.read_text().replace("sim.py {filelist}'", "sim.py {filelist} {top}'", 1))
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "simulate")
    assert (work / "compile.log").is_file() and tb_gen.read_stamp_cmd(work).endswith("{filelist} {top}")
    leaf.write_text(leaf.read_text() + "RTL_ERR\n")
    with pytest.raises(StepFailed, match="no longer compiles with the RTL"):
        run_step(eng, "simulate")


def test_a_test_that_passed_is_not_run_again_while_nothing_its_run_depends_on_changed(tmp_path, tools_dir, llm):
    """rv32iv: each batch of a streamed plan, and the fix loop after the last one, re-ran all ~230 tests (~45 min) when nothing they depend on
    had changed. A passing test whose RTL, testbench, own test file and programs are as they were keeps its result, evidence and coverage."""
    eng = make_engine(tmp_path, tools_dir)
    run_all(eng)
    run_step(eng, "simulate")
    work, tests = tmp_path / "build/sim/tb", tmp_path / "src/tb/tests"

    def again() -> set[str]:
        before = {f: f.stat().st_mtime_ns for f in work.glob("run_TC-*.log")}
        run_step(eng, "simulate")
        return {f.stem.removeprefix("run_") for f in work.glob("run_TC-*.log") if before.get(f) != f.stat().st_mtime_ns}

    assert again() == set()                                                  # nothing changed: no test runs
    (tmp_path / "src/tb/run.sh").write_text("# rewritten by tb for a new test\n")   # (the script for you lists the tests: no test runs for it)
    assert again() == set()
    ev = {e["name"]: e for e in json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]}
    assert all(ev[t]["status"] == "PASS" and ev[t]["kept"] and ev[t]["log"].endswith(f"run_{t}.log") for t in ("TC-001", "TC-002"))
    assert "| TC-002 | `b_reg` | REQ-002 | PASS | kept:" in (tmp_path / "reports" / "dv_test_results.md").read_text()
    assert eng.evaluate(eng.by_name["simulate"]).status == "done"
    (work / "run_TC-001.log").unlink()
    assert again() == {"TC-001"}
    (work / "run_TC-002.log").write_text("TC_RESULT TC-002 PASS\n")
    assert again() == {"TC-002"}
    plan = artifacts.read(eng.project, "test_plan.json")
    plan["test_cases"][0]["description"] += " revised"
    artifacts.write(eng.project, "test_plan.json", plan, check=False)
    assert again() == {"TC-001"}
    t2 = next(tests.glob("tc_002_*.sv"))
    t2.write_text(t2.read_text() + "// changed\n")
    assert again() == {"TC-002"}                                             # its own test changed: only it runs
    man = artifacts.read(eng.project, "sw_manifest.json") or {"tests": []}   # (prepare's words change on every update: no test runs for them)
    man["summary"] = "said differently"
    for t in man["tests"]:
        t["note"] = "reworded"
    artifacts.write(eng.project, "sw_manifest.json", man, check=False)
    assert again() == set()
    leaf = tmp_path / "src/rtl/leaf_b.sv"
    leaf.write_text(leaf.read_text() + "// changed by hand\n")
    assert again() == {"TC-001", "TC-002"}                                   # the RTL changed: every test runs
    eng.project.cfg.tb.rerun_passed = True
    assert again() == {"TC-001", "TC-002"}                                   # tb.rerun_passed: every run runs every test


def test_a_test_that_failed_runs_again_even_when_nothing_changed(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir, run_mode="noprog")
    run_all(eng)
    run_step(eng, "simulate")                                               # TC-002 blocked, TC-001 passes
    work = tmp_path / "build/sim/tb"
    prior = (work / "run_TC-001.log").stat().st_mtime_ns
    (work / "run_TC-002.log").unlink()
    run_step(eng, "simulate")
    assert (work / "run_TC-001.log").stat().st_mtime_ns == prior
    assert (work / "run_TC-002.log").is_file()


# -- a failing test whose program is wrong goes to prepare ---------------------------------------------------------------------------------------------------------

def test_a_prepare_bug_goes_to_prepare_scoped_to_the_test_and_simulate_runs_again_after_it(tmp_path, tools_dir, llm, riscv):
    """rv32iv_sm: the MNIST firmware used vmv.s.x at SEW=8 as a 32-bit move; the triage could only call it a tb_bug, and tb cannot change src/sw."""
    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "prepare_bug", "summary": "the program uses vmv.s.x at SEW=8 as a 32-bit move",
                                  "request": "switch to e32 around vmv.s.x / vmv.x.s in b.S"}]
    eng = prep_engine(tmp_path, tools_dir, riscv)
    (tmp_path / "q3tui.yaml").write_text((tmp_path / "q3tui.yaml").read_text().replace("noprog", "failtc2"))
    eng = Engine(Project.open(tmp_path))
    run_all(eng)
    run_step(eng, "prepare")
    run_step(eng, "simulate")  # (no failure: the fix is dispatched and the engine's loop runs it)
    (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
    assert "src/sw/b.S" in stage.prompt and "prepare_bug" in stage.prompt
    assert eng.state.feedback["prepare"] == ["[prepare:TC-002] From the simulation triage (TC-002): the program uses vmv.s.x at SEW=8 as a 32-bit move "
                                             "switch to e32 around vmv.s.x / vmv.x.s in b.S"]
    assert not eng.state.feedback.get("tb")
    meta = eng.state.step_meta["simulate"]
    assert meta["loop"] is True and meta["rounds"] == 1 and meta["history"][0]["key"] == "prepare_bug|TC-002|TC-002"
    n = len(llm.calls)
    run_step(eng, "prepare")
    (again,) = [c for c in llm.calls[n:] if c.name == "prepare"]
    assert "switch to e32 around vmv.s.x" in again.prompt


def test_a_prepare_bug_without_a_prepare_step_is_a_question(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "prepare_bug", "summary": "the program is wrong", "request": "fix b.S"}])
    with pytest.raises(StepFailed, match="need your decision"):
        run_step(eng, "simulate")
    assert not eng.state.feedback.get("prepare") and not eng.state.feedback.get("tb")


# -- test quality: failure modes in the plan, the tc-quality skill, code checks, the fresh reviewer ---------------------------------------

def test_plain_source_evidence_must_be_active_and_linked():
    c = {"tc_id": "TC-001", "name": "a", "req_ids": ["REQ-001"], "failure_modes": ["stuck"],
         "rows": [{"id": "c1", "function": "push", "kind": "normal"}]}
    text = '// TC-001 | REQ-001\ntask automatic tc_001_a();\n`TC_CASE("c1")\n// FM1: stuck\n`TC_CHECK(q, "x")\nendtask\n'
    assert not tb_plan.source_problems(c, text + '// `TC_REPORT\n')
    for bad in [text.replace('REQ-001', 'REQ-002'), text.replace('tc_001_a', 'tc_002_a'),
                text.replace('`TC_CASE', '// `TC_CASE'), text.replace('// FM1: stuck', '/* // FM1: stuck */'),
                text.replace('`TC_CHECK(q, "x")', '/* `TC_CHECK(q, "x") */'), text + '`TC_REPORT',
                text + '$finish;', text.replace('// FM1: stuck', '') + '// FM1: stuck\n']:
        assert tb_plan.source_problems(c, bad)


def test_quality_problems_by_code():
    c = {"tc_id": "TC-001", "name": "a", "req_ids": [], "failure_modes": ["q stuck at 0", "q one cycle late"]}
    text = "// TC-001 | REQ-001\ntask automatic tc_001_a();\n  // FM1: stuck\n  `TC_CHECK(1'b1, \"x\")\nendtask\n"
    probs = tb_plan.quality_problems(c, text)
    assert any("constant 1" in p for p in probs) and any("FM2 (q one cycle late)" in p for p in probs) and not any("FM1 " in p for p in probs)
    assert tb_plan.quality_problems(c, "// FM1: a\n// FM2: b\n`TC_CHECK(q === 1'b1, \"x\")") == []
    assert tb_plan.quality_problems({"tc_id": "TC-001", "name": "a"}, "`TC_CHECK(q, \"x\")") == []  # (an old plan: no failure modes)
    _, warns = tb_plan.normalize([TbCase(name="a", req_ids=["REQ-001"])], {"REQ-001"})
    assert any("no failure mode" in w for w in warns)


def test_plan_and_writers_get_the_quality_skill_and_failure_modes(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
                            "failure_modes": ["q stuck"], "observe": "port q"}]]
    run_tb(eng)
    plan = [c for c in llm.calls if c.name == "tb_plan"][0]
    assert "tc-quality" in plan.prompt and any(d.name == "skills" for d in plan.add_dirs)
    g = calls(llm, "tb_g1")[0]
    assert "FM1: q stuck" in g.prompt and "Quan sát qua: port q" in g.prompt and "tc-quality" in g.shared and "tc-quality" not in g.prompt
    r = calls(llm, "tb_review_g1")[0]
    assert r.builtin_tools == ["Read", "Grep", "Glob"] and "FM1: q stuck" in r.prompt
    from q3tui.llm.roles import role_of
    assert role_of("tb_review_g1") is None  # (fresh: never the writer's session)
    tc = json.loads((tmp_path / "schemas/selected_testplan.json").read_text())["test_cases"][0]
    assert tc["failure_modes"] == ["q stuck"] and tc["observe"] == "port q" and "quality_findings" not in tc


def test_review_findings_where_a_bug_passes_are_musts_the_first_fix_takes_the_shoulds_too_then_they_are_recorded(tmp_path, tools_dir, llm):
    """The reviewer says per finding whether a bug passes the test (`bug_passes`); code makes those must (it does not grade). The first fix
    session gets the must findings and, once, the should ones; later rounds only musts; what is left is recorded."""
    eng = make_engine(tmp_path, tools_dir)
    must = {"tc_id": "TC-001", "rule": "Q2", "severity": "must", "problem": "reset check without precondition", "fix": "check the flag is set first",
            "bug": "a flag never set passes the cleared check"}
    should = {"tc_id": "TC-001", "rule": "Q4", "severity": "should", "problem": "no carry across bytes", "fix": "use 0x00FF+1"}
    later = {"tc_id": "TC-001", "rule": "Q9", "severity": "should", "problem": "message does not name the case", "fix": ""}
    llm.vlsit_review_findings = [[must, should], [later]]  # (round 1: a must and a should; after the fix: only a should)
    run_tb(eng)
    names = [c.name for c in llm.calls]
    fix = [c for c in llm.calls if c.name == "tb_fix_g1_q1"]
    assert fix and "reset check without precondition" in fix[0].prompt and "check the flag is set first" in fix[0].prompt
    assert "a flag never set passes the cleared check" in fix[0].prompt and "no carry across bytes" in fix[0].prompt
    assert fix[0].prompt.index("reset check") < fix[0].prompt.index("no carry")  # (the must first)
    assert fix[0].write_files == [tmp_path / "src/tb/tests/tc_001_a_reg.sv"]
    assert names.count("tb_review_g1") == 1 and "tb_review_g1_2" in names and "tb_fix_g1_q2" not in names  # (a should alone: no second fix)
    tcs = {t["tc_id"]: t for t in json.loads((tmp_path / "schemas/selected_testplan.json").read_text())["test_cases"]}
    assert tcs["TC-001"]["quality_findings"] == [{"rule": "Q9", "severity": "should", "problem": "message does not name the case", "bug": "", "fix": "", "owner": "test"}]
    assert "quality_findings" not in tcs["TC-002"]


def test_review_can_be_switched_off(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {review_rounds: 0}\n")
    run_tb(eng)
    assert not calls(llm, "tb_review_g1")


# -- test types, check activity, exit status, mutation and the verification report ---------------------------------------------------

def test_plan_test_types_and_functions():
    cases, warns = tb_plan.normalize([TbCase(name="a", req_ids=["REQ-001"], test_type="Constrained-Random", functions=["add", "add", " sub "],
                                             failure_modes=["x"]),
                                      TbCase(name="b", req_ids=["REQ-001"], test_type="smoke", failure_modes=["y"])], {"REQ-001"})
    assert cases[0].test_type == "constrained_random" and cases[0].functions == ["add", "sub"]
    assert cases[1].test_type == "directed" and any("unknown test_type 'smoke'" in w for w in warns)
    only = [{"tc_id": f"TC-{i:03d}", "req_ids": ["REQ-001"], "test_type": "directed", "failure_modes": ["x"]} for i in range(6)]
    w = tb_plan.plan_warnings(only, {}, set())
    assert any("only directed" in x for x in w) and any("no constrained_random" in x for x in w)
    assert any("REQ-002" in x for x in tb_plan.plan_warnings([{"tc_id": "TC-001", "req_ids": ["REQ-002"], "test_type": "stress"}], {}, set()))


def test_result_macros_count_checks_and_exit_non_zero():
    c = tb_gen.COMMON
    assert "`__FILE__" in c and "`__LINE__" in c and "TC_CHECKS %s n=%0d" in c and "TC_HIT %s %s %0d" in c and "TC_SEED %s %0d" in c
    assert "$fatal(1" in c and "if (cond) begin end else begin tc_fail_f = 1" in c  # (an X / Z condition fails, a non-zero multi-bit one passes)
    assert all("\\" not in ln for ln in c.splitlines() if ln.startswith("`define"))  # (one line per macro)


def test_judge_reads_the_checks_before_the_exit_code():
    from q3tui.flows.dv.plain.simulate import judge

    fail = "TC_DETAIL TC-001 FAIL: q was 3, expected 4\nTC_RESULT TC-001 FAIL\n"
    assert judge(fail, 1, [0], "TC-001") == ("FAIL", "q was 3, expected 4")  # (VER-08: the $fatal exit names the failed check)
    assert judge("TC_CHECKS TC-001 n=0\nTC_RESULT TC-001 PASS\n", 0, [0], "TC-001")[0] == "FAIL"   # (nothing was checked)
    assert judge("TC_CHECKS TC-001 n=2\nTC_RESULT TC-001 PASS\n", 0, [0], "TC-001") == ("PASS", "")
    assert judge("TC_RESULT TC-001 PASS\n", 0, [0], "TC-001")[0] == "FAIL"  # legacy result has no evidence of checks
    assert judge("TC_RESULT TC-001 PASS\n", 3, [0], "TC-001")[0] == "FAIL"
    good = "TC_CHECKS TC-001 n=2\nTC_RESULT TC-001 PASS\n"
    for extra in ["TC_RESULT TC-001 PASS", "TC_RESULT TC-002 FAIL", "TC_CHECKS TC-001 n=0",
                  "TC_CHECKS TC-002 n=2", "TC_DETAIL TC-001 FAIL: mismatch", "TC_CASE_FAIL TC-001 c1",
                  "TC_CASES TC-001 run=2 failed=0\nTC_CASE_RAN TC-001 c1"]:
        assert judge(good + extra + "\n", 0, [0], "TC-001")[0] == "FAIL"


def test_check_activity_maps_hits_to_checks_and_failure_modes(tmp_path):
    from q3tui.flows.dv.plain import activity

    f = tmp_path / "tc_001_a.sv"
    f.write_text("// TC-001 | REQ-001\ntask automatic tc_001_a();\n  // FM1: stuck\n  `TC_CHECK(q === 1, \"a\")\n"
                 "  if (mode) begin\n    // FM2: late\n    `TC_CHECK(q === 2,\n              \"b\")\n  end\n  // `TC_CHECK(0, \"off\")\nendtask\n")
    log = "TC_SEED TC-001 77\nTC_CHECKS TC-001 n=3\nTC_HIT TC-001 /abs/src/tb/tests/tc_001_a.sv:4 3\nTC_HIT TC-001 tb_top.sv:90 1\nTC_RESULT TC-001 PASS\n"
    a = activity.parse(log, "TC-001", f, ["q stuck", "q one cycle late"])
    assert a["checks"] == 2 and a["unreached"] == [7] and a["fm_unchecked"] == ["FM2 (q one cycle late)"] and a["seeds"] == [77]
    # (a check over several lines: the simulator may give its last line)
    b = activity.parse(log.replace("tc_001_a.sv:4 3", "tc_001_a.sv:4 3\nTC_HIT TC-001 tc_001_a.sv:8 1"), "TC-001", f, ["q stuck", "q one cycle late"])
    assert b["unreached"] == [] and b["fm_unchecked"] == []
    assert activity.parse("TC_RESULT TC-001 PASS\n", "TC-001", f) is None


def test_a_check_in_a_macro_or_in_a_guarded_helper_another_test_compiled_is_not_called_never_reached(tmp_path):
    """rv32iv: 9 passing tests listed the `TC_CHECK` of a `define (it counts at the line that uses the macro), and TC-020 its `ifndef-guarded
    helpers (only TC-019's copy is compiled: the hits are at tc_019's lines) — 26 of 43 "never reached" checks were neither."""
    from q3tui.flows.dv.plain import activity

    helper = "`ifndef H_DEF\n`define H_DEF\ntask automatic h_chk();\n  `TC_CHECK(g === e,\n    \"model\")\nendtask\n`endif\n"
    (tmp_path / "tc_001_a.sv").write_text(helper)
    f = tmp_path / "tc_002_b.sv"
    f.write_text("`define CMP(K) `TC_CHECK(rd[K] === ex[K], \\\n  \"cmp\")\n" + helper
                 + "task automatic tc_002_b();\n  `CMP(0)\n  h_chk();\n  if (bad) `TC_CHECK(0, \"tb error\")\nendtask\n")
    assert activity.checks_in(f.read_text()) == [6, 13]  # (the macro's two lines are not checks)
    log = ("TC_CHECKS TC-002 n=2\nTC_HIT TC-002 tc_002_b.sv:11 1\nTC_HIT TC-002 /abs/tests/tc_001_a.sv:5 1\nTC_RESULT TC-002 PASS\n")
    a = activity.parse(log, "TC-002", f)
    assert a["checks"] == 2 and a["unreached"] == [13]  # the guarded copy ran as tc_001's; the error guard never fired
    # (the same helper with a different check is not the one that ran)
    (tmp_path / "tc_001_a.sv").write_text(helper.replace("g === e", "g == e"))
    assert activity.parse(log, "TC-002", f)["unreached"] == [6, 13]


SIGNOFF_FLOW = """name: t
steps:
  - {id: rtl, kind: rtl_gen, options: {rules: [rtl_rule.md]}}
  - {id: testplan, kind: dv_testplan, gate: auto, deps: []}
  - {id: tb, kind: dv_tb, gate: auto, deps: [rtl, testplan]}
  - {id: simulate, kind: dv_simulate, gate: auto, deps: [tb]}
  - {id: signoff, kind: dv_signoff, gate: human, deps: [simulate]}
"""

MUTANTS = [
    {"id": "", "req_ids": ["REQ-001"], "kind": "wrong_operator", "description": "a is inverted", "file": "src/rtl/leaf_a.sv",
     "find": "reg_q <= i_a;", "replace": "reg_q <= ~i_a; /*MUT_CATCH*/"},
    {"id": "", "req_ids": ["REQ-002"], "kind": "stuck_signal", "description": "b keeps its old value after reset", "file": "src/rtl/leaf_b.sv",
     "find": "reg_q <= i_a;", "replace": "reg_q <= i_a ^ 1'b0;"},
    {"id": "", "req_ids": ["REQ-002"], "kind": "other", "description": "nowhere", "file": "src/rtl/leaf_b.sv", "find": "no such text", "replace": "x"},
]


def _signoff_engine(tmp_path, tools_dir, llm, extra_cfg=""):
    eng = make_engine(tmp_path, tools_dir, extra_cfg=extra_cfg, run_mode="mut")
    (tmp_path / "flows" / "t.yaml").write_text(SIGNOFF_FLOW)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "rtl")
    run_tb(eng)
    run_step(eng, "simulate")
    return eng


def test_signoff_mutation_catches_survives_and_hands_back(tmp_path, tools_dir, llm):
    llm.vlsit_mutants = MUTANTS
    llm.vlsit_survivors = [{"mutant_id": "M-002", "verdict": "missed", "reason": "no test reads b after the reset", "tc_id": "TC-002",
                            "request": "after reset, drive i_a and check o_y follows it one cycle later"}]
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 2}\n")
    rtl_before = (tmp_path / "src/rtl/leaf_a.sv").read_text()
    run_step(eng, "signoff")
    assert (tmp_path / "src/rtl/leaf_a.sv").read_text() == rtl_before and "MUT_CATCH" not in rtl_before  # (never the delivered RTL)
    m = json.loads((tmp_path / "schemas/dv_mutation.json").read_text())
    assert m["status"] == "done" and [x["id"] for x in m["mutants"]] == ["M-001", "M-002"] and m["rejected"] == []  # (two asked: the third is not needed)
    assert m["results"]["M-001"]["status"] == "caught" and m["results"]["M-001"]["by"] == "TC-001" and "o_y wrong" in m["results"]["M-001"]["check"]
    assert m["results"]["M-002"]["status"] == "survived" and m["score"]["score"] == 0.5
    assert m["score"]["per_req"]["REQ-001"]["status"] == "pass" and m["score"]["per_req"]["REQ-002"]["status"] == "below"
    assert (tmp_path / "build/sim/mutate/M-001/rtl/leaf_a.sv").read_text().count("MUT_CATCH") == 1
    mut = calls(llm, "dv_mutants")[0]
    assert tmp_path / "src/tb" in mut.deny_dirs and "bug-injection" in mut.prompt  # (the mutant author never sees the testbench)
    from q3tui.llm.roles import role_of
    assert role_of("dv_mutants") is None and role_of("dv_mutant_review") is None
    # the missed bug goes back to that test case, in spec terms; the loop runs tb, simulate and signoff again
    fb = eng.state.feedback["tb"]
    assert len(fb) == 1 and fb[0].startswith("[tb:TC-002] From mutation testing (M-002, REQ-002)") and "one cycle later" in fb[0]
    assert eng.state.step_meta["signoff"]["loop"] is True
    rep = json.loads((tmp_path / "schemas/dv_verification_report.json").read_text())
    cov = {c["req_id"]: c for c in rep["coverage_summary"]}
    assert cov["REQ-001"]["status"] == "verified" and cov["REQ-002"]["status"] == "partial" and cov["REQ-002"]["mutation_score"] == 0.0
    assert any(x.startswith("M-002 (REQ-002): a bug no test caught") for x in rep["not_verified"])
    assert rep["summary"]["tests_by_type"] == {"directed": 2} and "## Not verified" in (tmp_path / "reports/dv_verification_report.md").read_text()
    # nothing changed: the mutants and their results are kept (no LLM, no runs); the same mutant is not handed over twice
    eng.state.feedback.pop("tb", None)
    n_llm, n = len(llm.calls), llm.vlsit_mutant_calls
    run_step(eng, "signoff")
    assert llm.vlsit_mutant_calls == n and len(llm.calls) == n_llm and not eng.state.feedback.get("tb")


def test_a_mutants_tests_run_on_the_simulator_slots_no_mutant_uses(tmp_path, tools_dir, llm, monkeypatch):
    """rv32iv: 18 of 20 mutants were caught in 90 s; the two survivors then ran their 358 tests one at a time for 70 min beside 17 idle
    slots. A mutant runs its next tests on the free slots; its answer stays the first test in the order that fails."""
    import threading
    import time

    from q3tui.eda import tools as eda_tools

    llm.vlsit_mutants = MUTANTS
    llm.vlsit_survivors = [{"mutant_id": "M-002", "verdict": "equivalent", "reason": "the same logic"}]
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 2, sim_parallel: 4}\n")
    real, lock, now, peak, most = eda_tools.run_role, threading.Lock(), {}, {}, [0]

    def run_role(tools, name, workdir, *a, **k):
        if name != "run" or "mutate" not in str(workdir):
            return real(tools, name, workdir, *a, **k)
        key = Path(workdir).name
        with lock:
            now[key] = now.get(key, 0) + 1
            peak[key] = max(peak.get(key, 0), now[key])
            most[0] = max(most[0], sum(now.values()))
        try:
            time.sleep(0.3)
            return real(tools, name, workdir, *a, **k)
        finally:
            with lock:
                now[key] -= 1

    monkeypatch.setattr(eda_tools, "run_role", run_role)
    run_step(eng, "signoff")
    m = json.loads((tmp_path / "schemas/dv_mutation.json").read_text())
    assert m["results"]["M-001"]["status"] == "caught" and m["results"]["M-001"]["by"] == "TC-001"
    assert m["results"]["M-002"]["status"] == "survived" and m["results"]["M-002"]["ran"] == ["TC-002", "TC-001"]  # (its requirement's test first)
    assert peak["M-002"] == 2 and most[0] <= 4  # (the survivor's two tests at once; never more simulators than tb.sim_parallel)


def test_signoff_waits_for_passing_tests_and_reports_failures(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2")
    (tmp_path / "flows" / "t.yaml").write_text(SIGNOFF_FLOW)
    eng = Engine(Project.open(tmp_path))
    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b is not registered", "request": "register b"}]
    run_step(eng, "rtl")
    run_tb(eng)
    with contextlib.suppress(StepFailed):
        run_step(eng, "simulate")
    run_step(eng, "signoff")
    m = json.loads((tmp_path / "schemas/dv_mutation.json").read_text())
    assert m["status"] == "not_run" and "TC-002" in m["note"] and not calls(llm, "dv_mutants")
    rep = json.loads((tmp_path / "schemas/dv_verification_report.json").read_text())
    fa = rep["failure_analysis"]
    assert len(fa) == 1 and fa[0]["tc_ids"] == ["TC-002"] and fa[0]["category"] == "dut" and fa[0]["review"]["advisory"] is True
    assert {c["req_id"]: c["status"] for c in rep["coverage_summary"]}["REQ-002"] == "failing"


def test_signoff_requires_current_mutation_and_activity(tmp_path, tools_dir, llm):
    llm.vlsit_mutants = MUTANTS[:1]
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 1, coverage: false}\n")
    run_step(eng, "signoff")
    step = eng.by_name["signoff"]
    assert step.approval_blocker(eng) is None
    data = artifacts.read(eng.project, "dv_mutation.json")
    data["sources"] = "stale"
    artifacts.write(eng.project, "dv_mutation.json", data, check=False)
    with pytest.raises(EngineError, match="stale mutation"):
        eng.approve("signoff", force=True)
    run_step(eng, "signoff")
    assert step.approval_blocker(eng) is None
    act = tmp_path / "schemas/dv_check_activity.json"
    act.write_text('{"tests":[]}')
    run_step(eng, "signoff")
    assert "activity" in step.approval_blocker(eng)
    run_step(eng, "simulate")
    run_step(eng, "signoff")
    assert step.approval_blocker(eng) is None


def test_signoff_clean_then_stale(tmp_path, tools_dir, llm):
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 0, coverage: false}\n")
    run_step(eng, "signoff")
    step = eng.by_name["signoff"]
    assert step.approval_blocker(eng) is None
    eng.approve("signoff")
    assert eng.evaluate(step).ready
    log = tmp_path / "build/sim/tb/run_TC-001.log"
    log.write_text(log.read_text() + "TC_CHECKS TC-001 n=0\nTC_RESULT TC-001 PASS\n")
    assert not eng.evaluate(step).ready
    run_step(eng, "signoff")
    rep = artifacts.read(eng.project, "dv_verification_report.json")
    assert any("duplicate TC_RESULT" in s for s in rep["signoff_blockers"])
    with pytest.raises(EngineError):
        eng.approve("signoff", force=True)
    assert not eng._gate_ok(step, yes=True)
    run_step(eng, "simulate")
    run_step(eng, "signoff")
    assert step.approval_blocker(eng) is None
    (tmp_path / "spec/spec.md").write_text("The reset value changed")
    run_step(eng, "signoff")
    assert "stale simulation inputs" in step.approval_blocker(eng)


@pytest.mark.parametrize("source", ["test_plan.json", "selected_testplan.json"])
def test_signoff_must_blocks_even_unattended(tmp_path, tools_dir, llm, source):
    eng = _signoff_engine(tmp_path, tools_dir, llm)
    data = artifacts.read(eng.project, source)
    finding = {"tc_id": "TC-001", "severity": "must", "problem": "wrong oracle"}
    if source == "test_plan.json":
        data["review"] = [finding]
    else:
        data["test_cases"][0]["quality_findings"] = [finding]
    artifacts.write(eng.project, source, data, check=False)
    run_step(eng, "signoff")
    assert not calls(llm, "dv_mutants")
    assert "wrong oracle" in (tmp_path / "reports/dv_verification_report.md").read_text()
    assert not eng._gate_ok(eng.by_name["signoff"], yes=True)
    with pytest.raises(EngineError, match="mandatory"):
        eng.approve("signoff", force=True, auto=True)


def test_signoff_mutation_switched_off(tmp_path, tools_dir, llm):
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 0}\n")
    run_step(eng, "signoff")
    assert json.loads((tmp_path / "schemas/dv_mutation.json").read_text())["status"] == "off" and not calls(llm, "dv_mutants")
    assert "mutation: off" in "\n".join(json.loads((tmp_path / "schemas/dv_verification_report.json").read_text())["not_verified"])


# -- the function inventory and the plan reviewer -----------------------------------------------------------------------------------------

def test_plan_keeps_every_spec_function_under_its_requirement():
    from q3tui.flows.dv.plain import conformance

    required = [{"req_id": "REQ-001", "functions": ["push", "pop"]}]
    proposed = [{"req_id": "REQ-001", "functions": ["PUSH", "full"]}, {"req_id": "REQ-002", "functions": ["pop"]}]
    assert conformance.inventory_gaps({"inventory": required}, {"inventory": proposed}) == ["REQ-001: missing DV function pop"]
    merged = tb_plan.preserve_inventory(required, proposed)
    assert merged[0]["functions"] == ["push", "pop", "full"]
    assert tb_plan.preserve_inventory(required, merged) == merged
    assert tb_plan.function_gaps([{"req_ids": ["REQ-002"], "functions": ["pop"]}], merged, set()) == {
        "REQ-001": ["push", "pop", "full"]}


def test_claimed_spec_quotes_must_be_traceable():
    from q3tui.flows.dv.plain import conformance, rigor

    cases = [{"tc_id": "TC-001", "rows": [{"id": "c1", "spec_quote": "The reset value is 2."}, {"id": "c2"}]}]
    corpus = rigor.corpus_of(["The reset value is 1."])
    assert len(conformance.quote_issues(cases, corpus, strict=True)) == 2
    assert len(conformance.quote_issues(cases, corpus, strict=False)) == 1
    cases[0]["rows"][0]["spec_quote"] = "The reset value is 1."
    assert not conformance.quote_issues(cases, corpus, strict=False)


def test_function_gaps_ignore_random_tests_and_excluded_requirements():
    inv = [{"req_id": "REQ-001", "functions": ["push", "Pop", "flush"]}, {"req_id": "REQ-002", "functions": ["crc"]}]
    cases = [{"tc_id": "TC-001", "req_ids": ["REQ-001"], "functions": ["push", "pop"], "test_type": "directed"},
             {"tc_id": "TC-002", "req_ids": ["REQ-001", "REQ-002"], "functions": ["flush", "crc"], "test_type": "constrained_random"}]
    assert tb_plan.function_gaps(cases, inv, set()) == {"REQ-001": ["flush"], "REQ-002": ["crc"]}  # (a random test alone is no directed check)
    assert tb_plan.function_gaps(cases, inv, {"REQ-002"}) == {"REQ-001": ["flush"]}
    assert tb_plan.normalize_inventory([ReqFunctions(req_id="REQ-001", functions=["push", "PUSH", " "]), ReqFunctions(req_id="REQ-9", functions=["x"])],
                                       {"REQ-001"}) == [{"req_id": "REQ-001", "functions": ["push"]}]
    assert tb_plan.normalize_inventory([], {"REQ-001"}, inv[:1]) == inv[:1]  # (an answer without an inventory keeps the earlier one)


def test_inventory_functions_without_a_directed_test_are_asked_for(tmp_path, tools_dir, llm):
    llm.vlsit_tb_inventory = [{"req_id": "REQ-001", "functions": ["load", "clear"]}]
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001", "REQ-003"], "functions": ["load"]},
                           {"tc_id": "TC-002", "name": "b_reg", "req_ids": ["REQ-002"], "functions": ["clear"], "test_type": "constrained_random"}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    plans = [c for c in llm.calls if c.name == "tb_plan_g1"]
    assert len(plans) == 2 and "REQ-001: clear — no directed test" in plans[1].prompt and "Chức năng (inventory)" in plans[1].prompt
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert plan["inventory"] == [{"req_id": "REQ-001", "functions": ["load", "clear"]}] and plan["function_gaps"] == {"REQ-001": ["clear"]}


def test_the_plan_reviewer_is_fresh_and_its_must_findings_go_back_to_the_planner(tmp_path, tools_dir, llm):
    llm.vlsit_plan_review_findings = [[{"tc_id": "TC-001", "rule": "Q1", "severity": "must", "problem": "FM2 cannot fail: the op is commutative",
                                        "fix": "drop FM2"}, {"tc_id": "TC-404", "problem": "unknown test case"}], []]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    names = [c.name for c in llm.calls if c.name.startswith("tb_plan")]
    assert names == ["tb_plan_questions", "tb_plan", "tb_plan_g1", "tb_plan_review", "tb_plan", "tb_plan_review_2"]
    again = [c for c in llm.calls if c.name == "tb_plan"][1].prompt
    assert "Reviewer độc lập" in again and "FM2 cannot fail" in again and "TC-404" not in again
    review = next(c for c in llm.calls if c.name == "tb_plan_review")
    assert "tc-quality" in review.prompt and review.output_model is TbReview
    assert json.loads((tmp_path / "schemas" / "test_plan.json").read_text())["review"] == []


def test_later_planner_and_reviewer_calls_see_the_questions_already_asked():
    from q3tui.flows.dv.plain import task as tb_prompts

    base = dict(reqs=[("REQ-001", "functional", "x")], spec_files=["spec/spec.md"])
    p = tb_prompts.plan_prompt(**base, params={}, top="t", previous=None, changes=[], answers={}, settled="", feedback=[], uncovered=[],
                               asked=["What is the reset value of CTRL?"])
    assert "KHÔNG hỏi lại" in p and "reset value of CTRL" in p
    r = tb_prompts.plan_review_prompt(**base, inventory=[], cases=[], excluded=[], asked=["Q?"])
    assert "Câu hỏi đang mở" in r
    assert "Câu hỏi đang mở" not in tb_prompts.plan_prompt(**base, params={}, top="t", previous=None, changes=[], answers={}, settled="",
                                                            feedback=[], uncovered=[])


# -- Q&A first: the spec's open points are asked, all at once, before any plan -------------------------------------------------------------

def test_the_plan_waits_for_the_q_and_a_then_one_more_sweep_then_plans(tmp_path, tools_dir, llm):
    llm.vlsit_qa = [[{"q": "Is the counter width 8 or 16 bits?", "default": "16"}, {"q": "May the testbench probe the FSM state? If so, which encoding?",
                     "default": "no"}], [{"q": "With 16 bits: does it wrap or saturate?", "default": "wrap"}], []]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    assert [c.name for c in llm.calls if c.name.startswith("tb_plan")] == ["tb_plan_questions"]  # no plan yet
    qs = eng.by_name["testplan"].question_list(eng)
    assert [q["question"][:20] for q in qs] == ["Is the counter width", "May the testbench pr"] and all(q["blocking"] for q in qs)
    assert not (tmp_path / "schemas" / "test_plan.json").exists()
    eng.answer(qs[0]["id"], "16")
    run_step(eng, "testplan")  # one still open: no sweep, no plan
    assert [c.name for c in llm.calls if c.name.startswith("tb_plan")] == ["tb_plan_questions"]
    eng.answer_all()
    run_step(eng, "testplan")  # all answered: a second sweep asks what the answers opened
    assert [c.name for c in llm.calls if c.name.startswith("tb_plan")] == ["tb_plan_questions", "tb_plan_questions_2"]
    sweep2 = llm.calls[-1].prompt
    assert "Is the counter width 8 or 16 bits? → 16" in sweep2
    eng.answer_all()
    run_step(eng, "testplan")  # round limit reached: the plan
    names = [c.name for c in llm.calls if c.name.startswith("tb_plan")]
    assert names[:3] == ["tb_plan_questions", "tb_plan_questions_2", "tb_plan"] and "tb_plan_questions_3" not in names
    plan_call = next(c for c in llm.calls if c.name == "tb_plan")
    assert "Q&A trước plan đã xong" in plan_call.prompt and "(With 16 bits: does it wrap or saturate?): wrap" in plan_call.prompt
    assert (tmp_path / "schemas" / "test_plan.json").exists()
    assert len(eng.by_name["testplan"].question_list(eng)) == 3  # the Q&A's questions stay in the file, answered


def _unattended(eng, **kw):
    return anyio.run(lambda: eng.run(yes=True, **kw))


@pytest.mark.parametrize("flow", ["dvspec", "testplan"])
def test_an_unattended_run_takes_the_defaults_and_goes_on_in_the_same_run(tmp_path, tools_dir, llm, flow):
    """aes, pwm, rv_timer, wdt: `--yes` took the Q&A's defaults, dvspec stayed done with no DV spec written, and every run stopped at testplan."""
    eng = dv_engine(tmp_path, tools_dir) if flow == "dvspec" else make_engine(tmp_path, tools_dir)
    llm.vlsit_qa = [[{"q": "Wrap or saturate?", "default": "wrap"}], [{"q": "Wrap to 0 or to 1?", "default": "to zero"}]]
    sweep = "tb_dvspec_questions" if flow == "dvspec" else "tb_plan_questions"
    assert _unattended(eng, stop="testplan") == "complete"
    assert [c.name for c in llm.calls if c.name.startswith(sweep)] == [sweep, f"{sweep}_2"]      # (the rounds stay bounded)
    assert (tmp_path / "schemas" / "test_plan.json").is_file() and (flow == "testplan" or (tmp_path / "schemas" / "dv_spec.json").is_file())
    writer = next(c for c in llm.calls if c.name == ("tb_dvspec_groups" if flow == "dvspec" else "tb_plan"))
    assert "Wrap or saturate?): wrap" in writer.prompt and "Wrap to 0 or to 1?): to zero" in writer.prompt  # (the accepted defaults reach it)
    assert writer.prompt.count("not answered by the user: call it an accepted default") == 2     # (as defaults: the DV spec said "User answer")
    n = len(llm.calls)
    assert _unattended(eng, stop="testplan") == "complete" and len(llm.calls) == n               # (nothing left: nothing runs again)


def test_a_project_already_stopped_after_its_questions_goes_on(tmp_path, tools_dir, llm):
    eng = dv_engine(tmp_path, tools_dir)
    llm.vlsit_qa = [[{"q": "Wrap or saturate?", "default": "wrap"}]]
    run_step(eng, "dvspec")
    step = eng.by_name["dvspec"]
    assert eng.evaluate(step).status == "done" and not step.qa_closed(eng)                       # (open: it waits for you, it does not run again)
    eng.state.step_meta["dvspec"]["qa"].pop("waiting")                                           # (as a version before the flag left it)
    eng.approve("dvspec", force=True)
    assert eng.evaluate(step).status == "stale" and "still to write" in eng.evaluate(step).detail
    assert _unattended(eng, stop="testplan") == "complete" and (tmp_path / "schemas" / "dv_spec.json").is_file()


def test_a_changed_spec_that_asks_again_updates_the_dv_spec_too(tmp_path, tools_dir, llm):
    """The DV spec exists: only the flag says that the last run ended at the questions."""
    eng = dv_engine(tmp_path, tools_dir)
    assert _unattended(eng, stop="dvspec") == "complete"
    f = tmp_path / "schemas" / "structured_spec.json"
    data = json.loads(f.read_text())
    data["requirements"][0]["text"] += " It wraps."
    f.write_text(json.dumps(data))
    llm.calls.clear()
    llm.vlsit_qa = [[{"q": "Wraps to what?", "default": "zero"}]]
    assert _unattended(eng, start="dvspec", stop="dvspec") == "complete"
    names = [c.name for c in llm.calls]
    assert names[0] == "tb_dvspec_questions" and "tb_dvspec_update" in names


def test_an_empty_sweep_goes_straight_to_the_plan(tmp_path, tools_dir, llm):
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    assert [c.name for c in llm.calls if c.name.startswith("tb_plan")][:2] == ["tb_plan_questions", "tb_plan"]
    llm.calls.clear()
    run_step(eng, "testplan")  # nothing changed: no new sweep
    assert not [c for c in llm.calls if c.name.startswith("tb_plan_questions")]


def test_the_tb_top_digest_keeps_declarations_and_prototypes_but_not_bodies():
    from q3tui.flows.dv.plain import topapi

    src = """module tb_top;
  // ----------------------------------------
  localparam int   TB_W   = 8;      // width
  int unsigned     tb_err_cnt = 0;  // violations
`define TB_DUT dut.u_core
  always @(posedge clk) begin : mon_bus
    if (x) begin
      tb_err_cnt <= tb_err_cnt + 1;
    end
  end
  // bus_wr(addr, data): one write
  task automatic bus_wr(input logic [7:0] addr,
                        input logic [7:0] data);
    secret_body_line = 1;
  endtask
  function automatic int f(input int a);
    return a + 1;
  endfunction
endmodule
"""
    d = topapi.digest(src)
    assert "3: localparam int TB_W = 8; // width" in d and "`define TB_DUT" in d and "tb_err_cnt = 0" in d
    assert "11: // bus_wr(addr, data): one write" in d and "13: input logic [7:0] data);" in d
    assert "secret_body_line" not in d and "tb_err_cnt + 1" not in d and "return a + 1" not in d
    assert "body: lines 7–10" in d and "body: lines 14–14" in d and "-----" not in d
    assert "endmodule" in d


def test_a_plan_patch_changes_only_the_cases_it_names_and_keeps_the_rest():
    prev = [{"tc_id": "TC-001", "name": "a", "req_ids": ["REQ-001"]}, {"tc_id": "TC-002", "name": "b", "req_ids": ["REQ-002"]},
            {"tc_id": "TC-003", "name": "c", "req_ids": ["REQ-003"]}]
    out = tb_plan.apply_patch(prev, [TbCase(tc_id="TC-002", name="b2", req_ids=["REQ-002"]), TbCase(name="d", req_ids=["REQ-004"])], ["TC-003"])
    assert [(c.tc_id, c.name) for c in out] == [("TC-001", "a"), ("TC-002", "b2"), ("", "d")]
    assert tb_plan.merge_inventory([{"req_id": "REQ-001", "functions": ["x"]}, {"req_id": "REQ-002", "functions": ["y"]}],
                                   [{"req_id": "REQ-002", "functions": ["y", "z"]}, {"req_id": "REQ-005", "functions": ["w"]}]) == [
        {"req_id": "REQ-001", "functions": ["x"]}, {"req_id": "REQ-002", "functions": ["y", "z"]}, {"req_id": "REQ-005", "functions": ["w"]}]


def test_answering_the_compile_question_does_not_rewrite_every_test_case(tmp_path, tools_dir, llm):
    # rv32iv: answering "it does not compile: run tb again" changed every test case's hash, and all 68 were written again
    llm.vlsit_tc_always_bad = {"tc_001_a_reg.sv": 1}
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {max_fix_attempts: 1}\n")
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    qid = eng.by_name["tb"].question_list(eng)[0]["id"]
    llm.vlsit_tc_always_bad = {}
    eng.answer(qid, "run tb again")
    n = len(llm.calls)
    run_tb(eng)
    later = [c.name for c in llm.calls[n:]]
    assert not [x for x in later if x.startswith(("tb_g", "tb_top"))]  # (only the broken file is fixed)
    assert "tb_fix_tc_001_a_reg" in later


def test_the_verification_matrix_lists_every_cell_and_what_covers_it():
    from q3tui.flows.dv.plain.plan import TbGroup, TbNA, TbRandom, TbRow

    groups, w = tb_plan.normalize_groups([
        TbGroup(name="FIFO Flags", req_ids=["REQ-001", "REQ-9"], controls=["fifo_en"], random_domains=["push_pop_seq"], shares=["apb"],
                not_applicable=[TbNA(function="flush", kind="error", reason="flush has no illegal form"), TbNA(function="pop", kind="boundary", reason="")]),
        TbGroup(name="apb_regs", req_ids=["REQ-002", "REQ-001"], shares=["APB"], live_settings=["thresh"])], {"REQ-001", "REQ-002"})
    assert [g["name"] for g in groups] == ["fifo_flags", "apb_regs"] and groups[1]["req_ids"] == ["REQ-002"]  # (one group per requirement)
    assert any("REQ-9" in x for x in w) and len(groups[0]["not_applicable"]) == 1  # (an n/a without a reason does not count)
    inv = [{"req_id": "REQ-001", "functions": ["push", "pop", "flush"]}, {"req_id": "REQ-002", "functions": ["csr_write"]}]
    rows = [TbRow(function=f, kind=k) for f in ("push", "pop") for k in ("normal", "error")] + [TbRow(function="push", kind="boundary"),
                                                                                                TbRow(function="fifo_en", kind="idle"), TbRow(function="pop", kind="reset")]
    cases, _ = tb_plan.normalize([TbCase(name="flags", group="fifo_flags", req_ids=["REQ-001"], rows=rows,
                                         random=TbRandom(domain="push_pop_seq", oracle="queue model"))], {"REQ-001", "REQ-002"})
    c = cases[0].model_dump()
    assert [r["id"] for r in c["rows"]] == [f"c{k}" for k in range(1, 8)] and c["functions"] == ["push", "pop"]
    mat = tb_plan.matrix([c], groups, inv, set())
    wrong = tb_plan.matrix([{**c, "req_ids": ["REQ-002"]}], groups, inv, set())
    assert "push: normal" in tb_plan.matrix_gaps(wrong)["fifo_flags"]
    gaps = tb_plan.matrix_gaps(mat)
    assert gaps["fifo_flags"] == ["pop: boundary", "flush: normal", "flush: boundary", "stress"]
    assert gaps["apb_regs"] == ["csr_write: normal", "csr_write: boundary", "csr_write: error", "reset", "stress", "thresh: live_change",
                                "interaction with fifo_flags (shares apb)"]  # (a pair is asked of one of its groups)
    cell = next(x for x in mat[0]["cells"] if x["kind"] == "random")
    assert cell["status"] == "covered" and cell["by"] == ["TC-001"]
    s = tb_plan.matrix_summary(mat)
    assert s["na"] == 1 and s["covered"] + s["na"] + s["missing"] == s["cells"]
    # a combined test of both groups covers the interaction; a requirement in no group is reported
    both = {**c, "tc_id": "TC-002", "group": "apb_regs", "with_groups": ["fifo_flags"], "rows": [], "random": None}
    assert "interaction with fifo_flags (shares apb)" not in tb_plan.matrix_gaps(tb_plan.matrix([c, both], groups, inv, set()))["apb_regs"]
    assert tb_plan.ungrouped(groups, {"REQ-001", "REQ-002", "REQ-003"}, set()) == ["REQ-003"]
    assert tb_plan.merge_groups(groups, [{**groups[1], "req_ids": ["REQ-002", "REQ-001"]}])[0]["req_ids"] == []  # (moved to the new group)


def test_a_planned_case_and_random_part_must_be_in_the_test_file():
    c = {"tc_id": "TC-001", "name": "a", "rows": [{"id": "c1", "function": "push", "kind": "normal"}, {"id": "c2", "function": "pop", "kind": "error"}],
         "random": {"domain": "seq", "oracle": "model", "count": 50}}
    probs = tb_plan.quality_problems(c, '`TC_CASE("c1") `TC_CHECK(q === 1, "x")')
    assert any("c2 (pop: error)" in p and "c1" not in p.split(":", 1)[1].split("(")[0] for p in probs)
    assert any("tc_rand_n" in p for p in probs)
    ok = '`TC_CASE("c1") `TC_CASE( "c2") s = tc_seed(1); `TC_SEED(s) for (int i = 0; i < tc_rand_n(50); i++) `TC_CHECK(q === 1, "x")'
    assert tb_plan.quality_problems(c, ok) == []


def test_case_results_are_parsed_per_test():
    from q3tui.flows.dv.plain import activity

    log = "TC_CHECKS TC-001 n=6\nTC_CASES TC-001 run=6 failed=2\nTC_CASE_FAIL TC-001 c2\nTC_CASE_FAIL TC-001 r1\nTC_RESULT TC-001 FAIL\n"
    a = activity.parse(log, "TC-001", None)
    assert a["cases"] == {"run": 6, "failed": 2, "failed_ids": ["c2", "r1"]}
    assert "cases" not in activity.parse("TC_CHECKS TC-002 n=1\n", "TC-002", None)
    assert "TC_CASE(id)" in tb_gen.COMMON and "function automatic int tc_rand_n" in tb_gen.COMMON


def test_an_empty_later_field_leaves_a_test_hash_unchanged():
    # (an old plan read again gets group / rows / random as empty values: no test is rewritten for it)
    assert set(tb_plan.LATER_FIELDS) == {"group", "with_groups", "rows", "random"}
    old = {"tc_id": "TC-001", "name": "a", "req_ids": ["REQ-001"]}
    new = {**old, "group": "", "with_groups": [], "rows": [], "random": None}
    strip = lambda c: {k: v for k, v in c.items() if not (k in tb_plan.LATER_FIELDS and not v)}  # noqa: E731 (as PlainTestbench._tc_hash)
    assert strip(new) == old


def test_the_matrix_has_one_order_whatever_the_hash_seed():
    """rv32iv: the groups that share a resource came in a set's order: answering a question rewrote test_plan.json and tb, prepare and signoff went stale."""
    import os
    import subprocess
    import sys

    code = ("import json; from q3tui.flows.dv.plain import plan; gs = [{'name': n, 'req_ids': [], 'shares': ['bus']} for n in "
            "('uart', 'csr', 'dma', 'irq', 'mem', 'alu')]; print(json.dumps(plan.matrix([], gs, [], set())))")
    outs = [subprocess.run([sys.executable, "-c", code], env={**os.environ, "PYTHONHASHSEED": s}, capture_output=True, text=True, check=True).stdout
            for s in ("1", "2", "3")]
    assert len(set(outs)) == 1
    a = json.loads(outs[0])
    b = [{**g, "cells": g["cells"][::-1]} for g in a]
    assert a != b and tb_plan.same_matrix(a, b)
    b[0]["cells"][0] = {**b[0]["cells"][0], "status": "covered"}
    assert not tb_plan.same_matrix(a, b)


def test_a_new_plan_is_a_matrix_then_one_batch_per_group_and_missing_cells_go_back_to_their_group(tmp_path, tools_dir, llm):
    llm.vlsit_tb_groups = [{"name": "regs", "title": "the registers", "req_ids": ["REQ-001", "REQ-002", "REQ-003"], "controls": ["reg_en"],
                            "not_applicable": [{"function": "", "kind": k, "reason": "fake"} for k in ("reset", "stress")]}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
                            "rows": [{"id": "c1", "function": "reg_en", "kind": "normal"}]}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    names = [c.name for c in llm.calls if c.name.startswith("tb_plan") and not c.name.startswith(("tb_plan_questions", "tb_plan_review"))]
    assert names == ["tb_plan", "tb_plan_g1", "tb_plan_g1"]
    again = [c for c in llm.calls if c.name == "tb_plan_g1"][1].prompt
    assert "reg_en: idle" in again and "Test hiện có của group" in again and "a_reg" in again
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert plan["groups"][0]["name"] == "regs" and plan["test_cases"][0]["group"] == "regs"
    assert plan["matrix_summary"]["missing"] == 1 and any(w.startswith("matrix: 1 cell") for w in plan["warnings"])


def test_a_long_gap_list_is_asked_for_in_pieces_and_only_again_while_a_round_covers_something(tmp_path, tools_dir, llm, monkeypatch):
    from q3tui.flows.dv.plain import planning

    monkeypatch.setattr(planning, "GAP_CELLS", 1)
    llm.vlsit_tb_groups = [{"name": "regs", "title": "the registers", "req_ids": ["REQ-001", "REQ-002", "REQ-003"], "controls": ["reg_en"]}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
                            "rows": [{"id": "c1", "function": "reg_en", "kind": "normal"}]}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    names = [c.name for c in llm.calls if c.name.startswith("tb_plan_g")]
    # idle, reset, stress missing: one call each, in parallel; the fake covers nothing new, so no second round
    assert names[0] == "tb_plan_g1" and sorted(names[1:]) == ["tb_plan_g1_c1", "tb_plan_g1_c2", "tb_plan_g1_c3"]
    piece = next(c for c in llm.calls if c.name == "tb_plan_g1_c2").prompt
    assert "Đây là một phần của danh sách còn thiếu" in piece and piece.count("\n- regs") + piece.count("reg_en: idle") <= 2
    matrix = next(c for c in llm.calls if c.name == "tb_plan").prompt
    assert "Group nhỏ: khoảng 5 requirement và 100 ô" in matrix


# -- a large plan: reviewed in parallel parts, each with its own tests in full ------------------------------------------------------------

def test_the_plan_review_is_split_by_group_and_each_part_reads_its_tests_in_full():
    from q3tui.flows.dv.plain import task as tb_prompts

    def tc(i: int, g: str, n: int) -> dict:
        return {"tc_id": f"TC-{i:03d}", "name": f"t{i}", "group": g, "req_ids": [f"REQ-00{1 if g == 'a' else 2}"], "description": "d",
                "rows": [{"id": f"c{k + 1}", "function": f"f{k}", "kind": "normal", "stimulus": "s", "expect": f"e{i}_{k}"} for k in range(n)]}

    cases = [tc(1, "a", 100), tc(2, "a", 100), tc(3, "b", 100), tc(4, "b", 300)]
    chunks = tb_plan.review_chunks(cases, {c["tc_id"] for c in cases})
    assert chunks == [{"TC-001", "TC-002"}, {"TC-003"}, {"TC-004"}]  # (whole groups together; a group too big is split)
    assert tb_plan.review_chunks(cases, {"TC-003"}) == [{"TC-003"}]
    groups = [{"name": "a", "title": "A", "req_ids": ["REQ-001"]}, {"name": "b", "title": "B", "req_ids": ["REQ-002"]}]
    inv = [{"req_id": "REQ-001", "functions": ["fa"]}, {"req_id": "REQ-002", "functions": ["fb"]}]
    p = tb_prompts.plan_review_prompt(reqs=[("REQ-001", "f", "x"), ("REQ-002", "f", "y")], spec_files=["spec/spec.md"], inventory=inv, cases=cases,
                                      excluded=[], changed=chunks[0], groups=groups, whole=True, part=(1, 3))
    assert "phần 1/3" in p and "e1_0" in p and "e2_99" in p and "e3_0" not in p  # (its tests in full, the others one line)
    assert "- TC-003 t3 [b] → REQ-002" in p and "REQ-001: fa" in p and "REQ-002: fb" not in p and "`b` — B (review riêng)" in p
    assert "CẬP NHẬT" not in p and "test_plan.json" not in p  # (no pointer to the whole file: a reviewer read it)


def test_the_planning_prompts_name_the_spec_files_the_row_kinds_and_the_requirement_ids():
    from q3tui.flows.dv.plain import task as tb_prompts

    g = {"name": "a", "title": "A", "req_ids": ["REQ-001"]}
    p = tb_prompts.group_plan_prompt(group=g, reqs=[("REQ-001", "f", "x", "")], params={}, spec_files=["spec/spec.md"], answers={}, settled="",
                                     feedback=[], skills="", groups=[g], inventory=[], cases=[])
    assert "`spec/spec.md` (Grep / Read các file này" in p and "không Grep cả thư mục" in p
    assert "live_change" in p and "KHÔNG phải một hàng" in p and "nhãn viết trong văn bản spec" in p
    schema = json.dumps(tb_plan.TbGroupPlan.model_json_schema())
    assert '"enum": ["normal", "boundary", "error", "reset", "idle", "live_change", "stress", "interaction"]' in schema
    # a review fix: the tests the findings name in full, the rest one line
    prev = [{"tc_id": "TC-001", "name": "a", "req_ids": ["REQ-001"], "rows": [{"id": "c1", "function": "f", "kind": "normal", "stimulus": "S1", "expect": "EXPECT_ONE"}]},
            {"tc_id": "TC-002", "name": "b", "req_ids": ["REQ-001"], "rows": [{"id": "c1", "function": "f", "kind": "boundary", "stimulus": "S2", "expect": "EXPECT_TWO"}]}]
    fix = tb_prompts.plan_prompt(reqs=[("REQ-001", "f", "x")], params={}, spec_files=[], top=None, previous=prev, changes=[], answers={}, settled="",
                                 feedback=[], uncovered=[], detail={"TC-002"})
    assert "EXPECT_TWO" in fix and "EXPECT_ONE" not in fix and "- TC-001 a [directed] → REQ-001:  (1 case(s))" in fix


def test_the_tb_option_groups_writes_only_those_groups_tests(tmp_path, tools_dir, llm):
    """A pilot: `pipeline.step_options.tb.groups` — only those plan groups' tests are written and compiled; an unknown group is an error."""
    llm.vlsit_tb_plans = [[{"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001"]},
                           {"tc_id": "TC-002", "name": "b_reg", "req_ids": ["REQ-002", "REQ-003"]}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    p = tmp_path / "schemas" / "test_plan.json"
    plan = json.loads(p.read_text())
    plan["test_cases"][1]["group"] = "other"
    plan["groups"].append({"name": "other", "title": "", "req_ids": []})
    p.write_text(json.dumps(plan))
    eng.by_name["tb"].options = {**eng.by_name["tb"].options, "groups": ["main"]}
    run_step(eng, "tb")
    assert (tmp_path / "src/tb/tests/tc_001_a_reg.sv").is_file() and not (tmp_path / "src/tb/tests/tc_002_b_reg.sv").exists()
    sel = {c["tc_id"]: c for c in json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())["test_cases"]}
    assert sel["TC-001"]["selected"] and not sel["TC-002"]["selected"]
    eng.by_name["tb"].options = {**eng.by_name["tb"].options, "groups": ["nope"]}
    with pytest.raises(StepFailed, match="no such plan group: nope"):
        run_step(eng, "tb", regenerate=True)


def test_the_planner_never_reads_the_plan_it_writes_and_a_batch_test_keeps_its_group(tmp_path, tools_dir, llm):
    """A regenerate's group batches read the old test_plan.json and copied its tests with groups the new plan has none of."""
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "group": "an_old_group", "req_ids": ["REQ-001", "REQ-002", "REQ-003"]}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert {c["group"] for c in plan["test_cases"]} <= {g["name"] for g in plan["groups"]}
    for c in llm.calls:
        if c.name.startswith("tb_plan"):
            assert (tmp_path / "schemas" / "test_plan.json").resolve() in [d.resolve() for d in c.deny_dirs], c.name


# -- strict planning (tb.rigor: strict): quotes, numbers, formulas, verifier votes ------------------------------------------------------

def test_a_formula_too_large_is_an_error_not_a_huge_number():
    # (a weaker model's `pack(0xFFFFFFFF, …)`, the width last: a 4-billion-bit number per row, and the run killed for memory)
    import pytest

    from q3tui.flows.dv.plain import rigor

    for expr in ["pack(0xFFFFFFFF, 0x80000000, 1)", "1 << 10**12", "mask(5, 1 << 40)", "lane(1, 8, 10**9)", "2 ** 10**6", "(1 << 4000) * (1 << 4000)",
                 "sext(1, 0)"]:
        with pytest.raises(rigor.FormulaError):
            rigor.evaluate(expr, {})
    with pytest.raises(rigor.FormulaError, match="the width first"):
        rigor.evaluate("pack(0xFFFFFFFF, 8, 1)", {})
    assert rigor.evaluate("pack(32, 0xFFFFFFFF, 0x80000000)", {}) == 0x80000000FFFFFFFF
    assert rigor.evaluate("(1 << 1024) - 1", {}) == 2**1024 - 1 and rigor.evaluate("mask(-1, 4096)", {}) == 2**4096 - 1
    text, errors, _ = rigor.resolve("{pack(0xFFFFFFFF, 1)}", {})
    assert errors and "width" in errors[0]


def test_rigor_quotes_numbers_and_formulas_are_checked_by_code():
    from q3tui.flows.dv.plain import rigor

    corpus = rigor.corpus_of(["# Spec\nThe **register** resets to `0x5A` after reset.\nWrites while busy are ignored."])
    assert rigor.quote_problem("The register resets to 0x5A after reset.", corpus) is None
    assert rigor.quote_problem("the register resets … after reset", corpus) is None  # (a part skipped)
    assert "not in the spec" in rigor.quote_problem("The register resets to 0x5B after reset.", corpus)
    assert rigor.quote_problem("", corpus) == "no spec quote" and "too short" in rigor.quote_problem("reset", corpus)
    assert rigor.numbers("TC-057 c2: rd=16, 8'h80, 0x10 and x5 at REQ-054") == {16, 128, 0x10}
    names = rigor.param_values({"PARA_VLEN": "128", "W": "8'h10", "EN": "true", "NAME": "abc"})
    assert names == {"PARA_VLEN": 128, "W": 16, "EN": 1}
    assert rigor.evaluate("PARA_VLEN // 32 * 2", names) == 8 and rigor.evaluate("pack(8, 1+4, 2+4)", names) == 0x0605
    assert rigor.evaluate("sext(0x80, 8)", names) == -128 and rigor.evaluate("lane(0x04030201, 8, 2)", names) == 3
    with pytest.raises(rigor.FormulaError):
        rigor.evaluate("__import__('os')", names)
    text, errors, given = rigor.resolve("vl = {PARA_VLEN // 32}, then 99 (= PARA_VLEN // 8)", names)
    assert text == "vl = 4 (= PARA_VLEN // 32), then 16 (= PARA_VLEN // 8)" and not errors and given == {4, 16}  # (code's value wins)
    assert rigor.resolve(text, names)[0] == text  # (idempotent)
    row = {"id": "c1", "stimulus": "write 0x33", "expect": "q = 0x5A, then 0x33, then 7", "spec_quote": "The register resets to 0x5A after reset."}
    probs = rigor.row_problems(row, corpus=corpus, names=names, context_numbers=set())
    assert len(probs) == 1 and "number(s) 7" in probs[0]
    groups = [{"name": "g", "not_applicable": [{"function": "", "kind": "stress", "reason": "r", "spec_quote": "Writes while busy are ignored."},
                                               {"function": "f", "kind": "error", "reason": "none", "spec_quote": ""}]}]
    _by_tc, by_group = rigor.plan_problems([], groups, corpus=corpus, params={}, req_text={})
    assert [n["kind"] for n in groups[0]["not_applicable"]] == ["stress"] and "n/a f: error rejected" in by_group["g"][0]


def test_rigor_votes_a_majority_and_keeps_a_tests_problems_in_one_piece():
    from q3tui.flows.dv.plain import rigor

    ok = rigor.TbVerdict(rows=[rigor.RowVerdict(id="c1", supported=True, can_fail=True, complete=True)])
    bad = rigor.TbVerdict(rows=[rigor.RowVerdict(id="c1", supported=False, can_fail=True, complete=True, problem="spec says 4")])
    assert rigor.verdict_problems("TC-001", [ok, bad, ok]) == []
    assert rigor.verdict_problems("TC-001", [bad, bad, ok]) == ["TC-001 c1: not supported by the spec: spec says 4"]
    assert rigor.votes_agree(ok, ok) and not rigor.votes_agree(ok, bad)
    lines = ["TC-001 c1: a", "TC-001 c2: b", "TC-001 c3: c", "TC-002 c1: d"]
    assert rigor.pieces(lines, 2, key=rigor.tc_of) == [lines[:3], lines[3:]]


def test_a_strict_plan_quotes_the_spec_computes_its_numbers_and_is_verified_by_votes(tmp_path, tools_dir, llm):
    """tb.rigor strict: a row whose quote is not in the spec and whose number has no source goes back to its group; the fixed one's formula is
    computed by code; each test is verified by two votes (a third only when they disagree); no plan-wide review."""
    spec_text = "# demo spec\nThe register resets to 0x5A after reset.\nThe block has no stress mode and no reset of a running operation.\n"
    na = [{"function": "", "kind": k, "reason": "none", "spec_quote": "The block has no stress mode and no reset of a running operation."}
          for k in ("reset", "stress")]
    llm.vlsit_tb_groups = [{"name": "regs", "title": "the registers", "req_ids": ["REQ-001", "REQ-002", "REQ-003"], "not_applicable": na}]
    bad = {"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
           "rows": [{"id": "c1", "function": "reg", "kind": "normal", "stimulus": "reset", "expect": "q = 0x5B", "spec_quote": "The register resets to 0x5B."}]}
    good = {"tc_id": "TC-001", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
            "rows": [{"id": "c1", "function": "reg", "kind": "normal", "stimulus": "reset", "expect": "q = 0x5A, width {PR_W * 2}",
                      "spec_quote": "The register resets to 0x5A after reset."}]}
    llm.vlsit_tb_plans = [[bad], [good]]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {rigor: strict}\n")
    (tmp_path / "spec" / "spec.md").write_text(spec_text)
    run_step(eng, "testplan")
    names = [c.name for c in llm.calls if c.name.startswith("tb_plan") and c.name != "tb_plan_questions"]
    assert names == ["tb_plan", "tb_plan_g1", "tb_plan_g1", "tb_plan_verify_1", "tb_plan_verify_1_v2"]
    first, fix = [c.prompt for c in llm.calls if c.name == "tb_plan_g1"]
    assert "Quy tắc chặt" in first and "spec_quote" in first and "REQ-001: no test case covers it" in first
    assert "Vấn đề code / người kiểm tìm thấy" in fix and "TC-001 c1: the spec quote is not in the spec" in fix and "number(s) 0x5B" in fix
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert plan["test_cases"][0]["rows"][0]["expect"] == "q = 0x5A, width 16 (= PR_W * 2)"
    assert plan["review"] == [] and not any(c.name.startswith("tb_plan_review") for c in llm.calls)


def test_a_strict_verifier_majority_sends_a_row_back_and_a_round_that_fixes_nothing_stops(tmp_path, tools_dir, llm):
    q = "The register resets to 0x5A after reset."
    llm.vlsit_tb_groups = [{"name": "regs", "title": "", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
                            "not_applicable": [{"function": "", "kind": k, "reason": "none", "spec_quote": q} for k in ("reset", "stress")]}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001", "REQ-002", "REQ-003"],
                            "rows": [{"id": "c1", "function": "reg", "kind": "normal", "stimulus": "reset", "expect": "q = 0x5A", "spec_quote": q}]}]]
    llm.vlsit_verdicts = [{"c1"}, set(), {"c1"}]  # (votes 1 and 2 disagree: a third; 2 of 3 flag c1)
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {rigor: strict}\n")
    (tmp_path / "spec" / "spec.md").write_text("# demo spec\n" + q + "\n")
    run_step(eng, "testplan")
    verify = [c.name for c in llm.calls if c.name.startswith("tb_plan_verify")]
    assert verify == ["tb_plan_verify_1", "tb_plan_verify_1_v2", "tb_plan_verify_1_v3"]  # (the fix changed nothing: not verified again)
    fix = [c.prompt for c in llm.calls if c.name == "tb_plan_g1"][1]
    assert "TC-001 c1: not supported by the spec: the spec says otherwise" in fix
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert [f["problem"] for f in plan["review"]] == ["TC-001 c1: not supported by the spec: the spec says otherwise"]


# -- streaming (tb.stream): waves, your review of each test, the approved tests built and run meanwhile ---------------------------------


def test_a_tests_review_holds_for_the_test_as_it_was_reviewed():
    from types import SimpleNamespace

    from q3tui.flows.dv.plain import review

    import tempfile

    with tempfile.TemporaryDirectory() as d:
        proj = SimpleNamespace(schemas_dir=Path(d))
        a = {"tc_id": "TC-001", "name": "a", "description": "x", "group": "g"}
        b = {"tc_id": "TC-002", "name": "b", "description": "y", "group": "g"}
        review.decide(proj, [a], "approved")
        review.decide(proj, [b], "sent_back", "the expected value is wrong")
        e = review.load(proj)
        assert [review.status_of(c, e) for c in (a, b)] == ["approved", "sent_back"]
        assert review.sent_back([a, b], e) == {"TC-002": "the expected value is wrong"}
        changed = {**a, "description": "changed by the planner"}
        assert review.status_of(changed, e) == "changed" and review.open_count([changed, b], e) == 1  # (an approval never covers what you did not read)
        assert review.status_of({"tc_id": "TC-009", "name": "c"}, e) == "new"
        with pytest.raises(ValueError):
            review.decide(proj, [a], "maybe")


def test_a_streamed_plan_unattended_comes_in_waves_and_its_tests_are_built_and_run_while_it_is_planned(tmp_path, tools_dir, llm):
    """tb.stream with the plan's gate on auto: the first wave asks each group for a few tests; each is approved as it comes, and the lane builds
    and simulates the approved tests while the plan step still runs; the plan's gate is approved by the review."""
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true, first_wave: 2}\n")
    run_step(eng, "rtl")
    order: list[str] = []
    eng.bus.subscribe(lambda e: order.append(f"{e.step}:{e.kind}") if e.kind in ("step_started", "step_finished") and e.step else None)
    run_step(eng, "testplan")
    first = [c for c in llm.calls if c.name == "tb_plan_g1_w1"]
    assert len(first) == 1 and "Lần này: tối đa 2 test MỚI" in first[0].prompt
    # tb and simulate ran inside the plan step (started after it, finished before it)
    assert order.index("tb:step_started") > order.index("testplan:step_started")
    assert order.index("simulate:step_finished") < order.index("testplan:step_finished")
    entries = json.loads((tmp_path / "schemas" / "test_review.json").read_text())["tests"]
    assert {k: v["decision"] for k, v in entries.items()} == {"TC-001": "approved", "TC-002": "approved"} and entries["TC-001"]["by"] == "auto"
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert sorted((e["name"], e["status"]) for e in ev) == [("TC-001", "PASS"), ("TC-002", "PASS")]
    assert eng.state.gates["testplan"].status == "approved"
    assert eng.evaluate(eng.by_name["testplan"]).status == "done"


def test_a_streamed_plan_ends_when_its_tests_are_generated_and_your_later_review_is_taken_by_the_next_run(tmp_path, tools_dir, llm, monkeypatch):
    """The plan step does not wait for your review: it ends when every test is generated. A test you send back or drop afterwards makes the
    plan out of date (schemas/test_rework.json): the next run reworks only it; a test you approve is built by tb (its input is the review)."""
    from q3tui.core.ops import Ops
    from q3tui.flows.dv.plain import review
    from q3tui.flows.dv.plain.planning import PlainPlan

    monkeypatch.setattr(PlainPlan, "POLL_S", 0.05)
    a = {"tc_id": "", "name": "a_reg", "description": "a", "req_ids": ["REQ-001", "REQ-003"]}
    b = {"tc_id": "", "name": "b_reg", "description": "b", "req_ids": ["REQ-002"]}
    llm.vlsit_tb_plans = [[a, b], [{**a, "tc_id": "TC-001", "description": "a, with the reset value checked"}]]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true}\n")
    flow = tmp_path / "flows" / "t.yaml"
    flow.write_text(flow.read_text().replace("{id: testplan, kind: dv_testplan, gate: auto", "{id: testplan, kind: dv_testplan, gate: human"))
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "rtl")
    ops = Ops(eng)

    def plan() -> list[dict]:
        return (artifacts.read(eng.project, "test_plan.json") or {}).get("test_cases") or []

    def built() -> list[str]:
        return [c["tc_id"] for c in (artifacts.read(eng.project, "selected_testplan.json") or {}).get("test_cases") or [] if c.get("selected")]

    run_step(eng, "testplan")  # (nothing reviewed: it ends all the same)
    assert [c["tc_id"] for c in plan()] == ["TC-001", "TC-002"] and built() == [] and eng.state.gates["testplan"].status != "approved"
    n_plan = len([c for c in llm.calls if c.name.startswith("tb_plan_g")])

    ops.approve_tests(["TC-002"])
    assert eng.evaluate(eng.by_name["testplan"]).status == "done"  # (an approval does not re-run the plan)
    ops.send_back_test("TC-001", "check the reset value too")
    assert eng.evaluate(eng.by_name["testplan"]).status == "stale"
    run_step(eng, "testplan")
    fixes = [c for c in llm.calls if c.name.startswith("tb_plan_g")][n_plan:]
    assert len(fixes) == 1 and "TC-001: người dùng gửi lại — check the reset value too" in fixes[0].prompt  # (only what you sent back)
    assert next(c for c in plan() if c["tc_id"] == "TC-001")["description"] == "a, with the reset value checked"
    assert ops.test_reviews()["TC-001"] == "changed" and built() == ["TC-002"]  # (the lane built what you approved)

    ops.approve_tests(["TC-001"])
    run_step(eng, "tb")
    assert built() == ["TC-001", "TC-002"]
    assert set(review.load(eng.project)) == {"TC-001", "TC-002"} and eng.by_name["testplan"].reviewed_by_user(eng)


def test_each_test_case_shows_in_the_testbench_as_it_is_written_not_at_the_end(tmp_path, tools_dir, llm, monkeypatch):
    """selected_testplan.json is written again as each writer starts and ends (queued / writing / reviewing / written; the compile result at the
    end), with the hashes of the test cases written so far saved: the TUI shows them at once, and a run stopped part-way does not write them again."""
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {tests_per_agent: 1, parallel: 1}\n")
    with_rtl(tmp_path, eng, llm)
    seen = {}

    async def spy(stage, cfg, emit):
        if stage.name in ("tb_g1", "tb_g2"):
            plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
            seen[stage.name] = ({t["tc_id"]: t["compile_status"] for t in plan["test_cases"]}, plan["metadata"].get("writing"),
                                dict(eng.state.step_meta["tb"].get("tcs") or {}))
            saved = json.loads((tmp_path / ".q3tui" / "pipeline.json").read_text())
            seen[stage.name + "_saved"] = set((saved.get("step_meta", {}).get("tb", {}).get("tcs") or {}))
        return await llm(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", spy)
    run_tb(eng)
    assert seen["tb_g1"][:2] == ({"TC-001": "writing", "TC-002": "queued"}, True)
    assert seen["tb_g2"][0] == {"TC-001": "written", "TC-002": "writing"} and seen["tb_g2_saved"] == {"TC-001"}
    plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
    assert [t["compile_status"] for t in plan["test_cases"]] == ["pass", "pass"] and "writing" not in plan["metadata"]


def test_a_groups_tests_show_in_the_plan_as_soon_as_it_answers_not_when_the_last_group_does(tmp_path, tools_dir, llm, monkeypatch):
    """Not streaming: the groups' answers are taken in the groups' order (the ids follow the plan's order), each as soon as the ones before it
    are in, and the plan is saved then — schemas/test_plan.json holds group 1's tests while group 2 is still planned."""
    na = [{"function": "", "kind": k, "reason": "fake"} for k in ("reset", "stress", "idle", "error", "live_change")]
    llm.vlsit_tb_groups = [{"name": "ga", "title": "", "req_ids": ["REQ-001"], "not_applicable": na},
                           {"name": "gb", "title": "", "req_ids": ["REQ-002", "REQ-003"], "not_applicable": na}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001"]}], [{"tc_id": "", "name": "b_reg", "req_ids": ["REQ-002", "REQ-003"]}]]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {parallel: 1}\n")
    seen = []

    async def spy(stage, cfg, emit):
        if stage.name == "tb_plan_g2":
            plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
            seen.append([(c["tc_id"], c["name"], c["group"]) for c in plan["test_cases"]])
        return await llm(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", spy)
    run_step(eng, "testplan")
    assert seen[0] == [("TC-001", "a_reg", "ga")]
    plan = json.loads((tmp_path / "schemas" / "test_plan.json").read_text())
    assert [(c["tc_id"], c["name"]) for c in plan["test_cases"]][:2] == [("TC-001", "a_reg"), ("TC-002", "b_reg")]


def test_a_writer_is_given_what_its_tests_need_and_its_fix_goes_on_in_its_own_session(tmp_path, tools_dir, llm, monkeypatch):
    """The writer's prompt holds the tc-quality skill and its context (code's: flows/dv/plain/context.py) and its stage refuses reads of
    what it holds; a file failing the framework checks is fixed in the writer's own session (resumed: only the problems, not the files)."""
    eng = make_engine(tmp_path, tools_dir)
    with_rtl(tmp_path, eng, llm)
    broken = {"done": False}

    async def spy(stage, cfg, emit):
        res = await llm(stage, cfg, emit)
        if stage.name == "tb_g1" and not broken["done"]:
            broken["done"] = True
            stage.write_files[0].write_text("// not a test case\n")  # (fails the framework checks)
        return res

    monkeypatch.setattr(runtime, "run_stage", spy)
    run_tb(eng)
    w = calls(llm, "tb_g1")[0]
    assert w.context_lines is not None and w.read_budget and w.edit_budget
    # (what every writer of the run gets — the skill, the parameters, the tb_top digest — is the stage's shared context: the end of the system
    # prompt, read from the prompt cache by the next writer; the message has this writer's own part)
    assert "Skill `tc-quality`" in w.shared and "## Tham số đã chốt" in w.shared and "Skill `tc-quality`" not in w.prompt and w.text_json
    fix = calls(llm, "tb_fix_g1")[0]
    assert fix.resume == "s" and "Các file như bạn đã viết" in fix.prompt and "```systemverilog" not in fix.prompt
    assert fix.shared == w.shared and fix.system_prompt == w.system_prompt and fix.builtin_tools == w.builtin_tools  # (the session's prefix, unchanged)
    assert fix.context_lines is w.context_lines or fix.context_lines == w.context_lines


def test_a_streamed_plans_tests_are_built_a_few_groups_at_a_time_each_batch_simulated_before_the_next(tmp_path, tools_dir, llm, monkeypatch):
    """tb.batch_groups: tb writes the approved tests of that many groups, they are compiled and simulated, then the next groups' — the
    tests waiting show as queued (not selected: simulate runs only what was built); the plan step ends when every approved test is built."""
    na = [{"function": "", "kind": k, "reason": "fake"} for k in ("reset", "stress", "idle", "error", "live_change")]
    llm.vlsit_tb_groups = [{"name": "ga", "title": "", "req_ids": ["REQ-001"], "not_applicable": na},
                           {"name": "gb", "title": "", "req_ids": ["REQ-002", "REQ-003"], "not_applicable": na}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001"]}], [{"tc_id": "", "name": "b_reg", "req_ids": ["REQ-002", "REQ-003"]}]]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true, batch_groups: 1, parallel: 1}\n")
    run_step(eng, "rtl")
    seen = []

    async def spy(stage, cfg, emit):
        if re.fullmatch(r"tb_g\d+", stage.name):
            plan = json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())
            seen.append(([f.name for f in stage.write_files], {t["tc_id"]: t["compile_status"] for t in plan["test_cases"]}))
        return await llm(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", spy)
    sims: list[str] = []
    eng.bus.subscribe(lambda e: sims.append(e.step) if e.kind == "step_started" and e.step in ("tb", "simulate") else None)
    run_step(eng, "testplan")
    assert [w for w, _ in seen] == [["tc_001_a_reg.sv"], ["tc_002_b_reg.sv"]]
    assert seen[0][1] == {"TC-001": "writing", "TC-002": "queued"}  # (TC-002 waits for the next batch)
    assert sims[:4] == ["tb", "simulate", "tb", "simulate"]  # (the first batch is simulated before the second is written)
    ev = json.loads((tmp_path / "schemas" / "dv_evidence.json").read_text())["entries"]
    assert sorted({(e["name"], e["status"]) for e in ev}) == [("TC-001", "PASS"), ("TC-002", "PASS")]
    assert eng.state.step_meta["tb"]["queued"] == 0


def test_a_runs_tb_builds_a_batch_at_a_time_simulates_each_and_signoff_waits_for_the_ones_you_have_not_approved(tmp_path, tools_dir, llm):
    """tb.batch_groups in a run too: tb builds the first groups, prepare and simulate run them, then the run comes back to tb (a tb with tests
    queued is out of date) — the tests written are simulated as they come, not after the whole plan. The sign-off is of the whole plan: it
    waits while a planned test is not approved or not built; a part is shown as one (StepView.partial), the plan's gate is not approved over
    tests that wait for you."""
    from q3tui.core.ops import Ops

    na = [{"function": "", "kind": k, "reason": "fake"} for k in ("reset", "stress", "idle", "error", "live_change")]
    llm.vlsit_tb_groups = [{"name": "ga", "title": "", "req_ids": ["REQ-001"], "not_applicable": na},
                           {"name": "gb", "title": "", "req_ids": ["REQ-002"], "not_applicable": na},
                           {"name": "gc", "title": "", "req_ids": ["REQ-003"], "not_applicable": na}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001"]}], [{"tc_id": "", "name": "b_reg", "req_ids": ["REQ-002"]}],
                          [{"tc_id": "", "name": "c_reg", "req_ids": ["REQ-003"]}]]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true, batch_groups: 1, parallel: 1}\n")
    (tmp_path / "flows" / "t.yaml").write_text(SIGNOFF_FLOW.replace("{id: testplan, kind: dv_testplan, gate: auto", "{id: testplan, kind: dv_testplan, gate: human"))
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "rtl")
    run_step(eng, "testplan")  # (nothing approved: nothing built, the step ends)
    ops = Ops(eng)
    ops.approve_tests(["TC-001", "TC-002"])
    run_step(eng, "tb")  # (one batch: ga)
    tcs = {t["tc_id"]: t for t in json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())["test_cases"]}
    assert [t for t in tcs if tcs[t]["selected"]] == ["TC-001"] and tcs["TC-002"]["compile_status"] == "queued"
    assert tcs["TC-003"]["compile_status"] == "not approved"
    v = eng.evaluate(eng.by_name["tb"])
    assert v.status == "stale" and "1 approved test(s) for the next batch" in v.detail  # (the run comes back to it)
    (tmp_path / "schemas" / "dv_test_results.json").write_text("{}")
    why = eng.by_name["signoff"].missing_input(eng)
    assert why and "1 wait for your review" in why and "1 approved, not built yet" in why and "(1/3)" in why
    assert eng.evaluate(eng.by_name["testplan"]).partial == "2/3 tests approved"
    with pytest.raises(EngineError, match="not reviewed yet"):
        eng.approve("testplan")
    ops.approve_tests(all_waiting=True)
    sims: list[str] = []
    eng.bus.subscribe(lambda e: sims.append(e.step) if e.kind == "step_started" and e.step in ("tb", "simulate") else None)
    anyio.run(lambda: eng.run(start="tb", stop="simulate", yes=True))
    assert sims == ["tb", "simulate", "tb", "simulate"]  # (gb, simulated; then gc, simulated)
    tcs = {t["tc_id"]: t for t in json.loads((tmp_path / "schemas" / "selected_testplan.json").read_text())["test_cases"]}
    assert all(t["selected"] for t in tcs.values()) and eng.evaluate(eng.by_name["tb"]).status == "done"
    assert eng.by_name["signoff"].missing_input(eng) is None and not eng.evaluate(eng.by_name["tb"]).partial


def test_a_reset_of_the_plan_removes_your_review_of_its_tests(tmp_path, tools_dir, llm):
    """The dv testplan step passes reset_files on to the plain planner: your review (schemas/test_review.json) goes with the plan it is about
    (rv32iv: a reset left it, and a new plan's TC-001 would have been approved by the old review of another TC-001)."""
    from q3tui.flows.dv.plain import review

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true}\n")
    run_step(eng, "rtl")
    run_step(eng, "testplan")
    assert review.path(eng.project).is_file()
    removed = eng.reset("testplan")
    assert review.path(eng.project) in removed and not review.path(eng.project).is_file()


def test_a_passing_test_whose_planned_cases_or_failure_mode_checks_never_ran_goes_back_to_tb(tmp_path, tools_dir, llm):
    """Code reads from the log which cases ran (`TC_CASE_RAN`) and which failure-mode checks ran: a passing test that skipped part of its plan
    (rv32iv TC-001: case c5 only in a branch no run takes) is a change request to tb scoped to it — bounded, then a warning."""
    from types import SimpleNamespace

    from q3tui.flows.dv.plain import activity
    from q3tui.flows.dv.plain import gen as tb_gen
    from q3tui.flows.dv.plain.simulate import _hand_unchecked

    assert "TC_CASE_RAN" in tb_gen.COMMON
    log = "TC_CHECKS TC-001 n=3\nTC_CASES TC-001 run=2 failed=0\nTC_CASE_RAN TC-001 c1\nTC_CASE_RAN TC-001 c3\nTC_RESULT TC-001 PASS\n"
    a = activity.parse(log, "TC-001", None)
    assert a["cases"]["ran_ids"] == ["c1", "c3"]
    eng = make_engine(tmp_path, tools_dir)
    rows = [{"id": f"c{k}", "function": "f", "kind": "normal"} for k in (1, 2, 3)]
    artifacts.write(eng.project, "test_plan.json", {"test_cases": [{"tc_id": "TC-001", "rows": rows}, {"tc_id": "TC-002", "rows": rows}]})
    seen: list[tuple[str, str]] = []
    ctx = SimpleNamespace(engine=eng, project=eng.project, emit=lambda kind, **kw: seen.append((kind, kw.get("message", ""))))
    step = eng.by_name["simulate"]
    acts = {"TC-001": a, "TC-002": {"cases": {"ran_ids": ["c2"]}}, "TC-003": {"fm_unchecked": ["FM2 (q late)"]}}
    status = {"TC-001": "PASS", "TC-002": "FAIL", "TC-003": "PASS"}
    assert _hand_unchecked(step, ctx, acts, status)
    reqs = eng.state.feedback.get("tb") or []
    assert any("TC-001" in r and "c2 never ran" in r for r in reqs) and any("TC-003" in r and "FM2 (q late)" in r for r in reqs)
    assert not any("TC-002" in r for r in reqs)  # (a failing test is the triage's)
    for _ in range(eng.project.cfg.pipeline.escalate_after_repeats - 1):
        _hand_unchecked(step, ctx, acts, status)
    assert not _hand_unchecked(step, ctx, acts, status)  # (bounded: then a warning)
    assert any(k == "warning" and "TC-001" in m for k, m in seen)


def test_a_passing_test_that_logs_unchecked_goes_to_the_planner(tmp_path, tools_dir, llm):
    """aes TC-027 / TC-043: the spec gave no cycle count, the plan said "UNCHECKED if not pinned", and both passed. tb cannot know the value."""
    from types import SimpleNamespace

    from q3tui.flows.dv.plain import activity
    from q3tui.flows.dv.plain.simulate import _hand_unchecked

    log = ("TC-001 UNCHECKED init128: not pinned, measured d=16\nTC-001 UNCHECKED init128: not pinned, measured d=16\nTC-0010 UNCHECKED other\n"
           "note UNCHECKED elsewhere\nTC_CHECKS TC-001 n=3\nTC_RESULT TC-001 PASS\n")
    a = activity.parse(log, "TC-001", None)
    assert a["unchecked"] == ["init128: not pinned, measured d=16"]                       # (once; its own lines only)
    assert "unchecked" not in activity.parse("TC_CHECKS TC-001 n=3\n", "TC-001", None)    # (a record made before has no such key: still the same)
    eng = make_engine(tmp_path, tools_dir)
    artifacts.write(eng.project, "test_plan.json", {"test_cases": [{"tc_id": "TC-001", "group": "lat"}, {"tc_id": "TC-002", "group": "lat"}]})
    seen: list[tuple[str, str]] = []
    ctx = SimpleNamespace(engine=eng, project=eng.project, emit=lambda kind, **kw: seen.append((kind, kw.get("message", ""))))
    step, limit = eng.by_name["simulate"], eng.project.cfg.pipeline.escalate_after_repeats
    acts, status = {"TC-001": a, "TC-002": {**a}}, {"TC-001": "PASS", "TC-002": "FAIL"}
    for _ in range(limit):
        assert _hand_unchecked(step, ctx, acts, status)
    reqs = eng.state.feedback["testplan"]
    assert len(reqs) == limit and all(r.startswith("[testplan:lat] ") and "TC-001" in r and "d=16" in r and "never the expected value" in r for r in reqs)
    assert not eng.state.feedback.get("tb") and not _hand_unchecked(step, ctx, acts, status)  # (never to the writer; bounded: then a warning)
    assert any(k == "warning" and "sign-off stays blocked" in m for k, m in seen)
    _hand_unchecked(step, ctx, {"TC-001": {}}, status)
    assert _hand_unchecked(step, ctx, acts, status)                                       # (fixed in between: counted afresh)


def test_the_status_keeps_the_signoff_check_until_something_it_reads_changes(tmp_path, tools_dir, llm, monkeypatch):
    """rv32iv: 6.5 s at every status refresh. Approving never uses the kept answer."""
    from q3tui.flows.dv.plain import conformance

    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 0, coverage: false}\n")
    run_step(eng, "signoff")
    step, n = eng.by_name["signoff"], []
    real = conformance.inspect
    monkeypatch.setattr(conformance, "inspect", lambda *a: n.append(1) or real(*a))

    def checks(do) -> int:
        n.clear()
        do()
        return len(n)

    def view():
        return eng.evaluate(step)

    checks(view)
    assert checks(view) == 0 and checks(eng.status) == 0
    assert checks(lambda: eng.approve("signoff")) >= 1 and view().ready
    tb, rtl = tmp_path / "src/tb", next((tmp_path / "src/rtl").glob("*.sv"))
    for f in (tmp_path / "build/sim/tb/run_TC-001.log", next((tb / "tests").glob("*.sv")), tb / "tb_top.sv", rtl, tmp_path / "spec/spec.md",
              tmp_path / "schemas/test_plan.json"):
        view()
        old = f.read_bytes()
        f.write_bytes(old + b"\n")
        assert checks(view) == 1, f
        f.write_bytes(old)
        checks(view)
    assert view().ready
    log = tmp_path / "build/sim/tb/run_TC-001.log"
    log.write_text(log.read_text() + "TC-001 UNCHECKED latency\n")
    assert not view().ready and not view().ready
    with pytest.raises(EngineError):
        eng.approve("signoff", force=True)
    eng.project.cfg.tb.coverage_goal = 50.0
    assert checks(view) == 1                                                              # (a setting)


def test_failures_are_judged_once_after_the_last_batch_not_after_each(tmp_path, tools_dir, llm):
    """While tb has batches to build, a failing test is recorded and the next batch built and run; the triage reads the failures once, after
    the last batch (rv32iv: the same RTL bug judged again every batch, a triage each time, then a "keeps failing" question that stops the run)."""
    na = [{"function": "", "kind": k, "reason": "fake"} for k in ("reset", "stress", "idle", "error", "live_change")]
    llm.vlsit_tb_groups = [{"name": "ga", "title": "", "req_ids": ["REQ-001"], "not_applicable": na},
                           {"name": "gb", "title": "", "req_ids": ["REQ-002", "REQ-003"], "not_applicable": na}]
    llm.vlsit_tb_plans = [[{"tc_id": "", "name": "a_reg", "req_ids": ["REQ-001"]}], [{"tc_id": "", "name": "b_reg", "req_ids": ["REQ-002", "REQ-003"]}]]
    from q3tui.core.ops import Ops

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true, batch_groups: 1, parallel: 1}\n", run_mode="fail")
    (tmp_path / "flows" / "t.yaml").write_text(SIGNOFF_FLOW.replace("{id: testplan, kind: dv_testplan, gate: auto", "{id: testplan, kind: dv_testplan, gate: human"))
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "rtl")
    run_step(eng, "testplan")  # (nothing approved yet: nothing built)
    Ops(eng).approve_tests(all_waiting=True)
    sims: list[str] = []
    eng.bus.subscribe(lambda e: sims.append(e.step) if e.kind == "step_started" and e.step in ("tb", "simulate") else None)
    anyio.run(lambda: eng.run(start="tb", stop="simulate", yes=True))
    assert sims[:4] == ["tb", "simulate", "tb", "simulate"]  # (the failures of batch 1 did not stop the run)
    assert len(calls(llm, "dv_triage")) == 1  # (judged once, after the last batch)


def test_a_test_whose_requirement_changed_is_updated_with_what_changed_not_written_again(tmp_path, tools_dir, llm):
    """Nothing from scratch: a test whose file exists is updated by a small session that is told by code what changed (here a requirement's
    text: was / now) and given the file — not a writer with the whole prompt (rv32iv: a decision changed two requirements, 16 tests went back
    to full writers, ~$1.30 a group). What a test was written from is kept in .q3tui/tb_inputs.json."""
    eng = make_engine(tmp_path, tools_dir)
    run_tb(eng)
    assert "TC-001" in json.loads((tmp_path / ".q3tui" / "tb_inputs.json").read_text())
    before = (tmp_path / "src/tb/tests/tc_001_a_reg.sv").read_text()
    artifacts.write(Project.open(tmp_path), "structured_spec.json", spec_json(reqs={**REQS, "REQ-001": "a is registered on the falling edge"}),
                    check=False)
    eng = Engine(Project.open(tmp_path))
    n = len(llm.calls)
    run_step(eng, "tb")
    new = [c for c in llm.calls[n:] if c.name.startswith(("tb_g", "tb_upd"))]
    assert [c.name for c in new] == ["tb_upd_g1"] and new[0].write_files == [tmp_path / "src/tb/tests/tc_001_a_reg.sv"]
    assert "REQ-001 text: was a is registered\n  now a is registered on the falling edge" in new[0].prompt and before in new[0].prompt
    assert (tmp_path / "src/tb/tests/tc_001_a_reg.sv").read_text().startswith(before)  # (edited, not replaced)


def test_in_team_mode_the_review_and_its_fixes_go_on_in_the_writers_session(tmp_path, tools_dir, llm):
    """team.enabled: the review is a turn of the writer's own session (its context read from the prompt cache, not tb_top, the spec and the
    tests read again by a fresh reviewer), with the writer's tools and nothing writable; the fix of its findings goes on there too. Outside
    team mode the reviewer is fresh (test_tb_updates_only_what_changed)."""
    llm.vlsit_review_findings = [[{"tc_id": "TC-001", "rule": "r", "severity": "must", "problem": "weak check", "fix": "check it"}], []]
    eng = make_engine(tmp_path, tools_dir, extra_cfg="team: {enabled: true}\n")
    run_tb(eng)
    qa = [c for c in llm.calls if c.name.startswith("tb_qa_")]
    assert qa and qa[0].resume and [f for f in qa[0].write_files if f.name != "NOTES.md"] == [] and qa[0].output_model.__name__ == "TcReview"
    assert not [c for c in llm.calls if c.name.startswith("tb_review_")]
    fix = [c for c in llm.calls if c.name.startswith("tb_fix_g") and "_q" in c.name]
    assert fix and fix[0].resume and "weak check" in fix[0].prompt


def test_the_tb_top_digest_says_by_code_which_task_resets_the_dut_even_through_the_tasks_it_calls():
    """rv32iv: `dmem_rd` called `host_enter`, which drives the core reset low; six tests checked the halt state after a `dmem_rd` and so
    checked reset values. The digest now gives each task's side effects, transitively."""
    from q3tui.flows.dv.plain import topapi

    src = """module tb_top;
  logic rst_n = 1'b1;
  logic ld_en, ld_req;
  int cyc;
  task automatic wait_cycles(input int n);
    repeat (n) @(posedge clk);
  endtask
  task automatic host_enter();
    rst_n = 1'b0;
    ld_en = 1'b1;
  endtask
  // mem_rd(addr): one read through the host port
  task automatic mem_rd(input int a, output int d);
    int k;
    host_enter();
    ld_req = 1'b1; k = a;
    wait_cycles(1);
  endtask
  task automatic note();
    $display("x");
  endtask
endmodule
"""
    fx = topapi.side_effects(src)
    assert fx["mem_rd"].startswith("⚠ touches reset — drives rst_n = 1'b0 (via host_enter)") and "ld_req" in fx["mem_rd"]
    assert "k" not in fx["mem_rd"].split("drives ")[1].split(";")[0].split(", ")  # (a local is no side effect)
    assert fx["mem_rd"].endswith("waits for clock edges") and fx["wait_cycles"] == "waits for clock edges" and "note" not in fx
    d = topapi.digest(src)
    assert "↳ side effects (code): ⚠ touches reset — drives rst_n = 1'b0 (via host_enter)" in d


def test_a_new_tests_failure_mode_tags_say_what_the_buggy_dut_shows_old_files_are_not_sent_back():
    c = {"tc_id": "TC-001", "name": "a", "req_ids": [], "failure_modes": ["q stuck at 0"]}
    bare = "// FM1: q stuck\n`TC_CHECK(q === 1'b1, \"x\")"
    assert tb_plan.quality_problems(c, bare) == []  # (a file written before the rule: not sent back for it)
    assert any("what the buggy DUT shows" in p for p in tb_plan.quality_problems(c, bare, strict=True))
    assert tb_plan.quality_problems(c, "// FM1: q stuck at 0 → q reads 0 instead of 1\n`TC_CHECK(q === 1'b1, \"x\")", strict=True) == []


def test_review_findings_go_to_who_fixes_them_and_the_second_review_only_verifies_the_fix(tmp_path, tools_dir, llm):
    """owner `plan` (the plan row is wrong or short): not a tb fix — a streamed plan gets the test sent back with the finding (the planner
    reworks that test only); `spec_open`: a question, and the fix drops that check; `test`: the fix. The review after the fix verifies the
    findings it was sent and the lines the fix changed (rv32iv: a second full review found 56 new musts no round was left to fix)."""
    from q3tui.flows.dv.plain import review as tc_review

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true}\n")
    test_f = {"tc_id": "TC-001", "rule": "Q3", "severity": "must", "problem": "no upper bound on the latency", "fix": "count the cycles"}
    plan_f = {"tc_id": "TC-002", "rule": "Q6", "severity": "must", "problem": "the plan has no reserved-field class", "owner": "plan"}
    open_f = {"tc_id": "TC-001", "rule": "Q8", "severity": "must", "problem": "checks the FSM encoding the spec does not give", "owner": "spec_open"}
    llm.vlsit_review_findings = [[test_f, plan_f, open_f], []]
    run_tb(eng)
    fix = calls(llm, "tb_fix_g1_q1")
    assert fix and "no upper bound" in fix[0].prompt and "FSM encoding" in fix[0].prompt and "reserved-field" not in fix[0].prompt
    assert [f.name for f in fix[0].write_files] == ["tc_001_a_reg.sv"]  # (TC-002's finding is the plan's: no tb fix for it)
    rework = json.loads(tc_review.rework_path(Project.open(tmp_path)).read_text())["tests"]
    assert rework["TC-002"]["decision"] == "sent_back" and "reserved-field class" in rework["TC-002"]["comment"]
    qs = json.loads((tmp_path / "schemas/questions/tb.json").read_text())
    assert any("FSM encoding" in q["question"] and q.get("kind") == "spec_gap" for q in qs)
    verify = calls(llm, "tb_review_g1_2")[0]
    assert "kiểm tra bản sửa" in verify.prompt and "no upper bound" in verify.prompt and "```diff" in verify.prompt
    assert "## tb_top" not in verify.prompt  # (not the whole review again)
    # (rv32iv: the review ran while the plan step's streamed run was still going — the step ended with the rework file already among its
    # inputs, "up to date", and the tests sent back waited for a rework no run made)
    eng2 = Engine(Project.open(tmp_path))
    plan = eng2.by_name["testplan"]
    eng2.state.steps["testplan"].inputs_hash = eng2.inputs_hash(plan)
    ev = eng2.evaluate(plan)
    assert ev.status == "stale" and "1 test(s) sent back" in ev.detail


def test_the_review_sends_a_test_back_to_the_planner_once_then_it_stays_with_its_findings(tmp_path, tools_dir, llm):
    """rv32iv: two passing tests were sent back in two runs in a row, each time for a new point; signoff waits for every planned test, so
    nothing ended it. The count is kept over the approval of the reworked test; you can still send it back yourself."""
    from q3tui.flows.dv.plain import review as tc_review

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {stream: true}\n")
    finding = lambda text: {"tc_id": "TC-002", "rule": "Q6", "severity": "must", "problem": text, "owner": "plan"}  # noqa: E731
    llm.vlsit_review_findings = [[finding("no reserved-field class")]]
    run_tb(eng)
    project = Project.open(tmp_path)
    assert tc_review.load(project)["TC-002"]["decision"] == "sent_back"
    cases = json.loads((tmp_path / "schemas/test_plan.json").read_text())
    cases = (cases.get("system_inference") or cases)["test_cases"]
    tc_review.decide(project, cases, "approved")
    assert not json.loads(tc_review.rework_path(project).read_text())["tests"]
    next((tmp_path / "src/tb/tests").glob("tc_002_*.sv")).unlink()  # (written and reviewed again)
    llm.vlsit_review_findings = [[finding("another point")]]
    run_tb(Engine(Project.open(tmp_path)))
    assert tc_review.load(project)["TC-002"]["decision"] == "approved"
    tcs = {c["tc_id"]: c for c in json.loads((tmp_path / "schemas/selected_testplan.json").read_text())["test_cases"]}
    assert tcs["TC-002"]["selected"] and [f["problem"] for f in tcs["TC-002"]["quality_findings"]] == ["another point"]
    tc_review.decide(project, [c for c in cases if c["tc_id"] == "TC-002"], "sent_back", "mine")  # (you: always)
    e = tc_review.load(project)["TC-002"]
    assert e["decision"] == "sent_back" and tc_review.review_returns(e) == 1


def test_a_test_that_fails_again_after_its_fix_stops_the_others_only_when_that_saves_real_time(tmp_path, tools_dir, llm, monkeypatch):
    """rv32iv: TC-019 failed again after its fix and 136 of 149 one-second tests were left NOT_RUN — to save ~2 minutes, and their results
    lost. The others are stopped only when, by their time in the run before, they would take longer than simulate.STOP_WORTH_S."""
    from q3tui.flows.dv.plain import simulate as sim

    eng = make_engine(tmp_path, tools_dir, extra_cfg="tb: {sim_parallel: 1, rerun_passed: true}\n", run_mode="failtc2")
    run_step(eng, "rtl")
    run_tb(eng)

    def statuses():
        try:
            run_step(Engine(Project.open(tmp_path)), "simulate")
        except Exception:
            pass
        return {t["tc_id"]: t["status"] for t in json.loads((tmp_path / "schemas/dv_test_results.json").read_text())["tests"]}

    first = statuses()
    assert first["TC-002"] == "FAIL"
    again = statuses()  # (TC-002 runs first and fails again: the others are quick — they still run)
    assert again["TC-002"] == "FAIL" and "NOT_RUN" not in again.values()
    monkeypatch.setattr(sim, "STOP_WORTH_S", -1)  # (as if the others took long)
    stopped = statuses()
    assert stopped["TC-002"] == "FAIL" and stopped["TC-001"] == "NOT_RUN"
    # a test not run is no new result: simulate is out of date until it ran (the next run picks it up), and the Tests tab shows it grey with
    # the result it had before — not a red failure
    eng = Engine(Project.open(tmp_path))
    assert eng.by_name["simulate"].more_to_do(eng) == "1 test(s) not run in the last run"  # (a done simulate shows stale with it: engine.evaluate)
    from q3tui.flows.dv import panels

    t = {"tc_id": "TC-001", "status": "NOT_RUN", "last": "PASS"}
    cell = panels._status_cell(t)
    assert cell.plain == "NOT_RUN (PASS before)" and cell.style == "grey50" and "NOT_RUN" not in panels._BAD
    monkeypatch.setattr(sim, "STOP_WORTH_S", 300)
    statuses()
    assert eng.by_name["simulate"].more_to_do(eng) is None
    assert sim.not_run(Project.open(tmp_path)) == 0


def test_what_the_dv_flow_handed_to_the_rtl_flow_shows_until_that_flow_runs_and_the_same_bug_again_replaces_its_request(tmp_path, tools_dir, llm):
    """rv32iv: 10 RTL change requests (about 4 bugs, the same one handed again each round) waited in the rtl flow while dv's simulate looked
    like it was only failing. The simulate step notes them (step list, banner, `status`), its Hand-offs tab lists them, and a bug handed again
    replaces its earlier request."""
    from q3tui.flows.dv import handoff

    eng = make_engine(tmp_path, tools_dir)
    a = "[rtl:m_bus] From the simulation of the testbench (TC-005, TC-122): every load stalls"
    b = "[rtl:m_bus] From the simulation of the testbench (TC-122, TC-005): a load takes 2 cycles"
    c = "[rtl:m_if] From the simulation of the testbench (TC-010): vl is forced to 0"
    mine = "[rtl:m_bus] make the bus faster"  # (yours: kept)
    eng.state.feedback["rtl"] = [a, c, mine]
    handoff.request(eng, "rtl", b)
    fb = eng.state.feedback["rtl"]
    assert fb[:2] == [c, mine] and len(fb) == 3  # (a restated by b: one request; another module's and yours stay)
    assert fb[2].startswith(b) and "every load stalls" in fb[2]  # (what a said is kept in it: an earlier diagnosis may be the right one)
    assert handoff.merge([a], "[rtl:m_bus] From the simulation of the testbench (TC-005): x")[0] == [a]  # (fewer tests: not a restatement)
    eng.state.feedback["rtl"] = [c, fb[2]]
    # (the test flow has its own rtl step: a request for it is this flow's, taken by its run — not a hand-off to note)
    assert handoff.notice(eng) is None and {h["where"] for h in handoff.pending(eng)} == {"this flow"}
    eng.state.feedback["rtl_other"] = eng.state.feedback.pop("rtl")  # (as in the dv flow: a step of another flow)
    note = handoff.notice(eng)
    assert note and note.startswith("2 fix(es) waiting in") and "m_bus" in note and "m_if" in note
    assert eng.evaluate(eng.by_name["simulate"]).notice == note
    rows = handoff.pending(eng)
    assert [r["tests"] for r in rows] == [["TC-005", "TC-122"], ["TC-010"]] and all(r["other"] for r in rows)


# -- the DV spec: the review of the spec and the test plan groups before the test plan (docs/spec/dv-flow.md "DV spec") ------------------

FLOW_DV = FLOW.replace("  - {id: testplan, kind: dv_testplan, gate: auto, deps: []}",
                       "  - {id: dvspec, kind: dv_spec, gate: auto, deps: []}\n  - {id: testplan, kind: dv_testplan, gate: auto, deps: [dvspec]}") \
    + "gap_targets: {dv_gap: dvspec}\n"


def dv_engine(tmp_path, tools_dir, **kw) -> Engine:
    eng = make_engine(tmp_path, tools_dir, **kw)
    (tmp_path / "flows" / "t.yaml").write_text(FLOW_DV)
    return Engine(Project.open(tmp_path))


def test_the_dv_spec_reviews_the_spec_makes_the_groups_and_the_test_plan_plans_only_their_tests(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import dvspec

    spec = spec_json()
    for r in spec["requirements"]:
        r["feature_id"] = "FEAT-001" if r["req_id"] == "REQ-001" else "FEAT-002"
    eng = dv_engine(tmp_path, tools_dir, spec=spec)
    assert "DV spec's test plan groups are needed first" in eng.by_name["testplan"].missing_input(eng)
    run_step(eng, "dvspec")
    written = dvspec.template(eng.project)  # (the sections the LLM writes: one call each, in order, then the review of the whole)
    assert [c.name for c in llm.calls] == ["tb_dvspec_questions", "tb_dvspec_groups", *["tb_dvspec"] * len(written), "tb_dvspec_review",
                                           "tb_dvspec_coverage"]
    secs = [c for c in llm.calls if c.name == "tb_dvspec"]
    assert [re.search(r"Write section `(\w+)`", c.prompt).group(1) for c in secs] == [s["id"] for s in written]
    assert "## Requirement" in secs[0].prompt and "## Requirement" not in secs[1].prompt and secs[1].resume == "s"  # (one session)
    assert "Groups without a strategy" in next(c.prompt for c in secs if "Write section `strategy`" in c.prompt)
    d = artifacts.read(eng.project, "dv_spec.json")
    assert set(d["sections"]) == {s["id"] for s in written}
    g = d["groups"][0]
    assert g["features"] == ["FEAT-001", "FEAT-002"] and g["level"] == "system" and g["checker"] == "spec values"  # (features: code, from the REQs)
    doc = (tmp_path / "docs" / "dv_spec.md").read_text()
    assert "<!-- section: introduction -->\n## 1. Introduction" in doc and "## 7. Test inventory" in doc and "## 8. Results" in doc
    assert doc.index("## 7. Test inventory") < doc.index("## 10. Appendix A - Reproduction") and "Traceability" in doc and "FEAT-001" in doc
    assert eng.by_name["testplan"].missing_input(eng) is None
    # the test plan: no review of the spec, no matrix — only the groups' test cases, with the group's strategy in the prompt
    n = len(llm.calls)
    run_step(eng, "testplan")
    names = [c.name for c in llm.calls[n:]]
    assert not [x for x in names if x.startswith(("tb_plan_questions", "tb_dvspec"))] and "tb_plan_g1" in names
    assert not [c for c in llm.calls[n:] if c.name == "tb_plan" and c.stage.output_model.__name__ == "TbMatrix"]
    g1 = next(c for c in llm.calls[n:] if c.name == "tb_plan_g1").prompt
    assert "checker: spec values" in g1 and "spec features: FEAT-001, FEAT-002" in g1
    rows = dvspec.trace(eng)
    assert {r["req_id"]: r["group"] for r in rows}["REQ-001"] == "main" and all(r["tests"] or r["reason"] for r in rows)
    assert "TC-001" in (tmp_path / "docs" / "dv_spec.md").read_text()  # (the inventory follows the plan)
    # unchanged: nothing asked again
    n = len(llm.calls)
    run_step(eng, "dvspec")
    assert len(llm.calls) == n


def test_saved_plan_cannot_drop_dv_functions(tmp_path, tools_dir, llm):
    eng = dv_engine(tmp_path, tools_dir)
    llm.vlsit_tb_inventory = [{"req_id": "REQ-001", "functions": ["read_a"]}]
    llm.vlsit_tb_plans[0][0]["functions"] = ["read_a"]
    run_step(eng, "dvspec")
    run_step(eng, "testplan")
    d = artifacts.read(eng.project, "test_plan.json")
    assert d["inventory"] == llm.vlsit_tb_inventory
    d["inventory"] = []
    artifacts.write(eng.project, "test_plan.json", d, check=False)
    assert not eng.evaluate(eng.by_name["testplan"]).ready
    with pytest.raises(EngineError):
        eng.approve("testplan", force=True)
    count = len(llm.calls)
    run_step(eng, "testplan")
    assert artifacts.read(eng.project, "test_plan.json")["inventory"] == llm.vlsit_tb_inventory
    assert len(llm.calls) == count


def test_a_change_to_a_dv_spec_group_updates_the_test_plan(tmp_path, tools_dir, llm):
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    run_step(eng, "testplan")
    d = artifacts.read(eng.project, "dv_spec.json")
    d["groups"][0]["controls"] = ["enable"]
    artifacts.write(eng.project, "dv_spec.json", d, check=False)
    n = len(llm.calls)
    run_step(eng, "testplan")
    upd = [c for c in llm.calls[n:] if c.name == "tb_plan"]
    assert upd and "group main changed in the DV spec — controls: ['enable']" in upd[0].prompt
    # only the strategy changed: the plan shows it, nothing is planned again
    d["groups"][0]["priority"] = "low — a cosmetic flag"
    artifacts.write(eng.project, "dv_spec.json", d, check=False)
    n = len(llm.calls)
    run_step(eng, "testplan")
    assert len(llm.calls) == n
    assert artifacts.read(eng.project, "test_plan.json")["groups"][0]["priority"].startswith("low")


def test_a_project_with_a_test_plan_gets_its_dv_spec_from_it_without_planning_again(tmp_path, tools_dir, llm):
    """rv32iv: 151 tests made before the DV spec — the groups, the inventory, the exclusions and the Q&A's answers are taken by code; only the
    sections are written; the test plan stays as it is."""
    llm.vlsit_qa = [[{"q": "Which edge?", "default": "rising"}]]
    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    eng.answer(eng.questions()[0]["id"], "rising")
    run_step(eng, "testplan")
    plan_before = artifacts.read(eng.project, "test_plan.json")["test_cases"]
    (tmp_path / "flows" / "t.yaml").write_text(FLOW_DV)
    eng = Engine(Project.open(tmp_path))
    n = len(llm.calls)
    run_step(eng, "dvspec")
    names = [c.name for c in llm.calls[n:]]  # (no review of the spec again, no groups made again: the sections only)
    assert names and set(names) == {"tb_dvspec", "tb_dvspec_review", "tb_dvspec_coverage"}
    qs = [q for q in eng.questions() if q["step"] == "dvspec"]
    assert qs and qs[0]["question"] == "Which edge?" and qs[0]["status"] == "answered"
    assert artifacts.read(eng.project, "dv_spec.json")["groups"][0]["name"] == "main"
    n = len(llm.calls)
    run_step(eng, "testplan")
    assert len(llm.calls) == n and artifacts.read(eng.project, "test_plan.json")["test_cases"] == plan_before


def test_a_testbench_question_goes_to_the_dv_spec_when_the_flow_has_one(tmp_path, tools_dir, llm):
    from q3tui.steps.common import Question, keep_testbench_choices, testbench_kind_for

    eng = dv_engine(tmp_path, tools_dir)
    assert testbench_kind_for(eng, "tb") == "dv_gap" and testbench_kind_for(eng, "dvspec") == "design_choice"
    q = Question(id="", question="Hierarchical probe path for the FSM state?", blocking=False, default_assumption="", kind="spec_gap")
    keep_testbench_choices([q], None, testbench_kind_for(eng, "tb"))
    assert q.kind == "dv_gap" and eng.gap_target("tb", {"kind": "dv_gap"}) == "dvspec"
    assert testbench_kind_for(make_engine(tmp_path / "x", tools_dir) if (tmp_path / "x").mkdir() is None else None, "tb") == "design_choice"


def test_resetting_the_test_plan_withdraws_what_the_old_tests_handed_off(tmp_path, tools_dir, llm):
    """rv32iv: after `reset dvspec`, 12 requests of the deleted tests still waited in the rtl flow."""
    from q3tui.flows.dv import handoff

    eng = make_engine(tmp_path, tools_dir)
    run_step(eng, "testplan")
    eng.state.feedback["rtl"] = ["[rtl:m_bus] From the simulation (TC-001): the stall is lost", "my own request for rtl"]
    eng.state.feedback["tb"] = ["[tb:TC-001] From the test review: check the flag"]
    eng.save()
    assert len(handoff.pending(eng)) == 2
    eng.reset("testplan")
    assert eng.state.feedback.get("rtl") == ["my own request for rtl"] and not eng.state.feedback.get("tb")
    assert handoff.pending(eng) == []
    kept = (tmp_path / "schemas" / handoff.WITHDRAWN)
    assert "the stall is lost" in kept.read_text()


def test_the_dv_spec_is_reviewed_section_by_section(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import dvspec

    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    ss = dvspec.section_states(eng)
    assert [s["id"] for s in ss if s["code"]] == ["test_inventory", "results", "coverage"]
    assert all(s["written"] and not s["reviewed"] for s in ss)
    assert dvspec.mark_reviewed(eng, "strategy") == 1
    assert [s["id"] for s in dvspec.section_states(eng) if s["reviewed"]] == ["strategy"]
    # your edit: shown as edited, its review gone (reviewed at another text), the document re-rendered
    dvspec.set_section(eng, "strategy", "my own strategy")
    st = next(s for s in dvspec.section_states(eng) if s["id"] == "strategy")
    assert st["edited"] and not st["reviewed"] and "my own strategy" in (tmp_path / "docs" / "dv_spec.md").read_text()
    # a change request for one section: pending on it, applied by the update (only that section)
    from q3tui.core.ops import Ops

    Ops(eng).request_change("dvspec", "add the clock periods", "Environment architecture")
    assert next(s for s in dvspec.section_states(eng) if s["id"] == "environment")["pending"] == ["add the clock periods"]
    n = len(llm.calls)
    run_step(eng, "dvspec")
    upd = [c for c in llm.calls[n:] if c.name == "tb_dvspec_update"]
    assert len(upd) == 1 and "In section 'Environment architecture': add the clock periods" in upd[0].prompt
    assert "test_inventory" not in {s["id"] for s in dvspec.section_states(eng) if not s["code"]}


def test_the_dv_spec_sections_tab_in_the_tui(tmp_path, tools_dir, llm):
    import asyncio

    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    asyncio.run(_sections_tab(tmp_path))


async def _sections_tab(tmp_path):
    from q3tui.flows.dv.panels import DvSectionsPanel
    from q3tui.flows.dv.plain import dvspec
    from q3tui.tui.app import Q3TUIApp

    app = Q3TUIApp(Project.open(tmp_path))
    async with app.run_test(size=(180, 50)) as pilot:
        app._select_step("dvspec")
        await pilot.pause()
        panel = app._panel("dvspec").query_one(DvSectionsPanel)  # (the spec's Sections panel, on the DV spec)
        table = panel.query_one("DataTable")
        assert table.row_count == len(dvspec.section_states(app.engine)) and len(table.columns) == 4
        table.focus()
        await pilot.press("v")
        await pilot.pause()
        assert [s["id"] for s in dvspec.section_states(app.engine) if s["reviewed"]] == ["introduction"]
        assert "introduction" in app.highlighted_item(app._panel("dvspec"))[0]
        # w: the feedback box under the section; ctrl+s: a change request scoped to it
        await pilot.press("w")
        await pilot.pause()
        panel.query_one("#spec-feedback-text").load_text("name the clock periods")
        await pilot.press("ctrl+s")
        await pilot.pause()
        assert app.engine.state.feedback["dvspec"] == ["In section 'Introduction': name the clock periods"]
        assert dvspec.section_states(app.engine)[0]["pending"] == ["name the clock periods"]
        # n / d / [ ]: the project's own template (spec/dv_template.yaml)
        dvspec.add_section(app.engine.project, "Risks", "what may go wrong", "introduction")
        assert [s["id"] for s in dvspec.template(app.engine.project)][:2] == ["introduction", "risks"]
        dvspec.move_section(app.engine.project, "risks", 1)
        dvspec.remove_section(app.engine.project, "risks")
        assert "risks" not in {s["id"] for s in dvspec.template(app.engine.project)}


def test_the_dv_spec_writer_and_reviewer_get_the_real_run_commands(tmp_path, tools_dir, llm):
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    first = next(c for c in llm.calls if c.name == "tb_dvspec").prompt
    review = next(c for c in llm.calls if c.name == "tb_dvspec_review").prompt
    for p in (first, review):
        assert "takes NO arguments" in p and "`TC-007`, NOT the task name" in p and "run_<tc_id>.log" in p
        assert str(tmp_path) + "/" not in p.split("## Testbench framework")[1]  # (project-relative paths in the document)


def test_resetting_every_step_a_team_role_worked_for_clears_its_session(tmp_path, tools_dir, llm):
    """rv32iv: the DV spec reset, yet its new run described the old testbench's tasks — the verifier's session still remembered them."""
    from q3tui.llm import roles

    eng = dv_engine(tmp_path, tools_dir, extra_cfg="team: {enabled: true}\n")
    run_step(eng, "dvspec")
    run_step(eng, "testplan")
    team = roles.team(eng.project)
    v = team.roles["verifier"]
    assert v.session and "dvspec" in v.steps
    notes = roles.notes_path(eng.project, "verifier")
    notes.parent.mkdir(parents=True, exist_ok=True)
    notes.write_text("old testbench API")
    # resetting a step it worked for clears it: a fresh session, its notes backed up and gone
    eng.reset("dvspec")
    assert roles.team(eng.project).roles["verifier"].session is None and not notes.is_file()
    # a role that worked for none of the reset steps keeps its session
    team = roles.team(eng.project)
    team.roles["architect"] = roles.RoleState(session="a", steps=["arch"])
    team.save()
    eng.reset("dvspec")
    assert roles.team(eng.project).roles["architect"].session == "a"
    # a session from before the steps were recorded: its steps come from the run logs
    run_step(eng, "dvspec")
    team = roles.team(eng.project)
    team.roles["verifier"].steps = []
    team.save()
    log = eng.project.state_dir / "runs" / "run_old" / "events.jsonl"
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text('{"kind": "stage", "step": "dvspec", "name": "tb_dvspec", "status": "llm_start"}\n')
    eng.reset("dvspec")
    assert roles.team(eng.project).roles["verifier"].session is None and not notes.is_file()


def test_the_dv_spec_designs_the_environment_as_component_files(tmp_path, tools_dir, llm):
    """UVM-like in plain SystemVerilog: tb_top.sv and one file per common component (src/tb/env/<name>.svh) — the DV spec writer and the
    review are told so."""
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    for name in ("tb_dvspec", "tb_dvspec_review"):
        assert "src/tb/env/<name>.svh" in next(c for c in llm.calls if c.name == name).prompt


def test_the_environment_writer_adds_component_files_the_tests_see(tmp_path, tools_dir, llm):
    """UVM-like in plain SystemVerilog: the environment writer may create src/tb/env/<name>.svh (a driver, a monitor, a model …); tb_top
    must include each one (else a fix), they are outputs of the step, and the test writers get their tasks in the environment digest."""
    llm.vlsit_env = "forgotten"  # (written but not included: the contract check sends it back)
    eng = make_engine(tmp_path, tools_dir)
    with_rtl(tmp_path, eng, llm)
    run_tb(eng)
    tb = tmp_path / "src" / "tb"
    top = calls(llm, "tb_top")[0]
    assert top.write_files is None and set(top.write_dirs) == {tb / "tb_top.sv", tb / "env"}
    assert "src/tb/env/<tên>.svh" in top.prompt  # (the tb step's prompts: not translated)
    assert len(calls(llm, "tb_top_fix")) == 1 and 'env/host_driver.svh' in calls(llm, "tb_top_fix")[0].prompt
    assert tb_gen.top_problems((tb / "tb_top.sv").read_text(), tb) == []
    assert tb / "env" / "host_driver.svh" in eng.by_name["tb"].outputs(eng)
    writer = next(c for c in llm.calls if c.name.startswith("tb_g"))
    assert "src/tb/env/host_driver.svh" in writer.shared and "host_write" in writer.shared


def test_the_dv_spec_writers_ask_open_points_instead_of_listing_them_as_gaps(tmp_path, tools_dir, llm):
    """rv32iv: the Q&A found nothing, then the section writers listed `baud_div` 0/1 and a spec contradiction as gaps and left the file
    plusargs "planned" — a point nothing settles is a question (DUT behaviour) or a decision of the document (a testbench choice)."""
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    for name in ("tb_dvspec", "tb_dvspec_review"):
        p = next(c for c in llm.calls if c.name == name).prompt
        assert "spec_gap" in p and "planned" in p
    assert "OPEN POINTS" in next(c for c in llm.calls if c.name == "tb_dvspec").prompt


def test_the_dv_spec_template_has_no_gaps_or_recommendations_section():
    """They repeated 6.7 (residual risk) and the questions: the residual-risk table carries the next step instead."""
    from q3tui.flows.dv.plain import dvspec
    import yaml
    t = yaml.safe_load((Path(dvspec.__file__).parents[1] / "dvspec" / "template.yaml").read_text())
    ids = [s["id"] for s in t["sections"]]
    assert "gaps" not in ids and "recommendations" not in ids
    assert "Next step" in next(s for s in t["sections"] if s["id"] == "correctness")["guidance"]


def test_a_section_body_that_repeats_its_heading_is_cleaned():
    """rv32iv: two sections began with their own "## 4. Component description" — code adds the heading, so it showed twice."""
    from q3tui.flows.dv.plain.dvspec import clean_body
    assert clean_body("## 4. Component description\n\n### 4.1 tb_top.sv\nx") == "### 4.1 tb_top.sv\nx"
    assert clean_body("\n# Component description\ntext") == "text"
    assert clean_body("### 4.1 tb_top.sv\nx") == "### 4.1 tb_top.sv\nx" and clean_body("plain") == "plain"


def test_the_dv_spec_draws_the_dut_inside_the_testbench_top(tmp_path, tools_dir, llm):
    """rv32iv: Figure 3-1 drew a `tb_top` box around the components and the DUT outside it, while the text said tb_top instantiates it."""
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    env = next(c for c in llm.calls if c.name == "tb_dvspec" and "Write section `environment`" in c.prompt)
    assert "the testbench top box contains everything it instantiates" in " ".join(env.prompt.split())
    assert "the DUT inside the testbench top" in next(c for c in llm.calls if c.name == "tb_dvspec_review").prompt


def test_a_change_of_the_built_in_dv_spec_template_makes_the_dv_spec_stale(tmp_path, tools_dir, llm, monkeypatch):
    from q3tui.flows.dv.plain import dvspec
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    assert dvspec.template_path(eng.project) in eng.by_name["dvspec"].inputs(eng)


def test_a_requirement_moved_to_another_feature_updates_the_dv_spec(tmp_path, tools_dir, llm):
    """rv32iv: the parser mapped 38 more requirements to their features; the DV spec stayed "up to date" and its method allocation table
    (written by the LLM) disagreed with the groups' features (code) in 6 rows."""
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    spec = artifacts.read(eng.project, "structured_spec.json")
    r = spec["requirements"][0]
    r["feature_id"] = "FEAT-009"
    artifacts.write(eng.project, "structured_spec.json", spec, check=False)
    n = len(llm.calls)
    run_step(eng, "dvspec")
    upd = [c for c in llm.calls[n:] if c.name == "tb_dvspec_update"]
    assert upd and f"{r['req_id']} now belongs to FEAT-009" in upd[0].prompt


def test_the_dv_spec_writer_knows_the_macros_need_a_backtick_and_tests_do_not_report(tmp_path, tools_dir, llm):
    """rv32iv: the DV spec's file template wrote `TC_CHECK(...)` without the backtick and ended each test with TC_REPORT, which
    tb_run.svh already calls — every test copied from it would not compile and would report twice."""
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    for name in ("tb_dvspec", "tb_dvspec_review"):
        p = next(c for c in llm.calls if c.name == name).prompt
        assert "A test NEVER calls `` `TC_REPORT ``" in p and "a bare `TC_CHECK(...)` does not compile" in p


def test_the_framework_part_of_how_to_write_a_test_is_written_by_code(tmp_path, tools_dir, llm):
    """The LLM restated the framework in the DV spec and got it wrong (macros without the backtick, tests calling TC_REPORT, a first line
    the code check refuses); test writers followed it first. Code now writes n.1–n.3 (the same rules the code checks); the LLM writes only
    what the IP adds, from n.4, and only that goes to the test writers."""
    from q3tui.flows.dv.plain import dvspec
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    sec = next(c for c in llm.calls if c.name == "tb_dvspec" and "Write section `test_rules`" in c.prompt)
    n = re.search(r"Write section `test_rules` — (\d+)\.", sec.prompt).group(1)
    assert f"yours are numbered {n}.4" in sec.prompt
    doc = (eng.project.docs_dir / dvspec.DOC).read_text()
    part = doc[doc.index("<!-- section: test_rules -->"):]
    assert f"### {n}.1 File template" in part and "// TC-<nnn> \\| REQ-xxx" in part and "// FM<k>:" in part
    assert "`TC_CHECK(got === exp" in part and "a test never calls `` `TC_REPORT ``" in part and f"### {n}.3 Running a test" in part
    body = artifacts.read(eng.project, "dv_spec.json")["sections"]["test_rules"]
    assert "File template" not in body  # (the test writers get the IP's part only)
    assert "(written by code, not yours to change:)" in next(c for c in llm.calls if c.name == "tb_dvspec_review").prompt


def test_code_finds_a_component_file_missing_from_the_file_map_and_a_call_no_component_defines():
    """rv32iv: the component section described env/rv32_model.svh, the file map did not list it, the review did not see it."""
    from q3tui.flows.dv.plain.dvspec import consistency_problems
    cur = {"components": "### 4.1 tb_top.sv: top\n### 4.2 `env/host.svh`: host\ntask `host_write(a, d)`\n### 4.3 env/model.svh: model\n",
           "environment": "| `src/tb/env/host.svh` | host |\n| `src/tb/env/mon.svh` | monitor |",
           "test_rules": "| `host_write(a, d)` | write |\n| `host_read(a)` | read |\n| `tc_seed(1)` | seed |"}
    p = consistency_problems(cur)
    assert any("does not list `src/tb/env/model.svh`" in x for x in p) and any("`src/tb/env/mon.svh`, which has no subsection" in x for x in p)
    assert any("`host_read(…)`" in x for x in p) and not any("host_write" in x or "tc_seed" in x for x in p)
    assert consistency_problems({**cur, "environment": "src/tb/env/host.svh src/tb/env/model.svh", "test_rules": "`host_write(1, 2)`"}) == []


def test_a_group_priority_is_one_word_and_its_reason_is_kept_apart():
    """rv32iv: 16 of 18 groups had `high: <reason>` as their priority, and the priority tables showed the sentence."""
    from q3tui.flows.dv.plain.plan import TbGroup, split_priority
    g = TbGroup(name="scalar_isa", req_ids=["REQ-001"], priority="High: basic ISA bugs break every other test")
    assert (g.priority, g.priority_reason) == ("high", "basic ISA bugs break every other test")
    assert split_priority("medium", "off-by-one window") == ("medium", "off-by-one window")
    assert split_priority("low — rarely used", "given") == ("low", "given") and split_priority("") == ("", "")


def test_a_component_file_included_or_named_by_the_dv_spec_must_be_written(tmp_path):
    """rv32iv: the environment writer wrote only tb_top.sv, including ten env/*.svh it said came from another step; nothing checked they
    existed, and the test writers wrote against tasks that did not exist."""
    from q3tui.flows.dv.plain import gen
    tb = tmp_path / "tb"
    (tb / "env").mkdir(parents=True)
    top = "\n".join([*gen.INCLUDES, "module tb_top;", '`include "env/clk.svh"', '// `include "env/old.svh"', "`TC_SUMMARY", "$finish;"])
    p = gen.top_problems(top, tb, ["env/clk.svh", "env/host.svh"])
    assert any("not written" in x and "src/tb/env/clk.svh" in x and "src/tb/env/host.svh" in x and "old.svh" not in x for x in p)
    (tb / "env" / "clk.svh").write_text("task clk_wait(int n); endtask\n")
    (tb / "env" / "host.svh").write_text("task host_write(); endtask\n")
    p = gen.top_problems(top, tb, ["env/clk.svh", "env/host.svh"])
    assert p == ['tb_top must include its component file: `include "env/host.svh"'] or \
        all("host.svh" in x for x in p) and not any("not written" in x for x in p)


def test_a_compile_error_in_a_component_file_is_the_testbench_to_fix(tmp_path):
    """rv32iv: VCS reported an error in src/tb/env/ctrl_driver.svh; the compile loop took it for the RTL's, never fixed it, and no batch
    could be simulated."""
    from types import SimpleNamespace
    from q3tui.flows.dv.plain.tb import PlainTb as TbStep
    tb = tmp_path / "src" / "tb"
    for f in ("env/ctrl.svh", "tests/tc_001_a.sv", "tb_top.sv"):
        (tb / f).parent.mkdir(parents=True, exist_ok=True)
        (tb / f).write_text("x")
    (tmp_path / "src" / "rtl").mkdir()
    (tmp_path / "src" / "rtl" / "m_top.sv").write_text("x")
    lay = SimpleNamespace(tb=tb)
    assert TbStep._tb_file(lay, str(tb / "env" / "ctrl.svh")) == "env/ctrl.svh"
    assert TbStep._tb_file(lay, "ctrl.svh") == "env/ctrl.svh"
    assert TbStep._tb_file(lay, str(tb / "tests" / "tc_001_a.sv")) == "tests/tc_001_a.sv"
    assert TbStep._tb_file(lay, "tb_top.sv") == "tb_top.sv"
    assert TbStep._tb_file(lay, str(tmp_path / "src" / "rtl" / "m_top.sv")) is None and TbStep._tb_file(lay, None) is None


def test_a_test_using_a_helper_another_tests_file_defines_is_a_problem(tmp_path):
    """rv32iv: TC-007's file defined tcv_ls / tcv_vle32 for its group; TC-007 was sent back to the plan, its file left the build, and five
    tests no longer compiled."""
    from q3tui.flows.dv.plain import gen
    t = tmp_path / "tests"
    t.mkdir()
    (t / "tc_007_a.sv").write_text("function automatic logic [31:0] tcv_ls(input int a); return a; endfunction\n"
                                   "task automatic tc_007_a(); endtask\n")
    (t / "tc_134_b.sv").write_text("task automatic tc_134_helper(); endtask\ntask automatic tc_134_b(); x = tcv_ls(1); tc_134_helper(); "
                                   "host_write(1); endtask\n")
    (t / "tc_135_c.sv").write_text("task automatic tc_135_c(); tc_134_helper(); endtask\n")
    assert gen.foreign_helpers(t / "tc_134_b.sv", t, {"host_write"}) == {"tcv_ls": "tc_007_a.sv"}
    assert gen.foreign_helpers(t / "tc_135_c.sv", t) == {"tc_134_helper": "tc_134_b.sv"}
    assert gen.foreign_helpers(t / "tc_007_a.sv", t) == {}
    # rv32iv: the first version took locals and literal digits for helpers (`int base;` in two files, the `h55` of `32'h55`) and the step failed
    (t / "tc_040_d.sv").write_text("task automatic tc_040_d(); int base; logic [31:0] v = 32'h55; base = 0; endtask\n")
    (t / "tc_041_e.sv").write_text("task automatic tc_041_e(); int base; base = 32'h55 + 1; endtask\n")
    assert gen.foreign_helpers(t / "tc_041_e.sv", t) == {}


def test_a_change_request_on_the_shared_top_shows_every_component_file():
    """rv32iv: `[tb:top]` fixes for monitors in env/*.svh were given tb_top.sv only ("only this file"); the session edited tb_top.sv and
    the bugs stayed."""
    from q3tui.flows.dv.plain.task import top_change_prompt
    p = top_change_prompt(path="src/tb/tb_top.sv", requests=["mc_wait_halt measures from the first fetch"],
                          files={"src/tb/tb_top.sv": "module tb_top; endmodule", "src/tb/env/mon_core.svh": "task automatic mc_wait_halt(); endtask"})
    assert "src/tb/env/mon_core.svh" in p and "task automatic mc_wait_halt" in p and "chỉ file này" not in p


def test_a_changed_spec_decision_reaches_the_dv_spec_update(tmp_path):
    """rv32iv: the RTL flow's decision rewrote ASM-037 ("wdata tied to 1, we a short pulse"); no requirement changed, the DV spec updated only its
    introduction, and a monitor rule checking we == wdata every cycle failed 180 tests."""
    from q3tui.flows.dv.plain.dvspec import DvSpecStep, _hashed, spec_decisions

    doc = tmp_path / "spec.md"
    doc.write_text("| ID | Type | Text |\n|---|---|---|\n| ASM-037 | Decision | we and wdata pulse together |\n| DEP-001 | Dep | VCS |\n"
                   "| REQ-001 | R | x |\n")
    old = spec_decisions([doc])
    assert set(old) == {"ASM-037", "DEP-001"}
    doc.write_text(doc.read_text().replace("we and wdata pulse together", "wdata tied to 1, we a short pulse"))
    snap = {"reqs": {}, "params": {}, "features": {}}
    changes = DvSpecStep._changes({**snap, "decisions": old}, {**snap, "decisions": spec_decisions([doc])})
    assert changes == ["spec decision ASM-037 changed: Decision wdata tied to 1, we a short pulse (was: Decision we and wdata pulse together)"]
    assert DvSpecStep._changes(snap, {**snap, "decisions": old}) == []         # (a DV spec from before: nothing to compare with)
    assert "decisions" not in _hashed({**snap, "decisions": old})


def test_a_failure_most_tests_share_is_judged_now_not_after_the_last_batch():
    """rv32iv: a stale monitor rule failed 184 of 203 tests; two more batches were built and run before the triage saw it."""
    from q3tui.flows.dv.plain.simulate import shared_failure

    rule = "[c1] mon_core: we != wdata in {} cycle(s), expected 0"
    failed = [(f"TC-{i:03d}", rule.format(i) + f"; [c2] check {'abcdef'[i]} wrong") for i in range(6)]
    assert shared_failure(failed, 8) == "mon_core: we != wdata in N cycle(s), expected N"
    assert shared_failure(failed, 20) == ""                                   # (6 of 20: not most of the run)
    assert shared_failure(failed[:4], 4) == ""                                # (too few to call it shared)
    assert shared_failure([(f"TC-{i}", f"x{i} wrong at {i}") for i in range(3)] + [("TC-9", "")], 4) == ""


def test_a_prepare_update_keeps_the_manifest_entries_of_the_tests_its_answer_does_not_list(tmp_path):
    """rv32iv: an update for 7 changed tests that load no files wrote a manifest without the 10 MNIST tests; they then failed on missing plusargs
    instead of waiting, blocked, for the toolchain."""
    from types import SimpleNamespace
    from q3tui.flows.dv.prepare.step import _with_kept

    (tmp_path / "selected_testplan.json").write_text(json.dumps({"test_cases": [{"tc_id": "TC-005"}, {"tc_id": "TC-119"}]}))
    eng = SimpleNamespace(project=SimpleNamespace(schemas_dir=tmp_path))
    old = {"tests": [{"tc_id": "TC-119", "files": ["imem.hex"], "status": "not built", "missing": []},
                     {"tc_id": "TC-007", "files": ["x.hex"], "status": "not built", "missing": []}]}   # (TC-007 left the plan)
    new = [{"tc_id": "TC-005", "files": []}]
    assert _with_kept(eng, old, new, True) == [{"tc_id": "TC-005", "files": []}, {"tc_id": "TC-119", "files": ["imem.hex"]}]
    assert _with_kept(eng, old, new, False) == new                            # (a first run or a regeneration: the answer is the whole list)


# -- functional coverage ----------------------------------------------------------------------------------------------------------------------------

COV_MAIN = {"sample_at": "each accepted write", "req_ids": ["REQ-001"], "points": [
    {"name": "cp_len", "what": "burst length", "width": 4, "bins": [{"name": "one", "values": "0"}, {"name": "mid", "values": "[1:14]"},
                                                                     {"name": "max", "values": "15"}]}]}


def test_functional_coverage_from_the_dv_spec_model_to_the_holes_handed_to_the_test_plan_and_your_exclusions(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import coverage
    from q3tui.flows.dv.plain.planning import COV_EXCLUDE

    llm.vlsit_coverage = {"main": COV_MAIN}
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    assert "## Group `main`" in llm.vlsit_coverage_prompts[0] and "REQ-001" in llm.vlsit_coverage_prompts[0]
    m = artifacts.read(eng.project, coverage.MODEL)
    assert [g["name"] for g in m["groups"]] == ["main"] and set(m["basis"]) == {"main"}
    n = len(llm.calls)
    assert eng.evaluate(eng.by_name["dvspec"]).status == "done"
    run_step(eng, "dvspec")
    assert not [c for c in llm.calls[n:] if c.name == "tb_dvspec_coverage"]  # (unchanged groups: not asked again)

    run_all(eng)
    svh = (tmp_path / "src" / "tb" / coverage.FILE).read_text()
    assert "class cov_main;" in svh and "covergroup cg with function sample(bit [3:0] v_cp_len)" in svh
    assert "cov_main_h.sample(" in (tmp_path / "src" / "tb" / "tb_top.sv").read_text()
    assert "cov_main_h.sample(cp_len" in calls(llm, "tb_top")[0].prompt  # (the writer is told the sample call and its event)

    # TC-001 hits `one`, TC-002 `max`: merged 2/3; the holes (with their values) go to the test plan, scoped to the group
    (tmp_path / "cov_TC-001.txt").write_text("TC_COV <tc> main 33.3333\nTC_COVBIN <tc> main.cp_len one 4\n")
    (tmp_path / "cov_TC-002.txt").write_text("TC_COV <tc> main 33.3333\nTC_COVBIN <tc> main.cp_len max 1\n")
    run_step(eng, "simulate")
    cur = coverage.current(eng.project)
    assert cur["score"] == 66.67 and cur["groups"][0]["items"][0]["holes"] == ["mid"] and not cur["mismatches"]
    from q3tui.flows.dv.plain import dvspec as dvspec_doc, report
    from q3tui.flows.spec.lib.base import layout

    rep = report.build(eng.project, layout(eng), None)  # (the sign-off: the requirement traced to the group is partial, the holes not verified)
    r1 = next(c for c in rep["coverage_summary"] if c["req_id"] == "REQ-001")
    assert r1["functional_coverage"] == 66.67 and r1["status"] == "partial"
    assert any(x.startswith("functional coverage of main (REQ-001): 66.67% below the goal 100.0% — holes: cp_len (2/3 hit): mid") for x in rep["not_verified"])
    assert "| Functional coverage | 66.67% (goal 100.0%); below: main" in report.render(rep)
    assert "Functional coverage: 66.67% (goal 100.0%)" in "\n".join(dvspec_doc._functional(eng))
    assert "Score **66.67%**" in (tmp_path / "reports" / "dv_coverage.md").read_text()
    fb = eng.state.feedback.get("testplan") or []
    assert len(fb) == 1 and fb[0].startswith("[testplan:main]") and "mid = {[1:14]}" in fb[0] and "coverage_unreachable" in fb[0]
    assert "samples each point as defined: cp_len: burst length" in fb[0] and "planned for these holes" not in fb[0]
    assert eng.state.step_meta["simulate"].get("loop")

    # the test plan re-plans only that group; the planner says `mid` cannot be reached: a question, and your answer leaves it out
    llm.vlsit_cov_unreachable = [{"bins": ["main.cp_len mid"], "reason": "the spec allows only single and full bursts."}]
    n = len(llm.vlsit_group_prompts) if hasattr(llm, "vlsit_group_prompts") else 0
    run_step(eng, "testplan")
    assert len(llm.vlsit_group_prompts) == n + 1 and "mid = {[1:14]}" in llm.vlsit_group_prompts[-1]
    q = next(q for q in eng.questions() if "functional coverage of group main" in q["question"].lower())
    eng.answer(q["id"], COV_EXCLUDE)
    run_step(eng, "testplan")
    assert artifacts.read(eng.project, coverage.EXCLUDED)["excluded"][0]["bins"] == ["main.cp_len mid"]
    cur = coverage.current(eng.project)
    assert cur["score"] == 100.0 and cur["excluded"] == ["main.cp_len mid"]
    ids = [q["id"] for q in json.loads((tmp_path / "schemas/questions/testplan.json").read_text())]
    for _ in range(2):  # (rv32iv: an answered question was written twice as often by every run — 32 times after five)
        eng.regenerate = False
        eng.state.steps["testplan"].inputs_hash = ""
        run_step(eng, "testplan")
    assert [q["id"] for q in json.loads((tmp_path / "schemas/questions/testplan.json").read_text())] == ids and len(set(ids)) == len(ids)
    # (rv32iv: ten such answers cost a $2.68 update of the whole plan before the one group a request named)
    whole = lambda: sum(c.name == "tb_plan" for c in llm.calls)  # noqa: E731 - (not the groups' own calls, tb_plan_g<n>)
    n, g = whole(), len(llm.vlsit_group_prompts)
    eng.request_change("testplan", "[testplan:main] one more corner")
    run_step(eng, "testplan")
    assert whole() == n and len(llm.vlsit_group_prompts) == g + 1
    # a test hits it after all: it is not unreachable, and counts again
    data = artifacts.read(eng.project, coverage.RESULTS)
    data["tests"]["TC-001"]["bins"]["main.cp_len"]["mid"] = 1
    artifacts.write(eng.project, coverage.RESULTS, data, check=False)
    cur = coverage.current(eng.project)
    assert cur["excluded"] == [] and cur["groups"][0]["items"][0]["hit"] == 3


def test_holes_a_constant_sample_causes_go_to_the_testbench_once_and_not_to_the_test_plan(tmp_path, tools_dir, llm):
    """rv32iv: the monitor sampled the image position as `2'd1`: the tests of the first and the last image passed, their bins stayed holes, and round
    after round the test plan was asked for tests that could not hit them."""
    llm.vlsit_coverage = {"main": COV_MAIN}
    llm.vlsit_cov_value = "4'd0"
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    run_all(eng)
    eng.project.cfg.tb.rerun_passed = True
    (tmp_path / "cov_TC-001.txt").write_text("TC_COVBIN <tc> main.cp_len one 4\n")
    run_step(eng, "simulate")
    fb = eng.state.feedback.pop("tb", None) or []
    assert len(fb) == 1 and fb[0].startswith("[tb:top]") and "cp_len: mid, max. Definitions: cp_len: burst length" in fb[0]
    assert not eng.state.feedback.get("testplan") and eng.state.step_meta["simulate"].pop("loop")  # (no test can fill them: the planner is not asked)
    run_step(eng, "simulate")  # (still a constant after the fix it was asked for: holes like the others, the testbench is not asked again)
    assert not eng.state.feedback.get("tb") and "mid = {[1:14]}" in eng.state.feedback["testplan"][0]


def test_an_unreachable_claim_is_dropped_when_a_test_hit_the_bin_and_each_bin_is_asked_once():
    from q3tui.flows.dv.plain.planning import tidy_cov_questions

    def q(i, bins, code="cov_unreachable"):
        return {"id": i, "code": code, "bins": bins, "reason": "why.", "question": f"old text {i}"}

    entries = [q("Q-TP1", ["g.a x"]), q("Q-TP2", ["g.a x", "g.a y", "g.a z"]), q("Q-TP3", ["g.a z", "g.a y"]), {"id": "Q-TP4", "question": "other"},
               q("Q-TP1", ["g.a x"]), q("Q-TP5", ["g.a hit"])]
    out = tidy_cov_questions(entries, {"Q-TP1": "Leave them out of the coverage"}, {"g.a hit"})
    assert {e["id"]: e.get("bins") for e in out} == {"Q-TP1": ["g.a x"], "Q-TP2": ["g.a y", "g.a z"], "Q-TP4": None} and len(out) == 3
    two = next(e for e in out if e["id"] == "Q-TP2")
    assert "group g" in two["question"] and "g.a y, g.a z" in two["question"] and "g.a x" not in two["question"] and "why." in two["question"]


def test_an_answer_can_leave_out_some_of_a_questions_bins():
    from q3tui.flows.dv.plain.planning import COV_EXCLUDE, left_out

    q = {"bins": ["g.cp_lat over", "g.x_lat add,five", "g.x_lat add,over", "g.x_lat sub,five"]}
    assert left_out(q, COV_EXCLUDE) == q["bins"] and left_out(q, "Keep them: a test must reach them") == [] and left_out(q, "") == []
    assert left_out(q, COV_EXCLUDE + " except *,five") == ["g.cp_lat over", "g.x_lat add,over"]
    assert left_out(q, COV_EXCLUDE + ", except: x_lat add,five; g.cp_lat over.") == ["g.x_lat add,over", "g.x_lat sub,five"]
    assert left_out(q, COV_EXCLUDE + " — the spec rules them out") == q["bins"]                                             # (a reason is no exception)


def test_the_coverage_rounds_go_on_until_the_goal_or_the_last_round_even_when_a_round_raises_nothing(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import coverage

    llm.vlsit_coverage = {"main": COV_MAIN}
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    run_all(eng)
    eng.project.cfg.tb.rerun_passed = True
    eng.project.cfg.tb.coverage_rounds = 2
    (tmp_path / "cov_TC-001.txt").write_text("TC_COVBIN <tc> main.cp_len one 4\n")
    for n in (1, 2):                    # (the same score twice: the second round is still handed over)
        run_step(eng, "simulate")
        assert len(eng.state.feedback.pop("testplan", None) or []) == 1, n
        eng.state.step_meta["simulate"].pop("loop", None)
    run_step(eng, "simulate")           # (the last round is used: it stops)
    assert not eng.state.feedback.get("testplan") and eng.state.step_meta["simulate"]["coverage_stopped"] == 33.33
    for t in ("TC-001", "TC-002"):     # (the goal reached: it stops, the record cleared)
        (tmp_path / f"cov_{t}.txt").write_text("TC_COVBIN <tc> main.cp_len one 1\nTC_COVBIN <tc> main.cp_len mid 1\nTC_COVBIN <tc> main.cp_len max 1\n")
    run_step(eng, "simulate")
    assert coverage.current(eng.project)["score"] == 100.0 and "coverage_rounds" not in eng.state.step_meta["simulate"]


def test_the_coverage_loop_stops_at_a_round_that_does_not_raise_the_score_with_coverage_stop_flat(tmp_path, tools_dir, llm):
    from q3tui.flows.dv.plain import coverage

    llm.vlsit_coverage = {"main": COV_MAIN}
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    run_all(eng)
    eng.project.cfg.tb.rerun_passed = True  # (the fake coverage comes from files the run reads, not from the test: every test runs)
    eng.project.cfg.tb.coverage_stop_flat = True
    (tmp_path / "cov_TC-001.txt").write_text("TC_COVBIN <tc> main.cp_len one 4\n")
    run_step(eng, "simulate")
    assert len(eng.state.feedback.get("testplan") or []) == 1
    eng.state.feedback.pop("testplan")
    eng.state.step_meta["simulate"].pop("loop", None)
    run_step(eng, "simulate")  # (the same score: the round raised nothing — it stops, with a warning, and hands nothing over)
    assert not eng.state.feedback.get("testplan") and not eng.state.step_meta["simulate"].get("loop")
    (tmp_path / "cov_TC-002.txt").write_text("TC_COVBIN <tc> main.cp_len max 1\n")
    plan = artifacts.read(eng.project, "test_plan.json")  # (a test the last round's request brought, as if testplan had planned it)
    plan["test_cases"].append({**plan["test_cases"][0], "tc_id": "TC-009", "group": "main"})
    artifacts.write(eng.project, "test_plan.json", plan, check=False)
    run_step(eng, "simulate")  # (it went up: another round)
    assert len(eng.state.feedback.get("testplan") or []) == 1
    fb = eng.state.feedback["testplan"][0]   # (`mid` was a hole of the last round's request too, and TC-009 did not hit it)
    assert "TC-009 — planned for these holes in the last round — pass, yet cp_len mid still not hit" in fb and "TC-001" not in fb.split("Holes")[1]
    eng.state.feedback.pop("testplan")
    eng.state.step_meta["simulate"].pop("loop", None)
    eng.project.cfg.tb.coverage = False  # (switched off: nothing measured, nothing handed back)
    assert coverage.model(eng.project) == [] and coverage.current(eng.project) is None


def test_a_generated_coverage_file_that_does_not_compile_goes_to_the_dv_spec_never_to_an_llm_fix(tmp_path, tools_dir, llm):
    """rv32iv: a bin named `byte` (an SV keyword) broke src/tb/tb_coverage.svh and tb gave it to an LLM fixer — code writes it again every run."""
    from q3tui.flows.dv.plain import coverage

    llm.vlsit_coverage = {"main": {**COV_MAIN, "points": [{**COV_MAIN["points"][0], "what": "SYNTAX_ERR"}]}}
    eng = dv_engine(tmp_path, tools_dir)
    run_step(eng, "dvspec")
    run_all(eng)
    assert not calls(llm, "tb_fix_tb_coverage")
    fb = eng.state.feedback.get("dvspec") or []
    assert fb and fb[0].startswith("[dvspec:coverage]") and "do not compile" in fb[0] and "syntax error" in fb[0]
    assert "SYNTAX_ERR" in (tmp_path / "src" / "tb" / coverage.FILE).read_text()  # (left as code wrote it)



def test_a_blocked_tests_group_waits_for_it_and_the_other_groups_holes_still_go_to_the_plan(tmp_path, tools_dir, llm):
    """rv32iv: 16 firmware tests blocked on a tool kept every group's holes from the planner."""
    from types import SimpleNamespace

    from q3tui.flows.dv.plain import coverage, simulate

    llm.vlsit_coverage = {"main": COV_MAIN}
    eng = dv_engine(tmp_path, tools_dir, run_mode="noprog")
    run_step(eng, "dvspec")
    run_all(eng)
    (tmp_path / "cov_TC-001.txt").write_text("TC_COVBIN <tc> main.cp_len one 4\n")
    run_step(eng, "simulate")  # (TC-002 blocked, and it is in `main`: main's holes wait for it)
    assert not eng.state.feedback.get("testplan")
    logs: list[str] = []
    ctx = SimpleNamespace(engine=eng, project=eng.project, cfg=eng.project.cfg, emit=lambda kind, **k: logs.append(k.get("message", "")))
    cur = coverage.current(eng.project)
    assert simulate._hand_holes(eng.by_name["simulate"], ctx, cur, waiting={"main"}) is False and "wait for its blocked test(s)" in logs[-1]
    assert simulate._hand_holes(eng.by_name["simulate"], ctx, cur, waiting={"other"}) is True  # (a blocked test of another group: main goes)
    assert (eng.state.feedback.get("testplan") or [""])[0].startswith("[testplan:main]")


def test_a_tool_the_build_needs_and_nobody_has_is_installed_into_the_project_and_a_failed_install_is_a_question(tmp_path, tools_dir, llm, riscv,
                                                                                                                monkeypatch):
    """You: tools not installed are downloaded by the flow itself, into the project. The LLM writes each recipe (data), code runs it in
    tools/<name>/ (in the order the recipes need), records the program as its role; a recipe code refuses (root) or that fails is fixed once,
    then asked about — with an option to try again."""
    from q3tui.flows.dv.prepare import step as prep
    from q3tui.steps.common import load_answers, save_answer

    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("Q3TUI_HOME", str(tmp_path / "home"))
    llm.vlsit_prepare_tools = [{"name": "fake-cc", "var": "RV_CC", "purpose": "compiles b.S"}, {"name": "fake-iss", "var": "SPIKE"},
                               {"name": "bad-tool", "purpose": "a model"}]
    llm.vlsit_install = {
        "fake-iss": {"steps": [{"what": "copy", "cmd": f"mkdir -p bin && cp {riscv}/spike bin/fake-iss && test -x ../fake-cc/bin/fake-cc"}],
                     "binary": "bin/fake-iss", "after": ["fake-cc"]},  # (it needs fake-cc installed first)
        "fake-cc": {"steps": [{"what": "unpack", "cmd": f"mkdir -p bin && cp {riscv}/riscv64-unknown-elf-gcc bin/fake-cc"}], "binary": "bin/fake-cc"},
        "bad-tool": {"steps": [{"what": "system package", "cmd": "sudo apt-get install -y bad-tool"}], "binary": "bin/bad-tool"}}
    eng = prep_engine(tmp_path, tools_dir, riscv, roles=False)
    cfg = (tmp_path / "q3tui.yaml").read_text()
    (tmp_path / "q3tui.yaml").write_text(cfg.replace("    run: ", "    sw_build: {cmd: 'make -C {src} PROG_DIR={out} {tool_vars}'}\n    run: ", 1))
    eng = Engine(Project.open(tmp_path))
    run_all(eng)
    run_step(eng, "prepare")
    first = llm.vlsit_install_prompts[0]
    assert f"$PREFIX = {tmp_path / 'tools' / 'fake-cc'}" in first and "This machine: Linux" in first and "never root" in first.lower()
    assert "no root, system package manager" in llm.vlsit_install_prompts[1] and "`bad-tool`" in llm.vlsit_install_prompts[1]  # (one fix, bad-tool only)
    assert len(llm.vlsit_install_prompts) == 2
    roles = json.loads((tmp_path / "config" / "tools.json").read_text())["roles"]
    assert roles["fake-cc"]["cmd"].startswith(str(tmp_path / "tools" / "fake-cc" / "bin" / "fake-cc"))
    assert roles["fake-iss"]["cmd"].startswith(str(tmp_path / "tools" / "fake-iss" / "bin" / "fake-iss"))
    step = eng.by_name["prepare"]
    meta = eng.state.step_meta["prepare"]
    qs = {meta["tool_questions"][q.id]: q for q in step.questions_list(eng) if q.id in meta["tool_questions"]}
    assert sorted(qs) == ["bad-tool"] and "failed" in qs["bad-tool"].question and prep.INSTALL in [o.label for o in qs["bad-tool"].options]
    assert not json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())["built"]
    assert step.more_to_do(eng) is None  # (bad-tool tried twice: waits for your answer)
    meta["install"]["bad-tool"]["tries"] = 0
    assert "tools to install into tools/: bad-tool" in step.more_to_do(eng)  # (a project prepared before installing existed: stale for it)
    meta["install"]["bad-tool"]["tries"] = prep.INSTALL_TRIES

    n = len(llm.vlsit_install_prompts)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "prepare")  # (tried twice: not again until you say so)
    assert len(llm.vlsit_install_prompts) == n
    llm.vlsit_install["bad-tool"] = {"steps": [{"what": "build", "cmd": f"mkdir -p bin && cp {riscv}/dtc bin/bad-tool"}], "binary": "bin/bad-tool"}
    save_answer(step._q_paths(eng)[1], next(iter(qs.values())).id, prep.INSTALL)
    eng = Engine(Project.open(tmp_path))
    run_step(eng, "prepare")
    assert len(llm.vlsit_install_prompts) == n + 1 and (tmp_path / "tools" / "bad-tool" / "bin" / "bad-tool").is_file()
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    assert man["built"] and man["tests"][0]["status"] == "ready" and man["toolchain"]["fake-cc"].startswith(str(tmp_path / "tools"))


def test_install_recipes_run_in_order_and_find_the_program():
    from types import SimpleNamespace

    from q3tui.flows.dv.prepare import step as prep
    from q3tui.flows.dv.prepare import toolchain

    r = {n: SimpleNamespace(after=a) for n, a in {"spike": ["dtc"], "dtc": [], "gcc": ["nope"], "x": ["y"], "y": ["x"]}.items()}
    order = prep.PrepareStep._install_order(r)
    assert order.index("dtc") < order.index("spike") and set(order) == set(r)  # (an unknown name and a cycle are ignored)
    assert toolchain.recipe_problems(["curl -fL u -o a.tgz", "tar xzf a.tgz", "make -j$JOBS install"]) == []
    assert len(toolchain.recipe_problems(["sudo make install", "apt-get install foo", "rm -rf / "])) == 3
    assert toolchain.tool_prefix(Path("/p/tools"), "riscv64-unknown-elf-gcc") == Path("/p/tools/riscv64-unknown-elf-gcc")


def test_a_tool_installed_by_hand_outside_path_is_found_before_anything_is_downloaded(tmp_path, monkeypatch):
    """rv32iv: the RISC-V GCC sat in /tools/OSS/riscv/bin (not on PATH) and its role named only the bare program: a 690 MB download began."""
    from types import SimpleNamespace

    from q3tui.flows.dv.prepare import toolchain

    site = tmp_path / "site" / "OSS" / "xcc" / "bin"
    site.mkdir(parents=True)
    (site / "xcc-gcc").write_text("#!/bin/sh\n")
    (site / "xcc-gcc").chmod(0o755)
    monkeypatch.setattr(toolchain, "HOST_GLOBS", (str(tmp_path / "site" / "*" / "*" / "bin"),))
    monkeypatch.setattr(toolchain, "_HOST", None)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    assert site in toolchain.host_dirs()
    assert toolchain.locate(None, "xcc-gcc") == (str(site / "xcc-gcc"), "")
    tools = SimpleNamespace(roles={"cc": SimpleNamespace(cmd="xcc-gcc {args}")})  # (a role naming only the bare program, not on PATH)
    monkeypatch.setattr("q3tui.eda.tools.available", lambda t, r: False)
    monkeypatch.setattr("q3tui.eda.tools.binary_of", lambda r: r.cmd.split()[0])
    assert toolchain.locate(tools, "xcc-gcc") == (str(site / "xcc-gcc"), "")
    assert toolchain.locate(None, "nowhere-tool")[0] is None


def test_the_plusargs_prepare_names_for_a_test_reach_its_run(tmp_path, tools_dir, llm, riscv):
    """rv32iv: the MNIST tests' files were built (and a plusargs.txt with the line to use), yet nothing passed them: every one failed on "a
    required plusarg is missing". prepare says per test what its run gets (+NAME=file → its absolute path, and a file the build writes with
    the rest, read when the test runs); simulate passes them on that test's run only; an old manifest without them makes prepare stale."""
    from q3tui.flows.dv.plain import simulate as sim

    llm.vlsit_prepare_tests = [{"tc_id": "TC-002", "files": ["b.list"], "plusargs": ["+PROG=b.list", "N_IMG=3"], "plusargs_file": "more.txt"}]
    eng = prep_engine(tmp_path, tools_dir, riscv)
    run_all(eng)
    run_step(eng, "prepare")
    man = json.loads((tmp_path / "schemas" / "sw_manifest.json").read_text())
    prog = tmp_path / "build/tb/programs"
    (prog / "more.txt").write_text("+IMG_ADDR=18f30 +LOGIT_ADDR=192c0\n")  # (the fake build does not write it: as the real one would)
    run_step(eng, "simulate")
    got = (tmp_path / "args_TC-002.txt").read_text().split()
    assert got == [f"+PROG={prog / 'b.list'}", "+N_IMG=3", "+IMG_ADDR=18f30", "+LOGIT_ADDR=192c0"]
    assert not (tmp_path / "args_TC-001.txt").exists()                               # (a test that reads nothing gets nothing)
    assert sim.test_plusargs(eng.project)["TC-002"][1] == prog / "more.txt"
    step = eng.by_name["prepare"]
    assert step.more_to_do(eng) is None
    man["tests"] = [{k: v for k, v in t.items() if k not in ("plusargs", "plusargs_file")} for t in man["tests"]]
    (tmp_path / "schemas" / "sw_manifest.json").write_text(json.dumps(man))
    assert "plusargs" in step.more_to_do(eng)                                         # (a manifest from before: prepare runs again for them)



def test_a_group_request_is_planned_also_when_the_test_plan_resumes(tmp_path, tools_dir, llm):
    """rv32iv: the coverage round handed 18 groups' holes to the test plan while it was resuming (a streamed test sent back, a plan saved
    part-way): the resume path planned no group, the step ended "done" with the 18 requests unread and the one round was spent."""
    from q3tui.steps.common import scoped

    llm.vlsit_coverage = {"main": COV_MAIN}
    eng = dv_engine(tmp_path, tools_dir)
    run_all(eng)
    meta = eng.state.step_meta["testplan"]["plan"]
    meta["partial"], meta["waves_done"] = True, True     # (resuming: no update of its own)
    eng.request_change("testplan", scoped("testplan", "main", "functional coverage holes: cp_len: mid = {[1:14]} — plan tests that reach them"))
    n = len(getattr(llm, "vlsit_group_prompts", []))
    run_step(eng, "testplan")
    assert len(llm.vlsit_group_prompts) == n + 1 and "mid = {[1:14]}" in llm.vlsit_group_prompts[-1]
    assert not eng.state.feedback.get("testplan")


# -- sign-off: the tags, what you accept, what you cannot ------------------------------------------------------------------------------------

def test_a_failure_mode_tag_is_linked_to_the_check_behind_it(tmp_path):
    from q3tui.flows.dv.plain import activity

    text = ('// TC-001 | REQ-001\n// Failure modes: FM9 x\n'
            'task automatic tc001_ill(input int v);\n  if (v) begin\n    `TC_CHECK(err === 1, "e")\n  end else\n    `TC_CHECK(ok, "o")\nendtask\n'   # 3-8
            'task automatic tc_001_a();\n  `TC_CASE("c1")  // FM1: too loose -> accepted\n  tc001_ill(1);\n'                                          # 9-11
            '  // FM2/FM3: lost -> 0\n  `TC_CHECK(a, "a")\n  // FM4: x -> 1; FM5: y -> 2\n  `TC_CHECK(b,\n    "b")  // FM6: late -> 3\n'            # 12-16
            '  // precondition for FM7: setup\n  // FM8: model differs\n  sb_compare(3);\n  // FM7: nothing follows\nendtask\n// FM9: after the end\n')
    links, loose = activity.fm_links(text)
    assert links == {1: [5, 7], 2: [13], 3: [13], 4: [15], 5: [15], 6: [15]} and loose == {7, 8}
    env = tmp_path / "env"
    env.mkdir()
    (tmp_path / "tb_top.sv").write_text("module tb_top;\nendmodule\n")
    (env / "sb.svh").write_text('task automatic sb_compare(input int n);\n  `TC_CHECK(n == m, "sb")\nendtask\n')
    links, loose = activity.fm_links(text, activity.env_checkers(tmp_path))
    assert links[8] == ["sb.svh:2"] and loose == {7}

    (tmp_path / "tests").mkdir()
    f = tmp_path / "tests" / "tc_001_a.sv"
    f.write_text(text)
    log = "TC_CHECKS TC-001 n=4\nTC_HIT TC-001 tests/tc_001_a.sv:7 1\nTC_HIT TC-001 tests/tc_001_a.sv:13 1\nTC_HIT TC-001 env/sb.svh:2 2\n"
    a = activity.parse(log, "TC-001", f, [f"m{k}" for k in range(1, 10)])
    assert a["fm_unchecked"] == ["FM4 (m4)", "FM5 (m5)", "FM6 (m6)"] and a["fm_unlinked"] == ["FM7 (m7)", "FM9 (m9)"]


def test_an_existing_test_is_not_sent_back_for_an_unlinked_tag_and_code_fixes_its_header():
    c = {"tc_id": "TC-001", "name": "a", "req_ids": ["REQ-001"], "failure_modes": ["stuck"]}
    text = '// TC-001 | REQ-001, REQ-002\ntask automatic tc_001_a();\n  `TC_CHECK(q, "x")\n  // FM1: stuck -> 0\n  other_check(1);\nendtask\n'
    fixed = tb_plan.fixed_header(c, text)
    assert fixed.startswith("// TC-001 | REQ-001\ntask") and tb_plan.fixed_header(c, fixed) is None
    assert tb_plan.source_problems(c, fixed) == [] and any("FM1" in p for p in tb_plan.source_problems(c, fixed, strict=True))
    assert tb_plan.source_problems(c, fixed, strict=True, env={"other_check": ["sb.svh:2"]}) == []
    assert tb_plan.fixed_header(c, "// a test\n" + text) is None and tb_plan.fixed_header(c, text.replace("TC-001 |", "TC-002 |")) is None


def test_short_quotes_are_a_warning_and_wrong_ones_block(tmp_path):
    from q3tui.flows.dv.plain import conformance, rigor

    cases = [{"tc_id": "TC-001", "rows": [{"id": "c1", "spec_quote": "`o_q`=0"}, {"id": "c2", "spec_quote": "o_q goes to one after reset"}]}]
    corpus = rigor.corpus_of(["The reset value of o_q is 1."])
    found = conformance.quote_issues(cases, corpus, strict=False)
    assert len(found) == 1 and found[0].startswith("TC-001 c2") and found[0].tc == "TC-001"
    assert conformance.short_quotes(cases) == ["TC-001 c1"] and len(conformance.quote_issues(cases, corpus, strict=True)) == 2
    (tmp_path / "schemas").mkdir()
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    (tmp_path / "schemas/test_plan.json").write_text(json.dumps({"test_cases": cases}))
    (tmp_path / "schemas/dv_check_activity.json").write_text(json.dumps({"tests": [{"tc_id": "TC-001", "fm_unlinked": ["FM2 (late)"]}]}))
    from types import SimpleNamespace
    said = conformance.notes(Project.open(tmp_path), SimpleNamespace(schemas=tmp_path / "schemas"))
    assert len(said) == 2 and "TC-001 c1" in said[0] and "FM2 (late)" in said[1]


def test_you_accept_a_finding_with_a_reason_until_its_test_changes(tmp_path, tools_dir, llm):
    from q3tui.core.ops import Ops
    from q3tui.flows.dv.plain import accept

    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 0, coverage: false}\n")
    data = artifacts.read(eng.project, "selected_testplan.json")
    data["test_cases"][0]["quality_findings"] = [{"tc_id": "TC-001", "severity": "must", "problem": "wrong oracle"}]
    artifacts.write(eng.project, "selected_testplan.json", data, check=False)
    step, ops, md = eng.by_name["signoff"], Ops(eng), tmp_path / "reports/dv_verification_report.md"
    run_step(eng, "signoff")
    row, = artifacts.read(eng.project, "dv_verification_report.json")["signoff_acceptable"]
    assert "wrong oracle" in row["text"] and f"`{row['id']}`" in md.read_text() and step.approval_blocker(eng)
    for bad in [(row["id"], " "), ("00000000", "fine")]:
        with pytest.raises(EngineError):
            ops.accept_finding(*bad)
    assert step.approval_blocker(eng)
    ops.accept_finding(row["id"], "the spec allows both")
    run_step(eng, "signoff")
    assert step.approval_blocker(eng) is None and "Accepted by you" in md.read_text() and "the spec allows both" in md.read_text()
    ops.withdraw_acceptance(row["id"])
    assert "wrong oracle" in step.approval_blocker(eng)
    ops_row = {**row, "subject": "another version of the test"}
    accept.accept(eng.project, ops_row, "old")
    assert "wrong oracle" in step.approval_blocker(eng)  # (accepted for the test as it was: not for this one)


def test_evidence_cannot_be_accepted(tmp_path, tools_dir, llm):
    eng = _signoff_engine(tmp_path, tools_dir, llm, extra_cfg="tb: {mutants: 0, coverage: false}\n")
    log = tmp_path / "build/sim/tb/run_TC-001.log"
    log.write_text(log.read_text() + "TC-001 UNCHECKED latency: not pinned\n")
    run_step(eng, "signoff")
    rep = artifacts.read(eng.project, "dv_verification_report.json")
    assert any("UNCHECKED" in x for x in rep["signoff_blockers"]) and rep["signoff_acceptable"] == []


def test_a_partial_requirement_names_what_is_missing(tmp_path, tools_dir, llm, monkeypatch):
    from types import SimpleNamespace

    from q3tui.flows.dv.plain import conformance, coverage

    proj = SimpleNamespace(cfg=SimpleNamespace(tb=SimpleNamespace(mutants=0, coverage_goal=100.0)))
    group = {"group": "g", "req_ids": ["REQ-001"], "pct": 99.0, "items": [{"name": "p", "hit": 1, "bins": 2, "holes": ["b"]}]}
    monkeypatch.setattr(coverage, "enabled", lambda p: True)
    monkeypatch.setattr(coverage, "model", lambda p: [])
    monkeypatch.setattr(coverage, "current", lambda p: {"groups": [group], "below": ["g"], "mismatches": [], "score": 99.0, "goal": 100.0})
    rows = [{"req_id": r, "status": "partial", "mutation_score": m} for r, m in (("REQ-001", None), ("REQ-002", 0.5), ("REQ-003", None))]
    out = conformance.closure_issues(proj, None, {"coverage_summary": rows, "tc_results": []}, {"score": {"threshold": 0.85}})
    can = [x for x in out if isinstance(x, conformance.Issue)]
    assert len(out) == 3 and [x for x in out if x not in can] == ["REQ-003: partial"]  # (no reason known: it blocks)
    assert any("REQ-002" in x and "0.5" in x for x in can) and any("functional coverage of g" in x and "p (1/2 hit): b" in x for x in can)
