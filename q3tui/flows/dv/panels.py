"""TUI panels of the dv flow's steps (the flow's `panels.py`, imported by the TUI when it opens the flow; docs/spec/dv-flow.md).

Read-only tables over what the steps wrote. `testplan`: the tests with the requirements each checks, which test covers each requirement (an open one waits for an
answer on the Questions tab). `tb`: the plain testbench's test cases with the compile result; the UVM testbench's open regions and where the released RTL differs
from the contract. `simulate`: every test with its status, live while the tests run (plain), the evidence of the runs, the triage. The files, the questions and the log are the usual tabs."""

from __future__ import annotations

from typing import TYPE_CHECKING

from rich.text import Text

from q3tui.tui.panels import register_panel
from q3tui.tui.views import SectionsPanel, short
from q3tui.tui.vlsit_panels import GROUP_KEY, DataTab, TabSpec, VlsitPanel, _tick, artifact
from textual.binding import Binding
from textual.widgets import DataTable, Markdown, Static

if TYPE_CHECKING:
    from q3tui.pipeline.base import StepDef
    from q3tui.tui.app import Q3TUIApp

CONTRACT = "verification_contract.json"


def _contract(app: "Q3TUIApp") -> dict:
    return artifact(app, CONTRACT, {}) or {}


# -- the tests and the requirements: the verification contract (UVM) or the test plan (plain) ---------------------------------------------------------


PLAN = "test_plan.json"  # the plain testbench's plan
RESULT = "selected_testplan.json"  # the plain testbench's: the plan with the compile result


def _plain(app: "Q3TUIApp") -> bool:
    """The kind of testbench: the plain one has a test plan and no contract (the file the step wrote decides, so the tables follow what is on disk)."""
    return not _contract(app) and bool(artifact(app, PLAN, {}))


def _tests(app: "Q3TUIApp") -> list[dict]:
    """The tests as {tc_id, name, kind, requirement_ids, description, detail}: from the contract, or from the plan."""
    if _plain(app):
        return [{"tc_id": c.get("tc_id", ""), "name": c.get("name", ""), "kind": c.get("test_type") or "–", "requirement_ids": c.get("req_ids") or [],
                 "description": c.get("description", ""),
                 "detail": "\n".join([*([f"- group: {c['group']}" + (f" (with {', '.join(c['with_groups'])})" if c.get("with_groups") else "")] if c.get("group") else []),
                                      *([f"- functions: {', '.join(c['functions'])}"] if c.get("functions") else []),
                                      *(f"- case {r['id']} {r['function']} / {r['kind']}: {r.get('stimulus', '')} ⇒ {r.get('expect', '')}" for r in c.get("rows") or []),
                                      *([f"- random: {c['random']['domain']} × {c['random'].get('count', 100)} (oracle: {c['random'].get('oracle', '')})"] if c.get("random") else []),
                                      *([f"- observes: {c['observe']}"] if c.get("observe") else []),
                                      *(f"- FM{k}: {f}" for k, f in enumerate(c.get("failure_modes") or [], 1)),
                                      *([f"- only when `{c['conditional_param']}` is enabled"] if c.get("conditional_param") else [])])}
                for c in (artifact(app, PLAN, {}) or {}).get("test_cases", []) if isinstance(c, dict)]
    return [{**t, "kind": f"{t.get('kind', '')} · {t.get('milestone', '')}", "detail": (f"- objectives: {', '.join(t.get('objective_ids') or []) or '–'}\n- scoreboard rules: "
             f"{', '.join(t.get('rule_ids') or []) or '–'}" + (f"\n- only when `{t['conditional_param']}` is enabled" if t.get("conditional_param") else ""))}
            for t in _contract(app).get("tests", []) if isinstance(t, dict)]


def _test_rows(app: "Q3TUIApp") -> list[tuple]:
    plan = {c.get("tc_id"): c for c in (artifact(app, PLAN, {}) or {}).get("test_cases", []) if isinstance(c, dict)} if _plain(app) else {}

    def kind(t: dict) -> str:
        c = plan.get(t.get("tc_id")) or {}
        n = len(c.get("rows") or [])
        return str(t.get("kind", "")) + (f" · {n} case(s)" if n else "") + (" · random" if c.get("random") else "")

    reviews = _reviews(app) if plan else {}
    results = {t.get("tc_id"): t.get("status") for t in _runs(app)} if plan else {}
    # (Review and Result next to the id: a long name pushes the columns after it off the screen)
    return [(t.get("tc_id", ""), t.get("tc_id", ""), _review_cell(reviews.get(t.get("tc_id"))),
             _run_status(results.get(t.get("tc_id"))) if results.get(t.get("tc_id")) else "", t.get("name", ""), kind(t),
             str(len(t.get("requirement_ids") or [])), short(t.get("description", ""), 70)) for t in _tests(app)]


_REVIEW_STYLE = {"approved": "green", "new": "yellow", "changed": "yellow", "sent_back": "magenta", "dropped": "grey50"}


def _reviews(app: "Q3TUIApp") -> dict[str, str]:
    """Your review of each test of a streamed plan (tb.stream; empty otherwise: the plan's gate is the review)."""
    try:
        if not app.engine.project.cfg.tb.stream:
            return {}
        return app.ops.test_reviews()
    except Exception:  # noqa: BLE001 - a table cell never breaks the refresh
        return {}


def _review_cell(status: str | None) -> Text | str:
    return Text(status.replace("_", " "), _REVIEW_STYLE.get(status, "")) if status else ""


def _review_urgent(app: "Q3TUIApp") -> int:
    return sum(v in ("new", "changed") for v in _reviews(app).values())


class TestsTab(DataTab):
    """The tests of the plan. Streamed plan (tb.stream): a approve · A approve the group's tests not reviewed yet · b send back with a comment ·
    d drop — an approved test is built and simulated while the plan goes on."""

    BINDINGS = [Binding("a", "approve", "Approve"), Binding("A", "approve_group", "Approve group"),
                Binding("ctrl+a", "approve_all", "Approve all"), Binding("b", "send_back", "Send back"), Binding("d", "drop", "Drop")]

    def _test(self) -> str | None:
        key = self.current_key()
        return None if key is None or key.startswith(GROUP_KEY) else key

    def _group(self) -> str | None:
        key = self.current_key()
        if key is None:
            return None
        return key[len(GROUP_KEY):] if key.startswith(GROUP_KEY) else self._group_of.get(key)

    def _do(self, fn) -> None:
        try:
            self.app.log_info(fn())  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 - friendly message, never a traceback
            self.notify_error(exc)
        self.capp.refresh_all()

    def action_approve(self) -> None:
        tc = self._test()
        if tc:
            self._do(lambda: self.capp.ops.approve_tests([tc]))

    def action_approve_group(self) -> None:
        g = self._group()
        if g:
            self._do(lambda: self.capp.ops.approve_tests(group=g))

    def action_approve_all(self) -> None:  # (every test waiting for your review: new or changed; never one you sent back or dropped)
        self._do(lambda: self.capp.ops.approve_tests(all_waiting=True))

    def _comment(self, title: str, then, required: bool) -> None:
        from q3tui.tui.screens import TextPromptScreen

        tc = self._test()
        if not tc:
            return

        def done(text: str | None) -> None:
            if text is None or (required and not text.strip()):
                return
            self._do(lambda: then(tc, text))

        self.app.push_screen(TextPromptScreen(f"{title} {tc}", _test_detail(self.capp, tc)), done)

    def action_send_back(self) -> None:
        self._comment("Send back", lambda tc, text: self.capp.ops.send_back_test(tc, text), True)

    def action_drop(self) -> None:
        self._comment("Drop", lambda tc, text: self.capp.ops.drop_test(tc, text), False)


