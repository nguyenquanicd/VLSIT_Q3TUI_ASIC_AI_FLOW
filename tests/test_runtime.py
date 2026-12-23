"""run_stage against a fake SDK `query`: structured-output retry in the same session."""

import anyio
import pytest
from claude_agent_sdk import ResultMessage
from pydantic import BaseModel

from q3tui.core.config import Config
from q3tui.core.events import EventBus
from q3tui.llm import runtime
from q3tui.llm.runtime import Stage, StageError


class Out(BaseModel):
    title: str
    n: int


def result(data, session="s1", cost=0.1):
    return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                         session_id=session, total_cost_usd=cost, structured_output=data, result="")


def fake_query(outputs, seen):
    spent = {}

    async def query(prompt, options):  # like the SDK: a resumed session reports its running total
        seen.append((prompt, options.resume))
        spent["s1"] = spent.get("s1", 0.0) + 0.1
        yield result(outputs.pop(0), cost=spent["s1"])

    return query


def run(stage):
    bus = EventBus()
    warnings = []
    bus.subscribe(lambda e: warnings.append(e) if e.kind == "warning" else None)
    return anyio.run(lambda: runtime.run_stage(stage, Config(), bus.scoped("t"))), warnings


def stage(tmp_path):
    return Stage(name="t", system_prompt="s", prompt="go", cwd=tmp_path, output_model=Out)


