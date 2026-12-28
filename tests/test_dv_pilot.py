"""The real Claude SDK must never run in these tests."""
import datetime as dt
import json

import pytest
from claude_agent_sdk import ResultMessage

from bench import dv_pilot as pilot


@pytest.fixture
def lab(tmp_path, monkeypatch):
    (tmp_path / "logs").mkdir()
    (tmp_path / "spec").mkdir()
    (tmp_path / "schemas").mkdir()
    (tmp_path / "spec/spec.md").write_text("Reset values (from REF-005): STEP=1")
    (tmp_path / "schemas/structured_spec.json").write_text(json.dumps({
        "requirements": [{"req_id": req, "text": "reset test"} for req in ["REQ-007", "REQ-020"]]}))
    now = dt.datetime.now(dt.timezone.utc)
    for name, value in dict(START=now-dt.timedelta(hours=1), END=now+dt.timedelta(hours=1), LAB=tmp_path,
                            WORK=tmp_path, RV=tmp_path, LEDGER=tmp_path / "dispatch.db").items():
        monkeypatch.setattr(pilot, name, value)
    calls = []

    async def fake(prompt, options):
        assert options.max_turns == 1 and options.max_budget_usd == 0.15
        assert options.tools == [] and not options.mcp_servers and not options.resume
        assert options.effort == "low"
        calls.append("sdk")
        data = {"test_cases": [{"name": "reg_reset", "req_ids": ["REQ-007", "REQ-020"],
                "failure_modes": ["CFG0 incorrectly reset"], "observe": "read data",
                "rows": [{"f": "cfg0", "s": "read CFG0", "k": "normal", "e": "STEP=1, PRESCALE=0"},
                         {"f": "compare", "s": "read COMPARE_LOWER0_0", "k": "normal", "e": "0xffffffff"}]}]}
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                            session_id="pilot", total_cost_usd=0.01, result=json.dumps(data))

    monkeypatch.setattr(pilot.runtime, "query", fake)
    return calls


async def test_pilot_only_once(lab, monkeypatch):
    monkeypatch.setattr(pilot, "usage", lambda: dict(five_hour=0, seven_day=85.8))
    await pilot.run_live()
    await pilot.run_live()
    assert lab == ["sdk"]
    assert json.loads((pilot.WORK / "case.json").read_text())["group"] == "reg_map_reset"


@pytest.mark.parametrize("five,weekly", [(100, 85.8), (10, 70), (0, 86.5)])
async def test_pilot_skips_without_spending(lab, monkeypatch, five, weekly):
    monkeypatch.setattr(pilot, "usage", lambda: dict(five_hour=five, seven_day=weekly))
    await pilot.run_live()
    assert not lab and not pilot.LEDGER.exists()


async def test_unavailable_fails_closed(lab, monkeypatch):
    def offline():
        raise OSError("no meter")

    monkeypatch.setattr(pilot, "usage", offline)
    with pytest.raises(OSError):
        await pilot.run_live()
    assert not lab and not pilot.LEDGER.exists()
