"""TUI panels of the PPA flow (docs/spec/ppa-flow.md): each step shows its own work, and all of them their Tasks.

  ppa_target    Targets: the requirements found in the spec, with their quotes
  ppa_baseline  Baseline: the design as synthesized, with its critical path
  ppa_propose   Proposals of every round: predicted change, risk, code before / after, the method's page, what became of them
  ppa_apply     Changes of every round: what went to which owner, and the RTL diff
  ppa_verify    PPA: the verdict, where the round stands, one card per axis; Function check and Rounds: every round

Rounds are numbered over the whole project and shown newest first; one without proposals says why."""
from __future__ import annotations

from typing import TYPE_CHECKING

from rich.text import Text
from textual.app import ComposeResult
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.widgets import Static

from q3tui.flows.ppa.lib import knowledge, metrics
from q3tui.flows.ppa.lib.base import APPLY_JSON, BASELINE_JSON, ORIGINAL_JSON, PLAN_JSON, RESULT_JSON, REVERT, ROUNDS_JSON, TARGET_JSON, TASKS_JSON, current, rounds_of, rtl_diff
from q3tui.flows.ppa.tasks.measure.task import POWER_NOTE
from q3tui.tui.panels import register_panel
from q3tui.tui.vlsit_panels import TabSpec, VlsitPanel, artifact

if TYPE_CHECKING:
    from q3tui.pipeline.base import StepDef
    from q3tui.tui.app import Q3TUIApp

STEPS = (("ppa_target", "Targets"), ("ppa_baseline", "Baseline"), ("ppa_propose", "Proposals"), ("ppa_apply", "Apply"), ("ppa_verify", "Verify"))
AXES = (("fmax_mhz", "Performance"), ("power_uw", "Power"), ("area_um2", "Area"))
RESULT_STYLE = {"met": "green", "improved": "green", "mixed": "yellow", "no_change": "grey50", "worse": "red", "broken": "red"}
TASK_STYLE = {"done": "green", "skipped": "grey50", "waiting": "yellow", "handed": "yellow", "failed": "red"}
OWNER = {"rtl": "RTL", "spec": "spec", "sdc": "SDC", "tool": "tool option"}
LEGEND = "○ original RTL   ● now   ▒ predicted for this round   ┃ target"


def view(app: "Q3TUIApp") -> dict:
    """What the dashboard shows, from the flow's JSON files: {mode, round, targets, original, now, before, predicted, after, result, why}."""
    get = lambda n: artifact(app, n, {}) or {}  # noqa: E731
    target, baseline, plan, applied, res = (get(n) for n in (TARGET_JSON, BASELINE_JSON, PLAN_JSON, APPLY_JSON, RESULT_JSON))
    rounds = rounds_of(get(ROUNDS_JSON), baseline)
    now = current(baseline, rounds)
    out = {"mode": target.get("mode"), "targets": target.get("targets", []), "rounds": rounds, "before": now, "now": now, "in_round": False, "predicted": {}, "after": {}, "plan": plan,
           "baseline": baseline, "original": (get(ORIGINAL_JSON) or baseline).get("measure") or {}, "round": plan.get("round") or len(rounds) + 1, "result": None, "why": ""}
    if plan.get("status") == "chosen":  # a round is on its way or just finished: before → predicted → measured
        out.update(in_round=True, before=plan["before"], now=plan["before"], predicted=plan.get("predicted") or {})
        if res.get("round") == plan["round"] and res.get("key") == applied.get("key") and res.get("status") in ("judged", "closed"):
            out.update(stopped=res.get("stopped"), after=res.get("after") or {}, result=res["result"], why=res["why"], decision=res.get("decision"))
            if res.get("decision") != REVERT:  # (reverted: the design is again what it was before the round)
                out["now"] = {**plan["before"], **{k: x for k, x in out["after"].items() if x is not None}}
    return out