def test_retry_fixes_output(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(runtime, "query", fake_query([{"n": 1}, {"title": "x", "n": 1}], seen))
    res, warnings = run(stage(tmp_path))
    assert res.output == Out(title="x", n=1)
    assert res.cost_usd == pytest.approx(0.2)
    assert seen[0] == ("go", None)
    assert seen[1][1] == "s1" and "title: Field required" in seen[1][0]
    assert len(warnings) == 1


def test_gives_up_after_retries(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(runtime, "query", fake_query([{"n": 1}] * 3, seen))
    with pytest.raises(StageError) as exc:
        run(stage(tmp_path))
    assert exc.value.cost_usd == pytest.approx(0.3) and len(seen) == 3


def test_path_guard(tmp_path):
    from q3tui.llm.runtime import check_tool_paths

    proj = tmp_path / "proj"
    (proj / "tb").mkdir(parents=True)
    extra = tmp_path / "ip"
    st = Stage(name="t", system_prompt="", prompt="", cwd=proj, add_dirs=[extra], deny_dirs=[proj / "tb"])
    assert check_tool_paths(st, {"file_path": "spec/spec.md"}) is None
    assert check_tool_paths(st, {"file_path": str(extra / "x.sv")}) is None
    assert check_tool_paths(st, {"pattern": "**/*.sv"}) is None
    assert "outside the project" in check_tool_paths(st, {"file_path": "/etc/passwd"})
    assert "outside the project" in check_tool_paths(st, {"file_path": "../other/x"})
    assert "outside the project" in check_tool_paths(st, {"path": str(tmp_path)})
    assert "outside the project" in check_tool_paths(st, {"pattern": "/home/**/*.md"})
    assert "not accessible" in check_tool_paths(st, {"file_path": "tb/tb.sv"})


def test_a_stage_may_read_its_own_long_tool_results_the_sdk_saved_but_not_another_sessions(tmp_path, monkeypatch):
    """rv32iv: the generated tb_coverage.svh was too long for one Read; the SDK saved the result under ~/.claude/projects and the reader was blocked."""
    import anyio

    from q3tui.llm.runtime import _path_guard

    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    st = Stage(name="t", system_prompt="", prompt="", cwd=tmp_path / "proj")
    hook = _path_guard(st, None)
    mine = str(tmp_path / "home/.claude/projects/p/S1/tool-results/toolu_1.txt")

    def ask(path, sid):
        return anyio.run(hook, {"tool_name": "Read", "tool_input": {"file_path": path}, "session_id": sid}, "t1", None)

    assert ask(mine, "S1") == {}
    assert "outside the project" in str(ask(mine, "S2"))  # (another session's results: it may hold what this stage may not see)
    assert "outside the project" in str(ask(str(tmp_path / "home/.claude/projects/p/S1/other.txt"), "S1"))


def test_progress_not_logged(tmp_path):
    bus = EventBus()
    bus.log_to(tmp_path / "e.jsonl")
    got = []
    bus.subscribe(got.append)
    bus.emit("progress", "spec", thinking_tokens=100)
    bus.emit("log", "spec", message="x")
    assert [e.kind for e in got] == ["progress", "log"]
    assert "progress" not in (tmp_path / "e.jsonl").read_text()


def test_state_dir_hidden_from_llm(tmp_path, monkeypatch):
    """Backups/logs in .q3tui/ must not feed a stage (reset → rerun would reuse them)."""
    from q3tui.llm.runtime import build_options, check_tool_paths
    from q3tui.pipeline.engine import Engine
    from q3tui.core.project import Project

    (tmp_path / "q3tui.yaml").write_text("pipeline: {session: fresh}\n")  # (a stage of its own, not the flow's session)
    engine = Engine(Project.open(tmp_path))
    engine.save()
    assert (tmp_path / ".q3tui" / ".ignore").read_text().strip().endswith("*")

    seen = []

    async def fake(stage, cfg, emit):
        seen.append(stage)
        from q3tui.llm.runtime import StageResult
        return StageResult("", None, 0.0, 1, None)

    monkeypatch.setattr(runtime, "run_stage", fake)
    from q3tui.pipeline.base import StepContext

    ctx = StepContext(engine, engine.bus.scoped("spec"))
    st = Stage(name="x", system_prompt="s", prompt="p", cwd=tmp_path)
    anyio.run(lambda: ctx.llm(st))
    assert seen[0].deny_dirs == [tmp_path / ".q3tui"]
    bkp = tmp_path / ".q3tui" / "bkp" / "1" / "spec" / "spec.md"
    assert "not accessible" in check_tool_paths(seen[0], {"file_path": str(bkp)})
    assert check_tool_paths(seen[0], {"file_path": "spec/spec.md"}) is None
    assert ".q3tui" in build_options(seen[0], Config()).system_prompt


def test_a_stages_shared_context_ends_its_system_prompt_so_the_next_session_reads_it_from_the_cache(tmp_path):
    from q3tui.llm.runtime import build_options

    a = build_options(Stage(name="t1", system_prompt="rules", shared="## Specification\nthe spec", prompt="first failure", cwd=tmp_path), Config())
    b = build_options(Stage(name="t2", system_prompt="rules", shared="## Specification\nthe spec", prompt="another failure", cwd=tmp_path), Config())
    assert a.system_prompt == b.system_prompt and a.system_prompt.startswith("rules") and a.system_prompt.endswith("## Specification\nthe spec")
    assert runtime._shape(a) == runtime._shape(b)


def test_parallel_sessions_with_the_same_shared_context_start_after_the_first_one(monkeypatch, tmp_path):
    """A cache entry can be read once the first response has started: of sessions started together, only the first writes the shared context."""
    import time

    starts = []

    async def query(prompt, options):
        starts.append((prompt, time.monotonic()))
        yield result({"title": "x", "n": 1}, session=f"s{len(starts)}")

    monkeypatch.setattr(runtime, "query", query)
    monkeypatch.setattr(runtime, "STAGGER_S", 0.4)
    monkeypatch.setattr(runtime, "_FIRST", {})

    async def both():
        bus = EventBus()
        async with anyio.create_task_group() as tg:
            for name in ("a", "b", "c"):
                tg.start_soon(runtime.run_stage, Stage(name=name, system_prompt="s", shared="the same context", prompt=name, cwd=tmp_path, output_model=Out),
                              Config(), bus.scoped("t"))

    anyio.run(both)
    times = sorted(t for _, t in starts)
    assert times[1] - times[0] >= 0.35 and times[2] - times[0] >= 0.35 and times[2] - times[1] < 0.2   # (the first leads; the others follow together)
    t0 = time.monotonic()
    anyio.run(lambda: runtime.run_stage(Stage(name="d", system_prompt="s", shared="another context", prompt="d", cwd=tmp_path, output_model=Out),
                                        Config(), EventBus().scoped("t")))
    assert time.monotonic() - t0 < 0.3                                                                   # (another shape: its own first)


def test_thinking_is_capped_only_without_effort(tmp_path):
    from q3tui.llm.runtime import build_options

    st = Stage(name="s", system_prompt="", prompt="", cwd=tmp_path)
    cfg = Config()
    assert build_options(st, cfg).thinking is None                       # effort (Opus/Sonnet) steers thinking
    cfg.llm.effort = None
    for budget in (6000, 0):                                             # (Sonnet 5.6 answers a budget or "disabled" with an error)
        cfg.llm.thinking_budget = budget
        assert build_options(st, cfg).thinking is None
    cfg.llm.model, cfg.llm.thinking_budget = "claude-haiku-4-5", 6000    # Haiku 4.5: no effort setting
    assert build_options(st, cfg).thinking == {"type": "enabled", "budget_tokens": 6000}
    cfg.llm.thinking_budget = 0
    assert build_options(st, cfg).thinking == {"type": "disabled"}
    cfg.llm.thinking_budget = None
    assert build_options(st, cfg).thinking is None


def test_glob_never_lists_backups_or_denied_dirs(tmp_path):
    from q3tui.llm.runtime import build_options, safe_glob

    for f in ("spec/spec.md", "model/tests/test_a.py", ".q3tui/bkp/1/model/tests/test_a.py", "rtl/top.sv",
              ".git/config", "model/tests/__pycache__/x.pyc"):
        (tmp_path / f).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / f).write_text("x")
    st = Stage(name="s", system_prompt="", prompt="", cwd=tmp_path, builtin_tools=["Read", "Glob"],
               deny_dirs=[tmp_path / ".q3tui", tmp_path / "rtl"])
    assert safe_glob(st, "**/test_*.py") == "model/tests/test_a.py"          # the backup copy is not listed
    assert safe_glob(st, "**/*").splitlines() == ["model/tests/test_a.py", "spec/spec.md"]
    assert "not accessible" in safe_glob(st, "*", ".q3tui/bkp")
    assert "not accessible" in safe_glob(st, "*", "/etc")
    opts = build_options(st, Config())
    assert "Glob" not in opts.tools and "mcp__q3tui__glob" in opts.allowed_tools


def test_write_files_limits_writes_to_exact_files(tmp_path):
    from q3tui.llm.runtime import check_tool_paths

    st = Stage(name="m", system_prompt="", prompt="", cwd=tmp_path, write_dirs=[tmp_path / "model"],
               write_files=[tmp_path / "model/blocks/a.py", tmp_path / "model/tests/test_a.py"])
    assert check_tool_paths(st, {"file_path": "model/blocks/a.py"}, "Edit") is None
    assert check_tool_paths(st, {"file_path": "model/tests/test_a.py"}, "Write") is None
    assert "may only write" in check_tool_paths(st, {"file_path": "model/tests/setup.cfg"}, "Write")
    assert check_tool_paths(st, {"file_path": "model/tests/setup.cfg"}, "Read") is None          # reading is fine


def test_tool_output_is_capped():
    import anyio
    from claude_agent_sdk import tool

    from q3tui.llm.runtime import capped

    @tool("big", "returns a lot", {})
    async def big(args):
        return {"content": [{"type": "text", "text": "A" * 5000 + "MIDDLE" + "Z" * 5000}]}

    out = anyio.run(lambda: capped(big, 3000).handler({}))
    text = out["content"][0]["text"]
    assert len(text) < 3200 and text.startswith("AAA") and text.endswith("ZZZ") and "characters cut by Q3TUI" in text
    small = anyio.run(lambda: capped(big, 20000).handler({}))
    assert small["content"][0]["text"].count("MIDDLE") == 1


def test_each_step_can_use_its_own_model(tmp_path):
    from q3tui.core.config import Config
    from q3tui.core.events import EventBus
    from q3tui.llm.runtime import Stage, build_options

    cfg = Config.model_validate({"llm": {"model": "claude-sonnet-5-5", "effort": "high", "steps": {
        "doc": {"model": "claude-haiku-4-5"}, "tb": {"effort": "medium"}, "verify": {"model": "claude-opus-5-5"}}}})
    llm = cfg.llm
    assert (llm.for_stage("doc", "doc_prose").model, llm.for_stage("doc", "doc_prose").effort) == ("claude-haiku-4-5", None)
    assert (llm.for_stage("tb", "tb_plan").model, llm.for_stage("tb", "tb_plan").effort) == ("claude-sonnet-5-5", "medium")
    assert (llm.for_stage("verify", "verify_triage").model, llm.for_stage("verify", "verify_triage").effort) == ("claude-opus-5-5", "high")
    assert llm.for_stage("parse", "parse_spec") is llm                                   # nothing set: the global config
    opts = build_options(Stage(name="doc_prose", system_prompt="s", prompt="p", cwd=tmp_path), cfg, EventBus().scoped("doc"))
    assert opts.model == "claude-haiku-4-5" and opts.effort is None


def test_only_fields_without_defaults_are_required():
    from q3tui.llm.runtime import output_schema

    class Notes(BaseModel):
        untestable: list[str] = []

    class Bug(BaseModel):
        verdict: str
        fix: str
        spec_expectation: str
        confidence: str = "high"

    class Verdicts(BaseModel):
        bugs: list[Bug]

    assert output_schema(Notes)["required"] == []                         # leaving out `untestable` must not fail
    bug = output_schema(Verdicts)["properties"]["bugs"]["items"]
    assert {"verdict", "fix", "spec_expectation"} <= set(bug["required"]) and bug["additionalProperties"] is False


def test_grep_cannot_reach_into_denied_folders(tmp_path):
    from q3tui.llm.runtime import Stage, check_tool_paths

    for d in ("rtl", "model", "tb", "spec"):
        (tmp_path / d).mkdir()
    stage = Stage(name="rtl_x", system_prompt="s", prompt="p", cwd=tmp_path, deny_dirs=[tmp_path / "model", tmp_path / "tb"])
    reason = check_tool_paths(stage, {"pattern": "REQ-001"}, "Grep")               # no path: the whole project
    assert reason and "model, tb" in reason and "rtl/, spec/" in reason
    assert check_tool_paths(stage, {"pattern": "REQ-001", "path": str(tmp_path / "rtl")}, "Grep") is None
    assert "not accessible" in check_tool_paths(stage, {"pattern": "x", "path": "model"}, "Grep")
    # a folder holding only files besides the denied one: the files are offered (not "(none)")
    (tmp_path / "spec" / "spec.md").write_text("x")
    stage = Stage(name="rtl_x", system_prompt="s", prompt="p", cwd=tmp_path, deny_dirs=[tmp_path / "spec" / "ref"])
    assert "spec.md" in check_tool_paths(stage, {"pattern": "x", "path": "spec"}, "Grep")


def test_hitting_the_output_limit_just_continues_at_the_same_effort(monkeypatch, tmp_path):
    """Like Claude Code: the SDK continues after "Output token limit hit" — no restart, no lower effort."""
    from claude_agent_sdk import AssistantMessage, ThinkingBlock, UserMessage

    seen = []

    async def query(prompt, options):
        seen.append(options.effort)
        yield AssistantMessage(content=[ThinkingBlock(thinking="", signature="x")], model="m")
        yield UserMessage(content=[{"type": "text", "text": "Output token limit hit. Resume directly"}])
        yield result({"title": "x", "n": 1})

    monkeypatch.setattr(runtime, "query", query)
    cfg = Config.model_validate({"llm": {"effort": "high"}})
    res = anyio.run(lambda: runtime.run_stage(stage(tmp_path), cfg, EventBus().scoped("t")))
    assert res.output == Out(title="x", n=1) and seen == ["high"]


def test_a_text_answer_cut_by_the_output_limit_is_the_whole_answer_not_its_last_part(monkeypatch, tmp_path):
    """Live run: an HDD over the output limit came back as its second half (no title line)."""
    from claude_agent_sdk import AssistantMessage, TextBlock, UserMessage

    async def query(prompt, options):
        yield AssistantMessage(content=[TextBlock(text="# m_cpu — HDD\n\nfirst ha")], model="m")
        yield UserMessage(content=[{"type": "text", "text": "Output token limit hit. Resume directly"}])
        yield AssistantMessage(content=[TextBlock(text="lf, second half")], model="m")
        r = result(None)
        r.result = "lf, second half"
        yield r

    monkeypatch.setattr(runtime, "query", query)
    st = Stage(name="hdd_write", system_prompt="s", prompt="go", cwd=tmp_path)
    res = anyio.run(lambda: runtime.run_stage(st, Config(), EventBus().scoped("t")))
    assert res.text == "# m_cpu — HDD\n\nfirst half, second half"


def test_a_text_answer_is_the_summary_when_nothing_else_is_required(monkeypatch, tmp_path):
    class ModuleResult(BaseModel):
        summary: str
        requirements: list[str] = []
        questions: list[str] = []

    seen = []

    async def query(prompt, options):
        seen.append(prompt)
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=3,
                            session_id="s1", total_cost_usd=0.1, structured_output=None, result="Implemented; compile is clean.")

    monkeypatch.setattr(runtime, "query", query)
    st = Stage(name="rtl_x", system_prompt="s", prompt="go", cwd=tmp_path, output_model=ModuleResult)
    res, warnings = run(st)
    assert res.output.summary == "Implemented; compile is clean." and len(seen) == 1 and not warnings   # no re-ask


