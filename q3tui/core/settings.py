"""User-facing settings: one registry for the TUI settings dialog, the assistant and `ops`.

Each setting is a dotted path into `Config` (e.g. "llm.effort"). Values are validated
against the real config schema before they are applied (see ops.apply_settings).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from q3tui.llm.models import CLAUDE_MODELS
from q3tui.llm.provider import PROVIDERS

MODELS = list(CLAUDE_MODELS)  # the static list; the settings dialog asks the provider for its own (llm/models.py)
KEYS = "keys."  # + NAME: a provider key (core/keys.py) — saved to ~/.q3tui/keys.env, never q3tui.yaml
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
GATES = ["spec", "parse", "config", "rtl", "tb"]
STEP_LABELS = (("spec", "Spec"), ("parse", "Parse"), ("config", "Config"), ("rtl", "RTL"), ("tb", "TB"), ("assistant", "Assistant"))


@dataclass(frozen=True)
class Setting:
    path: str
    label: str
    kind: str  # bool | int | float | text | lines | choice | multi | secret (a key: shown as set / not set, never its value)
    help: str = ""
    choices: tuple = ()  # (value, label) for choice / multi
    nullable: bool = False  # empty / "none" = null
    none_label: str = "none"  # how null is shown in the dialog (e.g. "default")
    hidden: bool = False  # not in the dialog (the assistant and ops still have it)
    default: Any = None  # a step option of a step this flow does not have (another flow's): what it is when q3tui.yaml sets nothing


@dataclass(frozen=True)
class Tab:
    id: str
    title: str
    settings: tuple[Setting, ...] = field(default_factory=tuple)


def step_model_settings(key: str, label: str) -> tuple[Setting, Setting]:
    return (Setting(f"llm.steps.{key}.model", f"{label}: model", "choice",
                    "" if key != "spec" else "Unset = the model of the LLM tab. Each step can use its own model, e.g. Sonnet "
                    "where precision matters, Haiku for mechanical work.",
                    tuple(MODELS), nullable=True, none_label="default (LLM tab)"),
            Setting(f"llm.steps.{key}.effort", f"{label}: effort", "choice", "",
                    (("default", "default"), ("none", "none (Haiku)"), *((e, e) for e in EFFORTS))))


TABS: tuple[Tab, ...] = (
    Tab("general", "General", (
        Setting("pipeline.auto_approve", "Auto-approve reviews", "bool",
                "Review gates approve themselves; a gate with blocking questions still stops and asks."),
        Setting("pipeline.auto_answer", "Auto-answer (unattended)", "bool",
                "Run start to finish without stopping: every gate approves itself, every question (blocking too) takes "
                "its default, and proposals are accepted as suggested."),
        Setting("pipeline.gates", "Review gates", "multi", "Steps that stop for your review before the next step runs "
                "(the Gates tab sets the mode of each: human, auto, auto-answer, none).",
                tuple((g, g) for g in GATES), hidden=True),
        Setting("pipeline.max_fix_iterations", "Fix loop iterations", "int",
                "How many times verify → fixes → verify may repeat before stopping."),
        Setting("pipeline.escalate_after_repeats", "Escalate after", "int",
                "A bug classified the same way this many times is handed to you instead of fixed again."),
        Setting("pipeline.auto_confirm_reviews", "Auto-confirm reviews", "bool",
                "Confirm a step's own reviewable items (flagged requirements, changed parameters, …) without asking. "
                "A human gate still stops for Approve; Approve itself no longer refuses for unconfirmed items. "
                "Narrower than Auto-approve / Auto-answer above — gates still stop, only per-item review is skipped."),
        Setting("tui.icons", "Icons", "choice",
                "Status icons: unicode (✔ ⚑ ◐ …), nerd (for a \"… Nerd Font Mono\" font), ascii (any font).",
                (("unicode", "unicode  ✔ ⚑ ◐ ★"), ("nerd", "nerd font  \uf00c \uf024 \uf110 \uf005"), ("ascii", "ascii  + # ~ *"))),
        Setting("tui.language", "Language", "choice",
                "The TUI's own chrome (legend, result banners) — never LLM-generated content (spec, RTL, docs, chat), "
                "which stays whatever language its prompt uses.",
                (("en", "English"), ("vi", "Tiếng Việt"), ("ko", "한국어"))),
    )),
    Tab("llm", "LLM", (
        Setting("llm.model", "Model", "choice", "Used by every LLM stage from the next stage on.", tuple(MODELS)),
        Setting("llm.effort", "Effort", "choice", "How hard the model thinks (Opus/Sonnet/Fable). None for Haiku 4.5.",
                tuple((e, e) for e in EFFORTS), nullable=True),
        Setting("llm.thinking_budget", "Thinking budget (tokens)", "int",
                "Only for models without effort (Haiku 4.5): caps thinking. 0 = off, empty = model default.", nullable=True),
        Setting("llm.max_budget_usd", "Max $ per stage", "float", "Stop a stage that costs more (empty = no limit).", nullable=True),
        Setting("llm.tool_output_limit", "Tool output limit (chars)", "int",
                "What one tool call may return; results are re-sent every later turn, so long ones are cut (head + tail)."),
        Setting("llm.stage_token_budget", "Token warning per stage", "int",
                "Warn when one stage reads more input tokens than this (cache included; empty = never).", nullable=True),
        Setting("llm.timeout_s", "Stage timeout (s)", "int", "Wall-clock limit per LLM stage (empty: none, like Claude Code).",
                nullable=True, none_label="no limit"),
        Setting("llm.fallback_model", "Fallback model", "text", "Used when the model is overloaded (empty = none).", nullable=True),
    )),
    Tab("provider", "Provider", (
        Setting("llm.provider", "Provider", "choice",
                "Where the LLM stages' requests go. The OpenAI providers run through a local LiteLLM gateway that Q3TUI starts "
                "(`q3tui gateway status`). Switching provider also switches a model the new one does not have.",
                PROVIDERS),
        Setting("llm.api_base", "API base", "text",
                "Claude API / OpenAI API compatible: the endpoint, e.g. https://my-gateway/v1 (empty = the official API).",
                nullable=True),
        Setting(KEYS + "ANTHROPIC_API_KEY", "Claude API key", "secret",
                "For Claude API compatible. Saved to ~/.q3tui/keys.env (mode 600), never to q3tui.yaml; empty = unchanged.", nullable=True),
        Setting(KEYS + "OPENAI_API_KEY", "OpenAI API key", "secret",
                "For OpenAI API compatible. Saved to ~/.q3tui/keys.env (mode 600), never to q3tui.yaml; empty = unchanged.", nullable=True),
    )),
    Tab("team", "Team", (
        Setting("team.enabled", "Team mode", "bool",
                "Each role (architect: spec · designer: RTL · verifier: testbench) keeps one Claude session across tasks, "
                "runs and restarts: it reads the project once (then from the prompt cache) and remembers why it wrote "
                "what it wrote. Off = every LLM task starts a fresh session with only its own prompt. Reviewers always "
                "run fresh. `q3tui team status` / `team reset` to see or restart the sessions."),
        Setting("team.unit_sessions", "Unit sessions", "choice",
                "Unit-level work (one module's RTL, one group of tests). own = its own small session, resumed for that "
                "unit's fixes; role = all in the role's one session (grows to hundreds of k tokens on a large design).",
                (("own", "own — a small session per unit (recommended)"), ("role", "role — the role's one session"))),
        Setting("team.fork", "Fork for parallel tasks", "bool",
                "Parallel tasks of a role fork its session at its last idle point; off = they queue for it (one at a time)."),
        Setting("team.max_context", "Compact at (tokens)", "int",
                "A role session compacts itself after the task that passes this many tokens (empty = Claude's own "
                "auto-compaction when the context fills up).", nullable=True, none_label="auto"),
        Setting("team.dedupe_chars", "Dedupe sections over (chars)", "int",
                "Markdown sections at least this long are sent once per session, then referenced (0 = never)."),
        Setting("pipeline.session", "Flow session", "choice",
                "fresh = a session per stage (team mode applies); flow = one session for the whole flow (team mode does "
                "not apply; reviewers still run fresh). Unset = what the flow file says.",
                (("fresh", "fresh — per stage"), ("flow", "flow — one session for the whole flow")),
                nullable=True, none_label="the flow's"),
    )),
    Tab("spec", "Spec", (
        Setting("spec.self_review", "Self-review", "bool",
                "A second pass that checks the draft for ambiguities and returns only its changes. Off = faster drafts."),
    )),
    Tab("rtl", "RTL", (
        Setting("rtl.parallel", "Modules in parallel", "int", "Modules written at once."),
        Setting("rtl.max_fix_attempts", "Fix rounds", "int", "Extra rounds when lint or synthesis still fail."),
        Setting("rtl.max_turns", "Turns per module", "int", "Agent turns for one module (write, compile, fix)."),
    )),
    Tab("tb", "TB", (
        Setting("tb.tests_per_agent", "Tests per agent", "int", "Test cases written by one agent; agents run in parallel."),
        Setting("tb.parallel", "Agents at once", "int", "How many test-case agents run in parallel."),
        Setting("tb.max_fix_attempts", "Fix rounds", "int", "Extra rounds when the plan or TB checks still fail."),
        Setting("tb.max_turns", "Turns per stage", "int", "Agent turns for one TB stage."),
        Setting("tb.review_rounds", "Quality review rounds", "int", "Plain testbench: a fresh reviewer checks each test case can fail on a DUT bug; "
                "fix rounds for its findings (0 = no review)."),
        Setting("tb.rigor", "Plan rigor", "choice", "Test plan: normal, or strict for a weaker model — every expected value quotes the spec "
                "(checked by code), numbers are computed by code, small verifier calls vote on each test, rounds until clean. Slower, same plan.",
                (("normal", "normal — faster"), ("strict", "strict — for a weaker model"))),
        Setting("tb.rigor_rounds", "Strict rounds", "int", "Strict plan: the most check-and-fix rounds (they stop when a round fixes nothing)."),
        Setting("tb.verify_votes", "Verifier votes", "int", "Strict plan: verifier calls per test; two that agree settle it."),
        Setting("tb.rigor_piece", "Cells per call", "int", "Strict plan: matrix cells (or problems) per planning call."),
        Setting("tb.stream", "Stream the plan", "bool", "Plain testbench: the plan grows in waves; each test shows as soon as it is checked, you approve it "
                "(or send it back with a comment), and the approved tests are built and simulated while the planning goes on."),
        Setting("tb.first_wave", "First wave", "int", "Stream: tests per group in the first wave (the group's main normal behaviour)."),
        Setting("tb.wave_tests", "Tests per wave", "int", "Stream: new tests per group in each later wave (what is still missing)."),
        Setting("tb.batch_groups", "Groups per build", "int", "Stream: the approved tests of this many groups are written, compiled and "
                "simulated before the next ones (0 = all at once)."),
        Setting("tb.mutants", "Mutants", "int", "Sign-off: bugs injected into a copy of the RTL to show the tests can fail (0 = no mutation testing)."),
        Setting("tb.mutation_threshold", "Mutation threshold", "float", "Sign-off: the share of the bugs a requirement's tests must catch (0.85)."),
        Setting("tb.mutation_hand_back", "Hand back missed bugs", "bool", "Sign-off: a bug no test catches becomes a change request for the testbench."),
        Setting("tb.coverage", "Functional coverage", "bool", "The DV spec's covergroups (one per test plan group), measured from every passing test."),
        Setting("tb.coverage_goal", "Coverage goal", "float", "Functional coverage (%) the regression must reach; below it the holes go back to the test plan."),
        Setting("tb.auto_install", "Install missing tools", "bool", "Prepare: a tool the test programs' build needs that is not found is downloaded "
                "or built into the project's tools/ folder (asked about only when that fails)."),
        Setting("tb.install_timeout_s", "Install step time limit", "int", "Prepare: seconds each step of a tool's install may take."),
        Setting("tb.coverage_rounds", "Coverage rounds", "int", "The most rounds of holes handed back to the test plan: it runs until the "
                "coverage goal is reached or these rounds are used."),
        Setting("tb.coverage_stop_flat", "Stop when coverage stalls", "bool", "Also stop the coverage rounds at a round that did not raise the "
                "score (off: on to the goal or the last round)."),
        Setting("tb.rerun_passed", "Re-run passed tests", "bool", "Simulate: run every test each time, also the ones that passed and whose "
                "RTL, testbench, test file and programs did not change since (off: their result is kept)."),
        Setting("tb.sim_parallel", "Simulations at once", "int", "How many test simulations run in parallel. "
                "Empty = 80 % of the CPU cores.", nullable=True, none_label="80% of cores"),
    )),
    Tab("models", "Models per step", tuple(
        s for key, label in STEP_LABELS for s in step_model_settings(key, label))),
)

_STEP_TABS = ("spec", "rtl", "tb")  # per-step settings tabs (config sections), shown when the flow has that step


STEP_OPTIONS = "pipeline.step_options."  # + <step>.<key>: a step's option, shown by a flow's add-on (addons.AddonAPI.setting)


def is_step_option(path: str) -> bool:
    return path.startswith(STEP_OPTIONS) and path.count(".") == 3


def tabs_for(steps: list[tuple[str, str]] | None = None, extra=()) -> tuple[Tab, ...]:
    """The dialog's tabs for a flow whose steps are `(id, label)`; None = the spec flow's steps. `extra`: the flow's step options."""
    rows = list(steps) if steps is not None else [(k, l) for k, l in STEP_LABELS if k != "assistant"]
    have = {k for k, _ in rows}
    keep = [t for t in TABS if t.id != "models" and (t.id not in _STEP_TABS or t.id in have)]
    for step in dict.fromkeys(x.path.split(".")[2] for x in extra):  # a flow's step options: the step's own tab
        opts = tuple(x for x in extra if x.path.split(".")[2] == step)
        at = next((i for i, t in enumerate(keep) if t.id == step), None)  # a step with a config tab too (rtl, tb): one tab
        if at is None:
            keep.append(Tab(step, step, opts))
        else:
            keep[at] = Tab(step, keep[at].title, keep[at].settings + opts)
    models = Tab("models", "Models per step", tuple(x for k, l in [*rows, ("assistant", "Assistant")] for x in step_model_settings(k, l)))
    return (*keep, models)