def _test_groups(app: "Q3TUIApp") -> list[tuple[str, str, list[str]]]:
    """The plain plan's groups, in its order, with their tests (a test of a group the plan does not list: a group of its own name)."""
    if not _plain(app):
        return []
    plan = artifact(app, PLAN, {}) or {}
    titles = {g["name"]: g.get("title", "") for g in plan.get("groups") or [] if isinstance(g, dict) and g.get("name")}
    members: dict[str, list[str]] = {n: [] for n in titles}
    for c in plan.get("test_cases") or []:
        if isinstance(c, dict) and c.get("group"):
            members.setdefault(c["group"], []).append(c.get("tc_id", ""))
    return [(n, titles.get(n, ""), keys) for n, keys in members.items() if keys or n in titles]


def _group_detail(app: "Q3TUIApp", name: str) -> str:
    plan = artifact(app, PLAN, {}) or {}
    g = next((g for g in plan.get("groups") or [] if isinstance(g, dict) and g.get("name") == name), {})
    tests = [c for c in plan.get("test_cases") or [] if isinstance(c, dict) and c.get("group") == name]
    m = next((m for m in plan.get("matrix") or [] if isinstance(m, dict) and m.get("group") == name), {})
    cells = m.get("cells") or []
    n = lambda s: sum(c.get("status") == s for c in cells)  # noqa: E731
    lines = [f"**group {name}**", "", g.get("title", ""), "",
             f"- tests: {len(tests)} · cases: {sum(len(c.get('rows') or []) for c in tests)} · random: {sum(1 for c in tests if c.get('random'))}"
             + f" · with other groups: {sum(1 for c in tests if c.get('with_groups'))}",
             f"- requirements: {', '.join(g.get('req_ids') or []) or '–'}"]
    for k, label in (("controls", "controls"), ("live_settings", "live settings"), ("random_domains", "random domains"), ("shares", "shares")):
        if g.get(k):
            lines.append(f"- {label}: {', '.join(g[k])}")
    if cells:
        lines.append(f"- matrix: {len(cells)} cell(s) — {n('covered')} covered · {n('na')} n/a · {n('missing')} missing")
        lines += [f"  - missing: {c.get('function') or '(group)'} / {c.get('kind')}" for c in cells if c.get("status") == "missing"]
    if g.get("not_applicable"):
        lines += ["", "**not applicable**"] + [f"- {x.get('function') or '(group)'} / {x.get('kind')}: {x.get('reason', '')}" for x in g["not_applicable"]]
    found = [f for f in plan.get("review") or [] if isinstance(f, dict) and f.get("tc_id") in {c.get("tc_id") for c in tests}]
    if found:
        lines += ["", "**plan review**"] + [f"- [{f.get('severity')}] {f.get('tc_id')}: {f.get('problem', '')}" for f in found]
    return "\n".join(lines)


def _test_detail(app: "Q3TUIApp", key: str) -> str:
    t = next((t for t in _tests(app) if t.get("tc_id") == key), None)
    if t is None:
        return ""
    return f"**{t.get('tc_id')} — {t.get('name')}** ({t.get('kind')})\n\n{t.get('description') or ''}\n\n- checks: {', '.join(t.get('requirement_ids') or []) or '–'}\n{t.get('detail', '')}"


def _spec_reqs(app: "Q3TUIApp") -> list[dict]:
    return [r for r in (artifact(app, "structured_spec.json", {}) or {}).get("requirements", []) if isinstance(r, dict) and r.get("req_id")]


def _requirements(app: "Q3TUIApp") -> list[dict]:
    """The requirements as {req_id, category, status, test_ids, text, detail}: the contract's own, or the spec's with the plan's coverage."""
    if not _plain(app):
        return [{**r, "test_ids": r.get("test_ids") or [],
                 "detail": (f"- status: {r.get('status', '')}{' — ' + r['status_reason'] if r.get('status_reason') else ''}\n- observability: {r.get('observability', '')}\n"
                            f"- tests: {', '.join(r.get('test_ids') or []) or '–'}\n- scoreboard rules: {', '.join(r.get('rule_ids') or []) or '–'}")}
                for r in _contract(app).get("requirements", []) if isinstance(r, dict) and r.get("req_id")]
    from q3tui.flows.dv.plain.plan import required_reqs

    spec = _spec_reqs(app)
    need = set(required_reqs({"requirements": spec}))
    left_out = {e.get("req_id"): e.get("reason", "") for e in ((artifact(app, PLAN, {}) or {}).get("excluded") or []) if isinstance(e, dict)}  # (the planner's: no simulation can check them)
    by: dict[str, list[str]] = {}
    for t in _tests(app):
        for r in t.get("requirement_ids") or []:
            by.setdefault(r, []).append(t["tc_id"])
    out = []
    for r in spec:
        rid = r["req_id"]
        status = "not_observable" if rid not in need else ("planned" if rid in by else "excluded" if rid in left_out else "open")
        why = " — static / assumption: not checked by simulation" if rid not in need else (f" — left out of simulation: {left_out[rid] or 'no reason given'}" if status == "excluded" else "")
        out.append({**r, "status": status, "test_ids": by.get(rid, []), "detail": f"- status: {status}{why}\n- tests: {', '.join(by.get(rid, [])) or '–'}"})
    return out


def _req_status(v) -> Text:
    return Text(str(v), "green" if v == "planned" else "red" if v in ("open", "blocked", "draft") else "grey50")


def _req_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(r["req_id"], r["req_id"], str(r.get("category", "")), _req_status(r.get("status", "")), ", ".join(r.get("test_ids") or []) or "–", short(r.get("text", ""), 70))
            for r in _requirements(app)]


def _req_detail(app: "Q3TUIApp", key: str) -> str:
    r = next((r for r in _requirements(app) if r["req_id"] == key), None)
    if r is None:
        return ""
    return f"**{key}** — {r.get('category', '')}\n\n{r.get('text', '')}\n\n{r.get('detail', '')}"


def _req_urgent(app: "Q3TUIApp") -> int:
    return sum(r.get("status") in ("open", "blocked", "draft") for r in _requirements(app))


# -- the plain testbench: the test cases with the compile result ---------------------------------------------------------------


def _cases(app: "Q3TUIApp") -> list[dict]:
    return [c for c in ((artifact(app, RESULT, {}) or {}).get("test_cases") or []) if isinstance(c, dict)]


def _compile_cell(c: dict) -> Text:
    st = c.get("compile_status")
    if st == "pass":
        return _tick(True)
    if st == "fail":
        return _tick(False)
    if st in ("writing", "reviewing"):  # (the tb step is writing it now)
        return Text(st + " …", "yellow")
    if st == "written":
        return Text("written", "cyan")  # (not compiled yet)
    return Text(st or "–", "grey50")  # queued / not selected / skipped (no RTL)


def _case_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(c.get("tc_id", ""), c.get("tc_id", ""), c.get("name", ""), str(len(c.get("req_ids") or [])), _tick(c.get("selected")), _compile_cell(c),
             short(c.get("description", ""), 70)) for c in _cases(app)]


def _case_detail(app: "Q3TUIApp", key: str) -> str:
    c = next((c for c in _cases(app) if c.get("tc_id") == key), None)
    if c is None:
        return ""
    return (f"**{c.get('tc_id')} — {c.get('name')}**\n\n{c.get('description') or ''}\n\n- checks: {', '.join(c.get('req_ids') or []) or '–'}\n"
            f"- file: `{c.get('file') or '(not selected: no file)'}`\n- compile: {c.get('compile_status', '–')}")


def _case_hint(app: "Q3TUIApp") -> int:
    return sum(1 for c in _cases(app) if c.get("compile_status") == "fail")


# -- the conformance of the RTL ------------------------------------------------------------------------------------


