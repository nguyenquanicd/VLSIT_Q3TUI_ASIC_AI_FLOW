"""q3tui.yaml loading and schema. See docs/spec/config.md."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


Effort = Literal["low", "medium", "high", "xhigh", "max"]


class StepLLM(_Strict):
    """Model / effort for one step's LLM stages; unset = the global llm.model / llm.effort."""

    model: str | None = None  # null = the global model
    effort: Literal["default", "none", "low", "medium", "high", "xhigh", "max"] = "default"  # none = no effort (Haiku)


class StepModels(_Strict):
    """Per-step overrides (llm.steps.<step>); the spec flow's steps and rtl are listed, any other flow's steps are extra keys."""

    model_config = ConfigDict(extra="allow")
    spec: StepLLM = Field(default_factory=StepLLM)  # (medium, like the global default: at high one 6-minute think, 400k+ tokens)
    parse: StepLLM = Field(default_factory=StepLLM)
    config: StepLLM = Field(default_factory=StepLLM)
    rtl: StepLLM = Field(default_factory=StepLLM)
    tb: StepLLM = Field(default_factory=StepLLM)
    assistant: StepLLM = Field(default_factory=StepLLM)

    @model_validator(mode="after")
    def _extras(self):
        for k, v in list((self.__pydantic_extra__ or {}).items()):
            self.__pydantic_extra__[k] = v if isinstance(v, StepLLM) else StepLLM.model_validate(v)
        return self


STEP_LLM_KEYS = tuple(StepModels.model_fields)


def uses_effort(model: str, provider: str = "claude") -> bool:
    """Whether the model takes an effort (llm/models.py): Claude models but Haiku 4.5 (its thinking is capped by
    llm.thinking_budget instead); another provider's model when it reasons."""
    from q3tui.llm.models import efforts_for

    return bool(efforts_for(provider, model)[0])


class LLMConfig(_Strict):
    # where the stages' requests go (q3tui/llm/provider.py): claude = the Claude Code login; claude_api = the Claude API or an
    # endpoint that speaks it; openai = a ChatGPT subscription; openai_api = the OpenAI API or an endpoint that speaks it
    provider: Literal["claude", "claude_api", "openai", "openai_api"] = "claude"
    api_base: str | None = None  # claude_api / openai_api: the endpoint (null = the official API); keys: ~/.q3tui/keys.env
    model: str = "claude-sonnet-5-6"
    fallback_model: str | None = None
    effort: Literal["low", "medium", "high", "xhigh", "max"] | None = "medium"  # null for models without effort (Haiku 4.5); medium by default
    # (user decision: rv32iv's tb at high thought 3.25M of its 5.06M output tokens)
    # models without effort think without limit by default (a 2.5-minute review on Haiku):
    # cap their extended thinking at this many tokens; 0 = no thinking; null = model default
    thinking_budget: int | None = Field(6000, ge=0)
    max_turns: int = 60
    # Optional, shared across processes. One non-refundable reservation per SDK
    # invocation (including retries). A new run needs an explicitly new ledger.
    dispatch_ledger: str | None = None
    dispatch_limit: int = Field(1, ge=1)
    enforce_turns: bool = False
    wait_for_reset: bool = True
    max_budget_usd: float | None = None
    # every tool result is re-sent on every later turn: cap what one call returns (characters)
    tool_output_limit: int = Field(6000, ge=500)
    # no longer used — like Claude Code, thinking is never cut short and the effort never lowered (kept so existing
    # configs still load); llm.timeout_s bounds a stage
    runaway_thinking_tokens: int | None = None
    runaway_seconds: float | None = None
    # warn when one stage reads more than this many input tokens (cache included): a sign of a runaway loop
    stage_token_budget: int | None = Field(1_000_000, ge=10_000)
    # per-step model / effort (e.g. Sonnet for parse, Haiku for doc)
    steps: StepModels = Field(default_factory=StepModels)

    def for_stage(self, step: str | None, stage: str) -> "LLMConfig":
        """This config with the model / effort of the step that runs `stage`; the step's set value wins over the
        global llm.model / llm.effort."""
        entry = getattr(self.steps, step, None) if step else None
        entries = [entry] if isinstance(entry, StepLLM) else []
        model = next((e.model for e in entries if e.model), None) or self.model
        effort_set = next((e.effort for e in entries if e.effort != "default"), None)
        from q3tui.llm.models import efforts_for, fit_effort

        levels = efforts_for(self.provider, model)[0]
        if effort_set is not None:
            effort = None if effort_set == "none" else effort_set
        elif model != self.model:  # another model, effort not set for it: what that model supports
            effort = (self.effort or "medium") if levels else None
        else:
            effort = self.effort
        effort = fit_effort(effort, levels)  # a level the model does not take: its highest one below
        if model == self.model and effort == self.effort:
            return self
        return self.model_copy(update={"model": model, "effort": effort})
    # like Claude Code: no time limit per LLM stage (null); a number only if you want one
    timeout_s: int | None = None
    env: dict[str, str] = Field(default_factory=dict)


