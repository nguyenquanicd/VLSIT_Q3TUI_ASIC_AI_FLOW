"""Step `soc_review` of the spec_v2 flow: the consistency gate of the HAS, the HDDs and the register maps.

Code checks (flows/spec_v2/lib/checks.py) and a fresh LLM reviewer (stage `soc_review`, read-only) find what the
documents must agree on and do not; blocker / major findings go back as change requests to the step that owns the
document (`spec`, `hdd` scoped to the IP, `csr` scoped to the IP) and this step runs again once they are applied (the
engine's fix loop, `meta["loop"]`), bounded by option `max_rounds` per run. What is left is reported as warnings and
in reports/soc_review.md; the step does not fail on it."""

from __future__ import annotations

from pathlib import Path

from q3tui.core.project import read_json
from q3tui.flows import skill_sections
from q3tui.flows.rtl.lib.models import CsrMap
from q3tui.flows.spec_v2.lib import checks
from q3tui.flows.spec_v2.lib.models import Finding, Review
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepDef
from q3tui.steps.common import scoped
from q3tui.steps.spec import files

SYSTEM = skill_sections(Path(__file__).parent / "md" / "skill.md")["SYSTEM"]


class Step(StepDef):
    name = "soc_review"
    title = "SoC consistency review"
    deps = ("csr",)

    def _has_template(self, engine):
        return files.template_of(engine.project.spec_dir, engine.spec_template())

    def _units(self, engine) -> list[str]:
        from q3tui.flows.spec_v2.hdd.step import units_of

        return units_of(files.read(engine.project.spec_dir, self._has_template(engine)) or "")

    def _report(self, engine) -> Path:
        return engine.project.reports_dir / "soc_review.md"

    def inputs(self, engine) -> list[Path]:
        sd = engine.project.spec_dir
        units = self._units(engine)
        return [*files.paths(sd, self._has_template(engine)), *(sd / f"hdd_{u}.md" for u in units), *(sd / "csr" / f"{u}.json" for u in units)]

    def outputs(self, engine) -> list[Path]:
        return [self._report(engine)]

    def existing_user_outputs(self, engine) -> bool:
        """The review was done outside Q3TUI (the hw-spec-v2 skill writes reports/review.md): not run again."""
        return (engine.project.reports_dir / "review.md").is_file()

    def max_rounds(self, cfg) -> int:
        return int(self.options.get("max_rounds") or 2)

    async def run(self, ctx: StepContext) -> None:
        engine, project = ctx.engine, ctx.project
        meta = engine.state.step_meta.setdefault(self.name, {})
        run_id = getattr(engine, "_run_id", None)
        if meta.get("run") != run_id or "rounds" not in meta:  # the round bound is per run
            meta["run"], meta["rounds"] = run_id, 0
        meta["loop"] = False
        sd = project.spec_dir
        has = files.read(sd, self._has_template(engine)) or ""
        units = self._units(engine)
        if not units:
            ctx.emit("log", message="the HAS names no IP: nothing to cross-check")
            return
        hdds = {u: (sd / f"hdd_{u}.md").read_text() if (sd / f"hdd_{u}.md").is_file() else "" for u in units}
        found: list[Finding] = [Finding(severity="major", doc="has", section="HAS", problem=p, fix="see the problem")
                                for p in checks.soc_problems(has, units) + checks.combinational_problems(hdds)]
        for u, text in hdds.items():
            if not text:
                found.append(Finding(severity="major", doc=f"hdd:{u}", section="HDD", problem=f"{u} has no HDD", fix="write it"))
                continue
            found += [Finding(severity="major", doc=f"hdd:{u}", section="HDD", problem=p, fix="see the problem")
                      for p in checks.unit_problems(u, text, has)]
            mp = sd / "csr" / f"{u}.json"
            if mp.is_file():  # (the register map is the source of truth: the HDD follows its field order)
                try:
                    regs = checks.field_orders(CsrMap.model_validate(read_json(mp, {})))
                except Exception:  # noqa: BLE001 - an invalid map is the csr step's problem
                    regs = {}
                found += [Finding(severity="major", doc=f"hdd:{u}", section="HDD", problem=p, fix="see the problem")
                          for p in checks.field_order_problems(text, regs)]
        if self.options.get("review", True):
            found += await self._review(ctx, has, units, hdds, [f.problem for f in found])
        rounds, limit = meta["rounds"], self.max_rounds(ctx.cfg)
        todo = [f for f in found if f.severity != "minor"]
        dispatched = 0
        if todo and rounds < limit:
            for f in todo:
                text = f"From soc_review ({f.severity}): {f.section}: {f.problem}" + (f" — fix: {f.fix}" if f.fix and f.fix != "see the problem" else "")
                kind, _, unit = (f.doc or "has").partition(":")
                if kind == "hdd" and unit in units:
                    engine.request_change("hdd", scoped("hdd", unit, text))
                elif kind == "csr" and unit in units:
                    engine.request_change("csr", scoped("csr", unit, text))
                else:
                    engine.request_change("spec", text)
                dispatched += 1
            meta["loop"], meta["rounds"] = True, rounds + 1
            ctx.emit("log", message=f"soc_review round {rounds + 1}/{limit}: {dispatched} finding(s) handed back "
                                    f"(HAS → spec, HDD → hdd, register map → csr); this step runs again after they are applied")
        else:
            for f in found:
                ctx.emit("warning", message=f"soc_review ({f.severity}, {f.doc or 'has'}): {f.section}: {f.problem}")
            ctx.emit("log", message=f"soc_review: {len(todo)} blocker/major and {len(found) - len(todo)} minor finding(s) left"
                                    + (f" after {rounds} fix round(s)" if rounds else ""))
        self._write_report(engine, found, rounds, dispatched)
        ctx.unchanged = not found

    async def _review(self, ctx: StepContext, has: str, units: list[str], hdds: dict[str, str], known: list[str]) -> list[Finding]:
        engine = ctx.engine
        sd = engine.project.spec_dir
        blocks = []
        for u in units:
            ports = checks.hdd_ports(hdds[u])
            m = read_json(sd / "csr" / f"{u}.json", None)
            regs = ""
            if m:
                try:
                    cm = CsrMap.model_validate(m)
                    regs = ", ".join(f"{r.name}@{r.offset:#x}" for r in cm.registers) if cm.has_registers else "(no registers)"
                except Exception:  # noqa: BLE001
                    regs = "(unreadable map)"
            blocks.append(f"<ip name=\"{u}\" hdd=\"{engine.project.rel(sd / f'hdd_{u}.md')}\">\n"
                          f"parent HAS version: {checks.field(hdds[u], 'hdd_control', 'Parent HAS version') or '?'}\n"
                          f"ports: {'; '.join(f'{p} {d} {w}' for p, (d, w) in ports.items()) or '(no port table)'}\n"
                          f"registers: {regs or '(no map)'}\n</ip>")
        prompt = (f"Review the consistency of this spec set.\n\n<has>\n{has.strip()}\n</has>\n\n" + "\n".join(blocks)
                  + ("\n\nCode already found these problems (they are handed back; do not repeat them):\n" + "\n".join(f"- {p}" for p in known) if known else ""))
        review: Review = (await ctx.llm(Stage(name="soc_review", system_prompt=SYSTEM, prompt=prompt, cwd=engine.project.root,
                                              builtin_tools=["Read", "Grep", "Glob"], add_dirs=[sd], output_model=Review))).output
        return list(review.findings)

    def _write_report(self, engine, found: list[Finding], rounds: int, dispatched: int) -> None:
        path = self._report(engine)
        path.parent.mkdir(parents=True, exist_ok=True)
        lines = ["# SoC consistency review", "", f"Fix rounds this run: {rounds}; handed back now: {dispatched}.", ""]
        if not found:
            lines.append("No finding: the HAS, the HDDs and the register maps agree.")
        else:
            lines += ["| Severity | Document | Section | Problem | Fix |", "|---|---|---|---|---|"]
            lines += [f"| {f.severity} | {f.doc or 'has'} | {f.section} | {f.problem.replace('|', '/')} | {f.fix.replace('|', '/')} |" for f in found]
        path.write_text("\n".join(lines) + "\n")
