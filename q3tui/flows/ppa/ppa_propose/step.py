"""PPA step `ppa_propose`: what to change next. The RTL is analysed against the design as it stands, proposals come from the flow's knowledge and
from what the earlier rounds taught, and you choose. Nothing is changed here."""
from __future__ import annotations

import re
from pathlib import Path

from q3tui.core.project import sha256_json
from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.base import BASELINE_JSON, PLAN_JSON, TARGET_JSON, PpaStep
from q3tui.flows.ppa.tasks.analyze_rtl import task as analyze_rtl
from q3tui.flows.ppa.tasks.ask_user import task as ask_user
from q3tui.flows.ppa.tasks.suggest import task as suggest
from q3tui.pipeline.base import StepContext

STOP, MORE = "Stop here", "Improve further (as option B)"
OUTSIDE = "[ppa] the RTL changed outside this flow"


def chosen(answer: str, plan: dict) -> list[str]:
    """The proposal ids of your answer, in the plan's order (`P1, P3`; "all"; none: stop)."""
    head = answer.split(":", 1)[0] if re.match(r"\s*P\d", answer) else answer  # (a pick-list label names its proposals before the colon)
    ids = {x.upper() for x in re.findall(r"\bP\d+\b", head, re.I)}
    if re.match(r"\s*all\b", answer, re.I):
        ids = {p["id"] for p in plan["proposals"]}
    return [p["id"] for p in plan["proposals"] if p["id"] in ids]


class Step(PpaStep):
    name = "ppa_propose"
    title = "PPA proposals"
    deps = ("ppa_baseline",)
    tasks = (analyze_rtl.TASK, suggest.TASK, ask_user.TASK)
    hashed_options = ("max_rounds", "max_retries")

    def inputs(self, engine) -> list[Path]:
        # (the proposals are of this RTL: edited from outside they are out of date. Not once chosen: from then on the round itself changes it)
        rtl = [] if self.ready(engine, PLAN_JSON, "chosen") else self.rtl_files(engine)
        return [self.artifact(engine, TARGET_JSON), self.artifact(engine, BASELINE_JSON), self.answers_file(engine), *rtl]

    def outputs(self, engine) -> list[Path]:
        return [f for f in [self.artifact(engine, PLAN_JSON)] if f.is_file()]

    def missing_input(self, engine) -> str | None:
        if self.ready(engine, BASELINE_JSON, "yours"):
            return "a synthesis of the RTL as it is now: run the asic flow (q3tui --flow asic run), then this flow again"
        return None if self.ready(engine, BASELINE_JSON, "ready") else "the measurement of the design (step ppa_baseline)"

    def _finish(self, ctx, plan: dict, status: str, why: str) -> None:
        self.write(ctx.engine, PLAN_JSON, {**plan, "status": status, "why": why})
        ctx.emit("log", message=f"PPA: {why}")

    async def run(self, ctx: StepContext) -> None:
        engine = ctx.engine
        target, rounds, cur = self.target(engine), self.rounds(engine), self.current(engine)
        if cur.get("rtl_sha") != self.rtl_sha(engine):  # (the numbers are not of this RTL: measure again first)
            self.artifact(engine, BASELINE_JSON).unlink()
            ask_user.withdraw(self, engine)
            engine.request_change("ppa_baseline", OUTSIDE)
            engine.state.step_meta.setdefault(self.name, {})["loop"] = True
            self.write(engine, PLAN_JSON, {"status": "stale", "why": "the RTL changed outside this flow: it is measured again first"})
            ctx.emit("warning", message="PPA: the RTL changed outside this flow: measuring it again first")
            return
        prev = self.read(engine, PLAN_JSON, {}) or {}
        n, mode, targets = len(self.all_rounds(engine)) + 1, target["mode"], target["targets"]
        base = {"round": n, "mode": mode, "before": cur}
        if mode == "A" and not metrics.missed(targets, cur):
            blind = [t["id"] for t in metrics.judge(targets, cur) if t["met"] is None]
            why = "every measured target is met" + (f" (not measured: {', '.join(blind)})" if blind else "")
            more = ask_user.run(self, ctx, f"met:{sha256_json([targets, cur])}", "PPAMORE", f"Option A: {why}. Go on?", [
                (STOP, "the spec is met"), (MORE, "the AI looks for improvements; the targets stay as limits")])
            if more is None or not ask_user.starts(more, "improve"):
                return self._finish(ctx, base, "met" if more else "waiting", why)
            base["mode"] = mode = "B"
        if why := self.spent(engine):
            return self._finish(ctx, base, "limit", why)
        wishes = [f for f in ctx.feedback if not f.startswith("[ppa]")]
        key = sha256_json([mode, targets, cur, [(r["round"], r["decision"]) for r in rounds]])[:16]
        if prev.get("key") == key and prev.get("proposals") is not None and not wishes and not ctx.regenerate:
            plan = prev  # (this run is for your answer)
        else:
            facts = analyze_rtl.situation(mode, targets, target["other"], cur)
            if note := (self.read(engine, BASELINE_JSON, {}) or {}).get("note"):
                facts += f"\n\nNote: {note}."
            found = await analyze_rtl.run(self, ctx, facts)
            plan = {**base, "key": key, "rev": int(prev.get("rev", 0)) + 1, "analysis": found["summary"], "findings": found["findings"],
                    **await suggest.run(self, ctx, facts, found, rounds, wishes)}
            for p in plan["proposals"]:
                p["predicted"] = metrics.predict(cur, [p])
        plan = {k: v for k, v in plan.items() if k not in ("chosen", "predicted", "why")}
        if not plan["proposals"]:
            return self._finish(ctx, plan, "none", plan["no_proposal_reason"] or "no change is worth making")
        self.write(engine, PLAN_JSON, {**plan, "status": "choose"})
        by_id = {p["id"]: p for p in plan["proposals"]}
        effect = lambda ids: ", ".join(f"{metrics.METRICS[k][0]} {metrics.show(k, r[0])} to {metrics.show(k, r[1])} {metrics.METRICS[k][1]}"  # noqa: E731
                                       for k, r in metrics.predict(cur, [by_id[i] for i in ids]).items())
        rec = [i for i in plan["recommended"] if i in by_id]
        options = [(f"{' + '.join(rec)} (Recommended): {'; '.join(by_id[i]['title'] for i in rec)}", f"predicted: {effect(rec)}")]
        options += [(f"{i}: {p['title']}", f"{'/'.join(p['class'])} → {p['target']}; predicted: {effect([i])}") for i, p in by_id.items() if [i] != rec]
        options.append((f"{STOP}: change nothing", "type several ids to combine them, e.g. P1, P3"))
        answer = ask_user.run(self, ctx, f"choose:{key}:{plan['rev']}", "PPAPICK", f"Round {n}: which proposals should be applied? {plan['direction']}", options)
        if answer is None:
            return
        ids = chosen(answer, plan)
        if not ids:
            return self._finish(ctx, plan, "stopped", f"nothing applied: {answer}")
        self.write(engine, PLAN_JSON, {**plan, "status": "chosen", "chosen": ids, "predicted": metrics.predict(cur, [by_id[i] for i in ids])})
        ctx.emit("log", message=f"PPA round {n}: {', '.join(f'{i} {by_id[i]["title"]}' for i in ids)}")
