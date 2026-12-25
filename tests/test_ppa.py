"""The PPA flow: targets → baseline → proposals → apply → verify, with a fake LLM, a fake Design Compiler result and fake owner flows."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from q3tui import flows
from q3tui.core.project import Project
from q3tui.flows.fpga.lib import hints
from q3tui.flows.ppa.lib import knowledge, metrics
from q3tui.flows.ppa.lib.models import Analysis, Proposal, Requirements, Suggestions
from q3tui.flows.ppa.ppa_propose.step import chosen
from q3tui.flows.ppa.ppa_target.step import parse_targets
from q3tui.flows.ppa.tasks.check_function import task as check_function
from q3tui.flows.ppa.tasks.handoff import task as handoff
from q3tui.flows.ppa.tasks.suggest import task as suggest
from q3tui.flows.ppa.tasks.trace_spec import task as trace_spec
from q3tui.llm.runtime import StageResult
from q3tui.pipeline.engine import Engine

RTL = "module blk (input wire i_clk, output logic o_r);\n  assign o_r = i_clk;\nendmodule\n"
SPEC = "# blk\n\n## Performance, Power, and Area\n\n| PPA-001 | frequency | at least 200 MHz | hard |\n"
REQ = {"id": "PPA-001", "text": "200 MHz", "metric": "fmax_mhz", "op": ">=", "limit": 200, "unit": "MHz", "hard": True, "document": "spec/spec.md",
       "quote": "| PPA-001 | frequency | at least 200 MHz | hard |"}


def prop(title="Late signal", methods=("late-arriving",), target="rtl", module="blk", fmax=(20, 35), **kw) -> dict:
    return {"title": title, "methods": list(methods), "target": target, "module": module, "change": "c", "why": "src/rtl/blk.sv:2",
            "effects": [{"metric": "fmax_mhz", "low_pct": fmax[0], "high_pct": fmax[1]}], **kw}


class LLM:
    def __init__(self):
        self.calls, self.reqs, self.props = [], [REQ], [[prop(), prop("Isolate", ("operand-isolation",))]]

    async def __call__(self, stage, cfg, emit):
        self.calls.append(stage)
        if stage.output_model is Requirements:
            out = Requirements(requirements=self.reqs)
        elif stage.output_model is Analysis:
            out = Analysis(summary="s", findings=[
                {"metric": "performance", "module": "blk", "file": "src/rtl/blk.sv", "line": 2, "issue": "deep", "evidence": "12 levels"},
                {"metric": "area", "module": "blk", "file": "src/rtl/blk.sv", "line": 999, "issue": "invented", "evidence": "-"}])
        else:
            assert stage.output_model is Suggestions
            out = Suggestions(summary="d", proposals=self.props.pop(0) if len(self.props) > 1 else self.props[0], recommended=[1], lessons=["the path moved"])
        return StageResult("ok", out, 0.0, 1, "s")


@pytest.fixture
def llm(monkeypatch):
    from q3tui.llm import runtime
    fake = LLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    return fake


@pytest.fixture
def proj(tmp_path):
    for d in ("src/rtl", "schemas", "spec"):
        (tmp_path / d).mkdir(parents=True)
    (tmp_path / "src/rtl/blk.sv").write_text(RTL)
    (tmp_path / "src/rtl/filelist.f").write_text("src/rtl/blk.sv\n")
    (tmp_path / "schemas/structured_spec.json").write_text(json.dumps({"metadata": {"top_module": "blk"}}))
    (tmp_path / "spec/spec.md").write_text(SPEC)
    (tmp_path / "q3tui.yaml").write_text("pipeline:\n  flow: ppa\n")
    return Project.open(tmp_path)


class World:
    """The flows the PPA flow hands work to: the rtl flow edits the RTL, dv passes, Design Compiler's numbers come from `numbers`."""

    def __init__(self, project, numbers):
        self.project, self.numbers, self.runs, self.failing = project, list(numbers), [], []

    def synth(self):
        fmax, area, power = self.numbers.pop(0)
        (self.project.schemas_dir / "asic_synth.json").write_text(json.dumps({
            "status": "pass", "rtl_sha": hints.rtl_sha(self.project), "area": {"total_um2": area, "cells": 10}, "library": ["l.db"],
            "timing": {"fmax_mhz": fmax, "slack_ns": 0.1}, "power": {"total_uw": power}, "clocks": [{"name": "i_clk", "freq_mhz": 200.0}]}))

    async def run_flow(self, step, ctx, name, stop=None):
        self.runs.append(name)
        if name == "rtl":
            eng = step.other(ctx, "rtl")
            asked = eng.state.feedback.pop("rtl", [])
            assert asked
            eng.save()
            handoff._pull_requests(ctx.engine)
            f = self.project.rtl_dir / "blk.sv"
            f.write_text(f.read_text() + f"// change {len(self.runs)}\n")
        elif name == "asic":
            self.synth()
        return "complete"