class ToolBinding(_Strict):
    adapter: str
    bin: str | None = None
    extra_args: list[str] = Field(default_factory=list)
    rules_file: str | None = None
    modules: list[str] = Field(default_factory=list)  # loaded in addition to tools.modules


class ToolRole(_Strict):
    """A tool the flows use by role (lint, synth, sim, mutate, …), described in `tools.json` / `tools.roles`: the command
    to run and how to read its log. Placeholders in `cmd`: {top} {filelist} {files} {incdirs} {workdir} {project} and any
    the step passes (docs/spec/flows.md "Tools")."""

    cmd: str
    parse: str | dict = "generic"  # vcs | dc | verilator | yosys | iverilog | vivado | verible | generic, or {"error": [regex], "warning": [regex]}
    description: str = ""  # shown to the LLM stage that may run it
    cwd: str | None = None  # default: the step's working directory
    timeout_s: int | None = None  # default: tools.timeout_s
    env: dict[str, str] = Field(default_factory=dict)
    modules: list[str] = Field(default_factory=list)
    ok_returncodes: list[int] = Field(default_factory=lambda: [0])
    supports: list[str] = Field(default_factory=list)  # capabilities, e.g. ["sva"]; a missing one is reported as N/A
    # the text of a script the command reads ({script} in cmd), written by Q3TUI with the same placeholders filled (other braces, e.g. Tcl's, stay):
    # e.g. the `wave` role's simulator commands that dump the signals of a debug run
    script: str = ""


class ToolsConfig(_Strict):
    file: str | None = None  # tools.json / tools.yaml (default: <project>/config/tools.json|yaml, then $Q3TUI_HOME/)
    roles: dict[str, ToolRole] = Field(default_factory=dict)  # inline roles (override the file's)
    syntax: ToolBinding = ToolBinding(adapter="slang")
    simulator: ToolBinding = ToolBinding(adapter="vcs", bin="vcs")
    lint: ToolBinding = ToolBinding(adapter="spyglass", bin="sg_shell")
    debug: ToolBinding = ToolBinding(adapter="verdi", bin="verdi")
    timeout_s: int = 600
    setup_script: str | None = None
    modules: list[str] = Field(default_factory=list)  # `module load` before every tool
    modules_init: str | None = None  # default: $MODULESHOME/init/bash


