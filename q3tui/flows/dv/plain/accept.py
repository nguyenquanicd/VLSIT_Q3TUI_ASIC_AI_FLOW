"""The sign-off findings you accept (`schemas/dv_signoff_accepted.json`): each with your reason; it stops blocking and stays in the report.

Only a judgement can be accepted (`Issue`): a reviewer's `must` finding, a quote that is not in the spec, a planned case or function without a test,
a failure mode never checked, a requirement below the mutation threshold, a coverage hole. Missing, stale or contradictory evidence cannot: run the
step again. An acceptance holds for the finding's text and for the test as it was (its plan row and its file): when either changes, it blocks again.
Only you accept (CLI `q3tui accept-finding`, TUI sign-off → Blockers): no gate mode, `--force`, unattended run or LLM tool does."""

from __future__ import annotations

import hashlib
from datetime import datetime
from pathlib import Path

from q3tui.core.project import read_json, sha256_json, write_json

FILE = "dv_signoff_accepted.json"


class Issue(str):
    """A blocker you may accept. `tc`: the test it is about ("" = the plan or the coverage as a whole)."""

    tc: str = ""

    def __new__(cls, text: str, tc: str = "") -> "Issue":
        self = super().__new__(cls, text)
        self.tc = tc
        return self


def path(project) -> Path:
    return project.schemas_dir / FILE


def issue_id(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:8]


def load(project) -> dict[str, dict]:
    try:
        data = read_json(path(project), default={}) or {}
    except ValueError:  # (a broken file accepts nothing)
        return {}
    rows = data.get("accepted") if isinstance(data, dict) else None
    return {k: v for k, v in (rows or {}).items() if isinstance(v, dict) and str(v.get("reason") or "").strip()}


def _subject(cases: dict[str, dict], tb: Path, tc: str) -> str:
    from q3tui.flows.dv.plain.plan import file_name

    if tc not in cases:
        return ""
    f = tb / "tests" / file_name(cases[tc])
    return sha256_json({"plan": cases[tc], "file": hashlib.sha256(f.read_bytes()).hexdigest() if f.is_file() else ""})[:16]


def split(project, tb: Path, issues: list[str]) -> tuple[list[str], list[dict], list[dict]]:
    """(what still blocks, the rows of it you may accept, the rows you accepted). A row: id, text, tc_id, subject (+ reason, at)."""
    from q3tui.flows.spec.lib import artifacts

    cases = {c["tc_id"]: c for c in (artifacts.read(project, "test_plan.json") or {}).get("test_cases") or []}
    mine = load(project)
    left: list[str] = []
    can: list[dict] = []
    done: list[dict] = []
    for i in dict.fromkeys(issues):
        if not isinstance(i, Issue):
            left.append(i)
            continue
        row = {"id": issue_id(i), "text": str(i), "tc_id": i.tc, "subject": _subject(cases, tb, i.tc)}
        e = mine.get(row["id"])
        if e and e.get("text") == row["text"] and e.get("subject") == row["subject"]:
            done.append({**row, "reason": e["reason"], "at": e.get("at", "")})
        else:
            left.append(i)
            can.append(row)
    return left, can, done


def accept(project, row: dict, reason: str) -> None:
    rows = load(project)
    rows[row["id"]] = {k: row[k] for k in ("text", "tc_id", "subject")} | {"reason": reason.strip(), "by": "you",
                                                                           "at": datetime.now().isoformat(timespec="seconds")}
    write_json(path(project), {"accepted": rows})


def withdraw(project, issue: str) -> bool:
    rows = load(project)
    if rows.pop(issue, None) is None:
        return False
    write_json(path(project), {"accepted": rows})
    return True
