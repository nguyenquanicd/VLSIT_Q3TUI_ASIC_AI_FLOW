"""The dv triage's debug runs (flows/dv/debug.py, eda/vcd.py): a failing test runs again with a waveform dump (the tool role `wave`), the triage reads it, and a fix is
handed over only with evidence from such a run. Fake tools (a script that writes a VCD), fake LLM; no simulator."""

import asyncio
import sys
import threading
from pathlib import Path

import pytest

from q3tui import flows
from q3tui.core.project import Project
from q3tui.eda import vcd
from q3tui.flows.dv import debug
from q3tui.pipeline.base import StepFailed
from q3tui.pipeline.engine import Engine
from tests.test_dv_plain import llm, make_engine, run_all, run_step, tools_dir  # noqa: F401 - the fixtures

VCD = """$date today $end
$timescale 1ps $end
$scope module tb_top $end
$scope module u_dut $end
$var wire 1 ! o_flag $end
$var wire 8 " o_data [7:0] $end
$upscope $end
$var reg 1 # clk $end
$upscope $end
$enddefinitions $end
#0
$dumpvars
0!
b0 "
0#
$end
#5000
1#
b101 "
#10000
0#
1!
#15000
1#
bx "
"""

WAVE = '''import sys
tc, out, scopes = sys.argv[1], sys.argv[2], sys.argv[3:]
if not all(s.startswith("tb_top") for s in scopes):
    print("Error-[UCLI-DUMP-OBJ-NOT-FOUND] Object(s) not found"); sys.exit(1)
open(out, "w").write(open(sys.argv[0].replace("wave.py", "wave.vcd")).read())
print(f"TC_DETAIL {tc} FAIL: the checked value was wrong"); print(f"TC_RESULT {tc} FAIL")
'''


def test_the_vcd_reader_lists_signals_gives_values_in_a_window_and_finds_a_value(tmp_path):
    p = tmp_path / "a.vcd"
    p.write_text(VCD)
    h = vcd.header(p)
    assert [v.name for v in h.vars] == ["tb_top.u_dut.o_flag", "tb_top.u_dut.o_data", "tb_top.clk"] and h.ns_per_tick == 0.001 and h.end_ns() == 15.0
    assert [v.name for v in vcd.find_vars(h, "u_dut")] == ["tb_top.u_dut.o_flag", "tb_top.u_dut.o_data"]
    text = vcd.values(p, ["u_dut.o_data", "o_flag", "nope"], 0, 12)
    assert "nope: not in this dump" in text
    assert "tb_top.u_dut.o_data [8]: 'h00 at 0 ns; then 5: 'h05" in text and "tb_top.u_dut.o_flag [1]: 0 at 0 ns; then 10: 1" in text
    assert "15:" not in text  # (outside the window)
    assert vcd.find(p, "o_data", "0x5") == "tb_top.u_dut.o_data = 'h05 at 5 ns"
    assert vcd.find(p, "tb_top.clk", "1", nth=2) .startswith("tb_top.clk = 1 at 15 ns")
    assert "never becomes 1" in vcd.find(p, "o_flag", "1", after_ns=11)


def test_a_role_script_gets_its_placeholders_and_keeps_tcl_braces():
    text = debug.fill("dump -file {dump}\ndump -add {{scopes}} -depth {depth}\nrun {until}\nproc p {} { set a {x} }\n",
                      {"dump": Path("/w/D1.dump"), "scopes": ["tb_top.a", "tb_top.b"], "depth": 1, "until": ""})
    assert text == "dump -file /w/D1.dump\ndump -add {tb_top.a tb_top.b} -depth 1\nrun \nproc p {} { set a {x} }\n"


def with_wave(tmp_path, tools_dir):
    (tools_dir / "wave.py").write_text(WAVE)
    (tools_dir / "wave.vcd").write_text(VCD)
    y = tmp_path / "q3tui.yaml"
    y.write_text(y.read_text().replace("  roles:\n", f"  roles:\n    wave: {{cmd: '{sys.executable} {tools_dir}/wave.py {{tc}} {{vcd}} {{scopes}}', parse: vcs}}\n", 1))
    return Engine(Project.open(tmp_path))


