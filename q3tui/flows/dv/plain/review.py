"""Your review of each test of a streamed plan (`tb.stream`, docs/spec/dv-flow.md "Streaming"): `schemas/test_review.json`.

One entry per test: approved, sent back (with your comment) or dropped, recorded with the test's content hash. A decision holds for the test
as it was when you made it: a test the planner changed since is to review again (an approval never covers what you did not read). The TUI
(another process) writes it while a run reads it: every change is read-modify-write under a file lock, the file written whole.

Statuses (`status_of`): new (not reviewed) · approved · sent_back (waiting for the planner) · dropped · changed (reviewed before, changed since).
"""

from __future__ import annotations

import fcntl
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from q3tui.core.project import read_json, sha256_json, write_json

FILE = "test_review.json"
DECISIONS = ("approved", "sent_back", "dropped")
BY_REVIEW = "tb review"  # (who sent it back: the test review of the tb step, not you)


def path(project) -> Path:
    return project.schemas_dir / FILE


def test_hash(case: dict) -> str:
    """What a decision is about: the test as planned (its id, group, rows, checks …), not where it stands in the plan."""
    from q3tui.flows.dv.plain.plan import TbCase

    return sha256_json({k: case.get(k) for k in TbCase.model_fields})[:16]


def load(project) -> dict[str, dict]:
    try:
        data = read_json(path(project), default={}) or {}
    except ValueError:  # (half a file can never be read: write_json renames; a hand-edited broken one counts as empty)
        data = {}
    return {k: v for k, v in (data.get("tests") or {}).items() if isinstance(v, dict) and v.get("decision") in DECISIONS}


@contextmanager
def _locked(project):
    lock = project.schemas_dir / f".{FILE}.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    with open(lock, "a") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def decide(project, cases: list[dict], decision: str, comment: str = "", by: str = "you") -> list[str]:
    """Record `decision` for each test of `cases` (as they are now). Returns their ids."""
    if decision not in DECISIONS:
        raise ValueError(f"unknown decision {decision!r} (one of {', '.join(DECISIONS)})")
    at = datetime.now().isoformat(timespec="seconds")
    with _locked(project):
        data = read_json(path(project), default={}) or {}
        tests = data.setdefault("tests", {})
        for c in cases:
            back = review_returns(tests.get(c["tc_id"])) + (by == BY_REVIEW and decision == "sent_back")
            tests[c["tc_id"]] = {"decision": decision, "hash": test_hash(c), "comment": comment.strip(), "by": by, "at": at,
                                 **({"review_returns": back} if back else {})}
        write_json(path(project), data)
        rework = {t: {k: e.get(k) for k in ("decision", "hash", "comment")} for t, e in tests.items()
                  if isinstance(e, dict) and e.get("decision") in ("sent_back", "dropped")}
        if rework or rework_path(project).is_file():
            write_json(rework_path(project), {"tests": rework})
    return [c["tc_id"] for c in cases]


def review_returns(entry: dict | None) -> int:
    """How often the test review sent this test back to the planner (kept over later decisions: tb does it once per test)."""
    e = entry if isinstance(entry, dict) else {}
    return int(e.get("review_returns") or (e.get("by") == BY_REVIEW and e.get("decision") == "sent_back"))


def rework_path(project) -> Path:
    """The tests you sent back or dropped (only those): an input of the plan step, so a decision made after the plan ended reworks it on
    the next run, while an approval (built by tb, whose input is the review file) does not re-run the plan."""
    return project.schemas_dir / "test_rework.json"


def rework_keys(cases: list[dict], entries: dict[str, dict]) -> set[tuple[str, str, str]]:
    """What the planner has to do of your review: (tc_id, hash, comment) of each test sent back or dropped that is still in the plan."""
    return {(c["tc_id"], entries[c["tc_id"]].get("hash", ""), entries[c["tc_id"]].get("comment") or "")
            for c in cases if status_of(c, entries) in ("sent_back", "dropped")}


def status_of(case: dict, entries: dict[str, dict]) -> str:
    e = entries.get(case["tc_id"])
    if not e:
        return "new"
    if e.get("hash") != test_hash(case):
        return "changed"
    return e["decision"]


def approved(cases: list[dict], entries: dict[str, dict]) -> list[dict]:
    return [c for c in cases if status_of(c, entries) == "approved"]


def sent_back(cases: list[dict], entries: dict[str, dict]) -> dict[str, str]:
    """tc_id -> your comment, for the tests sent back and not changed since (the planner has not reworked them yet)."""
    return {c["tc_id"]: entries[c["tc_id"]].get("comment") or "" for c in cases if status_of(c, entries) == "sent_back"}


def dropped(cases: list[dict], entries: dict[str, dict]) -> set[str]:
    return {c["tc_id"] for c in cases if status_of(c, entries) == "dropped"}


def open_count(cases: list[dict], entries: dict[str, dict]) -> int:
    """Tests that still wait for you: new or changed since your decision."""
    return sum(status_of(c, entries) in ("new", "changed") for c in cases)


def waiting(project, cases: list[dict] | None = None) -> list[str]:
    """The tests of a streamed plan that wait for you: new, changed since your decision, or sent back and not reworked."""
    if cases is None:
        from q3tui.flows.spec.lib import artifacts

        cases = (artifacts.read(project, "test_plan.json") or {}).get("test_cases") or []
    entries = load(project)
    return [c["tc_id"] for c in cases if status_of(c, entries) in ("new", "changed", "sent_back")]


def built_part(project) -> tuple[int, int] | None:
    """A streamed plan whose testbench is only part of it: (tests built, tests planned). None when every planned test is built (or not
    streaming). Read from selected_testplan.json: a test not selected and not left out by a parameter (`conditional_param`) is planned and not
    built — `not approved` by you, or approved and `queued` (a file written before those statuses says `not selected`)."""
    if not project.cfg.tb.stream:
        return None
    from q3tui.flows.spec.lib import artifacts

    tcs = (artifacts.read(project, "selected_testplan.json") or {}).get("test_cases") or []
    built = sum(bool(c.get("selected")) for c in tcs)
    left = sum(not c.get("selected") and not c.get("conditional_param") for c in tcs)
    return (built, built + left) if left else None
