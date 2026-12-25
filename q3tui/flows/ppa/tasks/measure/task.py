"""Task `measure`: timing, area and power of the last synthesis, against the targets and against the design before."""
from __future__ import annotations

from q3tui.flows.ppa.lib import metrics

TASK = ("measure", "Fmax, area and power of the synthesis against the targets and the measurement before")
POWER_NOTE = "power uses the tool's default activity (no SAIF): compare it between rounds, do not read it as the chip's power"


def run(step, ctx, targets: list[dict]) -> dict:
    """The measurement of schemas/asic_synth.json."""
    m = metrics.measured(step.synth(ctx.engine))
    bad = metrics.missed(targets, m)
    step.task(ctx, "measure", ", ".join(f"{metrics.METRICS[k][0]} {metrics.show(k, m[k])} {metrics.METRICS[k][1]}" for k in metrics.MAIN)
              + (f"; not met: {', '.join(metrics.target_text(t) for t in bad)}" if bad else "; every measured target is met") + f"; {POWER_NOTE}")
    return m


def slow_clock(targets: list[dict], m: dict) -> str:
    """A synthesis at a slower clock than the target does not try to reach it: say so."""
    want = max((t["limit"] for t in targets if t["metric"] == "fmax_mhz"), default=None)
    slow = {n: f for n, f in (m.get("clocks") or {}).items() if want and f and f < want}
    if not slow or (m.get("fmax_mhz") or 0) >= want:
        return ""
    return (f"the SDC asks {', '.join(f'{n} {f:g} MHz' for n, f in slow.items())} but the target is {want:g} MHz: Design Compiler stops optimizing once the SDC is "
            "met, so set the target clock in the SDC (or its ASIC MHz) before judging the RTL")
