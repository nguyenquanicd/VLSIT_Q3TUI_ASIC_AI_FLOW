"""Task `run_sanity`: the lane's tool (VC Static, the step's `tool_role`) on the script `env_setup` wrote.

`analyze`: the run without waivers; every fatal, error and warning of the tool's report is a violation, kept as data
(`schemas/<role>_report.json`). The report of the same design and script is kept (the lane runs again after each of your answers: the tool
does not). The tool not being there fails the step; the tool failing is `ToolRunFailed` with its errors: the lane hands them to `env_setup`.

`check`: once every violation is waived, the tool runs again with the waivers sourced after the check (`build/sanity/<role>_waive.tcl`) and
nothing may be left: the result is `schemas/<role>_check.json` (`verified`). While something is not waived, the result says what is open
without a run (it goes to `handoff`, or waits for you). Code only, no LLM."""

from __future__ import annotations

import time
from collections import Counter
from pathlib import Path

import anyio

from q3tui.core.project import sha256_json
from q3tui.eda import tools as toolmod
from q3tui.eda.base import ToolUnavailable
from q3tui.flows.sanity.lib import vcstatic, waivers
from q3tui.flows.sanity.lib.base import check_json, report_json
from q3tui.flows.sanity.lib.lane import VC_STATIC
from q3tui.pipeline.base import StepContext, StepFailed

TASK = ("run_sanity", "the tool on the run script: the violations as data. A tool error goes back to env_setup; violations go to add_waiver; "
                      "with every violation waived the tool runs again with the waivers and nothing may be left")


class ToolRunFailed(StepFailed):
    """The tool ran and failed: `errors` are its own messages (the environment's to fix: env_setup)."""

    def __init__(self, message: str, errors: list[str]):
        super().__init__(message)
        self.errors = errors


def _tools(step, engine):
    role = step.tool_role
    try:
        tools = step.tools(engine)
        if not toolmod.available(tools, role):
            raise ToolUnavailable(f"the `{role}` tool was not found ({VC_STATIC})")
    except ToolUnavailable as exc:
        raise StepFailed(f"{step.role.upper()} not run: {exc}") from exc
    return tools


def _run(step, engine, tools, script: Path, work: Path, top: str):
    """The tool on `script` in `work`: (result, the violations of its report, the infos, the raw report)."""
    role = step.role
    for old in work.glob("*.rpt"):
        old.unlink()
    res = toolmod.run_role(tools, step.tool_role, work, {"script": script, "top": top, "filelist": step.filelist(engine),
                                                         "files": step.rtl_files(engine), "workdir": work})
    toolmod.check_broken(res, step.tool_role)
    raw = work / f"{role}_violations.rpt"
    if not res.ok:
        errors = [d.message for d in res.errors[:20]]
        raise ToolRunFailed(f"{role.upper()} failed: " + "; ".join(errors[:3]) + f" (log: {res.log_path})", errors)
    if not raw.is_file():  # (a clean run writes one too: no report is a tool that did not get to the end, never "clean")
        raise StepFailed(f"the {role.upper()} tool finished but wrote no violation report ({raw.name}); check the report command of "
                         f"{engine.project.rel(script)} (log: {res.log_path})")
    text = raw.read_text(errors="replace")
    found, infos = vcstatic.parse_report(text)
    if not found and vcstatic.declared(text):
        raise StepFailed(f"{role.upper()}: the report {raw.name} counts violations but none could be read from it (a format Q3TUI does not know yet)")
    return res, found, infos, text


async def analyze(step, ctx: StepContext) -> tuple[dict, bool]:
    """(the report, True when the tool ran now)."""
    engine, project, role = ctx.engine, ctx.project, step.role
    setup = step.setup_script(engine)
    fits = {"rtl": step.rtl_hash(engine), "sdc": step.sdc_hash(engine) if step.uses_sdc else "", "script": sha256_json(setup.read_text())[:12]}
    prev = step.report(engine)
    if prev and not ctx.regenerate and all(prev.get(k) == v for k, v in fits.items()):
        step.task(ctx, "run_sanity", f"the report is of this design and script: kept ({len(prev.get('violations', []))} violation(s))", "skipped")
        return prev, False
    tools = await anyio.to_thread.run_sync(lambda: _tools(step, engine))
    top, work = step.top(engine), step.workdir(engine)
    ctx.emit("log", message=f"{role.upper()} analysis of {top}" + (f" with {project.rel(step.sdc_top(engine))}" if step.uses_sdc else "") + "…")
    if stale := vcstatic.clear_stale_lock(work):
        ctx.emit("log", message=f"{role.upper()}: {stale}")
    t0 = time.monotonic()
    res, found, infos, text = await anyio.to_thread.run_sync(lambda: _run(step, engine, tools, setup, work, top), abandon_on_cancel=True)
    violations = [{"id": f"V{i}", **v} for i, v in enumerate(found, 1)]
    kept = step.sanity_dir(engine) / f"{role}_violations.rpt"
    kept.write_text(text)
    report = {"tool": res.vendor, "top": top, "status": "clean" if not violations else "violations", "runtime_s": round(time.monotonic() - t0, 1),
              "log": project.rel(Path(res.log_path)), "report": project.rel(kept), **fits, "infos": infos, "violations": violations}
    step.write(engine, report_json(role), report)
    ctx.emit("log", message=f"{role.upper()}: {len(violations)} violation(s) ({infos} info) in {time.monotonic() - t0:.0f} s")
    step.task(ctx, "run_sanity", f"{len(violations)} violation(s), {infos} info ({report['runtime_s']} s; log {report['log']})"
              + (" → add_waiver" if violations else " → summary"))
    return report, True


