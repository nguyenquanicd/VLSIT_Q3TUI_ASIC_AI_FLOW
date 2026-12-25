"""PPA step `ppa_apply`: your choice goes to the flows that own the RTL, the spec and the SDC, after you agree. A copy of all of it is kept first."""
from __future__ import annotations

from pathlib import Path

from q3tui.core.project import sha256_json
from q3tui.flows.ppa.lib.base import APPLY_JSON, PLAN_JSON, PpaStep
from q3tui.flows.ppa.ppa_propose.step import OUTSIDE
from q3tui.flows.ppa.tasks.ask_user import task as ask_user
from q3tui.flows.ppa.tasks.check_function import task as check_function
from q3tui.flows.ppa.tasks.handoff import task as handoff
from q3tui.flows.ppa.tasks.restore import task as restore
from q3tui.pipeline.base import StepContext

HERE, SEND, NO = "Send and run here", "Send only", "Do not send"


class Step(PpaStep):
    name = "ppa_apply"
    title = "PPA apply"
    deps = ("ppa_propose",)
    tasks = (ask_user.TASK, restore.TASK, handoff.TASK)

    def inputs(self, engine) -> list[Path]:
        return [self.artifact(engine, PLAN_JSON), self.answers_file(engine)]

    def outputs(self, engine) -> list[Path]:
        return [f for f in [self.artifact(engine, APPLY_JSON)] if f.is_file()]

    def missing_input(self, engine) -> str | None:
        return "your choice of proposals (step ppa_propose)" if self.ready(engine, PLAN_JSON, "choose", "waiting", "stale") else None

    async def run(self, ctx: StepContext) -> None:
        engine = ctx.engine
        plan, prev = self.read(engine, PLAN_JSON, {}) or {}, self.read(engine, APPLY_JSON, {}) or {}
        if plan.get("status") != "chosen":
            self.write(engine, APPLY_JSON, {"status": "nothing", "why": plan.get("why", "")})
            return
        key = sha256_json([plan["key"], plan["rev"], plan["chosen"]])[:16]
        if prev.get("key") == key and prev.get("status") == "sent":
            ctx.emit("log", message="PPA: this choice was handed off already")
            return
        if plan["before"].get("rtl_sha") != self.rtl_sha(engine):  # (edited after you chose: the proposals and their numbers are of another RTL)
            ask_user.withdraw(self, engine)
            self.write(engine, APPLY_JSON, {"status": "waiting", "round": plan["round"]})
            engine.request_change("ppa_propose", OUTSIDE)
            engine.state.step_meta.setdefault(self.name, {})["loop"] = True
            return
        applied = [p for p in plan["proposals"] if p["id"] in plan["chosen"]]
        owner = str(self.options.get("handoff_flow") or "rtl")
        where = ", ".join(sorted({f"{p['id']} → {owner + ':' + p['target'] if p['target'] in ('rtl', 'spec') else 'the SDC' if p['target'] == 'sdc' else 'asic_synth.compile'}"
                                  for p in applied}))
        answer = ask_user.run(self, ctx, f"send:{key}", "PPASEND", f"Hand off {where}? A copy of the RTL, the SDC and the spec is kept first.", [
            (HERE, f"then the flows {owner}, dv (function) and asic (synthesis) run here; their review gates stay yours"),
            (SEND, f"you run {owner}, dv and asic yourself; this flow measures afterwards"), (NO, "nothing is changed")])
        if answer is None:
            self.write(engine, APPLY_JSON, {"status": "waiting", "round": plan["round"]})
            return
        if ask_user.starts(answer, NO):
            self.write(engine, APPLY_JSON, {"status": "nothing", "round": plan["round"], "why": "not sent: your answer"})
            return
        snap = restore.snapshot(self, ctx, plan["round"])
        failed = check_function.failing_tests(self, engine)
        sent = handoff.send(self, ctx, plan["round"], applied)
        self.write(engine, APPLY_JSON, {"status": "sent", "key": key, "round": plan["round"], "applied": applied, "sent": sent, "snapshot": snap,
                                        "run_here": not ask_user.starts(answer, SEND), "failed_before": failed})
