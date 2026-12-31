"""The Sanity flow: the VC Static report reader, the script, the waivers, the violation table, the steps with a fake tool and a fake LLM
(the lanes lint / cdc / rdc and their tasks: env_setup, run_sanity, add_waiver, handoff, summary), your marks, the hand-off to the owner flow
and the shared SDC."""

import json
import sys
from pathlib import Path

import pytest

from q3tui import flows
from q3tui.core.ops import Ops
from q3tui.core.project import Project
from q3tui.eda import tools as T
from q3tui.flows.sanity.lib import script, table, vcstatic, waivers
from q3tui.flows.sanity.lib.waivers import Decision, Review
from q3tui.pipeline.engine import Engine, EngineError

DATA = Path(__file__).parent / "data" / "sanity"
RTL = """module blk (input i_clk_a, input i_clk_b, input i_rst_n, input i_d, output reg o_q);
  reg r_a;
  always @(posedge i_clk_a or negedge i_rst_n) if (!i_rst_n) r_a <= 0; else r_a <= i_d;
  always @(posedge i_clk_b or negedge i_rst_n) if (!i_rst_n) o_q <= 0; else o_q <= r_a;
endmodule
"""
USER_SDC = "create_clock -name A -period 10 [get_ports i_clk_a]\ncreate_clock -name B -period 8 [get_ports i_clk_b]\nset_clock_groups -asynchronous -group A -group B\n"
CDC = [  # (tag, severity, source object, destination object): what the fake tool reports
    ("CDC_UNSYNC_CTRL", "error", "u_a/reg_req/Q", "u_b/reg_sync_0/Q"),
    ("CDC_UNSYNC_NOSCHEME", "error", "u_a/reg_data/Q[7:0]", "u_b/reg_cap/D[7:0]"),
    ("SETUP_PORT_UNCONSTRAINED", "error", "", ""),
]
RDC = [("RDC_ON_CDC_DISABLED", "error", "", "")]
LINT = [("W240", "warning", "blk.sv", "1"), ("UndrivenInTerm-ML", "error", "blk.sv", "2")]  # (tag, severity, file, line); the default project is lint clean
WAIVE_ALL = dict(action="waive", rule="K1", reason="blk.sv:3 the data is captured only with the synchronized valid")
TWO = CDC[:2]  # (the violations a waive command can name)
FAKE_VCST = r'''
import json, re, sys
from pathlib import Path
text = Path(sys.argv[1]).read_text()
if "check_" not in text:  # (the setup's dry run: elaborate with its commands; a name with "nope" in it is not in the design)
    for n, line in enumerate(text.splitlines(), 1):
        if "nope" in line:
            print(Path(sys.argv[1]).name + ":" + str(n) + ": [Error] TCL_COMMAND_INVALID: " + line.strip() + " [Reason: design object not found].")
    sys.exit(0)
role = "lint" if "check_lint" in text else "rdc" if "check_rdc" in text else "cdc"
if "boom" in text:  # (an environment the tool rejects in the real run)
    print("Error-[BAD_OBJ] boom is not a design object")
    sys.exit(1)
Path(%r, "runs.log").open("a").write(role + ("+waivers" if re.search(r"^source ", text, re.M) else "") + "\n")
viol = json.loads(Path(%r, role + ".json").read_text())
waived = []
for m in re.finditer(r"^source (\S+)$", text, re.M):  # the review's waivers, sourced after the check (globs: `*`, `\x` the character x)
    for cmd in Path(m.group(1)).read_text().splitlines():
        lint = re.search(r'FileName == "(.*?)" AND LineNumber == "(.*?)"', cmd)
        if lint and not %r:
            waived.append([re.compile(re.escape(g) + r"\Z") for g in lint.groups()])
            continue
        sel = re.search(r"-from \{(.*?)\} -to \{(.*?)\}", cmd) or re.search(r"-msg \{(.*?)\}", cmd)
        if sel and not %r:
            waived.append([re.compile(re.escape(g.replace("\\", "")).replace(r"\*", ".*") + r"\Z") for g in sel.groups()])
def is_waived(tag, src, dst):
    return any(w[0].match(src) and w[1].match(dst) if len(w) == 2 else w[0].match(tag) or w[0].match(tag + ": " + tag) for w in waived)
out = re.search(r"-file (\S+_violations\.rpt)", text).group(1)
lines = []
for n, (tag, sev, src, dst) in enumerate(viol, 1):
    if is_waived(tag, src, dst):
        continue
    if role == "lint":
        lines += ["  %%s  (1 %%s/0 waived)" %% (tag, sev), "  ----", "  Tag : %%s" %% tag, "  Description : Signal '[Signal]' has a problem",
                  "  Module : blk", "  FileName : " + src, "  LineNumber : " + dst, "  Signal : s%%d" %% n, ""]
    elif role == "rdc":
        lines += ["  %%s  (1 %%s/0 waived)" %% (tag, sev), "  ----", "  1.  %%s" %% tag, ""]
    else:
        lines += ["  %%s  (1 %%s/0 waived)" %% (tag, sev), "  ----", "  Tag : %%s" %% tag, "  Description : crossing from [SrcObject] to [DestObject]",
                  "  Violation : CDC:%%d" %% n] + (["  SrcObject : " + src, "  DestObject : " + dst] if src else []) + [""]
Path(out).write_text("\n".join(lines) + "\n")
print("VC Static ran", role)
'''


@pytest.fixture
def proj(tmp_path):
    (tmp_path / "src" / "rtl").mkdir(parents=True)
    (tmp_path / "src" / "rtl" / "blk.sv").write_text(RTL)
    (tmp_path / "src" / "rtl" / "filelist.f").write_text("src/rtl/blk.sv\n")
    (tmp_path / "schemas").mkdir()
    (tmp_path / "schemas" / "structured_spec.json").write_text(json.dumps({"metadata": {"top_module": "blk"}}))
    (tmp_path / "spec").mkdir()
    (tmp_path / "spec" / "spec.md").write_text("The block has two asynchronous clocks.\n")
    (tmp_path / "constraints" / "sdc").mkdir(parents=True)
    (tmp_path / "constraints" / "sdc" / "sdc.tcl").write_text(USER_SDC)  # (a hand-written SDC: no sdc.json)
    _tools(tmp_path)
    return Project.open(tmp_path)


def _tools(root: Path, cdc=CDC, rdc=RDC, ignore_waivers: bool = False, extra: str = "", lint=()) -> None:
    (root / "cdc.json").write_text(json.dumps(cdc))
    (root / "rdc.json").write_text(json.dumps(rdc))
    (root / "lint.json").write_text(json.dumps(list(lint)))
    (root / "fake_vcst.py").write_text(FAKE_VCST % (str(root), str(root), ignore_waivers, ignore_waivers))
    cmd = f"{sys.executable} {root / 'fake_vcst.py'} {{script}}"
    (root / "q3tui.yaml").write_text(f"pipeline:\n  flow: sanity\n{extra}tools:\n  roles:\n    cdc: {{cmd: \"{cmd}\", parse: generic}}\n    rdc: {{cmd: \"{cmd}\", parse: generic}}\n    vc_lint: {{cmd: \"{cmd}\", parse: generic}}\n")


def _runs(root: Path) -> list[str]:
    """The real runs of the fake tool so far (the dry runs of env_setup are not counted), then forgotten."""
    f = root / "runs.log"
    out = f.read_text().split() if f.is_file() else []
    f.unlink(missing_ok=True)
    return out


def _setup_answer(stage, plan=None):
    """The fake setup stage (task `env_setup`): `plan` (SanitySetup kwargs), else an empty setup."""
    from q3tui.flows.sanity.lib.setup import SanitySetup
    from q3tui.llm.runtime import StageResult

    return StageResult("ok", SanitySetup(**(plan or {})), 0.0, 1, "s-setup")


@pytest.fixture(autouse=True)
def no_live_llm(monkeypatch):
    """No test calls a live LLM: the setup stage gets an empty setup unless a test says otherwise."""
    from q3tui.llm import runtime

    async def fake(stage, cfg, emit):
        if stage.name == "sanity_setup":
            return _setup_answer(stage)
        raise AssertionError(f"unexpected live LLM stage {stage.name}")

    monkeypatch.setattr(runtime, "run_stage", fake)


class ReviewLLM:
    """The fake review: `decide(batch ids) -> {id: Decision kwargs}`; records the stages (not the setup's: it answers that with an empty setup)."""

    def __init__(self, decide):
        self.decide, self.stages = decide, []

    async def __call__(self, stage, cfg, emit):
        from q3tui.llm.runtime import StageResult

        if stage.name == "sanity_setup":
            return _setup_answer(stage)
        self.stages.append(stage)
        ids = [line.split("**")[1] for line in stage.prompt.splitlines() if line.startswith("- **")]
        emit.add_cost(0.01)
        return StageResult("ok", Review(decisions=[Decision(id=i, **self.decide(i)) for i in ids if self.decide(i)]), 0.01, 2, "s")


def _decide(i):
    return {"V1": dict(action="waive", rule="K1", reason="valid/data: src/rtl/blk.sv:3 the data is captured only with the synchronized valid"),
            "V2": dict(action="fix_rtl", module="blk", change="add a two-flop synchronizer on r_a", reason="blk.sv:4 r_a feeds o_q directly"),
            "V3": dict(action="sdc", reason="the port is not constrained", sdc_request="set_input_delay 2.0 -clock A [get_ports i_d]",
                       question="Add the input delay of i_d to the SDC?")}.get(i)


# -- the flow -----------------------------------------------------------------------------------------------------------


def test_flow_loads():
    flow = flows.load_flow("sanity", Path.cwd())
    assert flows.validate(flow) == []
    assert [s.id for s in flow.steps] == ["lint", "sdc", "cdc", "rdc", "gca"]  # (the lanes are the steps; sdc: the SDC CDC / RDC read)
    assert flow.gates == {"lint": "human", "cdc": "human", "rdc": "human", "gca": "human"}
    assert {"sanity_handoff", "sanity_mark", "sdc_set", "sdc_show"} <= set(flow.actions)
    assert {"vc_lint", "cdc", "rdc", "gca"} <= set(T.roles_needed(flow))
    assert "sanity" in flows.list_flows()


