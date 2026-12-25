"""PPA step `ppa_baseline`: a synthesis of the RTL as it is now, measured against the targets. When there is none the asic flow is asked to
run (after you agree). Once measured the baseline stays, whatever the rounds change, until the targets or the RTL change from outside."""
from __future__ import annotations

from pathlib import Path

from q3tui.flows.asic.lib.base import SYNTH_JSON
from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.base import BASELINE_JSON, ORIGINAL_JSON, TARGET_JSON, PpaStep, baseline_id
from q3tui.flows.ppa.tasks.ask_user import task as ask_user
from q3tui.flows.ppa.tasks.check_synth import task as check_synth
from q3tui.flows.ppa.tasks.handoff import task as handoff
from q3tui.flows.ppa.tasks.measure import task as measure
from q3tui.pipeline.base import StepContext, StepFailed

RUN, MINE = "Run the asic flow now", "I run it myself"


class Step(PpaStep):
    name = "ppa_baseline"
    title = "PPA baseline"
    deps = ("ppa_target",)
    tasks = (check_synth.TASK, ask_user.TASK, handoff.TASK, measure.TASK)

    def inputs(self, engine) -> list[Path]:
        # (measured: the synthesis and the RTL are no longer inputs — the rounds change them, the baseline stays)
        live = [] if self.ready(engine, BASELINE_JSON, "ready") else [self.artifact(engine, SYNTH_JSON), *self.rtl_files(engine)]
        return [self.artifact(engine, TARGET_JSON), self.answers_file(engine), *live]

    def outputs(self, engine) -> list[Path]:
        return [f for f in [self.artifact(engine, BASELINE_JSON), self.artifact(engine, ORIGINAL_JSON)] if f.is_file()]

    def missing_input(self, engine) -> str | None:
        if not self.ready(engine, TARGET_JSON, "ready"):
            return "your option (step ppa_target)"
        if (self.read(engine, BASELINE_JSON, {}) or {}).get("status") == "yours" and not self.synth_current(engine):
            return "a synthesis of the RTL as it is now: run the asic flow (q3tui --flow asic run)"
        return None

    async def run(self, ctx: StepContext) -> None:
        engine = ctx.engine
        target = self.target(engine)
        why = check_synth.run(self, ctx)
        if why:
            answer = ask_user.run(self, ctx, f"synth:{self.rtl_sha(engine)}:{why}", "PPASYN", f"The PPA is measured from the ASIC synthesis, and {why}. Run the asic flow now?", [
                (RUN, "it runs here, up to asic_synth; its review gates stay yours"), (MINE, "this flow goes on once the synthesis is there")])
            self.write(engine, BASELINE_JSON, {"status": "waiting" if answer is None else "yours" if ask_user.starts(answer, MINE) else "running", "why": why})
            if answer is None or ask_user.starts(answer, MINE):
                return
            outcome = await handoff.run_flow(self, ctx, "asic", stop="asic_synth")
            if not self.synth_current(engine):
                raise handoff.stopped("asic", outcome)
        m = measure.run(self, ctx, target["targets"])
        if m["fmax_mhz"] is None and m["area_um2"] is None:
            raise StepFailed("the synthesis result has no timing and no area: look at the asic flow's asic_synth step")
        note = measure.slow_clock(target["targets"], m)
        if note:
            ctx.emit("warning", message=f"PPA: {note}")
        if not self.artifact(engine, ORIGINAL_JSON).is_file():
            self.write(engine, ORIGINAL_JSON, {"measure": m})
        self.write(engine, BASELINE_JSON, {"status": "ready", "id": baseline_id(m), "measure": m, "missed": [t["id"] for t in metrics.missed(target["targets"], m)],
                                           "note": note})