def entries(app: "Q3TUIApp") -> list[dict]:
    """Every round, newest first, the one under way included: a record of ppa_rounds.json with `n` (its number) and `open`."""
    get = lambda n: artifact(app, n, {}) or {}  # noqa: E731
    plan, applied, res = get(PLAN_JSON), get(APPLY_JSON), get(RESULT_JSON)
    out = [{**r, "n": i, "open": False} for i, r in enumerate(get(ROUNDS_JSON).get("rounds", []), 1)]
    sent = applied.get("status") == "sent" and applied.get("round") == plan.get("round")
    if plan and not (plan.get("status") == "chosen" and sent and res.get("closed") == applied.get("key")):
        mine = sent and res.get("key") == applied.get("key")
        out.append({**plan, "n": len(out) + 1, "open": True, "applied": applied["applied"] if sent else [], "sent": applied.get("sent") if sent else [],
                    "snapshot": applied.get("snapshot") if sent else None, "checks": res.get("checks") or {} if mine else {}, "stage": res.get("stage") if mine and res.get("status") == "running" else None,
                    "after": res.get("after") if mine else None, "result": res.get("result") if mine else None, "why": (res.get("why") if mine else plan.get("why")) or "", "decision": None})
    return out[::-1]


def _entry(app: "Q3TUIApp", key: str) -> tuple[dict | None, str]:
    """The round and the proposal id of a row key `<round>:<id>`."""
    n, _, pid = key.partition(":")
    return next((e for e in entries(app) if str(e["n"]) == n), None), pid


def _outcome(e: dict) -> Text:
    if e["open"]:
        return Text("under way" if e["applied"] else "yours to choose" if e.get("status") == "choose" else "—", style="cyan")
    return Text(f"{e['result'].replace('_', ' ')}, {e['decision']}", style="yellow" if e["decision"] == REVERT else RESULT_STYLE[e["result"]])


MARK = {"equivalent": ("✓", "green"), "pass": ("✓", "green"), "not_equivalent": ("✗", "bold red"), "fail": ("✗", "bold red")}
STAGES = (("change", "RTL"), ("formality", "Formality"), ("dv", "dv"), ("synth", "synthesis"), ("netlist", "LEC"), ("verdict", "result"))


def stages(e: dict, running: bool) -> Text:
    """RTL ✓ → Formality ✓ → dv ▶ → …: how far the check of a round is."""
    out, checks = Text(), e.get("checks") or {}
    names = [k for k, _ in STAGES]
    at = names.index(e["stage"]) if e.get("stage") in names else len(names) if e.get("result") else 0
    for i, (k, title) in enumerate(STAGES):
        if i > at or not (e.get("stage") or e.get("result")):
            mark, style = "·", "grey50"
        elif i == at:
            mark, style = ("▶", "bold cyan") if running else ("stopped", "yellow")
        elif k in ("formality", "dv", "netlist"):
            mark, style = MARK.get((checks.get(k) or {}).get("status"), ("–", "grey50"))
        else:
            mark, style = ("–", "grey50") if k == "synth" and e.get("result") and not e.get("after") else ("✓", "green")
        out.append(" → " if i else "", style="grey37")
        out.append(f"{title} {mark}", style=style)
    return out


def verdict(e: dict) -> Text:
    """`Round 1: improved, kept · better: Power -58.6% · function OK`, for the top of the page."""
    checks = e.get("checks") or {}
    function = ("the RTL did not change", "grey62") if not checks else ("FUNCTION CHANGED", "bold red") if not checks.get("ok") else (
        ("function OK", "green") if checks.get("proven") else ("function not fully checked", "yellow"))
    return Text.assemble((f"Round {e['n']}: {e['result'].replace('_', ' ')}", f"bold {RESULT_STYLE[e['result']]}"), f", {e['decision']}" if e.get("decision") else ", yours to judge",
                         f" · {e['why']} · ", function)


def _versus(metric: str, base: dict, now: dict) -> tuple[str, str]:
    """How `now` compares with `base`, in words with its colour."""
    gain = metrics.gain_pct(metric, base, now)
    if gain is None:
        return "", ""
    if abs(gain) <= metrics.NOISE_PCT:
        return "  no change", "grey50"
    return f"  {abs(gain):.1f}% {'better' if gain > 0 else 'worse'}", "green" if gain > 0 else "red"