def test_every_lane_uses_the_flows_shared_tasks():
    """Workflow → step → task: the tasks are the flow's (`tasks/`), a lane lists the ones it uses."""
    from q3tui.steps import make_step

    flow = flows.load_flow("sanity", Path.cwd())
    names = ["env_setup", "run_sanity", "add_waiver", "handoff", "summary"]
    for lane in ("lint", "cdc", "rdc", "gca"):
        step = make_step(next(s.kind for s in flow.steps if s.id == lane))
        assert [n for n, _ in step.tasks] == names and step.role == lane
    for n in names:
        assert (flows.BUILTIN_DIR / "sanity" / "tasks" / n / "task.py").is_file()
    assert (flows.BUILTIN_DIR / "sanity" / "tasks" / "env_setup" / "prompt.md").is_file()


def test_the_cdc_knowledge_is_the_flows_own_file():
    text = (flows.BUILTIN_DIR / "sanity" / "cdc" / "md" / "knowledge.md").read_text()
    assert text.startswith("# CDC knowledge") and "## K1" in text and "## K5" in text


# -- the report reader, the script, the waivers, the table --------------------------------------------------------------------


def test_the_real_reports_are_read():
    found, infos = vcstatic.parse_report((DATA / "vcst_cdc.rpt").read_text())
    assert [(v["tag"], v["severity"]) for v in found] == [("SETUP_PORT_PARTIALLY_CONSTRAINED", "error")] and infos == 25
    assert found[0]["message"] == "Port i_rst_n is partially constrained"
    rdc, infos = vcstatic.parse_report((DATA / "vcst_rdc_list.rpt").read_text())
    assert [v["tag"] for v in rdc] == ["RDC_ON_CDC_DISABLED"] and infos == 1  # (the list format: numbered lines)
    text = (DATA / "vcst_rdc_list_compressed.rpt").read_text()  # (a header with compressed items: `(5 errors/0 waived/6 compressed)`)
    rdc, infos = vcstatic.parse_report(text)
    assert [v["tag"] for v in rdc] == ["RDC_CORRUPT_OBSERVED"] * 5 and vcstatic.declared(text) == 5


def test_the_script_reads_the_shared_sdc(tmp_path):
    t = script.text("cdc", "blk", tmp_path, tmp_path / "f.f", tmp_path / "w", tmp_path / "constraints" / "sdc" / "sdc.tcl",
                    {"clocks": [{"name": "A"}, {"name": "B"}], "resets": ["i_rst_n", "i_rst"]}, "set_app_var x 1")
    assert t.index("elaborate blk") < t.index(f"read_sdc {tmp_path / 'constraints' / 'sdc' / 'sdc.tcl'}") < t.index("create_reset -sense low i_rst_n")
    assert "create_reset -sense high i_rst\n" in t and "set_clock_groups -asynchronous -group {A} -group {B}" in t
    assert t.index("set_app_var x 1") < t.index("check_cdc") < t.index("report_violations -app CDC -verbose")
    assert "source" not in t.split("check_cdc")[1]  # (no waivers in the analysis run)
    w = script.text("rdc", "blk", tmp_path, tmp_path / "f.f", tmp_path / "w", tmp_path / "s.tcl", {"clock_groups": [{}]}, waive=tmp_path / "rdc_waive.tcl")
    assert "configure_rdc_corrupt" in w and w.index("check_rdc") < w.index(f"source {tmp_path / 'rdc_waive.tcl'}") < w.index("report_rdc -list") and "set_clock_groups" not in w


def test_a_waiver_names_the_violation_by_what_it_is():
    v = {"id": "V2", "tag": "CDC_UNSYNC_CTRL", "message": "m", "fields": {"SrcObject": "u/r_val/Q[7:0]", "DestObject": "u/r_sync/Q[7:0]"}}
    d = {"id": "V2", "action": "waive", "rule": "K3", "reason": "Gray code {one bit}"}
    cmd = waivers.waive_command(v, d, "cdc")
    assert cmd.startswith("waive_cdc -add W_V2 -tag CDC_UNSYNC_CTRL -from {u/r_val/Q\\[7:0\\]} -to {u/r_sync/Q\\[7:0\\]} -comment {K3: Gray code (one bit)}")
    assert waivers.waive_command({"id": "V3", "tag": "X", "message": "m", "fields": {}}, d, "cdc") is None  # no objects in the report
    rdc = waivers.waive_command({"id": "V1", "tag": "RDC_X", "message": "reset {a} [b]", "fields": {}}, d, "rdc")
    assert rdc.startswith("waive_rdc -add W_V2 -tag RDC_X -msg {reset *a* \\[b\\]}")
    tcl, skipped = waivers.waive_tcl([v], [d, {"id": "V9", "action": "fix_rtl"}], "abc", "cdc")
    assert tcl.count("waive_cdc") == 1 and skipped == []  # (one waiver line: the fix_rtl item has none)
    assert waivers.sig_id("cdc", v) == waivers.sig_id("cdc", dict(v, id="V77")) and waivers.sig_id("cdc", v).startswith("CDC-")


def _rdc(i, src, dst="u_csr/reg_snap/Q[283:0] (reset 'no-reset', clock i_pclk:2)", tag="RDC_CORRUPT_OBSERVED"):
    return {"id": f"V{i}", "tag": tag, "severity": "error", "fields": {},
            "message": f"Asynchronous reset assertion at {src} due to reset i_preset_n is observed at {dst}"}


def test_violations_of_one_kind_are_one_group_and_one_waiver():
    # (OpenTitan PWM: 34 sources observed at the same resetless snapshot were 34 waivers; one glob waiver says the same)
    vs = [_rdc(1, "u_csr/reg_a/Q[15:0]"), _rdc(2, "u_csr/reg_b/Q[3:0]"), _rdc(3, "u_csr/reg_c/Q[7:0]"),
          _rdc(4, "u_csr/reg_req/Q", "u_csr/u_sync/reg_sync/Q[0] (reset i_rst_n_core, clock i_clk_core:1)"),
          {"id": "V5", "tag": "SETUP_RESET_INFERRED_SOFT", "severity": "error", "fields": {}, "message": "u_rst/u_sync_1/reg_sync_1/Q may be a missing soft reset"},
          {"id": "V6", "tag": "SETUP_RESET_INFERRED_SOFT", "severity": "error", "fields": {}, "message": "u_rst/u_sync_2/reg_sync_1/Q may be a missing soft reset"}]
    assert [[v["id"] for v in g] for g in waivers.groups(vs, "rdc")] == [["V1", "V2", "V3"], ["V4"], ["V5", "V6"]]
    items = [{"id": v["id"], "action": "waive", "rule": "", "reason": "reg_snap reloads during reset"} for v in vs]
    tcl, skipped = waivers.waive_tcl(vs, items, "abc", "rdc")
    cmds = [x for x in tcl.splitlines() if x.startswith("waive_rdc")]
    assert len(cmds) == 3 and skipped == []
    assert cmds[0].startswith("waive_rdc -add W_V1_3 -tag RDC_CORRUPT_OBSERVED -msg {Asynchronous reset assertion at u_csr/reg_*:0\\] due to reset i_preset_n "
                              "is observed at u_csr/reg_snap/Q\\[283:0\\] (reset 'no-reset', clock i_pclk:2)} -comment {3 violations V1..V3: ")
    assert "-msg {u_rst/u_sync_*/reg_sync_1/Q may be a missing soft reset}" in cmds[2]
    # (a violation the review did not waive that the glob would match too: the group is waived one by one, nothing more)
    items[1] = {"id": "V2", "action": "fix_rtl", "module": "blk", "change": "c", "reason": "r"}
    tcl, _ = waivers.waive_tcl(vs, items, "abc", "rdc")
    assert "W_V1_2" not in tcl and "W_V1 " in tcl and "W_V3 " in tcl and "W_V2" not in tcl
    # (CDC: -from / -to globs, only where the `*` stays inside one name)
    cdc = [{"id": f"V{i}", "tag": "CDC_UNSYNC_CTRL", "message": "m", "fields": {"SrcObject": f"u_a/reg_req{i}/Q", "DestObject": "u_b/reg_sync_0/Q"}} for i in (1, 2)]
    d = [{"id": v["id"], "action": "waive", "rule": "K1", "reason": "r"} for v in cdc]
    assert "-from {u_a/reg_req*/Q} -to {u_b/reg_sync_0/Q}" in waivers.waive_tcl(cdc, d, "abc", "cdc")[0]
    cdc[1]["fields"]["SrcObject"] = "u_x/reg_req2/Q"
    assert waivers.waive_tcl(cdc, d, "abc", "cdc")[0].count("waive_cdc") == 2


def test_the_table_has_the_columns_a_review_needs():
    report = {"top": "blk", "violations": [{"id": "V1", "tag": "CDC_UNSYNC_CTRL", "severity": "error", "message": "a | b\nc"},
                                           {"id": "V2", "tag": "SETUP_X", "severity": "warning", "message": "w"}]}
    plan = {"items": [{"id": "V1", "action": "waive", "rule": "K2", "reason": "static CSR"},
                      {"id": "V2", "action": "fix_rtl", "module": "blk", "change": "add a synchronizer", "handed_off": {"flow": "rtl", "step": "rtl"}}]}
    assert table.COLUMNS == ("No.", "Name", "Severity", "Description", "Waived", "Comment")
    rows = table.rows(report, plan)
    assert rows[0] == ["V1", "CDC_UNSYNC_CTRL", "Error", "a | b\nc", "Yes", "K2: static CSR"]
    assert rows[1][2:5] == ["Warning", "w", "No"] and "handed off to rtl:rtl" in rows[1][5]
    md = table.markdown("cdc", report, plan)
    assert "| No. | Name | Severity | Description | Waived | Comment |" in md and "a \\| b c" in md and "1 violation(s)" not in md and "2 violation(s), 1 waived, 1 open" in md
    assert "(not reviewed yet)" in table.markdown("cdc", report, None)


# -- the steps ----------------------------------------------------------------------------------------------------------------