def call_tool(stage, name, args):
    """What the LLM does with an in-process tool (run in a thread of its own: the fake stage is called from the engine's event loop)."""
    (t,) = [t for t in stage.sdk_tools if t.name == name]
    out = {}
    th = threading.Thread(target=lambda: out.update(asyncio.run(t.handler(args))))
    th.start()
    th.join()
    return out["content"][0]["text"]


def test_the_triage_probes_a_test_and_an_rtl_fix_goes_over_with_its_evidence(tmp_path, tools_dir, llm):
    seen = {}

    def triage(stage):
        seen["prompt"] = stage.prompt
        seen["tools"] = [t.name for t in stage.sdk_tools]
        assert "not found" in call_tool(stage, "sim_probe", {"test": "TC-002", "scopes": ["u_dut"]}).lower()  # (a wrong path: the tool's message, no dump)
        seen["probe"] = call_tool(stage, "sim_probe", {"test": "TC-002", "scopes": ["tb_top.u_dut"]})
        seen["values"] = call_tool(stage, "wave_values", {"dump": "D1", "signals": ["o_flag"], "end_ns": 12})
        return [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b is not registered", "request": "register b on the clock edge",
                 "evidence": "D1: tb_top.u_dut.o_flag rises at 10 ns, one cycle late"}]

    llm.vlsit_triage_verdicts = triage
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2")
    run_all(eng)
    eng = with_wave(tmp_path, tools_dir)
    with pytest.raises(StepFailed, match="handed to the rtl flow"):
        run_step(eng, "simulate")
    assert seen["tools"] == ["sim_probe", "wave_list", "wave_values", "wave_find"] and "show it before you hand a fix over" in seen["prompt"]
    assert seen["probe"].startswith("D1: TC-002 ran with a dump of tb_top.u_dut") and "TC_RESULT TC-002 FAIL" in seen["probe"] and "tb_top.u_dut.o_flag" in seen["probe"]
    assert "then 10: 1" in seen["values"]
    assert (tmp_path / "build/sim/tb/debug/D1.vcd").is_file()
    rtl = Engine(Project.open(tmp_path), flow=flows.load_flow("rtl")).state.feedback["rtl"]
    assert rtl == ["[rtl:leaf_b] From the simulation of the testbench (TC-002): b is not registered register b on the clock edge Evidence (a debug run of the simulation "
                   "triage): D1: tb_top.u_dut.o_flag rises at 10 ns, one cycle late"]
    assert [c.name for c in llm.calls].count("dv_triage") == 1


def test_a_fix_without_evidence_is_asked_for_it_once_then_handed_over_as_nothing(tmp_path, tools_dir, llm):
    asked = []

    def triage(stage):
        asked.append(stage)
        return [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b looks wrong", "request": "register b",
                 "evidence": "I read the whole path" if len(asked) == 1 else "D7: made up"}]

    llm.vlsit_triage_verdicts = triage
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2")
    run_all(eng)
    eng = with_wave(tmp_path, tools_dir)
    with pytest.raises(StepFailed, match="need your decision"):
        run_step(eng, "simulate")
    assert len(asked) == 2 and asked[1].resume == "s" and asked[1].prompt.startswith("# Task: show it on a run") and asked[1].sdk_tools  # (the same session, with the tools)
    assert not Engine(Project.open(tmp_path), flow=flows.load_flow("rtl")).state.feedback.get("rtl")  # nothing handed over
    (q,) = [q for q in eng.questions() if q["step"] == "simulate" and q["status"] == "open"]
    assert "no debug run showed it" in q["question"] and "register b" in q["question"]


def test_without_the_wave_role_the_triage_has_no_debug_tools_and_works_as_before(tmp_path, tools_dir, llm):
    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "rtl_bug", "module": "leaf_b", "summary": "b is not registered", "request": "register b"}]
    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2")
    run_all(eng)
    with pytest.raises(StepFailed, match="handed to the rtl flow"):
        run_step(eng, "simulate")
    (stage,) = [c for c in llm.calls if c.name == "dv_triage"]
    assert not stage.sdk_tools and "Debug runs" not in stage.prompt


