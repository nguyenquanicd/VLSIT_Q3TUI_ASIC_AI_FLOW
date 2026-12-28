"""The dv flow's TUI panels (flows/dv/panels.py): the testplan, tb and simulate steps' tables over the files they wrote."""

from __future__ import annotations

import json

import pytest
from textual.widgets import DataTable

from q3tui.core.project import Project
from q3tui.tui.app import Q3TUIApp
from q3tui.tui.vlsit_panels import DataTab


@pytest.fixture
def proj(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    (tmp_path / "schemas").mkdir()
    contract = {"requirements": [{"req_id": "REQ-001", "category": "functional", "text": "reset clears the counter", "status": "planned", "test_ids": ["TC-001"]},
                                 {"req_id": "REQ-002", "category": "functional", "text": "count up on enable", "status": "open", "test_ids": []},
                                 {"req_id": "REQ-003", "category": "structural", "text": "ports are fixed", "status": "not_observable", "test_ids": []}],
                "tests": [{"tc_id": "TC-001", "name": "reset", "description": "reset clears it", "kind": "smoke", "milestone": "v0_1", "requirement_ids": ["REQ-001"]},
                          {"tc_id": "TC-002", "name": "count", "description": "counts", "kind": "directed", "milestone": "later", "requirement_ids": [], "conditional_param": "PR_EN"}]}
    integ = {"conformance": {"findings": [{"id": "CONF-001", "severity": "error", "code": "port_missing", "text": "o_done is not in the RTL"}]}}
    worklist = {"summary": {"open": 1}, "items": [{"id": "SBR-001", "kind": "scoreboard", "file": "scoreboard/dut_scoreboard.svh", "line": 12, "owner": "agent", "open": True},
                                                  {"id": "seq.smoke", "kind": "sequence", "file": "sequences/s.svh", "line": 3, "owner": "agent", "open": False}]}
    evidence = {"entries": [{"id": "run-001", "kind": "run", "name": "dut_smoke_test", "status": "PASS", "uvm_error": 0, "uvm_fatal": 0, "log": "build/sim/r1.log"},
                            {"id": "run-002", "kind": "run", "name": "dut_tc_002_test", "status": "FAIL", "uvm_error": 2, "uvm_fatal": 0, "log": "build/sim/r2.log", "note": "UVM_ERROR=2"}]}
    for name, data in (("verification_contract.json", contract), ("dut_integration.json", integ), ("dv_worklist.json", worklist),
                       ("dv_evidence.json", evidence)):
        (tmp_path / "schemas" / name).write_text(json.dumps(data))
    return Project.open(tmp_path)


def _rows(tab) -> dict[str, list[str]]:
    t = tab.query_one(DataTable)
    return {t.coordinate_to_cell_key((i, 0)).row_key.value: [str(t.get_cell_at((i, c))) for c in range(len(t.columns))] for i in range(t.row_count)}


def _tabs(app, step: str) -> dict:
    app._select_step(step)
    panel = app._panel(step)
    tabs = {w.tab.id: w for w in panel.query(DataTab)}
    for w in tabs.values():
        w.refresh_view()
    return tabs


async def test_the_testplan_step_has_the_tests_and_the_requirements(proj):
    from q3tui.flows.dv import panels

    app = Q3TUIApp(proj)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tabs = _tabs(app, "testplan")
        await pilot.pause()
        assert set(tabs) == {"tests", "reqs"}  # (the open issues are the standard Questions tab)
        tests = _rows(tabs["tests"])
        assert tests["TC-001"][:2] + tests["TC-001"][3:6] == ["TC-001", "", "reset", "smoke · v0_1", "1"] and tests["TC-002"][5] == "0"
        reqs = _rows(tabs["reqs"])
        assert reqs["REQ-001"][2:4] == ["planned", "TC-001"] and reqs["REQ-002"][2:4] == ["open", "–"] and reqs["REQ-003"][2] == "not_observable"
        assert panels._req_urgent(app) == 1  # one requirement waits for an answer


async def test_the_tb_step_has_the_open_regions_and_the_conformance(proj):
    from q3tui.flows.dv import panels

    app = Q3TUIApp(proj)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tabs = _tabs(app, "tb")
        await pilot.pause()
        assert set(tabs) == {"cases", "worklist", "conformance"}  # (cases: the plain testbench's; empty here)
        assert _rows(tabs["worklist"])["SBR-001"][2] == "agent" and _rows(tabs["conformance"])["CONF-001"][2] == "port_missing"
        assert panels._item_urgent(app) == 1 and panels._finding_urgent(app) == 1  # one region still open, one finding with severity error


async def test_the_simulate_step_has_the_evidence(proj):
    from q3tui.flows.dv import panels

    app = Q3TUIApp(proj)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tabs = _tabs(app, "simulate")
        await pilot.pause()
        assert set(tabs) == {"tests", "evidence", "triage", "handoffs", "coverage"}
        ev = _rows(tabs["evidence"])
        assert ev["run-001"][3] == "PASS" and ev["run-002"][3] == "FAIL" and ev["run-002"][4] == "2/0"
        assert panels._evidence_urgent(app) == 1  # a run that failed


async def test_the_tables_are_empty_before_the_steps_ran(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    app = Q3TUIApp(Project.open(tmp_path))
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        for step in ("testplan", "tb", "simulate"):
            for tab in _tabs(app, step).values():
                assert tab.query_one(DataTable).row_count == 0


# -- the plain testbench: the same tabs read the test plan and the plan with its compile result -----------------------------------------------------------

@pytest.fixture
def plain(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    (tmp_path / "schemas").mkdir()
    spec = {"requirements": [{"req_id": "REQ-001", "category": "functional", "text": "reset clears the counter"},
                             {"req_id": "REQ-002", "category": "functional", "text": "count up on enable"},
                             {"req_id": "REQ-003", "category": "structural", "text": "ports are fixed", "sva_hint": "static"},
                             {"req_id": "REQ-004", "category": "coding", "text": "one module per file"}]}
    planned = {"test_cases": [{"tc_id": "TC-001", "name": "reset", "description": "reset clears it", "req_ids": ["REQ-001"], "selected": True},
                              {"tc_id": "TC-002", "name": "count", "description": "counts", "req_ids": [], "selected": True, "conditional_param": "PR_EN"}],
               "excluded": [{"req_id": "REQ-004", "reason": "a lint rule"}]}
    result = {"test_cases": [{"tc_id": "TC-001", "name": "reset", "description": "reset clears it", "req_ids": ["REQ-001"], "selected": True,
                              "file": "src/tb/tests/tc_001_reset.sv", "compile_status": "pass"},
                             {"tc_id": "TC-002", "name": "count", "description": "counts", "req_ids": [], "selected": True, "compile_status": "fail"}]}
    for name, data in (("structured_spec.json", spec), ("test_plan.json", planned), ("selected_testplan.json", result)):
        (tmp_path / "schemas" / name).write_text(json.dumps(data))
    return Project.open(tmp_path)


async def test_the_plain_testbench_has_its_plan_its_coverage_and_its_compile_result(plain):
    from q3tui.flows.dv import panels

    app = Q3TUIApp(plain)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        plan = _tabs(app, "testplan")
        await pilot.pause()
        tests = _rows(plan["tests"])
        assert tests["TC-001"][:6] == ["TC-001", "", "–", "reset", "–", "1"] and tests["TC-002"][5] == "0"  # (no review: not streamed; – : not run yet)
        reqs = _rows(plan["reqs"])
        assert reqs["REQ-001"][2:4] == ["planned", "TC-001"] and reqs["REQ-002"][2:4] == ["open", "–"] and reqs["REQ-003"][2] == "not_observable"  # (static: not simulated)
        assert reqs["REQ-004"][2] == "excluded" and "a lint rule" in panels._req_detail(app, "REQ-004")  # (the planner's: no simulation can check it, and why)
        assert panels._req_urgent(app) == 1  # one requirement a simulation can check has no test case
        tb = _tabs(app, "tb")
        await pilot.pause()
        cases = _rows(tb["cases"])
        assert cases["TC-001"][:3] == ["TC-001", "reset", "1"] and cases["TC-001"][4] != cases["TC-002"][4]  # (passes vs fails to compile)
        assert panels._case_hint(app) == 1


async def test_the_simulate_step_lists_every_test_with_its_status_while_the_tests_run(plain):
    import os
    import time

    from q3tui.flows.dv import panels

    (plain.root / "schemas" / "selected_testplan.json").write_text(json.dumps({"test_cases": [
        {"tc_id": f"TC-00{i}", "name": f"t{i}", "req_ids": [], "selected": True} for i in range(1, 5)]}))
    live = {"pid": os.getpid(), "ended": None, "jobs": 1, "order": ["TC-001", "TC-002", "TC-003"], "tests": [
        {"tc_id": "TC-001", "name": "t1", "status": "PASS", "duration_s": 75.0, "last": "FAIL", "log": "build/sim/tb/run_TC-001.log", "est_s": 70.0},
        {"tc_id": "TC-002", "name": "t2", "status": "RUNNING", "t0": time.time() - 30, "last": "PASS", "est_s": 90.0},
        {"tc_id": "TC-003", "name": "t3", "status": "PENDING", "last": None, "est_s": 120.0}]}
    (plain.root / "schemas" / "dv_test_results.json").write_text(json.dumps(live))
    app = Q3TUIApp(plain)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tabs = _tabs(app, "simulate")
        await pilot.pause()
        assert list(tabs)[0] == "tests"
        rows = _rows(tabs["tests"])
        assert rows["TC-001"][2:6] == ["PASS", "1:15", "1:10", "FAIL"] and rows["TC-002"][2] == "RUNNING" and rows["TC-002"][3].startswith("0:3")
        assert rows["TC-002"][4] == "1:30" and rows["TC-003"][2] == "PENDING" and rows["TC-004"][2] == "–"     # (TC-004: in the plan, not in this run)
        # time left: TC-002 has 1 min to go, then TC-003 2 min, on the one slot
        assert panels._run_summary(app) == "4 tests: 1 PASS · 1 RUNNING · 1 PENDING · 1 not run yet · ≈ 3 min left" and panels._run_urgent(app) == 0
        assert "run_TC-001.log" in panels._run_detail(app, "TC-001") and "estimate: 1:30" in panels._run_detail(app, "TC-002")
    (plain.root / "schemas" / "dv_test_results.json").write_text(json.dumps({**live, "pid": 2 ** 22 + 12345}))  # (the run's process is gone: killed)
    app = Q3TUIApp(plain)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        rows = _rows(_tabs(app, "simulate")["tests"])
        await pilot.pause()
        # (not run: grey, with the result before — no new result is not a failure, so not counted as urgent)
        assert rows["TC-002"][2].startswith("NOT_RUN") and rows["TC-003"][2].startswith("NOT_RUN") and panels._run_urgent(app) == 0


async def test_a_panel_that_cannot_be_built_gets_the_plain_one_and_the_tui_stays_up(plain, monkeypatch):
    from q3tui.tui import vlsit_panels
    from q3tui.tui.panels import DefaultPanel

    real = vlsit_panels.TabSpec

    def old_tabspec(*a, summary=None, **kw):  # (a TUI session that imported vlsit_panels before TabSpec had `summary`, reading a newer panels.py)
        if summary is not None:
            raise TypeError("TabSpec.__init__() got an unexpected keyword argument 'summary'")
        return real(*a, **kw)

    monkeypatch.setattr(vlsit_panels, "TabSpec", old_tabspec)
    app = Q3TUIApp(plain)
    said = []
    monkeypatch.setattr(app, "notify", lambda msg, **kw: said.append(msg))
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        assert type(app._panel("simulate")) is DefaultPanel and type(app._panel("tb")) is not DefaultPanel
        assert len(said) == 1 and "simulate: TypeError" in said[0] and "restart the TUI" in said[0]


async def test_the_simulate_step_shows_the_verdicts(plain):
    from q3tui.flows.dv import panels

    (plain.root / "schemas" / "dv_triage.json").write_text(json.dumps({"round": 1, "verdicts": [
        {"id": "TC-019", "verdict": "tb_bug", "summary": "the check says X while printing 0", "request": "fix the check"},
        {"id": "TC-020", "verdict": "rtl_bug", "module": "m_core", "summary": "o_done is late", "request": "assert o_done in the same cycle"}]}))
    app = Q3TUIApp(plain)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tabs = _tabs(app, "simulate")
        await pilot.pause()
        assert set(tabs) == {"tests", "evidence", "triage", "handoffs", "coverage"}
        rows = _rows(tabs["triage"])
        assert rows["TC-019"][1:3] == ["tb_bug", "→ tb"] and rows["TC-020"][1:4] == ["rtl_bug", "→ rtl flow", "m_core"]
        assert panels._verdict_urgent(app) == 1  # the RTL bug waits for the rtl flow


async def test_the_plan_tests_fold_by_group(tmp_path):
    """A plain plan with groups: one header row per group, folded at first; enter unfolds it (the cursor stays on the header), space on a
    test folds its group again, `]` unfolds all; the header's detail is the group's summary."""
    from q3tui.tui.vlsit_panels import GROUP_KEY

    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    (tmp_path / "schemas").mkdir()
    plan = {"groups": [{"name": "alu", "title": "the ALU", "req_ids": ["REQ-001"], "not_applicable": [{"function": "add", "kind": "error", "reason": "none in spec"}]},
                       {"name": "bus", "title": "the bus", "req_ids": ["REQ-002"]}],
            "test_cases": [{"tc_id": "TC-001", "name": "add", "group": "alu", "req_ids": ["REQ-001"],
                            "rows": [{"id": "c1", "function": "add", "kind": "normal"}, {"id": "c2", "function": "add", "kind": "boundary"}]},
                           {"tc_id": "TC-002", "name": "add_rand", "group": "alu", "req_ids": ["REQ-001"], "random": {"domain": "ops", "oracle": "model", "count": 100}},
                           {"tc_id": "TC-003", "name": "rd", "group": "bus", "req_ids": ["REQ-002"]}],
            "matrix": [{"group": "alu", "cells": [{"function": "add", "kind": "normal", "status": "covered"}, {"function": "add", "kind": "reset", "status": "missing"}]}]}
    (tmp_path / "schemas" / "test_plan.json").write_text(json.dumps(plan))
    app = Q3TUIApp(Project.open(tmp_path))
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tab = _tabs(app, "testplan")["tests"]
        await pilot.pause()
        assert list(_rows(tab)) == [GROUP_KEY + "alu", GROUP_KEY + "bus"]  # (folded at first)
        assert _rows(tab)[GROUP_KEY + "alu"][:2] == ["▸ alu", "2 row(s)"]
        table = tab.query_one(DataTable)
        table.focus()
        table.move_cursor(row=0)
        await pilot.pause()
        md = tab.tab.group_detail(app, "alu")
        assert "tests: 2 · cases: 2 · random: 1" in md and "missing: add / reset" in md and "none in spec" in md
        await pilot.press("enter")
        await pilot.pause()
        rows = _rows(tab)
        assert list(rows) == [GROUP_KEY + "alu", "TC-001", "TC-002", GROUP_KEY + "bus"] and table.cursor_row == 0
        assert rows["TC-001"][4] == "– · 2 case(s)" and rows["TC-002"][4] == "– · random"
        table.move_cursor(row=1)
        await pilot.press("space")
        await pilot.pause()
        assert list(_rows(tab)) == [GROUP_KEY + "alu", GROUP_KEY + "bus"] and table.cursor_row == 0
        await pilot.press("right_square_bracket")
        await pilot.pause()
        assert list(_rows(tab)) == [GROUP_KEY + "alu", "TC-001", "TC-002", GROUP_KEY + "bus", "TC-003"]
        tab.refresh_view()  # (a refresh keeps what is folded)
        assert len(_rows(tab)) == 5


async def test_a_streamed_plans_tests_are_reviewed_with_keys_on_the_tests_tab(tmp_path):
    """tb.stream: the Tests tab shows your review of each test; a approves, A approves the group's tests not reviewed yet, b sends one back with
    a comment (the planner reworks it), d drops one."""
    from textual.widgets import TextArea

    from q3tui.flows.dv.plain import review
    from q3tui.tui.screens import TextPromptScreen
    from q3tui.tui.vlsit_panels import GROUP_KEY

    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\ntb: {stream: true}\n")
    (tmp_path / "schemas").mkdir()
    plan = {"groups": [{"name": "alu", "title": "the ALU", "req_ids": ["REQ-001"]}, {"name": "bus", "title": "", "req_ids": ["REQ-002"]}],
            "test_cases": [{"tc_id": "TC-001", "name": "add", "group": "alu", "req_ids": ["REQ-001"], "description": "adds"},
                           {"tc_id": "TC-002", "name": "sub", "group": "alu", "req_ids": ["REQ-001"], "description": "subtracts"},
                           {"tc_id": "TC-003", "name": "rd", "group": "bus", "req_ids": ["REQ-002"], "description": "reads"},
                           {"tc_id": "TC-004", "name": "wr", "group": "bus", "req_ids": ["REQ-002"], "description": "writes"}]}
    (tmp_path / "schemas" / "test_plan.json").write_text(json.dumps(plan))
    proj = Project.open(tmp_path)
    app = Q3TUIApp(proj)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tab = _tabs(app, "testplan")["tests"]
        table = tab.query_one(DataTable)
        table.focus()
        await pilot.press("right_square_bracket")
        await pilot.pause()
        keys = list(_rows(tab))
        assert keys == [GROUP_KEY + "alu", "TC-001", "TC-002", GROUP_KEY + "bus", "TC-003", "TC-004"]
        assert _rows(tab)["TC-001"][1] == "new"
        table.move_cursor(row=keys.index("TC-003"))
        await pilot.press("a")
        await pilot.pause()
        table.move_cursor(row=keys.index(GROUP_KEY + "alu"))
        await pilot.press("A")
        await pilot.pause()
        table.move_cursor(row=keys.index("TC-004"))
        await pilot.press("b")
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, TextPromptScreen)
        screen.query_one(TextArea).text = "write the last address too"
        await pilot.press("ctrl+s")
        await pilot.pause()
        e = review.load(proj)
        assert {k: v["decision"] for k, v in e.items()} == {"TC-001": "approved", "TC-002": "approved", "TC-003": "approved", "TC-004": "sent_back"}
        assert e["TC-004"]["comment"] == "write the last address too"
        tab.refresh_view()
        assert _rows(tab)["TC-004"][1] == "sent back" and _rows(tab)["TC-001"][1] == "approved"


async def test_ctrl_a_approves_every_test_waiting_for_review_but_not_one_you_sent_back(tmp_path):
    from q3tui.flows.dv.plain import review

    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\ntb: {stream: true}\n")
    (tmp_path / "schemas").mkdir()
    plan = {"groups": [{"name": "alu", "title": "", "req_ids": ["REQ-001"]}, {"name": "bus", "title": "", "req_ids": ["REQ-002"]}],
            "test_cases": [{"tc_id": f"TC-00{k}", "name": f"t{k}", "group": "alu" if k < 3 else "bus", "req_ids": ["REQ-001"], "description": "x"}
                           for k in (1, 2, 3)]}
    (tmp_path / "schemas" / "test_plan.json").write_text(json.dumps(plan))
    proj = Project.open(tmp_path)
    app = Q3TUIApp(proj)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        app.ops.send_back_test("TC-003", "check the reset value")
        tab = _tabs(app, "testplan")["tests"]
        tab.query_one(DataTable).focus()
        await pilot.press("ctrl+a")
        await pilot.pause()
        e = review.load(proj)
        assert {k: v["decision"] for k, v in e.items()} == {"TC-001": "approved", "TC-002": "approved", "TC-003": "sent_back"}


async def test_the_simulate_step_shows_the_functional_coverage_by_group_with_its_holes(plain):
    from q3tui.flows.dv import panels
    from q3tui.flows.dv.plain import coverage as fcov
    from q3tui.tui.vlsit_panels import GROUP_KEY

    model = {"groups": [{"name": "wr", "sample_at": "each accepted write", "req_ids": ["REQ-001"], "points": [
        {"name": "cp_len", "what": "burst length", "width": 4, "bins": [{"name": "one", "values": "0"}, {"name": "mid", "values": "[1:14]"},
                                                                         {"name": "max", "values": "15"}]}]},
        {"name": "rd", "sample_at": "each read", "points": [{"name": "cp_a", "what": "addr", "width": 1, "bins": [{"name": "z", "values": "0"}]}]}]}
    (plain.root / "schemas" / fcov.MODEL).write_text(json.dumps(model))
    (plain.root / "schemas" / fcov.RESULTS).write_text(json.dumps({"tests": {"TC-001": {"sim": {"wr": 33.3333}, "bins": {"wr.cp_len": {"one": 3}}}}}))
    app = Q3TUIApp(plain)
    async with app.run_test(size=(170, 50)) as pilot:
        await pilot.pause()
        tab = _tabs(app, "simulate")["coverage"]
        await pilot.pause()
        rows = _rows(tab)
        assert list(rows) == [GROUP_KEY + "wr", GROUP_KEY + "rd"]  # (folded by covergroup)
        assert "33.33%" in rows[GROUP_KEY + "wr"][-1] and "never sampled" in rows[GROUP_KEY + "rd"][-1]
        assert panels._fcov_summary(app) == "functional coverage 16.67% (goal 100%) · below: 2 group(s)" and panels._fcov_urgent(app) == 2
        assert "**Holes**: cp_len (1/3 hit): mid = {[1:14]}, max = {15}" in tab.tab.group_detail(app, "wr")
        d = tab.tab.detail(app, "wr.cp_len")
        assert "1/3 bins hit" in d and "`one` 3" in d and "Holes: `mid`, `max`" in d and "burst length" in d
        r = {k: v for k, v in zip(["name", "kind", "hit", "pct", "holes"], [x for x in panels._covitem_rows(app)[0][1:]])}
        assert (r["name"], r["kind"], r["hit"], str(r["pct"]), r["holes"]) == ("cp_len", "point", "1/3", "33.33%", "mid, max")


async def test_you_accept_a_sign_off_finding_with_a_reason_and_take_it_back(tmp_path):
    from textual.widgets import TextArea

    from q3tui.flows.dv.plain import accept
    from q3tui.tui.screens import TextPromptScreen

    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: dv}\n")
    (tmp_path / "schemas").mkdir()
    row = {"id": "ab12cd34", "text": "TC-001: mandatory testbench review: weak check", "tc_id": "TC-001", "subject": "s"}
    (tmp_path / "schemas" / "dv_verification_report.json").write_text(json.dumps(
        {"signoff_blockers": [row["text"], "TC-002: stale simulation inputs"], "signoff_acceptable": [row], "signoff_accepted": []}))
    proj = Project.open(tmp_path)
    app = Q3TUIApp(proj)
    async with app.run_test(size=(180, 50)) as pilot:
        await pilot.pause()
        tab = _tabs(app, "signoff")["blockers"]
        assert _rows(tab)["ab12cd34"][1] == "yours to judge" and _rows(tab)["TC-002: stale simulation inputs"][1] == "fix / run again"
        table = tab.query_one(DataTable)
        table.move_cursor(row=1)
        tab.action_accept()
        await pilot.pause()
        assert not isinstance(app.screen, TextPromptScreen)  # (evidence: nothing to accept)
        table.move_cursor(row=0)
        tab.action_accept()
        await pilot.pause()
        assert isinstance(app.screen, TextPromptScreen)
        app.screen.query_one(TextArea).text = "the spec allows it"
        await pilot.press("ctrl+s")
        await pilot.pause()
        assert accept.load(proj)["ab12cd34"]["reason"] == "the spec allows it"
        tab.refresh_view()
        assert _rows(tab)["ab12cd34"][1] == "accepted (run signoff)"
        tab.action_withdraw()
        assert accept.load(proj) == {}
