"""Where a testbench fix goes, and how a fix that keeps coming back ends (flows/dv/triage.py, flows/dv/plain/tb.py): a tb_bug in the shared tb_top is
`[tb:top]` — a small session on tb_top.sv, the test cases rewritten only when they use what changed; an unattended run makes one wider try instead of
asking; the answers it gives with the defaults do not start the fix rounds over, yours do."""

from __future__ import annotations

import pytest

from q3tui.core.project import Project
from q3tui.flows.dv.plain import gen as tb_gen
from q3tui.flows.dv.plain.plan import TbUnitResult
from q3tui.llm.runtime import StageResult
from q3tui.pipeline.base import StepFailed
from q3tui.pipeline.engine import Engine
from tests import vlsit_fakes
from tests.test_dv_plain import TB_TOP, failing, llm, make_engine, run_all, run_step, tools_dir  # noqa: F401 - fixtures

TOP_WITH_HELPER = TB_TOP.replace("  initial begin", "  task automatic helper();\n    #1;\n  endtask\n  int mon_viol_cnt;\n  initial begin")


@pytest.fixture
def top_change():
    """The tb_top change session: `edit(text) -> text` is what it does to tb_top.sv (it goes before the module's own fake)."""
    state = {"edit": lambda t: t.replace("#1;", "#2;")}

    def handler(fake, stage, emit):
        if stage.name != "tb_top_change":
            return None
        p = next(d for d in stage.write_dirs if d.name == "tb_top.sv")  # (the environment writer: tb_top.sv and src/tb/env/)
        p.write_text(state["edit"](p.read_text()))
        return StageResult("", TbUnitResult(summary="tb_top changed"), 0.0, 1, "s")

    vlsit_fakes.HANDLERS.insert(0, handler)
    yield state
    vlsit_fakes.HANDLERS.remove(handler)


def test_the_interface_of_tb_top_and_what_a_change_touches():
    text = "module tb_top;\n  // task automatic old_one();\n  task automatic helper(input int n);\n  endtask\n  function automatic logic [7:0] f(int a);\n" \
           "  endfunction\n  logic [3:0] a, b = 0;\n  `define CHECK(x) x\nendmodule\n"
    iface = tb_gen.top_interface(text)
    assert set(iface) == {"helper", "f", "a", "b", "`CHECK"}  # (a commented-out task is not there)
    assert tb_gen.interface_changes(text, text.replace("endtask", "  #5;\n  endtask")) == set()  # a body that changed: nothing a test calls
    assert tb_gen.interface_changes(text, text.replace("helper(input int n)", "helper(input int n, input bit q)")) == {"helper"}
    assert tb_gen.interface_changes(text, text.replace("  logic [3:0] a, b = 0;\n", "")) == {"a", "b"}
    assert tb_gen.interface_changes("", text) is None  # (nothing to compare: every test case counts as affected)
    assert {"helper", "`CHECK"} <= tb_gen.identifiers("task automatic tc_001_x();\n  helper(3);\n  `CHECK(1)\nendtask\n")


def test_a_new_component_with_a_local_of_the_same_name_changes_nothing_the_tests_use():
    """rv32iv: the coverage monitor added a function with a local `int i;` — read as the environment's `int i, j;` changed, and 229 tests were
    being rewritten. A routine's locals are not the interface; a name declared again elsewhere is changed only when its old declaration went."""
    top = "module tb_top;\n  int i, j;\n  task automatic helper(input int n);\n    int k;\n  endtask\nendmodule\n"
    mon = "function automatic int cm_cls(input logic [31:0] w);\n  int i;\n  return i;\nendfunction\nint j = 3;\n"
    assert "k" not in tb_gen.top_interface(top) and {"i", "j", "helper"} <= set(tb_gen.top_interface(top))
    assert tb_gen.interface_changes(top, top + mon) == set()
    assert tb_gen.interface_changes(top, top.replace("int i, j;", "int j;") + mon) == {"i", "j"}  # (its declaration did change)