def test_long_thinking_is_never_cut_short(monkeypatch, tmp_path):
    """Like Claude Code: the model decides how long it thinks. The old 16k-token guard restarted Sonnet's hard
    diagnoses at lower effort and remembered it — rv32im's designer, modeler and debugger ended at "low" for good."""
    from claude_agent_sdk import SystemMessage

    seen = []

    async def query(prompt, options):
        seen.append(options.effort)
        yield SystemMessage(subtype="thinking_tokens", data={"estimated_tokens": 60_000})
        yield result({"title": "x", "n": 1})

    monkeypatch.setattr(runtime, "query", query)
    cfg = Config.model_validate({"llm": {"effort": "high", "runaway_thinking_tokens": 32_000}})   # old configs load
    res = anyio.run(lambda: runtime.run_stage(stage(tmp_path), cfg, EventBus().scoped("t")))
    assert seen == ["high"] and res.output == Out(title="x", n=1)


def test_a_stage_that_reads_files_is_not_reused_after_they_change(tmp_path):
    import os

    from q3tui.llm.runtime import Stage
    from q3tui.pipeline.base import _readable_digest

    (tmp_path / "rtl").mkdir()
    f = tmp_path / "rtl" / "top.sv"
    f.write_text("module top; endmodule\n")
    (tmp_path / ".q3tui").mkdir()
    st = Stage(name="rtl_review_top", system_prompt="", prompt="review rtl/top.sv", cwd=tmp_path, builtin_tools=["Read"])
    before = _readable_digest(st)
    (tmp_path / ".q3tui" / "log").write_text("x")                        # hidden folders do not count
    assert _readable_digest(st) == before
    f.write_text("module top; logic a; endmodule\n")
    os.utime(f, ns=(1, 1))
    assert _readable_digest(st) != before