async def test_a_lane_run_writes_the_report_the_table_and_the_summary(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: None))  # (the review decides nothing: every violation is asked)
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    rep = json.loads((proj.schemas_dir / "cdc_report.json").read_text())
    assert rep["status"] == "violations" and [v["id"] for v in rep["violations"]] == ["V1", "V2", "V3"] and rep["top"] == "blk"
    assert rep["violations"][0]["fields"]["SrcObject"] == "u_a/reg_req/Q"
    setup = (proj.root / "build" / "sanity" / "cdc_setup.tcl").read_text()
    assert "read_sdc " + str(proj.root / "constraints" / "sdc" / "sdc.tcl") in setup and "create_reset -sense low i_rst_n" in setup  # (the reset is read from the RTL)
    md = (proj.root / "reports" / "cdc_report.md").read_text()
    assert "| V1 | CDC_UNSYNC_CTRL | Error |" in md and md.count("| No |") == 3
    assert (proj.root / "reports" / "cdc_report.csv").read_text().splitlines()[0] == "No.,Name,Severity,Description,Waived,Comment"
    assert (proj.root / "constraints" / "sdc" / "sdc.tcl").read_text() == USER_SDC and not (proj.root / "constraints" / "sdc" / "sdc.json").exists()  # the SDC is yours: untouched
    summary = (proj.root / "reports" / "cdc_summary.md").read_text()
    assert "**OPEN — 3 of 3 violation(s) not waived; 3 wait(s) for you**" in summary and "| CDC_UNSYNC_CTRL | Error | 1 | 0 | 1 |" in summary
    assert "## Open issues" in summary and "| V3 | SETUP_PORT_UNCONSTRAINED |" in summary
    tasks = json.loads((proj.schemas_dir / "sanity_tasks.json").read_text())["cdc"]  # (what each task did: the Tasks tab)
    assert list(tasks) == ["env_setup", "run_sanity", "add_waiver", "handoff", "summary"]
    assert tasks["add_waiver"]["status"] == "waiting" and tasks["handoff"]["status"] == "skipped" and "3 violation(s)" in tasks["run_sanity"]["note"]


async def test_the_tool_does_not_run_again_while_the_design_and_the_script_are_the_same(proj, monkeypatch):
    """The lane runs again after each of your answers: the environment and the report of the same design are kept."""
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert _runs(proj.root) == ["lint", "cdc"]
    qid = next(q["id"] for q in eng.questions() if q["step"] == "cdc")
    Ops(eng).answer(qid, "No SDC change: decide again")
    await Engine(Project.open(proj.root)).run(yes=True, stop="cdc")
    assert _runs(proj.root) == []  # (no tool run: only the review looked again)
    tasks = json.loads((proj.schemas_dir / "sanity_tasks.json").read_text())["cdc"]
    assert tasks["env_setup"]["status"] == "skipped" and "fits the design" in tasks["env_setup"]["note"] and tasks["run_sanity"]["status"] == "skipped"
    (proj.root / "src" / "rtl" / "blk.sv").write_text(RTL + "// changed\n")
    await Engine(Project.open(proj.root)).run(yes=True, stop="cdc")
    assert _runs(proj.root) == ["lint", "cdc"]  # (a changed design: every lane's tool runs again)


async def test_a_missing_tool_is_a_failed_step_not_a_clean_one(proj):
    (proj.root / "q3tui.yaml").write_text("pipeline:\n  flow: sanity\ntools:\n  roles:\n    vc_lint: {cmd: '/nonexistent/vc_static_shell {script}', parse: generic}\n")
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="lint")
    st = {v.name: v for v in eng.status()}["lint"]
    assert st.status == "failed" and "LINT not run" in st.detail and not (proj.schemas_dir / "lint_report.json").exists()


async def test_the_review_decides_every_violation_and_the_table_follows(proj, monkeypatch):
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    (stage,) = fake.stages
    assert set(stage.builtin_tools) == {"Read", "Grep", "Glob"} and stage.write_dirs is None and stage.output_model.__name__ == "Review"
    assert "K1 — Valid / data crossing" in stage.prompt and "u_a/reg_req/Q" in stage.prompt and "RTL modules" in stage.prompt  # (the knowledge, the facts)
    assert any(d.name == "tb" for d in stage.deny_dirs) and any(d.name == "sva" for d in stage.deny_dirs)  # independence
    assert proj.model_dir in stage.deny_dirs and proj.state_dir in stage.deny_dirs  # (the old outputs are never read)
    assert "sdc/sdc.tcl" in stage.prompt and "You never change the SDC yourself" in stage.system_prompt
    plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
    assert [(i["id"], i["action"]) for i in plan["items"]] == [("V1", "waive"), ("V2", "fix_rtl"), ("V3", "sdc")]
    rows = table.rows(json.loads((proj.schemas_dir / "cdc_report.json").read_text()), plan)
    assert [r[4] for r in rows] == ["Yes", "No", "No"] and rows[0][5].startswith("K1:") and "SDC update needed" in rows[2][5] and "set_input_delay" in rows[2][5]
    assert "2 open" in (proj.root / "reports" / "cdc_report.md").read_text()


async def test_the_sdc_request_is_a_question_for_the_user(proj, monkeypatch):
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(proj)
    await eng.run(stop="lint")  # (the lint lane's gate first: you approve it)
    eng.approve("lint")
    await eng.run(stop="cdc")  # (no --yes: the gate waits for you, the question stays open)
    qs = [q for q in eng.questions() if q["step"] == "cdc"]
    assert len(qs) == 1 and qs[0]["id"].startswith("CDC-") and qs[0]["status"] == "open" and "input delay" in qs[0]["question"]
    assert [o["label"] for o in qs[0]["options"]][0] == "I will update the SDC"
    step = eng.by_name["cdc"]
    assert step.open_questions(eng) == 1 and step.pending_reviews(eng) == ["V3"]
    with pytest.raises(EngineError, match="not reviewed"):
        eng.approve("cdc")  # an open question holds the gate
    Ops(eng).answer(qs[0]["id"], "No SDC change: decide again")
    assert json.loads((proj.root / "reviews" / "cdc_answers.json").read_text()) == {qs[0]["id"]: "No SDC change: decide again"}
    assert {v.name: v.status for v in Engine(proj).status()}["cdc"] == "stale"  # the answer is an input
    assert eng.by_name["cdc"].open_questions(eng) == 0


async def test_only_what_is_new_or_waiting_goes_to_the_llm_again(proj, monkeypatch):
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    qid = next(q["id"] for q in eng.questions() if q["step"] == "cdc")
    Ops(eng).answer(qid, "No SDC change: decide again")
    eng2 = Engine(Project.open(proj.root))
    await eng2.run(yes=True, stop="cdc")
    assert len(fake.stages) == 2
    again = fake.stages[1].prompt
    assert "**V3**" in again and "**V1**" not in again and "**V2**" not in again  # the settled decisions stay
    assert "The user answered: No SDC change: decide again" in again


async def test_a_waiver_the_tool_cannot_express_is_asked_not_assumed(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: dict(action="waive", reason="safe: blk.sv:3")))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
    by = {i["id"]: i for i in plan["items"]}
    assert by["V1"]["action"] == "waive" and by["V2"]["action"] == "waive"
    assert by["V3"]["action"] == "ask" and "no waive command can be written" in by["V3"]["reason"]  # (no objects in the report)


async def test_with_every_violation_waived_the_tool_runs_again_with_the_waivers(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: WAIVE_ALL))
    _tools(proj.root, cdc=TWO, rdc=[])
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True)
    assert {v.name: v.status for v in eng.status()} == {s: "done" for s in ("lint", "sdc", "cdc", "rdc", "gca")}
    assert _runs(proj.root) == ["lint", "cdc", "cdc+waivers", "rdc"]
    chk = json.loads((proj.schemas_dir / "cdc_check.json").read_text())
    assert chk["total"] == 2 and chk["waived"] == 2 and chk["open"] == 0 and chk["expected_open"] == 0 and chk["ok"] is True and chk["verified"] is True
    assert "waive_cdc -add W_V1 -tag CDC_UNSYNC_CTRL -from {u_a/reg_req/Q} -to {u_b/reg_sync_0/Q}" in (proj.root / "build" / "sanity" / "cdc_waive.tcl").read_text()
    assert "source " + str(proj.root / "build" / "sanity" / "cdc_waive.tcl") in (proj.root / ".q3tui" / "sanity" / "cdc" / "waived" / "cdc_waive_setup.tcl").read_text()
    assert (proj.root / "reports" / "cdc_report.md").read_text().count("| Yes |") == 2  # (the analysis report itself stays the run without waivers)
    assert "**CLEAN — all 2 violation(s) waived, and the tool ran again with the waivers: nothing left**" in (proj.root / "reports" / "cdc_summary.md").read_text()
    await Engine(Project.open(proj.root)).run(yes=True, regenerate=set())
    assert _runs(proj.root) == []  # (up to date: nothing runs)


async def test_while_something_is_not_waived_the_tool_does_not_run_with_the_waivers(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(_decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert _runs(proj.root) == ["lint", "cdc"] and not (proj.root / "build" / "sanity" / "cdc_waive.tcl").exists()
    chk = json.loads((proj.schemas_dir / "cdc_check.json").read_text())  # (what `q3tui loop` and the ECO flow measure)
    assert chk["total"] == 3 and chk["waived"] == 1 and chk["open"] == 2 and chk["verified"] is False and chk["ok"] is True
    tasks = json.loads((proj.schemas_dir / "sanity_tasks.json").read_text())["cdc"]
    assert tasks["handoff"]["status"] == "waiting" and "V2" in tasks["handoff"]["note"]


async def test_the_run_with_the_waivers_is_the_script_of_the_analysis_with_its_extra_tcl(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: WAIVE_ALL))
    _tools(proj.root, cdc=TWO, rdc=[])
    proj = Project.open(proj.root)
    proj.save_config_values({"pipeline": {"step_options": {"cdc": {"extra_tcl": "set_input_delay -clock A 1 [get_ports i_rst_n]"}}}})
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True)
    line = "set_input_delay -clock A 1"
    assert line in (proj.root / "build" / "sanity" / "cdc_setup.tcl").read_text()
    assert line in (proj.root / ".q3tui" / "sanity" / "cdc" / "waived" / "cdc_waive_setup.tcl").read_text()


async def test_a_tool_that_ignores_the_waivers_fails_the_lane(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: WAIVE_ALL))
    _tools(proj.root, cdc=TWO, rdc=[], ignore_waivers=True)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True)
    st = {v.name: v for v in eng.status()}
    assert st["cdc"].status == "failed" and "waived but still reported: V1, V2" in st["cdc"].detail and "count 2 ≠ 0" in st["cdc"].detail