def test_the_locals_of_an_always_block_are_not_what_the_tests_use():
    """rv32iv: the coverage monitor's `always` block got another local `int vd, esb;` — 84 test files have a `vd` of their own, and about 70 of them
    were sent to a writer (~$5.60) for a change none of them can see."""
    top = "module tb_top;\n  int cnt;\n  `define DO(x) begin \\\n    x; \\\n  end\n  `define OPEN begin\nendmodule\n"
    mon = ('int seen = 0;\nalways @(posedge clk) begin : mon\n  int vd, ne;\n  if (a) begin\n    int vd;\n    $display("the end");\n  end\n'
           "  fork\n    begin int q; end\n  join_none\nend\nint after_it;\n")
    assert {"cnt", "seen", "after_it", "`DO"} <= set(tb_gen.top_interface(top + mon)) and not {"vd", "ne", "q"} & set(tb_gen.top_interface(top + mon))
    assert tb_gen.interface_changes(top + mon, top + mon.replace("int vd, ne;", "int vd, esb;")) == set()
    assert tb_gen.interface_changes(top + mon, top + mon.replace("int after_it;", "bit after_it;")) == {"after_it"}
    broken = mon.replace("join_none\nend", "join_none")  # (blocks that do not pair up: nothing is left out, a change is never missed)
    assert {"vd", "after_it"} <= set(tb_gen.top_interface(top + broken))


def test_a_change_request_for_tb_top_is_a_small_session_and_the_test_cases_stay_unless_they_use_what_changed(tmp_path, tools_dir, llm, top_change):
    eng = make_engine(tmp_path, tools_dir)
    run_all(eng)
    top = tmp_path / "src" / "tb" / "tb_top.sv"
    top.write_text(TOP_WITH_HELPER)
    tc1 = next((tmp_path / "src" / "tb" / "tests").glob("tc_001_*.sv"))
    tc1.write_text(tc1.read_text().replace("endtask", "  helper();\nendtask"))  # (TC-001 calls tb_top's helper, TC-002 does not)
    eng.request_change("tb", "[tb:top] make the monitor reset-aware")
    eng = Engine(Project.open(tmp_path))
    n = len(llm.calls)
    run_step(eng, "tb")
    new = [c.name for c in llm.calls[n:]]
    assert new == ["tb_top_change"]  # a body-only change: no full tb_top rewrite, no test case rewritten
    stage = llm.calls[n]
    assert "make the monitor reset-aware" in stage.prompt and "task automatic helper();" in stage.prompt and stage.write_files is None and top in stage.write_dirs
    assert "#2;" in top.read_text()
    # a change that touches what TC-001 uses: TC-001 is rewritten, TC-002 is not
    top_change["edit"] = lambda t: t.replace("task automatic helper();", "task automatic helper(input int n);")
    eng.request_change("tb", "[tb:top] the helper takes a count")
    eng = Engine(Project.open(tmp_path))
    n = len(llm.calls)
    run_step(eng, "tb")
    updated = [f.name for c in llm.calls[n:] if c.name.startswith(("tb_g", "tb_upd")) for f in c.write_files]
    assert [c.name for c in llm.calls[n:]][0] == "tb_top_change" and updated == [tc1.name]  # (updated for it, not written again)
    upd = next(c for c in llm.calls[n:] if c.name.startswith("tb_upd"))
    assert "tb_top changed: helper" in upd.prompt


def test_a_testbench_bug_in_the_shared_top_goes_to_tb_top_not_to_the_test(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, [{"id": "TC-002", "verdict": "tb_bug", "module": "tb_top", "summary": "the APB monitor is not reset-aware",
                                             "request": "ignore APB tracking while the DUT is in reset"}])
    run_step(eng, "simulate")
    assert eng.state.feedback["tb"] == ["[tb:top] From the simulation triage (TC-002): the APB monitor is not reset-aware ignore APB tracking while the DUT is in reset"]
    assert eng.state.step_meta["simulate"]["history"][-1]["key"] == "tb_bug|top|TC-002"


TB_BUG = [{"id": "TC-002", "verdict": "tb_bug", "summary": "the check is wrong", "request": "check b one cycle later"}]


def test_unattended_a_fix_that_keeps_coming_back_gets_one_wider_try_then_the_rounds_end(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, TB_BUG)
    eng.project.cfg.pipeline.auto_answer = True  # (an unattended run)
    for _ in range(2):  # handed over twice, scoped to the test
        run_step(eng, "simulate")
    assert eng.state.feedback["tb"] == ["[tb:TC-002] From the simulation triage (TC-002): the check is wrong check b one cycle later"] * 2
    run_step(eng, "simulate")  # it came back twice: no question, one wider try — tb_top and the test
    wide = eng.state.feedback["tb"][2:]
    assert [f.split("]")[0] for f in wide] == ["[tb:top", "[tb:TC-002"]
    assert all("came back 2 time(s) after its fix (tried: check b one cycle later; check b one cycle later)" in f and "tb_top.sv" in f for f in wide)
    assert not eng.by_name["simulate"].question_list(eng)
    with pytest.raises(StepFailed, match="need your decision on SIM1"):  # the wider try did not do it either: now a question
        run_step(eng, "simulate")
    assert eng.state.step_meta["simulate"]["rounds"] == 4
    assert eng._auto_answer_failure(eng.by_name["simulate"])  # the unattended run answers it with the default …
    with pytest.raises(StepFailed, match="need your decision"):
        run_step(eng, "simulate")
    assert eng.state.step_meta["simulate"]["rounds"] == 5  # … which does not start the rounds over
    with pytest.raises(StepFailed, match="still failing after 5 fix round"):
        run_step(eng, "simulate")
    calls = llm.vlsit_triage_calls
    eng.answer(eng.by_name["simulate"].question_list(eng)[-1]["id"], "check b on the falling edge")  # yours does
    with pytest.raises(StepFailed, match="need your decision"):
        run_step(eng, "simulate")
    assert llm.vlsit_triage_calls == calls + 1 and eng.state.step_meta["simulate"]["rounds"] == 1