@pytest.fixture
def world(proj, monkeypatch):
    def make(*numbers):
        w = World(proj, numbers)
        monkeypatch.setattr(handoff, "run_flow", w.run_flow)

        async def dv(step, ctx, run_here, before):
            w.runs.append("dv")
            return {"status": "fail", "failing": w.failing, "note": "1 test(s) fail that passed before"} if w.failing else {"status": "pass", "note": "3 of 3 tests pass"}

        monkeypatch.setattr(check_function, "dv", dv)

        async def fm(step, ctx, before):
            assert (before / "blk.sv").is_file()
            return {"status": "equivalent"}

        monkeypatch.setattr(check_function, "formality", fm)

        async def lec(step, ctx, run_here):
            w.runs.append("lec")
            return {"status": "equivalent"}

        monkeypatch.setattr(check_function, "netlist", lec)
        monkeypatch.setattr("q3tui.flows.ppa.tasks.check_synth.task.run", lambda step, ctx: None if step.synth_current(ctx.engine) else "none yet")
        return w
    return make


def asked(eng) -> list[dict]:
    return [q for q in eng.questions() if q["status"] == "open"]


async def drive(proj, answers: dict[str, list[str]], rounds=20) -> Engine:
    """Run as a person does: answer the open question by its id's prefix (the last answer repeats), run again, until nothing is open."""
    eng = Engine(proj)
    for _ in range(rounds):
        await eng.run()
        qs = asked(eng)
        if not qs:
            return eng
        assert len(qs) == 1, [q["id"] for q in qs]
        prefix = re.sub(r"\d+$", "", qs[0]["id"])
        if prefix not in answers:
            return eng
        a = answers[prefix]
        eng.answer(qs[0]["id"], a.pop(0) if len(a) > 1 else a[0])
    raise AssertionError("no end")


def data(proj, name):
    return json.loads((proj.schemas_dir / name).read_text())


A = {"PPAMODE": ["A: reach the spec"], "PPASYN": ["Run the asic flow now"], "PPASEND": ["Send and run here"]}


# -- pieces -------------------------------------------------------------------------------------------------------------------------------


def test_the_flow_and_its_tasks():
    steps = flows.build_steps(flows.load_flow("ppa"))
    assert [s.name for s in steps] == ["ppa_target", "ppa_baseline", "ppa_propose", "ppa_apply", "ppa_verify"]
    folder = Path(flows.__file__).parent / "ppa" / "tasks"
    used = {t[0] for s in steps for t in s.tasks}
    assert used == {f.parent.name for f in folder.glob("*/task.py")}  # every task is used, every used task is in the common folder


def test_knowledge_markdown_index_and_html_have_the_same_methods():
    ids = set(knowledge.methods())
    assert len(ids) == 33 and ids == set(re.findall(r"^\| `([\w-]+)` \| \w+ \| \w+ \|", knowledge.INDEX.read_text(), re.M))
    html = knowledge.HTML.read_text()
    assert ids == set(re.findall(r'<section id="([\w-]+)">', html))
    assert '<html lang="en">' in html and 'data-l="vi"' in html


