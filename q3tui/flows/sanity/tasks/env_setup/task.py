"""Task `env_setup`: the analysis environment of a lane and its run script.

The environment is the design intent the tool cannot infer (resets, black boxes, quasi-static signals, constants, reset synchronizers:
lib/setup.py), kept as data in `schemas/sanity_setup.json` and shared by the lanes that use it (`LaneStep.uses_setup`: CDC, RDC). The task first
checks whether one is there and fits the design: the same RTL, SDC and spec it was decided from (`key`). It is decided again — by a read-only
LLM stage (`prompt.md`), checked by code (names) and by an elaboration-only run of the tool — only when it is missing, the design changed, you
sent a change request, or `run_sanity` came back with the tool's errors. A lane without it (lint) has only its script.

The script (`build/sanity/<role>_setup.tcl`) is always code's: the template of lib/script.py filled with the environment, written every run, so
the same environment gives the same script for every design (the AI decides data, never Tcl)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import anyio

from q3tui.core.project import read_json, sha256_json
from q3tui.flows.sanity.lib import script, setup as setupmod, vcstatic
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext

TASK = ("env_setup", "the analysis environment: kept when it fits the design (RTL, SDC, spec), else decided again (AI, checked by code and a dry run "
                     "of the tool); writes the run script. A tool error of run_sanity comes back here")
SYSTEM = (Path(__file__).parent / "prompt.md").read_text().strip()
FIX_ROUNDS = 2


def key(step, engine) -> str:
    """What the environment was decided from: the RTL, the SDC and the spec."""
    spec = {f.name: f.read_text(errors="replace") for f in engine.project.spec_documents()}
    return sha256_json({"rtl": step.rtl_hash(engine), "sdc": step.sdc_hash(engine), "spec": spec})[:12]


def clocks(step, engine) -> list[str]:
    """The SDC's clock names (sdc.json, else the `create_clock -name` of the SDC files)."""
    sdcj = read_json(engine.project.sdc_dir / "sdc.json", {}) or {}
    names = [str(c.get("name")) for c in sdcj.get("clocks") or [] if c.get("name")]
    if not names:
        for f in step.sdc_files(engine):
            names += re.findall(r"create_clock\b[^\n]*?-name\s+\{?(\w+)", f.read_text(errors="replace"))
    return list(dict.fromkeys(names))


def _facts(step, engine, top: str, ports, modules: list[str]) -> str:
    from q3tui.tui import failures

    project = engine.project
    sdcj = read_json(project.sdc_dir / "sdc.json", {}) or {}
    lines = ["## Facts (code)", f"Top `{top}`; RTL modules (src/rtl/<module>.sv): {', '.join(modules)}."]
    if ports:
        lines.append("Top ports: " + ", ".join(f"{d} {n}" for d, n in ports))
    lines.append("SDC (" + ", ".join(f"`{project.rel(f)}`" for f in step.sdc_files(engine)) + "): clocks "
                 + (", ".join(f"{c.get('name')} ({c.get('freq_mhz') or c.get('period_ns')})" for c in sdcj.get("clocks") or []) or "see the files")
                 + "; resets " + (", ".join(map(str, sdcj.get("resets") or [])) or "none listed"))
    arr = setupmod.arrays(step.rtl_files(engine))
    if arr:
        lines.append("Unpacked arrays per module (candidates for black boxes when they are memories with no reset):")
        lines += [f"- {m}: {', '.join(a)}" for m, a in arr.items()]
    try:
        from q3tui.eda import tools as toolmod

        roles = toolmod.load_tools(project.cfg, project.root).roles
        cmd = roles.get("rdc") or roles.get("cdc")
        peaks = failures.memory_peaks(project, cmd.cmd) if cmd else []
    except Exception:  # noqa: BLE001 - no tools file: no memory facts
        peaks = []
    if peaks:
        lines += [f"Memory the tool needed in earlier runs (this machine: {failures.machine()}):", *peaks]
    lines.append("The spec: " + ", ".join(f"`{project.rel(f)}`" for f in project.spec_documents()))
    return "\n".join(lines)