def test_with_a_sim_debug_role_the_debug_runs_use_a_build_of_their_own_made_when_first_needed(tmp_path, tools_dir, llm):
    """rv32iv (VCS): the regression ran on the build with debug access — 2.3× the CPU time of the regression, the longest test 43 minutes instead of 17 — for the few
    debug runs of a triage. With the role, the regression's build needs none: the debug build is compiled at the first dump, once, and again
    when the sources the regression's build was compiled from changed."""
    import json

    from q3tui.eda.tools import load_tools
    from q3tui.flows.dv.plain import gen as tb_gen

    eng = make_engine(tmp_path, tools_dir, run_mode="failtc2")
    llm.vlsit_triage_verdicts = [{"id": "TC-002", "verdict": "unsure", "summary": "open"}]
    run_all(eng)
    (tools_dir / "wave.vcd").write_text(VCD)
    (tools_dir / "wave2.py").write_text("import sys\ntc, out, work = sys.argv[1:4]\nopen(out, 'w').write(open(sys.argv[0].replace('wave2.py', 'wave.vcd')).read())\n"
                                        "print('BUILD ' + work); print(f'TC_RESULT {tc} FAIL')\n")
    (tools_dir / "dbg.py").write_text("import sys, os\nopen(os.path.join(sys.argv[1], 'built.txt'), 'a').write(sys.argv[2] + '\\n')\n")
    y = tmp_path / "q3tui.yaml"
    y.write_text(y.read_text().replace("  roles:\n", f"  roles:\n    wave: {{cmd: '{sys.executable} {tools_dir}/wave2.py {{tc}} {{vcd}} {{workdir}} {{scopes}}', parse: vcs}}\n"
                                                         f"    sim_debug: {{cmd: '{sys.executable} {tools_dir}/dbg.py {{workdir}} {{filelist}}', parse: vcs}}\n", 1))
    project = Project.open(tmp_path)
    work = tmp_path / "build/sim/tb"
    assert tb_gen.read_stamp(work) and not (work / "dbg").exists()                       # (the regression's build; no debug build until a dump is asked for)

    def probe():
        return debug.for_triage(project, load_tools(project.cfg, project.root), work, "plain", {"TC-002"})

    p = probe()
    assert p.run("TC-002", ["tb_top.u_dut"]).startswith("D1: TC-002 ran") and p.run("TC-002", ["tb_top.u_dut"]).startswith("D2:")
    built = (work / "dbg" / "built.txt").read_text().splitlines()
    assert built == [str(work / "filelist_tb_abs.f")]                                    # (compiled once, from the regression's filelist)
    assert f"BUILD {work / 'dbg'}" in (work / "debug" / "D1.log").read_text()            # (the dump ran on the debug build)
    assert probe().run("TC-002", ["tb_top.u_dut"]).startswith("D1:") and len((work / "dbg" / "built.txt").read_text().splitlines()) == 1
    tb_gen.write_stamp(work, "other-sources", tb_gen.read_stamp_cmd(work) or "")         # (the regression's build was compiled again from changed sources)
    assert probe().run("TC-002", ["tb_top.u_dut"]).startswith("D1:") and len((work / "dbg" / "built.txt").read_text().splitlines()) == 2
    preset = json.loads((Path(debug.__file__).parents[2] / "eda" / "presets" / "synopsys.json").read_text())["roles"]
    assert "debug_access" not in preset["sim"]["cmd"] and "debug_access" in preset["sim_debug"]["cmd"] and "{workdir}/simv" in preset["sim_debug"]["cmd"]
    # (a project whose tools file predates the role is told once, when a preset has the role for its simulator)
    from types import SimpleNamespace as NS

    old = NS(roles={"run": NS(parse="vcs"), "wave": NS(parse="vcs")})
    hint = debug.build_hint(NS(root=tmp_path / "p1"), old)
    assert "roles.sim_debug" in hint and "synopsys" in hint and debug.build_hint(NS(root=tmp_path / "p1"), old) == ""
    assert debug.build_hint(NS(root=tmp_path / "p2"), NS(roles={"run": NS(parse="vcs"), "wave": NS(parse="vcs"), "sim_debug": NS()})) == ""
    assert debug.build_hint(NS(root=tmp_path / "p3"), NS(roles={"run": NS(parse="other"), "wave": NS(parse="other")})) == ""