def test_a_resumed_session_is_charged_only_for_the_new_query(monkeypatch, tmp_path):
    """The SDK reports a resumed (or forked) session's running total: only the difference is this stage's cost."""
    totals = iter([0.30, 0.45])

    async def query(prompt, options):
        yield result({"title": "x", "n": 1}, session="main", cost=next(totals))

    monkeypatch.setattr(runtime, "query", query)
    first, _ = run(stage(tmp_path))
    st = stage(tmp_path)
    st.resume = "main"
    second, _ = run(st)
    assert first.cost_usd == pytest.approx(0.30) and second.cost_usd == pytest.approx(0.15)


def test_when_the_structured_output_gives_up_the_result_comes_as_a_json_block(monkeypatch, tmp_path):
    """Haiku breaks the SDK's structured-output JSON on long Markdown values: the stage is asked once more for a JSON
    block in its reply, parsed leniently (a raw newline inside a string is fine) and validated here."""
    seen = []

    async def query(prompt, options):
        seen.append((prompt, options.output_format))
        if len(seen) == 1:
            yield ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1, is_error=True, num_turns=5,
                                session_id="s1", total_cost_usd=0.05, result="Failed to provide valid structured output after 5 attempts")
        else:
            yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="s2",
                                total_cost_usd=0.02, structured_output=None,
                                result='Here it is:\n```json\n{"title": "line one\nline two", "n": 2}\n```')

    monkeypatch.setattr(runtime, "query", query)
    res, warnings = run(stage(tmp_path))
    assert res.output == Out(title="line one\nline two", n=2) and res.cost_usd == pytest.approx(0.07)
    assert seen[0][1] is not None and seen[1][1] is None                       # no SDK structured output the second time
    assert "```json" in seen[1][0] and '"title"' in seen[1][0]                 # the schema is in the prompt
    assert any("asking for the result as a JSON block" in w.data["message"] for w in warnings)