class ProjectConfig(_Strict):
    """Folder names of a project (docs/spec/project-layout.md); all relative to the project root."""

    spec_dir: str = "spec"  # your spec documents, intent.md, template.yaml, spec.md, ref/
    config_dir: str = "config"  # tools.json, pdks.json, rtl_rules.md, skills/, sanity/<role>_knowledge.md
    constraints_dir: str = "constraints"  # constraints/sdc/ (more kinds when a flow writes them)
    schemas_dir: str = "schemas"  # generated JSON artifacts, questions/<step>.*
    reviews_dir: str = "reviews"  # yours: reviews and sign-offs, kept on reset
    reports_dir: str = "reports"  # readable results rendered by code
    docs_dir: str = "docs"  # the final specification only
    src_dir: str = "src"
    rtl_dir: str = "src/rtl"
    tb_dir: str = "src/tb"
    fpga_src_dir: str = "src/fpga"  # the FPGA flow's own sources: memory initialization files (fpga_port makes them)
    build_dir: str = "build"  # disposable tool output
    tools_dir: str = "tools"  # programs a flow installs for itself (the dv flow's prepare: a compiler, an ISS); not versioned
    syn_dir: str = "build/syn"  # build/syn/{fpga,asic}
    sim_dir: str = "build/sim"
    state_dir: str = ".q3tui"
    req_dir: str = "req"
    arch_dir: str = "arch"
    model_dir: str = "model"


class PipelineConfig(_Strict):
    # Steps with a review gate. Unset: the flow's own (flows/*.yaml `gate:`); set: replaces them (step ids of the flow).
    gates: list[str] = Field(default_factory=list)
    auto_approve: bool = False  # approve review gates automatically (stops for blocking questions)
    # unattended: approve every gate, answer every question with its default and accept proposals
    auto_answer: bool = False
    max_fix_iterations: int = Field(5, ge=1, le=20)
    # a decision made in a later step for an earlier one (an answer that belongs in the spec): end_of_run = collected and applied once, when
    # the run's own work is done (the earlier step and the steps behind it update once); at_once = the run goes back at once, for every one
    # (rv32iv: 9 spec updates, each re-parsing and updating the tests behind it) — docs/spec/pipeline.md "Decisions for earlier steps"
    decisions_upstream: Literal["end_of_run", "at_once"] = "end_of_run"
    escalate_after_repeats: int = Field(2, ge=1, le=10)
    # A flow name (built-in `vlsit`, or a file in <project>/flows/ or ~/.q3tui/flows/) or a path to a flow file
    # (docs/spec/flows.md).
    flow: str = "spec"
    # the flows whose steps make the design (spec … RTL): a run changes the design only while no run of another flow is in a step
    # (docs/spec/pipeline.md "Runs of several flows")
    design_flows: list[str] = Field(default_factory=lambda: ["rtl"])
    # LLM sessions: null = the flow's (`session:` in the flow file); "flow" = one persistent session for the whole flow
    # (like one Claude Code conversation), "fresh" = a session per stage
    session: Literal["flow", "fresh"] | None = None
    # per-step options on top of the flow file's (`options:` of the step): {parse: {auto_confirm: true}, rtl: {max_fix_rounds: 12}}
    step_options: dict[str, dict] = Field(default_factory=dict)
    # per-step overrides of the flow file's `view` / `pass` / `notes`: {rtl: {pass: ["exists rtl/*.sv"], notes: "..."}} (TUI: /step)
    step_flow: dict[str, dict] = Field(default_factory=dict)
    # per-step gate mode overrides: human | auto | auto_answer | none (flow files set the defaults; TUI: /gate)
    gate_modes: dict[str, Literal["human", "auto", "auto_answer", "none"]] = Field(default_factory=dict)
    # confirm a step's own reviewable items (flagged requirements, changed parameters, …) without asking — a human
    # gate still stops for Approve, but Approve itself no longer refuses for unconfirmed items (engine.approve,
    # StepDef.pending_reviews). Narrower than auto_approve/auto_answer (TUI Settings → General); a per-step
    # `options: {parse: {auto_confirm: true}}` still overrides this one step.
    auto_confirm_reviews: bool = False
    # Q3TUI's own record of the project: a version when a step finishes and when a flow passes, in .q3tui/history/ (never pushed; your own
    # git is not touched) — docs/spec/history.md
    history: bool = True
    # the full unattended run (`q3tui auto`, TUI /auto): these flows in order, until each passed with the RTL as it is at the end — a flow that
    # changed the RTL makes the ones that passed before run again (docs/spec/pipeline.md "Full unattended runs"); a flow runs at most
    # chain_max_runs times
    chain: list[str] = Field(default_factory=lambda: ["spec", "rtl", "dv", "sanity", "fpga"])
    chain_max_runs: int = Field(3, ge=1, le=10)