def test_a_late_window_runs_to_from_ns_without_a_dump_and_an_old_script_says_how_to_get_it(tmp_path):
    """rv32iv: a fault in round 97 of a long random test lay past 1 ms; a dump from 0 was too much and the failure stayed a question."""
    import json
    from types import SimpleNamespace
    preset = json.loads((Path(debug.__file__).parents[2] / "eda" / "presets" / "synopsys.json").read_text())["roles"]["wave"]["script"]
    seen = {}

    def run_role(tools, role, work, variables, log_name=""):
        seen.update(variables)
        raise RuntimeError("no simulator here")

    import q3tui.eda.tools as eda_tools
    old = eda_tools.run_role
    eda_tools.run_role = run_role
    try:
        for script, want in ((preset, None), ("dump -file {dump}\nrun {until}\n", "no {start} placeholder")):
            seen.clear()
            tools = SimpleNamespace(roles={"wave": SimpleNamespace(script=script, cmd="simv")})
            p = debug.Probe(SimpleNamespace(rel=str), tools, tmp_path, lambda t: {"tc": t}, None)
            out = p.run("TC-072", ["tb_top.u_dut"], 1, until_ns=1_200_000, from_ns=1_150_000)
            if want:
                assert want in out and not seen
            else:
                assert seen["start"] == "run 1150000ns" and seen["until"] == "50000ns"
                assert (tmp_path / "debug" / "D1.script").read_text().startswith("run 1150000ns\nif {[auto_execok fsdbreport]")
        assert "must be after" in debug.Probe(SimpleNamespace(rel=str), SimpleNamespace(roles={"wave": SimpleNamespace(script=preset, cmd="")}),
                                              tmp_path, lambda t: {}, None).run("TC-1", ["a"], 1, until_ns=10, from_ns=20)
    finally:
        eda_tools.run_role = old


def test_the_evidence_re_ask_keeps_the_verdicts_it_does_not_give_again():
    """rv32iv: asked for evidence about 3 of 5 verdicts, the triage answered with those 3 only; the 2 it had shown on a dump (a monitor rule failing
    180 tests, an RTL bug) were dropped and nothing was handed over for them."""
    import asyncio
    import re
    from types import SimpleNamespace
    from q3tui.flows.dv import triage
    from q3tui.flows.rtl.lib.models import Verdict
    from q3tui.llm.runtime import Stage

    first = [Verdict(id="mon_core rule", verdict="tb_bug", module="top", summary="s", request="r", evidence="D3: we is 0, wdata 1"),
             Verdict(id="TC-005", verdict="tb_bug", summary="s", request="r", evidence="the log"),
             Verdict(id="TC-107", verdict="tb_bug", summary="s", request="r", evidence="the log")]

    class Ctx:
        def emit(self, *a, **k):
            pass

        async def llm(self, stage):
            return SimpleNamespace(output=SimpleNamespace(verdicts=[Verdict(id="TC-005", verdict="tb_bug", summary="s2", request="r2", evidence="D4: shown")]))

    probe = SimpleNamespace(cites=lambda ev: bool(re.match(r"D\d", ev or "")), can_run=lambda t: True)
    out = asyncio.run(triage._require_evidence(Ctx(), Stage(name="dv_triage", system_prompt="", prompt="", cwd=Path(".")), SimpleNamespace(session_id="s"), probe, first))
    assert {v.id: v.verdict for v in out} == {"mon_core rule": "tb_bug", "TC-005": "tb_bug", "TC-107": "unsure"}


