"""The plain SystemVerilog testbench of the dv flow's `tb` step (the helper the step dispatches to when the testbench kind is `plain`): the test plan (step
`testplan`: schemas/test_plan.json) + spec + structured spec + final config → src/tb/ (plain SystemVerilog, no UVM) and schemas/selected_testplan.json (the
plan with the compile result). The runs are the `simulate` step's.

Independence: the testbench is written from the spec, the requirements and the configuration only — the stages never
see src/rtl or src/sva (deny_dirs); the RTL is used by code for the compile check only.

Code: the TC ↔ REQ bookkeeping, REQ coverage (an uncovered REQ is always reported — a blocking question when it cannot be
fixed), conditional test cases by parameter, the result macros / test includes / runner (`TC_RESULT <tc_id> PASS|FAIL`),
filelists, the compile check (tool role `sim`) and the test plan file. The LLM writes `tb_top.sv` and, in groups, the test case files (only its own
files); the test cases themselves are planned by the `testplan` step. Changes propagate as updates: a test case is rewritten only
when what it was built from changed, or a scoped change request `[tb:<TC-id>]` names it. A change request for tb_top only (`[tb:top]`: a monitor
the simulation triage found wrong) is a small session on tb_top.sv; the test cases stay unless they use a task, signal or macro of tb_top whose
declaration changed (`gen.interface_changes`).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepFailed
from q3tui.core.project import read_json, sha256_json, write_json
from q3tui.steps.common import (Question, assign_question_ids, drop_settled, keep_testbench_choices, load_answers, render_questions, settled_block,
                                split_feedback)
from q3tui.flows.spec.lib import artifacts
from q3tui.flows.dv.plain import gen as tb_gen
from q3tui.flows.dv.plain import topapi
from q3tui.flows.dv.plain.activity import env_checkers
from q3tui.flows.dv.plain import dvspec as tb_dvspec
from q3tui.flows.dv.plain import context as tc_context
from q3tui.flows.dv.plain import plan as tb_plan
from q3tui.flows.dv.plain import task as tb_prompts
from q3tui.flows.spec.lib.base import VlsitStep
from q3tui.flows.dv.plain.plan import TcReview, TbUnitResult


@dataclass
class _Run:
    ctx: StepContext
    lay: object
    tools: object
    spec: dict
    params: dict[str, str]
    reqs: dict[str, str]
    spec_files: list[str]
    top: str | None
    answers: dict[str, str]
    settled: str
    general: list[str]
    by_unit: dict[str, list[str]]
    meta: dict
    asked: dict[str, list[Question]] = field(default_factory=dict)  # unit -> questions its stage raised this run
    wrote: set[str] = field(default_factory=set)
    top_changed: set[str] | None = None  # (tb_top changed for its own change requests only: the names of its interface that changed; None: anything may have)
    llm_calls: int = 0
    skills: str = ""  # the tc-quality skill's prompt index (plan, write and review stages)
    skill_dirs: list[Path] = field(default_factory=list)
    top_api: str = ""  # tb_top's digest for the test-case writers and reviewers (topapi.section)
    hash_answers: dict[str, str] | None = None  # the answers that are about content (not the code's own questions, like "it does not compile")
    # while the test cases are written: tc_id -> queued / writing / reviewing / written (selected_testplan.json is written again on each
    # change, so the TUI shows each test case as it is written, not at the end); `publish` writes it
    progress: dict[str, str] | None = None
    publish: object = None
    common: object = None  # tc_context.Bundle: what every writer of this run gets (tb_top bodies, the skill, an example test)
    cached: dict[str, str] = field(default_factory=dict)  # session id -> the shared context its system prompt has (a stage that continues it keeps it)
    vectors: dict = field(default_factory=dict)
    waiting: set[str] = field(default_factory=set)  # (tb.batch_groups) the approved tests left for the next batch
    unapproved: set[str] = field(default_factory=set)  # (streaming) tests of the plan not approved by you yet: not built

    def tb_path(self, name: str) -> Path:
        return self.lay.tb / name

    def tc_path(self, c: dict) -> Path:
        return self.lay.tb / "tests" / tb_plan.file_name(c)


class PlainTb(VlsitStep):
    name = "tb"
    title = "Testbench (plain SystemVerilog)"
    deps = ("config",)
    artifact = "selected_testplan.json"
    gate_fields = {"gate_4_approved": True, "gate_4_at": ""}
    tool_roles = ("sim",)
    checks_version = 5  # 5: exact requirement links, active case IDs and framework-only reporting
    # 4: the test-quality checks (`tb_plan.quality_problems`: no constant-true check, an `// FM<k>:` tag per planned failure mode)
    #    + the result macros count the checks that ran (`TC_HIT`), `TC_SEED`, a non-zero exit when a test failed (gen.COMMON)

    # -- files -------------------------------------------------------------------------------------

    def inputs(self, engine) -> list[Path]:
        p = engine.project
        lay = self.lay(engine)
        # the RTL too: the testbench is compiled with it (a changed RTL is compiled again; the writers never see it — `_deny` — and skip their LLM
        # stages by their own hashes, which leave the RTL out), else simulate runs a simv older than the RTL
        rtl = [*tb_gen.rtl_files(p.root, lay.rtl), lay.rtl / "filelist.f"]
        from q3tui.flows.dv.plain import review as tc_review

        stream = [tc_review.path(p)] if p.cfg.tb.stream else []  # (streaming: a test you approve is a test to build)
        from q3tui.flows.dv.plain import coverage

        return [*p.spec_documents(), artifacts.path(p, "structured_spec.json"), artifacts.path(p, "final_config.json"), artifacts.path(p, "test_plan.json"),
                self._q_paths(engine)[1], *rtl, *stream, artifacts.path(p, coverage.MODEL),
                *([p.root / "schemas/tb_vectors.json"] if p.cfg.tb.register_vectors else [])]

    def outputs(self, engine) -> list[Path]:
        lay = self.lay(engine)
        files: list[Path] = []
        if lay.tb.is_dir():
            files += sorted(lay.tb.glob("*.sv")) + sorted(lay.tb.glob("*.svh")) + sorted((lay.tb / tb_gen.ENV_DIR).glob("*.svh"))
            files += sorted((lay.tb / "tests").glob("*.sv"))
            files += [f for f in (lay.tb / "filelist.f", lay.tb / "run.sh") if f.is_file()]
        files += [f for f in (lay.artifact("selected_testplan.json"), self._q_paths(engine)[2]) if f.is_file()]
        return files

    def reset_files(self, engine) -> list[Path]:
        return [*self.outputs(engine), *super().reset_files(engine)]

    def missing_input(self, engine) -> str | None:
        p = engine.project
        if not artifacts.path(p, "structured_spec.json").is_file():
            return "the parsed spec is needed first (step parse: schemas/structured_spec.json)"
        if not artifacts.path(p, "final_config.json").is_file():
            return "the configuration is needed first (step config: schemas/final_config.json)"
        if not artifacts.path(p, "test_plan.json").is_file():
            return "the test plan is needed first (step testplan: schemas/test_plan.json)"
        from q3tui.eda.base import ToolUnavailable
        from q3tui.eda.tools import available, binary_of, load_tools

        try:
            tools = load_tools(p.cfg, p.root)
        except ToolUnavailable as exc:
            return str(exc)
        if "sim" not in tools.roles:
            return "no tool for role 'sim': add roles.sim (compile command, e.g. vcs …) to config/tools.json or tools.roles — `q3tui tools init` writes one to start from"
        if not available(tools, "sim"):
            return f"the simulator '{binary_of(tools.roles['sim'])}' (role 'sim') was not found (check config/tools.json, modules / setup_script)"
        return None

    # -- stages --------------------------------------------------------------------------------------

    def _deny(self, run: _Run) -> list[Path]:
        p = run.ctx.project
        # independence: spec + requirements only. Not the testbench folder (project.tb_dir): the stages write their files there and must read them to edit them
        # (it once held an older testbench that was kept away from the stages; denying it now blocks every write: "not accessible to this stage")
        return [run.lay.rtl, run.lay.sva, p.model_dir, p.arch_dir, p.rtl_dir]

    WRITER_READS = 8  # a test-group writer's lookups (Read / Grep / Glob) beyond its prompt (rv32iv: 27 in one writer, before the prompt held them)
    WRITER_EDITS = 3  # Edits of one file before "one Write of the whole file"

    def _write_stage(self, run: _Run, name: str, prompt: str, files: list[Path] | None, context_lines=None, resume: str | None = None,
                     output_model=TbUnitResult, write_dirs: list[Path] | None = None, shared: str = "") -> Stage:
        """A writer's session (also its update, its review and its fixes: the same system prompt and the same tool list, so a resumed session
        reads its context from the prompt cache; `files=[]` lets it write nothing). The result comes as a JSON block in the reply
        (`text_json`), never through the SDK's structured output: that is a tool with the result's schema, so a review (`TcReview`) resuming
        its writer (`TbUnitResult`) had another tool list and read nothing from the cache. The stage names are unit-level
        (`roles.UNIT_LEVEL`): in team mode too they run as this session, not as a task of the verifier under its charter.
        `shared`: the context every writer of the run gets (`Stage.shared`: the end of the system prompt, read from the prompt cache by the
        next writer); a stage that continues a session keeps what that session started with (`run.cached`, filled by `_ask`)."""
        ctx = run.ctx
        shared = run.cached.get(resume, "") if resume else shared
        routine = getattr(ctx.cfg.tb, "economy", False) and re.fullmatch(r"tb_(?:upd_)?g\d+", name)
        return Stage(name=name, system_prompt=tb_prompts.WRITE_SYSTEM, shared=shared, prompt=prompt, cwd=ctx.project.root, text_json=True,
                     effort="low" if routine else None,
                     builtin_tools=["Read", "Grep", "Glob", "Write", "Edit"], output_model=output_model, deny_dirs=self._deny(run),
                     add_dirs=run.skill_dirs, write_dirs=write_dirs or [run.lay.tb], write_files=files, max_turns=ctx.cfg.tb.max_turns,
                     context_lines=context_lines, resume=resume,
                     read_budget=self.WRITER_READS if context_lines is not None else None,
                     edit_budget=self.WRITER_EDITS if context_lines is not None else None)

    async def _ask(self, run: _Run, stage: Stage):
        """Run a writer's stage; the session it ran in is remembered with its shared context (the stages that continue it send the same)."""
        res = await run.ctx.llm(stage)
        if res.session_id:
            run.cached[res.session_id] = stage.shared
        return res

    def _env(self, run: _Run) -> list[tuple[Path, str]]:
        """The environment's files that exist (tb_top.sv, then its component files src/tb/env/*.svh), with their project-relative names."""
        return [(f, run.ctx.project.rel(f)) for f in tb_gen.env_files(run.lay.tb) if f.is_file()]

    def _common(self, run: _Run, env: list[tuple[Path, str]]) -> "tc_context.Bundle":
        """What every writer of this run gets, the same text (the prompt cache shares it): the tb_top bodies the tests written so far use
        most, the tc-quality skill, and one test written and reviewed as an example of the conventions."""
        project = run.ctx.project
        tests = sorted((run.lay.tb / "tests").glob("*.sv"))
        bundle = tc_context.common(env, tests)
        extra = []
        skill = tb_prompts.quality_skill_text(project)
        if skill:
            extra.append(skill)
        flagged = {tc for tc, fs in (run.meta.get("review") or {}).items() if any(f.get("severity") == "must" for f in fs)}
        written = set(run.meta.get("tcs") or {})  # (written and passing the checks)

        def tc_of(t: Path) -> str:  # tc_013_name.sv → TC-013
            m = re.match(r"tc_(\d+)_", t.name)
            return f"TC-{m.group(1)}" if m else ""

        good = [t for t in tests if t.stat().st_size <= tc_context.EXAMPLE_CHARS and tc_of(t) in written and tc_of(t) not in flagged]
        if good:
            ex = max(good, key=lambda t: t.stat().st_size)  # (the most complete one that fits)
            text = ex.read_text(errors="replace")
            extra.append(f"## Một ví dụ: `{project.rel(ex)}` (đã viết và review trong testbench này — theo quy ước của nó, không chép check của nó)\n"
                         f"```systemverilog\n{text}\n```")
            bundle.lines.setdefault(ex, []).append((1, len(text.splitlines()), "the prompt: the example"))
        bundle.text = "\n\n".join(x for x in [bundle.text, *extra] if x)
        return bundle

    def _review_stage(self, run: _Run, name: str, prompt: str) -> Stage:
        """The fresh, read-only test-quality reviewer (a stage name with `review`: never the writer's session)."""
        ctx = run.ctx
        return Stage(name=name, system_prompt=tb_prompts.REVIEW_SYSTEM, prompt=prompt, cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"],
                     output_model=TcReview, deny_dirs=self._deny(run), add_dirs=run.skill_dirs, max_turns=ctx.cfg.tb.max_turns)

    # -- run -------------------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        import anyio

        from q3tui.eda.base import ToolUnavailable
        from q3tui.eda.tools import load_tools

        engine, project = ctx.engine, ctx.project
        lay = self.lay(engine)
        spec = artifacts.read(project, "structured_spec.json")
        config = artifacts.read(project, "final_config.json")
        if not spec or not config:
            raise StepFailed("schemas/structured_spec.json and schemas/final_config.json are needed (steps parse and config)")
        try:
            tools = load_tools(ctx.cfg, project.root)
        except ToolUnavailable as exc:
            raise StepFailed(str(exc)) from exc
        params = {k: str((v or {}).get("value")) for k, v in (config.get("parameters") or {}).items()}
        reqs = {r["req_id"]: r.get("text", "") for r in spec.get("requirements", []) if r.get("req_id")}
        meta = engine.state.step_meta.setdefault(self.name, {})
        q_json, answers_path, q_md = self._q_paths(engine)
        by_unit, general = split_feedback(ctx.feedback, self.name)
        run = _Run(ctx, lay, tools, spec, params, reqs, [project.rel(p) for p in project.spec_documents()],
                   (spec.get("metadata") or {}).get("top_module"), load_answers(answers_path), settled_block(engine.settled_questions(self.name)),
                   general, by_unit, meta)
        run.skills, run.skill_dirs = tb_prompts.quality_skills(project)
        # (rv32iv: answering the compile question "run tb again" changed every test case's hash, and all 68 were written again)
        code_ids = {q.get("id") for q in read_json(q_json, default=[]) or [] if q.get("code")}
        run.hash_answers = {k: v for k, v in run.answers.items() if k not in code_ids}
        lay.tb.mkdir(parents=True, exist_ok=True)
        (lay.tb / "tests").mkdir(parents=True, exist_ok=True)
        if not run.top:
            from q3tui.flows.rtl.rtl.plan import plan_from_spec

            pl = plan_from_spec(spec)
            run.top = pl.top if pl else None

        # 1. the plan (step testplan: schemas/test_plan.json) ----------------------------------------
        plan_file = artifacts.read(project, "test_plan.json")
        if not plan_file:
            raise StepFailed("schemas/test_plan.json is needed (step testplan)")
        cases: list[dict] = list(plan_file.get("test_cases") or [])
        if ctx.cfg.tb.register_vectors:
            run.vectors = read_json(project.root / "schemas/tb_vectors.json", default={}) or {}
        applicable = [c for c in cases if tb_plan.applies(c, params)]
        for c in cases:
            if c not in applicable:
                ctx.emit("log", message=f"{c['tc_id']} {c['name']}: left out — {c['conditional_param']} is {params.get(c['conditional_param'])}")
        # option `groups` (pipeline.step_options.tb.groups): only those plan groups' tests are written now (a pilot; the rest later)
        only = [str(g) for g in (getattr(self, "options", None) or {}).get("groups") or []]
        selected = [c for c in applicable if not only or c.get("group") in only]
        if ctx.cfg.tb.stream:  # (streaming: only the tests you approved, as you approved them — docs/spec/dv-flow.md "Streaming")
            from q3tui.flows.dv.plain import review as tc_review

            entries = tc_review.load(project)
            plan_step = next((st.name for st in engine.pipeline_steps if st.kind == "dv_testplan"), "testplan")
            gate = engine.state.gates.get(plan_step)
            if entries or not (gate and gate.status == "approved"):  # (a plan approved before streaming, with no review of its tests: all of it)
                ok = {c["tc_id"] for c in tc_review.approved(selected, entries)}
                run.unapproved = {c["tc_id"] for c in selected if c["tc_id"] not in ok}
                ctx.emit("log", message=f"stream: {len(ok)}/{len(selected)} test(s) approved — only those are written now")
                selected = [c for c in selected if c["tc_id"] in ok]
                if not selected:
                    raise StepFailed("stream: no test approved yet (testplan → Tests: a approves a test, A its group)")
        # a batch: the tests of the first groups not written yet; they are compiled and simulated, then tb runs again for the rest (the lane,
        # or the run: a tb with tests queued is out of date — StepDef.more_to_do — and asks the run to loop)
        if ctx.cfg.tb.stream and ctx.cfg.tb.batch_groups:
            hashes = meta.get("tcs") or {}

            def written(c: dict) -> bool:
                return run.tc_path(c).is_file() and hashes.get(c["tc_id"]) in (self._tc_hash(run, c), self._tc_hash(run, c, legacy=True))
            todo_groups: list = []
            for c in selected:
                if not written(c) and c.get("group") not in todo_groups:
                    todo_groups.append(c.get("group"))
            now = set(todo_groups[:ctx.cfg.tb.batch_groups])
            run.waiting = {c["tc_id"] for c in selected if not written(c) and c.get("group") not in now}
            if run.waiting:
                selected = [c for c in selected if c["tc_id"] not in run.waiting]
                ctx.emit("log", message=f"batch: the tests of {len(now)} group(s) now ({', '.join(str(g) for g in todo_groups[:len(now)])}), "
                                        f"{len(run.waiting)} test(s) of {len(todo_groups) - len(now)} group(s) next")
        meta["queued"] = len(run.waiting)
        if run.waiting:
            meta["loop"] = True  # (the run comes back to tb after prepare and simulate: the next batch)
        if only:
            known = {c.get("group") for c in cases}
            if unknown := [g for g in only if g not in known]:
                raise StepFailed(f"tb option groups: no such plan group: {', '.join(unknown)} (the plan's: {', '.join(sorted(g for g in known if g))})")
            ctx.emit("log", message=f"option groups: {len(selected)}/{len(applicable)} test(s), of {', '.join(only)} — the other groups are not written now")
        cov = tb_plan.coverage(selected, spec, {e["req_id"] for e in plan_file.get("excluded") or []})
        if cov["uncovered_req_ids"] and len(selected) == len(applicable) and not only:  # (a part of the plan — a pilot, the approved tests of a
            # streamed plan — leaves requirements to the rest: not a warning)
            ctx.emit("warning", message=f"requirements with no test case: {', '.join(cov['uncovered_req_ids'])} (the test plan step asked about them)")

        # 2. generated framework, tb_top, test case files ---------------------------------------------
        def publish() -> None:  # (the plan file as it stands, and the hashes of the test cases written so far: a run stopped part-way keeps them)
            self._write_plan_file(run, cases, selected, cov, {"status": "writing", "tool": None, "error_count": 0}, params)
            engine.save()

        run.progress = {c["tc_id"]: "queued" for c in selected}
        run.publish = publish
        publish()
        from q3tui.flows.dv.plain import coverage

        tb_gen.write_framework(lay.tb, selected, coverage.model(project))
        await self._write_top(run, selected)
        await self._write_cases(run, selected)
        run.progress = None
        wanted = {tb_plan.file_name(c) for c in applicable}  # (a test of a group left out by `groups` keeps its file)
        for f in sorted((lay.tb / "tests").glob("*.sv")):  # test cases no longer in the plan
            if f.name not in wanted:
                project.backup([f])
                f.unlink()
                ctx.emit("log", message=f"{f.name}: no longer in the test plan — removed (backed up)")
        # a test case file missing after all this = a stage that did not write it
        missing = [tb_plan.file_name(c) for c in selected if not run.tc_path(c).is_file()]
        if missing:
            raise StepFailed("test case file(s) not written: " + ", ".join(missing))

        # 3. filelist + compile check (+ fixes) -----------------------------------------------------------
        compile_info = await self._compile_loop(run, selected)

        # 4. test plan file, questions -------------------------------------------------------------------
        self._write_plan_file(run, cases, selected, cov, compile_info, params)
        code_questions = self._code_questions(run, cov, compile_info)
        self._write_questions(run, q_json, answers_path, q_md, code_questions)
        ctx.unchanged = not run.wrote and compile_info["status"] in ("pass", "skipped")
        ctx.emit("log", message=f"testbench: {len(selected)}/{len(cases)} test case(s), REQ coverage {cov['coverage_pct']}%"
                                f" ({len(cov['covered_req_ids'])}/{cov['total_req_ids']}), compile {compile_info['status']}")

    # -- tb_top --------------------------------------------------------------------------------------------

    async def _write_top(self, run: _Run, selected: list[dict]) -> None:
        import anyio

        ctx, project = run.ctx, run.ctx.project
        path = run.tb_path("tb_top.sv")
        spec_text = [p.read_text() if p.suffix in (".md", ".txt") else p.name for p in project.spec_documents()]
        h = sha256_json({"top": run.top, "params": run.params, "answers": run.hash_answers, "spec": spec_text})
        legacy = sha256_json({"top": run.top, "params": run.params, "answers": run.answers, "spec": spec_text})  # (the hash before code answers were left out)
        saved = run.meta.get("top_hash")
        todo = bool(ctx.regenerate or run.general or "top" in run.by_unit or not path.is_file() or saved not in (h, legacy))
        comps = tb_dvspec.component_files(project)  # (the DV spec's component files: each must be written)
        from q3tui.flows.dv.plain import coverage

        cov = coverage.model(project)  # (each group must be sampled: `coverage.sample_problems`)
        cov_api = coverage.api(cov)
        problems = ""
        cov_only = False
        if not todo:
            plist = tb_gen.top_problems(path.read_text(), run.lay.tb, comps, cov)
            if not plist:
                return
            problems = "\n".join(f"- {p}" for p in plist)
            cov_only = all(p.startswith(coverage.PROBLEM) for p in plist)  # (a coverage model that changed: the sample calls only — a small fix)
        before = tb_gen.env_text(run.lay.tb) if path.is_file() else ""
        env_dirs = [path, run.lay.tb / tb_gen.ENV_DIR]  # (tb_top.sv and its component files: the environment writer creates them)
        # only change requests for tb_top (a monitor the simulation triage found wrong): a small session on that file, and the test cases stay unless
        # they use a task / signal / macro whose declaration changed (anything else rewrites tb_top from its inputs, and every test case after it)
        small = bool(before and "top" in run.by_unit and not problems and not (ctx.regenerate or run.general or saved != h))
        res = None
        if cov_only:
            ctx.emit("log", message="the coverage model changed: adding its sample calls to the environment …")
        elif small:
            ctx.emit("log", message="changing tb_top.sv for its change request(s) …")
            res = await self._ask(run, self._write_stage(run, "tb_top_change", tb_prompts.top_change_prompt(
                path=project.rel(path), requests=run.by_unit["top"], files={rel: f.read_text() for f, rel in self._env(run)}),
                None, write_dirs=env_dirs))
        else:
            ctx.emit("log", message="writing the environment: tb_top.sv" + (f" and {len(comps)} component file(s)" if comps else "") + " …")
            res = await self._ask(run, self._write_stage(run, "tb_top", tb_prompts.top_prompt(
                path=project.rel(path), top=run.top, params=run.params, spec_files=run.spec_files, answers=run.answers, settled=run.settled,
                feedback=[*run.general, *run.by_unit.get("top", [])], problems=problems, existing=path.is_file(), cases=selected,
                skills=run.skills, env=tb_prompts.dvspec_sections(project, ("environment", "components")), coverage=cov_api), None, write_dirs=env_dirs))
        if res is not None:
            run.llm_calls += 1
            run.asked["top"] = res.output.questions if res.output else []
        for attempt in range(ctx.cfg.tb.max_fix_attempts):
            probs = tb_gen.top_problems(path.read_text(), run.lay.tb, comps, cov) if path.is_file() else [f"{path.name} was not written"]
            if not probs:
                break
            ctx.emit("warning", message=f"tb_top: {len(probs)} problem(s); fixing …")
            if any("not written" in p for p in probs):  # (files to write: the writer's whole task again, with the DV spec's components)
                await self._ask(run, self._write_stage(run, "tb_top_fix", tb_prompts.top_prompt(
                    path=project.rel(path), top=run.top, params=run.params, spec_files=run.spec_files, answers=run.answers,
                    settled=run.settled, feedback=[*run.general, *run.by_unit.get("top", [])], problems="\n".join(f"- {p}" for p in probs),
                    existing=path.is_file(), cases=selected, skills=run.skills,
                    env=tb_prompts.dvspec_sections(project, ("environment", "components")), coverage=cov_api), None, write_dirs=env_dirs))
            else:  # (the whole environment: a sample call belongs in a monitor's file, a fault may sit in any component)
                cov_note = f"\n\nThe coverage API (code generates src/tb/{coverage.FILE}; never write covergroups yourself):\n{cov_api}" if cov else ""
                await self._ask(run, self._write_stage(run, "tb_top_fix", tb_prompts.fix_prompt(
                    label="tb_top", problems="\n".join(f"- {p}" for p in probs) + cov_note,
                    files={rel: f.read_text() for f, rel in self._env(run)} if path.is_file() else {project.rel(path): ""}), None, write_dirs=env_dirs))
            run.llm_calls += 1
        if not path.is_file() or tb_gen.top_problems(path.read_text(), run.lay.tb, comps, cov):
            raise StepFailed("tb_top.sv does not meet the framework contract: "
                             + "; ".join(tb_gen.top_problems(path.read_text() if path.is_file() else "", run.lay.tb, comps, cov)))
        run.meta["top_hash"] = h
        run.wrote.add("top")
        if before and not small and not (ctx.regenerate or run.general):
            # a rewrite because its inputs changed (a spec section, an answer): the test cases using a task / signal / macro whose declaration
            # changed are rewritten, not all of them (rv32iv: two spec sections changed → tb_top rewritten → all 68 test cases, ~$15)
            run.top_changed = tb_gen.interface_changes(before, tb_gen.env_text(run.lay.tb))
            ctx.emit("log", message="tb_top.sv rewritten: " + ("every test case is checked against it" if run.top_changed is None else
                                                               f"{len(run.top_changed)} declaration(s) changed, the test cases using them are rewritten"
                                                               if run.top_changed else "no task, signal or macro the test cases use changed: they stay"))
        if small:
            run.top_changed = tb_gen.interface_changes(before, tb_gen.env_text(run.lay.tb))
            ctx.emit("log", message="tb_top.sv changed: " + ("the test cases are checked against it" if run.top_changed is None else
                                                             f"{', '.join(sorted(run.top_changed))} changed, the test cases using them are rewritten"
                                                             if run.top_changed else "no task, signal or macro the test cases use changed: they stay"))

    def _top_touches(self, run: _Run, c: dict) -> bool:
        """tb_top was written in this run: is this test case affected? After a full rewrite every one is; after a change request for tb_top only,
        the ones that use a task, signal or macro whose declaration changed or went."""
        if "top" not in run.wrote:
            return False
        if run.top_changed is None:
            return True
        p = run.tc_path(c)
        return not p.is_file() or bool(run.top_changed & tb_gen.identifiers(p.read_text()))

    # -- test case files --------------------------------------------------------------------------------------

    def _tc_hash(self, run: _Run, c: dict, legacy: bool = False) -> str:
        answers = run.answers if legacy or run.hash_answers is None else run.hash_answers
        # (a field added to the plan later and still empty leaves the hash as it was: an old plan read again rewrites nothing)
        c = {k: v for k, v in c.items() if not (k in tb_plan.LATER_FIELDS and not v)}
        data = {"tc": c, "reqs": {r: run.reqs.get(r, "") for r in c["req_ids"]}, "params": run.params, "answers": answers}
        if c["tc_id"] in run.vectors:
            data["vectors"] = run.vectors[c["tc_id"]]
        return sha256_json(data)

    def _inputs_path(self, run: _Run) -> Path:
        return run.ctx.project.state_dir / "tb_inputs.json"

    def _tc_inputs(self, run: _Run, c: dict) -> dict:
        """What a test case was written from (kept per test in .q3tui/tb_inputs.json): the next run says what changed, and the test is updated,
        not written again."""
        c = {k: v for k, v in c.items() if not (k in tb_plan.LATER_FIELDS and not v) and k not in ("selected", "compile_status")}
        return {"tc": c, "reqs": {r: run.reqs.get(r, "") for r in c["req_ids"]}, "params": run.params, "answers": run.hash_answers or {}}

    def _tc_changes(self, run: _Run, c: dict, old: dict | None) -> list[str]:
        """What changed since the test was written, as lines for its update session (by code: the plan row, the requirements, the parameters,
        the answers, tb_top, your change requests, the framework checks)."""
        new = self._tc_inputs(run, c)
        out: list[str] = []
        if old is None:
            out.append("(what this test was written from is not recorded: check it against its plan row and change only what differs)")
        else:
            ot, nt = old.get("tc") or {}, new["tc"]
            for k in sorted(set(ot) | set(nt)):
                if k == "rows" and ot.get(k) != nt.get(k):
                    orow = {r.get("id"): r for r in ot.get("rows") or []}
                    nrow = {r.get("id"): r for r in nt.get("rows") or []}
                    for rid in [*orow, *[r for r in nrow if r not in orow]]:
                        a, b = orow.get(rid), nrow.get(rid)
                        if a == b:
                            continue
                        line = lambda r: f"{r.get('function', '')} / {r.get('kind', '')}: {r.get('stimulus', '')} ⇒ {r.get('expect', '')}"
                        out.append(f"case {rid}: " + ("new — " + line(b) if a is None else "removed (delete its TC_CASE)" if b is None
                                                      else f"was {line(a)}\n  now {line(b)}"))
                elif ot.get(k) != nt.get(k):
                    out.append(f"plan `{k}`: was {str(ot.get(k))[:600]}\n  now {str(nt.get(k))[:600]}")
            for r, t in new["reqs"].items():
                if (old.get("reqs") or {}).get(r) != t:
                    out.append(f"{r} text: was {(old.get('reqs') or {}).get(r, '(none)')}\n  now {t}")
            for k, v in new["params"].items():
                if (old.get("params") or {}).get(k) != v:
                    out.append(f"parameter {k}: was {(old.get('params') or {}).get(k)} now {v}")
            for k, v in new["answers"].items():
                if (old.get("answers") or {}).get(k) != v:
                    out.append(f"answer {k}: {v}")
        if self._top_touches(run, c):
            out.append("tb_top changed: " + (f"{', '.join(sorted(run.top_changed & tb_gen.identifiers(run.tc_path(c).read_text())))} — check how "
                                             "this test uses them" if run.top_changed else "it was rewritten; check the tasks, signals and macros this "
                                             "test uses against it"))
        out += [f"change request: {f}" for f in [*run.general, *run.by_unit.get(c["tc_id"], []), *run.by_unit.get(tb_plan.file_name(c), [])]]
        out += [f"framework check: {p}" for p in self._tc_problems(run, c)]
        return out

    def _tc_problems(self, run: _Run, c: dict, strict: bool = False) -> list[str]:
        p = run.tc_path(c)
        if not p.is_file() or not p.read_text().strip():
            return [f"{p.name} was not written"]
        text = p.read_text()
        out = [f"{p.name}: {q}" for q in tb_plan.source_problems(c, text, strict=strict, env=env_checkers(run.lay.tb))]
        env = set(tb_gen.top_interface(tb_gen.env_text(run.lay.tb)))
        foreign = tb_gen.foreign_helpers(p, run.lay.tb / "tests", env)
        if foreign:
            out.append(f"{p.name} uses helper(s) another test's file defines: "
                       + ", ".join(f"{n} ({f})" for n, f in sorted(foreign.items()))
                       + f" — a test file is built only while its test is selected: define what this test needs in its own file, named "
                       f"`{p.stem.split('_')[0]}_{p.stem.split('_')[1]}_<name>`, or use the environment's tasks")
        return out

    async def _write_cases(self, run: _Run, selected: list[dict]) -> None:
        import anyio

        ctx, project = run.ctx, run.ctx.project
        hashes = run.meta.setdefault("tcs", {})
        todo = []
        for c in selected:
            h = self._tc_hash(run, c)
            scoped = c["tc_id"] in run.by_unit or tb_plan.file_name(c) in run.by_unit
            if ctx.regenerate or run.general or scoped or not run.tc_path(c).is_file() or hashes.get(c["tc_id"]) not in (h, self._tc_hash(run, c, legacy=True)) or self._top_touches(run, c):
                todo.append((c, h))
        for c in selected:  # (a first line with another requirement list than the plan's: code writes it)
            p = run.tc_path(c)
            if p.is_file() and (fixed := tb_plan.fixed_header(c, p.read_text())) is not None:
                p.write_text(fixed)
                ctx.emit("log", message=f"{p.name}: first line set to the plan's requirements ({', '.join(c['req_ids'])})")
        # (a test case file that changed outside this step or fails the code checks is repaired too)
        for c in selected:
            if c not in [t[0] for t in todo] and self._tc_problems(run, c):
                todo.append((c, self._tc_hash(run, c)))
        if run.progress is not None:
            ids = {c["tc_id"] for c, _ in todo}
            run.progress.update({c["tc_id"]: "written" for c in selected if c["tc_id"] not in ids})
            run.publish()
        if not todo:
            return
        # Render complete, explicitly registered tables before scheduling any writers.
        # Review the result as usual. Never let a stale recipe override feedback.
        rendered = []
        if run.vectors:
            from .vectors import render

            for c, h in todo:
                tid = c["tc_id"]
                if tid not in run.vectors or run.general or tid in run.by_unit or tb_plan.file_name(c) in run.by_unit:
                    continue
                try:
                    text = render(c, run.vectors[tid])
                except ValueError as exc:
                    raise StepFailed(f"{tid}: {exc}") from exc
                target = run.tc_path(c)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
                rendered.append((c, h))
            todo = [item for item in todo if item not in rendered]
        # a test whose file exists is updated, never written again: a small session with what changed and the file (rv32iv: a decision that
        # changed two requirements' text sent 16 tests back to full writers, ~$1.30 a group); only a new test or --regenerate gets a writer
        inputs_file = self._inputs_path(run)
        inputs = read_json(inputs_file, default={}) or {}
        upd = {c["tc_id"]: self._tc_changes(run, c, inputs.get(c["tc_id"])) for c, _ in todo
               if run.tc_path(c).is_file() and run.tc_path(c).read_text().strip() and not ctx.regenerate}
        size = max(1, ctx.cfg.tb.tests_per_agent)
        # one writer per group of the plan (its tests share a setup and the spec sections they read), split when it has more than `size`
        by_plan: dict[tuple[str, bool], list[tuple[dict, str]]] = {}
        for t in todo:
            by_plan.setdefault((t[0].get("group") or "", t[0]["tc_id"] in upd), []).append(t)
        groups = [g[i:i + size] for g in by_plan.values() for i in range(0, len(g), size)]
        limiter = anyio.CapacityLimiter(max(1, ctx.cfg.tb.parallel))
        top_path = project.rel(run.tb_path("tb_top.sv"))
        top_file = run.tb_path("tb_top.sv")
        env = self._env(run)  # (tb_top.sv and its component files)
        # what tb_top offers, by code (topapi): every writer and reviewer read all of it (rv32iv: 82k characters each)
        run.top_api = topapi.section_files(env) if top_file.is_file() else ""
        # what the writers need, by code (flows/dv/plain/context.py): rv32iv's writers fetched it themselves, 9 spec reads and 4 of tb_top in one
        run.common = self._common(run, env) if top_file.is_file() else tc_context.Bundle()
        req_meta = {r["req_id"]: r for r in run.spec.get("requirements", []) if r.get("req_id")}

        def mark(cs: list[dict], state: str) -> None:
            if run.progress is not None:
                run.progress.update({c["tc_id"]: state for c in cs})
                run.publish()

        def keep(group: list[tuple[dict, str]]) -> None:
            for c, h in group:
                if not self._tc_problems(run, c):
                    hashes[c["tc_id"]] = h
                    inputs[c["tc_id"]] = self._tc_inputs(run, c)
                run.wrote.add(c["tc_id"])
            inputs_file.parent.mkdir(parents=True, exist_ok=True)
            write_json(inputs_file, inputs)

        async def update(k: int, group: list[tuple[dict, str]]) -> None:
            async with limiter:
                cs = [c for c, _ in group]
                mark(cs, "updating")
                paths = {c["tc_id"]: project.rel(run.tc_path(c)) for c in cs}
                before = {c["tc_id"]: run.tc_path(c).read_text() for c in cs}
                ctx.emit("log", message=f"updating {', '.join(paths)} for what changed …")
                res = await self._ask(run, self._write_stage(run, f"tb_upd_g{k + 1}", tb_prompts.update_prompt(
                    cases=cs, paths=paths, reqs=run.reqs, changes={c["tc_id"]: upd[c["tc_id"]] for c in cs}, files=before, top_path=top_path,
                    spec_files=run.spec_files, skills=run.skills), [run.tc_path(c) for c in cs], context_lines={}))
                run.llm_calls += 1
                session = res.session_id
                run.asked[f"upd_g{k + 1}"] = res.output.questions if res.output else []
                session = await self._fix_checks(run, k, cs, session, {})
                changed = [c for c in cs if run.tc_path(c).read_text() != before[c["tc_id"]]]
                if changed:
                    mark(changed, "reviewing")
                    await self._review(run, k, changed, paths, top_path, session, {})
                keep(group)
                mark(cs, "written")

        async def one(k: int, group: list[tuple[dict, str]]) -> None:
            if group[0][0]["tc_id"] in upd:
                return await update(k, group)
            async with limiter:
                cs = [c for c, _ in group]
                mark(cs, "writing")
                paths = {c["tc_id"]: project.rel(run.tc_path(c)) for c in cs}
                fb = [*run.general] + [f for c in cs for f in run.by_unit.get(c["tc_id"], []) + run.by_unit.get(tb_plan.file_name(c), [])]
                bundle = tc_context.build(cases=cs, req_meta=req_meta, spec_files=[(project.root / f, f) for f in run.spec_files],
                                          top=env if top_file.is_file() else None, example=None,
                                          skip=set(run.common.sections))
                lines = {p: list(v) for p, v in run.common.lines.items()}
                for p, v in bundle.lines.items():
                    lines.setdefault(p, []).extend(v)
                ctx.emit("log", message=f"writing {', '.join(c['tc_id'] for c in cs)} …"
                                        + (f" (given: §{', §'.join(s for s in bundle.sections if s[0].isdigit())})" if bundle.sections else ""))
                res = await self._ask(run, self._write_stage(run, f"tb_g{k + 1}", tb_prompts.group_prompt(
                    cases=cs, paths=paths, reqs=run.reqs, params=run.params, spec_files=run.spec_files, top_path=top_path,
                    answers=run.answers, settled=run.settled, feedback=fb, problems="",
                    existing={c["tc_id"] for c in cs if run.tc_path(c).is_file()}, skills=run.skills, top_api=run.top_api,
                    shared=run.common.text, context=bundle.text, cached=True, compact=ctx.cfg.tb.economy),
                    [run.tc_path(c) for c in cs], context_lines=lines,
                    shared=tb_prompts.writer_shared(top_api=run.top_api, shared=run.common.text, params=run.params, skills=run.skills)))
                run.llm_calls += 1
                session = res.session_id  # (the fixes and the review go on in this session: the spec, tb_top and the files are in its context)
                run.asked[f"g{k + 1}"] = res.output.questions if res.output else []
                session = await self._fix_checks(run, k, cs, session, lines, strict=True)  # (a new test: its FM tags say what a bug shows)
                mark(cs, "reviewing")
                await self._review(run, k, cs, paths, top_path, session, lines)
                keep(group)
                mark(cs, "written")

        for offset in range(0, len(rendered), size):
            batch = rendered[offset:offset + size]
            cs = [c for c, _ in batch]
            for c in cs:
                if issues := self._tc_problems(run, c, strict=True):
                    raise StepFailed("\n".join(issues))
            mark(cs, "reviewing")
            await self._review(run, len(groups) + offset // size, cs,
                               {c["tc_id"]: project.rel(run.tc_path(c)) for c in cs}, top_path)
            keep(batch)
            mark(cs, "written")
        async with anyio.create_task_group() as tg:
            for k, g in enumerate(groups):
                tg.start_soon(one, k, g)
        left = {c["tc_id"]: self._tc_problems(run, c) for c in selected}
        left = {k: v for k, v in left.items() if v}
        if left:
            raise StepFailed("test case files fail the framework checks after the fix rounds:\n" + "\n".join(
                f"- {k}: {'; '.join(v)}" for k, v in left.items()))

    async def _fix_checks(self, run: _Run, k: int, cs: list[dict], session: str | None, lines: dict, label: str = "",
                          strict: bool = False) -> str | None:
        """The framework checks (code) on the test files; what fails goes back to the session that wrote them. The session id after it."""
        ctx, project = run.ctx, run.ctx.project
        for _ in range(ctx.cfg.tb.max_fix_attempts):
            bad = {c["tc_id"]: self._tc_problems(run, c, strict=strict) for c in cs}
            bad = {k2: v for k2, v in bad.items() if v}
            if not bad:
                break
            ctx.emit("warning", message=f"{', '.join(bad)}: {sum(map(len, bad.values()))} problem(s); fixing …")
            files = {project.rel(run.tc_path(c)): run.tc_path(c).read_text() if run.tc_path(c).is_file() else "" for c in cs if c["tc_id"] in bad}
            fixed = await self._ask(run, self._write_stage(run, f"tb_fix_g{k + 1}{label}", tb_prompts.fix_prompt(
                label=", ".join(bad), problems="\n".join(f"- {p}" for v in bad.values() for p in v), files=files, resumed=bool(session)),
                [run.tc_path(c) for c in cs if c["tc_id"] in bad], context_lines=lines, resume=session))
            session = fixed.session_id or session
            run.llm_calls += 1
        return session

    async def _review(self, run: _Run, k: int, cs: list[dict], paths: dict[str, str], top_path: str, session: str | None = None,
                      lines: dict | None = None) -> None:
        """A read-only reviewer reads the test cases just written against the tc-quality skill (fresh; in team mode a turn of the writer's
        session). It says per finding whether a bug passes the test as written (`TcFinding.bug_passes`): code makes those `must` (rv32iv:
        "cannot catch FM9" came back as a `should` and was never fixed), and who fixes it (`owner`):
        - `test`: a fix session, musts first; the first round also gets the `should` ones;
        - `plan` (the plan row itself is wrong or short): not a tb fix that cannot solve it — a streamed plan gets the test sent back with the
          finding as its comment (schemas/test_rework.json: the planner reworks that test only); otherwise it is recorded and warned about;
        - `spec_open` (the test checks what the spec leaves open): a question (spec_gap), and the fix drops or loosens that check.
        After a fix the review only verifies (`review_verify_prompt`): the findings sent, and the lines the fix changed — not a new search of
        the whole test (rv32iv: the second full review found 56 new musts that no round was left to fix). `tb.review_rounds` fix rounds.
        What is left is recorded per test case (`quality_findings` in selected_testplan.json) and warned about: the test still runs."""
        import difflib

        from q3tui.steps.common import Question

        ctx, project = run.ctx, run.ctx.project
        if not ctx.cfg.team.enabled:  # (team mode only: the review and its fixes go on in the writer's session; else a fresh reviewer, fresh fixes)
            session, lines = None, None
        store = run.meta.setdefault("review", {})
        rounds = ctx.cfg.tb.review_rounds
        if rounds <= 0:
            return
        todo = [c for c in cs if not self._tc_problems(run, c)]  # (a file that still fails the framework checks is not worth a review)
        findings: dict[str, list[dict]] = {}  # tc_id -> the latest review's findings on it
        send: list[dict] = []
        before: dict[str, str] = {}
        to_plan: dict[str, list[dict]] = {}
        for r in range(rounds + 1):
            if not todo:
                break
            ids = [c["tc_id"] for c in todo]
            if r == 0:
                prompt = (tb_prompts.review_resumed_prompt(ids=ids, paths={i: paths[i] for i in ids}) if session else tb_prompts.review_prompt(
                    cases=todo, paths={i: paths[i] for i in ids}, reqs=run.reqs, spec_files=run.spec_files, top_path=top_path,
                    skills=run.skills, top_api=run.top_api))
            else:
                diffs = {c["tc_id"]: "\n".join(list(difflib.unified_diff(before[c["tc_id"]].splitlines(), run.tc_path(c).read_text().splitlines(),
                                                                         lineterm="", n=2))[2:]) for c in todo}
                prompt = tb_prompts.review_verify_prompt(findings=[f for f in send if f["tc_id"] in ids], diffs=diffs, paths={i: paths[i] for i in ids})
            if session:  # (the writer's own session: what it read and wrote is in its context, read again from the prompt cache)
                res = await self._ask(run, self._write_stage(run, f"tb_qa_g{k + 1}" + (f"_{r + 1}" if r else ""), prompt, [],
                                                      context_lines=lines, resume=session, output_model=TcReview))
                session = res.session_id or session
            else:
                res = await ctx.llm(self._review_stage(run, f"tb_review_g{k + 1}" + (f"_{r + 1}" if r else ""), prompt))
            run.llm_calls += 1
            if res.output is None:
                raise StepFailed(f"testbench review returned no structured result for {', '.join(ids)}")
            if res.output and res.output.questions:
                run.asked[f"review_g{k + 1}" + (f"_{r + 1}" if r else "")] = list(res.output.questions)
            for c in todo:
                findings[c["tc_id"]] = [{**f.model_dump(), "severity": f.severity} for f in (res.output.findings if res.output else [])
                                        if f.tc_id == c["tc_id"]]
            mine = [f for c in todo for f in findings[c["tc_id"]]]
            for f in mine:
                if f.get("owner") == "plan":
                    to_plan.setdefault(f["tc_id"], []).append(f)
            if r == 0 and (open_ := [f for f in mine if f.get("owner") == "spec_open"]):
                run.asked.setdefault(f"review_g{k + 1}", []).extend(Question(
                    id="", question=f"{f['tc_id']}: {f['problem']}", blocking=False, kind="spec_gap",
                    default_assumption="the test does not check this point until the spec defines it") for f in open_)
            fixable = [f for f in mine if f.get("owner") != "plan"]
            must = [f for f in fixable if f["severity"] == "must"]
            should = [f for f in fixable if f["severity"] != "must"] if r == 0 else []
            if not (must or should) or r == rounds:
                break
            send = must + should
            bad = {f["tc_id"] for f in send}
            todo = [c for c in todo if c["tc_id"] in bad]  # (the next review verifies the fixed ones only; the others' findings stay)
            before = {c["tc_id"]: run.tc_path(c).read_text() for c in todo}
            ctx.emit("warning", message=f"review: {len(must)} must / {len(should)} should test-quality finding(s) in {', '.join(sorted(bad))}; fixing …")
            fixed = await self._ask(run, self._write_stage(run, f"tb_fix_g{k + 1}_q{r + 1}", tb_prompts.fix_prompt(
                label=", ".join(sorted(bad)), problems=tb_prompts.review_fix_problems(send),
                files={project.rel(run.tc_path(c)): run.tc_path(c).read_text() for c in todo}, resumed=bool(session)),
                [run.tc_path(c) for c in todo], context_lines=lines, resume=session))
            run.llm_calls += 1
            after = await self._fix_checks(run, k, todo, (fixed.session_id or session) if session else None, lines, f"_q{r + 1}")
            session = after if session else None  # (outside team mode the next review is a fresh one again)
            todo = [c for c in todo if not self._tc_problems(run, c)]
        for tid in findings:
            store.pop(tid, None)  # replace only reviews that actually completed
        flat = [f for fs in findings.values() for f in fs]
        for fs in to_plan.values():
            flat.extend(f for f in fs if f not in flat)
        for f in flat:
            store.setdefault(f["tc_id"], []).append({k2: f.get(k2, "") for k2 in ("rule", "severity", "problem", "bug", "fix", "owner")})
        if to_plan:
            self._hand_to_plan(run, cs, to_plan)
        left = [f for f in flat if f["severity"] == "must" and f.get("owner") != "plan"]
        if left:
            ctx.emit("warning", message=f"review: {len(left)} test-quality finding(s) left after {rounds} fix round(s): "
                                        + "; ".join(f"{f['tc_id']}: {f['problem'][:120]}" for f in left[:5]))

    def _hand_to_plan(self, run: _Run, cs: list[dict], to_plan: dict[str, list[dict]]) -> None:
        """Findings about the plan row itself go back to the plan: a streamed plan gets each test sent back with them as its comment (the
        planner reworks that test only, and you see it again) — never a change request for the whole plan (that replans everything). Once per
        test: a reworked test the review finds something new in stays in, its findings recorded (rv32iv: two passing tests were sent back in
        two runs in a row, each time for another point, and signoff waits for every planned test)."""
        ctx, project = run.ctx, run.ctx.project
        text = {tc: "From the test review: " + " ".join(f"{f['problem']}" + (f" → {f['fix']}" if f.get("fix") else "") for f in fs)
                for tc, fs in to_plan.items()}
        if ctx.cfg.tb.stream:
            from q3tui.flows.dv.plain import review as tc_review

            entries = tc_review.load(project)
            kept = {tc for tc in text if tc_review.review_returns(entries.get(tc))}
            if kept:
                ctx.emit("warning", message=f"review: the plan row of {', '.join(sorted(kept))} was already reworked once for the review — kept as "
                                            "it is, the new finding(s) are in the report (send-back-test sends it to the planner again)")
            text = {tc: t for tc, t in text.items() if tc not in kept}
            for c in cs:
                if c["tc_id"] in text:
                    tc_review.decide(project, [c], "sent_back", text[c["tc_id"]][:2000], by=tc_review.BY_REVIEW)
            if text:
                ctx.emit("warning", message=f"review: the plan row of {', '.join(sorted(text))} is wrong or short — sent back to the test plan "
                                        "(testplan → Tests shows the reason; the planner reworks only those)")
        else:
            ctx.emit("warning", message="review: plan rows to change (not a test-file fix): "
                                        + "; ".join(f"{tc}: {t[21:160]}" for tc, t in text.items()))

    # -- compile check --------------------------------------------------------------------------------------------

    @staticmethod
    def _tb_file(lay, file: str | None) -> str | None:
        """The testbench file a diagnostic names, relative to src/tb (`tests/tc_001_x.sv`, `tb_top.sv`, `env/host.svh`); None for the RTL or
        an unknown file. rv32iv: an error in env/ctrl_driver.svh was taken for the RTL's, never fixed, and no batch could be simulated."""
        if not file:
            return None
        p = Path(file)
        try:
            rel = p.resolve().relative_to(lay.tb.resolve())
            return rel.as_posix() if (lay.tb / rel).is_file() else None
        except (ValueError, OSError):
            pass
        for sub in ("tests", tb_gen.ENV_DIR, ""):  # (a diagnostic with a bare name)
            if (lay.tb / sub / p.name).is_file():
                return (Path(sub) / p.name).as_posix() if sub else p.name
        return None

    def _compile(self, run: _Run, selected: list[dict]):
        return compile_simv(run.tools, run.ctx.project, run.lay, selected)

    async def _compile_loop(self, run: _Run, selected: list[dict]) -> dict:
        import anyio

        from q3tui.eda.tools import binary_of

        ctx, project, lay = run.ctx, run.ctx.project, run.lay
        if not tb_gen.rtl_files(project.root, lay.rtl):
            ctx.emit("warning", message="no RTL yet (src/rtl): the testbench compile check is skipped")
            tb_gen.filelists(project.root, lay.tb, lay.rtl, lay.sim / "tb", selected)
            self._run_script(run, selected)
            return {"tool": binary_of(run.tools.roles["sim"]), "status": "skipped", "error_count": 0, "errors": [], "by_file": {},
                    "note": "no RTL to compile against"}
        from q3tui.flows.dv.plain import coverage

        generated = {"tb_common.svh", coverage.FILE, "tb_tests.svh", "tb_run.svh"}  # (code's files: an LLM fix would be overwritten next run)
        by_file: dict[str, list[str]] = {}
        external: list[str] = []
        errors: list = []
        gen_errors: dict[str, list[str]] = {}
        res = None
        # the budget is per file: a compiler stops at the first syntax error, so each round shows the next broken file (rv32iv: tc_012, tc_018,
        # tc_018 again took the 3 rounds; tc_040 — and tc_063 / tc_064, never shown — were left for a question to the user)
        tries: dict[str, int] = {}
        for _ in range(ctx.cfg.tb.max_fix_attempts * max(1, len(selected)) + 1):
            res = await anyio.to_thread.run_sync(lambda: self._compile(run, selected))
            errors = [d for d in res.diagnostics if d.severity == "error"]
            by_file, external, gen_errors = {}, [], {}
            if res.ok and not errors:
                break
            for d in errors:
                msg = f"{d.code}{f' line {d.line}' if d.line else ''}: {d.message}"
                own = self._tb_file(lay, d.file)
                if own is not None and Path(own).name in generated:
                    gen_errors.setdefault(Path(own).name, []).append(msg)
                    external.append(f"{own} (generated by code): {msg}")
                elif own is not None:
                    by_file.setdefault(own, []).append(msg)  # a testbench file (a test, tb_top, a component): ours to fix
                else:
                    name = Path(d.file).name if d.file else ""
                    external.append(f"{name}: {msg}" if name else msg)  # RTL or unknown: not ours
            if not errors:
                external.append(f"the compile failed (rc={res.returncode}) without a diagnostic; see {project.rel(Path(res.log_path))}")
            by_file_left = {k: v for k, v in by_file.items() if tries.get(k, 0) < ctx.cfg.tb.max_fix_attempts}
            if not by_file_left:
                break
            for k in by_file_left:
                tries[k] = tries.get(k, 0) + 1
            ctx.emit("warning", message=f"compile: {sum(map(len, by_file_left.values()))} error(s) in {', '.join(by_file_left)}; fixing …")
            limiter = anyio.CapacityLimiter(max(1, ctx.cfg.tb.parallel))

            async def fix(path: Path, msgs: list[str]):
                async with limiter:
                    await self._ask(run, self._write_stage(run, f"tb_fix_{path.stem}", tb_prompts.fix_prompt(
                        label=path.name, problems="\n".join(f"- {m}" for m in msgs), files={project.rel(path): path.read_text()}), [path]))
                    run.llm_calls += 1
                    run.wrote.add(path.stem)

            async with anyio.create_task_group() as tg:
                for name, msgs in by_file_left.items():
                    tg.start_soon(fix, lay.tb / name, msgs)
        if gen_errors:
            self._generated_broken(run, gen_errors)
        self._run_script(run, selected)
        passed = res is not None and res.ok and not errors
        return {"tool": binary_of(run.tools.roles["sim"]), "status": "pass" if passed else "fail", "error_count": len(errors),
                "errors": [f"{d.file}:{d.line}: {d.message}" if d.file else d.message for d in errors[:10]],
                "by_file": by_file, "external": external}

    def _generated_broken(self, run: _Run, errs: dict[str, list[str]]) -> None:
        """A code-generated file does not compile: never an LLM's fix (the next run writes it again). The coverage file comes from the DV spec's
        coverage model: the errors go there (`[dvspec:coverage]`); the framework's own files are Q3TUI's bug — reported."""
        from q3tui.flows.dv.plain import coverage
        from q3tui.steps.common import scoped

        ctx = run.ctx
        engine = ctx.engine
        cov = errs.pop(coverage.FILE, None)
        dv = next((s for s in engine.pipeline_steps if s.kind == "dv_spec"), None)
        if cov and dv is not None:
            engine.request_change(dv.name, scoped(dv.name, "coverage", "the covergroups generated from the coverage model do not compile (src/tb/"
                                                  f"{coverage.FILE}): " + "; ".join(cov[:6]) + " — change the model so they do (names, values, widths)"))
            ctx.emit("warning", message=f"compile: src/tb/{coverage.FILE} (generated from the coverage model) does not compile — sent to the DV spec: "
                                        f"{cov[0]}")
        elif cov:
            ctx.emit("warning", message=f"compile: src/tb/{coverage.FILE} does not compile: {cov[0]} (set tb.coverage: false to build without it)")
        for name, msgs in errs.items():
            ctx.emit("warning", message=f"compile: {name} is generated by Q3TUI and does not compile — a Q3TUI bug: {msgs[0]}")

    def _run_script(self, run: _Run, selected: list[dict]) -> None:
        from q3tui.eda.tools import render

        lay, project = run.lay, run.ctx.project
        try:
            absf = lay.sim / "tb" / "filelist_tb_abs.f"
            variables = {"filelist": absf, "top": "tb_top", "files": [], "incdirs": [f"+incdir+{lay.tb.resolve()}"], "workdir": lay.sim / "tb",
                         "project": project.root}
            import shlex

            def cmd(role: str, **more) -> str | None:
                r = run.tools.roles.get(role)
                return shlex.join(render(r, {**variables, **more})) if r else None

            runs = [cmd("run", tc=c["tc_id"]) for c in selected] if "run" in run.tools.roles else []
            (lay.tb / "run.sh").write_text(tb_gen.run_script(cmd("sim"), [c for c in runs if c]))
        except Exception:  # noqa: BLE001 - a convenience file: never fails the step
            pass

    # -- outputs -----------------------------------------------------------------------------------------------------

    def _write_plan_file(self, run: _Run, cases: list[dict], selected: list[dict], cov: dict, compile_info: dict, params: dict) -> None:
        project, ids = run.ctx.project, {c["tc_id"] for c in selected}
        bad_files = set(compile_info.get("by_file") or {})
        tcs = []
        for c in cases:
            sel = c["tc_id"] in ids
            fname = tb_plan.file_name(c)
            if c["tc_id"] in run.waiting:  # (approved, for the next batch)
                tcs.append({"tc_id": c["tc_id"], "name": c["name"], "title": c["name"], "description": c.get("description", ""),
                            "req_ids": c["req_ids"], "selected": False, "conditional_param": c.get("conditional_param"),
                            "failure_modes": c.get("failure_modes") or [], "observe": c.get("observe") or "",
                            "test_type": c.get("test_type") or "directed", "functions": c.get("functions") or [], "compile_status": "queued"})
                continue
            tcs.append({
                "tc_id": c["tc_id"], "name": c["name"], "title": c["name"], "description": c.get("description", ""),
                "req_ids": c["req_ids"], "selected": sel, "conditional_param": c.get("conditional_param"),
                "failure_modes": c.get("failure_modes") or [], "observe": c.get("observe") or "",
                "test_type": c.get("test_type") or "directed", "functions": c.get("functions") or [],
                **({"quality_findings": run.meta["review"][c["tc_id"]]} if sel and (run.meta.get("review") or {}).get(c["tc_id"]) else {}),
                **({"file": project.rel(run.tc_path(c))} if sel else {}),
                "compile_status": ("not approved" if c["tc_id"] in run.unapproved else "not selected" if not sel else (run.progress or {}).get(c["tc_id"], "queued")
                                   if compile_info["status"] == "writing" else "fail" if fname in bad_files else
                                   "skipped" if compile_info["status"] == "skipped" else "pass" if compile_info["status"] == "pass" else "fail")})
        old = artifacts.read(project, "selected_testplan.json") or {}
        md = {"ip_name": (run.spec.get("metadata") or {}).get("ip_name") or run.top or "", "phase": 4,
              "gate_4_approved": False, "gate_4_at": None}
        if run.ctx.engine.state.gates.get(self.name) and run.ctx.engine.state.gates[self.name].status == "approved" and not run.wrote:
            md.update({k: v for k, v in (old.get("metadata") or {}).items() if k.startswith("gate_4")})  # unchanged: the approval stays
        if compile_info["status"] == "writing":
            md["writing"] = True  # (part-way: the test cases are being written, nothing compiled yet)
        data = {"metadata": md, "test_cases": tcs,
                "coverage": cov,
                "compile_check": {"tool": compile_info["tool"], "status": compile_info["status"], "error_count": compile_info["error_count"]},
                "result_format": tb_gen.RESULT_FORMAT, "filelist": project.rel(run.lay.tb / "filelist.f")}
        artifacts.write(project, "selected_testplan.json", data)

    def _code_questions(self, run: _Run, cov: dict, compile_info: dict) -> list[Question]:
        out = []
        answers = run.answers
        q_raw = read_json(self._q_paths(run.ctx.engine)[0], default=[]) or []
        if compile_info["status"] == "fail":
            where = compile_info.get("errors", [])[:3] + compile_info.get("external", [])[:3]
            if compile_info.get("external"):  # an error in the RTL or a tool problem: which side is wrong is a question
                out.append(Question(id="", question="The testbench does not compile against the RTL (after the fix rounds): "
                                    + " | ".join(where) + ". Which side is wrong — the testbench (spec reading) or the RTL (port / interface names)?",
                                    blocking=True, default_assumption="Regenerate the testbench from the spec once the RTL interface is checked",
                                    kind="design_choice"))
            else:  # only testbench files: never the RTL's fault (a syntax error in a test case file)
                out.append(Question(id="", question="Test case file(s) still do not compile after the fix rounds (a testbench error, not the RTL): "
                                    + " | ".join(where) + ". Run tb again (it fixes them first), or change the file(s) by hand?",
                                    blocking=True, default_assumption="Run tb again: the files that do not compile are fixed first",
                                    kind="design_choice"))
        return out

    def _write_questions(self, run: _Run, q_json: Path, answers_path: Path, q_md: Path, code_questions: list[Question]) -> None:
        ctx, engine = run.ctx, run.ctx.engine
        prev_raw = read_json(q_json, default=[]) or []
        rerun = set(run.asked) | {"code"}
        kept = [q for q in prev_raw if (q.get("unit") or "") not in rerun and q.get("code") is None]
        new: list[tuple[str, Question, dict]] = []
        for unit, qs in run.asked.items():
            keep_testbench_choices(qs, ctx.emit)
            fresh, dropped = drop_settled(qs, engine.settled_questions(self.name))
            new += [(unit, q, {}) for q in fresh]
            if dropped:
                ctx.emit("log", message=f"{unit}: dropped question(s) already settled: " + ", ".join(sid for _, sid in dropped))
        for q in code_questions:
            new.append(("code", q, {"code": "compile"}))
        # code questions keep their answered history: earlier answered ones stay as they are
        old_code = [q for q in prev_raw if q.get("code") and q["id"] in run.answers]
        ided = assign_question_ids([q for _, q, _ in new], [Question.model_validate(q) for q in prev_raw], "Q-TB")
        kept_ids = {q["id"] for q in kept} | {q["id"] for q in old_code}
        entries = kept + [q for q in old_code if q["id"] not in {n.id for n in ided}] + [
            {**q.model_dump(), "unit": unit if unit != "code" else "", **extra} for (unit, _, extra), q in zip(new, ided) if q.id not in kept_ids]
        q_json.parent.mkdir(parents=True, exist_ok=True)
        write_json(q_json, entries)
        answers = load_answers(answers_path)
        qs = [Question.model_validate(q) for q in entries]
        if qs:
            q_md.write_text(render_questions(qs, answers, f"Open questions — {self.title}", engine.state.accepted_defaults.get(self.name, {})))
        open_q = [q for q in qs if q.id not in answers]
        ctx.emit("questions", count=len(open_q), blocking=sum(q.blocking for q in open_q))


def compile_simv(tools, project, lay, selected: list[dict]):
    """Compile the testbench with the RTL (the tool role `sim`) into build/sim/tb; when it compiled, the sources it was built from are stamped
    (`tb_gen.write_stamp`): `simulate` compiles again when they changed since (an RTL changed by a flow, or by hand)."""
    from q3tui.eda.tools import check_broken, run_role

    work = lay.sim / "tb"
    fl, absf, files = tb_gen.filelists(project.root, lay.tb, lay.rtl, work, selected)
    res = run_role(tools, "sim", work, {"filelist": absf, "top": "tb_top", "files": [str(f) for f in files],
                                        "incdirs": [f"+incdir+{lay.tb.resolve()}"], "workdir": work, "project": project.root},
                   log_name="compile.log")
    check_broken(res, "sim")
    if res.ok and not res.errors:
        tb_gen.write_stamp(work, tb_gen.sources_hash(project.root, lay.tb, lay.rtl), tools.roles["sim"].cmd)
    return res
