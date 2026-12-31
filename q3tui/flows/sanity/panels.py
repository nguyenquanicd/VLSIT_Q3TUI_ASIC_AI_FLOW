"""TUI panels of the Sanity flow's lanes (`lint`, `cdc`, `rdc`, `gca`; docs/spec/sanity-flow.md), from the overview to the detail:

  Summary  the lane's result at a glance (found / waived / cannot be waived / waiting for you / open after the waivers), then the violations by
           kind; the highlighted row's detail on the right (the task `summary` writes the same as reports/<role>_summary.md)
  Waivers  every violation with the AI's proposal, your mark and where it stands — what needs you first; the detail has the tool's fields, the
           evidence of the proposal and what you can do. w: waive (your reason) · n: cannot be waived · u: clear your mark · h / H: hand off
  Tasks    the lane's tasks in order (workflow → step → task) and what each did in the last run

The SDC editor is the FPGA flow's (the same files). Marks go through the action `sanity_mark`, hand-offs through `sanity_handoff` (addon.py)."""

from __future__ import annotations

from typing import TYPE_CHECKING

from rich.text import Text
from textual.binding import Binding

from q3tui.flows.fpga import panels as fpga_panels
from q3tui.flows.sanity.lib.base import TASKS_JSON, check_json, report_json, waivers_json
from q3tui.flows.sanity.tasks.summary import task as summary
from q3tui.tui.panels import register_panel
from q3tui.tui.vlsit_panels import DataTab, TabSpec, VlsitPanel, artifact

if TYPE_CHECKING:
    from q3tui.pipeline.base import StepDef
    from q3tui.tui.app import Q3TUIApp

ACTION_STYLE = {"waive": "green", "fix_rtl": "red", "spec": "magenta", "sdc": "yellow", "ask": "yellow"}
ACTION_TITLE = {"waive": "waive", "fix_rtl": "RTL fix", "spec": "spec", "sdc": "SDC", "ask": "ask you"}
MARK_TITLE = {"waive": ("✓ waive", "green"), "no_waive": ("✗ cannot waive", "red")}
TASK_STYLE = {"done": "green", "skipped": "grey50", "waiting": "yellow", "handed": "yellow", "failed": "red"}


def _role(kind: str) -> str:
    return kind.split(".", 1)[1]  # sanity.cdc -> cdc


def _data(app: "Q3TUIApp", role: str) -> tuple[dict, dict, dict]:
    return (artifact(app, report_json(role), {}) or {}, artifact(app, waivers_json(role), {}) or {}, artifact(app, check_json(role), {}) or {})


def _decisions(app: "Q3TUIApp", role: str) -> dict[str, dict]:
    return {d["id"]: d for d in _data(app, role)[1].get("items", [])}


def _sev(v: str) -> Text:
    return Text(str(v).title(), style="red" if str(v).lower() in ("error", "fatal") else "yellow")


def _stands(d: dict | None) -> tuple[int, Text]:
    """(order: what needs you first, where a violation stands)."""
    if d is None:
        return 0, Text("not reviewed", style="grey50")
    sent = d.get("handed_off")
    if d["action"] == "waive":
        return 4, Text("waived", style="green")
    if sent:
        return 3, Text(f"→ {sent['flow']}:{sent['step']}", style="green")
    if d["action"] in ("fix_rtl", "spec"):
        return 2, Text("hand off (h)", style="red")
    if d.get("answer"):
        return 2, Text("answered: run (r)", style="cyan")
    return 1, Text("waits for you", style="yellow")


# -- Summary: the overview ----------------------------------------------------------------------------------------------------------------


def _summary_rows(role: str):
    def rows(app: "Q3TUIApp") -> list[tuple]:
        report, plan, check = _data(app, role)
        if not report:
            return []
        c = summary.counts(report, plan, check)
        ok = Text("pass", style="green") if not c["open"] and c["ok"] else Text("fail" if not c["ok"] else "open", style="red" if not c["ok"] else "yellow")
        if c["not_run"]:
            return [("result", "Result", "NOT RUN", Text("not run", style="yellow")), ("why", "Why", c["not_run"], Text(""))]
        out = [("result", "Result", summary.verdict(c).split(" — ")[0], ok),
               ("found", "Found", f"{c['found']} violation(s), {c['infos']} info", Text("")),
               ("waived", "Waived", f"{c['waived']} ({c['waived'] - c['waived_by_you']} by the AI, {c['waived_by_you']} by you)", Text("")),
               ("cannot", "Cannot be waived", f"{c['fix_rtl']} RTL fix, {c['spec']} spec, {c['sdc']} SDC; {c['handed_off']} handed off",
                Text("hand off" if c["fix_rtl"] + c["spec"] > c["handed_off"] else "", style="red")),
               ("asking", "Waiting for you", str(c["asking"]), Text("answer / mark" if c["asking"] else "", style="yellow")),
               ("open", "Open after the waivers", f"{c['open']}" + (" (tool run with the waivers)" if c["verified"] and c["found"] else ""), ok)]
        out += [(f"tag:{t}", f"  {t}", f"{n} found, {w} waived, {n - w} open", _sev(sev)) for t, sev, n, w in summary.by_tag(report, plan)]
        return out

    return rows