def scale(metric: str, v: dict, width: int = 30) -> Text:
    """One line on which the original RTL, the design now, the prediction and the target can be compared."""
    pred = v["predicted"].get(metric) or []
    limits = [t["limit"] for t in v["targets"] if t["metric"] == metric]
    first, now = v["original"].get(metric), v["now"].get(metric)
    values = [x for x in (*pred, *limits, first, now) if x is not None]
    if not values:
        return Text("─" * width, style="grey37")
    lo, hi = min(values), max(values)
    pad = max((hi - lo) * 0.12, abs(hi) * 0.05) or 1  # (a difference of almost nothing must not span the line)
    at = lambda x: round((x - lo + pad) / (hi - lo + 2 * pad) * (width - 1))  # noqa: E731
    cells = [("─", "grey37")] * width
    if pred:
        for i in range(at(pred[0]), at(pred[1]) + 1):
            cells[i] = ("▒", "cyan")
    for x in limits:
        cells[at(x)] = ("┃", "bold yellow")
    gain = metrics.gain_pct(metric, v["original"], v["now"]) or 0
    if first is not None and (now is None or abs(gain) > metrics.NOISE_PCT):  # (the same value: one mark)
        cells[at(first)] = ("○", "bold")
    if now is not None:
        cells[at(now)] = ("●", "bold red" if gain < -metrics.NOISE_PCT else "bold green")
    return Text.assemble(*cells)


def card(metric: str, v: dict) -> Text:
    """The design now against the RTL the flow started from; the round's own rows only while there is a round to show."""
    show, first, before, after, now = lambda x: metrics.show(metric, x), *(v[k].get(metric) for k in ("original", "before", "after", "now"))  # noqa: E731
    out = Text(f"{show(now)} {metrics.METRICS[metric][1]}", style="bold")
    rows: list[tuple[str, Text | str]] = []
    goals = [t for t in v["targets"] if t["metric"] == metric]
    for t in goals:
        ok = metrics.met(t, {metric: now})
        rows.append(("Target", Text.assemble(f"{'≥' if t['op'] == '>=' else '≤'} {show(t['limit'])}  ",
                                             ("not measured", "grey50") if ok is None else ("✓ met", "green") if ok else ("✗ missed", "bold red"))))
    if not goals:
        rows.append(("Target", Text("none in the spec", style="grey50")))
    rows.append(("Original", show(first)))
    rows.append(("Now", Text.assemble(show(now), _versus(metric, v["original"], v["now"]))))
    if v["in_round"]:
        pred, n = v["predicted"].get(metric), v["round"]
        rows.append((f"Round {n}", Text(f"started from {show(before)}", style="grey62")))
        rows.append(("Predicted", "—" if not pred else "no change" if pred[0] == pred[1] == before else f"{show(pred[0])} to {show(pred[1])}"))
        rows.append(("Measured", Text.assemble(show(after), ("  reverted", "yellow") if v.get("decision") == REVERT else "")))
    for name, value in rows:
        out.append(f"\n{name:<10}", style="grey62")
        out.append(value)
    out.append("\n\n")
    out.append_text(scale(metric, v))
    return out


def progress(app: "Q3TUIApp") -> Text:
    """① Targets ─ ② Baseline ─ …: where the flow is."""
    out, state = Text(), app.engine.state.steps
    for i, (name, title) in enumerate(STEPS):
        rec = state.get(name)
        status = "running" if app.engine.is_running(name) else rec.status if rec else ""
        mark, style = {"done": ("✓", "green"), "failed": ("✗", "red"), "running": ("▶", "bold cyan")}.get(status, ("·", "grey50"))
        out.append(" ── " if i else "", style="grey37")
        out.append(f"{mark} {title}", style=style)
    return out


def waits(app: "Q3TUIApp", v: dict) -> Text:
    """What happens next: your question first, then a failure, else where the round stands."""
    names = dict(STEPS)
    for q in app.engine.questions():
        if q["step"] in names and q["status"] == "open":
            return Text.assemble(("Your turn: ", "bold yellow"), q["question"], (f"  (Questions tab of {names[q['step']]}: {q['id']})", "grey62"))
    for name, title in STEPS:
        rec = app.engine.state.steps.get(name)
        if rec and rec.status == "failed":
            return Text.assemble((f"{title} stopped: ", "bold red"), rec.error or "")
    if v.get("stopped"):
        return Text.assemble(("No further round: ", "bold yellow"), v["stopped"])
    if v["plan"].get("why"):
        return Text(v["plan"]["why"])
    return Text("Run (r) to go on" if v["mode"] else "Run (r) to start: you choose to reach the spec (A) or to improve beyond it (B)", style="grey62")