def _findings(app: "Q3TUIApp") -> list[dict]:
    conf = ((artifact(app, "dut_integration.json", {}) or {}).get("conformance") or {}).get("findings") or []
    val = (artifact(app, "dv_validation.json", {}) or {}).get("findings") or []
    return [{**f, "id": f.get("id") or f"VAL-{n + 1:03d}", "text": f.get("text") or f.get("message", "")} for n, f in enumerate([*conf, *val]) if isinstance(f, dict)]


def _sev(v) -> Text:
    return Text(str(v), "red" if v == "error" else "yellow" if v == "warning" else "grey50")


def _finding_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(f["id"], f["id"], _sev(f.get("severity", "")), str(f.get("code", "")), short(f["text"], 90)) for f in _findings(app)]


def _finding_detail(app: "Q3TUIApp", key: str) -> str:
    f = next((f for f in _findings(app) if f["id"] == key), None)
    return "" if f is None else f"**{key}** — {f.get('severity', '')} {f.get('code', '')}\n\n{f['text']}"


def _finding_urgent(app: "Q3TUIApp") -> int:
    return sum(f.get("severity") == "error" for f in _findings(app))


# -- the open regions of the testbench, the evidence of the runs ----------------------------------------------------------------------


def _items(app: "Q3TUIApp") -> list[dict]:
    return [i for i in (artifact(app, "dv_worklist.json", {}) or {}).get("items", []) if isinstance(i, dict)]


def _item_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(i.get("id", ""), i.get("id", ""), str(i.get("kind", "")), str(i.get("owner", "")), _tick(not i.get("open")), f"{i.get('file', '')}:{i.get('line', '')}")
            for i in _items(app)]


def _item_detail(app: "Q3TUIApp", key: str) -> str:
    i = next((i for i in _items(app) if i.get("id") == key), None)
    return "" if i is None else (f"**{key}** — {i.get('kind', '')}\n\n- file: `{i.get('file', '')}:{i.get('line', '')}`\n- owner: {i.get('owner', '')}\n"
                                  f"- {'open (a DV_TODO region the agent or you implement)' if i.get('open') else 'implemented'}")


def _item_urgent(app: "Q3TUIApp") -> int:
    return int(((artifact(app, "dv_worklist.json", {}) or {}).get("summary") or {}).get("open") or 0)


def _evidence(app: "Q3TUIApp") -> list[dict]:
    return [e for e in (artifact(app, "dv_evidence.json", {}) or {}).get("entries", []) if isinstance(e, dict)]


def _status(v) -> Text:
    return Text(str(v), "green" if v == "PASS" else "red" if v in ("FAIL", "NOT_RUN") else "yellow")


def _evidence_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(e.get("id", ""), e.get("id", ""), str(e.get("kind", "")), str(e.get("name", "")), _status(e.get("status", "")),
             "–" if e.get("uvm_error") is None else f"{e.get('uvm_error')}/{e.get('uvm_fatal')}", str(e.get("log", ""))) for e in _evidence(app)]


def _evidence_detail(app: "Q3TUIApp", key: str) -> str:
    e = next((e for e in _evidence(app) if e.get("id") == key), None)
    return "" if e is None else (f"**{key}** — {e.get('kind', '')} `{e.get('name', '')}`: {e.get('status', '')}\n\n{e.get('note') or ''}\n\n- command: `{e.get('command', '')}`\n"
                                  f"- return code {e.get('returncode')}, {e.get('duration_s')} s, seed {e.get('seed')}\n- log: `{e.get('log', '')}`")


def _evidence_urgent(app: "Q3TUIApp") -> int:
    return sum(e.get("status") not in ("PASS",) for e in _evidence(app))


# -- the tests of a run (plain testbench): live while simulate runs --------------------------------------------------------------------------


LIVE = "dv_test_results.json"
_RUN_STYLE = {"PASS": "green", "FAIL": "red", "ERROR": "red", "NOT_RUN": "grey50", "TIMEOUT": "yellow", "BLOCKED": "yellow", "RUNNING": "cyan", "PENDING": "grey50"}
_RUN_ORDER = ("PASS", "FAIL", "TIMEOUT", "BLOCKED", "ERROR", "NOT_RUN", "RUNNING", "PENDING", "–")
_BAD = ("FAIL", "TIMEOUT", "BLOCKED", "ERROR")  # (NOT_RUN is no new result, not a bad one: grey, with the result it had before)


def _alive(pid) -> bool:
    import os

    try:
        os.kill(int(pid), 0)
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError):
        return False
    return True


def _runs(app: "Q3TUIApp") -> list[dict]:
    """Every selected test of the plain testbench with its status in the current or the last run of `simulate` (dv_test_results.json, rewritten as each test
    starts and ends); a test of the plan not in that run: `–`. A run whose process is gone before it ended (killed) left its tests PENDING / RUNNING: not run."""
    data = artifact(app, LIVE, {}) or {}
    stopped = not data.get("ended") and not _alive(data.get("pid"))
    tests = []
    for t in data.get("tests") or []:
        if isinstance(t, dict):
            tests.append({**t, "status": "NOT_RUN", "note": "the run was stopped before this test finished"} if stopped and t.get("status") in ("PENDING", "RUNNING") else t)
    have = {t.get("tc_id") for t in tests}
    plan = [c for c in (artifact(app, RESULT, {}) or {}).get("test_cases") or [] if isinstance(c, dict) and c.get("selected") and c.get("tc_id") not in have]
    return [*tests, *({"tc_id": c.get("tc_id", ""), "name": c.get("name", ""), "req_ids": c.get("req_ids") or [], "status": "–"} for c in plan)]


def _run_status(v) -> Text:
    return Text(str(v or "–"), _RUN_STYLE.get(str(v), "grey50"))


def _mmss(s) -> str:
    return "" if s is None else f"{int(s) // 60}:{int(s) % 60:02d}"


def _elapsed(t: dict) -> float | None:
    import time

    if t.get("status") == "RUNNING" and t.get("t0"):
        return time.time() - float(t["t0"])
    return float(t["duration_s"]) if t.get("duration_s") is not None else None


def _run_time(t: dict) -> str:
    return _mmss(_elapsed(t))


def _time_cell(t: dict) -> Text:
    late = t.get("status") == "RUNNING" and t.get("est_s") and (_elapsed(t) or 0) > 1.5 * float(t["est_s"]) + 30  # (past its estimate: a hang?)
    return Text(_run_time(t), "yellow" if late else "")


def _status_cell(t: dict) -> Text:
    """A test not run this time (stopped, not started): grey, with its result before — NOT_RUN is no new information, not a failure (rv32iv: 136
    tests that had passed showed a red NOT_RUN)."""
    if t.get("status") == "NOT_RUN":
        cell = Text("NOT_RUN", "grey50")
        if t.get("last") and t["last"] != "NOT_RUN":
            cell.append(f" ({t['last']} before)", _RUN_STYLE.get(str(t["last"]), "grey50"))
        return cell
    return _run_status(t.get("status"))


def _run_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(t.get("tc_id", ""), t.get("tc_id", ""), str(t.get("name", "")), _status_cell(t), _time_cell(t), _mmss(t.get("est_s")),
             _run_status(t.get("last")), short(t.get("note") or "", 80)) for t in _runs(app)]