def test_attended_a_fix_that_keeps_coming_back_is_still_a_question(tmp_path, tools_dir, llm):
    eng = failing(tmp_path, tools_dir, llm, TB_BUG)
    for _ in range(2):
        run_step(eng, "simulate")
    with pytest.raises(StepFailed, match="need your decision on SIM1"):
        run_step(eng, "simulate")
    assert len(eng.state.feedback["tb"]) == 2


def test_an_rtl_hand_off_names_the_other_modules_handed_the_same_failing_tests():
    """rv32iv: one triage handed the extra DMEM stall to m_soc_bus, the next to m_lsu; both requests waited in the rtl flow."""
    from q3tui.flows.dv.triage import same_failures_elsewhere
    pending = ["[rtl:m_soc_bus] From the simulation of the testbench (TC-002, TC-031, TC-118): every DMEM access stalls a cycle",
               "[rtl:m_soc_csr] From the simulation of the testbench (TC-037): PREADY", "[rtl:m_lsu] TC-118 (and TC-002) extra stall"]
    note = same_failures_elsewhere("m_lsu", "TC-118 (and TC-002, TC-056) extra stall", pending)
    assert "m_soc_bus (TC-002, TC-118)" in note and "m_soc_csr" not in note and "m_lsu (" not in note
    assert same_failures_elsewhere("m_soc_csr", "TC-037 PREADY", pending) == ""


def test_a_testbench_fix_reaches_every_test_its_verdict_names_in_the_triages_shorthand():
    """rv32iv: a fix was scoped only when the verdict's id was exactly one test's; "TC-005, TC-063" and "TC-064 c1" were dropped without a word."""
    from q3tui.flows.dv.triage import named_tests
    known = {f"TC-{n:03d}" for n in (5, 12, 49, 50, 51, 63, 64, 107, 108, 150, 193, 194, 195, 196, 197, 198, 200, 224)}
    assert named_tests("TC-005, TC-063 (prog_builder immediate does not fit 12 bits)", known) == ["TC-005", "TC-063"]
    assert named_tests("TC-064 c1", known) == ["TC-064"]
    assert named_tests("TC-107, TC-108, TC-150 (fetch address changes while vector stall, 200 ns)", known) == ["TC-107", "TC-108", "TC-150"]
    assert named_tests("MNIST system tests (TC-049, 050, 051, 193-198, 224)", known) == ["TC-049", "TC-050", "TC-051", *[f"TC-{n}" for n in range(193, 199)], "TC-224"]
    assert named_tests("mc_wait_halt latency", known) == [] and named_tests("TC-052", known) == []


def test_the_triage_is_told_its_answered_questions_so_it_does_not_ask_them_again(tmp_path):
    """rv32iv: SIM16 was answered while the run went on (its answer goes to the spec first); the next triage of the run asked it again as SIM17."""
    import json
    from types import SimpleNamespace
    from q3tui.flows.dv.triage import _decided_block

    ans = tmp_path / "simulate.answers.json"
    ans.write_text(json.dumps({"SIM16": "unspecified: remove it from TC-178 c2b"}))
    step = SimpleNamespace(_q_paths=lambda e: (tmp_path / "q.json", ans, tmp_path / "q.md"),
                           questions_list=lambda e: [SimpleNamespace(id="SIM16", question="Does a send=0 write cancel a pending send?"),
                                                     SimpleNamespace(id="SIM17", question="open one")])
    block = _decided_block(step, None)
    assert block[0].startswith("## Your earlier questions") and "SIM16: Does a send=0 write cancel a pending send? → unspecified" in block[1]
    assert not any("SIM17" in x for x in block)
    ans.write_text("{}")
    assert _decided_block(step, None) == []