class SpecConfig(_Strict):
    self_review: bool = True  # second LLM pass that critiques and revises the draft


class RTLConfig(_Strict):
    max_fix_attempts: int = Field(3, ge=0, le=10)  # extra rounds when Q3TUI's own checks (lint, synthesis) still fail
    parallel: int = Field(4, ge=1, le=16)  # modules written at once
    max_turns: int = Field(60, ge=5, le=400)  # agent turns per module (write, compile, fix)


class TBConfig(_Strict):
    """The dv flow's `tb` step."""

    economy: bool = False  # compact new group plans and use low effort for routine writing only
    register_vectors: bool = False  # optional, project-supplied schemas/tb_vectors.json
    max_fix_attempts: int = Field(3, ge=0, le=10)  # extra rounds when the plan / TB checks still fail
    max_turns: int = Field(30, ge=5, le=400)  # agent turns per TB stage
    tests_per_agent: int = Field(6, ge=1, le=100)  # test cases per agent (agents run in parallel)
    review_rounds: int = Field(1, ge=0, le=5)  # plain testbench: fix rounds after the fresh test-quality reviewer (0 = no review)
    mutants: int = Field(20, ge=0, le=500)  # signoff: requirement-matched bugs injected into a copy of the RTL (0 = no mutation testing)
    mutation_threshold: float = Field(0.85, ge=0.0, le=1.0)  # signoff: the score a requirement needs (caught / (compiled − equivalent))
    mutation_hand_back: bool = True  # signoff: a bug no test catches goes back to tb (or testplan) as a change request
    # functional coverage (docs/spec/dv-flow.md "Functional coverage"): the DV spec's covergroups per group, measured from the logs of the passing
    # tests; below the goal, each group's holes go back to testplan until the goal is reached or coverage_rounds rounds are used
    coverage: bool = True
    coverage_goal: float = Field(100.0, ge=0.0, le=100.0)
    coverage_rounds: int = Field(3, ge=0, le=20)
    coverage_stop_flat: bool = False  # also stop at a round that did not raise the score (False: on to the goal or the last round)
    # prepare: a tool the build needs that is not found is installed into the project's tools/ (the LLM's recipe — a prebuilt release or the source
    # built with --prefix —, run by code; no root, no system package manager); a failed install is a question for you
    auto_install: bool = True
    install_timeout_s: int = Field(3600, ge=60, le=6 * 3600)  # each step of a recipe (a toolchain built from source takes minutes)
    parallel: int = Field(4, ge=1, le=32)  # test-case agents at once
    # simulate: a test that passed is not run again while nothing its run depends on changed since (the RTL, the testbench but the other tests,
    # its own test file, its programs and plusargs, the simulator commands): its result, coverage and evidence are kept; True = every run runs
    # every test (rv32iv: each batch of a streamed plan re-ran all 230 tests, ~45 min, for the few new ones)
    rerun_passed: bool = False
    sim_parallel: int | None = Field(None, ge=1, le=256)  # simulations at once (`simulate`); None = 80 % of the CPU cores (`sim_jobs`)
    # strict planning (docs/spec/dv-flow.md "Strict planning"): every expected value and n/a quotes the spec (checked by code), numbers come
    # from a quote / the parameters / a formula code computes, small fresh verifier calls vote on each test, and what fails goes back to its
    # group while a round still fixes something — for a weaker model: more rounds, the same plan. normal = the faster path
    rigor: Literal["normal", "strict"] = "normal"
    rigor_rounds: int = Field(12, ge=1, le=50)  # strict: the most check-and-fix rounds (they stop earlier when a round fixes nothing)
    verify_votes: int = Field(3, ge=1, le=7)  # strict: verifier calls per test (two that agree settle it); a majority flags a row
    # streaming (plain testbench): the plan grows in waves, each test is shown as soon as it is checked, you approve it, and the approved tests
    # are built and simulated while the planning goes on (docs/spec/dv-flow.md "Streaming")
    stream: bool = False
    first_wave: int = Field(3, ge=1, le=50)  # stream: tests per group in the first wave (the group's main normal behaviour)
    wave_tests: int = Field(6, ge=1, le=50)  # stream: new tests per group in each later wave (what is still missing)
    # stream: the approved tests of at most this many plan groups are written per tb run, then compiled and simulated, then the next ones
    # (the first results in minutes, not after the whole plan is written); 0 = all at once
    batch_groups: int = Field(1, ge=0, le=100)
    rigor_piece: int = Field(24, ge=3, le=200)  # strict: matrix cells (or problems) per planning call (one function is 3 cells)

    def sim_jobs(self) -> int:
        import os

        return self.sim_parallel or max(1, int((os.cpu_count() or 1) * 0.8))


