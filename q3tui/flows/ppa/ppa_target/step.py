"""PPA step `ppa_target`: option A (reach the spec) or B (improve beyond it), and the PPA requirements the spec states. Option A without a
requirement asks you for the targets; what you type also goes to the spec, as a change request of its flow."""
from __future__ import annotations

import re
from pathlib import Path

from q3tui.core.project import sha256_json
from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.base import TARGET_JSON, PpaStep
from q3tui.flows.ppa.tasks.ask_user import task as ask_user
from q3tui.flows.ppa.tasks.handoff import task as handoff
from q3tui.flows.ppa.tasks.trace_spec import task as trace_spec
from q3tui.pipeline.base import StepContext

A, B = "A: reach the spec", "B: improve beyond the spec"
EXAMPLE = "fmax >= 200 MHz, area <= 850 um2, power <= 60 uW"
WORDS = {"fmax": "fmax_mhz", "freq": "fmax_mhz", "frequency": "fmax_mhz", "area": "area_um2", "power": "power_uw", "dynamic": "dynamic_uw",
         "leakage": "leakage_uw", "slack": "wns_ns"}


def parse_targets(text: str) -> list[dict]:
    """`fmax >= 200 MHz, area <= 850 um2` as targets (what cannot be read is left out)."""
    out = []
    for name, op, num, unit in re.findall(r"([A-Za-z]+)\s*(>=|<=|≥|≤|>|<|=)\s*([\d.]+)\s*([A-Za-zµμ]+[2²]?|)", text):
        metric = WORDS.get(name.lower())
        limit = metrics.canonical(metric, float(num), unit) if metric else None
        if limit is not None:
            better = ">=" if metrics.METRICS[metric][2] > 0 else "<="
            out.append({"id": f"USER-{len(out) + 1}", "text": f"{name} {op} {num} {unit}".strip(), "hard": True, "source": "your answer", "quote": "",
                        "metric": metric, "op": better, "limit": limit})
    return out


class Step(PpaStep):
    name = "ppa_target"
    title = "PPA targets"
    tasks = (ask_user.TASK, trace_spec.TASK, handoff.TASK)

    def inputs(self, engine) -> list[Path]:
        return [*engine.project.spec_documents(), self.answers_file(engine)]

    def outputs(self, engine) -> list[Path]:
        return [f for f in [self.artifact(engine, TARGET_JSON)] if f.is_file()]

    def missing_input(self, engine) -> str | None:
        return self.missing_rtl(engine)

    async def run(self, ctx: StepContext) -> None:
        engine = ctx.engine
        prev = self.target(engine)
        choice = ask_user.run(self, ctx, "mode", "PPAMODE", "What should this PPA run do?", [
            (A, "check the spec's PPA requirements and change the design until they are met"),
            (B, "the AI looks for improvements; the spec's hard requirements stay met")])
        if choice is None:
            return
        mode = "B" if ask_user.starts(choice, "B") else "A"
        docs = sha256_json([f.read_text(errors="replace") for f in engine.project.spec_documents() if f.suffix.lower() in (".md", ".txt", ".rst", ".adoc")])
        if prev.get("docs") == docs and not ctx.regenerate:
            targets, other = prev["targets"], prev["other"]
        else:
            targets, other = await trace_spec.run(self, ctx)
        targets = [t for t in targets if t["source"] != "your answer"] or [t for t in targets if t["source"] == "your answer"]
        base = {"docs": docs, "other": other, "sent": prev.get("sent", "")}
        self.write(engine, TARGET_JSON, {**base, "status": "waiting", "mode": mode, "targets": targets})  # (kept while the question below waits)
        if mode == "A" and not targets:
            typed = ask_user.run(self, ctx, f"targets:{docs}", "PPATGT", "The spec states no PPA requirement the synthesis can measure. Which targets should be reached?", [
                (f"My targets: {EXAMPLE}", "type your own numbers; they also go to the spec flow as a change request"),
                (B, "no targets: let the AI improve the design")], auto=B)
            if typed is None:
                return
            if ask_user.starts(typed, "B:"):
                mode = "B"
            else:
                targets = parse_targets(typed)
                if not targets:
                    ctx.emit("warning", message=f"no target could be read from '{typed}'. Write them as: {EXAMPLE}. Going on as option B.")
                    mode = "B"
                elif base["sent"] != typed:
                    owner = str(self.options.get("handoff_flow") or "rtl")
                    engine.save()
                    self.other(ctx, owner).request_change("spec", "Add these PPA requirements, set by the designer, to the Performance, Power, and Area section (hard "
                                                          "requirements, measured by ASIC synthesis): " + "; ".join(metrics.target_text(t) for t in targets)
                                                          + ". Change nothing else.")
                    handoff._pull_requests(engine)
                    base["sent"] = typed
                    self.task(ctx, "handoff", f"your targets → {owner}:spec (applied when that flow runs)", "handed")
        self.write(engine, TARGET_JSON, {**base, "status": "ready", "mode": mode, "targets": targets})
        ctx.emit("log", message=f"PPA option {mode}; targets: {', '.join(metrics.target_text(t) for t in targets) or 'none'}")
