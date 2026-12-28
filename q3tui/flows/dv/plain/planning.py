"""dv step `testplan`: spec + structured spec + final config → schemas/test_plan.json (the test cases, each with the REQs it checks).

The plan of the plain SystemVerilog testbench, as a step of its own so it can be reviewed (gate: human) before the testbench is written and so a
changed plan reaches `tb` as a changed input (only the test cases that changed are rewritten). The UVM testbench (`testbench: uvm`) plans its tests in the verification contract instead.

Independence as for `tb`: the stage sees the spec, the requirements and the configuration only (deny_dirs on the RTL and the SVA).
Code: numbering and names of the test cases, unknown REQ ids dropped, conditional test cases by parameter, REQ coverage (an uncovered REQ is asked
for again, then becomes a blocking question). The LLM only plans. Changes propagate as updates: the plan is made again when a requirement, a
parameter, an answer or a change request changed, and the previous plan goes in with the list of what changed.
"""

from __future__ import annotations

from pathlib import Path

from q3tui.core.project import read_json, sha256_json, write_json
from q3tui.flows.dv.plain import plan as tb_plan
from q3tui.flows.dv.plain.economy import ShortPlan
from q3tui.flows.dv.plain import task as tb_prompts
from q3tui.flows.dv.plain.plan import QuestionSweep, TbGroupPlan, TbMatrix, TbPlan, TbPlanPatch
from q3tui.flows.dv.plain.specqa import QA_ROUNDS, SpecReview  # noqa: F401 - QA_ROUNDS: re-exported
from q3tui.flows.spec.lib import artifacts
from q3tui.flows.spec.lib.base import VlsitStep
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepFailed
from q3tui.steps.common import (Question, QuestionOption, assign_question_ids, drop_settled, keep_testbench_choices, load_answers, render_questions, settled_block,
                                split_feedback, testbench_kind_for)

PLAN = "test_plan.json"
GAP_CELLS = 60  # the most missing matrix cells one group call is asked for (more: several calls in parallel)
COV_EXCLUDE = "Leave them out of the coverage"


def cov_question(bins: list[str], reason: str) -> str:
    """The text of a `cov_unreachable` question (bins as `<group>.<item> <bin>`)."""
    return (f"Functional coverage of group {bins[0].split('.', 1)[0]}: the planner says no test can reach {', '.join(bins[:12])}"
            f"{' …' if len(bins) > 12 else ''} through the DUT's ports — {reason} Leave them out of the coverage?")


def left_out(q: dict, answer: str) -> list[str]:
    """The bins of a `cov_unreachable` question its answer leaves out of the coverage: all of them, or — "Leave them out of the coverage except
    *,five; x_len_kind max,*" — all but those a pattern names (`<item> <bin>` or the bin alone, `;` between patterns)."""
    from fnmatch import fnmatchcase

    answer = " ".join((answer or "").split())
    if not answer.startswith(COV_EXCLUDE):
        return []
    rest = answer[len(COV_EXCLUDE):].lstrip(" ,:.")
    pats = [p.strip(" .") for p in rest[len("except"):].lstrip(" :").split(";") if p.strip(" .")] if rest.lower().startswith("except") else []

    def named(b: str) -> bool:
        item = b.split(".", 1)[-1]
        return any(fnmatchcase(x, p) for p in pats for x in (b, item, item.rsplit(" ", 1)[-1]))
    return [b for b in q.get("bins") or [] if not named(b)]


def tidy_cov_questions(entries: list[dict], answers: dict, hit: set[str]) -> list[dict]:
    """Each question once, and each coverage bin in one `cov_unreachable` question: an open one loses the bins a test hit (they can be reached) and
    the ones another question has (answered ones first); one with no bin left goes. (rv32iv: 65 bins asked two or three times, four answered questions
    32 times each in the file.)"""
    entries = list({q["id"]: q for q in reversed(entries)}.values())[::-1]
    seen = {b for q in entries if q.get("code") == "cov_unreachable" and q["id"] in answers for b in q.get("bins") or []}
    out = []
    for q in entries:
        if q.get("code") == "cov_unreachable" and q["id"] not in answers:
            bins = [b for b in q.get("bins") or [] if b not in hit and b not in seen]
            seen |= set(bins)
            if not bins:
                continue
            if bins != q["bins"]:
                q = {**q, "bins": bins, "question": cov_question(bins, q.get("reason", ""))}
        out.append(q)
    return out


DV_SPEC = "dv_spec.json"  # the DV spec's data (step kind `dv_spec`): the review of the spec and the test plan groups are its own


def dvspec_step(engine):
    """The flow's DV spec step before the test plan (kind `dv_spec`), or None."""
    return next((s for s in engine.pipeline_steps if getattr(s, "kind", "") == "dv_spec"), None)


def dvspec_data(engine) -> dict | None:
    """The DV spec's data when the flow has one and it is written (groups, inventory, excluded, sections), else None."""
    if dvspec_step(engine) is None:
        return None
    d = artifacts.read(engine.project, DV_SPEC)
    return d if isinstance(d, dict) and d.get("groups") else None


