"""PPA step `ppa_verify`: the round's result. The owner flow makes the change, the function is checked (Formality, dv), the asic flow synthesizes,
and the measurement is set against the design before and the prediction. A result that is not better is yours to judge: revert or keep. Then
the next round starts, with what this one taught, until the target is met, you stop, or `max_rounds` / `max_retries` is reached. Unattended
(auto-answer) a result that is wrong, worse or no gain is reverted by itself, and the next proposals learn from it."""
from __future__ import annotations

from datetime import datetime
from pathlib import Path

from q3tui.flows.asic.lib.base import SYNTH_JSON
from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.base import APPLY_JSON, BASELINE_JSON, KEEP, PLAN_JSON, RESULT_JSON, REVERT, ROUNDS_JSON, PpaStep, rtl_diff
from q3tui.flows.ppa.tasks.ask_user import task as ask_user
from q3tui.flows.ppa.tasks.check_function import task as check_function
from q3tui.flows.ppa.tasks.check_synth import task as check_synth
from q3tui.flows.ppa.tasks.handoff import task as handoff
from q3tui.flows.ppa.tasks.measure import task as measure
from q3tui.flows.ppa.tasks.restore import task as restore
from q3tui.flows.ppa.tasks.summary import task as summary
from q3tui.pipeline.base import StepContext

UNDO, HOLD, NEXT, STOP = "Revert this round", "Keep it", "Another round", "Stop here"


