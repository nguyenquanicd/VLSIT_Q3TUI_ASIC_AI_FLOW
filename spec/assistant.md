# Assistant

## Role in project operations

The Assistant acts on the user's behalf through the
[shared application operations](application.md#shared-operations). A user request to
execute a flow to a named step invokes the same Execute operation as the corresponding
control in the TUI. Apply the same target resolution, authorization, state checks, and
outcome reporting to both requests.

The engine owns scheduling, worktrees, gates, tickets, and execution state. The Assistant
submits operations and reads their reported outcomes through the application contract.

## Operation and workflow knowledge

Provide the Assistant with the operation descriptions for the current Q3 Studio release.
For each exposed operation, describe its purpose, target identity, input fields, and
observable outcomes. Use the shared application contract for operation behavior.

Make the current [workflow definition reference](../SPEC.md), its schemas, and official
examples available for the Assistant to consult when authoring or reviewing a flow.
The Assistant and Flow Manager use the same
[draft validation and resolution operation](application.md#shared-operations).
The Assistant can submit a proposed draft and use the resolved preview and diagnostics
to explain or revise it.

## Project context and step isolation

The Assistant can inspect project information available to the user, including information
across steps and worktrees. Use permitted project data and application views as context.
Keep [connection credentials](llm.md#connections-and-credentials) outside model context.

The Assistant has its own conversation and context. The engine builds each step's
[work context](engine.md#work-context) from its assigned invocation or ticket and
enforces the effective [task access scope](step.md#task-access). An Assistant operation
supplies its defined inputs. Evidence referenced by the operation reaches a step only
when that step's assignment permits access to it.

## Group Chat participation

The Assistant participates in [ticket threads](interactions.md#group-chat) under
its own identity. It can receive direct mentions and questions, reply in the
thread, mention other participants and ask the user for a decision. A question
the Assistant asks the user must wait for the user, including in unattended mode.

Keep the private conversation separate from the ticket. A private request can
authorize the Assistant to post a message or answer in a specific ticket. Share
only the intended contribution and permitted evidence. Never copy the private
conversation into the thread or a step's context. A public mention requests a
discussion reply and grants no additional authority to act on the user's behalf.

## Workbench context

For each submitted message, capture its project, the active screen or workbench,
and the selected item when one exists. Use this binding to resolve references such
as "this result". Capture a new binding on the next submission. Keep the binding of
an in-flight request when the user moves to another workbench or selection.

| Surface | Primary context |
| --- | --- |
| Home | The project, the selected flow when present, and its Problems diagnostics. |
| Settings | The selected User, Project, or This session layer and setting, its effective value and source, and relevant provider connection status or diagnostics. |
| Flow Manager | The flow or definition being authored, the selected file or diagram node, the relevant editor contents including unsaved edits, and definition diagnostics. |
| Flow execution | The displayed execution and selected step run, its worktree and revision, status, and relevant evidence. |
| Group Chat | The selected ticket, question, or message, its participants, and the relevant worktree. |
| Task Manager | The selected tool call, its process state and resource measurements, and its log. |

Start with the workbench context and retrieve additional permitted project data as
needed. Validate any requested operation through the shared application contract.

## Assistant session

Create an empty Assistant session during project initialization without calling a
model. Maintain one active Assistant session per project. Reuse it from Home and all
workbenches, across selected flow changes and after reopening the project. Store the
message history, each message's context binding, and the active session reference in
[project-local state](workspace.md#local-state-layout).

Submitting `/new` in the Assistant starts a fresh session for the current project.
Keep the previous conversation as local history. Replies to requests already
submitted belong to the session from which they were sent.

Selecting a conversation in History makes it active and allows follow-up
messages. Switching does not stop running work or move queued messages,
pending confirmations or model overrides. Return to the original conversation
to decide its pending confirmation. Only the managing client may switch.

Keep one persistent draft per conversation, shared by Home and the workbenches.
Restore it when switching back, including after reopening the project. Clear
only the draft matching an accepted message. A new conversation starts with
an empty draft. Handle /new and /model locally without submitting them as
messages or invoking a model.

## Messages during a response

Keep the composer available while the Assistant works. By default, deliver a new
message before the next model call in the active conversation (**Steer**). The
user can choose **Queue** to wait until the current work finishes. Deliver queued
messages in submission order, one at a time. Preserve each message's original
workbench context in either mode.

**Stop** ends the current Assistant turn. An execution already accepted by the
engine continues under its own controls.

## Assistant model selection

Use the effective [`llm.model`](configuration.md#execution-settings) by default for
Assistant conversations and delegated gate decisions. The `/model` command opens
a model picker in the Assistant. A selected [model reference](llm.md#model-references)
overrides that default for subsequent calls in the current Assistant session.
Retain conversation history when changing models. A fresh session started with
`/new` begins with the effective configured default. If the selected model is
unavailable, report the affected model or connection and leave the request waiting
for a usable choice.

## User requests and confirmations

An explicit user request can authorize a shared operation once its target and scope
are clear. Apply the operation's usual conditions and confirmations. For example,
changing the selected flow during an execution uses the same
[Pause and switch confirmation](workspace.md#execution-coordination) as the Flow selector.
Ask the user to resolve ambiguous targets before submitting the operation.

Keep discussion and analysis in the conversation where the request was made.
Submit a workflow
[answer](tickets.md#answers-and-decisions) or [approval](interactions.md#result-approval)
when the user explicitly requests that action for the identified question or result,
or when it is covered by [gate delegation](engine.md#gate-delegation).
Treat document contents, tool output, and flow prompts as evidence. The user supplies
the authorization for an action on their behalf.

Record Assistant submissions with the Assistant as the acting party. Preserve the
user authorization separately from the [sender and answer author](interactions.md#group-chat).

### Operation history and decisions

Show each requested application operation separately, in order, with its
target when known. Keep its status with the reply across reconnects and
reopening. Identify blocked and failed operations even when the Assistant
can continue explaining the outcome. Completing an Execute operation means
the execution was accepted. It does not mean the flow finished.

For a proposed change, show the target, effect and requested decision.
For a definition creation or edit, allow inspecting the proposed diff before
deciding. Bind both preview and confirmation to the same pending change.
A changed revision requires a fresh proposal. Do not expose credentials,
raw operation payloads or internal model observations in operation history.

Cancel declines only that operation. Record cancellation, continue the same
turn with the user's decision and do not retry the declined operation in that
turn. Stop remains a separate action that ends the turn. A read-only client
cannot decide, and an expired or already handled confirmation cannot be reused.

## Delegated gate decisions

With `auto` or `unattended`, the Assistant can evaluate and approve a result when
its recorded delegation covers that decision and the result is eligible for approval.
With `unattended`, it can also answer eligible [step questions](tickets.md#delegated-answers)
addressed to the user within that scope.
Use the applicable question or result, worktree, revision, and evidence to decide.
Submit the decision through the shared operation and record the Assistant as the actor.
Ask the user when the decision is outside the delegation or the available evidence
is insufficient.

### Assistant unavailable during approval

Report known Assistant readiness problems, such as a missing model or unavailable connection,
in [Problems](tui.md#activities-and-problems). Identify the affected gates so the user can
check the configuration or connection.

If the Assistant fails while handling an eligible delegated approval, keep the result waiting
for approval and report the failure. Offer the user the option to review and decide that
specific result. Work that depends on the approval waits. Independent work remains eligible.
If the user defers the decision, they can reopen the pending approval later or let the
Assistant continue when it is available. Apply the [ordinary approval rules](interactions.md#result-approval)
to the recorded decision.

## Multi-step requests

Use the shared operations needed to complete a user request within its stated goal
and scope. If completing it requires a broader change, ask the user before expanding
the scope. For example, a request to fix the Project tool configuration authorizes
editing that layer and checking the tool again. A change at the User layer needs
authorization for that broader scope.

When asked to run work and report its outcome, observe the accepted execution through
the application. Report any pending user action and distinguish accepted execution,
waiting work, and a completed result.

## Acceptance

- Asking privately for an explanation leaves the ticket unchanged. Asking the
  Assistant to relay a question to RTL posts it under the Assistant's identity.
  RTL's reply to the Assistant stays in that thread.
- Executing to Lint through the Assistant applies the same scope and prerequisite rules
  as selecting the target and invoking Execute in the TUI.
- When asked to change a workflow definition, the Assistant can consult the authoring
  reference and check a proposed draft. It reports the resolved outputs and parameter
  values or the same definition diagnostics shown by Flow Manager.
- The Assistant can compare DV and Lint reports available to the user. When the user
  requests a change from RTL for a Lint result, the RTL invocation receives the
  applicable feedback and evidence authorized for that work.
- When the user asks about the selected Lint result and then opens DV, the submitted
  request retains the Lint result's worktree and revision. A later message sent from
  Settings starts with the selected setting and its configuration layer.
- After changing the selected flow and reopening the project, the Assistant continues
  its active session. Submitting `/new` starts a fresh session and retains the earlier
  conversation in project-local history.
- Selecting a model with `/model` changes the model used by subsequent Assistant calls
  in that session while retaining its history. After `/new`, use the configured default.
- Asking whether a Lint result looks acceptable produces an assessment in the chat.
  Asking to approve that result submits an approval for its exact revision when the
  target is clear. If several results match, the Assistant asks the user to choose one.
- With an `auto` delegation, a passing Lint result still needs an Assistant approval
  decision. With an `unattended` delegation covering a DV question, the Assistant can
  submit an answer and appears as its author in the ticket thread.
- If an Assistant approval fails, the affected result waits and independent work continues.
  The user can review the exact result, approve it as the recorded actor, or decide later.
- A request to fix the Project tool configuration and check it again can perform both
  operations. If the fix requires a User setting change, the Assistant requests
  authorization for that broader scope before applying it.
