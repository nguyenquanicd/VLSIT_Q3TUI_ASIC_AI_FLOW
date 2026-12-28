"""M10 role sessions (docs/spec/team.md): every role task goes to its role's one persistent session — init once,
a stable charter, instructions and large blocks sent once, parallel tasks fork, a compaction brings the brief back."""

import anyio
import pytest

from q3tui.llm import roles, runtime
from q3tui.llm.runtime import Stage, StageResult
from q3tui.pipeline.engine import Engine
from q3tui.core.project import Project
from tests.fakes import FakeLLM, use_test_flow


@pytest.fixture
def llm(monkeypatch):
    fake = FakeLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    return fake


@pytest.fixture
def engine(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("req: {self_review: false}\ntriage: {investigate: false}\n"
                                             "pipeline: {auto_approve: true}\n"
                                             "team: {enabled: true, unit_sessions: role}\n")  # (M10: every task in its role)
    yield Engine(Project.open(tmp_path))
    roles.forget(Project.open(tmp_path))


def test_tasks_belong_to_roles_and_reviewers_stay_independent():
    assert roles.role_of("req_build") == roles.role_of("arch_agent") == roles.role_of("spec_write") == "architect"
    assert roles.role_of("model_sync_fifo") == "modeler" and roles.role_of("rtl_sync_fifo") == "designer"
    assert roles.role_of("tb_checker") == roles.role_of("unit_tb_stimulus") == roles.role_of("triage") == "verifier"
    assert roles.role_of("vplan_write") == roles.role_of("unit_vplan_write") == "verifier"
    assert roles.role_of("rtl_review_sync_fifo") == "reviewer"                     # its own session, not the designer's
    for fresh in ("req_review", "spec_review", "arch_block_fifo", "req_section_overview",
                  "vplan_group_REQ-001", "triage_rtl", "team_designer_init"):
        assert roles.role_of(fresh) is None, fresh


def test_the_verifier_writes_the_testbench_and_a_task_needing_more_than_its_role_runs_in_its_own_session(engine, tmp_path, llm, monkeypatch):
    """rv32iv: in team mode the dv flow's tb_top / tb_g* went to the verifier's session, which had no Write / Edit: nothing was written."""
    from q3tui.core.events import EventBus
    from q3tui.pipeline.base import StepContext

    assert roles.role_of("tb_top") == roles.role_of("tb_g3") == roles.role_of("tb_fix_g3") == "verifier"
    assert {"Write", "Edit"} <= set(roles.ROLE_BUILTINS["verifier"])
    routed = []

    async def to_role(self, stage, role, cfg, emit):
        routed.append((stage.name, role))
        return StageResult("", None, 0.0, 1, "s")

    monkeypatch.setattr(roles.Team, "run", to_role)
    ctx = StepContext(engine=engine, emit=EventBus().scoped("x"))
    for name, tools in (("tb_g1", ["Read", "Grep", "Glob", "Write", "Edit"]), ("arch_agent", ["Read", "Write"])):
        anyio.run(lambda: ctx.llm(Stage(name=name, system_prompt="", prompt="", cwd=tmp_path, builtin_tools=tools)))
    assert routed == [("tb_g1", "verifier")]                                          # the architect has no Write: arch_agent ran fresh
    assert [c.name for c in llm.calls] == ["arch_agent"] and llm.calls[0].role is None


def test_the_pipeline_runs_in_persistent_role_sessions(tmp_path, llm):
    use_test_flow(tmp_path, "team: {enabled: true, unit_sessions: role}\n")  # (M10: every task in its role)
    engine = Engine(Project.open(tmp_path))
    engine.import_intent("fifo")
    anyio.run(lambda: engine.run(yes=True))
    engine.request_change("spec", "add a flush input")
    anyio.run(lambda: engine.run(yes=True))
    tasks = [c for c in llm.calls if c.role]
    assert [c.name for c in tasks] == ["spec_write", "spec_update"] and {c.role for c in tasks} == {"architect"}
    assert all(c.system_prompt == roles.CHARTERS[c.role] for c in tasks)              # a stable charter, per role
    assert tasks[0].resume is None and "# Project brief" in tasks[0].prompt             # init once: the first task has the brief
    assert tasks[1].resume == "sess-1" and "# Project brief" not in tasks[1].prompt
    assert all(c.builtin_tools == roles.ROLE_BUILTINS[c.role] for c in tasks)     # a stable tool list
    assert all(c.role is None for c in llm.calls if c.name == "spec_review")          # reviewers stay fresh
    t = roles.team(engine.project)
    assert t.roles["architect"].tasks == 2 and (engine.project.state_dir / "team" / "roles.json").is_file()
    roles.forget(engine.project)


class Recorder:
    """A run_stage that records what each task was sent (and can pretend the session was compacted)."""

    def __init__(self):
        self.stages: list[Stage] = []
        self.compact_next = False

    async def __call__(self, stage, cfg, emit):
        self.stages.append(stage)
        if self.compact_next and stage.on_compact:
            self.compact_next = False
            stage.on_compact()
        sid = f"fork-{len(self.stages)}" if stage.fork else "main"
        return StageResult(f"did {stage.name}", None, 0.01, 1, sid, context_tokens=5000, last_uuid=f"end-of-{stage.name}")


class Emit:
    step = "rtl"

    def __call__(self, *a, **k):
        pass

    def add_cost(self, c):
        pass


def test_instructions_and_big_blocks_are_sent_once_and_a_compaction_brings_the_brief_back(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true, dedupe_chars: 50}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    big = "- REQ-001 the FIFO keeps order " * 5

    def task(module):
        return Stage(name=f"rtl_{module}", system_prompt="Write the module well. " * 5, prompt=f"Module {module}\n\n{big}",
                     cwd=tmp_path, builtin_tools=["Read", "Write"])

    anyio.run(lambda: t.run(task("a"), "designer", project.cfg, Emit()))
    anyio.run(lambda: t.run(task("b"), "designer", project.cfg, Emit()))
    first, second = rec.stages
    assert first.resume is None and "Project brief" in first.prompt and "Project brief" not in second.prompt
    assert "Write the module well." in first.prompt and big in first.prompt
    assert "the same as for your earlier `rtl` tasks" in second.prompt and big not in second.prompt
    assert "unchanged, as sent to you earlier" in second.prompt and "Module b" in second.prompt

    rec.compact_next = True                                                          # Claude compacts during a task
    anyio.run(lambda: t.run(task("c"), "designer", project.cfg, Emit()))
    anyio.run(lambda: t.run(task("d"), "designer", project.cfg, Emit()))
    after = rec.stages[-1]
    assert "Project brief" in after.prompt and big in after.prompt                  # the brief again, blocks sent again
    assert t.roles["designer"].compactions == 1

    # a restarted process resumes the same session (roles.json), without a new init
    t2 = roles.Team(project)
    anyio.run(lambda: t2.run(task("e"), "designer", project.cfg, Emit()))
    assert rec.stages[-1].resume == "main" and not rec.stages[-1].name.endswith("_init")


@pytest.mark.parametrize("fork", [False, True])
def test_parallel_tasks_queue_for_the_session_or_fork_it(tmp_path, monkeypatch, fork):
    (tmp_path / "q3tui.yaml").write_text(f"team: {{enabled: true, fork: {str(fork).lower()}}}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    order = []

    async def run_stage(stage, cfg, emit):
        order.append(f"start {stage.name}")
        if stage.name == "rtl_a":
            await anyio.sleep(0.3)
        order.append(f"end {stage.name}")
        return await rec(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", run_stage)
    t = roles.Team(project)

    def task(m):
        return Stage(name=f"rtl_{m}", system_prompt="x", prompt=m, cwd=tmp_path, builtin_tools=["Read"])

    async def both():
        await t.run(task("w"), "designer", project.cfg, Emit())                    # (the session exists)
        async with anyio.create_task_group() as tg:
            tg.start_soon(t.run, task("a"), "designer", project.cfg, Emit())
            await anyio.sleep(0.05)
            tg.start_soon(t.run, task("b"), "designer", project.cfg, Emit())
        await t.run(task("c"), "designer", project.cfg, Emit())

    anyio.run(both)
    by = {s.name: s for s in rec.stages}
    assert by["rtl_a"].resume == "main" and not by["rtl_a"].fork
    if not fork:  # b waited for a, then ran on the main session
        assert order.index("start rtl_b") > order.index("end rtl_a") and not by["rtl_b"].fork
        assert t.roles["designer"].forks == 0
    else:         # b forked the busy session; its summary reaches the main session with the next task
        assert order.index("start rtl_b") < order.index("end rtl_a") and by["rtl_b"].fork
        assert by["rtl_b"].fork_at == "end-of-rtl_w"     # branched at the last idle point, never inside rtl_a
        assert "rtl_b: did rtl_b" in by["rtl_c"].prompt and t.roles["designer"].forks == 1
    assert t.roles["designer"].session == "main"


def test_a_task_submits_its_result_through_the_stable_submit_tool(tmp_path, monkeypatch):
    from pydantic import BaseModel

    class Out(BaseModel):
        summary: str
        n: int

    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    seen = []

    async def run_stage(stage, cfg, emit):
        seen.append(stage)
        if stage.role and not stage.name.endswith("_init"):
            submit = next(x for x in stage.sdk_tools if x.name == "submit")
            bad = await submit.handler({"result": {"summary": "x"}})
            assert "not accepted" in bad["content"][0]["text"] and "n: Field required" in bad["content"][0]["text"]
            await submit.handler({"result": {"summary": "x", "n": 3}})
        return StageResult("done", None, 0.01, 1, "main")

    monkeypatch.setattr(runtime, "run_stage", run_stage)
    t = roles.Team(project)
    st = Stage(name="rtl_a", system_prompt="x", prompt="go", cwd=tmp_path, output_model=Out)
    res = anyio.run(lambda: t.run(st, "designer", project.cfg, Emit()))
    assert res.output == Out(summary="x", n=3)
    task = seen[-1]
    assert task.submit_tool and '"n"' in task.prompt and "call `submit`" in task.prompt
    names = [x.name for x in task.sdk_tools]
    assert names[:2] == ["notes", "submit"] and [x.name for x in seen[0].sdk_tools][:2] == ["notes", "submit"]


def test_a_tool_of_another_task_answers_that_it_is_not_available(tmp_path, monkeypatch):
    from claude_agent_sdk import tool

    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)

    @tool("compile", "Compile.", {})
    async def compile_tool(args):
        return {"content": [{"type": "text", "text": "clean"}]}

    @tool("probe", "Probe.", {})
    async def probe_tool(args):
        return {"content": [{"type": "text", "text": "probed"}]}

    s1 = Stage(name="rtl_a", system_prompt="x", prompt="a", cwd=tmp_path, sdk_tools=[compile_tool, probe_tool])
    s2 = Stage(name="rtl_b", system_prompt="x", prompt="b", cwd=tmp_path, sdk_tools=[compile_tool])
    anyio.run(lambda: t.run(s1, "designer", project.cfg, Emit()))
    anyio.run(lambda: t.run(s2, "designer", project.cfg, Emit()))
    offered = {x.name: x for x in rec.stages[-1].sdk_tools}
    assert list(offered) == ["notes", "submit", "compile", "probe"]                  # the same list as before
    out = anyio.run(lambda: offered["probe"].handler({}))
    assert "not available in this task" in out["content"][0]["text"]


def test_the_hook_denies_built_in_tools_the_task_did_not_ask_for_but_never_the_notes(tmp_path):
    notes = tmp_path / "rtl" / "NOTES.md"
    st = Stage(name="triage", system_prompt="", prompt="", cwd=tmp_path, builtin_tools=roles.ROLE_BUILTINS["designer"],
               task_tools=[], role="verifier", notes_file=notes)
    hook = runtime._path_guard(st, None)
    denied = anyio.run(lambda: hook({"tool_name": "Read", "tool_input": {"file_path": str(tmp_path / "x.sv")}}, None, None))
    assert denied["hookSpecificOutput"]["permissionDecision"] == "deny"
    ok = anyio.run(lambda: hook({"tool_name": "Write", "tool_input": {"file_path": str(notes)}}, None, None))
    assert ok == {}


def test_a_task_without_file_tools_may_read_its_roles_area_but_never_the_other_side(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    triage = Stage(name="triage", system_prompt="judge", prompt="evidence", cwd=tmp_path, builtin_tools=[])
    anyio.run(lambda: t.run(triage, "verifier", project.cfg, Emit()))
    task = rec.stages[-1]
    assert {"Read", "Grep", "Glob"} <= set(task.task_tools) and not {"Write", "Edit"} & set(task.task_tools)
    assert project.rtl_dir in task.deny_dirs and project.model_dir in task.deny_dirs
    assert "Tools for this task: Read, Grep, Glob (read only" in task.prompt


def test_a_task_that_fails_in_its_role_session_is_done_once_in_a_fresh_session(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    rec = Recorder()

    async def run_stage(stage, cfg, emit):
        if stage.role and stage.name == "spec_update":
            raise runtime.StageError("spec_update: invalid structured output", 0.05)
        return await rec(stage, cfg, emit)

    monkeypatch.setattr(runtime, "run_stage", run_stage)
    t = roles.Team(project)
    up = Stage(name="spec_update", system_prompt="update", prompt="the sections", cwd=tmp_path, builtin_tools=[])
    res = anyio.run(lambda: t.run(up, "architect", project.cfg, Emit()))
    fresh = rec.stages[-1]
    assert fresh.role is None and fresh.prompt == "the sections" and res.cost_usd == pytest.approx(0.06)
    nxt = Stage(name="req_update", system_prompt="req", prompt="go", cwd=tmp_path, builtin_tools=[])
    anyio.run(lambda: t.run(nxt, "architect", project.cfg, Emit()))
    assert "spec_update: failed in your session and was done by a fresh session" in rec.stages[-1].prompt


def test_every_task_can_keep_notes_and_only_writing_roles_get_write_tools(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    up = Stage(name="spec_update", system_prompt="update", prompt="sections", cwd=tmp_path, builtin_tools=[])
    anyio.run(lambda: t.run(up, "architect", project.cfg, Emit()))
    task = rec.stages[-1]
    assert "Edit" not in task.builtin_tools and "Write" not in task.builtin_tools
    notes = next(x for x in task.sdk_tools if x.name == "notes")
    anyio.run(lambda: notes.handler({"text": "latency is 2 cycles"}))
    assert roles.notes_path(project, "architect").read_text() == "latency is 2 cycles\n"


def test_a_judge_that_may_now_read_gets_the_turns_for_it(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    anyio.run(lambda: t.run(Stage(name="triage", system_prompt="judge", prompt="e", cwd=tmp_path, builtin_tools=[], max_turns=4),
                            "verifier", project.cfg, Emit()))
    assert rec.stages[-1].max_turns == 10


@pytest.mark.parametrize("provider,model,limit", [
    ("claude", "claude-sonnet-5-5", 400_000), ("claude_api", "anthropic/claude-opus-5-6", 400_000),
    ("openai", "gpt-5.3-codex", 270_000), ("openai_api", "openai/gpt-5.5", 270_000),
])
def test_default_compaction_at_model_boundary(tmp_path, monkeypatch, provider, model, limit):
    (tmp_path / "q3tui.yaml").write_text(f"llm: {{provider: {provider}, model: {model}}}\nteam: {{enabled: true}}\n")
    project = Project.open(tmp_path)
    team = roles.Team(project)
    calls = []
    sizes = iter([limit - 1, limit, 0])

    async def fake(stage, cfg, emit):
        calls.append(stage.name)
        return StageResult("ok", None, 0, 1, "main", context_tokens=next(sizes))

    monkeypatch.setattr(runtime, "run_stage", fake)
    for name in ("rtl_a", "rtl_b"):
        anyio.run(team.run, Stage(name, "system", "task", tmp_path), "designer", project.cfg, Emit())
    assert calls == ["rtl_a", "rtl_b", "team_designer_compact"]
    assert team.roles["designer"].context == 0


def test_model_switch_compacts_before_reuse(tmp_path, monkeypatch):
    (tmp_path / "q3tui.yaml").write_text("llm:\n  steps:\n    rtl: {model: gpt-5.5}\nteam: {enabled: true}\n")
    project = Project.open(tmp_path)
    assert project.cfg.role_context_limit() == 400_000
    assert project.cfg.role_context_limit("rtl") == 270_000
    team = roles.Team(project)
    st = team.roles["designer"]
    st.session, st.context = "main", 300_000
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    anyio.run(team.run, Stage("rtl_a", "system", "task", tmp_path), "designer", project.cfg, Emit())
    assert [s.name for s in rec.stages] == ["team_designer_compact", "rtl_a"]


@pytest.mark.parametrize("legacy", ["120000", "null"])
def test_retired_context_setting_is_ignored(tmp_path, legacy):
    (tmp_path / "q3tui.yaml").write_text(
        f"team: {{enabled: true, max_context: {legacy}}}\nllm:\n  steps:\n    rtl: {{model: gpt-5.5}}\n")
    cfg = Project.open(tmp_path).cfg
    assert cfg.team.enabled and "max_context" not in cfg.team.model_dump()
    assert cfg.role_context_limit() == 400_000
    assert cfg.role_context_limit("rtl") == 270_000


def test_a_session_grown_too_big_is_compacted_not_replaced(tmp_path, monkeypatch):
    """At the model threshold the SAME session is compacted
    (one session per role, its memory kept as a summary); the next task gets the brief and the notes again."""
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    sizes = iter([5_000, 450_000, 0, 5_000])
    seen = []

    async def run_stage(stage, cfg, emit):
        seen.append(stage)
        if stage.prompt.startswith("/compact") and stage.on_compact:
            stage.on_compact()
        return StageResult("ok", None, 0.01, 1, "s1", None, next(sizes))

    monkeypatch.setattr(runtime, "run_stage", run_stage)
    t = roles.Team(project)
    for m in ("a", "b", "c"):
        anyio.run(lambda: t.run(Stage(name=f"rtl_{m}", system_prompt="x", prompt=m, cwd=tmp_path), "designer",
                                project.cfg, Emit()))
    names = [s.name for s in seen]
    assert names == ["rtl_a", "rtl_b", "team_designer_compact", "rtl_c"]
    assert seen[2].resume == "s1" and seen[2].prompt.startswith("/compact ")
    assert seen[3].resume == "s1" and "# Project brief" in seen[3].prompt           # the same session, re-briefed
    assert t.roles["designer"].compactions == 1 and t.roles["designer"].rotations == 0


def test_a_document_the_role_wrote_is_referenced_not_re_sent(tmp_path, monkeypatch):
    """rv32im: the architect's session wrote the spec; the next task (requirements) re-sent all 35k characters of it
    (spec paragraphs are shorter than any threshold, and what a session writes itself was never counted as sent).
    Now: markdown sections are the unit, and the role's own products count as in its session."""
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true, dedupe_chars: 40}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    sec = lambda n, body: f"## {n}. Section {n}\n\n{body}"                                        # noqa: E731
    spec = "\n".join(sec(i, f"The core does thing number {i} in a precise, testable way.") for i in range(1, 4))
    (tmp_path / "spec").mkdir(exist_ok=True)

    def task(name, prompt):
        return Stage(name=name, system_prompt="x", prompt=prompt, cwd=tmp_path, builtin_tools=["Read"])

    (tmp_path / "spec" / "spec.md").write_text(spec)                      # what spec_write produced (through its tools)
    anyio.run(lambda: t.run(task("spec_write", "Write the spec."), "architect", project.cfg, Emit()))
    changed = spec.replace("thing number 2", "thing number 22")
    anyio.run(lambda: t.run(task("req_build", f"# Requirements task\n{changed}"), "architect", project.cfg, Emit()))
    p = rec.stages[-1].prompt
    assert "thing number 22" in p                                          # the changed section: in full
    assert "thing number 1 " not in p and "thing number 3 " not in p       # the unchanged ones: references
    assert p.count("[unchanged, as sent to you earlier in this session") == 2


def test_notes_are_updated_by_section_not_rewritten_whole():
    """rv32im modeler: the notes tool only rewrote the whole file — appending one block's section wiped the others
    ("I made the same mistake again — the notes tool overwrites the whole file") and every block re-sent them all."""
    from q3tui.llm.roles import set_section

    doc = set_section("", "alu", "adds and subtracts")
    doc = set_section(doc, "regfile", "x0 reads 0")
    doc = set_section(doc, "ALU", "## alu\nnow also shifts")                 # replaced in place (its own heading dropped)
    assert doc == "## ALU\n\nnow also shifts\n\n## regfile\n\nx0 reads 0\n"
    assert set_section("# Notes\nintro\n", "div", "restores").startswith("# Notes\nintro\n\n## div")


def test_a_section_marked_keep_is_always_sent_in_full(tmp_path, monkeypatch):
    """rv32iv: the planner got the reviewer's findings as "[unchanged …]" (the same block, sent in an earlier run) and resubmitted its plan."""
    from q3tui.flows.dv.plain import task as tb_prompts

    assert tb_prompts.KEEP == runtime.KEEP == roles.KEEP
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true, dedupe_chars: 50}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    findings = "## " + roles.KEEP + "Reviewer findings\n" + "- TC-001: the check cannot fail on any DUT bug\n" * 3
    context = "## Requirements\n" + "- REQ-001 the FIFO keeps order\n" * 4

    def task():
        return Stage(name="tb_plan", system_prompt="Plan the tests.", prompt=f"# plan\n{context}\n{findings}", cwd=tmp_path, builtin_tools=["Read"])

    anyio.run(lambda: t.run(task(), "verifier", project.cfg, Emit()))
    anyio.run(lambda: t.run(task(), "verifier", project.cfg, Emit()))
    second = rec.stages[-1].prompt
    assert "- REQ-001 the FIFO keeps order" not in second  # context the session has: a reference
    assert second.count("the check cannot fail on any DUT bug") == 3 and roles.KEEP not in second  # what to act on: in full, marker gone


def test_plain_testbench_writers_and_the_planner_get_their_own_sessions():
    # rv32iv: tb_g1..g11 resumed the verifier's 600k-token session and re-read it every turn ($31 for one tb step)
    from q3tui.llm import roles

    for name in ("tb_plan", "tb_top", "tb_top_fix", "tb_top_change", "tb_g1", "tb_g12", "tb_fix_g3", "tb_fix_g3_q1", "tb_fix_tc_007_alu",
                 "tb_upd_g2", "tb_qa_g1", "tb_qa_g12_2"):
        assert roles.role_of(name) == "verifier" and roles.unit_level(name), name
    assert roles.role_of("tb_plan_review") is None and roles.role_of("tb_review_g1") is None
    assert roles.unit_level("tb_plan_questions") and roles.unit_level("tb_plan_questions_2") and not roles.unit_level("triage")


def test_every_stage_of_a_test_writers_session_keeps_the_sessions_system_prompt_and_tool_list():
    """rv32iv: the review (`tb_qa_g<k>`) resumed its writer's session as a task of the verifier — the charter as the system prompt — and the
    update (`tb_upd_g<k>`) forked the verifier's session: every one wrote 80–190k tokens to the prompt cache again (23 % of a day's cache
    writes). Every stage the writer's stage builder makes is unit-level, and its result never comes through the SDK's structured-output
    tool (its schema is in the tool list: a review resuming a writer would have another one)."""
    import inspect
    import re
    from pathlib import Path

    from q3tui.flows.dv.plain import tb
    from q3tui.llm import roles

    names = re.findall(r'_write_stage\(run, f?"(tb_[a-z_]*)', inspect.getsource(tb))
    assert {"tb_g", "tb_upd_g", "tb_qa_g", "tb_fix_g", "tb_fix_", "tb_top", "tb_top_fix", "tb_top_change"} <= set(names)
    for n in set(names):
        name = n + ("1" if n.endswith("_g") else "tc_001_x" if n.endswith("_") else "")
        assert roles.unit_level(name), name

    class Run:
        class ctx:
            class project:
                root = Path("/p")
                model_dir = arch_dir = rtl_dir = Path("/p/x")

            class cfg:
                class tb:
                    max_turns = None

        class lay:
            rtl = sva = tb = Path("/p/src")

        skill_dirs: list = []
        cached = {"s": "the run's shared context"}

    step = tb.PlainTb.__new__(tb.PlainTb)
    a, b = step._write_stage(Run, "tb_g1", "write", [], shared="the run's shared context"), step._write_stage(
        Run, "tb_qa_g1", "review", [], resume="s", output_model=tb.TcReview, shared="ignored: the session's own is kept")
    assert a.text_json and b.text_json and a.system_prompt == b.system_prompt and a.builtin_tools == b.builtin_tools
    assert a.shared == b.shared == "the run's shared context"                # (a stage that continues a session sends what the session started with)
    assert step._write_stage(Run, "tb_fix_g1", "fix", [], resume="a session of an update").shared == ""


def test_role_notes_live_in_the_state_folder_and_an_old_file_is_moved(tmp_path):
    # rv32iv: every test-group writer read the verifier's src/tb/NOTES.md (28k characters of old planning notes)
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true}\n")
    project = Project.open(tmp_path)
    old = project.tb_dir / "NOTES.md"
    old.parent.mkdir(parents=True, exist_ok=True)
    old.write_text("## tb_plan\n- x\n")
    p = roles.notes_path(project, "verifier")
    assert p == project.state_dir / "team" / "verifier" / "NOTES.md" and p.read_text() == "## tb_plan\n- x\n" and not old.exists()
    assert roles.notes_path(project, "flow") == project.schemas_dir / "NOTES.md"


def test_a_long_block_of_one_paragraph_is_sent_in_full_the_first_time(tmp_path, monkeypatch):
    """rv32iv: a fresh verifier's first task got its requirement list (one line each, no blank line: one paragraph) as
    "[unchanged, as sent to you earlier …]" — the block was recorded before its paragraphs were checked, and matched itself. It never
    saw the requirement ids and grouped the spec's own names, every one dropped."""
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true, dedupe_chars: 40}\n")
    project = Project.open(tmp_path)
    rec = Recorder()
    monkeypatch.setattr(runtime, "run_stage", rec)
    t = roles.Team(project)
    reqs = "## Requirement\n" + "\n".join(f"- REQ-{i:03d}: the core does thing {i}" for i in range(1, 6))
    task = Stage(name="tb_dvspec_questions", system_prompt="x", prompt=f"# Task\n{reqs}", cwd=tmp_path)
    anyio.run(lambda: t.run(task, "verifier", project.cfg, Emit()))
    first = rec.stages[-1].prompt
    assert "REQ-005" in first and "[unchanged" not in first
    anyio.run(lambda: t.run(task, "verifier", project.cfg, Emit()))
    assert "REQ-005" not in rec.stages[-1].prompt and "[unchanged, as sent to you earlier in this session: «## Requirement»" in rec.stages[-1].prompt


def test_the_team_is_read_again_when_another_process_changed_it(engine):
    """rv32iv: the TUI runs steps in a background process; its own copy of the team (read before the run) had no verifier session, so
    resetting the DV spec cleared nothing and the next run resumed the old session."""
    import json
    import os

    proj = engine.project
    tui = roles.team(proj)
    assert tui.roles["verifier"].session is None
    tui.save()
    data = json.loads(tui.path.read_text())
    data["verifier"].update(session="s-run", steps=["dvspec"])  # (the background run wrote it)
    tui.path.write_text(json.dumps(data))
    os.utime(tui.path, ns=(1, 1))
    assert roles.team(proj).stale_roles({"dvspec"}) == ["verifier"]


def test_a_session_past_max_context_is_compacted_before_parallel_tasks_fork_it(tmp_path, monkeypatch):
    """rv32iv: parallel tb fixes forked the verifier at 830k tokens while it compacted only after its own first task: every fork wrote the
    whole context to the cache again ($11 for 5 tests). At the threshold or with an unknown size, tasks queue and the session
    is compacted before the next one runs; only then do forks branch, from the small session."""
    (tmp_path / "q3tui.yaml").write_text("team: {enabled: true, fork: true}\n")
    project = Project.open(tmp_path)
    seen, order = [], []

    async def run_stage(stage, cfg, emit):
        seen.append(stage)
        order.append(f"start {stage.name}")
        if stage.name == "rtl_a":
            await anyio.sleep(0.3)
        order.append(f"end {stage.name}")
        if stage.prompt.startswith("/compact") and stage.on_compact:
            stage.on_compact()
        size = {"rtl_w": 450_000}.get(stage.name, 3_000)
        return StageResult("ok", None, 0.01, 1, "main", None, size, last_uuid=f"end-of-{stage.name}")

    monkeypatch.setattr(runtime, "run_stage", run_stage)
    t = roles.Team(project)
    t.roles["designer"].session, t.roles["designer"].idle_at = "main", "old"    # (a big session from before: its size not known)

    def task(m):
        return Stage(name=f"rtl_{m}", system_prompt="x", prompt=m, cwd=tmp_path, builtin_tools=["Read"])

    async def go():
        async with anyio.create_task_group() as tg:                              # (unknown size: b does not fork it, it waits for w)
            tg.start_soon(t.run, task("w"), "designer", project.cfg, Emit())
            await anyio.sleep(0.05)
            tg.start_soon(t.run, task("b0"), "designer", project.cfg, Emit())
        async with anyio.create_task_group() as tg:
            tg.start_soon(t.run, task("a"), "designer", project.cfg, Emit())
            await anyio.sleep(0.05)
            tg.start_soon(t.run, task("b"), "designer", project.cfg, Emit())

    anyio.run(go)
    names = [s.name for s in seen]
    assert names.index("team_designer_compact") < names.index("rtl_b0")
    assert not any(s.fork for s in seen if s.name in ("rtl_w", "rtl_b0"))
    by = {s.name: s for s in seen}
    assert by["rtl_b"].fork and by["rtl_b"].fork_at != "old"                  # (later forks branch from the compacted session only)
    assert t.roles["designer"].compactions == 1
