# Client API conventions

The [application contract](../../spec/application.md) defines behavior. The
[communication design](client-server.md) covers transport, and the
[contract checks](../verification/backend.md#contract-checks) map behavioral
regressions to tests. These conventions apply to the client and project server.

## Operations

Group methods by capability, for example `client.execution.pause(executionId)`.
Use a direct argument for a single identifier and a named request object for
multiple inputs. Async operations return `Promise<T>` or `Promise<void>`.
A successful query returns its value directly. The client may expose synchronous
subscription setup with an unsubscribe function.

Use PascalCase for types, camelCase for methods and fields, UPPER_SNAKE_CASE for
error codes, lower snake case for statuses and `domain.action` for events. Preserve
values defined by the spec. Use `null` for a known absence such as no selected
flow. Mark fields optional when the sender can omit them.

## Projects and sessions

Use [ProjectLauncher](../../src/api/client.ts) before attachment. Initialization
targets the exact directory and returns project information without opening a client.
Use `createProject` for File → New Project. It rejects an existing project at
that directory with `CONFLICT`. CLI `initializeProject` remains idempotent.
Discovery searches upward under the [workspace rules](../../spec/workspace.md#discovery-and-initialization).
Missing projects reject with NOT_FOUND. Opening performs discovery and attaches
to the resolved project. Use its root directory name as the default display name.

After opening, read client identity and access from `client.info`, project identity
from `client.project.info` and the shared session from `client.project.session`.
The first opener manages the project. Other clients receive `read_only` access.
Follow the [File menu draft rules](../../spec/tui.md#file-menu) before switching.
Keep the current client when discovery resolves to its own project. Otherwise
attach to the destination and read its initial state before closing the old client.
If preparation fails, close only the new attachment. Closing releases management
without promoting existing observers.

| User intent | Call | Expected outcome |
| --- | --- | --- |
| Quit or switch | `client.close()` | Detach this client. The session, overrides, spending and running work continue. |
| End Session with no required pause | `client.project.endSession({ sessionId })` | End the identified session and exit its clients. |
| Cancel confirmation | No call | Keep the session and execution unchanged. |
| Pause and Exit | `client.project.endSession({ sessionId, pauseExecutionId })` | Pause the confirmed execution, preserve recovery state and end the session. |

The server rejects observer commands with PERMISSION_DENIED. Reject a stale
session or missing or mismatched confirmation for active work with CONFLICT.
Refresh the current state before asking again. A failed pause rejects the command
without closing the session or disconnecting clients.

On success, acknowledge the command and deliver the [session.ended event](../../src/api/project.ts)
to all attached clients before disconnecting. Handle the event for the matching
session once, even when the requesting client also receives the acknowledgement.
Exit without reconnecting. The next explicit open starts a new session.

## Synchronization

Both access modes can subscribe and call `client.getSnapshot()`. See the
[snapshot and event types](../../src/api/sync.ts) and
[recovery sequence](client-server.md#opening-and-reconnecting). Subscribe before
reading the snapshot. Read `connectionState` for the initial state. Unsubscribing
removes just that listener. Closing the client stops all reconnect attempts.

Use the selected flow for editing and the execution's own flow and step map for
running work. An empty project has no selection or execution and empty work lists.
An unavailable snapshot rejects with UNAVAILABLE. Keep the last view until recovery.
Use IDs to open results, artifacts, tickets, conversations and tool logs on demand.

Successful changes publish `project.changed` with affected areas. Coalesce
overlapping refreshes and invalidate any open details in those areas. Include
usage for cost changes, execution for step changes and project for access changes.
Problem events update counts and individual entries. Assistant turns and deltas
arrive directly. Log notices carry only a call ID. Rejected commands do not
publish a successful change. Failures after acceptance update the relevant
summaries and diagnostics.

## Workflow definitions

Use [client.workflow](../../src/api/workflow.ts) for the
[Flow Manager](../../spec/tui.md#flow-manager-workbench). Observers may query and
preview. Only the managing client may change selection or persist edits.

### Browse, select and resolve

- `listFlows` and `listDefinitions` return source-aware summaries. Fall back to the
  lookup ID when display metadata is unreadable. Listing does not require validation.
- `selectFlow` persists the selected key even for an invalid flow. Selection starts
  validation and publishes the result through project state. It never starts work.
  For a different running flow, confirm the switch and pause that execution through
  the execution API first. Reject a competing switch with CONFLICT if work is still
  running. Canceling or failing to pause leaves the selection unchanged.
- `resolveFlow` reads the saved definitions without selecting the flow. It returns
  the complete resolved metadata or rejects with VALIDATION_ERROR on invalid input.
- `previewFlow` overlays all supplied drafts by definition key for one resolution.
  With no drafts it previews saved files. Return diagnostics and a null resolved
  value if resolution fails. Never write drafts or change the project selection.

### Edit definitions

1. For a new definition, request Markdown from `getDefinitionTemplate` for the
   chosen kind. For an existing definition, `getDefinition` returns the original
   Markdown, path and revision even when the content is invalid.
2. Keep edits local. Use `validateDefinition` for a single draft and `previewFlow`
   for cross-file checks. Preserve invalid input and display diagnostic locations.
3. On explicit Save, call `createDefinition` for a new key or `saveDefinition`
   with the revision originally read. Revalidate in the destination context.
   Reject invalid input with VALIDATION_ERROR and collisions or stale revisions
   with CONFLICT. On success use the returned document and revision.
4. `duplicateDefinition` copies a definition, including a site definition, to
   an unused project or user key of the same kind. The source remains unchanged.
5. Use `getDefinitionDependents` to show references. The server rechecks them on
   `deleteDefinition`. On BLOCKED, refresh the list to identify current dependents.

6. `listSites` returns both scopes with source, version, commit, assigned links,
   status and optional diagnostic. `changeSite` takes scope, id and action.
   Install supplies source and version. Update supplies a version and expected commit.
   Restore and uninstall require the recorded commit. Reload sites and definitions
   after changes. A stale commit returns CONFLICT. Referenced links return BLOCKED.

After writes, refresh affected summaries and validation. Surface affected stages
and steps under the [definition update rules](../../spec/workspace.md#definition-updates).
The execution API owns rerun decisions and stale state. Saving never launches a run.

### Preview the selected definition

Explorer determines which preview to request. The three requests accept optional
draft overlays and return diagnostics with a nullable result. Diagram selection
only changes Details. Keep the editor on the file chosen in Explorer.

| View | Data and interpretation |
| --- | --- |
| Flow | `previewFlow({flow, drafts})` groups resolved step instances by stage. Preserve instance identity and effective parameters, model and gate. |
| Stage | `previewStage({stage, drafts})` returns declared steps in order, including aliases, conditions, parameters and gates before flow overrides. |
| Step | `previewStep({step, drafts})` returns tasks and task flow independently of any flow instance. |
| Dependencies | Use directed edges between qualified step IDs. Keep separate reasons when a pair has several constraints. Artifact edges include the artifact ID. |
| Task Flow | Expand default built-in invocations and implicit successors. A single target is fixed, a list is a choice, and null ends the path. Back edges represent loops. Extension runners expose tasks without an invented order. |

Validate qualified IDs, references and branch targets during resolution. Keep screen
coordinates, selection and expansion state local. Fetch raw Markdown and artifact
contents separately. Execution attempts and history belong to execution queries.

## Execution and activities

Use [client.execution](../../src/api/execution.ts) for the
[execution workbench](../../spec/tui.md#flow-execution-workbench).
Observers can inspect state and history. Only the manager can authorize execution,
pause, resume or decide how to handle a definition update.

### Preview and confirmation

1. Call `preview` with a flow key, optional scope (default `all`) and optional
   force flag (default false). Resolve qualified endpoints using the
   [dependency graph](../../spec/engine.md#execute-and-scope). Reject invalid or
   unreachable ranges with VALIDATION_ERROR. Preview starts no work.
2. Pass the title bar selection as `ExecuteRequest.mode`. An omitted mode means
   `default`. The server resolves each gate before applying any explicit override
   to the requested scope. Return the mode in `ExecutionPreview` and record it in
   `ExecutionSummary` with the accepted per-step delegation in `ExecutionState`.
   Resume reads the recorded delegation and never takes a new mode.
   Always present the preview before Execute. Show scope, force, run and reuse
   decisions, blockers and effective gates. Count delegated approvals and questions
   separately using each step's flags. Manual gates delegate neither. Auto gates
   allow approval only. Unattended gates can also delegate answers.
3. Cancel sends no command. After explicit confirmation, send only the preview ID
   to `execute`. The server verifies access, project, session and the reviewed plan.
   Reject changed scope, effective inputs to the plan or delegation with CONFLICT
   and obtain a new preview. Reject unresolved prerequisites with BLOCKED.
   A preview ID alone grants no permission.
4. A started result identifies the accepted execution. If another execution owns
   the slot, return `already_running` with its ID and current status without
   queuing a second run. A new Execute can supersede paused or stale work.
   Preserve the superseded history and unmerged work.

Record the confirmed delegation. Scheduling can adapt after acceptance, including
handback outside the requested range. Refer decisions beyond the recorded authority
to the user. A subsequent failure appears in execution state and activities.

### State and history

- Pair `getResolvedFlow(id)` with `getState(id)` for the same execution. Use its
  recorded flow for display order, STEP.md path and optional step description.
  Join live step state by qualified
  step ID. Retain that selection when parallel steps update.
- Count each in-scope instance once by status, including reusable results as
  completed. A repeated invocation does not increase the step count. A completed
  run can have stale output. Track that separately from a stale execution,
  which disables Resume and requires a visible explanation.
- `pause` interrupts the whole execution and preserves checkpoints. `resume`
  continues eligible paused work with its original step runs and delegation.
  Reject a stale target with CONFLICT. Surface missing resources before dispatch.
- Page through `listExecutions` by flow, newest first, and `listStepRuns` by execution and step.
  When the project snapshot refers to a different flow, use the first execution
  for the selected flow key for display. Keep project controls targeted at the
  actual current execution.
  Inspect a selected run with `getStepRun` and `listInvocations`. A loop may
  repeat a declaration ID with a distinct runtime invocation ID each time.
  Open logs directly from each invocation's `toolCallIds` in dispatch order.
  A retry appends its ID and preserves the previous attempt.
  A model invocation waiting for an answer carries
  `waitingQuestion: { questionId, ticketId }`. Open that ticket in Group Chat.
  The answer uses the existing ticket API. A provider hold uses `heldRequest`
  separately. Neither the client nor a reply grants additional file access.
- `listActivities` returns chronological events for one execution. Use the run
  and tool call IDs to open exact details. Keep earlier events visible after a
  problem clears. Never reconstruct current blockers from the activity log.

### Definition update decisions

`getDefinitionUpdate` returns the pending revision and affected steps, or null.
Use the qualified IDs to group steps by stage. Pass the flow, revision and choice
to `resolveDefinitionUpdate`. Reject a superseded revision with CONFLICT.

- `later` returns null and suppresses prompts for that revision. Explicit Execute
  still uses current definitions.
- `rerun` returns an update preview for the affected steps, which may be disjoint.
  Reuse existing results where applicable. Show the same confirmation dialog
  and call `execute` only after approval. Canceling the preview starts no work.

## Artifacts and review

The execution workbench uses [client.artifacts](../../src/api/artifacts.ts) and
[client.review](../../src/api/review.ts). Observers can inspect results and evidence.
The server checks access and current revisions again before accepting any change.

### Inspect an artifact

Use `listRevisions` for a flow and artifact ID. Both listing and `getRevision`
require a target branch or worktree context. The same revision may be fresh in its
worktree and stale on the target. Files from a failed attempt remain available
for inspection with `usable: false`. Never offer them as usable downstream inputs.

Use `getDiff` with two revisions of the same artifact. A null patch indicates a
binary change. Read file content on demand with `getFileContent` and keep the same
revision and path across cursor requests. Decode each base64 chunk independently.

For a declared [output view](../../spec/step.md#output-views), call `getOutputView`
with the producing run and artifact revision. The server resolves the view recorded
for that run. A document references one file. File lists, sections and table rows
are paged. Reviewed section and row IDs remain stable across reorderings.

### Markdown output contract

The view declaration uses `kind: 'sections'` and optional `review`. Remove
`by` from declarations. [Heading structure and marker identity](../../spec/step.md#markdown-sections)
apply together. A Markdown `document` keeps the file contract. Build its TOC
from the Markdown source, preserving headings across file chunk boundaries.

For `sections`, return the following entries in source order in the existing
`getOutputView` response. Include grouping nodes even though they have no
review item.

```ts
type MarkdownSection = {
  id: string
  title: string
  level: number
  revision: Revision
  content: string
}

type SectionOutput = {
  kind: 'sections'
  title: string
  sections: Page<MarkdownSection>
}
```

- `id` is the marker ID for reviewed content. For nodes without a marker,
  supply a unique navigation ID scoped to the artifact revision. Never use
  such an ID to carry confirmation across revisions.
- `title` is the heading text and `level` is its depth from 1 to 6. Use level
  0 and an empty title for unheaded introductory text in an unreviewed file.
  Preserve hierarchy across page boundaries. A page boundary does not
  reset the heading stack.
- `content` contains only direct Markdown, including original diagram fences.
  Exclude the heading, marker and descendants. An empty body denotes a group.
- `revision` tracks the title and direct body, excluding order, depth and
  child content. Match review items by output identity, marker ID and item
  revision. Use the ID to retain ticket links after a rename. See
  [item review](../../spec/interactions.md#item-review).

### External edits

Open in Editor uses the local `editorPath` only when supplied for the editable
copy. The TUI has no artifact text editor. If a step is writing in the worktree,
pause the work before editing. Historical content remains readable by revision.

Use `listManualEdits` to inspect stable diffs, affected paths and steps.
`confirmManualEdit` identifies the exact edit and diff revision. Recheck both
the source and selected paths at confirmation. Reject a changed diff with CONFLICT
and present the new diff before proceeding.

| Source | Available decisions |
| --- | --- |
| Managed worktree | Commit selected paths or leave the edit pending. |
| Project checkout | Use the committed snapshot, import a copy of selected changes or explicitly move them. |

Preserve the checkout and staging by default. Follow the [manual edit rules](../../spec/engine.md#manual-edits)
before removing any original change. Return the new artifact references, or an empty
list when no revision was created. Accepted edits still require checks and gates.
Show affected work and use the execution preview for a user-requested rerun.

### Confirm items and approve results

Use `getResult` with a run ID for its current result or include a revision to inspect
history. Keep the returned result reference for `getChecks`, `getReviewItems` and
`approve`. A revision covers both the result and applicable approval evidence.
A different Git commit alone does not invalidate approval.

Read `review.total`, `review.remaining` and `review.byArtifact` from the result.
Use `getReviewItems` in artifact and content order, optionally filtered by
`artifactId` and `pendingOnly`. Each item carries its path, stable ID, content
revision and linked tickets. Restart pagination when confirmations change the
filtered list. Preserve confirmations only across matching identities and content.

| UI action | Client call | Scope |
| --- | --- | --- |
| Approve | `review.confirmItem` | Displayed result, artifact ID, item ID and item revision. |
| Approve All | `review.confirmAll` | All remaining items of the displayed result revision, including unloaded pages. Returns the updated result. |
| Approve Step | `review.approve` | Separate gate decision using the displayed result reference. |

Check the revision before writing any confirmations. Reject stale actions with
CONFLICT, refresh and require a new decision. Manual approval requires all current
confirmations, checks and clearance of blocking tickets and questions. Preserve
item status when recording the gate actor and authorization. `repairStarted` marks
a result already sent for repair. It does not restrict opening another discussion.

### Request changes

Both buttons call `tickets.createFeedback`. Bind the run, worktree and revision in
`context`. The target is a step, a log invocation with an optional tool call, or
an artifact revision and file path with an optional section or row identity.
Include selected text or a one-based inclusive line range when present.
The server creates the ticket and first message together. It defaults `blocking`
to false for `discuss` and true for `request_changes` unless explicitly overridden.
Return the ticket and publish ticket and review updates. Neither action starts work.

Record an explicit decision with `tickets.decideFeedback` using the ticket ID,
original context, outcome and reason. The user's acceptance of `no_change` closes
the ticket with evidence and releases its blocker. A `repair` decision keeps the
thread open. It permits `review.previewRepair(ticketId)` after route validation.
A post or mention cannot substitute for a decision.

Show the [repair plan](../../spec/engine.md#request-changes) and affected running steps.
Reuse an authorized active execution or present the new execution's delegation for
authorization. If another execution blocks repair, display its identity and status.
Obtain a new preview after the user resolves the conflict.

On confirmation call `review.confirmRepair` with the preview ID. When downstream runs
are affected require an explicit stop or keep-running choice. Revalidate the target,
affected runs and authority on submission. Reject stale previews with CONFLICT.
Cancel sends no command. The response links the ticket and original result to the execution
and new step run. Apply normal checks and gates to the revised result.

## Tickets and Group Chat

Use [client.tickets](../../src/api/tickets.ts) for both the shared flow feed and
individual [ticket threads](../../spec/interactions.md#group-chat). Observers can
read discussions and evidence. Only a managing client can post or submit answers.

### Find and reply to a ticket

- Use `listTickets` for a flow, optionally filtering by status or `needsUserReply`.
  The latter means an open question awaits the user. A blocking ticket may be
  waiting for a step instead. Use `getTicket` for its assignment, work context,
  queue time, evidence, open questions, counters and escalation.
- Call `listMessages` with either a flow key or a ticket ID. Open the message's
  ticket before replying from the feed. Use `replyTo` for the original message.
  The server checks that it belongs to the same thread.
- `listTickets` and `getTicket` expose optional `agentActivity` for the first
  outstanding discussion request. Its `actor` is a step or the Assistant.
  Its `status` is `pending`, `running`, `budget` or `unavailable`. The
  `queued` count excludes this request. Omit activity when idle. Refresh
  on ticket changes, including transitions without a new message. Keep
  model request details and connection diagnostics out of ticket payloads.
- Use `listParticipants` for eligible mentions. Default to the ticket worktree.
  If a step has several possible worktrees and the context does not select one,
  ask the user to choose. Validate the recipient and work ID again on submission.
- `sendMessage` records discussion. Mentioning a step neither changes the assignment
  nor authorizes work. Use the [feedback decision](#request-changes) for a result repair
  and the Assistant for general conversation.

### Answer a question

Use `getQuestion` to display the question, options, evidence and current context.
Replying selects the question. Show every selected target before calling
`submitAnswer` with the answer text and at least one question ID, work ID and
revision. Provide supporting evidence for each applicable revision. A shared
decision has one answer ID and separate application states for its targets.

The server derives the sender, answer author and authorization. An Assistant
acting for the user remains the author. A message may reference multiple answers.
Discussion alone never settles a question.

If any selected question closed or its context changed, return CONFLICT and apply
no part of the answer. Refresh the questions and confirm the revised selection
before resubmitting. Retain late replies in history without changing the decision.

### Follow resolution

`getResolution` returns null before the first resolution. Follow the latest answer,
repair and verification against the recorded worktree and revision. A resolved
ticket awaits requester acceptance. Reopening preserves its ID, history and counters.
The engine owns routing, queue dispatch, handback, verification and escalation under
the [ticket rules](../../spec/tickets.md). Escalated questions use the same answer
operation. A settled decision can still be waiting for application or verification.

For an escalation, render only the actions offered in `ticket.escalation.actions`.
A normal reply supplies guidance. Dismissal leaves the question open and sends
nothing. A manager may include one optional `intervention` in `submitAnswer`
for that single open question at its displayed work ID and revision.

- `{ kind: 'extend', attempts: number }` grants 1 through 100 additional attempts
  against the exhausted limits. The current counts are preserved.
- `{ kind: 'verify', commit?: string }` requests verification of the edited
  checkout or a full 40- or 64-character Git commit ID from its local history.

The answer records the intervention. Refresh the ticket, execution, review and
artifact views after submission. A failed request leaves the original question
available. A resolution references the evidence supporting the decision.

## Tools and logs

[Workspace and tool operations](../../src/api/tools.ts) use the connected project.
Pass the displayed source and revision to `workspace.trustExternalSource` or
`workspace.denyExternalSource`. Reject changed revisions with CONFLICT. Refresh
Problems and affected steps after either decision. Recheck trust before loading code.

`tools.check()` prepares trusted environments for the selected flow without
starting tasks. Report blockers per tool and affected steps. Defer worktree-only
checks until dispatch. List active calls and calls needing action by default.
Fetch history on demand. Refresh call details and actions after process changes.

Interrupt returns the recorded outcome if the call already ended. Report unresolved
termination in the status and withhold retry until the process tree has stopped.
Retry of an interrupted call requires an active execution. If the execution ends in failure, use a
fresh Execute; `tools.retry` returns BLOCKED. Retry retains the invocation and worktree and links `retryOf`.

Open a log at the last 200 lines by default. Bound every response and scope cursors
to one call. Use `next` after a log notice or reconnect. Reading older text with
`before: previous` leaves the live cursor unchanged. Each retry has its own log.

## Assistant

The Assistant can inspect sites through `workflow/listSites`. Proposals for
`workflow/changeSite`, `workflow/duplicateDefinition` and
`workflow/deleteDefinition` require confirmation. Bind site changes to the
scope and expected revision. Installing a site grants no trust. Recheck
dependencies before deleting a definition. Preserve the source when duplicating.
Its `q3_` tools call the application API. An explicit request is recorded as an
`assistant_request` authorization; operations that need confirmation also carry
`assistant_confirmation`.

[AssistantApi](../../src/api/assistant.ts) uses one active conversation per project.
Initialize an empty local conversation without contacting a provider. If local
state is absent on first open, create it before returning the first snapshot.
Reuse any existing conversation. The snapshot always identifies the active session.
Reopen it across workbenches and project restarts. Bind each submission to its
session and resolve the displayed selection, worktree and revision at acceptance,
including queued messages. Reject stale selections with CONFLICT. Keep late replies
in their original session after `newSession()`. Reset the model override on /new.

Save the Home draft as it changes. A failed send preserves it. On acceptance,
clear only the submitted Home draft, preserving any newer edits. An accepted
send returns a turn immediately. Follow [Steer, Queue and Stop](../../spec/assistant.md#messages-during-a-response).
Route text deltas by session, turn and message. Reload messages after reconnect.
Use `connections.retryRequest(requestId)` for held Assistant and STEP requests
only when Retry is available. Recheck execution state, connection and budget
before dispatch. A tool retry still uses `tools.retry(toolCallId)`.

Ask for clarification in chat before acting on an ambiguous target. Bind each
confirmation ID to one proposed operation and its exact scope. Recheck authority
and target state on confirmation. Reject stale confirmations with CONFLICT and
unauthorized commands with PERMISSION_DENIED. Report a denied operation during
an accepted turn as rejected. Keep restricted STEP data and credentials out of
public messages, events and errors. Publish delegated decisions after the shared
operation succeeds, recording the Assistant as actor and the delegation separately.

A reply records each tool call or application operation with its kind, optional
detail and `textOffset`, the UTF-16 position in the reply text where it occurred.
Interleave text and activity by that offset. Several operations can be active at
once, so match updates by operation ID.

The `confirmation` turn state is a permission request. `confirm` takes `once`,
`always` or `reject`. A message of up to 4,000 code units is accepted with
`reject`. `always` requires the request's `rule` and otherwise fails with
VALIDATION_ERROR. A request without a rule can only be allowed once.

Load output with `getOperationOutput` when `hasOutput` is set. Offsets count
UTF-16 code units and a page holds at most 65,536. Follow `nextOffset`.
`truncated` means the recorded output itself was cut. Load the diff of an applied
change with `getOperationDiff` when `hasDiff` is set, and the diff of a pending
request with `getConfirmationDiff`. Missing content returns NOT_FOUND.

`listPermissionRules` is available to observers. Only the manager can call
`removePermissionRule`. Rules belong to the project. The client reads whether
`full` is active from the effective `assistant.permissions` setting. The
Assistant cannot propose a change to that setting, and its file tools cannot edit
User or Project `config.yaml`.

## Settings and connections

[SettingsApi and ConnectionApi](../../src/api/settings.ts) use the
[configuration layers](../../spec/configuration.md#configuration-layers).
Path segments preserve IDs containing dots. Each field shows its local value,
the value inherited from below and the effective value across all layers.
Remove an override to inherit. Setting a nullable tool field to null explicitly
clears it. A model reference retains everything after the first slash as its model ID.

Validate the edited layer and merged settings without writing. Apply rechecks
the revision and validation before committing the whole edit. Reject stale edits
with CONFLICT and invalid edits with VALIDATION_ERROR and field diagnostics in
`details.settingsDiagnostics`. Neither changes saved settings. Return the updated
view and identify paused executions made stale by effective changes. Overridden
edits that leave execution settings unchanged do not invalidate Resume.

The server publishes settings and workflow changes for shared files modified outside
the current process. On a workflow event, compare registrations before refreshing the
Explorer. Keep the selected definition when it still exists. Preserve dirty settings on
a revision conflict until the user explicitly reloads.

Create, replace or remove a connection with the User settings API. The Connections
screen applies the edit directly from Connect, Save connection or confirmed Delete. A saved connection can
remain unauthenticated. Authenticate only a saved connection and check that the
method matches its provider. `authenticate` keeps API keys separate from
subscriptions. For `chatgpt`, `variant` selects `chatgpt-token-sharing`,
`chatgpt-browser` or `chatgpt-headless`. For `claude`, it matches the saved
`claude_profile` (`isolated` or `local`, absent means isolated). The client
cannot choose a filesystem path, callback endpoint or executable.

An explicit pending login returns a private `attemptId`. Pass that UUID to
`reconnect(connectionId, attemptId)` for a status read that never launches
another worker, or to `cancelAuthentication(connectionId, attemptId)` to
cancel that attempt only. Send the pair as an object. Legacy ID-only calls
still accept a string; do not use them for polling a selected attempt.
Only the manager may use these operations. Never put attempt IDs, private
URLs or device instructions in connection lists or events.
Refresh the list after sign-in. Keep credentials out of configuration,
responses, events, fixtures, logs and diagnostics. Return only safe status details.

An OpenAI-compatible connection takes a base URL and explicit model IDs. Keep the
provider's full model ID after the first slash. Accept HTTPS or HTTP on loopback
without embedded credentials, query or fragment. A credential environment variable
names a server-side value. Never return that value to the client. Subscription
connections use provider sign-in.

User settings and connections are shared by projects using the same
`Q3STUDIO_HOME`. Project overrides survive End Session. Session overrides expire
on exit. Each execution captures its budget at launch.

## Usage, cost and budgets

[UsageApi](../../src/api/usage.ts) supplies the session and project totals for
the snapshot. Load breakdowns on demand. Count each dispatch once, combining
streamed usage and retaining retries as separate calls. A delegated decision
belongs to the Assistant even when linked to an execution. Use the recorded
[cost basis](../../spec/llm.md#usage-and-cost), counting cached tokens once.
Keep currencies separate. A positive unknown call count marks totals incomplete.

Check recorded spend before each covered model dispatch. At or above the limit
hold only those calls. Keep recording in-flight usage and allow eligible tools.
Assistant spend survives /new and model changes. Edit its limit in Settings.
Provider quota and rate limits remain independent of both budgets.

For a ticket with the increase_budget action, load its execution budget. Only
the user can submit the new total. Reject stale revisions or mismatched tickets
with CONFLICT and non-increases with VALIDATION_ERROR. Persist the increase and
compare current spend in the same operation. Return held with the open ticket
if the new limit is still insufficient. Otherwise resolve the ticket and refresh
the budget and ticket views. Preserve Pause. Decide Later sends no command.

## Problems

[ProblemApi](../../src/api/problems.ts) lists current project and environment
diagnostics for definitions, settings, tools, external sources and connections.
Flow and execution filters describe which work a diagnostic affects. Counts in
snapshots and events cover the project. Upsert by stable diagnostic ID and clear
only the resolved ID. A cleared ID returns NOT_FOUND.

Open definitions at the reported source location. Fetch permitted actions on
demand and recheck access and revision at dispatch. Report a broken connection
once even if several requests are affected.

Keep run failures and tool findings in Activities and Step Inspect, linked by
run and tool call IDs. Keep approval decisions with the result. Quota waits and
retries belong to `TaskInvocation.heldRequest` or the held Assistant turn. None of these
operational events creates a problem or changes the counters.

## Shared values

Use [common.ts](../../src/api/common.ts) for shared contract types.

- IDs and revisions are opaque strings. Aliases document intent without enforcing
  distinct types at compile time. A repeated task can have invocations `inv-1`
  and `inv-2` in one step run. Retrying a tool in `inv-2` creates a new call ID
  while preserving the invocation ID. See [execution identity](../../spec/engine.md#execution-identity).
- Compare a flow by its ID and source. A site source uses its registered identity.
  Changing the revision preserves [flow history](../../spec/workspace.md#flow-identity-and-history).
- Use `DetailRef` to identify a resource for retrieval and include its revision
  when an operation acts on a specific version. Use one-based line and column
  numbers in `SourceLocation`. Omit unknown positions.
- Exchange timestamps as ISO 8601 UTC strings with a trailing `Z`. Localize at display time.
- Return arrays for bounded lists. For paged lists, omit the initial cursor and
  pass the returned `nextCursor` unchanged with the same filters. Its absence ends
  traversal. Use independent [log positions](../../spec/application.md#tool-logs) for tool output.
- Cancellable queries take `RequestOptions` as the final argument. Aborting a
  request stops the client waiting. Accepted server work continues until controlled
  by an explicit operation.

## Failures

Reject failed operations with [ApiError](../../src/api/error.ts). Supply a readable
reason and identify the target in `details.target` for rejected actions. Connection
failures can occur before a target is available. The transport adapter validates
external error data and reconstructs an ApiError so callers can use `instanceof`.
Never expose credentials, internal stack traces or raw provider payloads.

| Code | Meaning and response |
| --- | --- |
| VALIDATION_ERROR | The submitted operation is invalid. Use `details.location` to locate a declaration when known. |
| NOT_FOUND | The requested resource could not be resolved. |
| PERMISSION_DENIED | The caller lacks authority, for example an observer attempting a write. |
| CONFLICT | The target changed. Compare `details.target.revision` with `details.currentRevision` when applicable and refresh before acting. |
| BLOCKED | A prerequisite is missing. Present the blocker and available remedies. |
| UNAVAILABLE | The service is unreachable or temporarily unavailable. Reconcile state before retrying a write. |
| INTERNAL_ERROR | The service encountered an unexpected failure. Present a safe explanation. |

Catch errors as unknown, narrow with `instanceof ApiError` and branch on `code`.
Rethrow unrecognized exceptions. Avoid parsing messages for control flow.

A draft validation query returns diagnostics even for an invalid draft. Saving
that draft can reject with VALIDATION_ERROR. An accepted execution that later
fails reports that failure through execution state and updates.