def _time_left(app: "Q3TUIApp", tests: list[dict]) -> float | None:
    """Seconds until the run ends, from the estimates (the run before's times; a test without one: their median): the running tests' rest and the
    pending ones in their start order on the run's slots, each on the first slot free. None: nothing runs, or no estimate at all."""
    import time

    active = [t for t in tests if t.get("status") in ("RUNNING", "PENDING")]
    known = sorted(float(t["est_s"]) for t in tests if t.get("est_s"))
    if not active or not known:
        return None
    typical = known[len(known) // 2]

    def est(t: dict) -> float:
        return float(t.get("est_s") or typical)

    now = time.time()
    slots = [max(0.0, est(t) - (now - float(t["t0"]))) for t in active if t["status"] == "RUNNING" and t.get("t0")]
    data = artifact(app, LIVE, {}) or {}
    slots += [0.0] * max(0, int(data.get("jobs") or 1) - len(slots))
    order = {tc: i for i, tc in enumerate(data.get("order") or [])}
    for t in sorted((t for t in active if t["status"] == "PENDING"), key=lambda t: order.get(t.get("tc_id"), len(order))):
        i = min(range(len(slots)), key=slots.__getitem__)
        slots[i] += est(t)
    return max(slots)


def _run_detail(app: "Q3TUIApp", key: str) -> str:
    t = next((t for t in _runs(app) if t.get("tc_id") == key), None)
    if t is None:
        return ""
    lines = [f"**{key} — {t.get('name', '')}**: {t.get('status') if t.get('status') != '–' else 'not run yet'}", "", t.get("note") or "",
             f"- requirements: {', '.join(t.get('req_ids') or []) or '–'}"]
    if _run_time(t):
        lines.append(f"- time: {_run_time(t)}{' (running)' if t.get('status') == 'RUNNING' else ''}")
    if t.get("est_s"):
        lines.append(f"- estimate: {_mmss(t['est_s'])} (its time in the run before)")
    if t.get("last"):
        lines.append(f"- the run before: {t['last']}")
    if t.get("log"):
        lines.append(f"- log: `{t['log']}`")
    v = next((v for v in _verdicts(app) if v.get("id") == key), None)
    if v is not None and t.get("status") in _BAD:
        lines.append(f"- last triage: {v.get('verdict')} {_WHERE.get(v.get('verdict', ''), '')}{' (' + v['module'] + ')' if v.get('module') else ''}: {v.get('summary', '')}")
    return "\n".join(lines)


def _run_urgent(app: "Q3TUIApp") -> int:
    return sum(t.get("status") in _BAD for t in _runs(app))


def _run_summary(app: "Q3TUIApp") -> str:
    from collections import Counter

    tests = _runs(app)
    if not tests:
        return ""
    n = Counter(t.get("status") for t in tests)
    left = _time_left(app, tests)
    nr = Counter(t.get("last") for t in tests if t.get("status") == "NOT_RUN" and t.get("last") and t["last"] != "NOT_RUN")

    def label(s: str) -> str:
        if s == "–":
            return "not run yet"
        if s == "NOT_RUN":
            return "not run this time" + (" (before: " + ", ".join(f"{v} {k}" for k, v in nr.most_common()) + ")" if nr else "") + \
                " — the next run of simulate runs them"
        return s
    return (f"{len(tests)} tests: " + " · ".join(f"{n[s]} {label(s)}" for s in _RUN_ORDER if n[s])
            + ("" if left is None else " · " + ("< 1 min left" if left < 60 else f"≈ {round(left / 60)} min left")))


# -- the test programs (prepare) ------------------------------------------------------------------------------------------------------


def _programs(app: "Q3TUIApp") -> list[dict]:
    return [t for t in ((artifact(app, "sw_manifest.json", {}) or {}).get("tests") or []) if isinstance(t, dict)]


def _program_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(t.get("tc_id", ""), t.get("tc_id", ""), str(t.get("status", "")), str(len(t.get("files") or [])),
             ", ".join((t.get("missing") or []) + (t.get("external") or []))[:80], str(t.get("note", ""))[:80]) for t in _programs(app)]


def _program_detail(app: "Q3TUIApp", key: str) -> str:
    t = next((t for t in _programs(app) if t.get("tc_id") == key), None)
    man = artifact(app, "sw_manifest.json", {}) or {}
    if t is None:
        return ""
    lines = [f"**{key}**: {t.get('status', '')} (in `{man.get('prog_dir', '')}`)", "", t.get("note") or ""]
    for title, k in (("Files the build makes", "files"), ("Missing after the build", "missing"), ("Only you can provide", "external")):
        if t.get(k):
            lines += ["", f"{title}:", *(f"- `{f}`" for f in t[k])]
    return "\n".join(lines)


def _program_urgent(app: "Q3TUIApp") -> int:
    return sum(t.get("status") != "ready" for t in _programs(app))


# -- the triage of the failing tests ---------------------------------------------------------------------------------------------


def _verdicts(app: "Q3TUIApp") -> list[dict]:
    return [v for v in ((artifact(app, "dv_triage.json", {}) or {}).get("verdicts") or []) if isinstance(v, dict)]


_WHERE = {"tb_bug": "→ tb", "rtl_bug": "→ rtl flow", "spec_issue": "→ you (spec)", "unsure": "→ you"}


def _verdict_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(v.get("id", ""), v.get("id", ""), Text(str(v.get("verdict", "")), "red" if v.get("verdict") == "rtl_bug" else "yellow"), _WHERE.get(v.get("verdict", ""), ""),
             str(v.get("module") or "–"), short(v.get("summary", ""), 80)) for v in _verdicts(app)]


def _verdict_detail(app: "Q3TUIApp", key: str) -> str:
    v = next((v for v in _verdicts(app) if v.get("id") == key), None)
    if v is None:
        return ""
    return f"**{key}** — {v.get('verdict')} {_WHERE.get(v.get('verdict', ''), '')}\n\n{v.get('summary', '')}\n\n- request: {v.get('request') or '–'}" + (f"\n- RTL module: {v['module']}" if v.get("module") else "")


def _verdict_urgent(app: "Q3TUIApp") -> int:
    return sum(v.get("verdict") in ("rtl_bug", "spec_issue", "unsure") for v in _verdicts(app))


# -- hand-offs: what the dv flow sent to another step or flow and still waits for (flows/dv/handoff.py) ---------------------------------------


def _handoffs(app: "Q3TUIApp") -> list[dict]:
    from q3tui.flows.dv import handoff

    try:
        return handoff.pending(app.engine)
    except Exception:
        return []


_COV_CACHE: dict = {}


def _coverage(app: "Q3TUIApp") -> dict | None:
    """The functional coverage now (coverage.current), recomputed only when its files or the goal change."""
    from q3tui.flows.dv.plain import coverage as fcov

    sd = app.project.schemas_dir
    key = (str(sd), getattr(app.project.cfg.tb, "coverage", True), getattr(app.project.cfg.tb, "coverage_goal", 100.0),
           *((f.stat().st_mtime_ns if f.is_file() else 0) for f in (sd / fcov.MODEL, sd / fcov.RESULTS, sd / fcov.EXCLUDED)))
    if _COV_CACHE.get("key") != key:
        try:
            cur = fcov.current(app.project)
        except Exception:  # noqa: BLE001  (a file being written: shown at the next refresh)
            cur = None
        _COV_CACHE.update(key=key, cur=cur)
    return _COV_CACHE["cur"]


def _pct_text(v: float, goal: float) -> Text:
    return Text(f"{v:g}%", "green" if v >= goal else "yellow" if v >= goal / 2 else "red")


def _covitem_rows(app: "Q3TUIApp") -> list[tuple]:
    cur = _coverage(app)
    if not cur:
        return []
    return [(f"{g['group']}.{i['name']}", i["name"], i["kind"], f"{i['hit']}/{i['bins']}", _pct_text(i["pct"], cur["goal"]),
             short(", ".join(i["holes"]) or "–", 90)) for g in cur["groups"] for i in g["items"]]


def _covitem_groups(app: "Q3TUIApp") -> list[tuple[str, str, list[str]]]:
    cur = _coverage(app)
    if not cur:
        return []
    return [(g["group"], f"{g['pct']:g}%" + ("" if g["sampled"] else " — never sampled") + (f" · {', '.join(g['req_ids'])}" if g["req_ids"] else ""),
             [f"{g['group']}.{i['name']}" for i in g["items"]]) for g in cur["groups"]]


