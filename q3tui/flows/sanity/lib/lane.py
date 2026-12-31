"""A lane of the Sanity flow (steps `lint`, `cdc`, `rdc`, `gca`): one step, its work in the flow's shared tasks (`flows/sanity/tasks/`, TASKS.md):

  env_setup   the analysis environment fits the design, else it is decided again; the run script        (tasks/env_setup)
  run_sanity  the tool; a tool error goes back to env_setup; with every violation waived: again, checked (tasks/run_sanity)
  add_waiver  one decision per violation (the AI's, or your mark: waive / cannot waive)                 (tasks/add_waiver)
  handoff     what cannot be waived, to the flow that owns it (rtl / spec / the SDC)                    (tasks/handoff)
  summary     the issues and the waivers, for reading                                                   (tasks/summary)

A lane differs from another in its environment and in how its tool runs (`role`, `tool_role`, `uses_sdc`, `uses_setup`, `script_text`); a step
lists the tasks it uses in `tasks`. The step runs to its end every time (the engine's rule): what waits for you (a question, a mark) leaves it at
its gate, and your answer makes it stale — the next run keeps what still fits (the environment, the report, the decisions) and goes on from there."""

from __future__ import annotations

from pathlib import Path

from q3tui.core.project import read_json, sha256_file, sha256_json, write_json
from q3tui.flows.sanity.lib import script, setup as setupmod, waivers
from q3tui.flows.sanity.lib.base import TASKS_JSON, SanityStep, check_json, report_json, waivers_json
from q3tui.pipeline.base import StepContext, StepFailed
from q3tui.steps.common import StepTasks

SDC_OPTIONS = [{"label": "I will update the SDC", "description": "you change constraints/sdc/ (sdc_add / sdc_set, the SDC tab); the analysis runs again"},
               {"label": "No SDC change: decide again", "description": "the review looks again, with this answer, for a design reason"}]
VC_STATIC = "VC Static: `vc_static_shell` on PATH, or the role's cmd in config/tools.json; `q3tui tools check`, docs/user_guide.md#setting-up-the-eda-tools-for-your-site"


def rtl_resets(filelist: Path, root: Path, top: str) -> list[str]:
    """The reset inputs of the top, read with pyslang; empty when the RTL cannot be elaborated here (the tool then reports what is wrong)."""
    des = setupmod.design(filelist, root, top)
    info = des.modules.get(top) if des is not None else None
    if info is None:
        return []
    inputs = {p.name for p in info.ports if p.direction == "input"}
    return [r.name for r in info.resets if r.name in inputs]


def answer_of(answers: dict[str, str], item: dict) -> str:
    """Your answer to a decision: to its own question, or to its group's (a member decided as its group is asked once, as the group)."""
    return answers.get(item["sig"]) or answers.get(item.get("group") or "", "")