def _summary_detail(role: str):
    def detail(app: "Q3TUIApp", key: str) -> str:
        report, plan, check = _data(app, role)
        by_id = {d["id"]: d for d in plan.get("items", [])}
        if key.startswith("tag:"):
            tag = key[4:]
            lines = [f"## {tag}", "", "| No. | Description | Stands |", "|---|---|---|"]
            lines += [f"| {v['id']} | {' '.join(v['message'].split())[:110].replace('|', '/')} | {_stands(by_id.get(v['id']))[1].plain} |"
                      for v in report.get("violations", []) if v["tag"] == tag]
            return "\n".join(lines) + "\n\n_each violation with its evidence: the Waivers tab_"
        f = app.project.reports_dir / f"{role}_summary.md"
        return f.read_text(errors="replace") if f.is_file() else "_no summary yet — run (r)_"

    return detail


def _summary_line(role: str):
    def line(app: "Q3TUIApp") -> str:
        report, plan, check = _data(app, role)
        return summary.verdict(summary.counts(report, plan, check)) if report else ""

    return line


# -- Waivers: every violation, the proposal, your mark ---------------------------------------------------------------------------------------


def _waiver_rows(role: str):
    def rows(app: "Q3TUIApp") -> list[tuple]:
        by_id = _decisions(app, role)
        out = []
        for n, v in enumerate(_data(app, role)[0].get("violations", [])):
            d = by_id.get(v["id"])
            order, stands = _stands(d)
            mark = MARK_TITLE.get((d or {}).get("mark") or "")
            out.append((order, n, (v["id"], v["id"], v["tag"], _sev(v.get("severity", "")), " ".join(v["message"].split())[:60],
                                   Text(ACTION_TITLE[d["action"]], style=ACTION_STYLE[d["action"]]) if d else Text("—", style="grey50"),
                                   Text(*mark) if mark else Text(""), stands)))
        return [r for _, _, r in sorted(out, key=lambda x: x[:2])]  # (what needs you first, then the report's order)

    return rows


def _waiver_detail(role: str):
    def detail(app: "Q3TUIApp", key: str) -> str:
        v = next((x for x in _data(app, role)[0].get("violations", []) if x["id"] == key), None)
        if v is None:
            return ""
        d = _decisions(app, role).get(key)
        fields = "\n".join(f"- **{k}**: `{val}`" for k, val in (v.get("fields") or {}).items() if val)
        parts = [f"**{key}** — `{v['tag']}` ({v.get('severity', '')})", v["message"], fields]
        if d is None:
            return "\n\n".join(p for p in parts if p) + "\n\n---\n_not reviewed yet — run (r)_"
        who = "Your waiver" if d.get("mark") == "waive" else "AI proposal"
        parts += ["---", f"**{who}: {ACTION_TITLE[d['action']]}**" + (f" · rule `{d['rule']}`" if d.get("rule") and d.get("mark") != "waive" else "")
                  + (f" · module `{d['module']}`" if d.get("module") else ""), f"**Why:** {d['reason']}"]
        for label, field in (("Change", "change"), ("SDC request", "sdc_request"), ("Question", "question"), ("Your answer", "answer")):
            if d.get(field):
                parts.append(f"**{label}:** " + (f"```tcl\n{d[field]}\n```" if field == "sdc_request" else d[field]))
        if d.get("options"):
            parts.append("**Suggested:** " + "; ".join(d["options"]))
        if d.get("members"):
            parts.append(f"**Group:** decided once for {', '.join(d['members'])} (a mark on this row marks them all)")
        if d.get("mark") == "no_waive":
            parts.append("**Your mark: cannot be waived**" + (f" — {d['mark_reason']}" if d.get("mark_reason") else ""))
        if d.get("handed_off"):
            parts.append(f"**Handed off** to {d['handed_off']['flow']}:{d['handed_off']['step']} ({d['handed_off'].get('at', '')})")
        parts += ["---", "_w: waive it (your reason) · n: it cannot be waived · u: clear your mark · H: hand this one off · then run (r)_"]
        return "\n\n".join(p for p in parts if p)

    return detail


def _waiver_urgent(role: str):
    def urgent(app: "Q3TUIApp") -> int:
        return sum(_stands(d)[0] in (1, 2) for d in _decisions(app, role).values())

    return urgent


def _waiver_line(role: str):
    def line(app: "Q3TUIApp") -> str:
        ds = list(_decisions(app, role).values())
        if not ds:
            return ""
        n = [sum(_stands(d)[0] == k for d in ds) for k in (1, 2, 3, 4)]
        return f"{len(ds)} violation(s): {n[3]} waived · {n[2]} handed off · {n[1]} to hand off or run · {n[0]} wait for you"

    return line


