"""Task `summary`: `reports/ppa_summary.md`, the design before, predicted and measured, round by round."""
from __future__ import annotations

from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.base import BASELINE_JSON, ORIGINAL_JSON
from q3tui.flows.ppa.tasks.measure.task import POWER_NOTE
from q3tui.flows.ppa.tasks.suggest.task import failures

TASK = ("summary", "reports/ppa_summary.md: before, predicted and measured, round by round")


def text(target: dict, baseline: dict, rounds: list[dict], cur: dict, original: dict) -> str:
    out = ["# PPA summary", "", f"Mode {target.get('mode')}: " + ("reach the spec" if target.get("mode") == "A" else "improve beyond the spec"), "",
           "| Metric | Target | Original RTL | Baseline | Now |", "|---|---|---|---|---|"]
    for k in metrics.MAIN:
        goal = ", ".join(metrics.target_text(t).split(" ", 1)[1] for t in target.get("targets", []) if t["metric"] == k) or "—"
        out.append(f"| {metrics.METRICS[k][0]} ({metrics.METRICS[k][1]}) | {goal} | {metrics.show(k, original.get(k))} | {metrics.show(k, (baseline.get('measure') or {}).get(k))} | {metrics.show(k, cur.get(k))} |")
    if bad := metrics.missed(target.get("targets", []), cur):
        out += ["", "**Not met:** " + "; ".join(f"{t['id']} {metrics.target_text(t)}" for t in bad)]
    if target.get("other"):
        out += ["", "**Not measured by synthesis:** " + "; ".join(f"{o['id']} {o['text']}" for o in target["other"])]
    for r in rounds:
        out += ["", f"## Round {r['round']}: {r['result']}, {r['decision']}", "", r["why"], "", "| Metric | Before | Predicted | Measured |", "|---|---|---|---|"]
        for k in metrics.MAIN:
            lo, hi = (r.get("predicted") or {}).get(k) or (None, None)
            out.append(f"| {metrics.METRICS[k][0]} | {metrics.show(k, r['before'].get(k))} | {metrics.show(k, lo)} to {metrics.show(k, hi)} | {metrics.show(k, (r.get('after') or {}).get(k))} |")
        out += ["", *(f"- {p['id']} {p['title']} ({', '.join(p['methods'])}): {p['change']}" for p in r["applied"])]
        checks = r.get("checks") or {}
        out += [f"- Function check: {k} {checks[k]['status']}" + (f" ({checks[k]['note']})" if checks[k].get("note") else "") for k in ("formality", "dv", "netlist") if k in checks]
        out += [f"- {x}" for x in failures(r)]
        out += [f"- Lesson: {x}" for x in r.get("lessons") or []]
    return "\n".join([*out, "", f"_Note: {POWER_NOTE}._", ""])


def run(step, ctx) -> None:
    engine = ctx.engine
    f = step.summary_md(engine)
    f.parent.mkdir(parents=True, exist_ok=True)
    baseline = step.read(engine, BASELINE_JSON, {}) or {}
    original = (step.read(engine, ORIGINAL_JSON, {}) or baseline).get("measure") or {}
    f.write_text(text(step.target(engine), baseline, [{**r, "round": i} for i, r in enumerate(step.all_rounds(engine), 1)], step.current(engine), original))
    step.task(ctx, "summary", ctx.project.rel(f))