def test_units_and_typed_targets():
    assert metrics.canonical("fmax_mhz", 1.2, "GHz") == 1200 and metrics.canonical("power_uw", 3, "mW") == 3000 and metrics.canonical("area_um2", 1, "MHz") is None
    t = parse_targets("fmax >= 200 MHz, area <= 850 um2, power<=0.06mW")
    assert [(x["metric"], x["op"], x["limit"]) for x in t] == [("fmax_mhz", ">=", 200), ("area_um2", "<=", 850), ("power_uw", "<=", 60)]
    assert parse_targets("as fast as possible") == []


def test_a_requirement_the_spec_does_not_state_is_dropped():
    reqs = Requirements(requirements=[REQ, {**REQ, "id": "PPA-009", "quote": "area below 10 um2"}, {**REQ, "id": "PPA-002", "metric": "other"},
                                      {**REQ, "id": "REQ-PPA-001"}])  # (the last: the same limit said twice)
    targets, other, dropped = trace_spec.check(reqs, {"spec/spec.md": SPEC})
    assert [t["id"] for t in targets] == ["PPA-001"] and [o["id"] for o in other] == ["PPA-002"] and "PPA-009" in dropped[0]


@pytest.mark.parametrize("mode,after,result", [
    ("A", (210, 100, 50), "met"), ("A", (180, 130, 50), "improved"), ("A", (140, 90, 50), "worse"), ("B", (150, 90, 50), "improved"),
    ("B", (150, 90, 60), "mixed"), ("B", (150, 100, 50), "no_change")])
def test_outcome(mode, after, result):
    m = lambda v: dict(zip(("fmax_mhz", "area_um2", "power_uw"), v))  # noqa: E731
    fast = {"id": "T", "metric": "fmax_mhz", "op": ">=", "limit": 200, "hard": True}
    assert metrics.outcome(mode, [fast] if mode == "A" else [], m((150, 100, 50)), m(after))["result"] == result
    small = {"id": "S", "metric": "area_um2", "op": "<=", "limit": 110, "hard": True}
    assert metrics.outcome("B", [small], m((150, 100, 50)), m((300, 120, 50)))["result"] == "worse"  # a hard target broken outweighs any gain


def test_proposals_are_checked_by_code():
    P = lambda **kw: Proposal.model_validate(prop(**kw))  # noqa: E731
    bad = lambda p, rounds=(): "; ".join(suggest.problems(p, ["blk"], list(rounds)))  # noqa: E731
    assert not bad(P()) and "unknown method" in bad(P(methods=("magic",))) and "not in src/rtl" in bad(P(module="nope"))
    assert "target spec" in bad(P(methods=("pipelining",))) and not bad(P(methods=("pipelining",), target="spec"))
    assert "tool_flag" in bad(P(target="tool")) and "plain SDC" in bad(P(target="sdc", sdc_lines="exec rm x"))
    assert suggest.classes(P()) == ["logic"] and suggest.classes(P(changes_registers=True)) == ["logic", "state"]
    assert not check_function.logic_only([{"target": "rtl", "class": ["logic", "state"]}])
    gone = {"round": 1, "decision": "reverted", "applied": [prop()]}
    assert "reverted in round 1" in bad(P(), [gone]) and not bad(P(), [{**gone, "decision": "kept"}])
    # the idea may be right and only its making wrong: one second try, with a reason
    assert not bad(P(differs="the reset stays this time"), [gone]) and "not a third time" in bad(P(differs="again"), [gone, {**gone, "round": 2}])


def test_the_next_try_is_told_exactly_what_failed():
    r = {"round": 1, "result": "broken", "decision": "reverted", "why": "w", "applied": [], "before": {}, "requirements": ["REQ-019"], "checks": {
        "formality": {"status": "not_equivalent", "failing": 20, "points": ["u_key/reg_mem[0]"]}, "dv": {"status": "fail", "failing": ["TC-007"]}}}
    text = suggest.history([r])
    assert "20 point(s) differ: u_key/reg_mem[0]" in text and "TC-007" in text and "REQ-019" in text


