# Q3 Studio v2.0.0 Specification

Q3 Studio is a workflow authoring and execution application focused on integrated circuit design
from specification to GDSII.

## Specification chapters

| Chapter | Contract |
| --- | --- |
| [Product scope](spec/scope.md) | The application, its workflow focus, and official Q3 packages. |
| [Flow definitions](spec/flow.md) | File format, flow composition, instance identity, dependencies, and supplied sources. |
| [Stage definitions](spec/stage.md) | Stage parameters, conditional step selection, and stage prompts. |
| [Step definitions](spec/step.md) | Artifact declarations, task execution, checks, and gates. |
| [Workspace](spec/workspace.md) | Project and user directories, definition lookup, flow selection, local state, recovery, and cleanup. |
| [Artifacts](spec/artifacts.md) | Ownership, revisions, freshness, write conflicts, and failed output handling. |
| [Flow execution](spec/engine.md) | Execute scopes, parallel worktrees, commits and merges, manual edits, shared LLM sessions, and task recovery. |
| [Tickets](spec/tickets.md) | Lifecycle, question routing, decisions, repairs, verification, and escalation. |
| [Workflow interactions](spec/interactions.md) | Group chat, item review, and result approval. |
| [Configuration and extensions](spec/configuration.md) | Configuration layers, validation, execution defaults, and approved step extensions. |
| [Tool runtime](spec/tools.md) | Process supervision, tool status and activity, and access to tool logs. |
| [LLM selection and usage](spec/llm.md) | Provider and model selection, session continuity, usage, and cost. |
| [Application contract](spec/application.md) | Project snapshots, on-demand details, state updates, and tool log streams. |
| [Terminal interface](spec/tui.md) | Shared application frame, Home, and the separate project workbenches. |
| [Command-line interface](spec/cli.md) | Executable, project initialization, and terminal interface launch. |
| [Assistant](spec/assistant.md) | Shared operations, workflow guidance, project context, and step isolation. |
| [Conformance and release acceptance](spec/conformance.md) | Full requirements coverage and verification evidence. |

The [flow schema](spec/schemas/flow.schema.json),
[stage schema](spec/schemas/stage.schema.json), and [step schema](spec/schemas/step.schema.json)
define the structural constraints on authoring files.
The [configuration schema](spec/schemas/config.schema.json) defines known configuration values.

See the [documentation index](docs/README.md) for document roles, technical design, and the
implementation plan.
