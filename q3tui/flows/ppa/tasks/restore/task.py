"""Task `restore`: a copy of what a round may change before it, and the way back to it when you choose to revert: the RTL, the SDC, the spec, the
compile option, and the owner flow's own results and decisions. A question of that flow may change a requirement (structured_spec.json) to fit the
proposal; left behind after a revert, it would bring the reverted change back at the next run."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

from q3tui.core.project import read_json

from q3tui.flows.fpga.lib import sdc as sdcmod
from q3tui.flows.ppa.tasks.handoff.task import compile_option, set_compile
from q3tui.pipeline.base import StepFailed

OWNED = ("steps", "gates", "step_meta", "accepted_defaults", "closed_questions")  # pipeline.json: what is kept per step
TASK = ("restore", "a copy of the RTL, SDC, spec, requirements and compile option before the round; put back when the round is reverted (a backup of the reverted files is kept)")


def places(step, engine) -> dict[str, Path]:
    return {"rtl": engine.project.rtl_dir, "sdc": sdcmod.sdc_dir(engine.project), "spec": engine.project.spec_dir}


def owned_files(step, engine) -> list[Path]:
    """The owner flow's results outside the folders of `places`: its steps' outputs and their questions (project files only)."""
    owner, root = step.other(engine, str(step.options.get("handoff_flow") or "rtl")), engine.project.root
    out = {f for s in owner.steps for f in [*s.outputs(owner), *(engine.project.schemas_dir / "questions").glob(f"{s.name}.*")] if f.is_file()}
    dirs = list(places(step, engine).values())
    return sorted(f for f in out if f.is_relative_to(root) and not any(f.is_relative_to(d) for d in dirs))


def _requirements(path: Path) -> dict[str, str]:
    return {r["req_id"]: r.get("text", "") for r in (read_json(path, {}) or {}).get("requirements", []) if isinstance(r, dict) and r.get("req_id")}


def changed_requirements(step, engine, snap: dict) -> list[str]:
    """The requirements that are not what they were before the round."""
    now = engine.project.schemas_dir / "structured_spec.json"
    old, new = _requirements(engine.project.root / snap["folder"] / "owned" / engine.project.rel(now)), _requirements(now)
    return sorted(r for r in old.keys() | new.keys() if old.get(r) != new.get(r)) if old else []


def snapshot(step, ctx, n: int) -> dict:
    engine, root = ctx.engine, step.round_dir(ctx.engine, n)
    shutil.rmtree(root, ignore_errors=True)
    for name, d in places(step, engine).items():
        if d.is_dir():
            shutil.copytree(d, root / name, copy_function=shutil.copyfile)
    for f in owned_files(step, engine):
        to = root / "owned" / ctx.project.rel(f)
        to.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(f, to)
    names = [s.name for s in step.other(ctx, str(step.options.get("handoff_flow") or "rtl")).steps]
    state = engine.state.model_dump(mode="json")
    (root / "state.json").write_text(json.dumps({k: {s: state[k][s] for s in names if s in state[k]} for k in OWNED} | {"names": names}))
    return {"folder": ctx.project.rel(root), "rtl_sha": step.rtl_sha(engine), "compile": compile_option(step, ctx)}


def _restore_owned(step, engine, root: Path) -> list[str]:
    """The owner flow's files and its part of pipeline.json as they were: for that flow the round never happened."""
    from q3tui.pipeline.state import PipelineState

    if not (root / "state.json").is_file():
        return []
    project, old = engine.project, root / "owned"
    before = {f.relative_to(old).as_posix(): f for f in old.rglob("*") if f.is_file()}
    now = {project.rel(f): f for f in owned_files(step, engine)}
    differ = [r for r, f in before.items() if r not in now or f.read_bytes() != now[r].read_bytes()]
    extra = [r for r in now if r not in before]
    project.backup([now[r] for r in [*differ, *extra] if r in now])
    for r in differ:
        (project.root / r).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(before[r], project.root / r)
    for r in extra:
        now[r].unlink()
    kept = read_json(root / "state.json", {})
    state = engine.state.model_dump(mode="json")
    for k in OWNED:
        for s in kept["names"]:
            state[k].pop(s, None)
        state[k].update(kept[k])
    fresh = PipelineState.model_validate(state)
    for k in OWNED:
        setattr(engine.state, k, getattr(fresh, k))
    return [*differ, *extra]


def restore(step, ctx, snap: dict, applied: list[dict], measured_sha: str | None) -> list[str]:
    """Put back what this round's proposals could change; returns the files written or deleted. Refused when the RTL is no longer what was measured
    (somebody edited it since: those edits must not be lost)."""
    engine, project = ctx.engine, ctx.project
    if measured_sha and step.rtl_sha(engine) not in (measured_sha, snap["rtl_sha"]):
        raise StepFailed("not reverted: src/rtl/ was edited after this round was checked. Put your edits aside (the copy before the round is in "
                         f"{snap['folder']}/), or answer 'Keep'")
    root, targets, changed = project.root / snap["folder"], {p["target"] for p in applied}, []
    if not (root / "rtl").is_dir():
        raise StepFailed(f"not reverted: the copy {snap['folder']}/ is gone (see `q3tui history` for the versions Q3TUI recorded)")
    want = {"rtl": bool(targets & {"rtl", "spec"}), "sdc": "sdc" in targets, "spec": "spec" in targets}
    for name, d in places(step, engine).items():
        if not want[name] or not (root / name).is_dir():
            continue
        old = {f.relative_to(root / name): f for f in (root / name).rglob("*") if f.is_file()}
        now = {f.relative_to(d): f for f in d.rglob("*") if f.is_file()}
        differ = [r for r in old if r not in now or old[r].read_bytes() != now[r].read_bytes()]
        extra = [r for r in now if r not in old]
        project.backup([now[r] for r in [*differ, *extra] if r in now])
        for r in differ:
            (d / r).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(old[r], d / r)
        for r in extra:
            now[r].unlink()
        changed += [project.rel(d / r) for r in [*differ, *extra]]
    if want["rtl"]:
        changed += _restore_owned(step, engine, root)
    if "tool" in targets and compile_option(step, ctx) != snap["compile"]:
        set_compile(ctx, snap["compile"])
        changed.append(f"asic_synth.compile = {snap['compile']}")
    step.task(ctx, "restore", f"back to before the round: {', '.join(changed) or 'nothing had changed'}")
    return changed
