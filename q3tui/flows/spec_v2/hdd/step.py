"""Step `hdd` of the spec_v2 flow: one HDD (Hardware Detailed Design, template v2 Part B) per IP the HAS names in its field
"IPs with their own HDD" — spec/hdd_<ip>.md, one LLM task per IP, the IPs at once (option `parallel`).

Each IP is a unit. Its first HDD is written from the HAS; afterwards it is updated, not rewritten: only when the HAS
sections changed since it was written (they are passed with the current HDD), an answer to one of its questions, a
change request (`[hdd:<ip>] …` for one IP, unscoped for all) or the HDD template changed — the LLM returns the sections
that change and code applies them. An IP the HAS no longer names loses its HDD (backed up). No IP named (another
template than v2): nothing to do."""

from __future__ import annotations

import difflib
import re
from pathlib import Path

import anyio
import yaml

from q3tui.core.project import sha256_file
from q3tui.flows import skill_sections
from q3tui.flows.spec_v2.lib import checks
from q3tui.flows.spec_v2.lib.models import Review
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepDef, StepFailed
from q3tui.steps.common import (Question, StepQuestions, assign_question_ids, closed_as_settled, drop_settled, load_answers,
                                settled_block, split_feedback)
from q3tui.steps.spec import diagrams, document, files, prompts
from q3tui.steps.spec.document import SpecPatch
from q3tui.steps.spec.patching import run_patch
from q3tui.steps.spec.sections import section_hash
from q3tui.steps.spec.template import BUILTIN_TEMPLATES, SpecTemplate, describe

HDD_FIELD = checks.IP_FIELD
_SKILL = skill_sections(Path(__file__).parent / "md" / "skill.md")
# the generator the registers come from (the rtl flow's skill): an HDD names its real ports and behavior, never guesses
CSR_TOOL = "# Generator facts: the APB-CSR-Generator\n\n" + (
    Path(__file__).parents[2] / "rtl" / "skills" / "apb-csr-tool" / "SKILL.md").read_text().split("\n---\n", 1)[-1].split("\n# ", 1)[-1]
SYSTEM = _SKILL["SYSTEM"] + "\n" + prompts.DIAGRAM_RULES + "\n\n" + CSR_TOOL
REVIEWER = _SKILL["REVIEW"] + "\n" + prompts.DIAGRAM_RULES + "\n\n" + CSR_TOOL
PARENT_FIELD = "Parent HAS version"
_UNIT = re.compile(r"^[A-Za-z_]\w*$")
_TAG = re.compile(r"^\[([A-Za-z_]\w*)\]\s*")


def units_of(has: str) -> list[str]:
    """The IPs the HAS names in its field "IPs with their own HDD" (in order, once each; TBD / N/A: none)."""
    names = [n.strip().strip("`*") for n in re.split(r"[,;\s]+", checks.field_value(has, HDD_FIELD) or "")]
    return list(dict.fromkeys(n for n in names if _UNIT.match(n) and n.upper() not in ("TBD", "NONE")))


def touches(unit: str, units: list[str], old: str, new: str) -> bool:
    """Does a HAS section's change concern `unit`'s HDD? Yes when the changed lines name it, or name no IP at all (a
    change for every IP: a clock, a convention); no when they name only other IPs."""
    diff = "\n".join(ln[2:] for ln in difflib.ndiff(old.splitlines(), new.splitlines()) if ln[:2] in ("+ ", "- "))
    named = {u for u in units if re.search(rf"\b{re.escape(u)}\b", diff)}
    return unit in named or not named


def _unit_of(question: str) -> str | None:
    m = _TAG.match(question)
    return m.group(1) if m else None