class PpaTab(Vertical):
    """The dashboard: three cards, no table."""

    DEFAULT_CSS = """
    PpaTab #ppa-head { height: auto; padding: 0 1 1 1; }
    PpaTab #ppa-cards { height: auto; }
    PpaTab .ppa-card { width: 1fr; height: auto; border: round $panel-lighten-2; padding: 0 1; margin: 0 1 0 0; }
    PpaTab .ppa-card.missed { border: round $error; }
    PpaTab .ppa-card.met { border: round $success; }
    PpaTab #ppa-next { height: auto; padding: 1 1 0 1; }
    PpaTab #ppa-foot { height: auto; padding: 1 1 0 1; color: $text-muted; }
    """

    capp = property(lambda self: self.app)

    def __init__(self, tab=None, **kw):
        super().__init__(classes="refreshable", **kw)

    def compose(self) -> ComposeResult:
        with VerticalScroll():
            yield Static(id="ppa-head")
            with Horizontal(id="ppa-cards"):
                for metric, title in AXES:
                    c = Static(id=f"ppa-{metric}", classes="ppa-card")
                    c.border_title = f"{title} · {metrics.METRICS[metric][0]}" if title != metrics.METRICS[metric][0] else title
                    yield c
            yield Static(id="ppa-next")
            yield Static(id="ppa-foot")

    def on_mount(self) -> None:
        self.refresh_view()

    def current_key(self) -> str | None:
        return None

    def refresh_view(self) -> None:
        app = self.capp
        v = view(app)
        head = Text()
        if v["mode"]:
            head.append("Reach the spec" if v["mode"] == "A" else "Improve beyond the spec", style="bold")
            head.append("\n")
        rounds = entries(app)
        if last := next((e for e in rounds if e.get("result")), None):
            head.append_text(verdict(last))
            head.append("\n")
        head.append_text(progress(app))
        shown = next((e for e in rounds if e["applied"]), None)
        if shown:
            head.append(f"\nRound {shown['n']}:  ", style="grey62")
            head.append_text(stages(shown, app.engine.is_running("ppa_verify")))
        self.query_one("#ppa-head", Static).update(head)
        for metric, _ in AXES:
            c = self.query_one(f"#ppa-{metric}", Static)
            c.update(card(metric, v))
            verdicts = [metrics.met(t, v["now"]) for t in v["targets"] if t["metric"] == metric]
            c.set_class(False in verdicts, "missed")
            c.set_class(bool(verdicts) and all(x is True for x in verdicts), "met")
        self.query_one("#ppa-next", Static).update(waits(app, v))
        note = v["baseline"].get("note")
        self.query_one("#ppa-foot", Static).update(LEGEND + "\nPower uses the tool's default activity (no SAIF): compare rounds, do not read it as the chip's power."
                                                   + (f"\n⚠ {note}" if note else "") + f"\nThe methods, with diagrams (English / Tiếng Việt): {knowledge.HTML}")


# -- Proposals ----------------------------------------------------------------------------------------------------------------------------


def _change(p: dict, metric: str) -> Text:
    e = next((e for e in p.get("effects") or [] if e["metric"] == metric), None)
    if e is None:
        return Text("—", style="grey50")
    better = metrics.METRICS[metric][2]
    good, bad = min(e["low_pct"] * better, e["high_pct"] * better) >= 0, max(e["low_pct"] * better, e["high_pct"] * better) <= 0
    return Text(f"{e['low_pct']:+g} to {e['high_pct']:+g}%", style="green" if good else "red" if bad else "yellow")


def _none(e: dict, columns: int) -> tuple:
    """The row of a round without proposals or changes: why there are none."""
    return (f"{e['n']}:", str(e["n"]), "—", "—", Text(" ".join((e.get("why") or WAITING.get(e.get("status"), "nothing yet")).split())[:70], style="yellow"), *[""] * (columns - 4))