class PlainPlan(SpecReview, VlsitStep):
    name = "testplan"
    title = "Test plan"
    deps = ("config",)
    artifact = PLAN
    gate_fields = {"gate_testplan_approved": True, "gate_testplan_at": ""}

    # -- files -------------------------------------------------------------------------------------

    def inputs(self, engine) -> list[Path]:
        from q3tui.flows.dv.plain import review as tc_review

        p = engine.project
        rework = tc_review.rework_path(p)  # (streaming: a test you sent back or dropped after the plan ended is reworked on the next run)
        return [*p.spec_documents(), artifacts.path(p, "structured_spec.json"), artifacts.path(p, "final_config.json"), self._q_paths(engine)[1],
                *([rework] if p.cfg.tb.stream and rework.is_file() else []),
                *([artifacts.path(p, DV_SPEC)] if dvspec_step(engine) is not None else [])]

    def qa_done(self, engine) -> bool:
        """The spec's Q&A was done: by this step, or by the DV spec before it (its review of the spec)."""
        return dvspec_data(engine) is not None or super().qa_done(engine)

    def outputs(self, engine) -> list[Path]:
        from q3tui.flows.dv.plain import coverage as fcov

        return [f for f in (artifacts.path(engine.project, PLAN), artifacts.path(engine.project, fcov.EXCLUDED), self._q_paths(engine)[2]) if f.is_file()]

    def reset_files(self, engine) -> list[Path]:
        from q3tui.flows.dv.plain import review as tc_review

        mine = [tc_review.path(engine.project)] if tc_review.path(engine.project).is_file() else []  # (your review of tests that are gone)
        return [*self.outputs(engine), *mine, *super().reset_files(engine)]

    def reviewed_by_user(self, engine) -> bool:
        """Streaming: every test of the plan approved by you (or dropped) while it was planned — the plan's gate is then approved."""
        if not engine.project.cfg.tb.stream:
            return False
        from q3tui.flows.dv.plain import review as tc_review

        plan = artifacts.read(engine.project, PLAN) or {}
        sel = [c for c in plan.get("test_cases") or [] if c.get("selected", True)]
        entries = tc_review.load(engine.project)
        return bool(sel) and all(tc_review.status_of(c, entries) == "approved" for c in sel)

    def _qa_output(self, engine) -> Path:
        return artifacts.path(engine.project, PLAN)

    def more_to_do(self, engine) -> str | None:
        """The questions are closed and the plan is still to make. Streaming: tests sent back or dropped that the planner was not given yet. The rework file is an input, but the test review of tb
        writes it while this step's streamed run is still going: the step then ends with the file already among its inputs, up to date
        (rv32iv: three tests the review sent back waited for a rework that no run made, and signoff never ran)."""
        from q3tui.flows.dv.plain import review as tc_review

        if self.qa_closed(engine):
            return "its questions are closed: the plan is still to make"
        p = engine.project
        old = (engine.state.step_meta.get(self.name) or {}).get("plan") or {}
        if dv := dvspec_data(engine):
            from q3tui.flows.dv.plain.conformance import inventory_gaps

            if inventory_gaps(dv, artifacts.read(p, PLAN) or {}):
                return "test plan is missing DV spec functions"
        if not (p.cfg.tb.stream and old.get("cases")):
            return None
        left = tc_review.rework_keys(old["cases"], tc_review.load(p)) - {tuple(k) for k in old.get("tried") or []}
        return f"{len(left)} test(s) sent back or dropped: the planner reworks them" if left else None

    def missing_input(self, engine) -> str | None:
        p = engine.project
        if not artifacts.path(p, "structured_spec.json").is_file():
            return "the parsed spec is needed first (step parse: schemas/structured_spec.json)"
        if not artifacts.path(p, "final_config.json").is_file():
            return "the configuration is needed first (step config: schemas/final_config.json)"
        if (dv := dvspec_step(engine)) is not None and dvspec_data(engine) is None:
            return f"the DV spec's test plan groups are needed first (step {dv.name}: schemas/{DV_SPEC})"
        return None

    # -- the stage --------------------------------------------------------------------------------------

    def _deny(self, ctx: StepContext, lay) -> list[Path]:
        p = ctx.project
        # independence: spec + requirements only; and never the plan this step writes (the prompt carries the plan so far: a regenerate's
        # group batches read the old file and copied its tests, with groups the new plan does not have)
        return [lay.rtl, lay.sva, p.model_dir, p.arch_dir, p.rtl_dir, p.tb_dir,
                artifacts.path(p, PLAN), artifacts.path(p, "selected_testplan.json")]

    async def _plan(self, ctx: StepContext, lay, spec: dict, params: dict, top: str | None, spec_files: list[str], answers: dict, settled: str,
                    feedback: list[str], previous: list[dict] | None, changes: list[str], uncovered: list[str], inventory: list[dict] | None = None,
                    missing_functions: dict[str, list[str]] | None = None, review: list[dict] | None = None,
                    asked: list[str] | None = None, excluded: list[dict] | None = None, groups: list[dict] | None = None,
                    missing_cells: dict[str, list[str]] | None = None, detail: set[str] | None = None) -> TbPlan | TbPlanPatch:
        """The whole plan the first time (or on --regenerate); afterwards a patch: only the new, changed and removed test cases.
        `detail`: the tests shown with their case tables (a review fix: those the findings name); the rest one line each."""
        qa_done = self.qa_done(ctx.engine)
        reqs = [(r["req_id"], r.get("category", ""), r.get("text", "")) for r in spec.get("requirements", []) if r.get("req_id")]
        skills, skill_dirs = tb_prompts.quality_skills(ctx.project)
        res = await ctx.llm(Stage(
            name="tb_plan", system_prompt=tb_prompts.PLAN_SYSTEM, cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"],
            output_model=TbPlanPatch if previous else TbPlan, deny_dirs=self._deny(ctx, lay), add_dirs=skill_dirs, max_turns=ctx.cfg.tb.max_turns,  # (stage name `tb_plan`: the verifier role's stage family)
            prompt=tb_prompts.plan_prompt(reqs=reqs, params=params, spec_files=spec_files, top=top, previous=previous, changes=changes,
                                          answers=answers, settled=settled, feedback=feedback, uncovered=uncovered, skills=skills,
                                          inventory=inventory, missing_functions=missing_functions, review=review, asked=asked, qa_done=qa_done,
                                          excluded=excluded, groups=groups, missing_cells=missing_cells, detail=detail)))
        return res.output

    async def _group_plan(self, ctx: StepContext, lay, spec: dict, params: dict, spec_files: list[str], answers: dict, settled: str,
                          feedback: list[str], group: dict, k: int, groups: list[dict], inventory: list[dict], cases: list[dict],
                          missing: list[str] | None = None, asked: list[str] | None = None, part: int = 0,
                          problems: list[str] | None = None, limit: int = 0, wave: int = 0) -> TbGroupPlan | None:
        """Stage 2 (stage `tb_plan_g<k>`, one small session per group, in parallel): the group's tests with their case tables and random parts.
        `cases`: the group's tests so far (a gap round: only what is missing is added); `missing`: the matrix cells code found uncovered;
        `part`: which piece of a long gap list this call covers (stage `tb_plan_g<k>_c<part>`); `limit`, `wave` (streaming): at most that many new
        tests now, the rest in later waves (stage `tb_plan_g<k>_w<wave>`)."""
        by_req = {r["req_id"]: r for r in spec.get("requirements", []) if r.get("req_id")}
        reqs = [(r, by_req[r].get("category", ""), by_req[r].get("text", ""), by_req[r].get("source_section", "")) for r in group["req_ids"] if r in by_req]
        skills, skill_dirs = tb_prompts.quality_skills(ctx.project)
        compact = ctx.cfg.tb.economy and ctx.cfg.tb.rigor == "normal" and not (cases or problems or missing or wave)
        res = await ctx.llm(Stage(
            name=f"tb_plan_g{k + 1}" + (f"_w{wave}" if wave else "") + (f"_c{part}" if part else ""), system_prompt=tb_prompts.PLAN_SYSTEM, cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"],
            output_model=ShortPlan if compact else TbGroupPlan, effort="low" if compact else None,
            deny_dirs=self._deny(ctx, lay), add_dirs=skill_dirs, max_turns=ctx.cfg.tb.max_turns,
            prompt=tb_prompts.group_plan_prompt(group=group, reqs=reqs, params=params, spec_files=spec_files, answers=answers, settled=settled,
                                                feedback=feedback, skills=skills, groups=groups, inventory=inventory, cases=cases,
                                                missing=missing, asked=asked, part=part, problems=problems,
                                                strict=ctx.cfg.tb.rigor == "strict", limit=limit, compact=compact)))
        if isinstance(res.output, ShortPlan):
            return res.output.expand(group["name"])
        return res.output

    async def _verify(self, ctx: StepContext, lay, spec: dict, params: dict, spec_files: list[str], answers: dict, cases: list[dict],
                      groups: list[dict]) -> dict[str, list[str]]:
        """Strict planning: each test checked by small fresh verifier calls (stage `tb_plan_verify_<n>`, `_v<k>`; tb.parallel at once): two votes,
        a third only when they disagree; a row is a problem when most votes flag it. Returns each test's problems ([] = clean)."""
        import anyio

        from q3tui.flows.dv.plain import rigor

        reqs = [(r["req_id"], r.get("category", ""), r.get("text", "")) for r in spec.get("requirements", []) if r.get("req_id")]
        n_votes = ctx.cfg.tb.verify_votes
        limiter = anyio.CapacityLimiter(max(1, ctx.cfg.tb.parallel))
        out: dict[str, list[str]] = {}
        by_name = {g["name"]: g for g in groups}

        async def vote(c: dict, k: int) -> rigor.TbVerdict | None:
            async with limiter:
                res = await ctx.llm(Stage(
                    name=f"tb_plan_verify_{tb_plan.tc_number(c['tc_id'])}" + (f"_v{k + 1}" if k else ""), system_prompt=tb_prompts.VERIFY_SYSTEM,
                    cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"], output_model=rigor.TbVerdict, deny_dirs=self._deny(ctx, lay),
                    max_turns=ctx.cfg.tb.max_turns,
                    prompt=tb_prompts.verify_prompt(case=c, reqs=reqs, params=params, spec_files=spec_files, answers=answers,
                                                    group=by_name.get(c.get("group") or ""))))
                return res.output

        async def one(c: dict) -> None:
            votes: list[rigor.TbVerdict | None] = []

            async def put(k: int) -> None:
                votes.append(await vote(c, k))

            async with anyio.create_task_group() as tg:  # (the first two at once)
                for k in range(min(2, n_votes)):
                    tg.start_soon(put, k)
            k = len(votes)
            while k < n_votes and not (k >= 2 and all(rigor.votes_agree(votes[0], v) for v in votes[1:])):
                votes.append(await vote(c, k))
                k += 1
            out[c["tc_id"]] = rigor.verdict_problems(c["tc_id"], votes)

        async with anyio.create_task_group() as tg:
            for c in cases:
                tg.start_soon(one, c)
        return out

    POLL_S = 5.0  # streaming: how often your review is read, and the lane looks for tests to build
    LANE_KINDS = ("dv_tb", "dv_prepare", "dv_simulate")  # (the steps the lane runs, in the flow's order: found by kind, never by name)

    async def _lane(self, ctx: StepContext, stop) -> None:
        """Streaming: while the plan grows, the tests you approved are built and simulated — the flow's tb, prepare and simulate steps run
        whenever the approved set changed (tb writes only the approved tests: `review.approved`), and the fix loop of simulate's triage for
        the testbench (bounded by pipeline.max_fix_iterations). A step that fails is reported and the lane goes on; RTL fixes and questions
        wait for the run's own steps after the plan. Ends after one last pass once `stop` is set."""
        import anyio

        from q3tui.flows.dv.plain import review as tc_review

        engine = ctx.engine
        steps = [s for s in engine.pipeline_steps if s.kind in self.LANE_KINDS]
        if not steps:
            return
        seen: tuple | None = None
        missing_told = False
        tb = next((s for s in steps if s.kind == "dv_tb"), None)

        def queued() -> int:  # (tb.batch_groups: the approved tests tb left for its next batch)
            return int((engine.state.step_meta.get(tb.name) or {}).get("queued") or 0) if tb else 0

        async def chain(only: set[str] | None = None) -> bool:
            nonlocal missing_told
            for s in steps:
                if only is not None and s.name not in only:
                    continue
                view = engine.evaluate(s)
                if view.status == "missing_input":
                    if not missing_told:
                        ctx.emit("warning", message=f"stream: {s.name} cannot run yet ({view.detail}): the approved tests wait for it")
                        missing_told = True
                    return False
                if view.status not in ("pending", "stale", "failed") and not (s is tb and queued()):
                    continue
                try:
                    await engine.run_step(s)
                except Exception as exc:  # noqa: BLE001 - a lane step that fails (its checks, a stage error) is reported; the plan goes on
                    ctx.emit("warning", message=f"stream: {s.name}: {(str(exc).splitlines() or [type(exc).__name__])[0][:300]}")
                    if s.kind != "dv_simulate":
                        return False
            return True

        async def build() -> bool:
            """One pass: tb (its next batch), prepare, simulate, then simulate's fixes for the testbench. False when a step failed."""
            if not await chain():
                return False
            sim = next((s for s in steps if s.kind == "dv_simulate"), None)
            for _ in range(ctx.cfg.pipeline.max_fix_iterations):  # (simulate's triage sent testbench fixes: tb, then simulate again)
                m = engine.state.step_meta.get(sim.name, {}) if sim else {}
                if not (sim and m.get("loop")):
                    break
                m["loop"] = False
                if not await chain():
                    return False
            return True

        more = False  # (the last pass built a batch and tests wait for the next one: go on at once)
        while True:
            last = stop.is_set()
            plan = artifacts.read(ctx.project, PLAN) or {}
            ok = tc_review.approved(plan.get("test_cases") or [], tc_review.load(ctx.project))
            key = tuple(sorted((c["tc_id"], tc_review.test_hash(c)) for c in ok))
            if ok and (key != seen or more):
                seen = key
                ctx.emit("log", message=f"stream: building and running the {len(ok)} approved test(s)"
                                        + (f" — the next batch ({queued()} wait)" if more else "") + " …")
                more = await build() and queued() > 0
                while last and more:  # (the plan is done: every approved test is built before the step ends)
                    more = await build() and queued() > 0
            if last:
                return
            if more:
                continue
            with anyio.move_on_after(self.POLL_S):
                await stop.wait()

    async def _review_plan(self, ctx: StepContext, lay, spec: dict, spec_files: list[str], inventory: list[dict], cases: list[dict],
                           excluded: list[dict], k: int, asked: list[str] | None = None,
                           changed: set[str] | None = None, groups: list[dict] | None = None) -> tuple[list[dict], list[Question]]:
        """Fresh, read-only reviewers of the plan (stage `tb_plan_review`, `…_c<j>`: never the planner's session) against the tc-quality skill:
        functions the inventory misses, failure modes no legal input can show, expected values the spec does not give, depth. The tests to
        review (`changed`, else all) are split by group into chunks of about tb_plan.REVIEW_ROWS case rows, reviewed in parallel: each reviewer
        reads its tests in full and the rest by name (one reviewer of a 248-test plan read 1.7M tokens)."""
        import anyio

        from q3tui.flows.dv.plain.plan import TbReview

        reqs = [(r["req_id"], r.get("category", ""), r.get("text", "")) for r in spec.get("requirements", []) if r.get("req_id")]
        skills, skill_dirs = tb_prompts.quality_skills(ctx.project)
        whole = changed is None
        ids = changed if changed is not None else {c["tc_id"] for c in cases}
        chunks = tb_plan.review_chunks(cases, ids)
        qa_done = self.qa_done(ctx.engine)
        limiter = anyio.CapacityLimiter(max(1, ctx.cfg.tb.parallel))
        outs: list[TbReview | None] = []

        async def one(j: int, part: set[str]) -> None:
            async with limiter:
                res = await ctx.llm(Stage(
                    name="tb_plan_review" + (f"_{k + 1}" if k else "") + (f"_c{j + 1}" if j else ""), system_prompt=tb_prompts.PLAN_REVIEW_SYSTEM,
                    cwd=ctx.project.root, builtin_tools=["Read", "Grep", "Glob"], output_model=TbReview, deny_dirs=self._deny(ctx, lay),
                    add_dirs=skill_dirs, max_turns=ctx.cfg.tb.max_turns,
                    prompt=tb_prompts.plan_review_prompt(reqs=reqs, spec_files=spec_files, inventory=inventory, cases=cases, excluded=excluded,
                                                         skills=skills, asked=asked, changed=part, groups=groups, qa_done=qa_done,
                                                         whole=whole, part=(j + 1, len(chunks)) if len(chunks) > 1 else None,
                                                         compact=ctx.cfg.tb.economy)))
                outs.append(res.output)

        async with anyio.create_task_group() as tg:
            for j, part in enumerate(chunks):
                tg.start_soon(one, j, part)
        if any(out is None for out in outs):
            raise StepFailed("test plan review returned no structured result")
        # (an update: findings on the test cases it changed only — the reviewer kept finding new things in parts nobody touched)
        findings = [f.model_dump() for out in outs if out for f in out.findings if (not f.tc_id and whole) or f.tc_id in ids]
        questions = [q for out in outs if out for q in out.questions]
        return findings, list({q.question: q for q in questions}.values())

    @staticmethod
    def _dv_groups(dv: dict, have: list[dict]) -> list[dict]:
        """The DV spec's groups, each with the not-applicable cells this plan's group batches added to it."""
        old = {g["name"]: g for g in have}
        out = []
        for g in dv["groups"]:
            na = list(g.get("not_applicable") or [])
            seen = {(n.get("function"), n.get("kind")) for n in na}
            na += [n for n in (old.get(g["name"]) or {}).get("not_applicable") or [] if (n.get("function"), n.get("kind")) not in seen]
            out.append({**g, "not_applicable": na})
        return out

    def _changes(self, old_snap: dict | None, new: dict, old_answers: dict | None, answers: dict) -> list[str]:
        if not old_snap:
            return []
        out = []
        a, b = old_snap.get("reqs", {}), new["reqs"]
        for r in sorted(set(b) - set(a)):
            out.append(f"new requirement {r}: {b[r][2]}")
        for r in sorted(set(a) - set(b)):
            out.append(f"{r} was removed: drop it from the test cases")
        for r in sorted(set(a) & set(b)):
            if a[r] != b[r]:
                out.append(f"{r} changed: {b[r][2]} (was: {a[r][2]})")
        for k in sorted(set(old_snap.get("params", {})) | set(new["params"])):
            if old_snap.get("params", {}).get(k) != new["params"].get(k):
                out.append(f"parameter {k} = {new['params'].get(k)} (was {old_snap.get('params', {}).get(k)})")
        if (old_answers or {}) != answers:
            out.append("the user's answers changed (see below)")
        return out

    # -- run -------------------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        engine, project = ctx.engine, ctx.project
        lay = self.lay(engine)
        spec = artifacts.read(project, "structured_spec.json")
        config = artifacts.read(project, "final_config.json")
        if not spec or not config:
            raise StepFailed("schemas/structured_spec.json and schemas/final_config.json are needed (steps parse and config)")
        params = {k: str((v or {}).get("value")) for k, v in (config.get("parameters") or {}).items()}
        reqs = {r["req_id"]: r.get("text", "") for r in spec.get("requirements", []) if r.get("req_id")}
        meta = engine.state.step_meta.setdefault(self.name, {})
        q_json, answers_path, q_md = self._q_paths(engine)
        answers = load_answers(answers_path)
        settled = settled_block(engine.settled_questions(self.name))
        # (a change request for this step is about the plan as a whole; one scoped to a group, `[testplan:<group>] …` — simulate's functional
        # coverage holes —, re-plans only that group: what it asks for is the group's "what is missing")
        _by_unit, general = split_feedback(ctx.feedback, self.name)
        top = (spec.get("metadata") or {}).get("top_module")
        if not top:
            from q3tui.flows.rtl.rtl.plan import plan_from_spec

            pl = plan_from_spec(spec)
            top = pl.top if pl else None
        spec_files = [project.rel(p) for p in project.spec_documents()]

        snapshot = {"reqs": {r["req_id"]: [r.get("category"), r.get("sva_hint"), r.get("text")] for r in spec.get("requirements", []) if r.get("req_id")},
                    "params": params, "top": top}
        dv = dvspec_data(engine)  # (a flow with a DV spec: it reviewed the spec and made the groups; this step plans their test cases)
        if dv is None and await self._qa(ctx, lay, spec, params, top, spec_files, snapshot, q_json, q_md, answers):
            ctx.unchanged = False
            return  # (Q&A first: no plan until the spec's open points are answered)
        # (switching tb.rigor re-plans: a strict plan is checked and fixed from the current one)
        cov_q = {q["id"] for q in read_json(q_json, default=[]) or [] if q.get("code") == "cov_unreachable"}  # (their answers change the coverage count only)
        plan_hash = sha256_json({**snapshot, "answers": {k: v for k, v in answers.items() if k not in cov_q},
                                 **({"rigor": "strict"} if ctx.cfg.tb.rigor == "strict" else {})})
        qtext = {q["id"]: q["question"] for q in read_json(q_json, default=[]) or []}
        answers_view = {(f"{k} ({qtext[k]})" if k in qtext else k): v for k, v in self._qa_answers(engine, q_json, answers).items()}  # (the planner sees what each answer answers)
        old = meta.get("plan") or {}
        from q3tui.flows.dv.plain import review as tc_review
        from q3tui.flows.dv.plain import rigor

        stream = ctx.cfg.tb.stream  # (waves; each test shown when checked, approved by you, built and run meanwhile)
        # (streaming: tests you sent back or dropped after the plan ended, not yet given to the planner — the plan is worked on from where it is)
        tried_before = {tuple(k) for k in old.get("tried") or []}
        rework = bool(stream and old.get("cases") and tc_review.rework_keys(old["cases"], tc_review.load(project)) - tried_before)
        # (a plan saved part-way — the run was killed, or a streamed plan still growing — is planned on from where it stopped)
        # (the DV spec's groups changed where the test cases are planned from: requirements, controls, settings, random domains, shares)
        required = (dv or {}).get("inventory") or []
        previous_inv = old.get("inventory") or []
        dv_changed = bool(dv and old.get("cases") and (
            tb_plan.group_core(dv["groups"]) != tb_plan.group_core(old.get("groups") or [])
            or tb_plan.preserve_inventory(required, previous_inv) != previous_inv))
        need = bool(ctx.regenerate or general or not old.get("cases") or old.get("hash") != plan_hash or old.get("partial")
                    or not artifacts.path(project, PLAN).is_file() or rework or dv_changed or _by_unit)
        if dv and not need and old.get("groups"):  # (only the groups' strategy changed: the plan shows it, no test is planned again)
            meta["plan"]["groups"] = self._dv_groups(dv, old["groups"])
        cases: list[dict] = list(old.get("cases") or [])
        excluded: list[dict] = list(old.get("excluded") or [])  # (requirements no simulation can check, each with its reason)
        asked: list[Question] = []
        cov_asks: list[tuple[Question, dict]] = []  # (coverage bins the planner says no test can reach: a question each, code "cov_unreachable")
        warnings: list[str] = []
        wrote = False
        strict = ctx.cfg.tb.rigor == "strict"

        if need:
            # (bins you left out of the coverage change its count only: no reason to plan anything again — rv32iv: ten such answers cost a $2.68
            # update of the whole plan before the groups a request named; "keep them" is for the planner)
            count_only = {k for k in cov_q if (answers.get(k) or "").strip().startswith(COV_EXCLUDE)}
            changes = self._changes(old.get("snapshot"), snapshot, {k: v for k, v in (old.get("answers") or {}).items() if k not in count_only},
                                    {k: v for k, v in answers.items() if k not in count_only})
            inventory: list[dict] = list(old.get("inventory") or [])
            groups: list[dict] = list(old.get("groups") or [])
            if dv:  # the DV spec's groups, inventory and exclusions (the test plan does not change them: a change request to the DV spec does)
                if dv_changed:
                    changes += tb_plan.group_changes(old.get("groups") or [], dv["groups"])
                groups = self._dv_groups(dv, groups)
                inventory = tb_plan.preserve_inventory(required, inventory)
                excluded = list(dv.get("excluded") or [])
            # a plan made from scratch (first run, --regenerate, or a plan made before groups existed): nothing of the old one is a starting point
            fresh = bool(ctx.regenerate or not cases or not groups)
            dv_groups, dv_inventory = (list(groups), list(inventory)) if dv else ([], [])
            resume = bool(not fresh and (old.get("partial") or rework) and old.get("hash") == plan_hash and not general)
            # (the plan was done, or its waves were when the run stopped: this run is for your review only)
            only_review = bool(resume and (not old.get("partial") or old.get("waves_done")))
            if cases and not groups and not ctx.regenerate:
                ctx.emit("log", message="the test plan has no groups yet (made before the verification matrix): planning it again from the matrix")
            ctx.emit("log", message="planning the test cases …" if fresh
                     else "the tests you sent back or dropped: reworking them …" if resume and not old.get("partial")
                     else "planning on from the plan saved part-way …" if resume else "updating the test plan …")
            if fresh:
                cases, excluded, inventory, groups = [], list((dv or {}).get("excluded") or []), dv_inventory, dv_groups
            before = {c["tc_id"]: c for c in cases}  # (an update reviews only what it changed)

            def changed_since(base: dict[str, dict]) -> set[str]:
                return {c["tc_id"] for c in cases if base.get(c["tc_id"]) != c}

            def take(plan: TbPlan | TbPlanPatch | TbGroupPlan, group: str | None = None) -> None:
                """A whole plan, a patch (only what changes) or a group's batch, renumbered against the plan before. Exclusions, the inventory and
                the groups are merged: an update that did not restate them never drops them (rv32iv: REQ-043/061/078 were lost and planned again)."""
                nonlocal cases, excluded, inventory, groups
                patch = isinstance(plan, (TbPlanPatch, TbGroupPlan))
                if group is not None:  # (a group's batch: its tests belong to it; a name the plan has no group of is this one)
                    known = {g["name"] for g in groups}
                    for c in plan.test_cases:
                        c.group = c.group if c.group in known else group
                removed = [r.tc_id for r in plan.removed] if isinstance(plan, TbPlanPatch) else []
                full = tb_plan.apply_patch(cases, plan.test_cases, removed) if patch else plan.test_cases
                norm, w = tb_plan.normalize(full, set(reqs), cases)
                warnings.extend(w)
                cases = [c.model_dump() for c in norm]
                asked.extend(q for q in plan.questions if q.question not in {a.question for a in asked})
                covered = {r for c in cases if tb_plan.applies(c, params) for r in c["req_ids"]}
                more, w_ex = tb_plan.normalize_excluded(plan.excluded, set(reqs), covered)
                warnings.extend(w_ex)
                if dv:
                    allowed = {e["req_id"] for e in dv.get("excluded") or []}
                    warnings.extend(f"{e['req_id']}: only the DV spec can exclude this requirement" for e in more if e["req_id"] not in allowed)
                    more = []
                excluded = [e for e in {e["req_id"]: e for e in [*excluded, *more]}.values() if e["req_id"] not in covered]
                if isinstance(plan, TbGroupPlan):
                    tb_plan.add_not_applicable(groups, group or "", plan.not_applicable)
                    from q3tui.flows.dv.plain import coverage as fcov

                    cov_model = fcov.model(engine.project)
                    hit = fcov.hit_bins(engine.project)
                    asked_bins = {b for q in [*(read_json(q_json, default=[]) or []), *(x for _, x in cov_asks)] if q.get("code") == "cov_unreachable"
                                  for b in q.get("bins") or []}
                    for u in plan.coverage_unreachable:
                        said = fcov.qualify(list(u.bins), cov_model, group)  # (`<group>.<item> <bin>`: what the merge matches)
                        if wrong := [b for b in said if b in hit]:  # (a claim the results disprove is no question)
                            ctx.emit("log", message=f"coverage: the planner calls {', '.join(wrong[:6])}{' …' if len(wrong) > 6 else ''} unreachable, "
                                                    "but a test hit it: dropped")
                        u.bins = [b for b in dict.fromkeys(said) if b not in hit and b not in asked_bins]  # (each bin is asked about once)
                        asked_bins |= set(u.bins)
                        if u.bins:
                            cov_asks.append((Question(id="", question=cov_question(u.bins, u.reason), blocking=False, kind="design_choice", default_assumption=
                                                      "they stay in the coverage, as holes", options=[
                                                          QuestionOption(label=COV_EXCLUDE, description="the coverage counts without them (the report lists them, with the reason); some stay: add `except <bin>; <bin>`, `*` allowed"),
                                                          QuestionOption(label="Keep them: a test must reach them", description="say how in your answer; the planner tries again")]),
                                             {"code": "cov_unreachable", "bins": list(u.bins), "reason": u.reason}))
                    return
                new_inv = tb_plan.normalize_inventory(plan.inventory, set(reqs))
                inventory = tb_plan.merge_inventory(inventory, new_inv) if patch else (new_inv or inventory)
                inventory = tb_plan.preserve_inventory(required, inventory)
                if plan.groups and not dv:  # (the DV spec's groups are changed there, not by the planner)
                    new_g, w_g = tb_plan.normalize_groups(plan.groups, set(reqs))
                    warnings.extend(w_g)
                    groups = tb_plan.merge_groups(groups, new_g)

            def take_matrix(m: TbMatrix | None) -> None:
                nonlocal excluded, inventory, groups
                if m is None:
                    return
                asked.extend(q for q in m.questions if q.question not in {a.question for a in asked})
                more, w_ex = tb_plan.normalize_excluded(m.excluded, set(reqs), set())
                warnings.extend(w_ex)
                excluded = list({e["req_id"]: e for e in [*excluded, *more]}.values())
                inventory = tb_plan.merge_inventory(inventory, tb_plan.normalize_inventory(m.inventory, set(reqs)))
                inventory = tb_plan.preserve_inventory(required, inventory)
                new_g, w_g = tb_plan.normalize_groups(m.groups, set(reqs))
                warnings.extend(w_g)
                groups = tb_plan.merge_groups(groups, new_g)

            def gaps() -> tuple[list[str], dict[str, list[str]]]:
                sel = [c for c in cases if tb_plan.applies(c, params)]
                ex = {e["req_id"] for e in excluded}
                return tb_plan.coverage(sel, spec, ex)["uncovered_req_ids"], tb_plan.function_gaps(sel, inventory, ex)

            def cell_gaps() -> dict[str, list[str]]:
                sel = [c for c in cases if tb_plan.applies(c, params)]
                return tb_plan.matrix_gaps(tb_plan.matrix(sel, groups, inventory, {e["req_id"] for e in excluded}))

            def gap_lines() -> dict[str, list[str]]:
                """What is missing, by group: requirements no test covers, functions no directed test runs, matrix cells no test covers."""
                unc, fgaps = gaps()
                by_group: dict[str, list[str]] = {g: list(m) for g, m in cell_gaps().items()}

                def owner(r: str) -> str | None:
                    return next((g["name"] for g in groups if r in g["req_ids"]), None)

                for r, fs in fgaps.items():  # (a function no directed test runs, whatever the rows say)
                    if owner(r):
                        by_group.setdefault(owner(r), []).insert(0, f"{r}: {', '.join(fs)} — no directed test runs it")
                for r in unc:
                    if owner(r):
                        by_group.setdefault(owner(r), []).insert(0, f"{r}: no test case covers it")
                return by_group

            corpus_cache: list[str] = []

            def corpus() -> str:
                """What a quote may come from: the spec documents, the requirements, the user's answers and settled decisions."""
                if not corpus_cache:
                    texts = [p.read_text(errors="replace") for p in project.spec_documents() if p.is_file()]
                    corpus_cache.append(rigor.corpus_of(texts + list(reqs.values()) + [f"{k} {v}" for k, v in answers_view.items()] + [settled or ""]))
                return corpus_cache[0]

            async def strict_check(verified: dict[str, dict], found: dict[str, list[str]]) -> tuple[dict[str, list[str]], dict[str, list[str]], dict[str, list[str]]]:
                """Strict planning, one look: code's checks (quotes, numbers, formulas, n/a quotes) and the verifiers' votes on each test not verified
                in its current form (`verified`, `found` carried from look to look). Returns (code's problems by test, the n/a cells taken back by
                group, the verifiers' problems by test)."""
                import copy

                by_tc, na_probs = rigor.plan_problems(cases, groups, corpus=corpus(), params=params, req_text=reqs)
                ids = {c["tc_id"] for c in cases}
                for t in [t for t in found if t not in ids]:
                    found.pop(t)
                # (verified once per form of a test: one that passed, or one flagged and not changed since, keeps its verdict)
                todo_v = [c for c in cases if c["tc_id"] not in by_tc and verified.get(c["tc_id"]) != c and tb_plan.applies(c, params)
                          and not (c["tc_id"] in found and flagged.get(c["tc_id"]) == c)]
                if todo_v:
                    ctx.emit("log", message=f"strict: verifying {len(todo_v)} test(s) …")
                    for t, probs in (await self._verify(ctx, lay, spec, params, spec_files, answers_view, todo_v, groups)).items():
                        if probs:
                            found[t] = probs
                            verified.pop(t, None)
                            flagged[t] = copy.deepcopy(next(c for c in cases if c["tc_id"] == t))
                        else:
                            found.pop(t, None)
                            verified[t] = copy.deepcopy(next(c for c in cases if c["tc_id"] == t))
                return by_tc, na_probs, found

            def by_group(*problem_sets: dict[str, list[str]]) -> dict[str, list[str]]:
                group_of = {c["tc_id"]: c.get("group") for c in cases}
                known = {g["name"] for g in groups}
                fix: dict[str, list[str]] = {}
                for probs in problem_sets:
                    for t, ps in probs.items():
                        if group_of.get(t) in known:
                            fix.setdefault(group_of[t], []).extend(ps)
                return fix

            async def strict_rounds() -> list[dict]:
                """Strict planning: code's checks, what is missing, and the verifiers' votes; all of it back to the groups, again while a round
                fixes something (tb.rigor_rounds at most). The problems left are the plan's review findings."""
                verified: dict[str, dict] = {}
                found: dict[str, list[str]] = {}
                last_n: int | None = None
                by_tc: dict[str, list[str]] = {}
                for rnd in range(ctx.cfg.tb.rigor_rounds):
                    by_tc, na_probs, found = await strict_check(verified, found)
                    fix = by_group(by_tc, found)
                    miss = gap_lines()
                    for g, probs in na_probs.items():
                        miss.setdefault(g, [])[:0] = probs
                    n = sum(map(len, fix.values())) + sum(map(len, miss.values()))
                    if not n or (last_n is not None and n >= last_n) or rnd == ctx.cfg.tb.rigor_rounds - 1:
                        break  # (clean, or the last round fixed nothing: another would not either)
                    last_n = n
                    ctx.emit("warning", message=f"strict round {rnd + 1}: {sum(map(len, fix.values()))} problem(s), "
                                                f"{sum(map(len, miss.values()))} missing — back to the groups")
                    await batches(miss, fix, size=ctx.cfg.tb.rigor_piece)
                return left_findings(by_tc, found)

            def left_findings(by_tc: dict[str, list[str]], found: dict[str, list[str]]) -> list[dict]:
                left = [p for t in sorted({*by_tc, *found}) for p in [*by_tc.get(t, []), *found.get(t, [])]]
                return [{"tc_id": rigor.tc_of(p), "rule": "strict", "severity": "must", "problem": p, "fix": ""} for p in left]

            def publish(partial: bool = True, review: list[dict] | None = None) -> None:
                """The plan as it is now, saved (pipeline state + schemas/test_plan.json): a run killed part-way plans on from here, and a streamed
                plan's tests show in the TUI as soon as they are taken."""
                _unc, left_f = gaps()
                meta["plan"] = {"hash": plan_hash, "snapshot": snapshot, "answers": dict(answers), "cases": cases, "excluded": excluded,
                                "inventory": inventory, "groups": groups, "review": review or [], "function_gaps": left_f,
                                **({"partial": True} if partial else {}), "dropped": dropped_notes, "tried": sorted(tried),
                                **({"waves_done": True} if waves_done else {}),
                                "warnings": [w for w in warnings if w.startswith(("plan review:", "matrix:", f"{sum(map(len, left_f.values()))} function(s)"))]}
                sel = [c for c in cases if tb_plan.applies(c, params)]
                self._write_plan_file(ctx, spec, top, cases, excluded, params, tb_plan.coverage(sel, spec, {e["req_id"] for e in excluded}), True)
                ctx.engine.save()

            dropped_notes: list[str] = list(old.get("dropped") or []) if not fresh else []
            waves_done = False  # (streaming: every wave asked; what is left is your review)
            wave1: dict[str, list[str]] = {}  # (streaming, a new plan: the first wave's cells by group)
            flagged: dict[str, dict] = {}  # (strict: a test as the verifiers flagged it)
            # (a test sent back, as it was, with that comment: asked once — unchanged after it, it is yours again; kept across runs)
            tried: set[tuple[str, str, str]] = set() if fresh else set(tried_before)

            def take_review() -> dict[str, list[str]]:
                """Your decisions on the streamed tests: a dropped test leaves the plan (the planner is told not to plan it again the same way);
                a test sent back is a problem for its group, with your comment. Returns those problems by group."""
                nonlocal cases
                entries = tc_review.load(project)
                gone = tc_review.dropped(cases, entries)
                if gone:
                    for c in [c for c in cases if c["tc_id"] in gone]:
                        note = entries[c["tc_id"]].get("comment") or ""
                        dropped_notes.append(f"{c['group']}: {c['name']} ({c['description'][:100]})" + (f" — {note}" if note else ""))
                        ctx.emit("log", message=f"{c['tc_id']} {c['name']}: dropped by you — left out of the plan")
                    cases = [c for c in cases if c["tc_id"] not in gone]
                back = {}
                for t, comment in tc_review.sent_back(cases, entries).items():
                    key = (t, entries[t].get("hash", ""), comment)
                    if key in tried:
                        continue
                    tried.add(key)
                    back[t] = comment
                return by_group({t: [f"{t}: người dùng gửi lại — {comment or '(không ghi chú)'}"] for t, comment in back.items()})

            def drop_lines(g: str) -> list[str]:
                return [f"(đã bị người dùng loại — không lập lại y như vậy) {n}" for n in dropped_notes if n.startswith(g + ":")]

            def auto_approve() -> bool:
                e = ctx.engine
                return bool(e.auto_reviews() or e.gate_mode(self.name) in ("auto", "auto_answer", "none"))

            def approve_new() -> None:
                """Unattended (auto-approve / auto-answer / --yes, or the gate set to auto): each test is approved as it comes."""
                if auto_approve():
                    entries = tc_review.load(project)
                    new = [c for c in cases if tc_review.status_of(c, entries) in ("new", "changed")]
                    if new:
                        tc_review.decide(project, new, "approved", by="auto")

            async def stream_rounds() -> list[dict]:
                """Streaming: waves until nothing is missing (or a wave adds nothing), then your review of each test; meanwhile the approved
                tests are built and simulated (the lane: tb, prepare, simulate). Each wave: what is missing, what the checks found (strict),
                what you sent back — at most tb.wave_tests new tests per group."""
                import anyio

                nonlocal waves_done
                verified: dict[str, dict] = {}
                found: dict[str, list[str]] = {}
                by_tc: dict[str, list[str]] = {}
                last_n: int | None = None
                stop = anyio.Event()
                async with anyio.create_task_group() as tg:
                    tg.start_soon(self._lane, ctx, stop)
                    if wave1:
                        await batches(dict(wave1), size=10 ** 6, limit=ctx.cfg.tb.first_wave, wave=1)
                    for wave in range(2, 2 + ctx.cfg.tb.rigor_rounds):
                        yours = take_review()
                        if strict:
                            by_tc, na_probs, found = await strict_check(verified, found)
                        else:
                            na_probs = {}
                        fix = by_group(by_tc, found)
                        for g, ps in yours.items():
                            fix.setdefault(g, []).extend(ps)
                        miss = {} if only_review else gap_lines()  # (a run for your review only: what you sent back, nothing else)
                        for g, probs in na_probs.items():
                            miss.setdefault(g, [])[:0] = probs
                        n = sum(map(len, fix.values())) + sum(map(len, miss.values()))
                        publish(review=left_findings(by_tc, found))
                        approve_new()
                        if not n or (last_n is not None and n >= last_n and not yours):
                            break  # (nothing missing, or the last wave covered nothing: another would not either)
                        last_n = n
                        ctx.emit("warning", message=f"wave {wave}: {sum(map(len, miss.values()))} cell(s) missing, {sum(map(len, fix.values()))} "
                                                    "problem(s) — the next tests …")
                        await batches({g: [*drop_lines(g), *m][:GAP_CELLS] for g, m in miss.items() if m}, fix, size=10 ** 6,
                                      limit=ctx.cfg.tb.wave_tests, wave=wave)
                    waves_done = True  # (a run stopped from here on is resumed for your review only, without another wave)
                    publish(review=left_findings(by_tc, found))
                    # your review so far: tests sent back are reworked, dropped ones leave; the plan does not wait for the rest of it — the step
                    # ends when every test is generated (a decision made later: an approval is built by tb on the next run, a test sent back or
                    # dropped is reworked by this step on the next run: schemas/test_rework.json is one of its inputs)
                    while yours := take_review():
                        await batches({}, yours, size=10 ** 6, wave=0)
                        if strict:
                            by_tc, _na, found = await strict_check(verified, found)
                        publish(review=left_findings(by_tc, found))
                        approve_new()
                    sel = [c for c in cases if tb_plan.applies(c, params)]
                    entries = tc_review.load(project)
                    stuck = tc_review.sent_back(sel, entries)  # (sent back, and the planner left it as it was: yours again)
                    waiting = tc_review.open_count(sel, entries) + len(stuck)
                    if stuck:
                        ctx.emit("warning", message=f"stream: {', '.join(sorted(stuck))} unchanged after your comment — say more (b), approve (a) "
                                                    "or drop (d)")
                    if waiting:
                        ctx.emit("warning", message=f"stream: all tests generated; {waiting} wait for your review (testplan → Tests: a approve, "
                                                    "A the group, ctrl+a all, b send back with a comment, d drop) — the next run builds and runs the "
                                                    "ones you approve and reworks the ones you send back")
                    stop.set()  # (the lane builds and runs what was approved, then ends)
                return left_findings(by_tc, found)

            async def batches(todo: dict[str, list[str] | None], problems: dict[str, list[str]] | None = None, size: int = GAP_CELLS,
                              limit: int = 0, wave: int = 0) -> None:
                """The groups' batches, in parallel (tb.parallel at once): a new group plans its tests; a group with gaps adds what is missing,
                a long gap list in pieces of `size` (one answer holds only so many tests: a weaker model's group left 300 cells); `problems`:
                what is wrong in a group's tests, to fix (each test's problems in one piece: two pieces never edit one test). `limit`, `wave`
                (streaming): at most that many new tests per group now; each answer is taken and shown as soon as it comes (not in the
                groups' order: a test keeps the id it got first)."""
                import anyio

                from q3tui.flows.dv.plain import rigor

                limiter = anyio.CapacityLimiter(max(1, ctx.cfg.tb.parallel))
                # (not streaming: the answers are taken in the groups' order — the test ids follow the plan's order — but each as soon as the
                # ones before it are in, and the plan saved then: the TUI shows the tests as they come, not when the last group answers)
                order: list[tuple[str, int]] = []
                done: dict[tuple[str, int], TbGroupPlan | None] = {}
                pos = [0]

                def advance() -> None:
                    took = False
                    while pos[0] < len(order) and order[pos[0]] in done:
                        key = order[pos[0]]
                        out = done.pop(key)
                        if out is not None:
                            take(out, group=key[0])
                            took = True
                        pos[0] += 1
                    if took:
                        publish()  # (saved part-way: a run killed later plans on from here — rv32iv lost 2 h 44 min of batches)

                names = [g["name"] for g in groups]
                snapshot_cases, q_asked = list(cases), [q.question for q in asked]
                known = {c["tc_id"] for c in snapshot_cases}
                by_name = {c["name"]: c["tc_id"] for c in snapshot_cases}
                problems = problems or {}

                async def one(g: dict, missing: list[str] | None, probs: list[str] | None, j: int) -> None:
                    async with limiter:
                        mine = [c for c in snapshot_cases if c.get("group") == g["name"]]
                        what = (f" — what is wrong ({len(probs)})" if probs else f" — what is missing ({len(missing)})" if missing else "")
                        ctx.emit("log", message=f"planning group {g['name']} ({len(g['req_ids'])} requirement(s)){what} …")
                        out = await self._group_plan(ctx, lay, spec, params, spec_files, answers_view, settled, general, g, names.index(g["name"]),
                                                     groups, inventory, mine, missing=missing, asked=q_asked, part=j, problems=probs,
                                                     limit=limit if missing else 0, wave=wave)
                        if out is not None:  # (a new test's id is code's to give: two pieces of one group must not both say TC-150)
                            for c in out.test_cases:  # (a test resent without its id, by its name, is that test)
                                if c.tc_id not in known:
                                    c.tc_id = by_name.get(c.name, "")
                        if stream and out is not None:
                            take(out, group=g["name"])
                            publish()
                            approve_new()
                        else:
                            done[(g["name"], j)] = out
                            advance()

                async with anyio.create_task_group() as tg:
                    for g in groups:
                        name = g["name"]
                        if name not in todo and name not in problems:
                            continue
                        work: list[tuple[list[str] | None, list[str] | None]] = []
                        m = todo.get(name)
                        work += [(piece, None) for piece in rigor.pieces(m, size)] if m else ([(None, None)] if name in todo and not problems.get(name) else [])
                        work += [(None, piece) for piece in rigor.pieces(problems.get(name) or [], size, key=rigor.tc_of)]
                        for j, (miss, probs) in enumerate(work):
                            order.append((name, j + 1 if len(work) > 1 else 0))
                            tg.start_soon(one, g, miss, probs, j + 1 if len(work) > 1 else 0)
                advance()

            if fresh:
                # stage 1: the verification matrix (inventory, groups, excluded) — the DV spec's when the flow has one; stage 2: one batch per group
                if not dv:
                    take_matrix(await self._matrix(ctx, lay, spec, params, top, spec_files, answers_view, settled, general))
                ex = {e["req_id"] for e in excluded}
                left = tb_plan.ungrouped(groups, set(tb_plan.required_reqs(spec)), ex)
                if left and dv:
                    ctx.emit("warning", message=f"requirement(s) in no group of the DV spec: {', '.join(left[:12])} — a change request to the DV spec adds them")
                elif left:
                    ctx.emit("warning", message=f"asking for more: requirement(s) in no group: {', '.join(left[:12])}")
                    take_matrix(await self._matrix(ctx, lay, spec, params, top, spec_files, answers_view, settled, general, ungrouped=left,
                                                   groups=groups, inventory=inventory, asked=[q.question for q in asked]))
                if not groups:
                    raise StepFailed("the test plan's matrix stage returned no groups")
                if strict:  # (the matrix's n/a without a spec quote are cells to plan)
                    rigor.plan_problems([], groups, corpus=corpus(), params=params, req_text=reqs)
                if stream:  # (wave 1: each group's main normal behaviour first, a few tests; shown as each group answers — in stream_rounds,
                    # with the lane already going: a test you approve during wave 1 is built at once)
                    wave1.update({g: ([m for m in ms if m.endswith(": normal")] or ms)[:GAP_CELLS] for g, ms in gap_lines().items() if ms})
                    publish()
                elif strict:  # (small calls: a few functions' cells each)
                    await batches({g: m for g, m in gap_lines().items() if m}, size=ctx.cfg.tb.rigor_piece)
                else:
                    await batches({g["name"]: None for g in groups})
            else:
                if resume and old.get("partial"):
                    ctx.emit("log", message=f"{len(cases)} test(s) planned before the run stopped: planning on from them")
                names = {g["name"] for g in groups}
                unit_todo = {u: [f"(change request) {x}" for x in xs] for u, xs in _by_unit.items() if u in names}
                for u in sorted(set(_by_unit) - names):
                    warnings.append(f"change request for testplan scoped to `{u}`: no group of that name — taken as a request for the whole plan")
                    general = [*general, *_by_unit[u]]
                # (resuming — a plan saved part-way, or streamed tests you sent back — plans no update of its own; the requests scoped to a
                # group are still taken: rv32iv's coverage round handed 18 groups' holes over while a sent-back test made this a resume,
                # and the plan ended "done" with all 18 requests left unread)
                if general or (not resume and (changes or dv_changed or old.get("hash") != plan_hash or not unit_todo)):
                    take(await self._plan(ctx, lay, spec, params, top, spec_files, answers_view, settled, general, cases, changes, [], inventory=inventory,
                                          excluded=excluded, groups=groups))
                if unit_todo:  # (only the groups named: their batches, with the request as what is missing)
                    ctx.emit("log", message="re-planning the group(s) a change request names: " + ", ".join(sorted(unit_todo)))
                    await batches(unit_todo)
            # requirements no test case covers, and matrix cells no test covers: asked for again, of the group they belong to
            # (again while a round still covers something: up to tb.max_fix_attempts rounds)
            last = None
            for _ in range(0 if strict or stream else ctx.cfg.tb.max_fix_attempts):
                by_group = gap_lines()
                n_missing = sum(map(len, by_group.values()))
                if not by_group or (last is not None and n_missing >= last):
                    break  # (nothing missing, or the last round covered nothing: asking again would not either)
                last = n_missing
                ctx.emit("warning", message="asking for more: " + "; ".join(f"{g}: {len(m)} missing" for g, m in list(by_group.items())[:8]))
                await batches(by_group)
            # a fresh reviewer of the plan; its `must` findings go back to the planner, and the plan is reviewed again
            review: list[dict] = []
            rounds = 0 if strict or stream else ctx.cfg.tb.review_rounds  # (strict: the per-test verifiers instead; streaming: you, per test)
            update = bool(before)
            ids_now = {c["tc_id"] for c in cases}
            kept_review = [f for f in (old.get("review") or []) if not f.get("tc_id") or f["tc_id"] in ids_now] if update else []
            review = list(kept_review)
            todo = changed_since(before) if update else None
            for r in range(rounds + 1 if rounds > 0 else 0):
                if todo is not None and not todo:
                    break  # (an update that changed no test case: nothing new to review)
                found, qs = await self._review_plan(ctx, lay, spec, spec_files, inventory, cases, excluded, r, asked=[q.question for q in asked],
                                                    changed=todo, groups=groups)
                asked.extend(q for q in qs if q.question not in {a.question for a in asked})
                # the findings that stand: the new ones, and the earlier ones on test cases this review did not read again
                kept_review = ([f for f in kept_review if f.get("tc_id") not in todo] if todo is not None else []) + found
                review = kept_review
                must = [f for f in found if f.get("severity") == "must"]
                if not must or r == rounds:
                    break
                ctx.emit("warning", message=f"plan review: {len(must)} finding(s); planning again: " + "; ".join(f["problem"][:80] for f in must[:3]))
                snap = {c["tc_id"]: c for c in cases}
                take(await self._plan(ctx, lay, spec, params, top, spec_files, answers_view, settled, general, cases, [], [], inventory=inventory,
                                      missing_functions=gaps()[1], review=must, asked=[q.question for q in asked], excluded=excluded,
                                      groups=groups, missing_cells=cell_gaps(), detail={f["tc_id"] for f in must if f.get("tc_id")}))
                # the next review reads what the fix changed, and what its findings were about (a new plan too: the rest was just reviewed)
                todo = {t for t in changed_since(snap) | {f["tc_id"] for f in must if f.get("tc_id")} if t in {c["tc_id"] for c in cases}}
            if stream:
                review = await stream_rounds()
            elif strict:
                review = await strict_rounds()
            if not strict:
                from q3tui.flows.dv.plain.conformance import quote_issues
                issues = quote_issues([c for c in cases if tb_plan.applies(c, params)], corpus(), False)
                if issues:
                    warnings.append(f"{len(issues)} unverifiable spec quote(s) block sign-off: " + "; ".join(issues[:3]))
            _unc, left = gaps()
            if left:
                warnings.append(f"{sum(map(len, left.values()))} function(s) of the inventory have no directed test: "
                                + "; ".join(f"{r}: {', '.join(fs[:6])}" for r, fs in list(left.items())[:6]))
            cells_left = cell_gaps()
            if cells_left:
                warnings.append(f"matrix: {sum(map(len, cells_left.values()))} cell(s) no test covers: "
                                + "; ".join(f"{g}: {', '.join(m[:4])}" for g, m in list(cells_left.items())[:5]))
            if review:
                warnings.append(f"plan review: {sum(f.get('severity') == 'must' for f in review)} must / {sum(f.get('severity') != 'must' for f in review)} "
                                "should finding(s) left (test_plan.json `review`)")
            meta["plan"] = {"hash": plan_hash, "snapshot": snapshot, "answers": dict(answers), "cases": cases, "excluded": excluded,
                            "inventory": inventory, "groups": groups, "review": review, "function_gaps": left, "dropped": dropped_notes,
                            "tried": sorted(tried) if stream else [],
                            "warnings": [w for w in warnings if w.startswith(("plan review:", "matrix:", f"{sum(map(len, left.values()))} function(s)"))]}
            wrote = True
        selected = [c for c in cases if tb_plan.applies(c, params)]
        warnings += tb_plan.plan_warnings(selected, reqs, {e["req_id"] for e in excluded}) if wrote else []
        for w in warnings:
            ctx.emit("warning", message=w)
        for c in cases:
            if c not in selected:
                ctx.emit("log", message=f"{c['tc_id']} {c['name']}: left out — {c['conditional_param']} is {params.get(c['conditional_param'])}")
        cov = tb_plan.coverage(selected, spec, {e["req_id"] for e in excluded})
        if cov["uncovered_req_ids"]:
            ctx.emit("warning", message=f"requirements with no test case: {', '.join(cov['uncovered_req_ids'])}")
        for e in excluded:
            ctx.emit("log", message=f"{e['req_id']}: left out of simulation — {e['reason'] or 'no reason given'}")

        self._write_plan_file(ctx, spec, top, cases, excluded, params, cov, wrote)
        self._write_questions(ctx, q_json, answers_path, q_md, answers, asked, cov, wrote, cov_asks)
        from q3tui.flows.dv.plain import coverage as fcov

        excl = self._coverage_excluded(engine)  # (its own file: not an input of tb — a regression is never run again for it)
        if excl != ((artifacts.read(project, fcov.EXCLUDED) or {}).get("excluded") or []):
            artifacts.write(project, fcov.EXCLUDED, {"excluded": excl}, check=False)
        ctx.unchanged = not wrote
        if dv is not None:
            from q3tui.flows.dv.plain import dvspec as dvspec_doc

            dvspec_doc.refresh(engine)  # (its traceability and test inventory follow the plan)
        ctx.emit("log", message=f"test plan: {len(selected)}/{len(cases)} test case(s), REQ coverage {cov['coverage_pct']}%"
                                f" ({len(cov['covered_req_ids'])}/{cov['total_req_ids']}), {len(excluded)} requirement(s) left out of simulation")

    # -- outputs -----------------------------------------------------------------------------------------------------

    def _write_plan_file(self, ctx: StepContext, spec: dict, top: str | None, cases: list[dict], excluded: list[dict], params: dict, cov: dict, wrote: bool) -> None:
        engine, project = ctx.engine, ctx.project
        old = artifacts.read(project, PLAN) or {}
        md = {"ip_name": (spec.get("metadata") or {}).get("ip_name") or top or "", "gate_testplan_approved": False, "gate_testplan_at": None}
        gate = engine.state.gates.get(self.name)
        if gate and gate.status == "approved" and not wrote:
            md.update({k: v for k, v in (old.get("metadata") or {}).items() if k.startswith("gate_testplan")})  # unchanged: the approval stays
        sel = [c for c in cases if tb_plan.applies(c, params)]
        pm = engine.state.step_meta.get(self.name, {}).get("plan") or {}
        kinds = {k: sum((c.get("test_type") or "directed") == k for c in sel) for k in tb_plan.TEST_TYPES}
        mat = tb_plan.matrix(sel, pm.get("groups") or [], pm.get("inventory") or [], {e["req_id"] for e in excluded})
        if tb_plan.same_matrix(mat, old.get("matrix") or []):
            mat = old["matrix"]  # (only the order differs, a file written before the order was fixed: unchanged, the later steps stay done)
        artifacts.write(project, PLAN, {"metadata": md, "test_cases": [{**c, "selected": tb_plan.applies(c, params)} for c in cases], "excluded": excluded, "coverage": cov,
                                            "test_types": kinds, "warnings": tb_plan.plan_warnings(sel, {}, {e["req_id"] for e in excluded}) + pm.get("warnings", []), "params": params,
                                            "inventory": pm.get("inventory") or [], "function_gaps": pm.get("function_gaps") or {}, "review": pm.get("review") or [],
                                            "groups": pm.get("groups") or [], "matrix": mat, "matrix_summary": tb_plan.matrix_summary(mat)},
                        check=False)

    def _uncovered_question(self, cov: dict, answers: dict, q_raw: list[dict]) -> list[Question]:
        if not cov["uncovered_req_ids"]:
            return []
        prior = [q for q in q_raw if q.get("code") == "uncovered" and q["id"] in answers]
        if any(set(cov["uncovered_req_ids"]) <= set(q.get("uncovered") or []) for q in prior):
            return []  # answered before for these requirements (accepted as not simulated)
        ids = ", ".join(cov["uncovered_req_ids"])
        return [Question(id="", question=f"No test case covers {ids}. Add test cases for them, or accept that they are not checked by simulation (SVA / review only)?",
                         blocking=True, default_assumption="Accept: not checked by simulation (recorded as uncovered in test_plan.json)", kind="design_choice")]

    def _coverage_excluded(self, engine) -> list[dict]:
        """The functional coverage bins you left out (your answer to a `cov_unreachable` question): simulate's merge does not count them."""
        q_json, answers_path, _ = self._q_paths(engine)
        answers = load_answers(answers_path)
        return [{"bins": bins, "reason": q.get("reason", ""), "question": q["id"]} for q in read_json(q_json, default=[]) or []
                if q.get("code") == "cov_unreachable" and (bins := left_out(q, answers.get(q["id"]) or ""))]

    def _write_questions(self, ctx: StepContext, q_json: Path, answers_path: Path, q_md: Path, answers: dict, asked: list[Question], cov: dict, wrote: bool,
                         cov_asks: list[tuple[Question, dict]] = ()) -> None:
        engine = ctx.engine
        prev_raw = read_json(q_json, default=[]) or []
        # the LLM's questions are replaced when it planned again, kept otherwise; code questions follow the coverage now
        # (the Q&A's questions stay, answered or not; an answered question too: its text says what the answer answers)
        kept = [q for q in prev_raw if (q.get("code") is None and (not wrote or q["id"] in answers)) or q.get("code") in ("qa", "cov_unreachable")]
        new: list[tuple[Question, dict]] = []
        if wrote:
            keep_testbench_choices(asked, ctx.emit, testbench_kind_for(engine, self.name))
            fresh, dropped = drop_settled(asked, engine.settled_questions(self.name))
            new += [(q, {}) for q in fresh if q.question not in {k["question"] for k in kept}]
            if dropped:
                ctx.emit("log", message="dropped question(s) already settled: " + ", ".join(sid for _, sid in dropped))
        new += [(q, {"code": "uncovered", "uncovered": list(cov["uncovered_req_ids"])}) for q in self._uncovered_question(cov, answers, prev_raw)]
        new += [(q, x) for q, x in cov_asks if q.question not in {k["question"] for k in kept}]
        kept_ids = {q["id"] for q in kept}
        old_code = [q for q in prev_raw if q.get("code") not in (None, "qa") and q["id"] in answers and q["id"] not in kept_ids]
        # (`taken`: an id whose question left the list keeps its answer or accepted default on file — never given to another question)
        ided = assign_question_ids([q for q, _ in new], [Question.model_validate(q) for q in prev_raw], "Q-TP",
                                   taken={i for i in [*answers, *engine.state.accepted_defaults.get(self.name, {})] if i.startswith("Q-TP")})
        kept_ids |= {q["id"] for q in old_code}
        entries = kept + [q for q in old_code if q["id"] not in {n.id for n in ided}] + [
            {**q.model_dump(), **extra} for (_, extra), q in zip(new, ided) if q.id not in kept_ids]
        from q3tui.flows.dv.plain import coverage as fcov

        entries = tidy_cov_questions(entries, answers, fcov.hit_bins(engine.project))
        q_json.parent.mkdir(parents=True, exist_ok=True)
        write_json(q_json, entries)
        qs = [Question.model_validate(q) for q in entries]
        if qs:
            q_md.write_text(render_questions(qs, load_answers(answers_path), f"Open questions — {self.title}", engine.state.accepted_defaults.get(self.name, {})))
        open_q = [q for q in qs if q.id not in load_answers(answers_path)]
        ctx.emit("questions", count=len(open_q), blocking=sum(q.blocking for q in open_q))