def test_a_stage_can_ask_for_its_result_as_a_json_block_so_its_session_keeps_one_tool_list(monkeypatch, tmp_path):
    """The SDK's structured output is a tool whose schema is part of the cached prefix: stages that continue one session with different
    results (a writer, then its review) take the result from the reply instead — no output format, the schema in the message."""
    seen = []

    async def query(prompt, options):
        seen.append((prompt, options.output_format))
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="w1",
                            total_cost_usd=0.02, structured_output=None, result='Done.\n```json\n{"title": "t", "n": 2}\n```')

    monkeypatch.setattr(runtime, "query", query)
    st = stage(tmp_path)
    st.text_json = True
    res, warnings = run(st)
    assert res.output == Out(title="t", n=2) and seen[0][1] is None
    assert seen[0][0].count(runtime.TEXT_JSON_HEAD) == 1 and '"title"' in seen[0][0]
    assert not [w for w in warnings if "continues a session" in w.data["message"]]


def test_a_stage_that_continues_a_session_in_another_shape_is_warned_about(monkeypatch, tmp_path):
    async def query(prompt, options):
        yield result({"title": "x", "n": 1}, session="shape1", cost=0.1)

    monkeypatch.setattr(runtime, "query", query)
    run(stage(tmp_path))
    same = stage(tmp_path)
    same.resume = "shape1"
    assert not [w for w in run(same)[1] if "continues a session" in w.data["message"]]
    other = stage(tmp_path)
    other.resume, other.system_prompt = "shape1", "another system prompt"
    assert [w for w in run(other)[1] if "written to the prompt cache again" in w.data["message"]]