def test_unmatched_registers_are_named_without_the_failing_points():
    rpt = ("Report         : unmatched_points\n1 Unmatched point\n  Impl DFF        i:/WORK/m_top/u_csr/reg_dirty_reg\n"
           "Report         : failing_points\n  Ref  DFF        r:/WORK/m_top/u_csr/reg_snap_reg[0]\n")
    assert check_function.unmatched_registers(rpt) == ["u_csr/reg_dirty_reg"] and check_function.failing_points(rpt) == []
    assert check_function.failing_points(rpt + "  Impl DFF        i:/WORK/m_top/u_csr/reg_snap_reg[0]\n") == ["u_csr/reg_snap_reg[0]"]


def test_your_choice_is_read():
    plan = {"proposals": [{"id": "P1"}, {"id": "P2"}, {"id": "P3"}]}
    assert chosen("P1 + P3 (Recommended): a; like P2", plan) == ["P1", "P3"] and chosen("p3, p1", plan) == ["P1", "P3"]
    assert chosen("all", plan) == ["P1", "P2", "P3"] and chosen("Stop here: change nothing", plan) == []


# -- the flow -----------------------------------------------------------------------------------------------------------------------------


async def test_option_a_reaches_the_target(proj, llm, world):
    w = world((150, 100, 50), (210, 104, 51))
    eng = await drive(proj, {**A, "PPAPICK": ["P1 (Recommended)"]})
    res = data(proj, "ppa_result.json")
    assert w.runs == ["asic", "rtl", "dv", "asic", "lec"] and res["result"] == "met" and res["status"] == "closed"
    plan = data(proj, "ppa_proposals.json")
    assert plan["predicted"]["fmax_mhz"] == [180, 202.5] and len(plan["findings"]) == 1  # (the finding on a line that does not exist is gone)
    assert not asked(eng) and "| Fmax | 150.0 | 180.0 to 202.5 | 210.0 |" in (proj.reports_dir / "ppa_summary.md").read_text()
    calls = len(llm.calls)
    assert await Engine(proj).run() == "complete" and len(llm.calls) == calls and w.runs[5:] == []  # a run with nothing new does nothing


async def test_a_worse_result_is_reverted_only_by_you_and_teaches_the_next_round(proj, llm, world):
    w = world((150, 100, 50), (140, 120, 55), (205, 100, 50))
    llm.props = [[prop()], [prop(), prop("Share", ("resource-sharing",))]]
    eng = await drive(proj, {**A, "PPAPICK": ["P1"]})
    [q] = asked(eng)
    assert q["id"].startswith("PPAJUDGE") and "// change" in (proj.rtl_dir / "blk.sv").read_text()  # still the changed RTL: nothing reverted yet
    eng.answer(q["id"], "Revert this round (Recommended)")
    await eng.run()
    assert (proj.rtl_dir / "blk.sv").read_text() == RTL
    prompt = next(s.prompt for s in reversed(llm.calls) if s.name == "ppa_suggest")
    assert "Round 1: worse, reverted" in prompt and "measured 140.0" in prompt
    # the reverted proposal came back in both answers: dropped by code, only the new one is offered
    assert [p["title"] for p in data(proj, "ppa_proposals.json")["proposals"]] == ["Share"]
    await drive(proj, {**A, "PPAPICK": ["P1"]})
    rounds = data(proj, "ppa_rounds.json")["rounds"]
    assert [(r["result"], r["decision"]) for r in rounds] == [("worse", "reverted"), ("met", "kept")] and rounds[0]["lessons"] == ["the path moved"]
    assert rounds[1]["before"]["fmax_mhz"] == 150 and w.numbers == []