def find(path: str, extra=()) -> Setting | None:
    """The setting at `path`; llm.steps.<any step>.model|effort exist for every step of every flow; `extra`: the flow's step options."""
    if path in BY_PATH:
        return BY_PATH[path]
    for x in extra:
        if x.path == path:
            return x
    parts = path.split(".")
    if len(parts) == 4 and parts[:2] == ["llm", "steps"] and parts[3] in ("model", "effort"):
        return step_model_settings(parts[2], parts[2])[0 if parts[3] == "model" else 1]
    return None


BY_PATH = {s.path: s for t in TABS for s in t.settings}
GATE_MODES = (("human", "human — stops for your review"), ("auto", "auto — approves itself (blocking questions still stop it)"),
              ("auto_answer", "auto-answer — unattended: approves, questions take their defaults"), ("none", "none — no review gate"))


def get_value(cfg, path: str) -> Any:
    obj = cfg
    for part in path.split("."):
        if isinstance(obj, dict) or obj is None:  # pipeline.step_options.<step>.<key>: absent = the flow file's value (see Ops.settings)
            obj = None if obj is None else obj.get(part)
            continue
        if not hasattr(obj, part) and path.startswith("llm.steps."):  # a step of another flow, no override set yet
            from q3tui.core.config import StepLLM

            obj = StepLLM()
            continue
        obj = getattr(obj, part)
    return obj