def _covgroup_detail(app: "Q3TUIApp", name: str) -> str:
    from q3tui.flows.dv.plain import coverage as fcov

    cur = _coverage(app)
    g = next((g for g in (cur or {}).get("groups") or [] if g["group"] == name), None)
    if g is None:
        return ""
    m = next((x for x in fcov.model(app.project) if x.name == name), None)
    holes = fcov.holes_text(g, m)
    return (f"**{name}** — {g['pct']:g}% (goal {cur['goal']:g}%)\n\n" + (f"- sampled at: {m.sample_at}\n" if m else "")
            + f"- requirements: {', '.join(g['req_ids']) or '–'}\n- tests that sampled it ({len(g['tests'])}): {', '.join(g['tests'][:40]) or 'none'}"
            + ("\n\n**Never sampled**: no passing test reached its `sample(...)` call." if not g["sampled"] else "")
            + (f"\n\n**Holes**: {holes}" if holes else "") + (f"\n\n{m.notes}" if m and m.notes else ""))


def _covitem_detail(app: "Q3TUIApp", key: str) -> str:
    from q3tui.flows.dv.plain import coverage as fcov

    cur = _coverage(app)
    name, _, item = key.partition(".")
    g = next((g for g in (cur or {}).get("groups") or [] if g["group"] == name), None)
    i = next((i for i in (g or {}).get("items") or [] if i["name"] == item), None)
    if i is None:
        return ""
    m = next((x for x in fcov.model(app.project) if x.name == name), None)
    p = next((p for p in (m.points if m else []) if p.name == item), None)
    bins = "".join(f"\n- `{b.name}` ({b.kind}) {{{b.values}}}" for b in p.bins) if p else ""
    out = [f"**{key}** — {i['kind']}: {i['hit']}/{i['bins']} bins hit, {i['pct']:g}%" + (f"\n\n{p.what}" if p else "")]
    if bins:
        out.append("Bins:" + bins)
    out.append("Hits (over every passing test): " + (", ".join(f"`{b}` {n}" for b, n in sorted(i["counts"].items(), key=lambda kv: -kv[1])[:60]) or "none"))
    out.append("Holes: " + (", ".join(f"`{h}`" for h in i["holes"]) or "none"))
    left = [b for b in cur.get("excluded") or [] if b.startswith(f"{key} ")]
    if left:
        out.append("Left out by you: " + ", ".join(left))
    return "\n\n".join(out)


def _fcov_summary(app: "Q3TUIApp") -> str:
    cur = _coverage(app)
    if not cur:
        return ""
    return (f"functional coverage {cur['score']:g}% (goal {cur['goal']:g}%)" + (f" · below: {len(cur['below'])} group(s)" if cur["below"] else "")
            + (f" · {len(cur['mismatches'])} disagreement(s) with the simulator" if cur.get("mismatches") else ""))


def _fcov_urgent(app: "Q3TUIApp") -> int:
    cur = _coverage(app)
    return len(cur["below"]) if cur else 0


def _handoff_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(str(k), Text(f"{h['target']}", "magenta" if h["other"] else ""), Text(h["where"], "magenta bold" if h["other"] else "grey50"),
             h["unit"] or "–", ", ".join(h["tests"]) or "–", short(h["text"], 90)) for k, h in enumerate(_handoffs(app))]


def _handoff_detail(app: "Q3TUIApp", key: str) -> str:
    hs = _handoffs(app)
    try:
        h = hs[int(key)]
    except (ValueError, IndexError):
        return ""
    run = (f"Run the {h['where']} (TUI: switch flow, or `q3tui --flow {h['where'].removesuffix(' flow')} run`), then this flow again: "
           "tb and simulate rerun on the new RTL.") if h["other"] else "This flow's run takes it by itself (the step is out of date)."
    return (f"**→ {h['target']}{':' + h['unit'] if h['unit'] else ''}** ({h['where']})\n\n- tests: {', '.join(h['tests']) or '–'}\n\n{h['text']}\n\n{run}")


def _handoff_urgent(app: "Q3TUIApp") -> int:
    return sum(h["other"] for h in _handoffs(app))


def _handoff_summary(app: "Q3TUIApp") -> str:
    hs = _handoffs(app)
    other = [h for h in hs if h["other"]]
    return (f"{len(other)} waiting in another flow (you run it) · {len(hs) - len(other)} for this flow's steps (its run takes them)") if hs else ""


# -- the sign-off: mutation and the verification report --------------------------------------------------------------------------------


def _mutation(app: "Q3TUIApp") -> dict:
    return artifact(app, "dv_mutation.json", {}) or {}


def _mutant_rows(app: "Q3TUIApp") -> list[tuple]:
    d = _mutation(app)
    out = []
    for m in d.get("mutants") or []:
        r = (d.get("results") or {}).get(m["id"]) or {}
        v = (d.get("survivors") or {}).get(m["id"]) or {}
        st = r.get("status", "–")
        style = "green" if st == "caught" else "red" if st == "survived" and v.get("verdict") != "equivalent" else "dim"
        out.append((m["id"], m["id"], ", ".join(m.get("req_ids") or []) or "–", Text(st + (" (equivalent)" if v.get("verdict") == "equivalent" else ""), style),
                    r.get("by") or "–", short(m.get("description", ""), 80)))
    return out


def _mutant_detail(app: "Q3TUIApp", key: str) -> str:
    d = _mutation(app)
    m = next((m for m in d.get("mutants") or [] if m["id"] == key), None)
    if m is None:
        return ""
    r = (d.get("results") or {}).get(key) or {}
    v = (d.get("survivors") or {}).get(key) or {}
    lines = [f"**{key}** — {r.get('status', '–')} ({', '.join(m.get('req_ids') or []) or 'no REQ'}, {m.get('kind') or 'bug'})", "", m.get("description", ""), "",
             f"`{m['file']}`:", "```diff", *[f"- {ln}" for ln in m["find"].splitlines()], *[f"+ {ln}" for ln in m["replace"].splitlines()], "```"]
    if r.get("by"):
        lines += ["", f"caught by {r['by']}: {r.get('check', '')}"]
    if v:
        lines += ["", f"review (AI, advisory): **{v.get('verdict')}** — {v.get('reason', '')}", *([f"", f"asked of the testbench: {v['request']}"] if v.get("request") else [])]
    return "\n".join(lines)


def _mutant_urgent(app: "Q3TUIApp") -> int:
    d = _mutation(app)
    eq = set(d.get("equivalent") or [])
    return sum(((d.get("results") or {}).get(m["id"]) or {}).get("status") == "survived" and m["id"] not in eq for m in d.get("mutants") or [])


def _mutant_summary(app: "Q3TUIApp") -> str:
    d = _mutation(app)
    s = d.get("score") or {}
    if d.get("status") != "done":
        return f"mutation: {d.get('status', 'not run')}" + (f" — {d['note']}" if d.get("note") else "")
    return (f"score {s.get('score')} (threshold {s.get('threshold')}): {s.get('caught')} caught, {s.get('survived')} survived, {s.get('equivalent')} equivalent, "
            f"{(s.get('mutants') or 0) - (s.get('compiled') or 0)} not compiled · requirements below the threshold: {s.get('below_threshold')}")


def _report(app: "Q3TUIApp") -> dict:
    return artifact(app, "dv_verification_report.json", {}) or {}


def _cov_rows(app: "Q3TUIApp") -> list[tuple]:
    style = {"verified": "green", "partial": "yellow", "failing": "red", "uncovered": "red", "not_run": "yellow"}
    return [(c["req_id"], c["req_id"], Text(c["status"], style.get(c["status"], "dim")), f"{c['tests_passed']}/{c['tests_total']}",
             "–" if c.get("mutation_score") is None else str(c["mutation_score"]), str(c.get("mutants", 0))) for c in _report(app).get("coverage_summary") or []]