async def test_a_revert_takes_back_the_requirement_the_round_changed(proj, llm, world, monkeypatch):
    """The owner flow may settle a conflict by changing a requirement: you are told, even when the numbers are better, and a revert undoes it."""
    w, spec = world((150, 100, 50), (210, 90, 45)), proj.schemas_dir / "structured_spec.json"
    before = json.dumps({"metadata": {"top_module": "blk"}, "requirements": [{"req_id": "REQ-019", "text": "reset clears the keys"}]})
    spec.write_text(before)
    plain = w.run_flow

    async def rtl_changes_a_requirement(step, ctx, name, stop=None):
        out = await plain(step, ctx, name, stop)
        if name == "rtl":
            spec.write_text(before.replace("clears the keys", "clears nothing"))
            ctx.engine.state.accepted_defaults["rtl"] = {"Q-R171": "keys need no reset"}
            ctx.engine.save()
        return out

    monkeypatch.setattr(handoff, "run_flow", rtl_changes_a_requirement)
    eng = await drive(proj, {**A, "PPAPICK": ["P1"]})
    [q] = asked(eng)
    assert q["id"].startswith("PPAJUDGE") and "REQUIREMENTS CHANGED: REQ-019" in q["question"]
    eng.answer(q["id"], "Revert this round")
    await eng.run()
    assert spec.read_text() == before and (proj.rtl_dir / "blk.sv").read_text() == RTL
    assert "rtl" not in Engine(proj).state.accepted_defaults


async def test_a_changed_function_is_asked_before_any_synthesis(proj, llm, world):
    w = world((150, 100, 50))
    w.failing = ["TC-001"]
    eng = await drive(proj, {**A, "PPAPICK": ["P1"]})
    assert w.runs == ["asic", "rtl", "dv"] and "TC-001" in asked(eng)[0]["question"]
    eng.answer(asked(eng)[0]["id"], "Keep it")
    await eng.run()
    assert not asked(eng) and data(proj, "ppa_rounds.json")["rounds"][0]["decision"] == "kept"


async def test_unattended_reverts_and_tries_again_until_the_retries_are_spent(proj, llm, world):
    w = world((150, 100, 50), (140, 120, 55), (150, 100, 50), (139, 120, 55))
    llm.props = [[prop()], [prop("b", ("resource-sharing",))], [prop("c", ("operand-isolation",))], [prop("d", ("fsm-encoding",))]]
    eng = Engine(proj)
    await eng.run(yes=True)
    rounds = data(proj, "ppa_rounds.json")["rounds"]
    assert [(r["round"], r["result"], r["decision"]) for r in rounds] == [(1, "worse", "reverted"), (2, "no_change", "reverted"), (3, "worse", "reverted")]
    assert (proj.rtl_dir / "blk.sv").read_text() == RTL and w.numbers == [] and not asked(eng)  # (the last RTL that kept its function)
    assert "// change" in rounds[0]["diff"] and rounds[0]["proposals"] and "max_retries" in data(proj, "ppa_result.json")["stopped"]
    last = [c.prompt for c in llm.calls if c.name == "ppa_suggest"][-1]
    assert "Round 1: worse, reverted" in last and "Round 2: no_change, reverted" in last


async def test_unattended_a_wrong_function_is_reverted_and_the_next_try_may_succeed(proj, llm, world):
    w = world((150, 100, 50), (210, 100, 50))
    w.failing = ["TC-001"]
    llm.props = [[prop()], [prop("Share", ("resource-sharing",))]]
    plain = w.run_flow

    async def fixed_the_second_time(step, ctx, name, stop=None):
        if name == "rtl" and "dv" in w.runs:
            assert (proj.rtl_dir / "blk.sv").read_text() == RTL  # (the second try starts from the good RTL)
            w.failing = []
        return await plain(step, ctx, name, stop)

    handoff.run_flow = fixed_the_second_time  # (undone by the fixture's monkeypatch)
    await Engine(proj).run(yes=True)
    assert [(r["result"], r["decision"]) for r in data(proj, "ppa_rounds.json")["rounds"]] == [("broken", "reverted"), ("met", "kept")]
    assert "TC-001" in [c.prompt for c in llm.calls if c.name == "ppa_suggest"][-1]