def _waiver_tab(role: str):
    class WaiverTab(DataTab):
        """The decisions. w / n / u: your mark on the highlighted violation (it wins over the AI's proposal; the lane runs again on it);
        h hands every fix to the flow that owns it, H the highlighted one."""

        BINDINGS = [Binding("w", "mark('waive')", "Waive"), Binding("n", "mark('no_waive')", "Cannot waive"), Binding("u", "mark('clear')", "Clear mark"),
                    Binding("h", "handoff", "Hand off all"), Binding("H", "handoff_one", "Hand off this")]

        def mark(self, key: str, mark: str, reason: str = "") -> None:
            app = self.capp
            try:
                app.log_info(app.ops.run_action("sanity_mark", lane=role, ids=key, mark=mark, reason=reason))
            except Exception as exc:  # noqa: BLE001
                self.notify_error(exc)
            app.refresh_all()

        def action_mark(self, mark: str) -> None:
            key = self.current_key()
            if not key:
                return
            if mark == "clear":
                self.mark(key, mark)
                return
            d = _decisions(self.capp, role).get(key) or {}
            title = f"Waive {key}: the reason (it is the waiver's comment)" if mark == "waive" else f"{key} cannot be waived: why (optional)"
            start = d.get("mark_reason") or (d.get("reason", "") if mark == "waive" and d.get("action") == "waive" else "")
            body = _waiver_detail(role)(self.capp, key).split("\n\n---\n\n_w:")[0]

            def done(text: str | None) -> None:
                if text is not None:
                    self.mark(key, mark, text)

            self.app.push_screen(self.capp.prompt_screen(title, body, value=start, multiline=True), done)

        def _hand(self, ids: str) -> None:
            app = self.capp
            try:
                app.log_info(app.ops.run_action("sanity_handoff", ids=ids))
            except Exception as exc:  # noqa: BLE001
                self.notify_error(exc)
                app.refresh_all()
                return
            app.refresh_all()
            step = next((s for s in app.engine.steps if s.kind == f"sanity.{role}"), None)
            app.action_switch_flow(str((step.options if step else {}).get("handoff_flow") or "rtl"))

        def action_handoff(self) -> None:
            self._hand("")

        def action_handoff_one(self) -> None:
            key = self.current_key()
            if key:
                self._hand(f"{role}:{key}")

    return WaiverTab


# -- Tasks: workflow → step → task -----------------------------------------------------------------------------------------------------------


def _task_rows(step):
    def rows(app: "Q3TUIApp") -> list[tuple]:
        done = (artifact(app, TASKS_JSON, {}) or {}).get(step.name) or {}
        out = []
        for i, (name, what) in enumerate(getattr(step, "tasks", ()), 1):
            rec = done.get(name)
            out.append((name, str(i), name, " ".join((rec["note"] if rec else what).split())[:80],
                        Text(rec["status"], style=TASK_STYLE.get(rec["status"], "")) if rec else Text("—", style="grey50")))
        return out

    return rows


def _task_detail(step):
    def detail(app: "Q3TUIApp", key: str) -> str:
        what = dict(getattr(step, "tasks", ())).get(key)
        if what is None:
            return ""
        rec = ((artifact(app, TASKS_JSON, {}) or {}).get(step.name) or {}).get(key)
        last = f"**Last run: {rec.get('status')}** — {rec.get('note', '')}" if rec else "_not reached in the last run_"
        return f"## {step.name} › {key}\n\n{what}\n\n{last}"

    return detail


def _tabs_for(kind: str, step=None) -> tuple[TabSpec, ...]:
    if kind == "sanity.sdc":
        return fpga_panels._tabs_for("fpga.sdc")
    role = _role(kind)
    tabs = (TabSpec("summary", "Summary", ("Item", "Value", "Status"), _summary_rows(role), _summary_detail(role),
                    f"the lane at a glance, then by kind; the report: reports/{role}_summary.md", summary=_summary_line(role), empty="not run yet — run (r)"),
            TabSpec("waivers", "Waivers", ("No.", "Name", "Severity", "Description", "Proposal", "Your mark", "Stands"), _waiver_rows(role), _waiver_detail(role),
                    "w waive (your reason) · n cannot be waived · u clear your mark · h hand every fix to the flow that owns it (H: this one) — then run (r); "
                    "questions are in the Questions tab", urgent=_waiver_urgent(role), widget=_waiver_tab(role), summary=_waiver_line(role),
                    empty="no violations (or not run yet — r)"))
    if step is not None and getattr(step, "tasks", ()):
        tabs += (TabSpec("tasks", "Tasks", ("#", "Task", "Result", "Status"), _task_rows(step), _task_detail(step),
                         "the tasks of this lane in order (workflow → step → task) and what each did in the last run"),)
    return tabs


def _builder(kind: str):
    def build(step: "StepDef"):
        return VlsitPanel(step, _tabs_for(kind, step))

    return build


for _kind in ("sanity.sdc", "sanity.lint", "sanity.cdc", "sanity.rdc", "sanity.gca"):
    register_panel(_kind, _builder(_kind))