def _cov_detail(app: "Q3TUIApp", key: str) -> str:
    d = _report(app)
    tests = [t for t in d.get("tc_results") or [] if key in t.get("req_ids", [])]
    notes = [x for x in d.get("not_verified") or [] if x.startswith(key + ":") or any(x.startswith(t["tc_id"] + ":") for t in tests)]
    return "\n".join([f"**{key}**", "", *(f"- {t['tc_id']} `{t['name']}` [{t['test_type']}]: {t['status']}" for t in tests),
                      *(["", "Not verified:", *(f"- {x}" for x in notes)] if notes else [])])


def _cov_urgent(app: "Q3TUIApp") -> int:
    return sum(c["status"] in ("failing", "uncovered", "partial") for c in _report(app).get("coverage_summary") or [])


# -- signoff: what blocks it, and what you accepted ---------------------------------------------------------------------------------------


def _blocker_rows(app: "Q3TUIApp") -> list[tuple]:
    from q3tui.flows.dv.plain import accept

    d = _report(app)
    mine = accept.load(app.engine.project)
    ids = {r["text"]: r["id"] for r in d.get("signoff_acceptable") or []}
    # (accepted or taken back since the report: shown at once, the gate follows when signoff ran again)
    out = []
    for x in d.get("signoff_blockers") or []:
        i = ids.get(x)
        state = Text("accepted (run signoff)", "cyan") if i in mine else Text("yours to judge", "yellow") if i else Text("fix / run again", "red")
        out.append((i or x, i or "–", state, short(x, 110)))
    return out + [(r["id"], r["id"], Text("accepted", "green") if r["id"] in mine else Text("taken back (run signoff)", "yellow"), short(r["text"], 110))
                  for r in d.get("signoff_accepted") or []]


def _blocker_detail(app: "Q3TUIApp", key: str) -> str:
    from q3tui.flows.dv.plain import accept

    d = _report(app)
    row = next((r for r in [*(d.get("signoff_acceptable") or []), *(d.get("signoff_accepted") or [])] if r["id"] == key), None)
    if row is None:
        return f"{key}\n\nThis is about the evidence: fix it or run the step again. It cannot be accepted."
    mine = accept.load(app.engine.project).get(key)
    return f"**{key}**\n\n{row['text']}\n\n" + (f"Accepted {mine.get('at', '')}: {mine['reason']}" if mine else
                                               "Fix it, or press a to accept it with your reason. It blocks again when the finding or its test changes.")


def _blocker_urgent(app: "Q3TUIApp") -> int:
    from q3tui.flows.dv.plain import accept

    mine = accept.load(app.engine.project)
    return sum(r["id"] not in mine for r in _report(app).get("signoff_acceptable") or [])


class BlockersTab(DataTab):
    """What blocks the sign-off: a accept a finding with your reason · w take an acceptance back."""

    BINDINGS = [Binding("a", "accept", "Accept"), Binding("w", "withdraw", "Take back")]

    def _do(self, fn) -> None:
        try:
            self.app.log_info(fn())  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 - friendly message, never a traceback
            self.notify_error(exc)
        self.capp.refresh_all()

    def action_accept(self) -> None:
        from q3tui.tui.screens import TextPromptScreen

        key = self.current_key()
        if key is None:
            return
        if key not in {r["id"] for r in _report(self.capp).get("signoff_acceptable") or []}:
            self.capp.notify("this one cannot be accepted: fix it or run the step again")
            return

        def done(text: str | None) -> None:
            if text and text.strip():
                self._do(lambda: self.capp.ops.accept_finding(key, text))

        self.app.push_screen(TextPromptScreen(f"Accept {key}: why?", _blocker_detail(self.capp, key)), done)

    def action_withdraw(self) -> None:
        key = self.current_key()
        if key is not None:
            self._do(lambda: self.capp.ops.withdraw_acceptance(key))


# -- dvspec: the DV spec's test plan groups and the traceability -------------------------------------------------------------------------


def _dv(app: "Q3TUIApp") -> dict:
    return artifact(app, "dv_spec.json", {}) or {}


def _dv_tests(app: "Q3TUIApp") -> dict[str, int]:
    out: dict[str, int] = {}
    for c in (artifact(app, "test_plan.json", {}) or {}).get("test_cases") or []:
        if c.get("selected", True):
            out[c.get("group") or ""] = out.get(c.get("group") or "", 0) + 1
    return out


def _dvgroup_rows(app: "Q3TUIApp") -> list[tuple]:
    n = _dv_tests(app)
    pri = {"high": "red", "medium": "yellow", "low": "dim"}
    return [(g["name"], g["name"], Text(short(g.get("priority") or "–", 24), pri.get((g.get("priority") or "").split()[0].lower() if g.get("priority") else "", "")),
             short(g.get("level") or "–", 20), short(g.get("checker") or "–", 40), short(g.get("method") or "–", 24),
             ", ".join(g.get("features") or []) or "–", str(len(g.get("req_ids") or [])), str(n.get(g["name"], 0))) for g in _dv(app).get("groups") or []]


def _dvgroup_detail(app: "Q3TUIApp", key: str) -> str:
    g = next((g for g in _dv(app).get("groups") or [] if g["name"] == key), None)
    if g is None:
        return ""
    lines = [f"**{g['name']}** — {g.get('title', '')}", ""]
    for k in ("priority", "level", "checker", "method"):
        lines.append(f"- {k}: {g.get(k) or '–'}")
    lines.append(f"- spec features: {', '.join(g.get('features') or []) or '–'}")
    lines.append(f"- requirements: {', '.join(g.get('req_ids') or [])}")
    for k in ("controls", "live_settings", "random_domains", "random_constraints", "combinations", "shares"):
        if g.get(k):
            lines.append(f"- {k.replace('_', ' ')}: " + "; ".join(g[k]))
    for x in g.get("not_applicable") or []:
        lines.append(f"- not needed: {x.get('function') or 'group'} / {x.get('kind')} — {x.get('reason')}")
    return "\n".join(lines)


def _dvgroup_urgent(app: "Q3TUIApp") -> int:
    return sum(not (g.get("level") and g.get("checker")) for g in _dv(app).get("groups") or [])


def _trace(app: "Q3TUIApp") -> list[dict]:
    from q3tui.flows.dv.plain import dvspec

    try:
        return dvspec.trace(app.engine)  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - a view
        return []


def _trace_rows(app: "Q3TUIApp") -> list[tuple]:
    style = {"PASS": "green", "FAIL": "red", "no test": "red", "partial": "yellow", "not run": "yellow", "excluded": "dim"}
    return [(r["req_id"], r["feature"] or "–", r["req_id"], r["group"] or "–", short(", ".join(r["tests"]) or r["reason"] or "–", 60),
             Text(r["result"], style.get(r["result"], ""))) for r in _trace(app)]


def _trace_detail(app: "Q3TUIApp", key: str) -> str:
    r = next((r for r in _trace(app) if r["req_id"] == key), None)
    return "" if r is None else (f"**{key}** ({r['feature'] or 'no feature'}) → group {r['group'] or '–'} → {', '.join(r['tests']) or 'no test'}: {r['result']}"
                                 + (f"\n\nnot simulated: {r['reason']}" if r["reason"] else ""))


def _trace_urgent(app: "Q3TUIApp") -> int:
    return sum(r["result"] in ("no test", "FAIL") for r in _trace(app))


def _dvsec(app: "Q3TUIApp") -> list[dict]:
    from q3tui.flows.dv.plain import dvspec

    try:
        return dvspec.section_states(app.engine)  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001 - a view
        return []