async def test_a_group_is_decided_once_waived_once_and_asked_once(proj, monkeypatch):
    from q3tui.llm import runtime

    group = [("CDC_UNSYNC_CTRL", "error", f"u_a/reg_req{i}/Q", "u_b/reg_sync_0/Q") for i in range(3)]
    _tools(proj.root, cdc=group)
    fake = ReviewLLM(lambda i: {"V1": dict(action="waive", rule="K1", reason="blk.sv:3 each request is a level held until acknowledged")}.get(i))
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    prompt = fake.stages[0].prompt
    assert "A GROUP of 3 violations" in prompt and "V2 `u_a/reg_req1/Q`" in prompt and "**V2**" not in prompt  # (one entry for the group)
    by = {i["id"]: i for i in json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())["items"]}
    assert [by[i]["action"] for i in ("V1", "V2", "V3")] == ["waive"] * 3 and by["V1"]["members"] == ["V1", "V2", "V3"]
    assert by["V2"]["group"] == by["V1"]["sig"]
    tcl = (proj.root / "build" / "sanity" / "cdc_waive.tcl").read_text()
    assert tcl.count("waive_cdc") == 1 and "-from {u_a/reg_req*/Q} -to {u_b/reg_sync_0/Q}" in tcl
    chk = json.loads((proj.schemas_dir / "cdc_check.json").read_text())
    assert chk["total"] == 3 and chk["waived"] == 3 and chk["open"] == 0 and chk["ok"] is True and chk["verified"] is True
    # (a group the review cannot settle: one question for it, your answer is its members' too; a violation with no decision: a question)
    _tools(proj.root, cdc=[*group, ("SETUP_PORT_UNCONSTRAINED", "error", "", "")])
    fake.decide = lambda i: {"V1": dict(action="ask", reason="r", question="Is each request held until acknowledged?", options=["Yes", "No"])}.get(i)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, regenerate={"cdc"}, stop="cdc")
    step = eng.by_name["cdc"]
    assert {i["id"]: i["action"] for i in step.items(eng)}["V4"] == "ask"
    qs = step.question_list(eng)
    assert [q["question"].splitlines()[0] for q in qs] == ["Is each request held until acknowledged?", qs[1]["question"].splitlines()[0]] and len(qs) == 2
    assert step.answer(eng, qs[0]["id"], "Yes")
    assert {i["id"]: i["answer"] for i in step._asking(eng)}.get("V1") == "Yes" and step.open_questions(eng) == 1
    await eng.run(yes=True, stop="cdc")
    assert "The user answered: Yes" in fake.stages[-1].prompt and "A GROUP of 3" in fake.stages[-1].prompt


async def test_a_clean_analysis_needs_no_llm(proj, monkeypatch):
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    _tools(proj.root, cdc=[], rdc=[])
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True)
    assert fake.stages == [] and {v.name: v.status for v in eng.status()} == {s: "done" for s in ("lint", "sdc", "cdc", "rdc", "gca")}
    assert json.loads((proj.schemas_dir / "cdc_check.json").read_text())["ok"] is True
    assert "**CLEAN — the tool reports no violation**" in (proj.root / "reports" / "lint_summary.md").read_text()


# -- the SDC is shared ----------------------------------------------------------------------------------------------------------


async def test_an_sdc_json_is_rendered_like_the_other_flows(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: None))
    (proj.root / "constraints" / "sdc" / "sdc.tcl").unlink()
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert (proj.root / "constraints" / "sdc" / "sdc.json").is_file() and (proj.root / "constraints" / "sdc" / "sdc.tcl").is_file()  # (the FPGA flow's SDC step)
    Ops(eng).run_action("sdc_set", key="clock.i_clk_a.freq_mhz", value="200")
    st = {v.name: v.status for v in Engine(proj).status()}
    assert st["cdc"] == "stale"  # a changed constraint makes the analysis run again


async def test_the_handoff_adds_an_sdc_request_to_extra_tcl_when_there_is_an_sdc_json(proj, monkeypatch):
    from q3tui.llm import runtime

    (proj.root / "constraints" / "sdc" / "sdc.tcl").unlink()  # (no hand-written SDC: the flow renders constraints/sdc from sdc.json)
    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(_decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    ops = Ops(eng)
    pending = [i["id"] for i in eng.by_name["cdc"].pending_handoff(eng)]
    assert pending == ["V2", "V3"]  # (the RTL fix and the SDC request: a plain SDC command can be applied here)
    msg = ops.run_action("sanity_handoff", ids="cdc:V3")
    assert "cdc:V3 → sdc: set_input_delay 2.0 -clock A [get_ports i_d]" in msg
    extra = (proj.root / "constraints" / "sdc" / "extra.tcl").read_text()
    assert "set_input_delay 2.0 -clock A [get_ports i_d]" in extra and "source $_d/extra.tcl" in (proj.root / "constraints" / "sdc" / "sdc.tcl").read_text()
    assert json.loads((proj.root / "constraints" / "sdc" / "sdc.json").read_text())["extra_tcl"] == ["set_input_delay 2.0 -clock A [get_ports i_d]"]
    plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
    assert plan["items"][2]["handed_off"]["step"] == "sdc" and plan["items"][1].get("handed_off") is None
    assert "SDC updated (constraints/sdc/extra.tcl)" in (proj.root / "reports" / "cdc_report.md").read_text()
    assert eng.by_name["cdc"].question_list(eng) == []  # (nothing is waiting for you any more for V3)
    assert {v.name: v.status for v in Engine(proj).status()}["cdc"] == "stale"  # the analysis runs again on the changed SDC


async def test_a_request_that_is_not_an_sdc_command_stays_yours(proj, monkeypatch):
    from q3tui.llm import runtime

    (proj.root / "constraints" / "sdc" / "sdc.tcl").unlink()
    def decide(i):
        return dict(action="sdc", reason="x", sdc_request="exec rm -rf /", question="ok?") if i == "V3" else _decide(i)

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert [i["id"] for i in eng.by_name["cdc"].pending_handoff(eng)] == ["V2"]
    with pytest.raises(EngineError, match="no fix to hand off"):
        Ops(eng).run_action("sanity_handoff", ids="cdc:V3")
    assert not (proj.root / "constraints" / "sdc" / "extra.tcl").is_file() or "exec" not in (proj.root / "constraints" / "sdc" / "extra.tcl").read_text()


# -- the hand-off ---------------------------------------------------------------------------------------------------------------


async def test_handoff_sends_the_fixes_to_the_owning_flow_but_not_the_sdc_request(proj, monkeypatch):
    from q3tui.llm import runtime

    (proj.root / "flows").mkdir(exist_ok=True)
    (proj.root / "flows" / "owner.yaml").write_text("name: owner\nsteps:\n  - {id: spec, kind: reads}\n  - {id: rtl, kind: reads, deps: [spec]}\n")
    _tools(proj.root, extra="  step_options:\n    cdc:\n      handoff_flow: owner\n    rdc:\n      handoff_flow: owner\n")
    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(_decide))
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    ops = Ops(eng)
    msg = ops.run_action("sanity_handoff", ids="cdc:V2")
    assert "cdc:V2 → owner:rtl" in msg and "q3tui --flow owner run" in msg
    other = Engine(proj, flow=flows.load_flow("owner", proj.root))
    (req,) = other.state.feedback["rtl"]
    assert req.startswith("[rtl:blk] CDC CDC_UNSYNC_NOSCHEME:") and "add a two-flop synchronizer on r_a" in req and "Evidence:" in req
    with pytest.raises(EngineError, match="no fix to hand off"):
        ops.run_action("sanity_handoff")  # (the SDC request is not a fix for another flow; V2 is sent)
    plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
    assert plan["items"][1]["handed_off"]["flow"] == "owner" and plan["items"][2].get("handed_off") is None
    assert "handed off to owner:rtl" in (proj.root / "reports" / "cdc_report.md").read_text()
    assert {v.name: v for v in Engine(Project.open(proj.root)).status()}["cdc"].edited == []  # recording the hand-off is not a user edit