async def test_unattended_a_mixed_result_is_kept(proj, llm, world):
    world((150, 100, 50), (170, 110, 50))
    llm.reqs, llm.props = [REQ, {**REQ, "metric": "area_um2", "op": "<=", "limit": 80, "unit": "um2"}], [[prop()], []]
    await Engine(proj).run(yes=True)
    [r] = data(proj, "ppa_rounds.json")["rounds"]
    assert (r["result"], r["decision"]) == ("mixed", "kept") and "// change" in (proj.rtl_dir / "blk.sv").read_text()


async def test_option_b_asks_after_each_round(proj, llm, world):
    world((250, 100, 50), (250, 90, 45), (250, 80, 40))
    eng = await drive(proj, {**A, "PPAMODE": ["B: improve beyond the spec"], "PPAPICK": ["P1"], "PPANEXT": ["Another round", "Stop here"]})
    assert [r["result"] for r in data(proj, "ppa_rounds.json")["rounds"]] == ["improved", "improved"] and not asked(eng)


async def test_no_requirement_in_the_spec_asks_for_targets_and_tells_the_spec(proj, llm, world):
    llm.reqs = []
    world((150, 100, 50))
    eng = await drive(proj, {"PPAMODE": ["A"], "PPATGT": ["fmax >= 180 MHz"], "PPASYN": ["Run the asic flow now"]})
    assert asked(eng)[0]["id"].startswith("PPAPICK") and data(proj, "ppa_target.json")["targets"][0]["limit"] == 180
    [text] = Engine(proj).state.feedback["spec"]
    assert "Fmax ≥ 180.0 MHz" in text


async def test_run_it_yourself_waits_and_goes_on(proj, llm, world):
    w = world((150, 100, 50))
    eng = await drive(proj, {**A, "PPASYN": ["I run it myself"]})
    view = next(v for v in eng.status() if v.name == "ppa_propose")
    assert view.status == "missing_input" and "asic" in view.detail and w.runs == []
    w.synth()
    eng = await drive(proj, dict(A))
    assert asked(eng)[0]["id"].startswith("PPAPICK")


@pytest.mark.parametrize("stop", ["PPAPICK1", "PPASEND1"])
async def test_rtl_edited_while_you_choose_is_measured_again(proj, llm, world, stop):
    w = world((150, 100, 50), (160, 100, 50))
    ask = {k: v for k, v in A.items() if k != "PPASEND"}
    eng = await drive(proj, ask if stop == "PPAPICK1" else {**ask, "PPAPICK": ["P1"]})
    assert asked(eng)[0]["id"] == stop
    f = proj.rtl_dir / "blk.sv"
    f.write_text(f.read_text() + "// my own edit\n")
    eng = await drive(proj, dict(A))
    assert w.runs == ["asic", "asic"] and data(proj, "ppa_proposals.json")["before"]["fmax_mhz"] == 160
    [q] = asked(eng)  # (the question about the old RTL is gone; the new one predicts from the new measurement)
    assert q["id"].startswith("PPAPICK") and "192.0 to 216.0" in q["options"][0]["description"]
    assert data(proj, "ppa_original.json")["measure"]["fmax_mhz"] == 150  # (still what the flow started from)


async def test_edits_after_the_check_are_not_lost_by_a_revert(proj, llm, world):
    world((150, 100, 50), (140, 120, 55), (140, 120, 55))
    eng = await drive(proj, {**A, "PPAPICK": ["P1"]})
    f = proj.rtl_dir / "blk.sv"
    f.write_text(f.read_text() + "// my own edit\n")
    eng.answer(asked(eng)[0]["id"], "Revert this round")
    await eng.run()
    assert "// my own edit" in f.read_text() and asked(eng)  # the edited RTL is checked again and asked about again


