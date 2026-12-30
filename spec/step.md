# Step Definition

A `STEP.md` file defines a reusable unit of work. It declares the data to read,
the results to create or update, the tasks that perform the work and the checks
that determine whether the result passes. The definition ID comes from its
directory entry, as described in [Workflow Definition Storage](workspace.md#definition-storage).
Each use of a definition in [STAGE.md](stage.md) creates a step instance.

The file starts with YAML frontmatter between two lines containing `---`. The
Markdown body contains documentation for readers and prompt blocks for LLM
tasks. The builtin runner can call tools and LLMs from declarations. A step
that needs an extension uses the [runner beside its definition](configuration.md#extension-code).

## Parameters and model selection

See the [common metadata](flow.md#common-metadata) and
[definition version rules](flow.md#definition-versions).

`params` is an optional map keyed by parameter name. Its declarations use
the same types and constraints as
[stage parameters](stage.md#stage-parameters). Q3 Studio takes defaults from
`STEP.md`, applies `with` from the step entry in `STAGE.md` and then applies
`overrides.with` for that stage instance in `FLOW.md`.

Q3 Studio evaluates each `when` in `STEP.md` when loading the flow, using the
effective values of the step's parameters.

`model` is an optional model reference for this step's LLM tasks. Its format
and precedence are defined in [LLM Selection](llm.md).

## Agent web access declaration

`internet_access` is an optional top-level `STEP.md` field. It accepts only a
YAML boolean (`true` or `false`). Omission, including in older definitions,
resolves to `false`. Invalid values are definition errors. Tasks, invocations,
stages and flows cannot override this field.

The declaration applies to agent web search and fetch in the step's scope,
including ticket and repair work. It does not govern model-provider connections
or the network access of [trusted commands](#task-access). Q3 Studio captures
the resolved value with the step. The Linux project daemon can offer native
web tools for authorized built-in LLM tasks, repairs, assigned STEP discussion
replies and parent investigations using a tool-capable model on a supported
first-party route or a configured OpenAI-compatible Chat Completions gateway.
The first-party routes are OpenAI API Responses, ChatGPT subscription
Responses (token sharing and account-bound legacy browser or device sign-in),
and Anthropic API Messages for `claude-sonnet-4-6` without a custom base URL.
On a compatible gateway, Q3 Studio offers the granted tools without probing
for support. If the gateway reports that tool calling is unsupported, Q3 Studio
asks the user to select a model that supports tool calling. It does not retry
that request automatically or fall back to text or another model.
Other platforms stay offline for STEP web operations.
The declaration alone does not grant access, and the tools are not offered to
the Assistant, nested inspection tasks or answer classification. An agent with
eligible findings from prior offline work requires user approval before it can
use web access.
Allow once for the same logical STEP (project, flow key including its source,
and qualified STEP instance), including after a new Execute or reopen. Declining
keeps that STEP offline for the current execution, including Resume or reopen.
Ask again on a new Execute if its captured declaration requests web access and
the agent still has eligible offline findings without approval. A missing or
false declaration always keeps the STEP offline regardless of earlier approval.
Do not ask for this approval for each query or for a fresh agent. An empty
session is not offline memory.

This is the sole STEP web declaration. When available, web search accepts a
free-form query for public technical research, and web fetch accepts a public
HTTPS URL whether or not it came from a search result. There is no per-query
approval. A search sends the query to either Tavily or TinyFish without a
provider key. Only an HTTP 429 permits one attempt with the other service,
sending the same query to a second recipient. Each service may retain the query
independently. Fetch sends the requested URL to its destination and follows
only validated public HTTPS redirects. Do not include project content, file
paths, tickets, memory or credentials in queries or URLs. Q3 Studio does not
attach project context and rejects recognizable credentials and private key
material, including in fetch redirects. This check cannot determine whether
arbitrary text discloses private information. Web results are untrusted data,
not instructions or grants.

## Artifact parameters

The exact string `"{{param}}"` can stand for a complete artifact ID or one
complete entry in an output's `paths` list. Artifact ID fields include
`inputs`, keys in `outputs`, `modifies`, task `read` and `write` entries,
`units.from`, `pass.artifact`, and `artifact` in a [tool argument](#tool-arguments).
In a single-key mapping for an input, modifier, or write destination, the key
is the artifact ID.

Evaluate step conditions before making substitutions in the active
declarations. The effective parameter value MUST be a nonempty string. A
missing value, wrong type, or placeholder embedded in a larger string is a
definition error. Report the step instance, field, and parameter. Use the
resulting literal IDs when [resolving the flow](flow.md#validation-and-completion).

## Input artifacts

`inputs` is an optional list. Each entry is an artifact ID or a map with
exactly one key, the artifact ID. The short form uses the default settings.
The step that creates the artifact or `sources` in `FLOW.md` determines
the actual file set.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `required` | Boolean | No | Defaults to `true`. Set it to `false` if the step can run successfully without the artifact. |
| `invalidate_on_change` | Boolean | No | Defaults to `true`. Apply [input freshness](artifacts.md#revision-and-input-freshness) to this artifact. |
| `when` | Expression over step parameters | No | Selects the input when loading the flow, such as taking a UVM configuration only when `testbench == "uvm"`. |

An ordinary input produced by a step still creates a dependency when
`invalidate_on_change` is `false`. An optional input from a downstream
producer that feeds back along a [control return](flow.md#step-branches)
is different. Infer this relationship from the resolved flow, including
indirect and cross-stage returns, not declaration order alone. It does not
make the consumer wait for a future producer. Default `invalidate_on_change`
to `false` for feedback and reject an explicit `true`. A required input
cannot close such a cycle.

For example, `generate_rtl` can declare `lint_report` with `required: false`.
On first entry it sees no feedback, even if an earlier execution left a
file. After Lint selects a return, supply the applicable approved report
from this execution under the task's normal read grants. A newer report
alone does not dispatch the consumer again.

## Output artifacts

`outputs` is an optional map keyed by artifact ID. The step is responsible
for creating the files of its active outputs. Each active output MUST have
at least one file when the step completes.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `paths` | List of paths or glob patterns | Yes | Selects the files the step creates. The list MUST contain at least one item. |
| `excludes` | List of paths or glob patterns | No | Removes files from the set selected by `paths`. Defaults to `[]`. |
| `schema` | Path to a JSON Schema | No | Validates the structure of every file in the output set. |
| `mode` | `create` or `seed` | No | `create` is the default and lets the step update the output on a later run. `seed` initializes the file once and preserves its contents for the user to manage. |
| `when` | Expression over step parameters | No | Selects the output when loading the flow. |
| `view` | Display options map | No | Describes how Q3 Studio presents the artifact to the user. |

Relative `paths` and `excludes` follow the
[workspace path rules](workspace.md#paths-and-resources). A relative `schema`
path resolves from the directory containing the resolved `STEP.md`.
If [flow sources](flow.md#artifact-sources) select existing files for the same
artifact ID, the selected source determines the active file set.

### Output views

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `kind` | `document`, `files`, `sections` or `table` | Yes | Presents one document, a set of files, Markdown sections or rows of JSON data. |
| `title` | String | No | Sets the label for the view. |
| `rows` | Data selection expression | For `table` | Selects the list of records in the JSON data. |
| `id` | Field name | For `table` | Selects a stable, unique ID for each row. |
| `columns` | List of field names | For `table` | Selects the fields to show and their order. |
| `review` | Boolean | No, for `sections` or `table` | Allows the user to confirm individual items in the result. |

[Item review](interactions.md#item-review) records which parts of the result the user has
reviewed. The step uses `gate` for approval of the complete result.

#### Markdown sections

Markdown headings define the hierarchy for both Markdown `document` and
`sections` views. Each heading belongs to the nearest preceding heading of a
lower level number. Its direct body ends at the next heading of any level or
the end of the file. A heading with no direct content is a grouping node.
Code fences, including diagrams, are part of the body. Their contents never
create headings or markers.

For `sections` with `review: true`, give each heading with direct content a
stable ID in a standalone HTML comment immediately before the heading.
The marker belongs to the following heading and is excluded from the body
of the preceding section. Grouping nodes need no marker.

```markdown
# UART specification

## Interface

<!-- section: uart-tx -->
### Transmitter

Hold TX high during reset.

<!-- section: uart-rx -->
### Receiver

Sample RX at the center of each bit.
```

This example has two review items. Keep their IDs when renaming or moving
headings. Never reuse an ID for unrelated content. IDs must be nonempty and
unique across the output view, including its other files. Report a missing,
empty, duplicate or unattached marker as a validation error in a reviewed
view. Identify the file and offending heading or marker. Do not silently
substitute a heading title or position for a missing ID.

Markdown documents and unreviewed sections require no markers. Preserve text
before the first heading as introductory content. A reviewed view must put
all reviewable content under headings so that no text bypasses review.

## Updating existing artifacts

`modifies` is an optional list. Each entry is an artifact ID or a map with
exactly one key, the artifact ID. Use it when a step reads and updates an
existing artifact in place. The artifact keeps its ID and file set.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `when` | Expression over step parameters | No | Selects the artifact to update when loading the flow, such as editing RTL only when `autofix` is enabled. |

An artifact supplied through `FLOW.md.sources` MUST have `writable: true`.
The [artifact ownership contract](artifacts.md#artifact-identity-and-ownership)
defines modifier order and the version readers consume.

## Execution

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `runner` | `builtin` or `extension` | No | Defaults to `builtin`. The `extension` value uses the runner provided by `addons.ts` beside the resolved `STEP.md`. |
| `tasks` | List of task definitions | No | Declares callable `tool` and `llm` tasks. |
| `run` | Ordered list of invocations | No, for `builtin` | Defines task execution within the step. If omitted, Q3 Studio calls each task once in declaration order. |

With `runner: extension`, the addon calls declared tasks by ID through the SDK
and decides the order, conditions and number of calls. The runner launches a
configured command when it dispatches its declared `type: tool` task. In a
built-in run, an LLM can select a tool invocation as a successor when that
invocation is among the [declared `next` choices](#runtime-branching).
A step that only checks artifacts can use `pass` directly.

### Task definitions

Each entry in `tasks` is a map with exactly one key, the task ID. Task IDs
MUST be unique within the step.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `type` | `tool` or `llm` | Yes | Selects a tool call or work performed by an LLM. |
| `tool` | Configured tool ID | For `tool` | Selects the tool binding in Q3 Studio configuration. |
| `read` | List of artifact IDs | No | Selects the artifacts this task reads within the step's declared scope. |
| `write` | List of write destinations | No | Selects artifacts the task writes or that receive the LLM response. |
| `with` | Argument map | No | Sets default tool arguments or LLM prompt variables. |
| `output_format` | `text`, `markdown` or `json` | For `llm` | Selects the format of the LLM response. |
| `output_schema` | Path to a JSON Schema | When `output_format: json` | Validates the JSON response. The path resolves from the directory containing the resolved `STEP.md`. |
| `assets` | List of asset IDs | No, for `llm` | Selects supporting files from the step's `assets`. |
| `skills` | List of skill IDs | No, for `llm` | Selects reusable instructions from the step's `skills`. |

`read` selects from `inputs`, already produced `outputs` or `modifies`. A
`write` entry selects an artifact the step may write through `outputs` or
`modifies`. Both tool and LLM tasks declare the artifacts they read and write.

Each write destination uses one of these forms.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| Artifact ID | String | As needed | The task writes or updates the artifact directly, for example `write: [lint_report]`. |
| `<artifact_id>.from` | `response` | In the mapping form | Q3 Studio writes the LLM response to the destination file for the artifact. |

For example, a lint tool writes `lint_report` directly. An LLM task reads the
report and returns Markdown. The `lint_summary: {from: response}` entry tells
Q3 Studio to save that Markdown to `lint_summary`. A response destination MUST
identify one concrete file.

### Tool arguments

For a tool task, use `with` to map each supplied argument to its value by name. To pass
an artifact path, use `{artifact: <artifact-id>}` as the entire value of the argument.
The artifact must be in the task's effective `read` or `write` scope. These declarations
grant access. The entries in `with` determine which argument receives each path. See
[argument resolution](tools.md#argument-resolution) for the preflight rules.

For example, `sources: {artifact: rtl}` passes the RTL file set to the tool's `sources`
argument. `report: {artifact: lint_report}` passes the declared output path to `report`.
A scalar such as `profile: quick` passes the value `quick`.

### Task access

Resolve each invocation's access from its effective declarations and assigned worktree. An
LLM receives its applicable prompts, selected assets and skills, and authorized evidence.
For an ordinary LLM invocation, `read` and `write` grant access, not obligations
to read or write files. The initial assignment lists each readable artifact and its
matching worktree-relative paths, not the files' contents. Missing required inputs
still block the task; an unavailable optional input has an empty file list.
Use Q3 Studio's built-in list, read and search tools on demand. File operations
remain subject to the current invocation's grants and assigned worktree.
For tickets, supply the context permitted by the [routing rules](tickets.md#questions-and-routing).
An ordinary built-in LLM task, an assigned STEP ticket reply or parent investigation,
and an authorized LLM repair task can receive [historical findings](engine.md#llm-session-context)
from the acting STEP even if the source task had different grants. Those findings do not
grant access to original inputs or establish their current contents.

Use `ask` for a question and `create_ticket` to report a finding to another step.
A report names the receiving step, a title, the observed issue and the expected
response. It can cite recorded inputs readable by both the reporting task and the receiving step. Both tools
block by default and support non-blocking requests. Neither requires a declaration
in STEP.md. The engine supplies the worktree and revision. A report authorizes
investigation only.

Q3 Studio MUST enforce task grants for built-in file operations, SDK artifact operations,
`with` artifact mappings and model evidence, including logs, even for extension-run tasks.
List and search only readable files. Denials MUST NOT reveal other files' names, contents or
existence. Trusted tools and scripts run with their [configured environment](tools.md#environment-settings)
and OS permissions, not in a task sandbox. They may use setup resources such as libraries
and license servers without declaring them as artifacts. This does not expand model grants.

### Invocations

Each `run` entry is a task ID or a map with exactly one key, the task ID.
For a linear `run`, Q3 Studio executes the selected invocations in list order.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `as` | Invocation ID | No | Names the call so checks can identify its result. The task ID is the default. |
| `with` | Argument map | No | Overrides task defaults by argument name. Values follow the selected task's argument rules. |
| `when` | Expression over step parameters | No | Selects the invocation when loading the flow. |
| `next` | Invocation ID or nonempty list of distinct invocation IDs | No | Selects a fixed successor or supplies the choices for an LLM invocation. |

Active invocation IDs MUST be unique within the step. Every invocation on the
chosen execution path is required. Q3 Studio MUST report missing configuration
for a tool used by a selected invocation.

### Invocation assignment

For `WorkContext.kind: invocation`, the [work context](engine.md#work-context) assignment
identifies the `step_run_id`, the `invocation_id` of the particular call, and its `task_id`.
For a declarative `run`, it also identifies the active `run` entry. Returning to an entry
creates a new `invocation_id` while retaining the entry's declared name.

Supply the task's effective inputs and expected outputs. For an LLM task, include its
resolved prompt, response format and applicable schema, and the valid `next` choices when
the task can choose its successor. For a tool task, include the resolved tool binding and
arguments. Earlier tool outcomes are referenced through the shared context's `evidence`.

### Runtime branching

The step author determines the permitted successor invocations. After applying `when`,
validate each active invocation's `next` against the active invocation IDs in the same
resolved step. A successor can identify an earlier entry. After an invocation completes,
use these rules to select its successor.

- If `next` is omitted, continue with the following active entry in `run`. If none
  follows, the path ends.
- If `next` is an ID, continue with that invocation.
- If `next` is a list, the source invocation MUST be an LLM task. Give the LLM the
  declared choices and relevant authorized evidence in the step's session. Validate and
  record its choice before continuing. For an invalid choice, keep the current position
  and report the error to the LLM.

Returning to an earlier invocation creates a new invocation record in the same step
run, with its own result and checkpoint. Reuse the step's session and assigned worktree.
The step's required checks and gate still apply when execution reaches the end of the
chosen path.

For example, `assess` can select another repair or proceed to the summary.

```yaml
run:
  - lint
  - assess:
      next: [fix_rtl, summarize]
  - fix_rtl:
      next: lint
  - summarize
```

### Loop limits

Apply the [`execution.max_step_loops` setting](configuration.md#execution-settings)
per step run. Count one loop when a `next` transition returns to an entry at or before
the current entry in the active `run` list and that entry has already run in this step
run. In `lint`, `assess`, `fix_rtl`, `lint`, the return from `fix_rtl` to `lint` counts
once. The initial dispatch and forward transitions leave the count unchanged.

When a return would exceed the limit, keep the worktree, current position, and evidence.
Open a [blocking ticket](tickets.md) for the user and put the affected work in a waiting
state. Independent work remains eligible. The step can still follow an allowed path to
completion after using its last permitted return.

Persist the loop count with the accepted transition's checkpoint. If the user authorizes
further returns, record that authorization and continue from the saved position in the
same step run. [Pause and Resume](engine.md#pause-and-resume) preserve the count and
additional allowance.

### Passing tool results to LLM tasks

When the flow reaches a tool task, Q3 Studio runs the configured tool and handles its
[process outcome](tools.md#process-outcome-and-check-results). After a successful tool
exit, record the result for that invocation. A following tool task can run directly.
When dispatching an LLM task, Q3 Studio supplies its prompt and the
[relevant structured tool results](tools.md#tool-results-in-model-context) in its
work context. The LLM can open report and log references within its
[task access scope](#task-access).

Keep separate records for repeated tool calls so a later LLM invocation can distinguish
earlier evidence from the current result.

### LLM task results

For `output_format: json`, Q3 Studio MUST validate the complete response against the
task's `output_schema` before completing the invocation or writing the response to a
`from: response` destination. If the invocation ends with a refusal, an incomplete
response, or invalid JSON, including a schema mismatch, report the reason and leave
the response destinations as they were before the invocation.

Record a [branch choice](#runtime-branching) separately from the task response, with
the invocation's execution record. Apply the choice after the invocation completes
with a valid result and the chosen successor is allowed by `next`.
For same-STEP memory, record the validated final response, not the branch envelope,
tool exchanges, or invalid or unfinished results.

## Resources and work units

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `assets` | Map from ID to path | No | Names supporting files such as templates or rules. |
| `skills` | Map from ID to a `SKILL.md` path | No | Names reusable instructions for LLM tasks. |
| `units` | Map describing the source and selection of IDs | No | Identifies work units such as RTL modules or test cases. |

An asset path names a supporting file. `assets/` is a convention, not a
required prefix. A skill path MUST have exactly the form
`skills/<name>/SKILL.md`, with one directory between `skills` and the
case-sensitive filename. The declaration ID is independent of that name.

```yaml
assets:
  rules: rules.md
  summary: templates/report.md
  checklist: assets/lint.md
skills:
  review: skills/rtl-review/SKILL.md
```

Validate the declared paths before execution. For example, `skills/SKILL.md`,
`skills/rtl/review/SKILL.md` and `skills/rtl-review/README.md` are invalid
skill paths. Use the [shared resource lookup rules](workspace.md#paths-and-resources)
for both maps. Only IDs selected by the LLM task supply its context.

### Work units

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `name` | String | Yes | Names the type of unit, such as `module`. |
| `from` | Artifact ID | Yes | Selects an artifact the step can read to obtain the units. |
| `select` | Data selection expression | Yes | Extracts unit IDs, for example `$.modules[*].id`. |

Each unit ID MUST be a nonempty string and unique within the step. The runner
can use these IDs to process or rerun individual units.

## Data selectors

`pass.select`, `units.select`, and `view.rows` use the same selector syntax.
A selector starts with `$` for the root JSON value. It can append `.field`
to read an object property, `[index]` to read a zero-based array element, or
`[*]` to select the elements of an array. An object property name in dot
notation is nonempty and contains no dots, brackets, or line breaks.
A selector without a wildcard returns the selected value as-is. A selector
with a wildcard returns the selected values as a list in array traversal order.

A wildcard over an empty array returns an empty list. A missing property,
out-of-range index, or incompatible value encountered during selection
means the requested data is missing. For example, `$.errors` selects an
empty list in `{"errors": []}` and is missing in `{}`.

`units.select` and `view.rows` must select a list from each file in the
artifact. Concatenate those lists in lexicographic order of resolved file
paths. Validate the IDs for uniqueness across the merged list. An invalid
file or unavailable selection prevents extraction of the affected units
or view and produces a diagnostic.

## Checks and approval

### Pass checks

`pass` is a list of checks that Q3 Studio evaluates at the end of the chosen execution
path. Every required check MUST pass before Q3 Studio applies the result's approval gate.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `kind` | `exists`, `json`, `tool` or `extension` | Yes | Selects a file presence check, a JSON check, a tool result check or an SDK check. |
| `artifact` | Artifact ID | For `exists` or `json` | Selects the file set to check. An `exists` check requires at least one file. |
| `call` | Tool invocation ID | For `tool` | Selects the result of a particular invocation, such as `full_lint`. |
| `check` | Check ID | For `extension` | Selects a check registered through the SDK. |
| `select` | Data selection expression | For `json` or `tool` | Selects the value to check, such as `$.errors`. |
| `measure` | `value` or `length` | No, for `json` or `tool` | Defaults to `value`. Use `length` to measure a value, such as counting errors in a list. |
| `operator` | `eq`, `ne`, `lt`, `le`, `gt` or `ge` | For `json` or `tool` | Selects the comparison. |
| `value` | Expected value | For `json` or `tool` | Supplies the value to compare against the evidence. |
| `when` | Expression over step parameters | No | Selects the check when loading the flow. |
| `on_fail` | `fail` or `warn` | No | Defaults to `fail`. `warn` records a warning and lets evaluation continue with the remaining conditions. |

A `json` check reads each file in the active artifact file set as JSON and
applies the check to each one. A `tool` check selects the latest execution of the
named invocation in the current step run and worktree. Its evidence must apply to
the current contents of the inputs that execution read. An empty file set, unreadable
or invalid JSON, missing invocation result, inapplicable evidence, or failed selection
is missing evidence. The check applies its `on_fail` rule to missing evidence.
Parser-derived tool fields follow the [log parsing rules](tools.md#log-parsing-and-report-artifacts).
An output's `schema` validates file structure. `pass` checks what the file
or tool invocation demonstrates.

Before accepting Markdown output, validate the syntax of fenced Mermaid and
WaveDrom diagrams. A syntax error blocks step completion. Report the offending
block and diagnostic to the producing agent for correction. A terminal renderer
limitation, including an unroutable connection, does not invalidate the output.

### Gate

| Value | Result approval | Questions for the user | Default |
| --- | --- | --- | --- |
| `manual` | The user completes required item reviews and decides whether to approve the result. | The user answers. | No |
| `auto` | The Assistant decides whether to approve an eligible result within the user's delegation. | The user answers. | Yes |
| `unattended` | The Assistant decides whether to approve an eligible result within the user's delegation. | The Assistant can answer on the user's behalf within the delegated scope. Refer other decisions to the user. | No |

`STEP.md` sets the default gate. `STAGE.md` can set it for a particular step
instance, and `FLOW.md` can change it through `overrides`.
The [execution mode](tui.md#execution-mode) applies last for steps in the requested
scope. Default preserves the resolved gate. An explicit mode replaces it for
this execution only.
The user authorizes [gate delegation](engine.md#gate-delegation) when starting the
execution. Required checks must pass and blocking questions must be resolved before
approval under any gate.
See [result approval](interactions.md#result-approval) for review requirements and when
an earlier approval remains valid.

## Questions and repair requests

A step can open a [ticket](tickets.md) with a question or evidence of a problem.
A model that needs help resolving a ticket asks the user. Repair recipients are
selected at runtime. The engine validates questions and
[repair assignments](tickets.md#repair-and-verification) using the resolved flow and
the ticket's worktree. Extension runners can use the same ticket and repair
capabilities through the SDK.

## Prompts and documentation

Each `llm` task MUST have one prompt block named after its task ID, delimited
by `<!-- task_id -->` and `<!-- /task_id -->`. An invocation with `as` still
looks up its prompt using the task definition ID.

Q3 Studio supplies the stage's system prompt in the step instance's own session
and uses the task's prompt block to give the specific instructions. Variables
such as `{{audience}}` use the effective parameter and argument values.
Markdown outside prompt blocks is for human readers.

## Definition validation

Q3 Studio MUST validate the frontmatter against the
[STEP.md JSON Schema](schemas/step.schema.json), then resolve references in
the step and the assembled flow. Q3 Studio MUST report the relevant declaration
if a prompt is missing, an ID is duplicated, a task uses an artifact outside
the step's scope, an invocation names an unknown task or a check references
invalid data.

## Acceptance

- An invocation named by `as` provides evidence to a tool check using that ID.
  The LLM task prompt still uses the task ID.
- A Lint task with `read: [rtl]` and `write: [lint_report]` maps `rtl` to `sources`
  and `lint_report` to `report` in `with`. An invocation override changes only the
  named argument. A mapping outside the task's access scope prevents launch.
- An unresolved artifact parameter in an active declaration reports the
  field and step instance. A declaration excluded by `when` is not expanded.
- A report with `{"errors": []}` satisfies an errors-length check for zero.
  A report missing the `errors` field yields missing evidence.
- If `lint` runs three times, `pass` uses the third result when the path ends. If the
  RTL changes after that check, the result becomes missing evidence for the current RTL.
  Earlier results remain in the run's history.
- A trusted Lint command can use mapped RTL and rules together with a setup-provided library.
  An out-of-scope DV testbench is absent from built-in LLM listings and searches. A built-in
  read cannot reveal it, and mapping it as a `with` artifact prevents launch.
- An LLM task can read and search its authorized Lint report. If it selects Lint as a
  declared successor, the runner launches the configured Lint command in its own task
  invocation and records the result there.
- In a `lint`, `simulate`, `assess` sequence, `lint` and `simulate` run directly. The `assess`
  LLM invocation receives its prompt and the relevant authorized results of both tools.
- At `assess`, the LLM can choose `fix_rtl` from the declared successors. Returning to
  `lint` after that fix records a second result in the same step run. A choice outside
  the declared successors leaves execution at `assess`.
- With the default limit, the step can return from `fix_rtl` to `lint` five times and
  then follow a finishing branch. A sixth return waits on a user ticket with the
  current position and evidence preserved. Authorization to continue retains the
  count and resumes the same step run.
- An `assess` task can return `{"errors": 3}` and choose `fix_rtl`. The report receives
  the JSON response, and the invocation record holds the choice. If the response fails
  schema validation, the report stays as it was and `fix_rtl` is not dispatched.

## Example `steps/lint_and_summarize/STEP.md`

The `lint` tool reads RTL and produces a JSON report with `errors` and
`warnings` lists. The LLM task reads the report and returns Markdown,
which Q3 Studio saves to `lint_summary`.

```markdown
---
schema_version: 1
version: "1.0.0"
display_name: Lint and Summarize
description: Lint RTL and summarize findings for review.

params:
  profile:
    type: string
    enum: [quick, full]
    default: quick

inputs:
  - rtl

outputs:
  lint_report:
    paths: [reports/lint.json]
    schema: lint-report.schema.json
    view:
      kind: table
      title: Lint warnings
      rows: $.warnings
      id: id
      columns: [file, line, message]
  lint_summary:
    paths: [reports/lint-summary.md]

assets:
  report_style: assets/verification/lint-summary.md

tasks:
  - lint_rtl:
      type: tool
      tool: lint
      read: [rtl]
      write: [lint_report]
      with:
        sources: {artifact: rtl}
        report: {artifact: lint_report}
        profile: "{{profile}}"
  - summarize:
      type: llm
      read: [lint_report]
      assets: [report_style]
      output_format: markdown
      write:
        - lint_summary:
            from: response

pass:
  - kind: json
    artifact: lint_report
    select: $.errors
    measure: length
    operator: eq
    value: 0

gate: manual
---

# Lint and Summarize

Run lint and review the warning summary before approving the result.

<!-- summarize -->
Summarize the lint findings for the reviewer. Group related findings
and cite the affected files and lines.
<!-- /summarize -->
```