WAITING = {"choose": "choose in the Questions tab of Proposals first", "chosen": "waits for your agreement (Questions tab of Apply)", "none": "no change is worth making"}


def _proposal_rows(app: "Q3TUIApp") -> list[tuple]:
    out = []
    for e in entries(app):
        proposals = e.get("proposals") or e["applied"]  # (rounds of before the proposals were recorded: the applied ones)
        picked, rec = [p["id"] for p in e["applied"]] or e.get("chosen") or [], e.get("recommended") or []
        for p in proposals:
            mark = (_outcome(e) if e["applied"] else Text("✓ chosen", style="green")) if p["id"] in picked else Text("not chosen", style="grey50") if picked else (
                Text("recommended", style="cyan") if p["id"] in rec else Text("—", style="grey50"))
            out.append((f"{e['n']}:{p['id']}", str(e["n"]), p["id"], mark, p["title"], *(_change(p, m) for m, _ in AXES), OWNER[p["target"]]))
        if not proposals:
            out.append(_none(e, 8))
    return out


def _reason(e: dict) -> str:
    found = "\n".join(f"- {f['file']}:{f['line']} ({f['metric']}): {f['issue']}" for f in e.get("findings") or [])
    return (f"## Round {e['n']}: no proposals\n\n{e.get('why') or 'nothing yet'}" + (f"\n\n{e['analysis']}" if e.get("analysis") else "") + (f"\n\n**What was looked at**\n\n{found}" if found else ""))


def _proposal_detail(app: "Q3TUIApp", key: str) -> str:
    e, pid = _entry(app, key)
    p = next((p for p in (e.get("proposals") or e["applied"]) if p["id"] == pid), None) if e else None
    if p is None:
        return _reason(e) if e else ""
    keeps = "I/O stays the same in every cycle" if p["target"] == "rtl" else "the spec changes first" if p["target"] == "spec" else "the RTL does not change"
    lines = [f"## Round {e['n']}, {p['id']} {p['title']}", "", f"**{OWNER[p['target']]}{' · ' + p['module'] if p['module'] else ''}** — {keeps}", "", p["change"], "", f"**Why:** {p['why']}"]
    if p.get("differs"):
        lines += ["", f"**Different from the reverted try:** {p['differs']}"]
    if not e["open"] and p["id"] in [x["id"] for x in e["applied"]]:
        lines += ["", f"**What became of it:** {_outcome(e).plain}. {e['why']}"]
    if p.get("risk"):
        lines += ["", f"**Risk:** {p['risk']}"]
    lines += ["", "**Predicted for this change alone:** " + ", ".join(f"{metrics.METRICS[k][0]} {metrics.show(k, r[0])} to {metrics.show(k, r[1])} {metrics.METRICS[k][1]}"
                                                                      for k, r in (p.get("predicted") or {}).items())]
    for title, code in (("Today", p.get("before_code")), ("After", p.get("after_code") or p.get("sdc_lines") or p.get("tool_flag"))):
        if code:
            lines += ["", f"**{title}**", "", "```systemverilog", code, "```"]
    for m in p["methods"]:
        lines += ["", "---", "", knowledge.text(m).replace("\n## ", "\n### ").replace("# ", "## Method: ", 1)]
    return "\n".join(lines)


def _proposal_line(app: "Q3TUIApp") -> str:
    rounds = entries(app)
    return f"{len(rounds)} round(s), newest first" if rounds else ""


# -- Rounds -------------------------------------------------------------------------------------------------------------------------------


def _round_rows(app: "Q3TUIApp") -> list[tuple]:
    out = []
    for r in entries(app):
        if r["open"]:
            continue
        cells = [f"{metrics.show(m, r['before'].get(m))} → {metrics.show(m, (r.get('after') or {}).get(m))}" for m, _ in AXES]
        out.append((str(r["n"]), str(r["n"]), ", ".join(p["title"] for p in r["applied"])[:50], *cells,
                    Text(r["result"].replace("_", " "), style=RESULT_STYLE[r["result"]]), Text(r["decision"], style="yellow" if r["decision"] == REVERT else "")))
    return out


