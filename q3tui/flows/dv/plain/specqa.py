"""The review of the spec before planning (docs/spec/dv-flow.md "DV spec"): the Q&A sweep — every point the spec leaves open that changes a test,
asked at once (stage `<qa_stage>`), one more round for what the answers opened — and the verification matrix: the requirements' functions, the test
plan groups with their strategy, the requirements no simulation checks (stage `<matrix_stage>`).

Shared by the `dvspec` step (a flow with a DV spec: the review and the groups are its own, reviewed at its gate) and the plain `testplan` step of a
flow without one (it does both before its test cases, as before).
"""

from __future__ import annotations

from pathlib import Path

from q3tui.core.project import read_json, sha256_json, write_json
from q3tui.flows.dv.plain import task as tb_prompts
from q3tui.flows.dv.plain.plan import QuestionSweep, TbMatrix
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext
from q3tui.steps.common import Question, assign_question_ids, keep_testbench_choices, load_answers, render_questions, testbench_kind_for

DEFAULT_TAKEN = "[the question's default assumption, accepted; not answered by the user: call it an accepted default]"
QA_ROUNDS = 2  # the question sweep: the whole spec, then once more for what the answers opened


class SpecReview:
    """Mixin of a VlsitStep with `_deny(ctx, lay)`."""

    q_prefix = "Q-TP"
    qa_stage = "tb_plan_questions"
    matrix_stage = "tb_plan"
    qa_before = "the plan"

    def qa_done(self, engine) -> bool:
        return bool((engine.state.step_meta.get(self.name, {}).get("qa") or {}).get("rounds"))

    def _qa_output(self, engine) -> Path:
        """The file this step writes once its questions are closed."""
        raise NotImplementedError

    def qa_closed(self, engine) -> bool:
        """The last run ended at the Q&A and every question of it is closed now, by an answer or an accepted default. A default taken at the gate
        changes no input, so without this the step stayed done with nothing written and the run stopped at the next step, every time
        (aes, pwm, rv_timer, wdt: "the DV spec's test plan groups are needed first")."""
        qa = (engine.state.step_meta.get(self.name) or {}).get("qa") or {}
        if not qa.get("rounds"):
            return False
        if not qa.get("waiting") and self._qa_output(engine).is_file():
            return False  # (no flag: a project stopped by a version before it — its output was never written)
        q_json, answers_path, _md = self._q_paths(engine)
        closed = set(load_answers(answers_path)) | set(engine.state.accepted_defaults.get(self.name, {}))
        return all(q["id"] in closed for q in read_json(q_json, default=[]) or [] if q.get("code") == "qa")

    def _qa_answers(self, engine, q_json: Path, answers: dict) -> dict:
        """What the prompts say of the questions: your answers, and the defaults accepted for the Q&A's (`--yes`, auto_answer), each marked as one:
        as decided as an answer, but the DV spec must not call it yours (it wrote "User answer" for a question nobody had answered)."""
        qa = {q["id"] for q in read_json(q_json, default=[]) or [] if q.get("code") == "qa"}
        return {**{k: f"{v} {DEFAULT_TAKEN}" for k, v in engine.state.accepted_defaults.get(self.name, {}).items() if k in qa}, **answers}

    async def _matrix(self, ctx: StepContext, lay, spec: dict, params: dict, top: str | None, spec_files: list[str], answers: dict, settled: str,
                      feedback: list[str], ungrouped: list[str] | None = None, groups: list[dict] | None = None, inventory: list[dict] | None = None,
                      asked: list[str] | None = None) -> TbMatrix | None:
        """Stage 1 of a new plan (stage `tb_plan`): the verification matrix — the function inventory, the groups (with their controls, live
        settings, random domains, shared resources) and the excluded requirements; no test case yet. `ungrouped`: asked again for those."""
        qa_done = self.qa_done(ctx.engine)
        reqs = [(r["req_id"], r.get("category", ""), r.get("text", "")) for r in spec.get("requirements", []) if r.get("req_id")]
        skills, skill_dirs = tb_prompts.quality_skills(ctx.project)
        res = await ctx.llm(Stage(
            name=self.matrix_stage, system_prompt=tb_prompts.PLAN_SYSTEM, cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"],
            output_model=TbMatrix, deny_dirs=self._deny(ctx, lay), add_dirs=skill_dirs, max_turns=ctx.cfg.tb.max_turns,
            prompt=tb_prompts.matrix_prompt(reqs=reqs, params=params, spec_files=spec_files, top=top, answers=answers, settled=settled,
                                            feedback=feedback, skills=skills, qa_done=qa_done, ungrouped=ungrouped, groups=groups,
                                            inventory=inventory, asked=asked)))
        return res.output

    async def _sweep(self, ctx: StepContext, lay, spec: dict, params: dict, top: str | None, spec_files: list[str],
                     asked: list[tuple[str, str]], k: int) -> list[Question]:
        """The Q&A before the plan (stage `tb_plan_questions`): every point the spec leaves open, asked at once, follow-ups folded in."""
        reqs = [(r["req_id"], r.get("category", ""), r.get("text", "")) for r in spec.get("requirements", []) if r.get("req_id")]
        skills, skill_dirs = tb_prompts.quality_skills(ctx.project)
        res = await ctx.llm(Stage(
            name=self.qa_stage + (f"_{k + 1}" if k else ""), system_prompt=tb_prompts.QA_SYSTEM, cwd=ctx.project.root,
            builtin_tools=["Read", "Grep", "Glob"], output_model=QuestionSweep, deny_dirs=self._deny(ctx, lay), add_dirs=skill_dirs,
            max_turns=ctx.cfg.tb.max_turns,
            prompt=tb_prompts.qa_prompt(reqs=reqs, params=params, spec_files=spec_files, top=top, asked=asked, skills=skills)))
        seen = {q for q, _ in asked}
        return [q for q in (res.output.questions if res.output else []) if q.question not in seen]

    async def _qa(self, ctx: StepContext, lay, spec: dict, params: dict, top: str | None, spec_files: list[str], snapshot: dict,
                  q_json: Path, q_md: Path, answers: dict) -> bool:
        """Q&A first: before any plan, the sweep's questions; True while one of them is open (the plan waits: they are blocking, so the gate
        cannot be approved; `q3tui answer all` takes their defaults). Each answered round gets one more sweep for what the answers opened,
        up to QA_ROUNDS; a changed spec starts again."""
        engine = ctx.engine
        meta = engine.state.step_meta.setdefault(self.name, {})
        qa = meta.setdefault("qa", {})
        prev = read_json(q_json, default=[]) or []
        done = set(answers) | set(engine.state.accepted_defaults.get(self.name, {}))
        h = sha256_json(snapshot)
        if ctx.regenerate or qa.get("hash") != h:
            qa.update({"hash": h, "rounds": 0, "answered": None})
            prev = [q for q in prev if q.get("code") != "qa" or q["id"] in done]  # (a new spec: the open ones are asked again if still open)
        open_qa = [q for q in prev if q.get("code") == "qa" and q["id"] not in done]
        answered = sorted(q["id"] for q in prev if q.get("code") == "qa" and q["id"] in done)
        if not open_qa and qa["rounds"] < QA_ROUNDS and (qa["rounds"] == 0 or (answered and qa.get("answered") != answered)):
            asked = [(q["question"], answers.get(q["id"], q.get("default_assumption", ""))) for q in prev]
            ctx.emit("log", message="Q&A: reading the whole spec for open points …" if not qa["rounds"] else "Q&A: what the answers opened …")
            new = await self._sweep(ctx, lay, spec, params, top, spec_files, asked, qa["rounds"])
            qa["rounds"] += 1
            qa["answered"] = answered
            if new:
                keep_testbench_choices(new, ctx.emit, testbench_kind_for(engine, self.name))
                for q in new:
                    q.blocking = True  # (Q&A first: the plan waits for an answer or the accepted default)
                ided = assign_question_ids(new, [Question.model_validate(q) for q in prev], self.q_prefix)
                prev += [{**q.model_dump(), "code": "qa"} for q in ided]
                write_json(q_json, prev)
                open_qa = [q for q in prev if q.get("code") == "qa" and q["id"] not in done]
            else:
                qa["rounds"] = QA_ROUNDS  # nothing more to ask
        qa["waiting"] = bool(open_qa)
        if not open_qa:
            return False
        qs = [Question.model_validate(q) for q in prev]
        q_md.write_text(render_questions(qs, answers, f"Open questions — {self.title}", engine.state.accepted_defaults.get(self.name, {})))
        ctx.emit("questions", count=len(open_qa), blocking=len(open_qa))
        ctx.emit("warning", message=f"Q&A first: {len(open_qa)} question(s) about the spec before {self.qa_before} ({', '.join(q['id'] for q in open_qa[:8])}"
                                    f"{' …' if len(open_qa) > 8 else ''}); answer them, or `q3tui answer all` for the defaults, then run {self.name} again")
        return True
