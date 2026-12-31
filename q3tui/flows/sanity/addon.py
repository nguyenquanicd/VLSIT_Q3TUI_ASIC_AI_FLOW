"""Add-on of the Sanity flow (q3tui/addons.py): the SDC actions (the FPGA flow's: both work on `constraints/sdc/`), `sanity_mark` (your mark on a
violation: waive / cannot be waived — task add_waiver) and `sanity_handoff` (what cannot be waived, to the flow that owns the RTL and the spec —
task handoff, as the ASIC flow's `asic_handoff` does)."""

from __future__ import annotations

from q3tui.flows.fpga import addon as fpga_addon

MARKS = {"waive": "waive", "no_waive": "no_waive", "cannot": "no_waive", "nowaive": "no_waive", "clear": "", "none": ""}


def _lane(ops, lane: str):
    from q3tui.flows.sanity.lib.lane import LaneStep
    from q3tui.pipeline.engine import EngineError

    lanes = {s.role: s for s in ops.engine.steps if isinstance(s, LaneStep)}
    step = lanes.get(lane.strip().lower())
    if step is None:
        raise EngineError(f"no lane '{lane}' in this flow (lanes: {', '.join(lanes) or 'none'})")
    return step


def _mark(ops, lane: str, ids: str, mark: str, reason: str = "") -> str:
    """Your mark on violations of a lane (reviews/<lane>_marks.json, by what the violation is: it stays when the tool renumbers them)."""
    from datetime import datetime

    from q3tui.core.project import write_json
    from q3tui.pipeline.engine import EngineError

    step = _lane(ops, lane)
    key = mark.strip().lower().replace("-", "_").replace(" ", "_")
    if key not in MARKS:
        raise EngineError("mark is waive, no_waive or clear")
    value, reason = MARKS[key], " ".join(reason.split())
    if value == "waive" and not reason:
        raise EngineError("a waiver needs its reason (it is the waiver's comment in the tool): say why it is safe")
    by_id = {i["id"].upper(): i for i in step.items(ops.engine)}
    wanted = [i.strip().upper().split(":")[-1] for i in ids.split(",") if i.strip()]
    unknown = [i for i in wanted if i not in by_id]
    if not wanted or unknown:
        raise EngineError(f"no violation {', '.join(unknown) or '(none given)'} in the {step.role.upper()} review (run the lane first; ids: V1,V2)")
    marks = step.marks(ops.engine)
    done = []
    for i in wanted:
        item = by_id[i]
        for m in item.get("members") or [item["id"]]:  # (a group is decided once: your mark is its members' too)
            sig = by_id[m.upper()]["sig"]
            if value:
                marks[sig] = {"mark": value, "reason": reason, "id": m, "at": datetime.now().isoformat(timespec="seconds")}
            else:
                marks.pop(sig, None)
            done.append(m)
    write_json(step.marks_file(ops.engine), marks)
    what = {"waive": "waived by you", "no_waive": "marked not waivable", "": "mark cleared"}[value]
    return ops._log(step.name, f"{step.role.upper()}: {', '.join(done)} {what}" + (f" ({reason[:120]})" if reason else "")
                    + f"; run {ops.engine.flow.name} again (the lane decides again with it"
                    + ("; what cannot be waived gets a fix to hand off)" if value == "no_waive" else ")"))


def register(api) -> None:
    @api.action("sanity_handoff", "Hand the fixes of what cannot be waived (LINT / CDC / RDC / GCA) to the flow that owns the RTL and the spec: an RTL fix becomes a "
                "scoped change request for its rtl step, a spec question a change request for its spec step, each with the tool's report and log and the "
                "designer's words. That flow then updates the RTL (run it), "
                "and this flow's analysis runs again on the new RTL. An SDC request that is plain SDC commands is added to constraints/sdc/extra.tcl (sdc.json: extra_tcl) here, and the analysis runs again on it; "
                "anything else stays yours to apply.",
                {"ids": "violation ids separated by commas (V1,V2 or cdc:V1); empty: every fix not handed off yet"}, optional=("ids",))
    def sanity_handoff(ops, ids: str = "") -> str:
        from q3tui.flows.sanity.tasks.handoff import task as handoff

        return handoff.send(ops, ids)

    @api.action("sanity_mark", "The designer's mark on violations of a lane, which wins over the AI's proposal: `waive` (with the reason: it becomes the "
                "waiver, no AI), `no_waive` (it cannot be waived: the AI proposes the fix to hand off) or `clear`. The lane runs again on it.",
                {"lane": "lint, cdc, rdc or gca", "ids": "violation ids separated by commas (V1,V2)", "mark": "waive | no_waive | clear",
                 "reason": "why (needed for waive: it is the waiver's comment)"}, optional=("reason",))
    def sanity_mark(ops, lane: str, ids: str, mark: str, reason: str = "") -> str:
        return _mark(ops, lane, ids, mark, reason)

    api.setting("lint", "goal", "Lint goal", "text", "The rule set of the lint run (VC Static: configure_lint_setup -goal; default lint_rtl).")
    for lane in ("lint", "cdc", "rdc", "gca"):
        up = lane.upper()
        api.setting(lane, "extra_tcl", f"{up} extra Tcl", "text", f"Lines for the {up} script before the check ("
                    + ("set_case_analysis, disable_rule, …)." if lane == "gca" else f"configure_{lane}_*, set_app_var, …)."))
        api.setting(lane, "handoff_flow", f"Hand {up} fixes to flow", "text", "The flow that owns the RTL and the spec ((default rtl)).")
        api.setting(lane, "max_rounds", f"{up} env-fix rounds", "int", "Rounds run_sanity → env_setup when the tool fails; empty: pipeline.max_fix_iterations.",
                    nullable=True)
    fpga_addon.register_sdc(api)