async def test_the_compile_option_is_set_and_put_back(proj, llm, world):
    w = world((150, 100, 50), (140, 120, 55))
    llm.props = [[prop("Gate", ("clock-gating-enable",), "tool", "", tool_flag="-gate_clock")], [prop()]]
    # (the RTL is the same: the fake synthesis is only run when the check says so)
    import q3tui.flows.ppa.tasks.check_synth.task as cs
    cs.run = lambda step, ctx, n=[0]: None if step.synth_current(ctx.engine) and (n.append(1) or len(n) != 4) else "options"
    eng = await drive(proj, {**A, "PPAPICK": ["P1"]})
    assert "-gate_clock" in (proj.root / "q3tui.yaml").read_text() and "lec" in w.runs  # (the netlist changed: it is checked)
    if qs := asked(eng):
        eng.answer(qs[0]["id"], "Revert this round")
        await eng.run()
        assert "-gate_clock" not in (proj.root / "q3tui.yaml").read_text()


async def test_the_dashboard(proj, llm, world):
    from q3tui.flows.ppa import panels
    from q3tui.tui.app import Q3TUIApp

    world((150, 100, 50), (210, 104, 51))
    await drive(proj, {**A, "PPAPICK": ["P1"]})
    app = Q3TUIApp(Project.open(proj.root))
    async with app.run_test(size=(150, 45)) as pilot:
        await pilot.pause()
        v = panels.view(app)
        text = panels.card("fmax_mhz", v).plain
        assert "Original  150.0" in text and "Now       210.0" in text and "40.0% better" in text and "✓ met" in text and "Predicted" not in text
        e = panels.entries(app)[0]
        text = panels.card("fmax_mhz", v, e).plain
        assert "Before    150.0" in text and "Measured  210.0" in text and "180.0 to 202.5" in text
        assert "Predicted no change" in panels.card("area_um2", v, e).plain
        # (the plot: rounds along Ox; a reverted round is off the line, one never measured has no value, almost equal values are level)
        v2 = {"targets": [], "original": {"area_um2": 12052}, "now": {"area_um2": 12054}}
        rs = [{"n": 1, "after": {"area_um2": 6000}, "decision": "reverted", "result": "worse"}, {"n": 2, "after": None, "decision": "reverted", "result": "broken"}]
        lines = panels.plot("area_um2", v2, rs, 50).plain.split("\n")
        level = next(x for x in lines if "○" in x)
        assert "●" in level and "·" in level and "↩" not in level and any("↩" in x for x in lines) and "×" in lines[-3]
        assert lines[-1].split() == ["Orig", "R1", "R2", "Now"] and max(map(len, lines)) <= 50
        many = panels.plot("area_um2", v2, [{**rs[0], "n": n} for n in range(1, 30)], 40).plain.split("\n")
        assert max(map(len, many)) <= 40 and many[-1].split()[0] == "Orig" and many[-1].split()[-2:] == ["R29", "Now"]
        assert "no measurement" in panels.plot("area_um2", {"targets": [], "original": {}, "now": {}}, []).plain
        # (the page: pick a round, then a check or a card; its detail opens, a second press closes it)
        tab = next(iter(app.query("PpaTab")))
        assert not tab.query_one("#ppa-stages").display and tab.query_one("#ppa-fmax_mhz").has_class("met")
        tab.query_one("#ppa-fmax_mhz").focus()
        await pilot.press("right")
        await pilot.pause()
        assert tab.chosen == 1 and tab.query_one("#ppa-stages").display and "Round 1: met, kept" in str(tab.query_one("#ppa-head").render())
        await pilot.press("enter")
        await pilot.pause()
        assert tab.shown == "fmax_mhz" and "Round 1" in tab._detail(e)
        for k, _ in panels.STAGES:
            tab.pick("show", k)
            assert tab.shown == k and "Round 1" in tab._detail(e), k
        tab.pick("show", k)
        assert tab.shown == ""
        await pilot.press("left")
        assert tab.chosen == 0
        # (a question is answered from the page)
        asked = []
        app.answer_question = asked.append
        tab.pick("answer", "Q-1")
        assert asked == ["Q-1"]
        # (each step shows its own work: no tab but Tasks is shared, every table has rows and a detail)
        own = [t for name, _ in panels.STEPS for t in panels._tabs(name)]
        assert len({t.id for t in own}) == len(own) == 7
        for t in own:
            rows = t.rows(app)
            assert t.widget or rows and all(len(r) == len(t.columns) + 1 and t.detail(app, r[0]) for r in rows), t.id
        assert "```diff" in panels._apply_detail(app, "1:P1")
        assert panels._proposal_rows(app) and "Method" in panels._proposal_detail(app, "1:P1") and panels._round_rows(app)
        if shot := __import__("os").environ.get("PPA_SHOT"):
            app.save_screenshot(shot)