async def test_a_gate_offers_the_handoff(proj, monkeypatch):
    from q3tui.llm import runtime

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(_decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    offer = eng.by_name["cdc"].follow_up(eng)
    assert offer["action"] == "sanity_handoff" and offer["switch"] == "rtl" and "V2" in offer["detail"] and "V3" not in offer["detail"]


def test_the_tool_runs_in_its_work_folder_not_in_the_project(tmp_path):
    """VC Static writes elab_summary.rpt / .vcstPref into its working directory: the script moves to the work folder and reads an
    absolute filelist, so nothing is left in the project folder."""
    (tmp_path / "src" / "rtl").mkdir(parents=True)
    (tmp_path / "src" / "rtl" / "a.sv").write_text("module a; endmodule\n")
    fl = tmp_path / "src" / "rtl" / "filelist.f"
    fl.write_text("// files\n+incdir+src/rtl\nsrc/rtl/a.sv\n")
    work = tmp_path / ".q3tui" / "sanity" / "cdc"
    absf = script.absolute_filelist(fl, tmp_path, work)
    assert absf.read_text().splitlines() == ["// files", f"+incdir+{tmp_path / 'src' / 'rtl'}", str(tmp_path / "src" / "rtl" / "a.sv")]
    t = script.text("cdc", "a", tmp_path, absf, work, tmp_path / "s.tcl", {})
    assert t.splitlines()[1] == f"cd {work}" and f'-f {absf}' in t and f"cd {tmp_path}\n" not in t


# -- memory: what was tried is remembered, a repeat becomes a question --------------------------------------------------------------


def test_memory_blocks_the_same_request_and_the_third_attempt(tmp_path):
    from q3tui.flows.sanity.lib import memory

    project = Project.open(tmp_path)
    assert memory.repeated(project, "CDC-1", "fix_rtl", "add a synchronizer") == []
    memory.record(project, "CDC-1", "fix_rtl", "add a synchronizer", "blk")
    assert memory.repeated(project, "CDC-1", "fix_rtl", "Add a  synchronizer")  # (the same request, whatever the spacing and case)
    assert memory.repeated(project, "CDC-1", "fix_rtl", "use a handshake") == []  # a different one may still be tried
    memory.record(project, "CDC-1", "fix_rtl", "use a handshake", "blk")
    assert len(memory.repeated(project, "CDC-1", "fix_rtl", "use an async fifo")) == 2  # (MAX_TRIES reached)
    assert memory.repeated(project, "CDC-1", "sdc", "set_false_path") == [] and memory.repeated(project, "CDC-2", "spec", "x") == []
    assert memory.conflicts_with_requirement("REQ-RESET-004 forbids a synchronous clear", "make it asynchronous")
    assert not memory.conflicts_with_requirement("the data is not synchronized", "add a two-flop synchronizer") and \
        not memory.conflicts_with_requirement("this goes against the rules", "x")  # (no requirement cited)


async def test_a_handed_off_fix_is_remembered_and_the_repeat_becomes_a_question(proj, monkeypatch):
    from q3tui.flows.sanity.lib import memory
    from q3tui.llm import runtime

    (proj.root / "flows").mkdir(exist_ok=True)
    (proj.root / "flows" / "owner.yaml").write_text("name: owner\nsteps:\n  - {id: spec, kind: reads}\n  - {id: rtl, kind: reads, deps: [spec]}\n")
    _tools(proj.root, extra="  step_options:\n    cdc:\n      handoff_flow: owner\n")
    llm = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", llm)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    sig = next(i["sig"] for i in eng.by_name["cdc"].items(eng) if i["id"] == "V2")
    Ops(eng).run_action("sanity_handoff", ids="cdc:V2")
    (att,) = memory.attempts(proj, sig)
    assert att["kind"] == "fix_rtl" and att["module"] == "blk" and "two-flop synchronizer on r_a" in att["text"]
    # the RTL changed, the violation is still there: the review is told, and its same proposal does not go out again
    (proj.root / "src" / "rtl" / "blk.sv").write_text((proj.root / "src" / "rtl" / "blk.sv").read_text() + "// round 2\n")
    llm.stages.clear()
    await Engine(Project.open(proj.root)).run(yes=True, stop="cdc")
    prompt = llm.stages[0].prompt
    assert "Already tried for this violation (1 time(s))" in prompt and "two-flop synchronizer on r_a" in prompt
    assert "Your earlier decision for it: waive (K1)" in prompt and "keep the decision if it still holds" in prompt
    plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
    v2 = next(i for i in plan["items"] if i["id"] == "V2")
    assert v2["action"] == "ask" and "still open after 1 hand-off" in v2["question"] and len(v2["options"]) == 3 and v2["handed_off"] is None
    assert "Question for you" in (proj.root / "reports" / "cdc_report.md").read_text()


async def test_a_fix_that_goes_against_a_requirement_becomes_a_spec_decision(proj, monkeypatch):
    from q3tui.llm import runtime

    def decide(i):
        if i == "V2":
            return dict(action="fix_rtl", module="blk", change="make the toggle reset asynchronous", reason="REQ-RESET-004 forbids it, but the RDC tool wants it")
        return _decide(i)

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    v2 = next(i for i in eng.by_name["cdc"].items(eng) if i["id"] == "V2")
    assert v2["action"] == "spec" and "go against a requirement" in v2["change"]


# -- the TUI panels -----------------------------------------------------------------------------------------------------


async def test_the_lane_panels_go_from_the_overview_to_the_detail_and_take_your_marks(proj, monkeypatch):
    import sys

    from textual.widgets import DataTable

    from q3tui.llm import runtime
    from q3tui.tui.app import Q3TUIApp

    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(_decide))
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    app = Q3TUIApp(proj)
    sent = []
    monkeypatch.setattr(app, "action_switch_flow", lambda name=None: sent.append(name))
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        mod = sys.modules[type(next(iter(app.query("WaiverTab")))).__module__]  # (the flow's panels.py is loaded by path)
        for step in ("lint", "cdc", "rdc", "sdc"):
            assert type(app._panel(step)).__name__ == "VlsitPanel", step  # a panel of its own, not the Files / Questions / Log default
        # Summary: the overview, then by kind
        srows = {r[0]: r for r in mod._summary_rows("cdc")(app)}
        assert srows["result"][2] == "OPEN" and srows["found"][2].startswith("3 violation(s)") and srows["waived"][2] == "1 (1 by the AI, 0 by you)"
        assert srows["cannot"][2].startswith("1 RTL fix, 0 spec, 1 SDC") and srows["asking"][2] == "1" and srows["open"][2] == "2"
        assert srows["tag:CDC_UNSYNC_CTRL"][2] == "1 found, 1 waived, 0 open"
        assert "| V2 |" in mod._summary_detail("cdc")(app, "tag:CDC_UNSYNC_NOSCHEME") and "# CDC summary" in mod._summary_detail("cdc")(app, "result")
        assert mod._summary_rows("rdc")(app) == []  # (a lane that has not run shows its empty message, not an error)
        # Waivers: what needs you first (V3 waits, V2 to hand off), the waived last
        wrows = mod._waiver_rows("cdc")(app)
        assert [r[0] for r in wrows] == ["V3", "V2", "V1"] and [str(r[5]) for r in wrows] == ["SDC", "RTL fix", "waive"]
        assert [str(r[7]) for r in wrows] == ["waits for you", "hand off (h)", "waived"] and mod._waiver_urgent("cdc")(app) == 2
        detail = mod._waiver_detail("cdc")(app, "V1")
        assert "**AI proposal: waive** · rule `K1`" in detail and "**Why:** valid/data: src/rtl/blk.sv:3" in detail and "`u_a/reg_req/Q`" in detail
        assert "set_input_delay" in mod._waiver_detail("cdc")(app, "V3")
        # Tasks: workflow → step → task
        trows = mod._task_rows(app.engine.by_name["cdc"])(app)
        assert [r[2] for r in trows] == ["env_setup", "run_sanity", "add_waiver", "handoff", "summary"] and str(trows[2][4]) == "waiting"

        tab = app._panel("cdc").query_one("WaiverTab")
        tab.refresh_view()
        table = tab.query_one(DataTable)
        assert table.row_count == 3
        tab.mark("V1", "no_waive", "the valid is not synchronized in this block")  # (n: it cannot be waived)
        await pilot.pause()
        assert json.loads((proj.root / "reviews" / "cdc_marks.json").read_text())[eng.by_name["cdc"].items(eng)[0]["sig"]]["mark"] == "no_waive"
        tab.mark("V1", "clear")
        assert json.loads((proj.root / "reviews" / "cdc_marks.json").read_text()) == {}
        table.move_cursor(row=1)  # V2: H hands this one only
        await pilot.pause()
        tab.action_handoff_one()
        await pilot.pause()
        plan = json.loads((proj.schemas_dir / "cdc_waivers.json").read_text())
        assert {i["id"]: bool(i.get("handed_off")) for i in plan["items"]} == {"V1": False, "V2": True, "V3": False}
        assert sent == ["rtl"]  # (and the TUI moves to the owner flow, as the other flows do)
        assert str({r[0]: r for r in mod._waiver_rows("cdc")(app)}["V2"][7]) == "→ rtl:rtl"


# -- a VC Static lock a crashed run left ------------------------------------------------------------------------------------------------------------------------

def _lock(work, pid, host=None):
    import socket

    d = work / "vcst_rtdb"
    d.mkdir(parents=True, exist_ok=True)
    (d / "session.lock").write_text(f"ProcessId : [{pid}]\nHostMachine : [{host or socket.gethostname()}]")
    return d / "session.lock"


def test_a_stale_vc_static_lock_is_removed_a_live_or_foreign_one_is_kept(tmp_path):
    """rv32iv_sm: the RDC check crashed, its lock stayed, and every later run stopped at "Another session is already running"."""
    import os
    import subprocess

    from q3tui.flows.sanity.lib import vcstatic

    p = subprocess.Popen(["true"])
    p.wait()
    lock = _lock(tmp_path, p.pid)
    msg = vcstatic.clear_stale_lock(tmp_path)
    assert msg and f"session {p.pid} is not running" in msg and not lock.exists()
    lock = _lock(tmp_path, os.getpid())
    assert vcstatic.clear_stale_lock(tmp_path) is None and lock.exists()  # (a live session)
    lock = _lock(tmp_path, p.pid, host="some-other-host")
    assert vcstatic.clear_stale_lock(tmp_path) is None and lock.exists()  # (another machine's: cannot tell)
    lock.unlink()
    assert vcstatic.clear_stale_lock(tmp_path) is None  # (no lock)


def test_blackbox_modules_come_before_the_analysis(tmp_path):
    """rv32iv_sm: RDC of the 2 Mbit DMEM's flops peaked at 48 GB and crashed; a black box keeps only the memory's ports."""
    from q3tui.flows.sanity.lib import script

    fl = tmp_path / "f.f"
    fl.write_text("a.sv\n")
    text = script.text("rdc", "top", tmp_path, fl, tmp_path, tmp_path / "s.sdc", {}, blackbox=["m_dmem", "m_imem", "m_dmem"])
    assert "set_blackbox -designs {m_dmem m_imem}\nanalyze" in text
    assert "set_blackbox" not in script.text("rdc", "top", tmp_path, fl, tmp_path, tmp_path / "s.sdc", {})
    assert script.blackbox_lines("m_dmem, m_imem") == "set_blackbox -designs {m_dmem m_imem}\n"



# -- env_setup: the analysis environment both lanes use ----------------------------------------------------------------------------------------------