def current(cfg, tabs: tuple[Tab, ...] | None = None) -> dict[str, Any]:
    """Every setting's value; a key (kind secret) is never read back: None (the dialog shows whether it is set)."""
    return {s.path: None if s.kind == "secret" else get_value(cfg, s.path) for t in (tabs or TABS) for s in t.settings}


def coerce(setting: Setting, raw: Any) -> Any:
    """A value from a form field or the assistant → the config's type (raises ValueError)."""
    if raw is None or (isinstance(raw, str) and raw.strip().lower() in ("", "none", "null")):
        if setting.nullable:
            return None
        if setting.kind in ("multi", "lines"):
            return []
        raise ValueError(f"{setting.label} needs a value")
    if setting.kind == "bool":
        if isinstance(raw, bool):
            return raw
        s = str(raw).strip().lower()
        if s in ("on", "true", "yes", "1"):
            return True
        if s in ("off", "false", "no", "0"):
            return False
        raise ValueError(f"{setting.label}: expected on/off, got {raw!r}")
    if setting.kind in ("int", "float"):
        try:
            return int(str(raw).strip()) if setting.kind == "int" else float(str(raw).strip())
        except ValueError:
            raise ValueError(f"{setting.label}: expected a {'whole ' if setting.kind == 'int' else ''}number, got {raw!r}") from None
    if setting.kind == "lines":
        return [x.strip() for x in (raw if isinstance(raw, list) else str(raw).splitlines()) if str(x).strip()]
    if setting.kind == "multi":
        items = raw if isinstance(raw, list) else [x.strip() for x in str(raw).split(",") if x.strip()]
        allowed = [v for v, _ in setting.choices]
        bad = [x for x in items if x not in allowed]
        if bad:
            raise ValueError(f"{setting.label}: unknown {', '.join(bad)} (allowed: {', '.join(allowed)})")
        return [v for v in allowed if v in items]
    if setting.kind == "choice" and setting.choices and is_step_option(setting.path):  # (a flow's option has a fixed set; model names are free)
        allowed = [v for v, _ in setting.choices]
        if str(raw).strip() not in allowed:
            raise ValueError(f"{setting.label}: {raw!r} is not one of {', '.join(allowed)}")
    return str(raw).strip()


def nested(changes: dict[str, Any]) -> dict:
    """{"llm.effort": "low"} → {"llm": {"effort": "low"}} (for q3tui.yaml)."""
    out: dict = {}
    for path, value in changes.items():
        d = out
        *parents, leaf = path.split(".")
        for p in parents:
            d = d.setdefault(p, {})
        d[leaf] = value
    return out
