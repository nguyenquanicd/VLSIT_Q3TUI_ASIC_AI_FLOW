"""Task `trace_spec`: the PPA requirements of the spec, each with the words it comes from. The LLM reads; code checks every quote against the
document and converts the units, so a requirement the spec does not state cannot become a target."""
from __future__ import annotations

import re
from pathlib import Path

from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.models import Requirements
from q3tui.llm.runtime import Stage
from q3tui.steps.common import spec_block

TASK = ("trace_spec", "AI, read-only: the PPA requirements of the spec with the words they come from (code checks the quote and the unit)")
PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()
_flat = lambda s: re.sub(r"[\s*`|_]+", " ", s).strip().lower()  # noqa: E731


def check(reqs: Requirements, docs: dict[str, str]) -> tuple[list[dict], list[dict], list[str]]:
    """(targets, requirements the synthesis cannot measure, what was dropped and why)."""
    targets, other, dropped = [], [], []
    for i, r in enumerate(reqs.requirements, 1):
        rid = r.id or f"SPEC-{i}"
        quote = _flat(r.quote)
        doc = next((n for n, t in docs.items() if quote and quote in _flat(t)), None)
        if doc is None:
            dropped.append(f"{rid}: its quote is not in the spec")
            continue
        base = {"id": rid, "text": r.text, "hard": r.hard, "source": doc, "quote": r.quote}
        if r.metric == "other" or r.limit is None:
            other.append(base)
            continue
        limit = metrics.canonical(r.metric, r.limit, r.unit)
        if limit is None:
            other.append({**base, "text": f"{r.text} (unit '{r.unit}' cannot be compared with the reports)"})
            continue
        same = next((t for t in targets if (t["metric"], t["op"], t["limit"]) == (r.metric, r.op, limit)), None)
        if same:  # (a spec says it in several places: one target, hard when any of them is)
            same["hard"] = same["hard"] or r.hard
            continue
        targets.append({**base, "metric": r.metric, "op": r.op, "limit": limit})
    return targets, other, dropped


async def run(step, ctx) -> tuple[list[dict], list[dict]]:
    project = ctx.project
    docs = {project.rel(f): f.read_text(errors="replace") for f in project.spec_documents() if f.suffix.lower() in (".md", ".txt", ".rst", ".adoc")}
    if not docs:
        step.task(ctx, "trace_spec", "no text spec in spec/", "skipped")
        return [], []
    block, _whole = spec_block(project)
    out = (await ctx.llm(Stage(name="ppa_trace_spec", system_prompt=PROMPT, prompt=block, cwd=project.root, builtin_tools=["Read", "Grep"],
                               output_model=Requirements, deny_dirs=[project.build_dir, project.src_dir]))).output
    targets, other, dropped = check(out, docs)
    for d in dropped:
        ctx.emit("warning", message=f"PPA requirement dropped — {d}")
    step.task(ctx, "trace_spec", f"{len(targets)} measurable, {len(other)} not measurable by synthesis" + (f"; dropped: {'; '.join(dropped)}" if dropped else ""))
    return targets, other