def _round_detail(app: "Q3TUIApp", key: str) -> str:
    r, _ = _entry(app, key)
    if r is None:
        return ""
    lines = [f"## Round {key}: {r['result'].replace('_', ' ')}, {r['decision']}", "", r["why"], "", "| | Before | Predicted | Measured |", "|---|---|---|---|"]
    for m, _ in AXES:
        lo, hi = (r.get("predicted") or {}).get(m) or (None, None)
        lines.append(f"| {metrics.METRICS[m][0]} ({metrics.METRICS[m][1]}) | {metrics.show(m, r['before'].get(m))} | {metrics.show(m, lo)} to {metrics.show(m, hi)} | {metrics.show(m, (r.get('after') or {}).get(m))} |")
    lines += ["", "**Applied**", "", *(f"- {p['id']} {p['title']}: {p['change']}" for p in r["applied"])]
    checks = r.get("checks") or {}
    if checks:
        lines += ["", "**Function check**", "", *(f"- {n}: {checks[k]['status'].replace('_', ' ')}" + (f" ({checks[k]['note']})" if checks[k].get("note") else "")
                                                  for k, n in (("formality", "Formality (RTL before / now)"), ("dv", "dv"), ("netlist", "Netlist against RTL")) if k in checks)]
    if r.get("lessons"):
        lines += ["", "**What it taught**", "", *(f"- {x}" for x in r["lessons"])]
    return "\n".join(lines)


# -- Tasks --------------------------------------------------------------------------------------------------------------------------------


def _task_rows(step):
    def rows(app: "Q3TUIApp") -> list[tuple]:
        done = (artifact(app, TASKS_JSON, {}) or {}).get(step.name) or {}
        return [(name, str(i), name, " ".join((done[name]["note"] if name in done else what).split())[:80],
                 Text(done[name]["status"], style=TASK_STYLE.get(done[name]["status"], "")) if name in done else Text("—", style="grey50"))
                for i, (name, what) in enumerate(step.tasks, 1)]

    return rows


def _task_detail(step):
    def detail(app: "Q3TUIApp", key: str) -> str:
        rec = ((artifact(app, TASKS_JSON, {}) or {}).get(step.name) or {}).get(key)
        return f"## {step.name} › {key}\n\n{dict(step.tasks).get(key, '')}\n\n" + (f"**Last run: {rec['status']}** — {rec['note']}" if rec else "_not reached in the last run_")

    return detail


# -- one view per step --------------------------------------------------------------------------------------------------------------------


def _target_rows(app: "Q3TUIApp") -> list[tuple]:
    t = artifact(app, TARGET_JSON, {}) or {}
    return [(f"t{i}", r["id"], metrics.METRICS[r["metric"]][0] if r["metric"] in metrics.METRICS else r["metric"], metrics.target_text(r).split(" ", 1)[1],
             Text("must", style="bold") if r.get("hard") else Text("goal", style="grey62")) for i, r in enumerate(t.get("targets", []))] + [
        (f"o{i}", r["id"], "—", " ".join(r["text"].split())[:60], Text("not measured", style="grey50")) for i, r in enumerate(t.get("other", []))]


def _target_detail(app: "Q3TUIApp", key: str) -> str:
    t = artifact(app, TARGET_JSON, {}) or {}
    rows = t.get("targets" if key[0] == "t" else "other", [])
    if int(key[1:]) >= len(rows):
        return ""
    r = rows[int(key[1:])]
    note = "" if key[0] == "t" else "\n\nSynthesis does not measure this one, or it has no limit: it does not decide a round."
    return f"## {r['id']}\n\n{r['text']}\n\n**From** `{r.get('source') or 'your answer'}`\n\n> {r.get('quote') or '—'}{note}"


def _target_line(app: "Q3TUIApp") -> str:
    mode = (artifact(app, TARGET_JSON, {}) or {}).get("mode")
    return {"A": "Option A: reach the spec", "B": "Option B: improve beyond the spec"}.get(mode, "no option chosen yet")


