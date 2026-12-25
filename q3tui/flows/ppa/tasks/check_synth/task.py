"""Task `check_synth`: is there a synthesis result of the RTL as it is now (flow `asic`, Design Compiler)? If not, the task `handoff` runs that flow."""
from __future__ import annotations

TASK = ("check_synth", "is there an ASIC synthesis of this RTL and these constraints (flow asic, step asic_synth)")


def run(step, ctx) -> str | None:
    """None: there is one. Else why a synthesis is needed."""
    s = step.synth(ctx.engine)
    if not s:
        why = "the asic flow has not run a synthesis yet"
    elif s.get("status") != "pass":
        why = "the last synthesis did not finish"
    elif s.get("rtl_sha") != step.rtl_sha(ctx.engine):
        why = "the RTL changed since the last synthesis"
    else:
        ctx.engine.save()
        asic = step.other(ctx, "asic")
        view = asic.evaluate(asic.step("asic_synth"))
        why = None if view.status in ("done", "user") else f"asic_synth is {view.status} (its constraints, library or options changed)"
    step.task(ctx, "check_synth", why or "a synthesis of this RTL is there", "waiting" if why else "done")
    return why
