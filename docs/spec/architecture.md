# Q3TUI Architecture

## Layers

```text
 ┌───────────────────────────────────────────────────────────────────────────┐
 │ CLI (click): run · status · approve · answer · gate · sign …  │  TUI       │
 └──────────────┬──────────────────────────────────────────────────┬─────────┘
                │            event bus (typed events) ◄─────────────┘
 ┌──────────────▼────────────────────────────────────────────────────────────┐
 │ Pipeline engine: flow (step graph), staleness (hashes), gates, fix loop,  │
 │ pipeline.json                                                             │
 ├───────────────────────────────────────────────────────────────────────────┤
 │ Step kinds: spec · vlsit_parse · vlsit_config · the rtl flow's own        │
 │   (rtl.rules, rtl.csr, rtl.rtl, …)  (each = ordered stages:              │
 │   deterministic / LLM / tool)                                             │
 └──────┬──────────────────────┬──────────────────────────┬──────────────────┘
        │ LLM stages           │ deterministic            │ tool runs
 ┌──────▼─────────┐   ┌────────▼──────────┐   ┌───────────▼────────────────────┐
 │ LLM runtime    │   │ HDL layer         │   │ Tools by role (tools.json)     │
 │ Claude Agent   │   │ filelists, pyslang│   │ lint · synth · sim · run ·     │
 │ SDK: query(),  │   │ parse, rule checks│   │ mutate · pdf                   │
 │ in-proc tools, │   │ loops, log parse  │   │ via env modules / setup script │
 │ structured out │   │                   │   │ (vendor adapters: q3tui.eda)   │
 └────────────────┘   └───────────────────┘   └─────────────────────────────────┘
```

## LLM stage contract

Implemented in `q3tui.llm.runtime`.

| Aspect | Rule |
|---|---|
| Harness | `claude_agent_sdk.query()` per stage. Sessions: `fresh` (a session per stage; stages communicate only through files) or `flow` (one persistent session for the whole flow), see [flows.md](flows.md) "Sessions"; team mode routes tasks to role sessions ([team.md](team.md)) |
| Model | `llm.model` (default `claude-sonnet-5-5`), `llm.effort`; per step `llm.steps` |
| Working dir | project root |
| Tools | explicit allow-list per stage. Read-only stages: `Read`, `Grep`, `Glob`. Code-writing stages add `Write`/`Edit` |
| Visibility | enforced with a `PreToolUse` hook: `deny_dirs` (e.g. the TB stages are denied `src/rtl`), `write_dirs` / `write_files`; `.q3tui/` is always denied. The hook is the guarantee; the prompt instruction is backup |
| Q3TUI tools | in-process MCP server `q3tui` (`mcp__q3tui__*`): design facts, safe glob, step tools. Tools the LLM calls to close its own loop |
| Permissions | `permission_mode="dontAsk"`; nothing outside the allow-list runs; `Bash` only for an allow-listed tool-role command |
| Output | pydantic model → JSON schema → `output_format`; validated on return, re-asked in the same session. `Stage.text_json`: the result as a JSON block in the reply, its schema in the message (after the SDK's structured output failed; and for stages that continue one session with different results) |
| Prompt cache | the cached prefix is the tool list (the SDK's structured output is a tool with the result's schema), the system prompt, then the conversation; it is read only when identical, up to where an earlier request ended. So: (1) **what is the same for every session of a kind of stage** (a triage's spec and requirements, the test writers' tb_top digest / rules / example) is `Stage.shared` — the end of the system prompt, read by the next session (the start of a message is never shared: rv32iv's 42 writers each wrote the same ~100k characters); sessions of one shape that start together start `STAGGER_S` after the first, so they read what it wrote; (2) **a stage that continues a session keeps its system prompt, its tool list and its result channel** (`text_json`) — a review that resumed its writer's session under the verifier's charter, or with another result schema, read nothing and wrote the whole conversation again (measured: 0 tokens read / 25k written, against 24.8k read / 339 written); `run_stage` warns when a stage continues a session of this run in another shape |
| Budget | optional `max_budget_usd` per stage; `llm.stage_token_budget` flags runaway stages; cost recorded per run |
| Logging | every SDK message → `.q3tui/runs/<id>/events.jsonl` |

## Tools

Steps call a **role** (`q3tui.eda.tools.run_role(tools, "lint", …)`), never a binary. The
tools file maps each role to a command template and a log parser; diagnostics are
normalised to `{severity, code, file, line, message}` and raw logs are kept in the step's
work dir. Output is streamed to the log, never held whole in memory: an identical line is kept 20 times and then
only counted, and past 32 MB only the last 4 MB are kept. The log notes each omission. A timeout (`tools.timeout_s`)
kills the tool's whole process tree. A capability a role lacks (`supports: [sva]`) makes the check **N/A**, never
passed. Details: [flows.md](flows.md) "Tools by role".

The older vendor adapters (`q3tui.eda`: `slang`, VCS) remain underneath: `q3tui design
check` uses them, and `tools.syntax` / `simulator` / `lint` / `debug` in `q3tui.yaml`
bind them.
