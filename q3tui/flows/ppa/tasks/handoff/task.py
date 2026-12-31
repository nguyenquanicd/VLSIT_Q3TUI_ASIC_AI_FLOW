"""Task `handoff`: work for the flow that owns it. `send` queues the chosen proposals as change requests of the rtl / spec flow, adds SDC commands to
the shared SDC and sets a compile option of the asic flow; `run_flow` runs another flow inside this step (as the ECO flow's verify does).
Neither happens before you said so (task `ask_user`); a gate of the other flow stays yours to approve."""
from __future__ import annotations

from q3tui.flows.fpga.lib import sdc as sdcmod
from q3tui.pipeline.base import StepFailed

TASK = ("handoff", "the work to the flow that owns it, after you agreed: rtl and spec as change requests, SDC commands, a compile option, a run of rtl / dv / asic")
TAG = "PPA round"  # (how this flow finds its own requests in the owner's queue)


def request_text(n: int, p: dict) -> tuple[str, str]:
    """(step of the owner flow, change request) of one proposal."""
    risk = f" Watch: {p['risk']}" if p.get("risk") else ""
    code = f"\nToday:\n{p['before_code']}\nIntended:\n{p['after_code']}" if p.get("after_code") else ""
    if p["target"] == "rtl":
        return "rtl", (f"[rtl:{p['module']}] {TAG} {n}, {p['id']} ({', '.join(p['methods'])}): {p['change']} Evidence: {p['why']}{risk} "
                       f"The ports of the top module, the behaviour in every cycle and every requirement tag stay unchanged; lint stays clean.{code}")
    return "spec", (f"{TAG} {n}, {p['id']} ({', '.join(p['methods'])}): {p['change']} Reason: {p['why']}{risk} "
                    "State the new latency / interface / intent in the requirements it affects, and change only those.")


def compile_option(step, ctx) -> str:
    return str(step.other(ctx, "asic").step("asic_synth").options.get("compile") or "compile_ultra")


def set_compile(ctx, value: str) -> None:
    ctx.project.cfg.pipeline.step_options.setdefault("asic_synth", {})["compile"] = value
    ctx.project.save_config_values({"pipeline": {"step_options": {"asic_synth": {"compile": value}}}})


def send(step, ctx, n: int, proposals: list[dict]) -> list[dict]:
    """Hand each proposal to its owner; returns [{"id", "to", "note"}]. (Checked before anything is sent: a failure leaves nothing half done.)"""
    from q3tui import flows

    engine, out = ctx.engine, []
    if any(p["target"] == "sdc" for p in proposals) and sdcmod.load(ctx.project) is None:
        raise StepFailed("constraints/sdc/sdc.json does not exist: a hand-written SDC is yours to change; choose again without the SDC proposal")
    owner = str(step.options.get("handoff_flow") or "rtl")
    steps = {s.id for s in flows.load_flow(owner, ctx.project.root).steps}
    if lost := {request_text(n, p)[0] for p in proposals if p["target"] in ("rtl", "spec")} - steps:
        raise StepFailed(f"flow '{owner}' has no step {', '.join(sorted(lost))} (option handoff_flow)")
    engine.save()  # (one pipeline.json for every flow: the owner's engine below starts from it)
    other = step.other(ctx, owner)
    for p in proposals:
        if p["target"] in ("rtl", "spec"):
            target, text = request_text(n, p)
            other.request_change(target, text)
            out.append({"id": p["id"], "to": f"{owner}:{target}"})
        elif p["target"] == "sdc":
            added = step.sdc_edit(engine, sdcmod.extra_lines(p["sdc_lines"]))
            out.append({"id": p["id"], "to": "constraints/sdc", "note": "; ".join(added) or "already there"})
        else:
            now = compile_option(step, ctx)
            if p["tool_flag"] not in now.split():
                set_compile(ctx, f"{now} {p['tool_flag']}")
            out.append({"id": p["id"], "to": "asic:asic_synth", "note": f"compile: {now} {p['tool_flag']}"})
    _pull_requests(engine)
    step.task(ctx, "handoff", ", ".join(f"{s['id']} → {s['to']}" for s in out), "handed")
    return out


def _pull_requests(engine) -> None:
    from q3tui.pipeline.state import PipelineState

    engine.state.feedback = PipelineState.load(engine.state_path).feedback


def pending(step, engine) -> list[str]:
    """This flow's change requests the owner flow has not taken yet (from pipeline.json: another process may have run it)."""
    from q3tui.pipeline.state import PipelineState

    fb = PipelineState.load(engine.state_path).feedback
    return [s for s in ("spec", "rtl") if any(TAG in x for x in fb.get(s, []))]


async def run_flow(step, ctx, name: str, stop: str | None = None) -> str:
    """Run flow `name` on this project within this step (up to `stop`); returns its outcome. A flow that waits for you fails this step with what
    to do: a failed step runs again on your next run and goes on from there."""
    from q3tui.flows.ppa.tasks.ask_user.task import is_auto

    engine = ctx.engine
    ctx.emit("log", message=f"{step.title}: running the {name} flow{f' up to {stop}' if stop else ''}…")
    engine.save()
    try:
        other = step.other(ctx, name)
        outcome = await other.run(stop=stop, yes=is_auto(step, engine))
    except StepFailed as exc:
        outcome = f"failed: {exc}"
    # what that run took from the queues (not `reload`: inside a step it would replace the state this step's result is recorded in)
    _pull_requests(engine)
    waits = [v.name for v in other.status() if v.gate == "open"]
    step.task(ctx, "handoff", f"{name} flow: {outcome}", "waiting" if outcome == "gate" else "done" if outcome == "complete" else "failed")
    return f"gate: {', '.join(waits)}" if outcome == "gate" else outcome


def stopped(name: str, outcome: str) -> StepFailed:
    if outcome.startswith("gate"):
        return StepFailed(f"the {name} flow waits for your review ({outcome[6:]}): open it, approve, then run this flow again")
    return StepFailed(f"the {name} flow ended '{outcome}': open it to see why, then run this flow again")