def _dry_run(step, engine, top: str, plan: dict) -> list[str] | None:
    """Elaborate with the environment's commands, no check: its own errors; None when the tool cannot run here."""
    from q3tui.eda import tools as toolmod

    project, role = engine.project, step.tool_role
    try:
        tools = toolmod.load_tools(project.cfg, project.root)
        if role not in tools.roles or not toolmod.available(tools, role):
            return None
    except Exception:  # noqa: BLE001
        return None
    work = step.workdir(engine)
    vcstatic.clear_stale_lock(work)
    f = work / "setup_dry.tcl"
    resets = setupmod.reset_lines(plan) or ""
    f.write_text("\n".join([
        f"cd {work}", f"set_app_var enable_{step.role} true", script.blackbox_lines(setupmod.blackbox_modules(plan)).rstrip(),
        f'analyze -format sverilog -vcs "-f {script.absolute_filelist(step.filelist(engine), project.root, work)}"', f"elaborate {top}",
        f"read_sdc {step.sdc_top(engine)}", resets.rstrip(), setupmod.tcl(plan, "rdc").rstrip(), "quit", ""]))
    res = toolmod.run_role(tools, role, work, {"script": f, "top": top, "filelist": step.filelist(engine), "files": step.rtl_files(engine),
                                               "workdir": work}, log_name="setup_dry.log")
    if toolmod.broken(res, role) and not Path(res.log_path or "").is_file():
        return None
    log = Path(res.log_path).read_text(errors="replace") if res.log_path else ""
    return [x for x in setupmod.tool_errors(log) if f.name in x or "TCL_COMMAND_INVALID" in x]


def _complete(step, engine, plan: setupmod.SanitySetup, des, top: str, clks: list[str], k: str) -> dict:
    """The environment as data with what code adds: its key, the SDC clocks, the black boxes' instances and data pins (yours, options.blackbox, too)."""
    data = plan.model_dump()
    yours = [m for s in engine.steps if getattr(s, "uses_setup", False) for m in setupmod.blackbox_modules(None, s.options.get("blackbox"))]
    data["key"] = k
    data["clocks"] = clks
    data["blackbox_pins"] = setupmod.blackbox_pins(des, top, list(dict.fromkeys([b.module for b in plan.blackbox] + yours)))
    return data


def _drop_wrong(plan: setupmod.SanitySetup, wrong: list[str]) -> setupmod.SanitySetup:
    """What stayed wrong after the fix rounds is left out (never an environment the tool rejects): the names the messages mention."""
    text = " ".join(wrong)
    return plan.model_copy(update={
        "resets": [r for r in plan.resets if f"`{r.port}`" not in text and r.port not in text],
        "blackbox": [b for b in plan.blackbox if f"`{b.module}`" not in text],
        "quasi_static": [s for s in plan.quasi_static if s.signal not in text and s.signal.replace(".", "/") not in text],
        "constants": [c for c in plan.constants if f"`{c.port}`" not in text and c.port not in text],
        "reset_synchronizers": [s for s in plan.reset_synchronizers if f"`{s.module}`" not in text],
    })