def _baseline_rows(app: "Q3TUIApp") -> list[tuple]:
    m, targets = (artifact(app, BASELINE_JSON, {}) or {}).get("measure") or {}, (artifact(app, TARGET_JSON, {}) or {}).get("targets", [])
    if not m:
        return []
    first, rows = (artifact(app, ORIGINAL_JSON, {}) or {}).get("measure") or m, []
    for k, _ in AXES:
        ok = [metrics.met(t, m) for t in targets if t["metric"] == k]
        verdict = Text("no target", style="grey50") if not ok else Text("✗ missed", style="bold red") if False in ok else Text("not measured", style="grey50") if None in ok else Text("✓ met", style="green")
        rows.append((k, metrics.METRICS[k][0], *(f"{metrics.show(k, x.get(k))} {metrics.METRICS[k][1]}" for x in (first, m)), verdict))
    extra = (("dynamic_uw", "Dynamic power", " µW"), ("leakage_uw", "Leakage power", " µW"), ("wns_ns", "Worst slack", " ns"), ("cells", "Cells", ""), ("logic_levels", "Logic levels", ""))
    return rows + [(k, name, *(f"{round(x[k], 2):,}{unit}" if x.get(k) is not None else "—" for x in (first, m)), "") for k, name, unit in extra if m.get(k) is not None]


def _baseline_detail(app: "Q3TUIApp", key: str) -> str:
    m = (artifact(app, BASELINE_JSON, {}) or {}).get("measure") or {}
    clocks = "\n".join(f"- `{c}`: {f} MHz" for c, f in (m.get("clocks") or {}).items()) or "—"
    libs = "\n".join(f"- `{x}`" for x in m.get("library") or []) or "—"
    return (f"## Critical path\n\nfrom `{m.get('startpoint') or '—'}`\n\nto `{m.get('endpoint') or '—'}`\n\n{m.get('logic_levels', '—')} logic levels\n\n"
            f"## Clocks\n\n{clocks}\n\n## Library\n\n{libs}\n\n_{POWER_NOTE}_")


def _apply_rows(app: "Q3TUIApp") -> list[tuple]:
    out = []
    for e in entries(app):
        to = {x["id"]: x["to"].split(":")[0] for x in e.get("sent") or []}
        for p in e["applied"]:
            state = Text(f"sent to {to[p['id']]}" if p["id"] in to else "sent", style="cyan") if e["open"] else _outcome(e)
            out.append((f"{e['n']}:{p['id']}", str(e["n"]), p["id"], state, p["title"], p.get("module") or "—", OWNER.get(p["target"], p["target"]),
                        "register" if p.get("changes_registers") else "logic" if p["target"] == "rtl" else "—"))
        if not e["applied"]:
            out.append(_none(e, 7))
    return out


def _apply_detail(app: "Q3TUIApp", key: str) -> str:
    e, pid = _entry(app, key)
    p = next((p for p in e["applied"] if p["id"] == pid), None) if e else None
    if p is None:
        return f"## Round {e['n']}: nothing handed over\n\n{e.get('why') or WAITING.get(e.get('status'), 'nothing yet')}" if e else ""
    project = app.engine.project
    diff = rtl_diff(project.root / e["snapshot"]["folder"] / "rtl", project.rtl_dir) if e["open"] else e.get("diff")
    none = "_The diff was not recorded: this round ran before Q3TUI kept it._" if diff is None else "_The RTL did not change (yet)._"
    return (f"## Round {e['n']}, {p['id']} {p['title']}\n\n{p['change']}\n\n## RTL before and after the round\n\n"
            + (f"All changes of the round together{'; since reverted' if e['decision'] == REVERT else ''}:\n\n```diff\n{diff}\n```" if diff else none))


CHECKS = (("formality", "RTL before / after (Formality)", "same logic between the registers, only when no register changed"), ("dv", "dv tests", "the design's own tests on the changed RTL"),
          ("netlist", "LEC", "the new netlist against the RTL it was made from"))