def verdict(r: dict) -> str:
    if r.get("not_run"):
        return f"{r['role'].upper()}: NOT RUN ({r['not_run']})"
    text = f"{r['role'].upper()}: {r['waived']}/{r['total']} waived, {r['open']} open" + (f", {r['warnings']} warning(s) left" if r.get("warnings") else "")
    if not r.get("verified"):
        return text + (" (not run with the waivers yet: something is not waived)" if r["open"] else "")
    if r["ok"]:
        return text + " (the tool ran again with the waivers)"
    return text + f" (expected {r['expected_open']}); MISMATCH — " + "; ".join(x for x in (
        f"waived but still reported: {', '.join(r['still_open_but_waived'])}" if r["still_open_but_waived"] else "",
        f"open but not expected: {', '.join(r['waived_but_not_applied'])}" if r["waived_but_not_applied"] else "",
        f"no waive command for: {', '.join(r['not_expressed'])}" if r["not_expressed"] else "",
        f"count {r['open']} ≠ {r['expected_open']}" if r["open"] != r["expected_open"] else "") if x)


def _with_waivers(step, engine, report: dict, plan: dict, base: dict, tcl: str, skipped: list[str]) -> dict:
    role = step.role
    waive = step.waive_script(engine)
    waive.parent.mkdir(parents=True, exist_ok=True)
    waive.write_text(tcl)
    tools = _tools(step, engine)
    work = step.workdir(engine) / "waived"  # (its own folder: the analysis' reports stay as they are)
    work.mkdir(parents=True, exist_ok=True)
    script = work / f"{role}_waive_setup.tcl"  # (the analysis script with the waivers sourced after the check)
    script.write_text(step.script_text(engine, report.get("top") or step.top(engine), work, waive))
    if stale := vcstatic.clear_stale_lock(work):
        engine.bus.emit("log", step.name, message=f"{role.upper()}: {stale}")
    t0 = time.monotonic()
    try:
        _res, left, _infos, _text = _run(step, engine, tools, script, work, report.get("top"))
    except ToolRunFailed as exc:
        raise StepFailed(f"the {role.upper()} tool did not produce the report with the waivers applied: {exc}") from exc
    by_id = {i["id"]: i for i in plan["items"]}
    sig = waivers.signature
    want = Counter(sig(v) for v in report["violations"] if by_id.get(v["id"], {}).get("action") != "waive")
    got = Counter(sig(v) for v in left)
    ids: dict[tuple, list[str]] = {}
    for v in report["violations"]:
        ids.setdefault(sig(v), []).append(v["id"])
    blocking = {sig(v) for v in [*report["violations"], *left] if step.blocks(v)}
    out = {**base, "verified": True, "runtime_s": round(time.monotonic() - t0, 1), "open": sum(n for s, n in got.items() if s in blocking),
           "expected_open": sum(n for s, n in want.items() if s in blocking),
           "not_expressed": skipped,
           "still_open_but_waived": sorted(i for s, n in (got - want).items() for i in ids.get(s, [])[:n]),
           "waived_but_not_applied": sorted(i for s, n in (want - got).items() for i in ids.get(s, [])[:n])}
    out["ok"] = out["open"] == out["expected_open"] and not (skipped or out["still_open_but_waived"] or out["waived_but_not_applied"])
    return out


async def check(step, ctx: StepContext, report: dict, plan: dict) -> dict:
    """What is open after the waivers (`schemas/<role>_check.json`); the tool runs again with them once every violation is waived."""
    engine, project, role = ctx.engine, ctx.project, step.role
    violations, items = report.get("violations", []), plan.get("items", [])
    waived = sum(i["action"] == "waive" for i in items)
    total = len(violations)
    decided = {i["id"]: i["action"] for i in items}
    left = [v for v in violations if decided.get(v["id"]) != "waive"]
    # (a warning of a lane that only blocks on errors is reviewed, not open, unless the review found a real RTL bug behind it)
    n_open = sum(step.blocks(v) or decided.get(v["id"]) == "fix_rtl" for v in left)
    base = {"role": role, "waivers": project.rel(step.waive_script(engine)), "rtl": report.get("rtl", ""), "script": report.get("script", ""),
            "runtime_s": 0, "total": total, "waived": waived, "open": n_open, "expected_open": n_open, "warnings": len(left) - n_open, "verified": False,
            "not_expressed": [], "still_open_but_waived": [], "waived_but_not_applied": [], "ok": True}
    if not total:  # (a clean analysis: nothing to waive, nothing may be left)
        out = {**base, "verified": True}
    elif n_open or not waived:  # (something is not waived: it goes to handoff or waits for you; no run until every violation is waived)
        out = base
        ctx.emit("log", message=verdict(out))
    else:
        tcl, skipped = waivers.waive_tcl(violations, items, report.get("rtl", ""), role)
        base["waive_tcl"] = sha256_json(tcl)[:12]
        prev = step.read(engine, check_json(role), {}) or {}
        if prev.get("verified") and not ctx.regenerate and all(prev.get(k) == base[k] for k in ("rtl", "script", "waive_tcl", "total")):
            step.task(ctx, "run_sanity", verdict(prev) + ": the same waivers on the same report, kept", "skipped")
            return prev
        ctx.emit("log", message=f"{role.upper()} again with the waivers ({waived} of {total})…")
        out = await anyio.to_thread.run_sync(lambda: _with_waivers(step, engine, report, plan, base, tcl, skipped), abandon_on_cancel=True)
        ctx.emit("log", message=verdict(out))
        step.task(ctx, "run_sanity", verdict(out), "done" if out["ok"] else "failed")
    step.write(engine, check_json(role), out)
    return out