def _dvsec_status(s: dict) -> Text:
    if s["code"]:
        return Text("code (plan / results)", "dim")
    if not s["written"]:
        return Text("◌ missing", "grey50")
    parts, style = (["✔ reviewed"], "green") if s["reviewed"] else (["◌ not reviewed"], "yellow")
    if s["edited"]:
        parts.append("✎ edited")
        style = "cyan" if not s["reviewed"] else style
    if s["pending"]:
        parts.append("↻ change pending")
        style = "magenta"
    return Text(" ".join(parts), style)


def _dvsec_urgent(app: "Q3TUIApp") -> int:
    return sum(s["written"] and not s["code"] and not s["reviewed"] for s in _dvsec(app))


class DvSectionsPanel(SectionsPanel):
    """The spec's Sections tab (q3tui/tui/views.SectionsPanel: same layout, keys and feedback box) on the DV spec: the template's sections
    (spec/dv_template.yaml) next to their text in dv_spec.json — Enter edit · v reviewed · w feedback (a change request scoped to the section,
    ctrl+s sends) · C comment · n add · d delete · [ ] move · E template. The code sections (test inventory, results, coverage) are shown, not
    edited or reviewed."""

    def __init__(self, tab=None, **kw):
        super().__init__(classes="refreshable", **kw)
        self.tab = tab

    def on_mount(self) -> None:  # (Textual runs SectionsPanel.on_mount too: its columns)
        self.query_one(".hint", Static).update("Enter edit · v reviewed · w feedback · C comment · n add · d delete · [ ] move · E template")

    def _states(self) -> list[dict]:
        return _dvsec(self.capp)

    def _spec_sections(self) -> dict[str, tuple[str, str]]:
        return {s["id"]: (s["title"], s["body"]) for s in self._states() if s["body"]}

    def refresh_view(self) -> None:
        from q3tui.tui.views import fill_table

        table = self.query_one(DataTable)
        fill_table(table, [(s["id"], str(s["n"]), s["title"], Text("code", "grey50") if s["code"] else Text("req", "white"), _dvsec_status(s))
                           for s in self._states()])
        if table.row_count:
            self._show(self._selected())

    def comment_target(self) -> tuple[str, str] | None:
        sid = self._selected()
        if sid is None:
            return None
        title, body = self._spec_sections().get(sid, (sid, ""))
        return f'`docs/dv_spec.md`, section "{title}" ({sid})', body.strip()

    def _show(self, sid: str | None) -> None:
        from q3tui.tui.views import set_markdown

        s = next((x for x in self._states() if x["id"] == sid), None)
        if s is None:
            return
        text = _dvsec_status(s).plain
        hints = []
        if s["code"]:
            hints.append("written by code from the test plan, the simulation and the sign-off (docs/dv_spec.md)")
        elif not s["written"]:
            hints.append("written on the next dvspec run (r)")
        elif not s["reviewed"]:
            hints.append("v to mark reviewed")
        parts = [f"**{text}**" + (f" — {'; '.join(hints)}" if hints else "")]
        if s["guidance"] and not s["code"]:
            parts.append(f"_template guidance:_ {s['guidance']}")
        if s["body"]:
            parts += [f"## {s['n']}. {s['title']}", s["body"]]
        set_markdown(self.query_one(Markdown), "\n\n".join(parts))
        self._show_feedback(s["id"], s["title"])

    def _pending_feedback(self, title: str) -> list[str]:
        prefix = f"in section '{title.lower()}':"
        return [f for f in self.capp.engine.state.feedback.get("dvspec", []) if f.lower().startswith(prefix)]

    def _code(self, sid: str | None) -> bool:
        from q3tui.flows.dv.plain import dvspec

        if sid in dvspec.CODE_SECTIONS:
            self.capp.notify("this section is written by code (the test plan, the simulation, the sign-off)")
            return True
        return False

    def action_send_feedback(self) -> None:
        from textual.widgets import TextArea

        sid = self._fb_sid
        box = self.query_one("#spec-feedback-text", TextArea)
        text = box.text.strip()
        if not sid or not text:
            self.capp.notify("write what should change in this section first (w), then ctrl+s", severity="warning")
            return
        if self._code(sid):
            return
        title = next((s["title"] for s in self._states() if s["id"] == sid), sid)
        box.load_text("")
        self._drafts.pop(sid, None)
        self._do(self.capp.ops.request_change, "dvspec", text, title)
        self.query_one(DataTable).focus()

    def action_review(self) -> None:
        from q3tui.flows.dv.plain import dvspec

        s = next((x for x in self._states() if x["id"] == self._selected()), None)
        if s is None or self._code(s["id"]):
            return
        if not s["body"]:
            self.capp.notify("this section is not written yet")
            return
        self._do(lambda: (dvspec.mark_reviewed(self.capp.engine, s["id"], not s["reviewed"]),
                          f"DV spec: section '{s['title']}' marked {'not reviewed' if s['reviewed'] else 'reviewed'}")[1])
        left = [x for x in self._states() if not x["code"] and x["written"] and not x["reviewed"]]
        if not s["reviewed"] and not left and self.capp.engine.evaluate(self.capp.engine.by_name["dvspec"]).gate == "open":
            self.capp.log_info("all sections reviewed — press a to approve the DV spec")

    def on_data_table_row_selected(self, event: DataTable.RowSelected) -> None:
        """Enter: edit this section's text right here."""
        from q3tui.flows.dv.plain import dvspec
        from q3tui.tui.screens import EditScreen

        event.stop()
        sid = event.row_key.value
        if self._code(sid):
            return
        title, body = self._spec_sections().get(sid, (None, ""))
        if title is None:
            self.capp.notify("this section is not written yet — run dvspec (r)")
            return

        def done(values: dict | None) -> None:
            if values is not None and values["body"].strip() != body.strip():
                self._do(lambda: (dvspec.set_section(self.capp.engine, sid, values["body"]), f"DV spec: edited section '{title}'")[1])

        self.capp.push_screen(EditScreen(f"Edit section: {title}", [("body", "Markdown", body, "text")],
                                         "ctrl+s to save · Esc to cancel · the section shows as ✎ edited"), done)

    # -- the template (spec/dv_template.yaml): as the spec's --

    def action_add(self) -> None:
        from q3tui.flows.dv.plain import dvspec

        after = self._selected()

        def got_title(title: str | None) -> None:
            if not title:
                return

            def got_guidance(guidance: str | None) -> None:
                self._do(dvspec.add_section, self.capp.project, title, guidance or "", after)

            self.capp.push_screen(self.capp.prompt_screen(f"Section '{title}': what should it contain?", "Guidance for the DV spec writer (optional)."),
                                  got_guidance)

        self.capp.push_screen(self.capp.prompt_screen("New section title", "Inserted after the selected section.", multiline=False), got_title)

    def action_delete(self) -> None:
        from q3tui.flows.dv.plain import dvspec

        sid = self._selected()
        if sid:
            self._do(dvspec.remove_section, self.capp.project, sid)

    def action_toggle(self) -> None:
        self.capp.notify("every section of the DV spec template is written (d removes one from the template)")

    def action_move(self, delta: int) -> None:
        from q3tui.flows.dv.plain import dvspec

        sid = self._selected()
        if not sid:
            return
        self._do(dvspec.move_section, self.capp.project, sid, delta)
        table = self.query_one(DataTable)
        table.move_cursor(row=max(0, min(table.row_count - 1, table.cursor_row + delta)))

    def action_edit_template(self) -> None:
        from q3tui.flows.dv.plain import dvspec

        self.capp.edit_file(dvspec.ensure_template(self.capp.project))


