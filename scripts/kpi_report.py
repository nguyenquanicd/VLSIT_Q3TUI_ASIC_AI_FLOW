#!/usr/bin/env python3
"""KPI table of Q3TUI projects for comparing runs (docs/guides/rtl-quality.md, "Measure"). Reads only what the runs wrote; runs nothing.

Per project:
- cost and time: `.q3tui/stats.jsonl` (the ledger behind `q3tui stats`): input tokens (cache included), output tokens, cost, LLM time,
  step wall time, LLM calls;
- quality: `reports/quality_gate.json` (`scripts/quality_gate.py`: rule, lint and synthesis findings, findings per 1000 lines, cells);
- verification: `schemas/dv_test_results.json` (tests passed / failed / not run, and the tests that passed in their first run) and
  `schemas/dv_triage.json` (the verdicts of the last triage round, by category).

Usage, from the Q3TUI repository:
    uv run python scripts/kpi_report.py <project> [<project> ...] [--out kpi.md] [--json kpi.json] [--baseline old_kpi.json]
With `--baseline` (a `--json` file of an earlier run), each value is shown with its change in percent.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from q3tui.core import stats as st

# (key, label, better: "lower" | "higher")
COLUMNS = [
    ("tokens_in", "Input tokens", "lower"), ("tokens_out", "Output tokens", "lower"), ("cost_usd", "Cost $", "lower"),
    ("llm_s", "LLM time s", "lower"), ("wall_s", "Step wall time s", "lower"), ("llm_calls", "LLM calls", "lower"),
    ("total_findings", "Quality findings", "lower"), ("findings_per_kloc", "Findings / kLOC", "lower"), ("cells", "Cells", "lower"),
    ("tests", "Tests", "higher"), ("tests_pass", "Tests pass", "higher"), ("first_pass", "Pass in first run", "higher"),
    ("rtl_bugs", "rtl_bug (last triage)", "lower"),
]


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def project_kpi(root: Path) -> dict:
    kpi: dict = {"project": root.name}
    state = root / ".q3tui"
    if (state / "stats.jsonl").is_file() or (state / "runs").is_dir():
        s = st.summarize(st.load(state)).total
        kpi.update(tokens_in=int(s.total_in), tokens_out=int(s.tokens["output"]), cost_usd=round(s.cost, 2), llm_s=round(s.llm_s),
                   wall_s=round(s.wall_s), llm_calls=s.calls)
    q = read_json(root / "reports" / "quality_gate.json").get("kpi") or {}
    for k in ("total_findings", "findings_per_kloc", "cells"):
        if q.get(k) is not None:
            kpi[k] = q[k]
    tests = [t for t in read_json(root / "schemas" / "dv_test_results.json").get("tests") or [] if isinstance(t, dict)]
    if tests:
        kpi["tests"] = len(tests)
        kpi["tests_pass"] = sum(t.get("status") == "PASS" for t in tests)
        # a test whose result in the run before (`last`) was never a failure and that passes now: it passed the first time
        kpi["first_pass"] = sum(t.get("status") == "PASS" and t.get("last") in (None, "PASS") for t in tests)
    verdicts = read_json(root / "schemas" / "dv_triage.json").get("verdicts") or []
    if verdicts:
        kpi["rtl_bugs"] = sum(v.get("verdict") == "rtl_bug" for v in verdicts if isinstance(v, dict))
    return kpi


def cell(value, old, better: str) -> str:
    if value is None:
        return "–"
    text = f"{value:,}" if isinstance(value, int) else str(value)
    if old in (None, 0) or not isinstance(value, (int, float)):
        return text
    change = 100.0 * (value - old) / old
    good = (change < 0) if better == "lower" else (change > 0)
    return f"{text} ({change:+.0f}%{' ✓' if good and abs(change) >= 0.5 else ''})"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("projects", nargs="+", type=Path)
    ap.add_argument("--out", type=Path, help="write the Markdown table here (default: print it)")
    ap.add_argument("--json", type=Path, help="write the KPIs as JSON (a later run's --baseline)")
    ap.add_argument("--baseline", type=Path, help="a --json file of an earlier run: show the change of each value")
    a = ap.parse_args()
    rows = [project_kpi(p.resolve()) for p in a.projects if p.is_dir()]
    if not rows:
        print("no project folder given", file=sys.stderr)
        return 2
    base = {r["project"]: r for r in (read_json(a.baseline).get("projects") or [])} if a.baseline else {}
    lines = ["| KPI | " + " | ".join(r["project"] for r in rows) + " |", "|---|" + "---|" * len(rows)]
    for key, label, better in COLUMNS:
        if any(key in r for r in rows):
            lines.append(f"| {label} | " + " | ".join(cell(r.get(key), base.get(r["project"], {}).get(key), better) for r in rows) + " |")
    note = f"\nChange against `{a.baseline}` in brackets; ✓ marks a change in the better direction.\n" if a.baseline else ""
    text = "# Q3TUI KPI\n\n" + "\n".join(lines) + "\n" + note
    if a.out:
        a.out.write_text(text)
        print(f"wrote {a.out}")
    else:
        print(text)
    if a.json:
        a.json.write_text(json.dumps({"projects": rows}, indent=2) + "\n")
        print(f"wrote {a.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
