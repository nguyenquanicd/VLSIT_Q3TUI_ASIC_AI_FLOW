"""Step `pdf` of the spec flow: the spec's Markdown documents (spec/has.md + every spec/hdd_<ip>.md with the v2 template,
spec/spec.md otherwise, or your own) as PDF in docs/, laid out by Typst as datasheets, with the block diagrams (D2),
state machines and sequences (Mermaid), timing diagrams and bit fields (WaveDrom) drawn, and the register maps of
spec/csr/<ip>.json as an appendix (code only, no LLM: flows/spec/lib/pdf.py, scripts/render.mjs, scripts/spec.typ)."""

from __future__ import annotations

from pathlib import Path

import anyio

from q3tui.flows.spec.lib import pdf
from q3tui.pipeline.base import StepContext, StepDef, StepFailed


class Step(StepDef):
    name = "pdf"
    title = "Spec PDF"
    deps = ("spec",)

    def _sources(self, engine) -> list[Path]:
        return [p for p in engine.project.spec_documents() if p.suffix.lower() == ".md"]

    def _pairs(self, engine) -> list[tuple[Path, Path]]:
        return [(md, engine.project.docs_dir / f"{md.stem}.pdf") for md in self._sources(engine)]

    def inputs(self, engine) -> list[Path]:
        csr = sorted({f for md in self._sources(engine) for f in pdf.csr_files(md)})
        return [*self._sources(engine), *csr, pdf.SCRIPT, pdf.TEMPLATE]  # (a changed renderer draws them again)

    def outputs(self, engine) -> list[Path]:
        return [out for _, out in self._pairs(engine)]

    def missing_input(self, engine) -> str | None:
        if not self._sources(engine):
            return f"no Markdown spec in {engine.project.rel(engine.project.spec_dir)}/ yet (step spec)"
        return pdf.problem()

    async def run(self, ctx: StepContext) -> None:
        pairs = self._pairs(ctx.engine)
        ctx.engine.project.backup([out for _, out in pairs])
        try:
            problems = await anyio.to_thread.run_sync(lambda: pdf.render(pairs, lambda line: ctx.emit("log", message=line),
                                                                                    self.options.get("diagram_style", "vendor")))
        except pdf.PdfError as exc:
            raise StepFailed(str(exc)) from exc
        for p in problems:
            ctx.emit("warning", message=f"PDF: {p}")
        rel = ctx.engine.project.rel
        ctx.emit("log", message="wrote " + ", ".join(rel(out) for _, out in pairs))