def _tabs_for(kind: str) -> tuple[TabSpec, ...]:
    if kind == "dv_spec":
        return (TabSpec("sections", "Sections", (), lambda app: [], None, "", urgent=_dvsec_urgent, widget=DvSectionsPanel),
                TabSpec("groups", "Groups", ("Group", "Priority", "Level", "Checker", "Method", "Features", "REQs", "Tests"), _dvgroup_rows, _dvgroup_detail,
                        "the test plan groups: what to test, how (level, checker, directed / random) and how important — the test plan plans each group's "
                        "test cases from them · the whole DV spec: docs/dv_spec.md (Files) · change it with a change request (c), then approve",
                        urgent=_dvgroup_urgent, empty="no dv_spec.json yet — run (r)"),
                TabSpec("trace", "Traceability", ("Feature", "REQ", "Group", "Tests", "Result"), _trace_rows, _trace_detail,
                        "spec feature → requirement → group → test cases → the last simulation's result (code) · no test: a requirement planned for that no test checks",
                        urgent=_trace_urgent, empty="no DV spec yet — run (r)"))
    if kind == "dv_testplan":
        return (TabSpec("tests", "Tests", ("TC", "Review", "Result", "Name", "Kind", "REQs", "Description"), _test_rows, _test_detail,
                        "the tests (the verification contract's, or the plain testbench's test plan, by group: enter / space folds a group, [ folds all, ] unfolds all) "
                        "and the requirements each checks — approve the step once the open issues are answered · streamed plan (tb.stream): a approve · "
                        "A approve the group · b send back · d drop; approved tests are built and run meanwhile (Result)",
                        empty="no verification_contract.json / test_plan.json yet — run (r)", groups=_test_groups, group_detail=_group_detail,
                        urgent=_review_urgent, widget=TestsTab),
                TabSpec("reqs", "Requirements", ("REQ", "Category", "Status", "Tests", "Text"), _req_rows, _req_detail,
                        "planned: a test checks it · open / blocked: an issue waits for your answer (the Questions tab) · not_observable / excluded: not simulated, and said so",
                        urgent=_req_urgent, empty="no verification_contract.json / test_plan.json yet — run (r)"))
    if kind == "dv_tb":
        return (TabSpec("cases", "Test cases", ("TC", "Name", "REQs", "Selected", "Compile", "Description"), _case_rows, _case_detail,
                        "plain testbench: each test case and whether it compiles with the RTL — the files are on the Files tab",
                        urgent=_case_hint, empty="no selected_testplan.json — the plain testbench writes it (the UVM one has the Regions and Conformance tabs)",
                        groups=_test_groups, group_detail=_group_detail),
                TabSpec("worklist", "Regions", ("Region", "Kind", "Owner", "Done", "Where"), _item_rows, _item_detail,
                        "UVM testbench: the regions the agent (or you) implement — the stages never see the RTL",
                        urgent=_item_urgent, empty="no dv_worklist.json — the UVM testbench writes it"),
                TabSpec("conformance", "Conformance", ("ID", "Severity", "Code", "Finding"), _finding_rows, _finding_detail,
                        "UVM testbench: where the released RTL differs from the frozen contract — reported, never adapted to",
                        urgent=_finding_urgent, empty="no findings — or no dut_integration.json (the UVM testbench's last phase writes it)"))
    if kind == "dv_prepare":
        return (TabSpec("programs", "Programs", ("TC", "Status", "Files", "Missing / yours", "Note"), _program_rows, _program_detail,
                        "the files each test loads: ready (built), missing (the build did not make them), external (only you can provide them, in the folder shown), "
                        "not built (the tools are missing: `q3tui act riscv_tools_setup`)",
                        urgent=_program_urgent, empty="no sw_manifest.json yet — run (r)"),)
    if kind == "dv_simulate":
        return (TabSpec("tests", "Tests", ("TC", "Name", "Status", "Time", "Est.", "Run before", "Note"), _run_rows, _run_detail,
                        "plain testbench: every selected test — PENDING / RUNNING while simulate runs (live), then PASS / FAIL / TIMEOUT / BLOCKED (ERROR: the tool broke; "
                        "NOT_RUN: the run stopped first) · Est.: its time in the run before (a running test past it: yellow) · Run before: its result then",
                        urgent=_run_urgent, summary=_run_summary, empty="no test plan yet — the plain testbench's tb step writes it (the UVM testbench's runs: the Evidence tab)"),
                TabSpec("evidence", "Evidence", ("ID", "Kind", "Name", "Status", "UVM err/fatal", "Log"), _evidence_rows, _evidence_detail,
                        "what was really run with the released RTL — a status comes from the simulator log only",
                        urgent=_evidence_urgent, empty="no dv_evidence.json yet — run (r)"),
                TabSpec("triage", "Triage", ("Test", "Verdict", "Goes to", "RTL module", "Summary"), _verdict_rows, _verdict_detail,
                        "whose fault each failing test is: a testbench bug goes back to tb (the chain runs again), an RTL bug is handed to the rtl flow, a spec issue waits for your answer",
                        urgent=_verdict_urgent, empty="no failing test judged yet"),
                TabSpec("handoffs", "Hand-offs", ("To", "Where", "Unit", "Tests", "Request"), _handoff_rows, _handoff_detail,
                        "what this flow sent and still waits for: a fix for another flow (an RTL bug → the rtl flow) waits until you run that flow; "
                        "one for this flow's own steps (tb, prepare) is taken by its next run · the same bug sent again replaces its earlier request",
                        urgent=_handoff_urgent, summary=_handoff_summary, empty="nothing handed off — no change request waits"),
                TabSpec("coverage", "Coverage", ("Point / cross", "Kind", "Hit", "Coverage", "Holes"), _covitem_rows, _covitem_detail,
                        "functional coverage: the DV spec's covergroups (src/tb/tb_coverage.svh), merged over every passing test's log · below the goal "
                        "the holes go to the test plan (until tb.coverage_goal or tb.coverage_rounds rounds) · a bin the planner says no test can "
                        "reach is a testplan question · reports/dv_coverage.md",
                        urgent=_fcov_urgent, summary=_fcov_summary, groups=_covitem_groups, group_detail=_covgroup_detail,
                        empty="no coverage yet — the DV spec writes the model (tb.coverage), simulate measures it"))
    if kind == "dv_signoff":
        return (TabSpec("reqs", "Requirements", ("REQ", "Status", "Tests", "Mutation", "Mutants"), _cov_rows, _cov_detail,
                        "verified: every test passed, every planned failure mode was checked, mutation at the threshold · partial: a check never ran or too few bugs caught · "
                        "the whole report: reports/dv_verification_report.md (with what was not verified) — approve the step to sign it off",
                        urgent=_cov_urgent, empty="no dv_verification_report.json yet — run (r)"),
                TabSpec("blockers", "Blockers", ("ID", "State", "Finding"), _blocker_rows, _blocker_detail,
                        "what blocks the sign-off · a accept a finding with your reason (it stays in the report) · w take it back · then run signoff again · "
                        "evidence that is missing or stale cannot be accepted",
                        urgent=_blocker_urgent, widget=BlockersTab, empty="nothing blocks the sign-off — or it has not run yet (r)"),
                TabSpec("mutants", "Mutants", ("Mutant", "REQs", "Result", "Caught by", "Bug"), _mutant_rows, _mutant_detail,
                        "bugs injected into a copy of the RTL (never src/rtl): caught by a test, or survived — a missing check (handed back to tb) or equivalent (AI review, advisory)",
                        urgent=_mutant_urgent, summary=_mutant_summary, empty="no mutants yet — the tests must pass first (tb.mutants: 0 switches it off)"))
    return ()


def _builder(kind: str):
    def build(step: "StepDef"):
        return VlsitPanel(step, _tabs_for(kind))

    return build


for _kind in ("dv_spec", "dv_testplan", "dv_tb", "dv_prepare", "dv_simulate", "dv_signoff"):
    register_panel(_kind, _builder(_kind))