async def test_another_flow_runs_inside_a_step_and_both_keep_their_state(proj, llm):
    """The real `run_flow`: the other flow takes its change request, its result and ours are both in pipeline.json, a gate is reported."""
    from q3tui.flows.ppa.tasks.handoff.task import pending, run_flow, stopped
    from q3tui.pipeline.base import StepContext

    d = proj.root / "flows" / "mini"
    for name, gate in (("rtl", "none"), ("look", "human")):
        (d / name / "md").mkdir(parents=True)
        (d / name / "md" / "skill.md").write_text(f"---\ntitle: {name}\ndeps: {'[rtl]' if name == 'look' else '[]'}\ngate: {gate}\n---\n")
        (d / name / "step.py").write_text(
            "from q3tui.pipeline.base import StepDef\n\n\nclass Step(StepDef):\n"
            f"    name = title = '{name}'\n    deps = {('rtl',) if name == 'look' else ()}\n    gate = {gate == 'human'}\n\n"
            "    def inputs(self, engine):\n        return []\n\n"
            f"    def outputs(self, engine):\n        return [engine.project.root / '{name}.txt']\n\n"
            f"    async def run(self, ctx):\n        (ctx.project.root / '{name}.txt').write_text(' | '.join(ctx.feedback))\n")
    (d / "FLOW.md").write_text("---\nname: mini\ntitle: mini\nversion: 1\nsteps: [rtl, look]\n---\n")
    eng = Engine(proj)
    await eng.run()  # (ppa_target waits for its question: a recorded step of this flow)
    step = eng.by_name["ppa_apply"]
    step.other(eng, "mini").request_change("rtl", f"[rtl:blk] {handoff.TAG} 1, P1: x")
    eng.reload()
    assert pending(step, eng) == ["rtl"]
    ctx = StepContext(eng, lambda kind, **kw: None)
    assert await run_flow(step, ctx, "mini", stop="rtl") == "complete"
    assert "PPA round 1" in (proj.root / "rtl.txt").read_text() and pending(step, eng) == [] and not eng.state.feedback.get("rtl")
    outcome = await run_flow(step, ctx, "mini")
    assert outcome == "gate: look" and "waits for your review (look)" in str(stopped("mini", outcome))
    eng.save()
    recorded = json.loads(eng.state_path.read_text())["steps"]
    assert {"ppa_target", "rtl", "look"} <= set(recorded)


def test_the_netlist_check_knows_clock_gates():
    from q3tui.flows.asic.lib import fm

    assert "verification_clock_gate_hold_mode low" in fm.script_text([Path("a.sv")], "m", [], Path("n.v"), None, Path("w"), {})


def test_accepted_formality_messages_apply_to_the_rtl_comparison():
    s = check_function.rtl_script([Path("a.sv")], [Path("b.sv")], "m", [], Path("w"), ["FMR_ELAB-147"])
    assert s.index("set_mismatch_message_filter -warn FMR_ELAB-147") < s.index("read_sverilog")