async def _decide(step, ctx: StepContext, prev: dict | None, k: str, tool_errors: list[str] | None) -> dict:
    engine, project = ctx.engine, ctx.project
    top = step.top(engine)
    modules = sorted(f.stem for f in step.rtl_files(engine))
    des = await anyio.to_thread.run_sync(lambda: setupmod.design(step.filelist(engine), project.root, top))
    ports = setupmod.top_ports(step.filelist(engine), project.root, top, des)
    clks = clocks(step, engine)
    parts = ["# Task: set up the CDC / RDC analysis", "", _facts(step, engine, top, ports, modules)]
    if prev and not ctx.regenerate:
        shown = {x: v for x, v in prev.items() if x not in ("key", "clocks", "blackbox_pins")}
        parts += ["", "## The earlier setup (the starting point)", "```json", json.dumps(shown, indent=1), "```"]
    if ctx.feedback:
        parts += ["", "## Change requests", *(f"- {f}" for f in ctx.feedback)]
    if tool_errors:
        parts += ["", f"## The {step.role.upper()} run with this setup failed (the tool's errors: ground truth)", *(f"- {e}" for e in tool_errors[:20])]
    deny = [project.src_dir / "tb", project.src_dir / "sva", project.tb_dir, project.model_dir]
    stage = Stage(name="sanity_setup", system_prompt=SYSTEM, prompt="\n".join(parts), cwd=project.root, builtin_tools=["Read", "Grep", "Glob"],
                  output_model=setupmod.SanitySetup, deny_dirs=deny)
    res = await ctx.llm(stage)
    plan: setupmod.SanitySetup = res.output
    for i in range(FIX_ROUNDS + 1):
        wrong = setupmod.problems(plan, set(modules), ports, clks)
        if not wrong:
            errs = await anyio.to_thread.run_sync(lambda: _dry_run(step, engine, top, _complete(step, engine, plan, des, top, clks, k)))
            if errs is None:
                ctx.emit("log", message="env_setup: the tool is not here: the names were checked against the RTL only (no dry run)")
            elif errs:
                wrong = [f"the tool: {e}" for e in errs]
        if not wrong:
            break
        if i == FIX_ROUNDS or not res.session_id:
            ctx.emit("warning", message="env_setup: still wrong after the fix rounds, left out: " + "; ".join(wrong[:5]))
            plan = _drop_wrong(plan, wrong)
            break
        ctx.emit("log", message=f"env_setup: {len(wrong)} problem(s): fixing — " + "; ".join(wrong[:3]))
        res = await ctx.llm(Stage(name="sanity_setup", system_prompt=SYSTEM, cwd=project.root, builtin_tools=["Read", "Grep", "Glob"],
                                  output_model=setupmod.SanitySetup, deny_dirs=list(stage.deny_dirs), resume=res.session_id,
                                  prompt="# Task: fix the setup\nThese are wrong (code and the tool checked them):\n" + "\n".join(f"- {w}" for w in wrong)
                                         + "\nUse the real names (the RTL; hierarchical names from the top as u_inst.signal). Answer with the whole setup again."))
        plan = res.output
    return _complete(step, engine, plan, des, top, clks, k)


async def run(step, ctx: StepContext, tool_errors: list[str] | None = None) -> bool:
    """True when the environment (so the script) changed in this call."""
    engine, project = ctx.engine, ctx.project
    script_file = step.setup_script(engine)
    before = script_file.read_text() if script_file.is_file() else None
    note, status = "the run script (this lane has no environment to decide)", "done"
    if step.uses_setup:
        prev = step.read(engine, setupmod.SETUP_JSON, None)
        k = key(step, engine)
        fits = bool(prev) and prev.get("key") == k and not ctx.regenerate and not ctx.feedback and not tool_errors
        if fits:
            note, status = f"the environment fits the design (RTL / SDC / spec {k}): kept ({project.rel(step.artifact(engine, setupmod.SETUP_JSON))})", "skipped"
        else:
            why = ("the tool's errors" if tool_errors else "your change request" if ctx.feedback else "regenerate" if ctx.regenerate
                   else "the design changed" if prev else "none yet")
            ctx.emit("log", message=f"env_setup: deciding the environment ({why})…")
            data = await _decide(step, ctx, prev, k, tool_errors)
            step.write(engine, setupmod.SETUP_JSON, data)
            step.setup_report(engine).parent.mkdir(parents=True, exist_ok=True)
            step.setup_report(engine).write_text(setupmod.markdown(data) + "\n")
            note = (f"decided ({why}): {len(data['resets'])} reset(s), {len(data['blackbox'])} black box(es), {len(data['quasi_static'])} quasi-static, "
                    f"{len(data['constants'])} constant(s), {len(data['reset_synchronizers'])} reset synchronizer(s); {project.rel(step.setup_report(engine))}")
            ctx.emit("log", message=f"env_setup: {note}")
    script_file.parent.mkdir(parents=True, exist_ok=True)
    text = step.script_text(engine, step.top(engine), step.workdir(engine))
    if text != before:
        project.backup([script_file])
        script_file.write_text(text)
    step.task(ctx, "env_setup", f"{note}; script {project.rel(script_file)}", status)
    return text != before
