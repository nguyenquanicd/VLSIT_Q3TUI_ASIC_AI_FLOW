"""Task `analyze_rtl`: a read-only LLM stage reads the RTL and the reports and names the lines that cost the metric. Code checks that each line exists."""
from __future__ import annotations

from pathlib import Path

from q3tui.flows.ppa.lib import metrics
from q3tui.flows.ppa.lib.models import Analysis
from q3tui.llm.runtime import Stage

TASK = ("analyze_rtl", "AI, read-only: reads the RTL and the reports, names the lines that cost the metric (code checks the lines exist)")
PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()


def situation(mode: str, targets: list[dict], other: list[dict], m: dict) -> str:
    """The numbers every stage of a round gets."""
    lines = [f"## Mode {mode}: " + ("reach the targets that are missed" if mode == "A" else "improve the design; the hard targets are limits that must stay met"),
             "", "## Measured now (Design Compiler)",
             *(f"- {metrics.METRICS[k][0]}: {metrics.show(k, m.get(k))} {metrics.METRICS[k][1]}" for k in metrics.METRICS),
             f"- Cells: {m.get('cells')}, logic levels of the worst path: {m.get('logic_levels')} (from {m.get('startpoint')} to {m.get('endpoint')})",
             f"- Clocks in the SDC: {', '.join(f'{n} {f:g} MHz' for n, f in (m.get('clocks') or {}).items() if f) or 'none'}", "", "## Targets"]
    lines += [f"- {t['id']} {'(hard)' if t.get('hard', True) else '(goal)'}: {metrics.target_text(t)} — {'not measured' if t['met'] is None else 'met' if t['met'] else 'MISSED'}"
              for t in metrics.judge(targets, m)] or ["- none"]
    return "\n".join(lines + ([] if not other else ["", "## Other requirements to respect (not measured by synthesis)", *(f"- {o['id']}: {o['text']}" for o in other)]))


async def run(step, ctx, facts: str) -> dict:
    engine, project = ctx.engine, ctx.project
    files = step.rtl_files(engine)
    out: Analysis = (await ctx.llm(Stage(
        name="ppa_analyze_rtl", system_prompt=PROMPT, cwd=project.root, output_model=Analysis, builtin_tools=["Read", "Grep", "Glob"], deny_dirs=[project.tb_dir],
        prompt=f"{facts}\n\n## RTL (top `{step.top(engine)}`)\n" + "\n".join(f"- {project.rel(f)}" for f in files)
               + "\n\n## Spec\n" + "\n".join(f"- {project.rel(f)}" for f in project.spec_documents())))).output
    sizes = {f.name: len(f.read_text(errors="replace").splitlines()) for f in files}
    good = [f.model_dump() for f in out.findings if 1 <= f.line <= sizes.get(Path(f.file).name, 0)]
    if len(good) < len(out.findings):
        ctx.emit("warning", message=f"PPA: {len(out.findings) - len(good)} finding(s) dropped: the file or line does not exist")
    step.task(ctx, "analyze_rtl", f"{len(good)} finding(s): {'; '.join(f['issue'] for f in good[:3])}")
    return {"summary": out.summary, "findings": good}