class TeamConfig(_Strict):
    """M10 (docs/spec/team.md): every role's tasks go to that role's one persistent session."""

    enabled: bool = False
    # markdown sections at least this long are sent once per session, then referenced (0 = never deduped)
    dedupe_chars: int = Field(300, ge=0)
    # unit-level work (a module's RTL, a block's model, a unit's plan / testbench): own = its own small session (resumed
    # for its fixes); role = the role's one session (grew to hundreds of k tokens on rv32im)
    unit_sessions: Literal["own", "role"] = "own"
    # parallel tasks of a role (independent units of one level) fork its session at its last idle point (else they
    # queue for it: 17 rv32im units' RTL written one after another)
    fork: bool = True


class TuiConfig(_Strict):
    icons: Literal["unicode", "nerd", "ascii"] = "unicode"  # nerd: for "… Nerd Font Mono" fonts; ascii: any font
    # the TUI's own chrome (legend, result banners, …) only — never the LLM-generated content (spec, RTL, docs, chat),
    # which stays whatever language its prompt uses (q3tui.tui.i18n)
    language: Literal["en", "vi", "ko"] = "en"


class McpServerEntry(_Strict):
    name: str
    type: Literal["http", "sse", "stdio"]
    url: str | None = None
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    headers: dict[str, str] = Field(default_factory=dict)


class Config(_Strict):
    llm: LLMConfig = LLMConfig()
    project: ProjectConfig = ProjectConfig()
    pipeline: PipelineConfig = PipelineConfig()
    spec: SpecConfig = SpecConfig()
    rtl: RTLConfig = RTLConfig()
    tb: TBConfig = TBConfig()
    team: TeamConfig = TeamConfig()
    tools: ToolsConfig = ToolsConfig()
    tui: TuiConfig = TuiConfig()
    mcp_servers: list[McpServerEntry] = Field(default_factory=list)

    # Where this config came from; not part of the file schema.
    source: str | None = Field(default=None, exclude=True)
    explicit_path: str | None = Field(default=None, exclude=True)  # (--config, absolute: the TUI's background runs get it too)

    def role_context_limit(self, step: str | None = None) -> int:
        """Resolve at dispatch so switching models never pins a saved numeric default."""
        entry = getattr(self.llm.steps, step, None) if step else None
        override = entry.model if isinstance(entry, StepLLM) else None
        model = (override or self.llm.model).lower().rsplit("/", 1)[-1]
        if model.startswith(("gpt-", "chatgpt-", "codex", "o1", "o3", "o4")):
            return 270_000
        if model.startswith("claude-") and (override or "model" in self.llm.model_fields_set):
            return 400_000
        return 270_000 if self.llm.provider in ("openai", "openai_api") else 400_000


CONFIG_FILENAME = "q3tui.yaml"


def q3tui_home() -> Path:
    return Path(os.environ.get("Q3TUI_HOME", "~/.q3tui")).expanduser()