def test_a_test_with_plusargs_is_debugged_with_them_and_one_no_debug_run_can_run_needs_no_dump(tmp_path):
    """rv32iv: 15 firmware tests judged a testbench bug became questions — the `wave` role (written before tests had plusargs) could not pass them,
    so no debug run could show anything, yet the triage was held to one."""
    from q3tui.core.config import Config

    import json
    from types import SimpleNamespace

    from q3tui.core.config import ToolRole
    from q3tui.flows.dv import triage
    from q3tui.flows.rtl.lib.models import Verdict
    from q3tui.llm.runtime import Stage

    root = tmp_path
    (root / "schemas").mkdir()
    prog = root / "build/tb/programs"
    prog.mkdir(parents=True)
    (prog / "imem.hex").write_text("0\n")
    (root / "schemas" / "sw_manifest.json").write_text(json.dumps({"prog_dir": "build/tb/programs", "tests": [
        {"tc_id": "TC-049", "files": ["imem.hex"], "plusargs": ["+IMEM_HEX=imem.hex"]}]}))
    project = SimpleNamespace(root=root, schemas_dir=root / "schemas", cfg=Config())
    old = ToolRole(cmd='sh -c "{workdir}/simv +TC={tc} -ucli -do {script}"')
    import dataclasses

    @dataclasses.dataclass
    class TS:
        roles: dict

    import q3tui.eda.tools as eda_tools
    orig = eda_tools.available
    eda_tools.available = lambda t, r: True
    try:
        probe = debug.for_triage(project, TS({"wave": old}), tmp_path, "plain", {"TC-049"})
    finally:
        eda_tools.available = orig
    assert "+TC={tc} {plusargs}" in probe.tools.roles["wave"].cmd and probe.can_run("TC-049")    # (the old role, given them: the file is not changed)
    assert probe.run_vars("TC-049")["plusargs"] == [f"+IMEM_HEX={prog / 'imem.hex'}"]
    custom = ToolRole(cmd="mysim -run {tc}")                                                    # (no +TC={tc} to put them after: it cannot)
    eda_tools.available = lambda t, r: True
    try:
        probe = debug.for_triage(project, TS({"wave": custom}), tmp_path, "plain", {"TC-049"})
    finally:
        eda_tools.available = orig
    assert not probe.can_run("TC-049") and "{plusargs}" in probe.run("TC-049", ["tb_top"])

    class Ctx:
        def emit(self, *a, **k):
            pass

        async def llm(self, stage):
            raise AssertionError("not asked: no debug run can show it")

    v = [Verdict(id="TC-049", verdict="tb_bug", module="top", summary="s", request="fix the latency", evidence="the log: mc_latency -1, own count 258132")]
    out = asyncio.run(triage._require_evidence(Ctx(), Stage(name="dv_triage", system_prompt="", prompt="", cwd=Path(".")), SimpleNamespace(session_id="s"), probe, v))
    assert out[0].verdict == "tb_bug" and out[0].request == "fix the latency"                  # (handed over, judged from the files and logs)



def test_a_fix_your_answer_asked_for_is_handed_over_without_a_dump_and_a_made_up_one_is_not():
    """rv32iv: SIM18 was answered "hand the fix to tb"; the next triage could not dump the window and asked the same as SIM19."""
    import re
    from types import SimpleNamespace

    from q3tui.flows.dv import triage
    from q3tui.flows.rtl.lib.models import Verdict
    from q3tui.llm.runtime import Stage

    class Ctx:
        def emit(self, *a, **k):
            pass

        async def llm(self, stage):
            return SimpleNamespace(output=None)

    vs = [Verdict(id="TC-049", verdict="tb_bug", module="top", summary="s", request="race-free mc_latency", evidence="decided: SIM18 (the log: -1)"),
          Verdict(id="TC-050", verdict="tb_bug", module="top", summary="s", request="r", evidence="decided: SIM99")]  # (not a question you answered)
    probe = SimpleNamespace(cites=lambda ev: bool(re.match(r"D\d", ev or "")), can_run=lambda t: True)
    out = asyncio.run(triage._require_evidence(Ctx(), Stage(name="dv_triage", system_prompt="", prompt="", cwd=Path(".")), SimpleNamespace(session_id="s"),
                                               probe, vs, decided={"SIM18"}))
    assert {v.id: v.verdict for v in out} == {"TC-049": "tb_bug", "TC-050": "unsure"} and out[0].request == "race-free mc_latency"