def _setup_llm(monkeypatch, answers: list[dict]):
    """The setup stage answers `answers` in turn (the last one again); the review waives nothing. Returns the setup stages."""
    from q3tui.llm import runtime

    stages = []

    async def fake(stage, cfg, emit):
        if stage.name == "sanity_setup":
            stages.append(stage)
            return _setup_answer(stage, answers[min(len(stages) - 1, len(answers) - 1)])
        return await ReviewLLM(lambda i: None)(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", fake)
    return stages


GOOD_SETUP = {"resets": [{"port": "i_rst_n", "active": "low", "kind": "async", "reason": "blk.sv:3 resets r_a asynchronously"}],
              "blackbox": [{"module": "blk", "clock": "A", "reason": "a model"}],
              "quasi_static": [{"signal": "u_a.reg_cfg", "reason": "spec 3.1: written before enable"}],
              "constants": [{"port": "i_d", "value": "0", "reason": "spec: tied in operation"}],
              "reset_synchronizers": [{"module": "blk", "depth": 2, "reason": "blk.sv:3-4: two flops on the reset"}],
              "summary": "one reset, the model as a black box"}


async def test_the_environment_is_decided_once_and_used_by_both_lanes(proj, monkeypatch):
    stages = _setup_llm(monkeypatch, [GOOD_SETUP])
    eng = Engine(proj)
    await eng.run(yes=True, stop="rdc")
    (st,) = stages  # (the RDC lane finds the environment CDC decided and keeps it: it fits the same RTL, SDC and spec)
    assert "Top `blk`" in st.prompt and "input i_rst_n" in st.prompt and str(proj.root / "src" / "tb") in [str(d) for d in st.deny_dirs]
    assert "Leave a list empty when the design has none" in st.system_prompt  # (tasks/env_setup/prompt.md)
    plan = json.loads((proj.schemas_dir / "sanity_setup.json").read_text())
    assert plan["resets"][0]["port"] == "i_rst_n" and plan["key"] and "| i_rst_n | low | async |" in (proj.root / "reports" / "sanity_setup.md").read_text()
    tasks = json.loads((proj.schemas_dir / "sanity_tasks.json").read_text())
    assert tasks["cdc"]["env_setup"]["status"] == "done" and tasks["rdc"]["env_setup"]["status"] == "skipped"
    assert "the run script" in tasks["lint"]["env_setup"]["note"]  # (lint: no environment to decide)
    cdc = (proj.root / "build" / "sanity" / "cdc_setup.tcl").read_text()
    rdc = (proj.root / "build" / "sanity" / "rdc_setup.tcl").read_text()
    for t in (cdc, rdc):
        assert "set_blackbox -designs {blk}\nanalyze" in t and "create_reset -async -sense low i_rst_n" in t
        assert "create_static -name {u_a/reg_cfg}" in t and "set_case_analysis 0 [get_ports {i_d}]" in t
        assert "create_reset -sense low i_rst_n" not in t  # (the setup's resets replace the ones guessed from the RTL)
    assert "set_rdc_synchronizer -sync_cell {blk} -min_depth 2 -max_depth 2" in rdc and "set_rdc_synchronizer" not in cdc
    assert "1 reset(s), 1 black box(es)" in (proj.root / "reports" / "cdc_summary.md").read_text()
    (proj.root / "spec" / "spec.md").write_text("The block has two asynchronous clocks. i_d is static.\n")  # (the design changed: decided again)
    await Engine(Project.open(proj.root)).run(yes=True, stop="cdc")
    assert len(stages) == 2 and "## The earlier setup (the starting point)" in stages[1].prompt


async def test_a_tool_error_of_run_sanity_goes_back_to_env_setup(proj, monkeypatch):
    """run_sanity ↔ env_setup: the environment the tool rejects is decided again with the tool's errors, then the tool runs again."""
    bad = {**GOOD_SETUP, "quasi_static": [{"signal": "u_a.boom", "reason": "x"}]}
    stages = _setup_llm(monkeypatch, [bad, GOOD_SETUP])
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert len(stages) == 2 and "## The CDC run with this setup failed" in stages[1].prompt and "boom is not a design object" in stages[1].prompt
    assert {v.name: v.status for v in eng.status()}["cdc"] == "done" and _runs(proj.root) == ["lint", "cdc"]
    assert "boom" not in (proj.root / "build" / "sanity" / "cdc_setup.tcl").read_text()
    # (an environment that stays wrong: bounded, then the lane fails with the tool's error)
    stages = _setup_llm(monkeypatch, [bad])
    proj2 = Project.open(proj.root)
    proj2.save_config_values({"pipeline": {"step_options": {"cdc": {"max_rounds": 2}}}})
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc", regenerate={"cdc"})
    st = {v.name: v for v in eng.status()}["cdc"]
    assert st.status == "failed" and "boom is not a design object" in st.detail and len(stages) <= 3


async def test_a_name_that_is_not_in_the_design_goes_back_to_the_llm(proj, monkeypatch):
    bad = {**GOOD_SETUP, "blackbox": [{"module": "nope_mem", "reason": "x"}], "quasi_static": [{"signal": "u_a.nope", "reason": "x"}]}
    stages = _setup_llm(monkeypatch, [bad, {**GOOD_SETUP, "quasi_static": [{"signal": "u_a.nope", "reason": "x"}]}, GOOD_SETUP])
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert len(stages) == 3 and all(s.resume == "s-setup" for s in stages[1:])
    assert "black box `nope_mem` is not a module of the RTL" in stages[1].prompt  # (code: the RTL's modules)
    assert "TCL_COMMAND_INVALID" in stages[2].prompt and "u_a/nope" in stages[2].prompt  # (the tool's dry run)
    assert json.loads((proj.schemas_dir / "sanity_setup.json").read_text())["quasi_static"][0]["signal"] == "u_a.reg_cfg"


async def test_what_stays_wrong_is_left_out_never_passed_to_the_tool(proj, monkeypatch):
    bad = {**GOOD_SETUP, "quasi_static": [{"signal": "u_a.nope", "reason": "x"}, {"signal": "u_a.reg_cfg", "reason": "y"}]}
    stages = _setup_llm(monkeypatch, [bad])
    eng = Engine(proj)
    await eng.run(yes=True, stop="cdc")
    assert len(stages) == 3
    assert [s["signal"] for s in json.loads((proj.schemas_dir / "sanity_setup.json").read_text())["quasi_static"]] == ["u_a.reg_cfg"]


async def test_a_changed_setup_makes_both_analyses_run_again(proj, monkeypatch):
    _setup_llm(monkeypatch, [GOOD_SETUP])
    eng = Engine(proj)
    await eng.run(yes=True, stop="rdc")
    assert {v.name: v.status for v in eng.status()}["cdc"] == "done"
    f = proj.schemas_dir / "sanity_setup.json"
    f.write_text(json.dumps({**json.loads(f.read_text()), "constants": []}))  # (the environment is yours to edit: it is kept, the tool runs on it)
    st = {v.name: v.status for v in Engine(proj).status()}
    assert st["cdc"] == "stale" and st["rdc"] == "stale" and st["lint"] == "done"
    _runs(proj.root)
    await Engine(Project.open(proj.root)).run(yes=True, stop="rdc")
    assert _runs(proj.root) == ["cdc", "rdc"] and "set_case_analysis" not in (proj.root / "build" / "sanity" / "cdc_setup.tcl").read_text()



def test_a_black_box_gets_its_pins_constrained_on_its_clock(tmp_path):
    """rv32iv_sm: black-boxing the memories gave 11 SETUP_BBOXPIN_UNCONSTRAINED (the tool no longer knows their pins' clock)."""
    from q3tui.flows.sanity.lib import setup as setupmod

    (tmp_path / "t.sv").write_text("""module mem(input logic clk, input logic [3:0] a, input logic we, output logic [7:0] q);
  logic [7:0] m [0:15];
  always_ff @(posedge clk) begin if (we) m[a] <= 8'h0; q <= m[a]; end
endmodule
module top(input logic clk, input logic [3:0] a, input logic we, output logic [7:0] q);
  mem u_mem(.clk(clk), .a(a), .we(we), .q(q));
endmodule
""")
    (tmp_path / "f.f").write_text("t.sv\n")
    des = setupmod.design(tmp_path / "f.f", tmp_path, "top")
    (pins,) = setupmod.blackbox_pins(des, "top", ["mem"])
    assert pins == {"module": "mem", "instances": ["u_mem"], "inputs": ["a", "we"], "outputs": ["q"]}  # (not the clock)
    plan = {"blackbox": [{"module": "mem", "clock": "", "reason": "x"}], "clocks": ["clk"], "blackbox_pins": [pins]}
    text = setupmod.tcl(plan, "cdc")
    assert "set_output_delay -clock {clk} 0 [get_pins {u_mem/a u_mem/we}]" in text and "set_input_delay -clock {clk} 0 [get_pins {u_mem/q}]" in text
    bad = setupmod.SanitySetup(blackbox=[setupmod.BlackBox(module="mem", reason="x")])
    assert any("name the clock" in p for p in setupmod.problems(bad, {"mem", "top"}, [], ["clk", "clk2"]))


# -- your marks: waive / cannot be waived (task add_waiver) -----------------------------------------------------------------------------------------


async def test_your_waive_mark_is_the_waiver_and_needs_no_llm(proj, monkeypatch):
    from q3tui.llm import runtime

    fake = ReviewLLM(_decide)
    monkeypatch.setattr(runtime, "run_stage", fake)
    _tools(proj.root, cdc=TWO, rdc=[])
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")  # (the AI: V1 waive, V2 fix_rtl)
    ops = Ops(eng)
    with pytest.raises(EngineError, match="needs its reason"):
        ops.run_action("sanity_mark", lane="cdc", ids="V2", mark="waive")
    with pytest.raises(EngineError, match="no violation V9"):
        ops.run_action("sanity_mark", lane="cdc", ids="V9", mark="no_waive")
    msg = ops.run_action("sanity_mark", lane="cdc", ids="V2", mark="waive", reason="the data bus is Gray coded: spec 3.2")
    assert "CDC: V2 waived by you" in msg and {v.name: v.status for v in Engine(proj).status()}["cdc"] == "stale"  # your mark is an input
    fake.stages.clear()
    _runs(proj.root)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    assert fake.stages == []  # (V1 kept, V2 yours: nothing for the AI)
    v2 = eng.by_name["cdc"].items(eng)[1]
    assert v2["action"] == "waive" and v2["rule"] == "designer" and v2["mark"] == "waive" and "Gray coded" in v2["reason"]
    assert _runs(proj.root) == ["cdc+waivers"]  # (every violation waived: back to run_sanity, with the waivers)
    assert "-comment {designer: the data bus is Gray coded: spec 3.2}" in (proj.root / "build" / "sanity" / "cdc_waive.tcl").read_text()
    summary = (proj.root / "reports" / "cdc_summary.md").read_text()
    assert "| Waived | 2 (1 proposed by the AI, 1 by you) |" in summary and "CLEAN" in summary
    assert "designer: the data bus is Gray coded" in (proj.root / "reports" / "cdc_report.md").read_text()


async def test_a_violation_you_mark_not_waivable_gets_a_fix_to_hand_off(proj, monkeypatch):
    from q3tui.llm import runtime

    (proj.root / "flows").mkdir(exist_ok=True)
    (proj.root / "flows" / "owner.yaml").write_text("name: owner\nsteps:\n  - {id: spec, kind: reads}\n  - {id: rtl, kind: reads, deps: [spec]}\n")
    _tools(proj.root, cdc=TWO, rdc=[], extra="  step_options:\n    cdc:\n      handoff_flow: owner\n")
    fake = ReviewLLM(lambda i: WAIVE_ALL)
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    assert eng.by_name["cdc"].follow_up(eng) is None  # (all waived: nothing to hand off)
    Ops(eng).run_action("sanity_mark", lane="cdc", ids="cdc:V1", mark="no_waive", reason="the valid is not synchronized here")
    fake.stages.clear()
    fake.decide = lambda i: dict(action="fix_rtl", module="blk", change="synchronize the valid with two flops", reason="blk.sv:4")
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    (stage,) = fake.stages
    assert "**V1**" in stage.prompt and "**V2**" not in stage.prompt  # (only the marked one is decided again)
    assert "The designer marked it NOT waivable: the valid is not synchronized here (settled: never waive it" in stage.prompt
    v1 = eng.by_name["cdc"].items(eng)[0]
    assert v1["action"] == "fix_rtl" and v1["mark"] == "no_waive"
    offer = eng.by_name["cdc"].follow_up(eng)  # (the gate asks you about handing it off)
    assert offer["action"] == "sanity_handoff" and "V1 cannot be waived" in offer["detail"] and offer["switch"] == "owner"
    assert "Cannot be waived (you: the valid is not synchronized here) — RTL fix [blk]" in (proj.root / "reports" / "cdc_report.md").read_text()
    Ops(eng).run_action("sanity_handoff", ids="cdc:V1")
    (req,) = Engine(proj, flow=flows.load_flow("owner", proj.root)).state.feedback["rtl"]  # (the request: the report, the log, your words)
    assert "[report reports/cdc_report.md V1, tool log " in req and "The designer marked it not waivable: the valid is not synchronized here." in req
    assert "| Cannot be waived | 1 RTL fix, 0 spec, 0 SDC (1 marked by you); 1 handed off |" in (proj.root / "reports" / "cdc_summary.md").read_text()
    # (a review that would still waive it: your mark wins, it becomes a question)
    Ops(eng).run_action("sanity_mark", lane="cdc", ids="V2", mark="no_waive")
    fake.decide = lambda i: WAIVE_ALL
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    v2 = eng.by_name["cdc"].items(eng)[1]
    assert v2["action"] == "ask" and "marked not waivable" in v2["question"]


async def test_a_mark_on_a_group_marks_its_members(proj, monkeypatch):
    from q3tui.llm import runtime

    group = [("CDC_UNSYNC_CTRL", "error", f"u_a/reg_req{i}/Q", "u_b/reg_sync_0/Q") for i in range(3)]
    _tools(proj.root, cdc=group, rdc=[])
    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: dict(action="ask", reason="r", question="Held until acknowledged?", options=["Yes", "No"]) if i == "V1" else None))
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    assert eng.by_name["cdc"].open_questions(eng) == 1
    msg = Ops(eng).run_action("sanity_mark", lane="cdc", ids="V1", mark="waive", reason="each request is held until acknowledged: spec 2.4")
    assert "V1, V2, V3 waived by you" in msg and eng.by_name["cdc"].open_questions(eng) == 0  # (your mark settles the question)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="cdc")
    assert [i["action"] for i in eng.by_name["cdc"].items(eng)] == ["waive"] * 3
    assert json.loads((proj.schemas_dir / "cdc_check.json").read_text())["verified"] is True


