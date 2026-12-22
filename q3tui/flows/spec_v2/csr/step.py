"""Step `csr` of the spec_v2 flow: one register map per IP the HAS names, spec/csr/<ip>.json (CsrMap, the format the
RTL flow's csr step feeds to the APB-CSR-Generator), the single source of truth of the design's registers.

Each IP is a unit, drafted by an LLM from the HAS (§5 register needs, address map, programmer's guide) and its HDD,
checked by code (flows/rtl/lib/csr.validate, every register the HAS §5.2 names for the IP present) and asked again
with the problems. Afterwards a unit is drafted again (from its current map) only when its inputs changed: the HAS's
§5 / §3 sections, its HDD, an answer to one of its questions or a change request `[csr:<ip>] …`."""

from __future__ import annotations

import re
from pathlib import Path

import anyio

from q3tui.core.project import read_json, sha256_json, write_json
from q3tui.flows import skill_sections
from q3tui.flows.rtl.lib import csr
from q3tui.flows.rtl.lib.models import CsrMap
from q3tui.flows.spec_v2.lib import checks
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepDef, StepFailed
from q3tui.steps.common import (Question, StepQuestions, assign_question_ids, closed_as_settled, drop_settled, load_answers,
                                settled_block, split_feedback)
from q3tui.steps.spec import document, files

_HERE = Path(__file__).parent
SYSTEM = skill_sections(_HERE / "md" / "skill.md")["SYSTEM"] + "\n\n" + (
    _HERE.parent.parent / "rtl" / "skills" / "csr-register-map" / "SKILL.md").read_text().split("---", 2)[-1]
_TAG = re.compile(r"^\[([A-Za-z_]\w*)\]\s*")
_HAS_SECTIONS = ("memory_map", "interfaces", "clock_reset_power", "integration")
# what a register map needs of an IP's HDD: its software reset (§4.3) and CSR implementation (§6) — not the whole HDD
# (a live run sent 12–23k tokens of HDD per IP, and every HDD edit anywhere redrew every map)
_HDD_SECTIONS = ("hdd_clock_reset", "csr_impl")


def _hdd_part(hdd: str) -> str:
    return "\n\n".join(checks.section(hdd, s) for s in _HDD_SECTIONS if checks.section(hdd, s)) or hdd


def has_registers_for(has: str, unit: str) -> list[str]:
    """The register names HAS §5.2 lists for an IP (lowercase)."""
    rows = checks.find_table(checks.section(has, "memory_map"), "IP", "Register")
    return [r["Register"].split()[0].lower() for r in rows if unit in r["IP"] and r["Register"].strip()
            and re.match(r"[A-Za-z_]\w*$", r["Register"].split()[0])]


def map_problems(m: CsrMap, unit: str, has: str) -> list[str]:
    problems = csr.validate(m) if m.has_registers else []
    want = has_registers_for(has, unit)
    have = {r.name.lower() for r in m.registers} if m.has_registers else set()
    missing = [w for w in want if w not in have]
    if missing:
        problems.append(f"HAS §5.2 lists these registers for {unit}, missing from the map: {', '.join(missing)}")
    if m.has_registers:
        problems += checks.access_problems({f.type for r in m.registers for f in r.fields}, has)
    return problems