# -- an FSDB is read with Verdi's own tools; anything else as a VCD ---------------------------------------------------------------------------

FAKE_FSDBDEBUG = """#!/bin/sh
echo "   fsdbdebug (R) banner"
case "$1" in
-info) printf 'scale unit               : 1ps\\nminimum xtag             : (0 0) or (0ps)\\nmaximum xtag             : (0 60000) or (60000ps)\\n' ;;
*) cat <<'E'
Begin Tree:
Scope: vcd_module tb_top tb_top
Scope: vcd_generate gen_l[0] gen_l[0]
Scope: vcd_module u_l leaf Has_mem_var
Var: vcd_reg tb_top.gen_l[0].u_l.o_v l:0 r:0 output 5 1B 0
Var: vcd_reg tb_top.gen_l[0].u_l.o_q[7:0] l:7 r:0 output 4 1B 0
Var: vcd_reg tb_top.gen_l[0].u_l.pk[1][7:0] l:7 r:0 implicit 7 1B 0
Var: vcd_reg tb_top.gen_l[0].u_l.pk[0][7:0] l:7 r:0 implicit 7 1B 0
Var: vcd_real tb_top.gen_l[0].u_l.r l:0 r:0 implicit 8 8B 0
Var: vcd_reg tb_top.gen_l[0].u_l.\\odd.name l:0 r:0 implicit 13 1B 0
Upscope:
Upscope:
Upscope:
End Tree:
E
;; esac
"""
FAKE_FSDBREPORT = r"""
import sys
a = sys.argv[1:]
open(a[0] + ".calls", "a").write(" ".join(a) + "\n")
assert a.count("-s") == 1                      # (the real one keeps only the last -s)
ps = lambda o: int(a[a.index(o) + 1].removesuffix("ps"))
bt, et, names = ps("-bt"), ps("-et"), a[a.index("-s") + 1:]
data = {"o_v": [(0, "x"), (12000, "0"), (35000, "1"), (45000, "0"), (55000, "1")], "o_q[7:0]": [(0, "x" * 8), (12000, "0" * 8), (35000, "00010001"), (55000, "00011111")],
        "r": [(0, "0.00"), (35000, "500.0m"), (45000, "1.00")], "\\odd.name ": [(0, "0"), (35000, "1")]}
rows = [data[n.split("/")[-1]] for n in names]
at = lambda r, t: [v for x, v in r if x <= t][-1]
if bt > 60000:
    print("*WARN* nothing there"); sys.exit(0)
with open(a[a.index("-o") + 1], "w") as f:
    f.write("Time(1ps)," + ",".join(names) + "\n")
    for t in sorted({bt, et, *(x for r in rows for x, _ in r if bt < x < et)}):
        f.write(f"{t}," + ",".join(at(r, t) for r in rows) + "\n")
"""


def _verdi(tmp_path, tools=True):
    """The environment of a role whose setup brings (stand-ins of) Verdi's tools."""
    from q3tui.eda.base import ToolEnv

    d = tmp_path / "verdi"
    d.mkdir(exist_ok=True)
    if tools:
        (d / "fsdbdebug").write_text(FAKE_FSDBDEBUG)
        (d / "report.py").write_text(FAKE_FSDBREPORT)
        (d / "fsdbreport").write_text(f"#!/bin/sh\nexec {sys.executable} {d}/report.py \"$@\"\n")
        for n in ("fsdbdebug", "fsdbreport"):
            (d / n).chmod(0o755)
    (tmp_path / "setup.sh").write_text(f"export PATH={d}:/usr/bin:/bin\n")
    return ToolEnv(str(tmp_path / "setup.sh"))