def _expand(value: Any) -> Any:
    if isinstance(value, str):
        return os.path.expandvars(os.path.expanduser(value)) if ("$" in value or value.startswith("~")) else value
    if isinstance(value, dict):
        return {k: _expand(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_expand(v) for v in value]
    return value


def config_layers(explicit: str | Path | None = None, cwd: Path | None = None) -> list[Path]:
    """Config files merged in order (later wins): user file, project file, then --config / $Q3TUI_CONFIG."""
    layers: list[Path] = []
    for candidate in (q3tui_home() / CONFIG_FILENAME, (cwd or Path.cwd()) / CONFIG_FILENAME):
        if candidate.is_file() and candidate.resolve() not in [l.resolve() for l in layers]:
            layers.append(candidate)
    override = explicit or os.environ.get("Q3TUI_CONFIG")
    if override:
        path = Path(override).expanduser()
        if not path.is_file():
            source = "--config" if explicit else "$Q3TUI_CONFIG"
            raise FileNotFoundError(f"{source} file not found: {path}")
        if path.resolve() not in [l.resolve() for l in layers]:
            layers.append(path)
    return layers


def find_config(explicit: str | Path | None = None, cwd: Path | None = None) -> Path | None:
    """The highest-priority config file (for display); see config_layers for merging."""
    layers = config_layers(explicit, cwd)
    return layers[-1] if layers else None


def _merge(base: dict, over: dict) -> dict:
    out = dict(base)
    for k, v in over.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


# settings of the removed `units` / `steps` flows and of the tb step: still in older config files, ignored
_REMOVED = {None: ("requirements", "req", "arch", "model", "sim", "triage", "units", "lanes"),
            "pipeline": ("parallel_rtl_tb", "parallel_multi_agent"),
            "project": ("requirements_dir", "signoff_dir"),
            "team": ("max_context",),
            "rtl": ("rules", "review", "use_vcs", "language", "lint"),
            "tb": ("checks_per_agent", "stimulus_chars_per_agent", "session_max_turns", "use_vcs", "timeout_cycles", "seed")}
_REMOVED_STEP_MODELS = ("req", "arch", "model", "vplan", "tb_checker", "tb_stimulus", "triage", "triage_investigator")


def _legacy(layer: dict) -> dict:
    """Older config files: the settings of the removed flows are dropped (the schema rejects unknown keys)."""
    old_lanes = layer.get("lanes")  # (the lanes were removed: their design flows are pipeline.design_flows now)
    if isinstance(old_lanes, dict) and old_lanes.get("design_flows") and isinstance(layer.get("pipeline") or {}, dict):
        layer = {**layer, "pipeline": {"design_flows": old_lanes["design_flows"], **(layer.get("pipeline") or {})}}
    layer = {k: v for k, v in layer.items() if k not in _REMOVED[None]}
    for section, keys in _REMOVED.items():
        if section and isinstance(layer.get(section), dict):
            layer[section] = {k: v for k, v in layer[section].items() if k not in keys}
    steps = (layer.get("llm") or {}).get("steps") if isinstance(layer.get("llm"), dict) else None
    if isinstance(steps, dict):
        layer["llm"] = {**layer["llm"], "steps": {k: v for k, v in steps.items() if k not in _REMOVED_STEP_MODELS}}
    return layer


def load_config(explicit: str | Path | None = None, cwd: Path | None = None, overrides: dict | None = None) -> Config:
    """Defaults <- ~/.q3tui/q3tui.yaml <- <project>/q3tui.yaml <- --config <- overrides (e.g. --model)."""
    data: dict = {}
    layers = config_layers(explicit, cwd)
    for path in layers:
        layer = yaml.safe_load(path.read_text()) or {}
        if not isinstance(layer, dict):
            raise ValueError(f"{path}: top level must be a mapping")
        data = _merge(data, _legacy(layer))
    if overrides:
        data = _merge(data, overrides)
    try:
        cfg = Config.model_validate(_expand(data))
    except ValueError as exc:
        raise ValueError(f"invalid config ({' + '.join(map(str, layers)) or 'defaults'}): {exc}") from exc
    names = [str(p) for p in layers] + (["command line"] if overrides else [])
    cfg.source = " + ".join(names) if names else "<defaults>"
    if explicit:
        cfg.explicit_path = str(Path(explicit).expanduser().resolve())
    return cfg