class Step(PpaStep):
    name = "ppa_verify"
    title = "PPA verify"
    deps = ("ppa_apply",)
    tool_roles = ("asic_lec",)
    tasks = (handoff.TASK, check_function.TASK, check_synth.TASK, measure.TASK, ask_user.TASK, restore.TASK, summary.TASK)
    hashed_options = ("dv", "formality")

    def _apply(self, engine) -> dict:
        return self.read(engine, APPLY_JSON, {}) or {}

    def _closed(self, engine) -> bool:
        return (self.read(engine, RESULT_JSON, {}) or {}).get("closed") == self._apply(engine).get("key")

    def inputs(self, engine) -> list[Path]:
        # (a closed round: the RTL and the synthesis may move on without this step looking at them again)
        live = [] if self._closed(engine) else [self.artifact(engine, SYNTH_JSON), self.artifact(engine, "dv_test_results.json"), *self.rtl_files(engine)]
        return [self.artifact(engine, APPLY_JSON), self.answers_file(engine), *live]

    def outputs(self, engine) -> list[Path]:
        return [f for f in (self.artifact(engine, RESULT_JSON), self.artifact(engine, ROUNDS_JSON), self.summary_md(engine)) if f.is_file()]

    def reset_files(self, engine) -> list[Path]:
        return [f for f in super().reset_files(engine) if f.name != ROUNDS_JSON]  # (what the rounds taught is kept)

    def missing_input(self, engine) -> str | None:
        a = self._apply(engine)
        if a.get("status") == "waiting":
            return "your answer (step ppa_apply)"
        if a.get("status") == "sent" and not a["run_here"] and not self._closed(engine):
            if left := handoff.pending(self, engine):
                return f"the changes you chose: run the {self.options.get('handoff_flow') or 'rtl'} flow (it has change requests for {', '.join(left)}), then dv and asic"
            if not self.synth_current(engine):
                return "a synthesis of the changed RTL: run the dv and asic flows"
        return None

    async def run(self, ctx: StepContext) -> None:
        engine = ctx.engine
        a = self._apply(engine)
        if a.get("status") != "sent":
            self.write(engine, RESULT_JSON, {"status": "nothing", "why": a.get("why", "")})
            summary.run(self, ctx)
            return
        plan, targets = self.read(engine, PLAN_JSON, {}) or {}, self.target(engine)["targets"]
        res = self.read(engine, RESULT_JSON, {}) or {}
        if res.get("closed") == a["key"]:
            if res.get("after_kept") == "ask":
                self._next(ctx, plan, res)
            return
        if res.get("key") != a["key"] or res.get("sha") != self.rtl_sha(engine) or res.get("status") != "judged":
            res = await self._check(ctx, a, plan, targets)
        result, reqs = res["result"], res.get("requirements") or []
        if reqs:
            res = {**res, "why": f"{res['why']}; REQUIREMENTS CHANGED: {', '.join(reqs)}"}
        decision, words = KEEP, ""
        diff = rtl_diff(engine.project.root / a["snapshot"]["folder"] / "rtl", engine.project.rtl_dir)  # (before a revert takes it away)
        undo = bool(reqs) or result in ("worse", "broken", "no_change")
        # (the owner flow changed nothing at all: nothing to ask you; unattended it counts as a failed try)
        untouched = res["sha"] == a["snapshot"]["rtl_sha"] and not self._elsewhere(a) and not reqs and not ask_user.is_auto(self, engine)
        if (undo or result == "mixed") and not untouched:
            text = {"met": "The targets are met", "improved": "The result is better", "broken": "The changed design is not shown to do what it did before", "worse": "The result is worse", "mixed": "Some metrics are better, some worse",
                    "no_change": "The change brought nothing measurable"}[result]
            opts = [(f"{UNDO}{' (Recommended)' if undo else ''}", "the copy from before the round is put back; the next proposals learn from this one"),
                    (HOLD, "the changed design is the new starting point")]
            # (a person is always asked; unattended, only a mixed result is kept, and said)
            answer = ask_user.run(self, ctx, f"judge:{a['key']}:{res['sha']}", "PPAJUDGE", f"Round {a['round']}: {text}: {res['why']}. Revert or keep?", opts, auto=UNDO if undo else HOLD)
            if answer is None:
                return
            words = answer if not ask_user.starts(answer, UNDO, HOLD) else answer.partition(":")[2].strip()
            if ask_user.starts(answer, "revert"):
                restore.restore(self, ctx, a["snapshot"], a["applied"], res["sha"])
                decision = REVERT
        rounds = self.read(engine, ROUNDS_JSON, {}) or {"rounds": []}
        base = self.read(engine, BASELINE_JSON, {}) or {}
        # what the plan of this round said about earlier rounds belongs to them: the last one that taught something
        mine = [r for r in rounds["rounds"] if r.get("baseline") == base.get("id")]
        if mine and plan.get("lessons"):
            mine[-1]["lessons"] = plan["lessons"]
        rounds["rounds"].append({
            "round": a["round"], "baseline": base.get("id"), "at": datetime.now().isoformat(timespec="seconds"), "mode": plan.get("mode"), "applied": a["applied"],
            "proposals": plan["proposals"], "recommended": plan.get("recommended"), "sent": a["sent"], "diff": diff, "requirements": reqs,
            "before": plan["before"], "predicted": plan.get("predicted"), "after": res.get("after"), "checks": res["checks"], "result": result,
            "why": res["why"], "decision": decision, "words": words})
        self.write(engine, ROUNDS_JSON, rounds)
        res = {**res, "status": "closed", "closed": a["key"], "decision": decision}
        self.write(engine, RESULT_JSON, res)
        summary.run(self, ctx)
        ctx.emit("log", message=f"PPA round {a['round']}: {result} ({res['why']}), {decision}")
        self._next(ctx, plan, res)

    @staticmethod
    def _elsewhere(a: dict) -> bool:
        return any(p["target"] in ("sdc", "tool") for p in a["applied"])

    def _next(self, ctx, plan: dict, res: dict) -> None:
        """Go on or stop: after a revert or while option A misses a target the next proposals are made; else you are asked."""
        engine, n = ctx.engine, plan["round"]
        cur, targets = self.current(engine), self.target(engine)["targets"]
        broken = res["result"] == "broken" and res["decision"] == KEEP  # (you keep a design with a changed function: nothing is built on it unasked)
        if broken or (plan["mode"] == "A" and not metrics.missed(targets, cur)):
            return
        if why := self.spent(engine):
            self.write(engine, RESULT_JSON, {**res, "stopped": why})
            ctx.emit("warning", message=f"PPA: no further round: {why}")
            return
        if plan["mode"] == "B" and res["decision"] == KEEP:
            answer = ask_user.run(self, ctx, f"next:{res['closed']}", "PPANEXT", f"Round {n} is done: {res['why']}. Another round?", [
                (STOP, "the design stays as it is now"), (NEXT, "new proposals from the changed design")])
            if answer is None:
                self.write(engine, RESULT_JSON, {**res, "after_kept": "ask"})
                return
            self.write(engine, RESULT_JSON, {**res, "after_kept": "answered"})
            if not ask_user.starts(answer, "another"):
                return
        engine.request_change("ppa_propose", f"[ppa] round {n}: {res['result']}, {res['decision']}")
        engine.state.step_meta.setdefault(self.name, {})["loop"] = True  # (the engine updates ppa_propose, then comes back here)

    async def _check(self, ctx, a: dict, plan: dict, targets: list[dict]) -> dict:
        """The owner flow's change, the function, the synthesis, the verdict: schemas/ppa_result.json."""
        engine = ctx.engine
        owner = str(self.options.get("handoff_flow") or "rtl")
        base = {"key": a["key"], "round": a["round"]}
        at = lambda stage, checks: self.write(engine, RESULT_JSON, {**base, "status": "running", "stage": stage, "checks": checks})  # noqa: E731
        at("change", {})
        if handoff.pending(self, engine):
            outcome = await handoff.run_flow(self, ctx, owner)
            if handoff.pending(self, engine) or outcome != "complete":
                raise handoff.stopped(owner, outcome)
        reqs = restore.changed_requirements(self, engine, a["snapshot"])
        if reqs:
            ctx.emit("warning", message=f"PPA: this round changed what the design must do ({', '.join(reqs)}): read them in the {owner} flow before you keep it")
        base["requirements"] = reqs
        sha = self.rtl_sha(engine)
        if sha == a["snapshot"]["rtl_sha"] and not self._elsewhere(a):
            res = {**base, "status": "judged", "sha": sha, "result": "no_change", "why": f"the {owner} flow did not change the RTL", "after": None, "checks": {}}
            self.write(engine, RESULT_JSON, res)
            return res
        checks: dict = {}
        if sha != a["snapshot"]["rtl_sha"]:
            checks = await check_function.run(self, ctx, a["applied"], engine.project.root / a["snapshot"]["folder"] / "rtl", a["run_here"], a["failed_before"], at)
        sha = self.rtl_sha(engine)  # (dv may have had the RTL fixed)
        if checks and not checks["ok"]:
            why = "Formality finds a difference" + (f" ({n})" if (n := checks["formality"].get("note")) else "") if checks["formality"]["status"] == "not_equivalent" else f"{checks['dv']['note']}: {', '.join(checks['dv']['failing'][:5])}"
            res = {**base, "status": "judged", "sha": sha, "result": "broken", "why": why, "after": None, "checks": checks}
            self.write(engine, RESULT_JSON, res)
            return res
        at("synth", checks)
        if check_synth.run(self, ctx):
            if not a["run_here"]:
                raise handoff.stopped("asic", "not run on the changed RTL or constraints")
            outcome = await handoff.run_flow(self, ctx, "asic", stop="asic_synth")
            if not self.synth_current(engine) or outcome.startswith("failed"):
                raise handoff.stopped("asic", outcome)
        if self.options.get("formality", True):
            at("netlist", checks)
            checks = {"ok": True, **checks, "netlist": await check_function.netlist(self, ctx, a["run_here"])}
            checks["proven"] = checks.get("proven", True) and checks["netlist"]["status"] == "equivalent"
            if checks["netlist"]["status"] == "not_equivalent":
                res = {**base, "status": "judged", "sha": sha, "result": "broken", "why": f"the netlist: {checks['netlist']['note']}", "after": None, "checks": checks}
                self.write(engine, RESULT_JSON, res)
                return res
        after = measure.run(self, ctx, targets)
        verdict = metrics.outcome(plan["mode"], targets, plan["before"], after)
        why = verdict["why"]
        if checks and not checks.get("proven"):
            why += "; the function is not fully checked"
            ctx.emit("warning", message="PPA: the function of the changed design was not confirmed by every check that applies")
        if after["library"] != plan["before"].get("library") or after["clocks"] != plan["before"].get("clocks"):
            why += "; the library or the clocks changed too, so the difference is not only this round's"
        res = {**base, "status": "judged", "sha": sha, "result": verdict["result"], "why": why, "after": after, "gains": verdict["gains"], "checks": checks}
        self.write(engine, RESULT_JSON, res)
        return res