def _probe(tmp_path, env, cmd, script=""):
    from types import SimpleNamespace as NS

    from q3tui.core.config import ToolRole
    from q3tui.eda.tools import ToolSet
    from q3tui.flows.dv import debug

    return debug.Probe(NS(rel=str, root=tmp_path), ToolSet({"wave": ToolRole(cmd=cmd, script=script)}, env, 60), tmp_path, lambda t: {"tc": t, "plusargs": []}, None)


def test_an_fsdb_dump_is_read_with_verdis_tools(tmp_path):
    p = _probe(tmp_path, _verdi(tmp_path), "sh -c 'echo x > {fsdb}; echo bad > {vcd}'")          # (both written: the FSDB is the one read)
    said = p.run("TC-001", ["tb_top.gen_l[0].u_l"])
    assert said.startswith("D1:") and "6 signal(s), the run ends at 60 ns" in said and p.runs["D1"]["file"].endswith("D1.fsdb")
    assert "tb_top.gen_l[0].u_l.o_q [8]" in p.list("D1", "o_q") and "u_l.odd.name [1]" in p.list("D1", "odd")
    assert p.values("D1", ["u_l.o_q", "o_v", "odd.name"], 30, 50) == (
        "tb_top.gen_l[0].u_l.o_q [8]: 'h00 at 30 ns; then 35: 'h11\ntb_top.gen_l[0].u_l.o_v [1]: 0 at 30 ns; then 35: 1, 45: 0\n"
        "tb_top.gen_l[0].u_l.odd.name [1]: 0 at 30 ns; then 35: 1")
    assert "r0 at 30 ns; then 35: r0.5, 45: r1" in p.values("D1", ["u_l.r"], 30)                 # (500.0m)
    assert "'h1f at 900 ns; no change" in p.values("D1", ["u_l.o_q"], 900)                       # (past the end: the last value)
    assert "pk[1], tb_top.gen_l[0].u_l.pk[0]" in p.values("D1", ["u_l.pk"]) and "not in this dump" in p.find("D1", "nope", "1")
    assert p.find("D1", "o_v", "1", 35).endswith("= 1 at 35 ns") and " at 55 ns" in p.find("D1", "o_v", "1", 36) and " at 55 ns" in p.find("D1", "o_q", "0x1f")
    assert "never becomes 0x77" in p.find("D1", "o_q", "0x77")
    calls = Path(p.runs["D1"]["file"] + ".calls").read_text()
    assert "-bt 30000ps -et 50000ps" in calls and not (tmp_path / "debug" / "fsdbreportLog").exists()


def test_without_an_fsdb_or_without_verdi_the_vcd_is_read(tmp_path):
    (tmp_path / "ok.vcd").write_text(VCD)
    assert _probe(tmp_path, _verdi(tmp_path), f"cp {tmp_path}/ok.vcd {{vcd}}").run("TC-001", ["tb_top"]).startswith("D1:")
    bare = _verdi(tmp_path / "b" if (tmp_path / "b").mkdir() is None else tmp_path, tools=False)
    p = _probe(tmp_path, bare, f"sh -c 'echo x > {{fsdb}}; cp {tmp_path}/ok.vcd {{vcd}}'")
    assert p.run("TC-001", ["tb_top"]).startswith("D1:") and p.runs["D1"]["file"].endswith(".vcd")
    said = _probe(tmp_path, bare, "sh -c 'echo x > {fsdb}'").run("TC-001", ["tb_top"])
    assert "made no waveform" in said and "set up Verdi" in said


def test_a_tool_that_cannot_read_the_fsdb_is_said_not_raised(tmp_path):
    env = _verdi(tmp_path)
    p = _probe(tmp_path, env, "sh -c 'echo x > {fsdb}'")
    p.run("TC-001", ["tb_top"])
    (tmp_path / "verdi" / "fsdbreport").write_text("#!/bin/sh\necho '*WARN*  no license'\n")
    assert "no license" in p.values("D1", ["o_v"]) and "no license" in p.find("D1", "o_v", "1")