class Step(StepQuestions, StepDef):
    name = "hdd"
    title = "HDD per IP"
    deps = ("spec",)

    # -- files ----------------------------------------------------------------------------

    def _has_template(self, engine) -> SpecTemplate | None:
        return files.template_of(engine.project.spec_dir, engine.spec_template())

    def _has(self, engine) -> str | None:
        return files.read(engine.project.spec_dir, self._has_template(engine))

    def _template_path(self, engine) -> Path:
        own = engine.project.spec_dir / "hdd_template.yaml"
        return own if own.is_file() else BUILTIN_TEMPLATES[self.options.get("template", "v2_hdd")]

    def _template(self, engine) -> SpecTemplate:
        path = self._template_path(engine)
        try:
            return SpecTemplate.model_validate(yaml.safe_load(path.read_text()) or {})
        except Exception as exc:  # noqa: BLE001 - surfaced with the file name
            raise StepFailed(f"invalid HDD template {path}: {exc}") from exc

    @staticmethod
    def _for_unit(template: SpecTemplate, unit: str) -> SpecTemplate:
        t = template.model_copy(deep=True)
        if not t.documents:
            raise StepFailed("the HDD template has no `documents` entry (title, number_from)")
        t.documents = [t.documents[0].model_copy(update={"file": f"hdd_{unit}.md"})]
        return t

    def path(self, engine, unit: str) -> Path:
        return engine.project.spec_dir / f"hdd_{unit}.md"

    def units(self, engine) -> list[str]:
        has = self._has(engine)
        return units_of(has) if has else []

    def inputs(self, engine) -> list[Path]:
        return [*files.paths(engine.project.spec_dir, self._has_template(engine)), self._template_path(engine), self._q_paths(engine)[1]]

    def outputs(self, engine) -> list[Path]:
        qs = [p for p in (self._q_paths(engine)[0], self._q_paths(engine)[2]) if p.is_file()]
        return [*(self.path(engine, u) for u in self.units(engine)), *qs]

    def existing_user_outputs(self, engine) -> bool:
        """Written outside Q3TUI (the hw-spec-v2 skill): every IP of the HAS has its file, so the step keeps them as yours."""
        units = self.units(engine)
        return bool(units) and all(self.path(engine, u).is_file() for u in units)

    def reset_files(self, engine) -> list[Path]:
        return [p for p in self._q_paths(engine) if p.is_file()]

    # -- run ------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        engine, project = ctx.engine, ctx.project
        has = self._has(engine) or ""
        units = units_of(has)
        meta = engine.state.step_meta.setdefault(self.name, {})
        done: dict = meta.setdefault("units", {})
        removed = [u for u in done if u not in units]
        for u in removed:  # the HAS no longer names it
            project.backup([self.path(engine, u)])
            self.path(engine, u).unlink(missing_ok=True)
            done.pop(u)
            ctx.emit("log", message=f"{u}: no longer in the HAS's '{HDD_FIELD}': its HDD is removed (backed up)")
        if not units:
            ctx.emit("log", message=f"the HAS names no IP in its field '{HDD_FIELD}' (template v2): no HDD to write")
            ctx.unchanged = not removed
            return

        template = self._template(engine)
        tpath = self._template_path(engine)
        has_secs = {sid: (title, body) for sid, title, body in document.parse_sections(has)}
        has_hash = {sid: section_hash(body) for sid, (_, body) in has_secs.items()}
        old_t = {s["id"]: s for s in meta.get("template_sections") or []}
        t_added = [s for s in template.sections if old_t and s.id not in old_t]
        t_revised = [s for s in template.sections if s.id in old_t and
                     (old_t[s.id].get("guidance"), old_t[s.id].get("fields")) != (s.guidance, [f.model_dump() for f in s.fields])]
        t_removed = {sid for sid in old_t if sid not in template.by_id()}

        previous = self.questions_list(engine)
        answers = load_answers(self._q_paths(engine)[1])
        closed = engine.state.closed_questions.get(self.name, {})
        q_text = {q.id: q.question for q in previous} | {k: v["question"] for k, v in closed.items()}
        new_answers = {k: v for k, v in answers.items() if k not in set(meta.get("applied_answers", []))}
        by_unit, general = split_feedback(ctx.feedback, self.name)
        earlier = engine.settled_questions(self.name)  # the HAS's answered / defaulted questions: never asked again
        self._settled = {u: earlier + closed_as_settled(closed, lambda q, u=u: _unit_of(q) == u) for u in units}
        others = ", ".join(units)
        parts = checks.has_parts(has)  # (HAS subsections and REQ rows: what an HDD's §0 mapping names)
        p_hash = {k: checks.part_hash(t) for k, t in parts.items()}
        old_parts: dict[str, str] = meta.get("has_parts") or {}  # their text when the HDDs were last brought in line
        hdd_text = {u: self.path(engine, u).read_text() for u in units if self.path(engine, u).is_file()}
        maps = {u: checks.dependencies(t, has) for u, t in hdd_text.items()}  # HAS part → HDD sections (table + citations)
        uses = {u: checks.symbol_use(t) for u, t in hdd_text.items()}  # HDD section → the HAS symbols it uses
        changed_syms: dict[str, set[str]] = {}

        def targets_for(unit: str, k: str) -> set[str] | None:
            """The HDD sections of `unit` a change of HAS part `k` reaches (empty: the whole HDD); None: not this IP's."""
            if k not in changed_syms:
                changed_syms[k] = checks.changed_symbols(old_parts.get(k, ""), parts.get(k, ""))
            syms = changed_syms[k]
            using = {v: {s for s, used in uses.get(v, {}).items() if syms & used} for v in units}
            if any(using.values()):  # a change of named things (a port, a parameter, a register, a REQ): who uses them
                return using[unit] or None
            if checks.covers(maps.get(unit), k):  # what the HDD cites or maps
                return checks.mapped_sections(maps[unit], k)
            if any(checks.covers(maps.get(v), k) for v in units):
                return None  # (another IP's)
            return set() if touches(unit, units, old_parts.get(k, ""), parts.get(k, "")) else None  # (nobody's: by name)
        results: dict[str, tuple[str, list[Question]]] = {}

        async def one(unit: str) -> None:
            ut = self._for_unit(template, unit)
            path = self.path(engine, unit)
            mine = [(qid, q_text.get(qid, "(earlier question)"), a) for qid, a in new_answers.items()
                    if _unit_of(q_text.get(qid, "")) == unit]
            feedback = [*general, *by_unit.get(unit, [])]
            rec = done.get(unit)
            if path.is_file() and rec is not None and not ctx.regenerate:
                targets: list[str] = []
                if "parts" in rec:  # which changed HAS parts this HDD is built from: its §0 HAS → HDD mapping
                    keys = sorted(k for k in set(p_hash) | set(rec["parts"]) if p_hash.get(k) != rec["parts"].get(k))
                    hit = {k: t for k in keys if (t := targets_for(unit, k)) is not None}
                    if len(hit) < len(keys):
                        ctx.emit("log", message=f"{unit}: HAS parts {', '.join(k for k in keys if k not in hit)} changed, "
                                                "not used by this HDD: not applied")
                    changed = [(k, parts.get(k, "")) for k in hit]
                    whole = any(not t for t in hit.values())  # (a part reaching the whole HDD: no target list)
                    targets = [] if whole else sorted(set().union(*hit.values()) if hit else set(),
                                                      key=lambda s: [int(x) for x in s.split(".")])
                else:  # (state from before the mapping: every changed HAS section)
                    changed = [(s, has_secs.get(s, ("", ""))[1]) for s in sorted(set(has_hash) | set(rec["has"]))
                               if has_hash.get(s) != rec["has"].get(s)]
                if not (changed or mine or feedback or t_added or t_revised or t_removed):
                    results[unit] = ("unchanged", [])
                    done[unit] = {"has": has_hash, "parts": p_hash}
                    return
                results[unit] = await self._update(ctx, unit, ut, path, changed, mine, feedback,
                                                   t_added, t_revised, t_removed, targets)
            else:
                settled = [(qid, q_text.get(qid, ""), a) for qid, a in answers.items() if _unit_of(q_text.get(qid, "")) == unit]
                results[unit] = await self._write(ctx, unit, ut, path, has, others, settled, feedback)
            if results[unit][0] != "unchanged":
                how, qs = results[unit]
                await self._check(ctx, unit, ut, path, has, written=how == "written")
                qs, dropped = drop_settled(qs, self._settled.get(unit, []))
                if dropped:
                    ctx.emit("log", message=f"{unit}: {len(dropped)} question(s) left out: already settled ("
                                            + ", ".join(sid for _, sid in dropped) + ")")
                results[unit] = (how, qs)
            done[unit] = {"has": has_hash, "parts": p_hash}

        limiter = anyio.CapacityLimiter(max(1, int(self.options.get("parallel", 4))))

        async def limited(unit: str) -> None:
            async with limiter:
                await one(unit)

        try:
            async with anyio.create_task_group() as tg:
                for u in units:
                    tg.start_soon(limited, u)
        finally:  # (also when an IP failed: the IPs that finished keep their questions, their HDD is not written again)
            # questions: a rewritten HDD replaces its IP's open ones; an updated one keeps them and adds its conflicts
            rewritten = {u for u, (how, _) in results.items() if how == "written"}
            kept = [q for q in previous if q.id not in answers and q.id not in closed  # (closed: answered or defaulted)
                    and _unit_of(q.question) in set(units) - rewritten]
            new = [q for u in units if u in results for q in results[u][1]]
            taken = set(answers) | set(closed)
            questions = assign_question_ids(kept + new, previous, "Q-H", taken)
            self.save_questions(engine, questions)
            self.write_questions_file(engine)
        meta["applied_answers"] = sorted(set(meta.get("applied_answers", [])) | set(new_answers))
        meta["has_parts"] = parts
        meta["template_sections"] = [s.model_dump() for s in template.sections]
        meta["template"] = sha256_file(tpath)
        ctx.unchanged = not removed and all(how == "unchanged" for how, _ in results.values())
        for p in checks.soc_problems(has, units):
            ctx.emit("warning", message=f"HAS: {p}")
        summary = ", ".join(f"{u} {results[u][0]}" for u in units)
        ctx.emit("questions", count=len(questions), blocking=sum(q.blocking for q in questions))
        ctx.emit("log", message=f"HDD per IP: {summary}; {len(questions)} open question(s)")

    @staticmethod
    def _tagged(unit: str, questions: list[Question]) -> list[Question]:
        return [q if _unit_of(q.question) == unit else q.model_copy(update={"question": f"[{unit}] {q.question}"}) for q in questions]

    async def _write(self, ctx: StepContext, unit: str, ut: SpecTemplate, path: Path, has: str, others: str,
                     settled: list[tuple[str, str, str]], feedback: list[str]) -> tuple[str, list[Question]]:
        engine = ctx.engine
        decided = "".join(f"\n- {q}\n  → {a}" for _, q, a in settled)
        prompt = (f"Write the HDD of the IP `{unit}` (the IPs with their own HDD: {others}; describe only `{unit}`, "
                  f"refer to the others' HDDs).\n\n<has file=\"{engine.project.rel(files.paths(engine.project.spec_dir, self._has_template(engine))[0])}\">\n"
                  f"{has.strip()}\n</has>\n\n<hdd_template>\n{describe(ut)}\n</hdd_template>\n"
                  + (f"\nDecisions already made for this IP (keep them):{decided}\n" if settled else "")
                  + settled_block(self._settled.get(unit, []))
                  + ("\nChange requests from the user (must be applied):\n" + "\n".join(f"- {f}" for f in feedback) + "\n" if feedback else "")
                  + "\nYou have no tools: the HAS and the template above are all you need. Do not call or write tool calls "
                    "(no <invoke>); reply with the document itself.\n\n" + prompts.REPLY_FORMAT)
        stage = lambda p, resume=None: Stage(name="hdd_write", system_prompt=prompts.system(SYSTEM, ut), prompt=p, cwd=engine.project.root,  # noqa: E731
                                             builtin_tools=[], output_model=None, resume=resume)
        res = await ctx.llm(stage(prompt))
        draft, problems = document.parse_reply(res.text)
        if draft is None:
            ctx.emit("warning", message=f"{unit}: HDD reply not in the expected layout ({'; '.join(problems)}); asking again")
            again = prompts.reformat_prompt(problems) if res.session_id else prompts.reformat_prompt(problems, res.text) + "\n\n" + prompt
            res = await ctx.llm(stage(again, res.session_id))
            draft, problems = document.parse_reply(res.text)
            if draft is None:
                raise StepFailed(f"{unit}: the HDD writer's reply is not in the expected layout: " + "; ".join(problems))
        missing = document.check(draft, ut)
        draft = document.normalize(draft, ut)
        if missing:
            ctx.emit("warning", message=f"{unit}: {len(missing)} template problem(s), marked TBD: {'; '.join(missing[:3])}")
        engine.project.backup([path])
        text = document.render(draft)
        files.write(engine.project.spec_dir, ut, text)
        questions = draft.questions + document.tbd_questions(draft.sections, draft.questions)
        return "written", self._tagged(unit, questions)

    def _problems(self, unit: str, text: str, has: str) -> list[str]:
        """What code finds wrong in an HDD: its diagrams and what it must agree on with the HAS."""
        secs = [(t, document.section_out(sid, t, b).content) for sid, t, b in document.parse_sections(text)]
        return [f"{title}: {p}" for title, p in diagrams.check_sections(secs, text)] + checks.unit_problems(unit, text, has)

    async def _check(self, ctx: StepContext, unit: str, ut: SpecTemplate, path: Path, has: str, written: bool = True) -> None:
        """After a write / update: code checks, then (option `review`) a fresh reviewer; the problems and the blocker /
        major findings go to ONE patch; what is left after it is reported as warnings. The parent HAS version is set by code."""
        engine = ctx.engine
        from q3tui.steps.spec.figsplit import split_large

        text = files.read(engine.project.spec_dir, ut) or ""
        split = await split_large(ctx, text, engine.project.root, f"{unit}: ")  # drawings too small in the PDF: views
        if split != text:
            files.write(engine.project.spec_dir, ut, split)
            text = split
        problems = self._problems(unit, text, has)
        for p in [p for p in problems if "pt in the PDF" in p]:  # (the split was tried: a patch does no better)
            ctx.emit("warning", message=f"{unit}: {p}")
        problems = [p for p in problems if "pt in the PDF" not in p]
        findings = []
        # option `review`: `write` (default) — the fresh reviewer after a full write only (an update is checked by code,
        # and across the documents by soc_review: live run, a reviewer + fix per IP made every small update cost ~$1 an IP);
        # `always` (or true) — after every update too; `off` (or false) — never
        mode = self.options.get("review", "write")
        if mode in (True, "always") or (mode == "write" and written):
            prompt = (f"Review the HDD of the IP `{unit}` against its parent HAS.\n\n<has>\n{has.strip()}\n</has>\n\n"
                      f"<hdd ip=\"{unit}\">\n{text.strip()}\n</hdd>\n"
                      + ("\nCode already found these problems (they will be fixed; do not repeat them):\n"
                         + "\n".join(f"- {p}" for p in problems) + "\n" if problems else ""))
            review: Review = (await ctx.llm(Stage(name="hdd_review", system_prompt=prompts.system(REVIEWER, ut), prompt=prompt,
                                                  cwd=engine.project.root, builtin_tools=[], output_model=Review))).output
            findings = review.findings
        todo = problems + [f"[{f.severity}] {f.section}: {f.problem} — fix: {f.fix}" for f in findings if f.severity != "minor"]
        if todo:
            ctx.emit("log", message=f"{unit}: {len(problems)} problem(s) found by code, "
                                    f"{sum(f.severity != 'minor' for f in findings)} by the reviewer; fixing them in one patch")
            fix = ("Fix these problems of this HDD (found by code checks and a design review), each in its section; keep "
                   "everything else as it is. Ask nothing new: a problem that is really the HAS's (the HAS must change) is "
                   "listed as a conflict, never worked around:\n" + "\n".join(f"- {p}" for p in todo))
            _, conflicts = await self._update(ctx, unit, ut, path, [], [], [fix], [], [], set())
            for q in conflicts:  # (a fix asks nothing: what it could not settle is reported, soc_review checks the set)
                ctx.emit("warning", message=f"{unit} (fix): {_TAG.sub('', q.question)}")
            text = files.read(engine.project.spec_dir, ut) or ""
            for p in self._problems(unit, text, has):
                ctx.emit("warning", message=f"{unit}: {p}")
        for f in findings:
            if f.severity == "minor":
                ctx.emit("warning", message=f"{unit} (review, minor): {f.section}: {f.problem}")
        version = checks.has_version(has)
        if version and checks.field(text, "hdd_control", PARENT_FIELD) != version:
            secs = {sid: (t, b) for sid, t, b in document.parse_sections(text)}
            if "hdd_control" in secs:
                t, b = secs["hdd_control"]
                sec = document.section_out("hdd_control", t, b)
                fields = [f for f in sec.fields if f.name.strip().lower() != PARENT_FIELD.lower()]
                fields.append(document.FieldValue(name=PARENT_FIELD, value=version))
                text = document.upsert_section(text, "hdd_control", t, document.section_body(fields, sec.content), [s.id for s in ut.sections])
                files.write(engine.project.spec_dir, ut, text)

    async def _update(self, ctx: StepContext, unit: str, ut: SpecTemplate, path: Path, changed: list[tuple[str, str]],
                      answers: list[tuple[str, str, str]], feedback: list[str], t_added, t_revised, t_removed, targets: list[str] | None = None) -> tuple[str, list[Question]]:
        engine = ctx.engine
        order = [s.id for s in ut.sections]
        text = original = files.read(engine.project.spec_dir, ut) or ""
        if t_removed:
            text = document.restructure(text, order, {s.id: s.title for s in ut.sections}, t_removed)
        if changed:
            blocks = "\n".join(f'<has_part id="{k}">\n{t}\n</has_part>' if t else f'<has_part id="{k}">(removed from the HAS)</has_part>'
                               for k, t in changed)
            targets = targets or []
            where = (f"Your §0 HAS → HDD mapping ties them to HDD section(s) {', '.join(targets)}: update those; other "
                     "sections only where they must follow. " if targets else "Update the parts of this HDD that must follow them. ")
            feedback = [*feedback, f"The HAS changed in the parts below (their current text; ids are HAS subsection numbers "
                                   f"or REQ ids). {where}Keep everything else of this HDD of `{unit}` as it is, and keep "
                                   f"the §0 mapping in line.\n{blocks}"]
        add = [f"{s.id} — \"{s.title}\": {' '.join(s.guidance.split())}" for s in t_added]
        revise = [f"{s.id} — \"{s.title}\": new guidance: {' '.join(s.guidance.split())}" for s in t_revised]
        patch: SpecPatch | None = None
        touched: list[str] = []
        if answers or feedback or add or revise:
            stage = Stage(name="hdd_update", system_prompt=prompts.system(prompts.UPDATER, ut), cwd=engine.project.root, builtin_tools=[],
                          prompt=f"This is the HDD of the IP `{unit}` (its parent is the HAS, spec/has.md).\n\n"
                          + prompts.apply_prompt(template=describe(ut), spec=text, answers=answers, feedback=feedback,
                                                 add=add, revise=revise)
                          + settled_block(getattr(self, "_settled", {}).get(unit, [])), output_model=SpecPatch)
            text, patch, touched = await run_patch(ctx, stage, text, ut, f"{unit}: ")
        for ts in document.missing_required(text, ut):
            text = document.upsert_section(text, ts.id, ts.title, document.placeholder_section(ts).content, order)
        if text == original:
            return "unchanged", self._tagged(unit, list(patch.conflicts) if patch else [])
        engine.project.backup([path])
        files.write(engine.project.spec_dir, ut, text)
        self._warn(ctx, unit, text, set(touched) if patch else set())
        return "updated", self._tagged(unit, list(patch.conflicts) if patch else [])

    @staticmethod
    def _warn(ctx: StepContext, unit: str, text: str, only: set[str] | None) -> None:
        """Tables / diagrams without a caption in the sections `only` (None: all): warnings (diagram problems: `_check`)."""
        sections = [(t, document.section_out(sid, t, b).content) for sid, t, b in document.parse_sections(text)
                    if only is None or sid in only]
        for title, content in sections:
            if missing := document.uncaptioned(content):
                ctx.emit("warning", message=f"{unit}, section '{title}': {len(missing)} table/diagram without a caption — e.g. {missing[0]}")
