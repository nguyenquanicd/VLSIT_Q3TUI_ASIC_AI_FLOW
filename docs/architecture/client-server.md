# Client and server communication

Use HTTP over a project-local Unix domain socket for Linux and WSL 2. Keep socket
discovery and connection details inside the transport layer. A future transport
can implement the same client interface without changing feature code.

## Client boundary

`ProjectLauncher.editorWrap` reads and saves the foreground user's display
preference in `$Q3STUDIO_HOME/state/editor-wrap`. A missing preference means
off. Both Flow Manager editors use the same value. This is local to the
launcher, not a project setting or IPC operation. An observer can change
it without gaining write access to a project. Fixtures without a launcher
can keep the choice in memory.

Flow Manager uses `workflow.listCompanions` and `getCompanion` to read
[supporting files](../../spec/workspace.md#companion-text-files). The server
resolves a definition key and relative path, never a client-supplied root.
`saveCompanion` takes `revision: null` for exclusive creation or the opened
revision for replacement and returns the saved document. `deleteCompanion`
requires the opened revision. Reject stale writes with `CONFLICT` and
publish a workflow change only after successful mutation. These operations
do not add Assistant tools.

Step routing uses existing definition, execution and review requests.
Stage previews retain authored `next` values. Resolved steps expose ordered
choices with qualified targets, plus `feedbackFrom` on inferred return inputs.
The server evaluates conditions. Clients display `StepResult.branch` for
approval and `StepRun.branch` and `feedback` for history, never recomputing
decisions from the current checkout. Absent fields preserve older records.
The execution settings use the existing layered validation and apply operations.

Use shared TypeScript types and validate incoming data at runtime. For each
[shared operation](../../spec/application.md#shared-operations), describe the target,
input, success result, rejected result and observable updates before building its UI.
Use the same interface for fixtures and the real client. A fixture should be able
to produce delayed updates, rejections and disconnects independently of the screen.

For the execution tree, `listStepRuns({ executionId, stepId?, cursor? })`
returns runs newest first. Omitting `stepId` includes all steps. Use the first
run per worktree path and step for worktree grouping. Each `StepRun.freshness`
describes that run in its own worktree. Flow grouping uses the current step
state. Refresh on changes to execution, workflow or artifacts. Keep these
queries available to read-only clients.

`execution.getStepModel({ executionId, stepId })` reads the captured model and
the persisted execution-only selection independently, including on historical
executions and for observers. It returns those IDs and an `editable` flag.
Use the exact qualified STEP instance ID, including spaces in its aliases.
Only an attached manager can edit a STEP with LLM tasks in the current running,
waiting, blocked, or paused execution. A captured model need not still be
available in the catalog.

Use `connections.list`, `connections.listModels`, and `assistant.cachedModels`
to populate the picker without changing the Assistant session.
`execution.getStepModelVariants({ executionId, stepId, model })` reads the
available variant IDs for the exact catalog reference; an empty list offers
only Default. `execution.setStepModel({ executionId, stepId, selection, expected })`
takes the previous selection (or `null`) as a compare-and-set precondition.
An explicit selection is `{ model, variant }`, with `variant: null` for Default;
`selection: null` clears the override without a catalog lookup. Reject malformed
or unavailable choices, unauthorized edits and stale writes. Recheck the
client, execution, STEP and previous selection after catalog waits, which do
not occupy the project command queue. A successful write publishes an execution
invalidation without resuming, retrying, releasing holds, or changing the capture.

`execution.getStepWebAccess({ executionId, stepId })` reads the
[consent state](../../spec/step.md#agent-web-access-declaration) for the exact
qualified STEP in a captured execution, preserving spaces in aliases. It
returns those same IDs, `status` (`offline`, `confirmation-required`, or
`allowed`), and `editable`. Observers and history can read without receiving
findings or gaining write access. Only an attached manager on the current
running, waiting, blocked, or paused execution can decide a pending confirmation.
`execution.decideStepWebAccess({ executionId, stepId, decision })` accepts
`allow` or `offline` and returns no content. Unknown targets, stale or duplicate
decisions, and unauthorized writes are rejected. A successful decision publishes
an execution invalidation without dispatching work, changing pause state, or
activating web tools.

| Channel | Use |
| --- | --- |
| HTTP GET | Snapshot, lists, detail views, history and bounded log reads. |
| HTTP POST | Commands such as Execute, Pause, Save, Approve and End Session. |
| One SSE stream per client | Project changes, model output and notices that more log data is available. |

Associate each command with its connected client. Check access on the server even
when the UI disables an action. Apply target, permission and revision checks through
the same operation for the TUI and Assistant. On rejection return the target and reason,
plus current state or a reference when the target has changed.

An accepted Execute returns an execution ID. Later tool failures appear in execution
state and logs. If a command response is lost, refresh the target before retrying
any operation that could duplicate work.

## Opening and reconnecting

Subscribe and buffer updates while fetching the [snapshot](../../spec/application.md#project-snapshot).
Apply changes newer than the snapshot in order. Use a shared position across the snapshot
and updates, or refetch affected summaries if ordering cannot be established. A change
during startup must appear even if no later event arrives.

Restore access mode and current summaries from the server on reconnect. Fetch details
only as needed. Maintain an independent read position for each open tool log as described
in [tool runtime](tool-runtime.md). Never use a project event position as a log offset.

The transport establishes the stream before starting a snapshot request. Use one
increasing numeric revision per event within the session. A snapshot covers
summary changes through its revision. Buffer while reading, then immediately
process newer changes in order. If a summary changed during the read, schedule
another read even if no further event arrives. Serialize refreshes and combine
pending areas. Ignore obsolete responses from an earlier connection.

On stream loss report reconnecting. After restoring the stream report connected
and repeat initial synchronization. Refresh client identity and access before
enabling writes. If the session ended, deliver session.ended once for the original
session and disconnect. Never attach to a replacement session automatically.

Snapshot revisions cover summaries only. After reconnect, reload open details,
including Problems and messages, even if no new event arrived. Replace message
text by session and message ID, then merge buffered deltas by offset. Skip text
already present. On a gap reload that message's page. Read each open log after
its last live cursor until caught up, including notices received during the read.
Never discard a session end or a detail update based only on a summary revision.
