# Configuration and Extensions

## Configuration layers

Resolve configuration in this order, from lowest to highest precedence.

| Layer | Source | Purpose |
| --- | --- | --- |
| Defaults | Q3 Studio | Values used when a higher layer does not supply a setting. |
| User | `$Q3STUDIO_HOME/config.yaml` | Settings shared across the user's projects, such as installed tool or PDK paths and model defaults. |
| Project | `<project>/.q3studio/config.yaml` | Project settings, such as selected resources, project model defaults, and execution limits. The project can track this file in Git. |
| Session | The active [project session](application.md#project-session) | Temporary overrides stored with the session in project-local state and outside both configuration files. |

Merge maps recursively by key. A scalar or list in a higher layer replaces the lower value.
An absent setting inherits from a lower layer. To restore inheritance, remove the override
from the layer that set it. Show the effective value and the layer that supplied it.

Execute captures its effective configuration when it starts, including any session
overrides. New executions use the current effective configuration. A change to the effective
configuration of a paused execution [makes it stale](engine.md#stale-executions).

## Validation

Validate each supplied layer against the [configuration schema](schemas/config.schema.json)
before merging it. An unrecognized key produces a warning
and is ignored. An invalid value for a recognized key, or a file that cannot be parsed,
is an error and prevents the application from opening. A higher-priority override
does not hide an invalid lower-layer value. Identify the layer or file, the affected key
or source location, and the reason.

A configured resource can be unavailable even when its setting is valid. If a tool,
model connection, or installed extension is unavailable, report it as a blocker for the
affected step. Independent work with available prerequisites can continue.

The `tools` map is keyed by tool ID. Validate the syntax of a supplied `cmd` in its layer.
The [command template specification](tools.md#command-template) defines how Q3 Studio
uses the effective command and its invocation arguments.

## Execution settings

| Setting | Type | Default | Effect |
| --- | --- | --- | --- |
| `execution.max_parallel_worktrees` | Positive integer | `2` | Maximum worktrees that can execute at once in a project. Paused or waiting worktrees do not occupy an execution slot in this limit. |
| `execution.max_step_loops` | Positive integer | `5` | Maximum automatic return transitions in one step run, counted under [loop limits](step.md#loop-limits). |
| `execution.max_flow_loops` | Integer from `1` to `9007199254740991` | `5` | Maximum automatic returns per directed step edge per flow execution. |
| `execution.branch_return_policy` | `stop`, `keep_running`, `wait` or `ask` | `keep_running` | How [step returns](engine.md#step-branch-execution) handle affected parallel work. |
| `execution.llm_budget` | Map with a positive `amount` and three-letter uppercase `currency` | Unset | Threshold for new model calls covered by each [flow execution budget](llm.md#execution-budget). |
| `assistant.llm_budget` | Map with a positive `amount` and three-letter uppercase `currency` | Unset | Threshold for new [Assistant calls](llm.md#assistant-budget) in the active project session. |
| `assistant.permissions` | `ask` or `full` | `ask` | Whether the Assistant asks before [risky actions](assistant.md#permissions). Accept it only from the User and Session layers. In a Project layer, warn and ignore it. |
| `tickets.max_discussion_turns` | Positive integer | `6` | Automated discussion limit for one ticket. |
| `tickets.max_repair_rounds` | Positive integer | `5` | Repair and verification limit for one ticket. |
| `llm.model` | Model reference | Unset | Default model for steps and the Assistant. Apply [step and flow overrides](llm.md#selection-order) or the [Assistant selection](assistant.md#assistant-model-selection) as applicable. |

For example, a project can run its worktrees sequentially, lower the step loop limit, and
allow more discussion on tickets with this configuration.

```yaml
execution:
  max_parallel_worktrees: 1
  max_step_loops: 3
tickets:
  max_discussion_turns: 8
```

When setting an LLM budget, both `amount` and `currency` must be present after merging
configuration layers. For example, a project can set a 2 USD budget per execution.

```yaml
execution:
  llm_budget:
    amount: 2
    currency: USD
```

## Extension code

Users must trust external sources before Q3 Studio executes their code, including project and
site runners, extension checks, and scripts called by tools. Discovery can inspect
definitions and installation metadata before the code is loaded. Code that runs when an
extension is loaded is subject to the same trust requirement. Associate trust with the project,
source, and code revision. Reuse trust for the same code in the same project. Changed
code requires renewed trust before execution.

When [flow selection](workspace.md#listing-and-selecting-flows) resolves the active
steps, identify the required addon files and effective setup scripts from definitions
and configuration. Check trust against each identified source and revision without
loading or running its code. Report any missing trust as a blocker on the affected
steps and keep the selected flow. Before loading or executing that code, verify
authorization for the actual revision again.

The entry point for step extensions is named `addons.ts` and resides beside the resolved
`STEP.md`. When a site link resolves to a step directory, resolve the addon from that same
directory. An addon can register [log parsers](tools.md#log-parsing-and-report-artifacts)
for its step. A step with `runner: extension` uses the runner provided by that file through
the SDK. If `addons.ts` is missing or fails to provide a compatible runner for such a step,
report the affected step as blocked. Instances of the same step definition can use the
same runner code. Each invocation receives its own project, step run, worktree, and inputs.

The SDK gives an extension runner access to the same task invocation, tool execution,
artifact, ticket, and checkpoint capabilities as the built-in runner. Use the same
permissions, evidence, and [Pause and Resume rules](engine.md#pause-and-resume) when
applying those capabilities. The author determines the order, conditions, and logic used
by the extension runner.

## Acceptance

- A project value overrides a user value. A temporary override wins for a new Execute
  without changing either configuration file. Applying an override that changes a paused
  execution's effective configuration makes it stale. An edit hidden by a higher layer
  leaves the execution paused and Resume retains the captured value.
- Maps from two layers retain their different keys. A higher-layer list replaces the
  lower list. Removing the higher-layer setting restores inheritance.
- A project file that sets `assistant.permissions` to `full` produces a warning and does
  not change the effective permissions.
- An unknown key warns and allows opening. A recognized setting with an invalid value
  prevents opening even if a higher layer overrides it.
- Two independent worktrees can execute by default. Setting the limit to one schedules
  them sequentially. A worktree waiting for a decision does not consume an active slot.
- Two sites can provide similarly named steps, each with its own `addons.ts`. Running
  one uses the file beside the resolved definition. Missing or untrusted code blocks
  the affected step. Trusting a previous revision does not allow changed code to run.