def test_a_busy_provider_is_waited_out_and_a_real_error_is_not(monkeypatch, tmp_path):
    """A 429 / concurrency limit (OpenCode Go at peak hours): the stage runs again after a wait; any other error fails at once."""
    calls = []
    errors = ["t: Claude Code returned an error result: API Error: Request rejected (429) · Your workspace has reached the concurrency limit",
              "t: API Error: 529 overloaded"]

    async def fake(stage, cfg, emit, options):
        calls.append(1)
        if errors:
            raise StageError(errors.pop(0), 0.05)
        return runtime.StageResult("", Out(title="x", n=1), 0.1, 1, "s1")

    monkeypatch.setattr(runtime, "_run_stage", fake)
    monkeypatch.setattr(runtime, "BUSY_WAITS", (0, 0, 0))
    res, warnings = run(stage(tmp_path))
    assert res.output == Out(title="x", n=1) and len(calls) == 3 and res.cost_usd == pytest.approx(0.2)
    assert sum("the provider is busy" in w.data["message"] for w in warnings) == 2
    errors[:] = ["t: success — the model id does not exist"]
    with pytest.raises(StageError, match="does not exist"):
        run(stage(tmp_path))
    errors[:] = ["t: 429"] * 5
    with pytest.raises(StageError, match="429"):  # (it gives up after the waits)
        run(stage(tmp_path))