def test_an_indexed_instance_among_several_reaches_the_script_whole(tmp_path):
    """VCS UCLI: `dump -add {tb_top.u_dut tb_top.gen_l[0].u_l}` ran `0` as a Tcl command and dumped nothing."""
    p = _probe(tmp_path, _verdi(tmp_path), "sh -c 'echo x > {fsdb}'", "dump -add {{scopes}} -depth {depth}")
    p.run("TC-001", ["tb_top.u_dut", "tb_top.gen_l[0].u_l"])
    p.run("TC-001", ["tb_top.gen_l[0].u_l"])
    assert (tmp_path / "debug" / "D1.script").read_text() == "dump -add {tb_top.u_dut {tb_top.gen_l[0].u_l}} -depth 1"
    assert (tmp_path / "debug" / "D2.script").read_text() == "dump -add {tb_top.gen_l[0].u_l} -depth 1"


OLD_WAVE = {"cmd": 'sh -c "{workdir}/simv +TC={tc} +mine -ucli -do {script} && vpd2vcd {dump} {vcd}"', "parse": "vcs",
            "script": "{start}\ndump -file {dump} -type VPD\ndump -add {{scopes}} -depth {depth}\nrun {until}\nquit\n"}


def test_verdi_set_up_beside_vcs_makes_the_debug_runs_dump_fsdb(tmp_path):
    """rv32iv: `tools.debug` of ~/.q3tui/q3tui.yaml named the Verdi module, its `wave` role predates FSDB: nothing else to set."""
    import json

    from q3tui.core.config import Config, ToolRole
    from q3tui.eda.base import ToolEnv
    from q3tui.eda.tools import ToolSet

    (tmp_path / "bin").mkdir()
    for n in ("fsdbdebug", "fsdbreport"):
        (tmp_path / "bin" / n).write_text("#!/bin/sh\n")
        (tmp_path / "bin" / n).chmod(0o755)
    (tmp_path / "init").write_text(f"PATH=/usr/bin:/bin\nmodule() {{ case \"$*\" in *my/verdi*) export PATH={tmp_path}/bin:$PATH;; esac; }}\n")
    env = ToolEnv(None, ("my/vcs",), str(tmp_path / "init"))
    preset = json.loads((Path(debug.__file__).parents[2] / "eda" / "presets" / "synopsys.json").read_text())["roles"]["wave"]
    verdi = Config.model_validate({"tools": {"debug": {"adapter": "verdi", "modules": ["my/verdi"]}}})
    both = Config.model_validate({"tools": {"simulator": {"adapter": "vcs", "modules": ["my/vcs", "my/verdi"]}}})
    none = Config.model_validate({"tools": {"debug": {"adapter": "verdi", "modules": ["my/verd1"]}}})

    def wave(cfg, role, **more):
        return debug.with_verdi(cfg, ToolSet({"wave": ToolRole(**role), **more}, env, 60)).roles["wave"]

    for cfg in (verdi, both):
        new = wave(cfg, OLD_WAVE)
        assert new.modules == ["my/verdi"] and new.script == preset["script"]                    # (the old role now dumps as the preset's does)
        assert "+mine +fsdb+struct" in new.cmd and "</dev/null" in new.cmd and "[ ! -s {fsdb} ]" in new.cmd
        assert wave(cfg, preset).cmd == preset["cmd"] and wave(cfg, preset).modules == ["my/verdi"]
    assert wave(Config(), OLD_WAVE, verdi=ToolRole(cmd="verdi", modules=["my/verdi"])).modules == ["my/verdi"]   # (a role of tools.json loads it)
    assert wave(Config(), OLD_WAVE) == ToolRole(**OLD_WAVE) and wave(none, OLD_WAVE) == ToolRole(**OLD_WAVE)     # (no Verdi: as it was)
    own = {"cmd": "python my_dump.py {tc} {vcd}", "parse": "vcs"}
    assert wave(verdi, own) == ToolRole(**own)
