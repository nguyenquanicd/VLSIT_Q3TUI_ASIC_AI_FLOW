from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from claude_agent_sdk import ResultMessage

from q3tui.core.config import Config
from q3tui.core.events import EventBus
from q3tui.flows.dv.plain import plan, task, vectors
from q3tui.flows.dv.plain.economy import ShortPlan
from q3tui.flows.dv.plain.tb import PlainTb, _Run
from q3tui.llm import runtime
from q3tui.llm.dispatch import reserve


def sample():
    small = ShortPlan.model_validate({"test_cases": [{
        "name": "reset_ctrl", "req_ids": ["REQ-1"], "failure_modes": ["ACTIVE stuck high"],
        "rows": [{"f": "active", "k": "normal", "s": "reset then read", "e": "zero", "q": "ACTIVE=0"}],
    }]})
    tests, warnings = plan.normalize(small.expand("regs").test_cases, {"REQ-1"})
    assert not warnings
    c = tests[0].model_dump()
    return c, {"case_hash": vectors.case_hash(c), "rows": {"c1": [{"address": 0, "expected": 0}]}, "witnesses": ["c1"]}


def test_compact_plan():
    c, _ = sample()
    assert c["tc_id"] == "TC-001" and c["group"] == "regs" and c["functions"] == ["active"]
    assert c["rows"][0] == dict(id="c1", function="active", kind="normal", stimulus="reset then read",
                                expect="zero", spec_quote="ACTIVE=0")
    assert "f" in str(runtime.output_schema(ShortPlan))


def test_extra_functions_and_explicit_ids_survive():
    small = ShortPlan.model_validate({"test_cases": [{"name": "read", "functions": ["observe"],
        "rows": [{"i": "edge", "f": "read", "k": "normal", "s": "read register", "e": "reset value"}]}]})
    c = plan.normalize(small.expand("regs").test_cases, set())[0][0]
    assert c.functions == ["observe", "read"] and c.rows[0].id == "edge"


def test_scoped_review_preserves_interactions():
    c, _ = sample()
    other = {**c, "tc_id": "TC-002", "group": "other", "req_ids": ["REQ-2"]}
    related = {**other, "tc_id": "TC-003", "with_groups": ["regs"], "req_ids": ["REQ-3"]}
    kwargs = dict(reqs=[(f"REQ-{n}", "", f"body{n}") for n in [1, 2, 3]], spec_files=[], inventory=[],
                  cases=[c, other, related], excluded=[], changed={"TC-001"}, compact=True)
    narrow = task.plan_review_prompt(**kwargs)
    assert "body1" in narrow and "body3" in narrow and "body2" not in narrow
    assert "TC-003" in narrow and "TC-002" not in narrow
    assert "body2" in task.plan_review_prompt(**kwargs, whole=True)


def test_render_fail_closed():
    c, recipe = sample()
    text = vectors.render(c, recipe)
    assert not plan.quality_problems(c, text, strict=True)
    assert "observed === 32'h00000000" in text
    for change in [{"rows": {}}, {"rows": {"c1": [{"address": 65536, "expected": 0}]}},
                   {"witnesses": ["x"]}, {"case_hash": "old"}]:
        with pytest.raises(ValueError):
            vectors.render(c, {**recipe, **change})
    with pytest.raises(ValueError, match="stale"):
        vectors.render({**c, "req_ids": ["REQ-2"]}, recipe)


async def test_render_keeps_review_and_incremental_skip(tmp_path, monkeypatch):
    c, recipe = sample()
    cfg = Config()
    cfg.tb.register_vectors = cfg.tb.economy = True
    project = SimpleNamespace(root=tmp_path, state_dir=tmp_path, rel=lambda p: str(p.relative_to(tmp_path)),
                              model_dir=tmp_path / "model", arch_dir=tmp_path / "arch", rtl_dir=tmp_path / "rtl")
    ctx = SimpleNamespace(project=project, cfg=cfg, regenerate=False, emit=lambda *a, **k: None)
    run = _Run(ctx, SimpleNamespace(tb=tmp_path, rtl=project.rtl_dir, sva=tmp_path / "sva"), None, {}, {}, {}, [], None, {}, "", [], {}, {},
               vectors={"TC-001": recipe})
    reviewed = []

    async def review(self, run, k, cs, paths, top_path):
        reviewed.extend(x["tc_id"] for x in cs)

    monkeypatch.setattr(PlainTb, "_review", review)
    tb = PlainTb()
    await tb._write_cases(run, [c])
    await tb._write_cases(run, [c])
    assert reviewed == ["TC-001"]
    assert run.tc_path(c).read_text() == vectors.render(c, recipe)
    assert tb._write_stage(run, "tb_g1", "write", []).effort == "low"
    assert tb._write_stage(run, "tb_qa_g1", "review", []).effort is None


def test_shared_ledger(tmp_path):
    db = str(tmp_path / "calls.db")
    with ThreadPoolExecutor(8) as pool:
        assert sum(pool.map(lambda i: reserve(db, 3, str(i)), range(20))) == 3
    assert not reserve(db, 500, "different project")
    with pytest.raises(ValueError):
        reserve("relative", 1, "bad")


async def test_retry_cannot_escape_cap(tmp_path, monkeypatch):
    cfg = Config()
    cfg.llm.enforce_turns = True
    cfg.llm.max_turns = 1
    cfg.llm.dispatch_ledger = str(tmp_path / "gate")
    calls = []

    async def fake(prompt, options):
        calls.append(options.max_turns)
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                            num_turns=1, session_id="test", total_cost_usd=0, structured_output={"test_cases": 1}, result="")

    monkeypatch.setattr(runtime, "query", fake)
    stage = runtime.Stage("tb_plan_g1", "system", "task", tmp_path, max_turns=30, output_model=ShortPlan)
    with pytest.raises(runtime.StageError, match="dispatch budget"):
        await runtime.run_stage(stage, cfg, EventBus().scoped("testplan"))
    assert calls == [1]


async def test_no_resume_on_reset(tmp_path, monkeypatch):
    cfg = Config()
    cfg.llm.wait_for_reset = False
    monkeypatch.setattr(runtime, "limit_wait", lambda _: 999)

    async def fail(*args):
        raise runtime.StageError("hit your session limit")

    async def no_sleep(*args):
        pytest.fail("must never sleep until reset")

    monkeypatch.setattr(runtime, "_run_stage", fail)
    monkeypatch.setattr(runtime.anyio, "sleep", no_sleep)
    with pytest.raises(runtime.StageError, match="session limit"):
        await runtime._run_busy(runtime.Stage("tb", "", "", tmp_path), cfg, EventBus().scoped("tb"), None)
