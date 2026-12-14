"""scripts/kpi_report.py: the KPI table of projects, from what the runs wrote (stats ledger, quality gate, test results, triage)."""

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_kpi():
    spec = importlib.util.spec_from_file_location("kpi_report", ROOT / "scripts" / "kpi_report.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def make_project(root: Path, tokens_in: int, findings: int, passed: int) -> Path:
    (root / ".q3tui").mkdir(parents=True)
    (root / "reports").mkdir()
    (root / "schemas").mkdir()
    usage = {"claude-x": {"input": tokens_in, "cache_read": 0, "cache_write": 0, "output": 100, "thinking": 0, "cost": 1.5}}
    recs = [{"type": "llm", "ts": "2026-12-14T10:00:00", "step": "rtl", "stage": "rtl_m", "model": "claude-x", "usage": usage,
             "cost": 1.5, "duration_ms": 30000, "turns": 3},
            {"type": "step", "ts": "2026-12-14T10:01:00", "step": "rtl", "status": "done", "seconds": 60.0}]
    (root / ".q3tui" / "stats.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))
    (root / "reports" / "quality_gate.json").write_text(json.dumps({"kpi": {"total_findings": findings, "findings_per_kloc": 2.5, "cells": 900}}))
    tests = [{"tc_id": f"TC-00{i}", "status": "PASS" if i <= passed else "FAIL", "last": None} for i in range(1, 5)]
    tests[0]["last"] = "FAIL"  # passed after a fix: not a first-run pass
    (root / "schemas" / "dv_test_results.json").write_text(json.dumps({"tests": tests}))
    (root / "schemas" / "dv_triage.json").write_text(json.dumps({"round": 1, "verdicts": [{"verdict": "rtl_bug"}, {"verdict": "tb_bug"}]}))
    return root


def test_kpi_table_and_baseline(tmp_path, monkeypatch, capsys):
    kpi = load_kpi()
    old = make_project(tmp_path / "old" / "ip_a", tokens_in=1000, findings=10, passed=2)
    new = make_project(tmp_path / "new" / "ip_a", tokens_in=600, findings=4, passed=4)

    row = kpi.project_kpi(old)
    assert row["tokens_in"] == 1000 and row["cost_usd"] == 1.5 and row["llm_s"] == 30 and row["wall_s"] == 60 and row["llm_calls"] == 1
    assert row["total_findings"] == 10 and row["tests"] == 4 and row["tests_pass"] == 2 and row["first_pass"] == 1 and row["rtl_bugs"] == 1

    base = tmp_path / "base.json"
    monkeypatch.setattr(sys, "argv", ["kpi_report.py", str(old), "--json", str(base)])
    assert kpi.main() == 0
    out = tmp_path / "kpi.md"
    monkeypatch.setattr(sys, "argv", ["kpi_report.py", str(new), "--baseline", str(base), "--out", str(out)])
    assert kpi.main() == 0
    text = out.read_text()
    assert "| Input tokens | 600 (-40% ✓) |" in text  # fewer tokens: better
    assert "| Quality findings | 4 (-60% ✓) |" in text
    assert "| Tests pass | 4 (+100% ✓) |" in text and "| Cells | 900 (+0%) |" in text


def test_kpi_of_a_project_without_runs(tmp_path):
    kpi = load_kpi()
    (tmp_path / "p").mkdir()
    assert kpi.project_kpi(tmp_path / "p") == {"project": "p"}