class LaneStep(StepTasks, SanityStep):
    tool_role = ""  # the tools.json role that runs the lane's tool (cdc, rdc, vc_lint, gca)
    uses_sdc = True  # the lane reads the shared SDC (constraints/sdc/)
    uses_setup = True  # the lane's environment is the AI-decided setup (schemas/sanity_setup.json, shared by the lanes that use it)
    system = ""  # the waiver review's system prompt (the step's md/skill.md)
    skill_path = Path()  # the step folder (md/knowledge.md: the lane's built-in knowledge)
    tasks_json = TASKS_JSON
    hashed_options = ("extra_tcl", "resets", "blackbox", "goal")  # (staleness: these change the result)
    tool_fix_options = {
        "blackbox": "modules (a list of names) VC Static treats as black boxes: set_blackbox before analyze. For big memories (an array of flops with no reset, "
                    "a RAM model): only their ports matter for crossings, and their arrays can take the analysis past the machine's memory.",
        "extra_tcl": "Tcl lines added before the check (tool settings of your own)",
    }

    # -- files ----------------------------------------------------------------------------------------------------------------------------------

    def knowledge_file(self) -> Path:
        return self.skill_path / "md" / "knowledge.md"

    def project_knowledge(self, engine) -> Path:
        return engine.project.config_dir / "sanity" / f"{self.role}_knowledge.md"

    def answers_file(self, engine) -> Path:
        return engine.project.reviews_dir / f"{self.role}_answers.json"

    def marks_file(self, engine) -> Path:
        return engine.project.reviews_dir / f"{self.role}_marks.json"  # {violation sig: {"mark": waive | no_waive, "reason": your words}}

    def answers(self, engine) -> dict[str, str]:
        return read_json(self.answers_file(engine), {}) or {}

    def marks(self, engine) -> dict[str, dict]:
        return read_json(self.marks_file(engine), {}) or {}

    def setup_report(self, engine) -> Path:
        return engine.project.reports_dir / "sanity_setup.md"

    def inputs(self, engine) -> list[Path]:
        yours = [f for f in (self.knowledge_file(), self.project_knowledge(engine), self.answers_file(engine), self.marks_file(engine)) if f.is_file()]
        env = [*self.sdc_files(engine)] if self.uses_sdc else []
        if self.uses_setup:  # (the setup is yours to edit too: a changed one runs the lane again)
            env += [self.artifact(engine, setupmod.SETUP_JSON), *engine.project.spec_documents()]
        return [self.filelist(engine), *self.rtl_files(engine), *env, *yours]

    def outputs(self, engine) -> list[Path]:
        own = [self.artifact(engine, n) for n in (report_json(self.role), waivers_json(self.role), check_json(self.role))]
        return [p for p in (*own, *self.table_files(engine), self.summary_file(engine), self.waive_script(engine)) if p.is_file()]

    def reset_files(self, engine) -> list[Path]:
        # (your answers, your marks and your knowledge are yours: a reset keeps them; the setup is the lanes' own: decided again)
        shared = [self.artifact(engine, setupmod.SETUP_JSON), self.setup_report(engine)] if self.uses_setup else []
        return [*self.outputs(engine), self.setup_script(engine), *(f for f in shared if f.is_file())]

    def missing_input(self, engine) -> str | None:
        if why := self.missing_rtl(engine):
            return why
        if self.uses_sdc and self.sdc_top(engine) is None:
            return "the SDC is needed first (step sdc: constraints/sdc/sdc.tcl)"
        return None

    def report(self, engine) -> dict:
        return self.read(engine, report_json(self.role), {}) or {}

    def plan(self, engine) -> dict:
        return self.read(engine, waivers_json(self.role), {}) or {}

    def items(self, engine) -> list[dict]:
        return self.plan(engine).get("items", [])

    def setup_plan(self, engine) -> dict | None:
        """The environment the lanes share (schemas/sanity_setup.json), when this lane uses it and it was decided."""
        return self.read(engine, setupmod.SETUP_JSON, None) if self.uses_setup else None

    def spec_hash(self, engine) -> str:
        return sha256_json([sha256_file(p) for p in engine.project.spec_documents() if p.is_file()])[:12]

    def knowledge_hash(self, engine) -> str:
        return sha256_json(waivers.knowledge(self.knowledge_file(), engine.project.config_dir, self.role))[:12]

    def round_limit(self, ctx) -> int:
        mx = self.options.get("max_rounds")
        return int(mx) if mx is not None else int(ctx.cfg.pipeline.max_fix_iterations)

    # -- the tool's script ------------------------------------------------------------------------------------------------------------------

    def script_text(self, engine, top: str, work: Path, waive: Path | None = None) -> str:
        """The run's Tcl; with `waive`, the waivers sourced after the check (the run with every violation waived)."""
        root, opts = engine.project.root, self.options
        plan = self.setup_plan(engine)
        sdcj = read_json(engine.project.sdc_dir / "sdc.json", {}) or {}
        if not sdcj.get("resets") and not opts.get("resets"):  # (a hand-written SDC says nothing of resets)
            sdcj = {**sdcj, "resets": rtl_resets(self.filelist(engine), root, top)}
        elif opts.get("resets"):
            sdcj = {**sdcj, "resets": [str(r) for r in opts["resets"]]}
        resets = None if opts.get("resets") else setupmod.reset_lines(plan)  # (your option wins; else the setup's, else the SDC's)
        return script.text(self.role, top, root, script.absolute_filelist(self.filelist(engine), root, work), work, self.sdc_top(engine), sdcj,
                           str(opts.get("extra_tcl") or ""), waive, setupmod.blackbox_modules(plan, opts.get("blackbox")), resets, setupmod.tcl(plan, self.role))

    def applied(self, engine) -> str:
        """What the script adds after `read_sdc` (clock groups, resets, your extra Tcl): the SDC files alone do not show it."""
        f = self.setup_script(engine)
        if not f.is_file():
            return ""
        lines = f.read_text().splitlines()
        start = next((i for i, x in enumerate(lines) if x.startswith("read_sdc")), None)
        end = next((i for i, x in enumerate(lines) if x.startswith("check_")), None)
        return "\n".join(lines[start + 1:end]) if start is not None and end is not None else ""

    # -- questions (to you): the decisions `ask` and `sdc` ------------------------------------------------------------------------------------

    def _asking(self, engine) -> list[dict]:
        """The decisions that wait for you, each with your latest answer (the answers file is ahead of the plan until the lane runs again).
        A group's members are not asked: the group's question (its first violation) stands for them. A violation you marked is settled."""
        answers, marks = self.answers(engine), self.marks(engine)
        return [{**i, "answer": answers.get(i["sig"], i.get("answer", ""))} for i in self.items(engine)
                if i["action"] in waivers.OPEN_ASKING and not i.get("handed_off") and not i.get("group") and i["sig"] not in marks]

    def question_list(self, engine) -> list[dict]:
        out = []
        for i in self._asking(engine):
            opts = SDC_OPTIONS if i["action"] == "sdc" else [{"label": o, "description": ""} for o in i.get("options") or []]
            text = i["question"] + (f"\n{i['reason']}" if i.get("reason") else "")
            out.append({"id": i["sig"], "question": text, "blocking": False, "default_assumption": "", "kind": "design_choice",
                        "options": opts, "answer": i["answer"] or None})
        return out

    def open_questions(self, engine) -> int:
        return sum(not i["answer"] for i in self._asking(engine))

    def pending_reviews(self, engine) -> list[str]:
        return [i["id"] for i in self._asking(engine) if not i["answer"]]

    def answer(self, engine, question_id: str, text: str) -> bool:
        if question_id not in {i["sig"] for i in self._asking(engine)}:
            return False
        answers = self.answers(engine)
        answers[question_id] = text.strip()
        write_json(self.answers_file(engine), answers)
        return True

    # -- after the gate -----------------------------------------------------------------------------------------------------------------------

    def held(self, engine) -> set[str]:
        """Ids of decisions that are not handed off unless you say so (gca: the warnings' fixes)."""
        return set()

    def pending_handoff(self, engine) -> list[dict]:
        from q3tui.flows.sanity.tasks.handoff import task as handoff

        return handoff.pending(self, engine)

    def follow_up(self, engine):
        """Gate approved, fixes proposed for what cannot be waived: offer to hand them to the flow that owns them and move there."""
        pending = self.pending_handoff(engine)
        if not pending:
            return None
        owner = str(self.options.get("handoff_flow") or "rtl")
        return {"title": f"Hand {len(pending)} {self.role.upper()} fix(es) to '{owner}' and switch to it?",
                "detail": f"{', '.join(i['id'] for i in pending)} cannot be waived: each becomes a scoped change request of the {owner} step that owns it (rtl / spec), "
                          f"with the tool's report and your words; an SDC request is added to constraints/sdc/extra.tcl here; run {owner} to apply the rest, then come "
                          f"back and run {engine.flow.name} again. No keeps them proposed (hand off later with sanity_handoff).",
                "action": "sanity_handoff", "switch": owner}

    def blocks(self, violation: dict) -> bool:
        """Whether the violation keeps the lane open until it is fixed or waived."""
        return True

    async def not_ready(self, ctx: StepContext) -> dict | None:
        """Why the lane cannot run and may be left out ({"why", …}: recorded as NOT RUN, never as clean); None: it runs."""
        return None

    # -- run: the tasks in order ---------------------------------------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        from q3tui.flows.sanity.tasks.add_waiver import task as add_waiver
        from q3tui.flows.sanity.tasks.env_setup import task as env_setup
        from q3tui.flows.sanity.tasks.handoff import task as handoff
        from q3tui.flows.sanity.tasks.run_sanity import task as run_sanity
        from q3tui.flows.sanity.tasks.summary import task as summary

        if skip := await self.not_ready(ctx):
            self.task(ctx, "env_setup", f"{self.role.upper()} is not run: {skip['why']}", "waiting" if skip.get("needs") else "skipped")
            ctx.emit("warning", message=f"{self.role.upper()} NOT RUN: {skip['why']}")
            report = {"top": self.top(ctx.engine), "status": "not_run", "violations": [], **skip}
            old = self.plan(ctx.engine)  # (the decisions so far are kept aside: the next real run starts from them)
            plan = {**old, "role": self.role, "items": [], "previous": old.get("items") or old.get("previous", [])}
            check = {"role": self.role, "not_run": skip["why"], "total": 0, "waived": 0, "open": 0, "verified": False, "ok": True}
            for name, data in ((report_json, report), (waivers_json, plan), (check_json, check)):
                self.write(ctx.engine, name(self.role), data)
            summary.run(self, ctx, report, plan, check)
            return
        errors: list[str] | None = None
        limit = self.round_limit(ctx)
        for n in range(limit + 1):  # (run_sanity ↔ env_setup: a tool error is the environment's to fix, bounded)
            changed = await env_setup.run(self, ctx, errors)
            if errors and not changed:
                self.task(ctx, "run_sanity", f"the tool still fails and env_setup has nothing more to change: {errors[0][:200]}", "failed")
                raise StepFailed(f"{self.role.upper()} failed: " + "; ".join(errors[:3]) + f" (script: {ctx.project.rel(self.setup_script(ctx.engine))})")
            try:
                report, fresh = await run_sanity.analyze(self, ctx)
                break
            except run_sanity.ToolRunFailed as exc:
                if not self.uses_setup or n == limit or not exc.errors:
                    self.task(ctx, "run_sanity", str(exc), "failed")
                    raise
                errors = exc.errors
                self.task(ctx, "run_sanity", f"tool error → env_setup (round {n + 1} of {limit}): {errors[0][:200]}", "handed")
                ctx.emit("warning", message=f"{self.role.upper()}: the tool failed ({errors[0][:160]}): back to env_setup (round {n + 1} of {limit})")
        plan, same = await add_waiver.run(self, ctx, report)
        check = await run_sanity.check(self, ctx, report, plan)
        handoff.note(self, ctx, plan)
        summary.run(self, ctx, report, plan, check)
        ctx.unchanged = not fresh and same
        if not check["ok"]:
            raise StepFailed(run_sanity.verdict(check) + f" (schemas/{check_json(self.role)})")
