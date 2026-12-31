"""Task `handoff`: what cannot be waived goes to the flow that owns it, as the flows do today: an RTL fix is a scoped change request of the
owner flow's rtl step, a spec decision one of its spec step, an SDC request that is plain SDC commands is added to `constraints/sdc/extra.tcl`
here. Each request carries the violation as the tool reported it, where its report and the tool's log are, the fix with its evidence, and your
own words when you marked the violation not waivable.

Nothing leaves without you: in a lane's run the task only says what is waiting (`note`); the gate then asks you (`LaneStep.follow_up`), and the
action `sanity_handoff` (`send`: the Waivers tab's h / H, `q3tui act`, the assistant, `q3tui loop`, the ECO flow's verify) sends it. What was
sent is remembered (lib/memory.py): the same request does not go out twice."""

from __future__ import annotations

from datetime import datetime

from q3tui.flows.fpga.lib import sdc as sdcmod
from q3tui.flows.sanity.lib import memory, waivers
from q3tui.flows.sanity.lib.base import check_json, waivers_json

TASK = ("handoff", "what cannot be waived, to the flow that owns it (rtl / spec; an SDC command to constraints/sdc/extra.tcl), with the tool's "
                   "report and log and your words. The gate asks you first; `sanity_handoff` sends")


def pending(step, engine, held: bool = False) -> list[dict]:
    """The decisions that can be handed off and were not yet (a group's member goes with its group); `held`: with those that wait for your word."""
    skip = set() if held else step.held(engine)
    has_json = sdcmod.load(engine.project) is not None  # (a hand-written SDC has no sdc.json to add to: its requests stay yours)
    return [i for i in step.items(engine) if not i.get("handed_off") and not i.get("group") and i["id"] not in skip
            and (i["action"] in ("fix_rtl", "spec") or (has_json and i["action"] == "sdc" and sdcmod.extra_lines(i.get("sdc_request", "")) is not None))]


def note(step, ctx, plan: dict) -> None:
    """The task's row of this run: what waits to be handed off, what was."""
    waiting = pending(step, ctx.engine)
    sent = [i for i in plan.get("items", []) if i.get("handed_off") and not i.get("group")]
    if not waiting and not sent:
        step.task(ctx, "handoff", "nothing to hand off", "skipped")
        return
    owner = str(step.options.get("handoff_flow") or "rtl")
    text = "; ".join(x for x in (
        f"{len(waiting)} waiting for you ({', '.join(i['id'] for i in waiting)[:120]}): approve the gate, or sanity_handoff → '{owner}'" if waiting else "",
        f"{len(sent)} handed off ({', '.join(i['id'] + ' → ' + i['handed_off']['flow'] + ':' + i['handed_off']['step'] for i in sent)[:160]})" if sent else "") if x)
    step.task(ctx, "handoff", text, "waiting" if waiting else "handed")