# -- the lint lane -----------------------------------------------------------------------------------------------------------------------------------

LINT_RPT = """
  -----------------------------------------------------------------------------
  UndrivenInTerm-ML  (1 error/0 waived)
  -----------------------------------------------------------------------------
  Tag              : UndrivenInTerm-ML
  Description      : Detected undriven input terminal [DesignObjSignal]
  Goal             : lint_rtl
  Module           : top
  FileName         : /p/src/rtl/top.sv
  LineNumber       : 6
  DesignObjSignal  : n_undriven

  -----------------------------------------------------------------------------
  W240  (1 warning/0 waived)
  -----------------------------------------------------------------------------
  Tag           : W240
  Description   : Input '[Signal]' declared but not read.[Hierarchy: '[HIERARCHY]']
  Module        : top
  FileName      : /p/src/rtl/top.sv
  LineNumber    : 2
  Signal        : i_clk
  HIERARCHY     : :top

  -----------------------------------------------------------------------------
  RegInputOutput-ML  (1 info/0 waived)
  -----------------------------------------------------------------------------
  Tag                 : RegInputOutput-ML
  Description         : Port '[Signal]' is not registered
  Signal              : o_q
"""


def test_the_lint_report_script_and_waivers():
    """`report_violations -app {lint} -verbose` (VC Static X-2025.06, the lint_rtl goal): tags with a `-`, a file and a line per violation."""
    found, infos = vcstatic.parse_report(LINT_RPT)
    assert [(v["tag"], v["severity"]) for v in found] == [("UndrivenInTerm-ML", "error"), ("W240", "warning")] and infos == 1
    assert found[1]["message"] == "Input 'i_clk' declared but not read.[Hierarchy: ':top']" and vcstatic.declared(LINT_RPT) == 2
    t = script.lint_text("top", Path("/w/rtl_abs.f"), Path("/w"), extra="configure_lint_tag -disable -tag W240", waive=Path("/b/lint_waive.tcl"), blackbox=["mem"])
    assert t.index("configure_lint_setup -goal lint_rtl") < t.index("set_blackbox -designs {mem}") < t.index("elaborate top") < t.index("configure_lint_tag")
    assert t.index("check_lint") < t.index("source /b/lint_waive.tcl") < t.index("report_violations -app {lint} -verbose -file /w/lint_violations.rpt")
    assert "read_sdc" not in t
    d = {"id": "V1", "action": "waive", "rule": "L1", "reason": "the port is part of the bus"}
    cmd = waivers.waive_command({"id": "V1", **found[1]}, d, "lint")
    assert cmd == ('waive_lint -add W_V1 -tag W240 -filter {Module == "top" AND FileName == "/p/src/rtl/top.sv" AND LineNumber == "2"} '
                   "-comment {L1: the port is part of the bus}")
    assert waivers.waive_command({"id": "V1", "tag": "W1", "message": "m", "fields": {}}, d, "lint") is None  # (no file and line: asked, not assumed)
    vs = [{"id": f"V{i}", "tag": "W240", "severity": "warning", "message": f"Input 'i_x{i}' declared but not read.", "fields": {"FileName": "a.sv", "LineNumber": str(i)}} for i in (1, 2)]
    assert [[v["id"] for v in g] for g in waivers.groups(vs, "lint")] == [["V1", "V2"]]  # (one decision for the kind …)
    tcl, skipped = waivers.waive_tcl(vs, [{"id": v["id"], "action": "waive", "rule": "L1", "reason": "r"} for v in vs], "abc", "lint")
    assert tcl.count("waive_lint -add") == 2 and skipped == []  # (… each waived by its own file and line)


async def test_the_lint_lane_runs_the_same_tasks_without_sdc_or_setup(proj, monkeypatch):
    from q3tui.llm import runtime

    _tools(proj.root, lint=LINT, cdc=[], rdc=[])
    fake = ReviewLLM(lambda i: {"V1": dict(action="waive", rule="L1", reason="blk.sv:1 the port is part of the interface (spec)"),
                                "V2": dict(action="fix_rtl", module="blk", change="drive r_a from i_d", reason="blk.sv:2 r_a is read but never driven")}.get(i))
    monkeypatch.setattr(runtime, "run_stage", fake)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="lint")
    (stage,) = fake.stages
    assert stage.name == "lint_waivers_1" and "lint waiver reviewer" in stage.system_prompt and "L1 — Input declared but not read" in stage.prompt
    assert "SDC:" not in stage.prompt and "fields: Module=blk; FileName=blk.sv; LineNumber=2" in stage.prompt
    setup = (proj.root / "build" / "sanity" / "lint_setup.tcl").read_text()
    assert "configure_lint_setup -goal lint_rtl" in setup and "check_lint" in setup and "read_sdc" not in setup
    assert not (proj.schemas_dir / "sanity_setup.json").exists()  # (no AI-decided environment)
    assert [(i["id"], i["action"]) for i in eng.by_name["lint"].items(eng)] == [("V1", "waive"), ("V2", "fix_rtl")]
    assert [i["id"] for i in eng.by_name["lint"].pending_handoff(eng)] == ["V2"]
    assert "**OPEN — 1 of 2 violation(s) not waived**" in (proj.root / "reports" / "lint_summary.md").read_text()
    Ops(eng).run_action("sanity_mark", lane="lint", ids="V2", mark="waive", reason="r_a is driven by the testbench force in this revision")
    _runs(proj.root)
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="lint")
    assert _runs(proj.root) == ["lint+waivers"]
    tcl = (proj.root / "build" / "sanity" / "lint_waive.tcl").read_text()
    assert 'waive_lint -add W_V1 -tag W240 -filter {Module == "blk" AND FileName == "blk.sv" AND LineNumber == "1"}' in tcl and tcl.count("waive_lint") == 2
    chk = json.loads((proj.schemas_dir / "lint_check.json").read_text())
    assert chk["verified"] is True and chk["open"] == 0 and chk["ok"] is True


async def test_a_project_without_the_vc_lint_role_runs_lint_with_its_cdc_role(proj, monkeypatch):
    from q3tui.llm import runtime

    _tools(proj.root, lint=[], cdc=[], rdc=[])
    y = proj.root / "q3tui.yaml"
    y.write_text("".join(l for l in y.read_text().splitlines(True) if not l.startswith("    vc_lint:")))  # (a tools config from before the lint lane)
    assert "vc_lint" not in y.read_text()
    monkeypatch.setattr(runtime, "run_stage", ReviewLLM(lambda i: None))
    eng = Engine(Project.open(proj.root))
    await eng.run(yes=True, stop="lint")
    assert {v.name: v.status for v in eng.status()}["lint"] == "done" and _runs(proj.root) == ["lint"]


# -- gca: the constraints on the asic flow's netlist ----------------------------------------------------------------------------------------

GCA = [("CAP_0001", "error", "port 'o_q[1]' has no load"), ("CAP_0001", "error", "port 'o_q[0]' has no load"), ("DRV_0001", "warning", "port 'i_d' has no driving cell")]
FAKE_PT = r"""
import json, re, sys
from pathlib import Path
root, text = Path(%r), Path(sys.argv[1]).read_text()
if (root / "bad_sdc").exists():
    print("Error: unknown command 'set_lod'")
    sys.exit(1)
(root / "gca_runs.log").open("a").write("waivers\n" if "\nsource " in text.split("analyze_design")[1] else "run\n")
m = re.search(r"^source (\S+)$", text.split("analyze_design")[1], re.M)
waived = Path(m.group(1)).read_text().replace("\\", "") if m else ""
left = [v for v in json.loads((root / "gca.json").read_text()) if f'{v[0]} "{v[2]}"' not in waived]
out = "".join(f"  {t}  (1 {sev}s/0 waived)\n  Tag : {t}\n  Description : {msg}\n  Violation : {t}:1\n  port : x\n\n" for t, sev, msg in left)
Path(re.search(r"q3_report (/\S+)", text).group(1)).write_text(out)
"""


def _gca_role(proj, cmd: str) -> None:
    import yaml

    f = proj.root / "q3tui.yaml"
    data = yaml.safe_load(f.read_text())
    data["tools"]["roles"]["gca"] = {"cmd": cmd, "parse": {"error": ["^Error:"], "warning": []}}
    f.write_text(yaml.safe_dump(data))


def _gca(proj, netlist: bool = True):
    """The fake GCA as the project's `gca` role, and the asic flow's result for the RTL as it is."""
    from q3tui.flows.fpga.lib import hints

    fake = proj.root / "fake_pt.py"
    fake.write_text(FAKE_PT % str(proj.root))
    (proj.root / "gca.json").write_text(json.dumps(GCA))
    _gca_role(proj, f"{sys.executable} {fake} {{script}}")
    if netlist:
        (proj.root / "net.v").write_text("module blk(); endmodule\n")
        proj.schemas_dir.mkdir(exist_ok=True)
        (proj.schemas_dir / "asic_synth.json").write_text(json.dumps(
            {"status": "pass", "top": "blk", "netlist": "net.v", "library": ["lib.db"], "macro_libraries": [], "rtl_sha": hints.rtl_sha(proj)}))