def _check_cell(e: dict, k: str) -> Text:
    c = (e.get("checks") or {}).get(k) or {}
    if e.get("stage") == k:
        return Text("▶ under way", style="cyan")
    if c.get("status") not in MARK:
        return Text("—", style="grey50")
    mark, style = MARK[c["status"]]
    note = (c.get("note") or "").partition(" tests")[0].replace(" of ", "/") if c["status"] == "pass" else c.get("passing") if mark == "✓" else (
        f"{c['failing']} points" if isinstance(c.get("failing"), int) else f"{len(c.get('failing') or [])} tests" if k == "dv" else "")
    return Text(f"{mark} {note or ''}".rstrip(), style=style)


def _check_rows(app: "Q3TUIApp") -> list[tuple]:
    return [(str(e["n"]), str(e["n"]), *(_check_cell(e, k) for k, _, _ in CHECKS), *((_outcome(e).plain.split(", ")) if not e["open"] else (e.get("result") or "—", "open")))
            for e in entries(app) if e["applied"]]


def _check_detail(app: "Q3TUIApp", key: str) -> str:
    e, _ = _entry(app, key)
    if e is None:
        return ""
    out = [f"## Round {e['n']}: does the changed design still do the same?", "", e.get("why") or ""]
    for k, name, what in CHECKS:
        c = (e.get("checks") or {}).get(k) or {}
        out += ["", f"### {name}", "", f"_{what}_", "", f"**{(c.get('status') or 'not run in this round').replace('_', ' ')}**" + (f": {c['note']}" if c.get("note") else "")]
        out += [f"- {n}: {c[f]}" for f, n in (("passing", "points that match"), ("unmatched", "unmatched points"), ("log", "log")) if c.get(f)]
        bad = c.get("points") or (c["failing"] if isinstance(c.get("failing"), list) else [])
        if bad or c.get("failing"):
            out += ["", f"Failing ({c['failing'] if isinstance(c['failing'], int) else len(bad)}):", "", *(f"- `{x}`" for x in bad)]
    if e.get("requirements"):
        out += ["", "### Requirements changed by this round", "", *(f"- {x}" for x in e["requirements"])]
    return "\n".join(out)


def _tabs(name: str) -> tuple[TabSpec, ...]:
    axes = tuple(metrics.METRICS[m][0] for m, _ in AXES)
    return {
        "ppa_target": (TabSpec("targets", "Targets", ("Requirement", "Metric", "Limit", "Kind"), _target_rows, _target_detail,
                               "the PPA requirements found in the spec, with the words they come from", summary=_target_line, empty="no targets yet: run (r), then choose A or B"),),
        "ppa_baseline": (TabSpec("baseline", "Baseline", ("Measure", "Original RTL", "Baseline", "Target"), _baseline_rows, _baseline_detail,
                                 "what the rounds are compared with; measured again when the RTL was edited from outside", empty="not measured yet"),),
        "ppa_propose": (TabSpec("proposals", "Proposals", ("Round", "", "Outcome", "Proposal", *axes, "Changes"), _proposal_rows, _proposal_detail,
                                "predicted change of each metric; you choose in the Questions tab", summary=_proposal_line, empty="no proposals yet"),),
        "ppa_apply": (TabSpec("changes", "Changes", ("Round", "", "Outcome", "Proposal", "Module", "Goes to", "Touches"), _apply_rows, _apply_detail,
                              "what was handed to the owner flow, and what it did to the RTL", empty="nothing handed over yet"),),
        "ppa_verify": (TabSpec("ppa", "PPA", (), lambda app: [], widget=PpaTab),
                       TabSpec("checks", "Function check", ("Round", "RTL = RTL", "dv tests", "LEC", "Result", "Decision"), _check_rows, _check_detail, "does the changed design still do the same? every round, newest first", empty="no check has run yet"),
                       TabSpec("rounds", "Rounds", ("#", "Applied", *axes, "Result", "Decision"), _round_rows, _round_detail, "before → measured, per round", empty="no finished round yet")),
    }[name]


def _build(step: "StepDef"):
    return VlsitPanel(step, (*_tabs(step.name), TabSpec("tasks", "Tasks", ("#", "Task", "Result", "Status"), _task_rows(step), _task_detail(step),
                                                        "the tasks of this step and what each did in the last run")))


for _name, _ in STEPS:
    register_panel(f"ppa.{_name}", _build)