def send(ops, ids: str) -> str:
    """The action `sanity_handoff`: send the `fix_rtl` / `spec` decisions of every lane to the owner flow, as change requests of its steps
    (rtl: scoped to the module; spec), and the plain SDC commands to extra.tcl."""
    from q3tui import flows
    from q3tui.flows.fpga import addon as fpga_addon
    from q3tui.flows.sanity.tasks.summary import task as summary
    from q3tui.flows.sanity.lib.lane import LaneStep
    from q3tui.pipeline.engine import Engine, EngineError

    steps = [s for s in ops.engine.steps if isinstance(s, LaneStep)]
    if not steps:
        raise EngineError("this flow has no Sanity lane")
    wanted = {i.strip().upper() for i in ids.split(",") if i.strip()}  # "V1,V3" or "cdc:V1" (each lane numbers its violations from V1)
    ops.engine.save()
    others: dict[str, Engine] = {}  # one engine per owner flow: each lane hands off to its own handoff_flow
    sent = []
    from q3tui.flows.eco.lib.ref import ECO_STEP, eco_owner
    eco = eco_owner(ops.project)  # (a project-mode ECO is on: its eco_rtl / eco_spec make the fixes, the smallest change, judged first)
    for step in steps:
        name = eco or str(step.options.get("handoff_flow") or "rtl")
        if name == ops.engine.flow.name:
            raise EngineError("handoff_flow is this flow itself")
        plan, report = step.plan(ops.engine), step.report(ops.engine)
        if not plan.get("items"):
            continue
        by_id = {v["id"]: v for v in report.get("violations", [])}
        by_sig = {i["sig"]: i for i in plan.get("items", [])}
        held = step.held(ops.engine)
        log = f"report {ops.project.rel(step.table_files(ops.engine)[0])} {{id}}" + (f", tool log {report['log']}" if report.get("log") else "")
        for d in plan.get("items", []):
            tag, plain = f"{step.role}:{d['id']}".upper(), d["id"].upper()
            if d.get("group"):  # (a member decided as its group: sent once, with the group's first violation; it shares its hand-off)
                d["handed_off"] = d.get("handed_off") or (by_sig.get(d["group"]) or {}).get("handed_off")
                continue
            if d.get("handed_off") or (wanted and not ({tag, plain} & wanted)) or (not wanted and d["id"] in held):
                continue
            if d["action"] == "sdc":  # a constraint the review found missing: applied to the SDC here (only plain SDC commands; else it stays yours)
                lines = sdcmod.extra_lines(d.get("sdc_request", ""))
                if lines is not None:
                    try:
                        fpga_addon._edit(ops, lambda cfg, lines=lines: f"added to extra.tcl: {'; '.join(sdcmod.add_extra(cfg, lines)) or 'already there'}")
                    except EngineError as exc:  # (a hand-written SDC has no sdc.json to add to)
                        sent.append(f"{step.role}:{d['id']} not applied ({exc})")
                        continue
                    memory.record(ops.project, d["sig"], "sdc", "; ".join(lines))
                    d["handed_off"] = {"flow": ops.engine.flow.name, "step": "sdc", "at": datetime.now().isoformat(timespec="seconds"), "applied": lines}
                    sent.append(f"{step.role}:{d['id']} → sdc: {lines[0][:70]}")
                continue
            if d["action"] not in ("fix_rtl", "spec"):
                continue
            if name not in others:
                others[name] = Engine(ops.project, flow=flows.load_flow(name, ops.project.root))
            other = others[name]
            target, text = waivers.handoff_text(step.role, d, by_id[d["id"]], log.format(id=d["id"]))
            target = ECO_STEP.get(target, target) if eco else target
            if target not in other.by_name:
                raise EngineError(f"flow '{name}' has no step '{target}' to hand {tag} to")
            other.request_change(target, text)
            memory.record(ops.project, d["sig"], d["action"], d.get("change") or d.get("reason", ""), d.get("module", ""))
            d["handed_off"] = {"flow": name, "step": target, "at": datetime.now().isoformat(timespec="seconds")}
            sent.append(f"{step.role}:{d['id']} → {name}:{target}")
        step.write(ops.engine, waivers_json(step.role), plan)
        summary.write(step, ops.engine, report, plan, step.read(ops.engine, check_json(step.role), {}) or {})
    if not any("not applied" not in s for s in sent):
        raise EngineError("no fix to hand off (run a lane first, or they were handed off already)")
    ops.engine.reload()
    for step in steps:  # (the hand-off is recorded in the output: not a user edit of the step's output)
        rec = ops.engine.state.steps.get(step.name)
        if rec is not None:
            rec.outputs = ops.engine._hash_files(step.outputs(ops.engine))
    ops.engine.save()
    return ops._log(steps[0].name, f"Sanity: handed off {', '.join(sent)}" + (f"; run the flow(s) {', '.join(f'{n!r}' for n in others)} to apply the RTL / spec ones "
                                   f"({'; '.join(f'q3tui --flow {n} run' for n in others)})" if others else "") + f"; then run {ops.engine.flow.name} again")