def test_a_request_that_times_out_stops_the_stage_at_once_and_the_stage_runs_again(monkeypatch, tmp_path):
    """rv32iv: one turn of a test writer timed out; the client repeated the request ten times at 5 min each — an hour with nothing in the
    log — then the step failed. The first timeout after minutes of silence ends the query and the stage runs again; a quick retry with a
    status (an overload) is the client's own business and only logged."""
    from claude_agent_sdk import SystemMessage

    runs, closed = [], []
    monkeypatch.setattr(runtime, "STALL_S", 0.0)

    async def query(prompt, options):
        runs.append(1)
        try:
            yield SystemMessage(subtype="api_retry", data={"attempt": 1, "max_retries": 10, "error_status": 529, "error": "overloaded"})
            if len(runs) == 1:
                yield SystemMessage(subtype="api_retry", data={"attempt": 2, "max_retries": 10, "error_status": None, "error": "unknown"})
                raise AssertionError("the query was not stopped")
            yield result({"title": "x", "n": 1})
        finally:
            closed.append(1)

    monkeypatch.setattr(runtime, "query", query)
    res, warnings = run(stage(tmp_path))
    said = [w.data["message"] for w in warnings]
    assert res.output == Out(title="x", n=1) and len(runs) == 2 and len(closed) == 2
    assert sum("did not answer a request (529" in m for m in said) == 2 and sum("running the stage again (1/2)" in m for m in said) == 1
    monkeypatch.setattr(runtime, "STALL_RERUNS", 0)
    runs.clear()
    with pytest.raises(StageError, match="got no answer"):
        run(stage(tmp_path))


def test_a_long_system_prompt_reaches_the_client_through_a_file(tmp_path):
    """rv32iv: the triage's spec and requirements (155 kB) moved to `Stage.shared` — the system prompt, an argument of the client's command
    line — and the stage could not start ("Argument list too long": Linux allows 128 kB for one argument)."""
    from pathlib import Path

    short = runtime.build_options(Stage(name="t", system_prompt="s", shared="spec " * 100, prompt="go", cwd=tmp_path), Config(), EventBus().scoped("t"))
    assert isinstance(short.system_prompt, str) and short.system_prompt.endswith("spec " * 100)
    big = Stage(name="t", system_prompt="s", shared="spec é " * 30_000, prompt="go", cwd=tmp_path)
    a = runtime.build_options(big, Config(), EventBus().scoped("t"))
    b = runtime.build_options(big, Config(), EventBus().scoped("t"))
    assert a.system_prompt["type"] == "file" and a.system_prompt == b.system_prompt  # (one file per prompt: the sessions share its cache entry)
    text = Path(a.system_prompt["path"]).read_text()
    assert text.startswith("s") and text.endswith("spec é " * 30_000)
    assert runtime._shape(a) == runtime._shape(b) != runtime._shape(short)