async def _lane(proj):
    eng = Engine(Project.open(proj.root), flow=flows.load_flow("sanity", proj.root))
    await eng.run_step(eng.step("gca"))
    read = lambda n: json.loads((proj.schemas_dir / f"gca_{n}.json").read_text())  # noqa: E731
    return eng, eng.step("gca"), read("report"), read("check")


async def test_gca_errors_hold_the_lane_open_warnings_do_not(proj, monkeypatch):
    from q3tui.core.loop import measure

    _gca(proj)
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(
        action="spec", reason="no load in the spec", change="the load of o_q") if i in ("V1", "V2") else dict(action="ask", reason="r", question="q?", options=["a", "b"])))
    eng, step, report, check = await _lane(proj)
    assert len(report["violations"]) == 3 and check["open"] == 2 and check["warnings"] == 1 and measure(proj)[0] == 2
    assert [i["action"] for i in step.pending_handoff(eng)] == ["spec"]  # (the two loads are one group: one request)
    assert "2 of 3" in (proj.reports_dir / "gca_summary.md").read_text()
    d, v = step.pending_handoff(eng)[0], report["violations"][0]
    assert "write no number" in waivers.handoff_text("gca", d, v)[1] and "write no number" not in waivers.handoff_text("cdc", d, v)[1]


async def test_gca_runs_again_with_the_waivers_when_no_error_is_left(proj, monkeypatch):
    _gca(proj)
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(action="waive", reason='net.v:1 not used [x] {y} $z "q"') if i in ("V1", "V2") else dict(
        action="ask", reason="r", question="q?", options=["a", "b"])))
    _eng, _step, _report, check = await _lane(proj)
    assert check["verified"] and check["ok"] and check["open"] == 0 and check["warnings"] == 1
    assert (proj.root / "gca_runs.log").read_text().split() == ["run", "waivers"]
    assert "NO ERROR OPEN" in (proj.reports_dir / "gca_summary.md").read_text()


async def test_gca_without_a_netlist_is_not_run_never_clean_and_asks(proj):
    _gca(proj, netlist=False)
    eng, step, report, check = await _lane(proj)
    assert report["status"] == "not_run" and check["not_run"] and "NOT RUN" in (proj.reports_dir / "gca_summary.md").read_text()
    assert not (proj.root / "gca_runs.log").exists() and eng.state.steps["gca"].status == "done"
    (q,) = step.question_list(eng)
    assert not q["blocking"] and step.open_questions(eng) == 1
    assert step.answer(eng, q["id"], q["options"][1]["label"]) and step.open_questions(eng) == 0
    # (yes: the asic flow runs inside the step, up to its synthesis; what it does not deliver stops the lane)
    ran = []

    async def run_flow(step, ctx, name, stop=None):
        ran.append((name, stop))
        if len(ran) > 1:
            _gca(proj)
            (proj.root / "gca.json").write_text("[]")
        return "gate: asic_port" if len(ran) == 1 else "complete"

    from q3tui.flows.ppa.tasks.handoff import task as handoff

    with pytest.MonkeyPatch.context() as m:
        m.setattr(handoff, "run_flow", run_flow)
        step.answer(eng, q["id"], q["options"][0]["label"])
        with pytest.raises(Exception, match="asic flow waits for your review"):
            await _lane(proj)
        _eng, _step, report, check = await _lane(proj)
    assert ran == [("asic", "asic_synth")] * 2 and report["status"] == "clean" and check["verified"]


async def test_gca_is_not_run_on_a_netlist_of_another_rtl_or_without_the_tool(proj):
    _gca(proj)
    f = proj.root / "src" / "rtl" / "blk.sv"
    f.write_text(f.read_text() + "// changed\n")
    (proj.schemas_dir / "gca_waivers.json").write_text(json.dumps({"rtl": "x", "items": [{"sig": "s", "action": "spec"}]}))
    _eng, step, report, _check = await _lane(proj)
    assert report["needs"] == "netlist"
    assert (await _lane(proj))[1].plan(_eng)["previous"] == [{"sig": "s", "action": "spec"}]  # (the decisions so far are not lost)
    _gca_role(proj, "no_such_tool {script}")
    eng, step, report, _check = await _lane(proj)
    assert report["status"] == "not_run" and "needs" not in report and step.question_list(eng) == []


async def test_an_sdc_the_tool_rejects_fails_the_gca_lane_with_its_message(proj):
    _gca(proj)
    (proj.root / "bad_sdc").touch()
    with pytest.raises(Exception, match="unknown command 'set_lod'"):
        await _lane(proj)


def test_a_lane_that_stopped_running_is_no_improvement_for_the_fix_loop(proj):
    from q3tui.core.loop import _better, lanes_open, not_run

    (proj.schemas_dir / "cdc_check.json").write_text(json.dumps({"open": 2}))
    (proj.schemas_dir / "gca_check.json").write_text(json.dumps({"open": 0, "not_run": "no netlist"}))
    now = lanes_open(proj)
    assert now == {"cdc": 2, "gca": None} and "gca" in not_run(proj)
    assert not _better(now, {"cdc": 2, "gca": 35}) and _better(now, {"cdc": 3, "gca": 35})


def test_the_sdc_takes_the_load_and_transition_the_spec_states():
    from q3tui.flows.fpga.lib import sdc

    text = "All outputs drive an output load of 20 fF. Inputs have an input transition of 0.1 ns.\nmax transition 0.5 ns"
    assert sdc.env_from_spec(text) == {"load_pf": 0.02, "input_transition_ns": 0.1}
    assert sdc.env_from_spec("output load of 0.02 pF\noutput load of 0.05 pF\ninput transition: TBD ns; load the counter in 5 ns") == {}
    for limit in ("maximum load 0.5 pF", "Maximum output load of 0.5 pF", "decoupling load 100 pF", "max input transition of 0.5 ns", "input transition limit 0.5 ns"):
        assert sdc.env_from_spec(limit) == {}  # (a limit or another load is not the environment)
    cfg = sdc.SdcConfig()
    assert len(sdc.take_env(cfg, text)) == 2 and sdc.take_env(cfg, text) == []
    assert "set_load 0.02 [all_outputs]" in sdc._env_tcl(cfg) and "set_input_transition 0.1 [all_inputs]" in sdc._env_tcl(cfg)
    sdc.take_env(cfg, "output load of 0.03 pF")
    assert cfg.env.load_pf == 0.03  # (it follows the spec)
    cfg.env.load_pf = 0.5  # (yours)
    assert sdc.take_env(cfg, "output load of 0.04 pF") == [] and cfg.env.load_pf == 0.5


def test_extra_sdc_lines_of_another_tool_or_of_ports_that_are_gone():
    from q3tui.flows.fpga.lib import sdc

    assert sdc.extra_lines("set_max_delay 10 -datapath_only -from [get_cells a] -to [get_cells b]") is None
    cfg = sdc.SdcConfig(clocks=[sdc.Clock(name="clk", port="clk", period_ns=10)], extra_tcl=[
        "set_input_delay -clock [get_clocks clk] 3 [get_ports {i_a i_b[*] i_c[3]}]", "set_input_delay -clock [get_clocks old] 3 [get_ports i_gone]",
        "set_max_delay 10 -datapath_only -from [get_cells a]"])
    found = sdc.extra_problems(cfg, [{"name": n, "dir": "input"} for n in ("clk", "i_a", "i_b", "i_c")])
    assert len(found) == 2 and found[0].startswith("i_gone, old not in the design") and "Vivado" in found[1]


async def test_a_gca_warning_that_is_an_rtl_bug_is_open(proj, monkeypatch):
    _gca(proj)
    (proj.root / "gca.json").write_text(json.dumps([("DES_0001", "warning", "Register 'r_a' has a clock pin with no clock")]))
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(action="fix_rtl", module="blk", reason="blk.sv:3 clocked by data", change="use i_clk_a")))
    eng, step, _report, check = await _lane(proj)
    assert check["open"] == 1 and check["warnings"] == 0 and len(step.pending_handoff(eng)) == 1


@pytest.mark.parametrize("choice, sent", [("Hand off the warnings", True), ("Keep the result as it is", False)])
async def test_gca_asks_before_it_hands_off_what_is_only_a_warning(proj, monkeypatch, choice, sent):
    _gca(proj)
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(action="spec", reason="not in the spec", change=f"the value for {i}")))
    eng, step, _report, _check = await _lane(proj)
    (q,) = step.question_list(eng)
    assert [o["label"] for o in q["options"]] == ["Hand off the warnings", "Keep the result as it is"] and not q["blocking"]
    assert [i["id"] for i in step.pending_handoff(eng)] == ["V1"]  # (the errors: V1 with its group)
    Ops(eng).run_action("sanity_handoff")  # (without an answer only the errors go)
    queue = lambda: " ".join(Engine(Project.open(proj.root), flow=flows.load_flow("rtl", proj.root)).state.feedback.get("spec", []))  # noqa: E731
    assert "CAP_0001" in queue() and "DRV_0001" not in queue()
    Ops(eng).answer(q["id"], choice)
    assert ("DRV_0001" in queue()) == sent and step.open_questions(eng) == 0 and step.pending_handoff(eng) == []


async def test_a_gca_request_the_spec_answered_becomes_an_sdc_request(proj, monkeypatch):
    _gca(proj)
    (proj.root / "gca.json").write_text(json.dumps([("EXD_0001", "warning", "Input/inout port 'i_a' has no input delay specified.")]))
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(action="spec", reason="TBD", change="state the input delay")))
    eng, step, _report, _check = await _lane(proj)
    first = step.question_list(eng)[0]["id"]
    Ops(eng).answer(first, "Hand off the warnings")
    line = "set_input_delay -max 3 [get_ports i_a]"
    monkeypatch.setattr("q3tui.llm.runtime.run_stage", ReviewLLM(lambda i: dict(action="sdc", reason="spec 17", sdc_request=line)))
    eng, step, _report, _check = await _lane(proj)
    assert step.items(eng)[0]["action"] == "spec"  # (the spec did not change: the decision stands, nothing is asked)
    (proj.root / "spec" / "spec.md").write_text("input delay 3 ns\n")
    eng, step, _report, _check = await _lane(proj)
    assert step.items(eng)[0]["action"] == "sdc"
    (q,) = step.question_list(eng)  # (another fix: asked again, once)
    assert q["id"] != first and line in q["question"]