class Step(StepQuestions, StepDef):
    name = "csr"
    title = "Register maps per IP"
    deps = ("hdd",)

    def _has_template(self, engine):
        return files.template_of(engine.project.spec_dir, engine.spec_template())

    def _has(self, engine) -> str:
        return files.read(engine.project.spec_dir, self._has_template(engine)) or ""

    def units(self, engine) -> list[str]:
        from q3tui.flows.spec_v2.hdd.step import units_of  # (loaded by module path: the same file the hdd kind uses)

        return units_of(self._has(engine))

    def path(self, engine, unit: str) -> Path:
        return engine.project.spec_dir / "csr" / f"{unit}.json"

    def _hdd(self, engine, unit: str) -> Path:
        return engine.project.spec_dir / f"hdd_{unit}.md"

    def inputs(self, engine) -> list[Path]:
        units = self.units(engine)
        return [*files.paths(engine.project.spec_dir, self._has_template(engine)), *(self._hdd(engine, u) for u in units),
                self._q_paths(engine)[1]]

    def outputs(self, engine) -> list[Path]:
        qs = [p for p in (self._q_paths(engine)[0], self._q_paths(engine)[2]) if p.is_file()]
        return [*(self.path(engine, u) for u in self.units(engine)), *qs]

    def existing_user_outputs(self, engine) -> bool:
        """Written outside Q3TUI (the hw-spec-v2 skill): every IP of the HAS has its file, so the step keeps them as yours."""
        units = self.units(engine)
        return bool(units) and all(self.path(engine, u).is_file() for u in units)

    def reset_files(self, engine) -> list[Path]:
        return [p for p in self._q_paths(engine) if p.is_file()]

    async def run(self, ctx: StepContext) -> None:
        engine, project = ctx.engine, ctx.project
        has = self._has(engine)
        units = self.units(engine)
        meta = engine.state.step_meta.setdefault(self.name, {})
        done: dict = meta.setdefault("units", {})
        for u in [u for u in done if u not in units]:
            project.backup([self.path(engine, u)])
            self.path(engine, u).unlink(missing_ok=True)
            done.pop(u)
            ctx.emit("log", message=f"{u}: no longer in the HAS: its register map is removed (backed up)")
        if not units:
            ctx.emit("log", message="the HAS names no IP: no register map to draft")
            return
        previous = self.questions_list(engine)
        answers = load_answers(self._q_paths(engine)[1])
        closed = engine.state.closed_questions.get(self.name, {})
        q_text = {q.id: q.question for q in previous} | {k: v["question"] for k, v in closed.items()}
        by_unit, general = split_feedback(ctx.feedback, self.name)
        earlier = engine.settled_questions(self.name)  # the HAS's and the HDDs' answered / defaulted questions
        settled = {u: earlier + closed_as_settled(closed, lambda q, u=u: (_TAG.match(q) or [None, None])[1] == u) for u in units}
        has_part = {sid: checks.section(has, sid) for sid in _HAS_SECTIONS}
        results: dict[str, tuple[str, list[Question]]] = {}

        async def one(unit: str) -> None:
            path, hdd = self.path(engine, unit), self._hdd(engine, unit)
            hdd_text = _hdd_part(hdd.read_text()) if hdd.is_file() else ""
            mine = {qid: a for qid, a in answers.items() if (_TAG.match(q_text.get(qid, "")) or [None, None])[1] == unit}
            feedback = [*general, *by_unit.get(unit, [])]
            snap = sha256_json({"has": has_part, "hdd": hdd_text, "answers": mine})
            current = None
            if path.is_file():
                try:
                    current = CsrMap.model_validate(read_json(path, {}))
                except Exception:  # noqa: BLE001 - drafted again
                    current = None
            if current is not None and done.get(unit) == snap and not feedback and not ctx.regenerate:
                results[unit] = ("unchanged", [])
                return
            m = await self._draft(ctx, unit, has, hdd_text, None if ctx.regenerate else current, feedback,
                                  [(q_text.get(k, k), v) for k, v in mine.items()], settled[unit])
            project.backup([path])
            path.parent.mkdir(parents=True, exist_ok=True)
            write_json(path, m.model_dump(exclude={"questions"}))
            done[unit] = snap
            qs = [q if _TAG.match(q.question) else q.model_copy(update={"question": f"[{unit}] {q.question}"}) for q in m.questions]
            qs, dropped = drop_settled(qs, settled[unit])
            if dropped:
                ctx.emit("log", message=f"{unit}: {len(dropped)} question(s) left out: already settled")
            results[unit] = ("drafted" if current is None else "updated", qs)

        limiter = anyio.CapacityLimiter(max(1, int(self.options.get("parallel", 4))))

        async def limited(unit: str) -> None:
            async with limiter:
                await one(unit)

        async with anyio.create_task_group() as tg:
            for u in units:
                tg.start_soon(limited, u)

        redone = {u for u, (how, _) in results.items() if how != "unchanged"}
        kept = [q for q in previous if q.id not in answers and q.id not in closed  # (closed: answered or defaulted)
                and (_TAG.match(q.question) or [None, None])[1] not in redone]
        new = [q for u in units for q in results[u][1]]
        questions = assign_question_ids(kept + new, previous, "Q-R", set(answers) | set(closed))
        self.save_questions(engine, questions)
        self.write_questions_file(engine)
        ctx.unchanged = not redone
        counts = {u: len(CsrMap.model_validate(read_json(self.path(engine, u), {})).registers) for u in units if self.path(engine, u).is_file()}
        ctx.emit("questions", count=len(questions), blocking=sum(q.blocking for q in questions))
        ctx.emit("log", message="register maps: " + ", ".join(f"{u} {results[u][0]} ({counts.get(u, 0)} registers)" for u in units))

    async def _draft(self, ctx: StepContext, unit: str, has: str, hdd: str, current: CsrMap | None, feedback: list[str],
                     answers: list[tuple[str, str]], settled: list[dict] | None = None) -> CsrMap:
        engine = ctx.engine
        parts = [f"# Task: the register map of the IP `{unit}`", "", "## The HAS (architecture; §5 decides the registers)",
                 "\n\n".join(checks.section(has, s) and f"<has_section id=\"{s}\">\n{checks.section(has, s)}\n</has_section>"
                             for s in _HAS_SECTIONS if checks.section(has, s)),
                 "", f"## The HDD of `{unit}`: its clock / reset (software reset §4.3) and CSR implementation (§6) sections",
                 hdd.strip() or "(no HDD yet)"]
        if answers:
            parts += ["", "## Answers to your earlier questions (settled)", *[f"- {q} → {a}" for q, a in answers]]
        if settled:
            parts += [settled_block(settled)]
        if current is not None:
            parts += ["", "## The register map as it is now (change only what the inputs above require; keep offsets of "
                          "registers that stay)", "```json", current.model_dump_json(indent=1, exclude={"questions"}), "```"]
        if feedback:
            parts += ["", "## Change requests (must be applied)", *[f"- {f}" for f in feedback]]
        problems: list[str] = []
        session = None
        for attempt in range(3):
            prompt = "\n".join(parts) if not attempt else (f"Your register map of `{unit}` has these problems; answer the corrected map:\n"
                                                          + "\n".join(f"- {p}" for p in problems))
            res = await ctx.llm(Stage(name="csr_spec_map" if not attempt else "csr_spec_map_fix", system_prompt=SYSTEM, prompt=prompt,
                                      cwd=engine.project.root, builtin_tools=[], output_model=CsrMap, resume=session))
            session = res.session_id
            m: CsrMap = res.output
            if m.has_registers:
                m.module_name = m.module_name or f"{unit}_csr"
                m.parent = m.parent or unit
                csr.complete(m)
            problems = map_problems(m, unit, has)
            if not problems:
                return m
        raise StepFailed(f"{unit}: the register map still has problems after 3 tries: " + "; ".join(problems[:5]))
