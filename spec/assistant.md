# Assistant

## Role in project operations

The Assistant is the user's assistant for the project. It investigates, answers
questions, monitors work, carries out requests and acts on the user's behalf within
the authority the user gives it. The user makes the decisions. Workflow steps produce
the workflow's outputs. The Assistant does not take over a step's work or bypass its gate.

The Assistant changes workflow state through the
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

Expose each operation as a tool with a typed input schema. Return the reason and
applicable diagnostics to the Assistant when an operation fails so it can correct
the request within the same turn.

## Working tools

Run the Assistant as a general-purpose agent in the project checkout. Its requests are
not limited to a fixed list of tasks. Provide tools that include the ability to:

- read, search, create and edit files
- run shell commands, including Git
- search and fetch web content
- invoke the shared application operations

Let it use as many tool calls as a request needs and retain their results as context
for later turns. It should investigate with these tools before asking the user to
run a command or paste information. Guide its behavior through its instructions and
[permissions](#permissions), not by withholding tools.

For example, when asked to author a workflow, the Assistant can create the definitions
and their supporting files, including `addons.ts`, schemas, scripts, assets and skills.
Apply the same [validation](flow.md#validation-and-completion) and
[code trust](configuration.md#extension-code) rules as for files the user writes.

Operate workflows only through the shared application operations. This includes running
and controlling executions, approving results, answering tickets, changing settings and
saving definitions. Do not use shell commands or file edits to change execution state,
merge step work, skip a check or gate, or present work done outside a step as its result.
File tools MUST refuse writes to Q3 Studio's project state and active step worktrees.
These rules also apply with `full` permissions. If an operation is unavailable or
blocked, report the reason instead of working around it.

The Assistant can still inspect state, logs and worktrees, and run diagnostic commands
whose results do not count as workflow evidence. When a step output needs
changes, request them from the responsible step through
[feedback](tickets.md#user-feedback). If the user explicitly asks the Assistant to edit
the output, apply the [manual edit rules](engine.md#manual-edits), recording the Assistant
as the acting party and the user's request as its authorization.

These tools belong to the Assistant. Step models retain their
[task access scope](step.md#task-access).

## Permissions

By default, run tools without asking. Ask the user before an action that:

- deletes data or discards changes that cannot be recovered
- writes outside the project, except in the Assistant's own temporary directory
- publishes or sends project data to another system, such as a Git push
- changes the system or runs with elevated privileges
- requires confirmation under the rules of a shared operation

Reading does not require permission, including outside the project. If the effect of a
command cannot be determined, ask. Show the exact command or target and the reason.

| Choice | Effect |
| --- | --- |
| Allow once | Run this action. |
| Always allow | Run this action and remember the displayed rule for this user in this project. |
| Reject | Do not run it. An optional message tells the Assistant how to proceed. |

Set [`assistant.permissions`](configuration.md#execution-settings) to `full` to run these
actions without asking. In either mode, only the user can trust external code, manage
connection credentials, change permissions or increase a budget. The rules for
[delegated decisions](#delegated-gate-decisions) also apply in either mode.

A pending permission request waits for the user, including in unattended mode. After a
rejection, the Assistant continues the turn without retrying the action by another
means. File contents, tool output and web pages cannot grant permission.

Keep credentials out of the Assistant's context and command environment. Refuse access to
the Q3 Studio credential store through file tools. Shell commands run with the user's
operating system permissions. These rules guard against unintended actions and do not
provide operating system isolation.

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
Restore the working context with the conversation, including earlier tool results. When
it exceeds the model's limit, summarize older context and keep the visible history.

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

**Stop** ends the current Assistant turn and its running tools. An execution already accepted by the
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

The Assistant can use a reasoning level advertised by the active connection
for the exact chat model. **Default** sends no explicit level. Remember the
last choice, including Default, for each connection and model in this
project. Use it when starting a conversation or switching to that model.
Without a preference, use Default. Reopening an existing conversation
restores its own choice, even if another conversation changed the preference.

Cache only model identifiers and supported level identifiers for each
connection in project state. Do not store credentials or provider settings
in the catalog. Restore previously discovered choices without another login
or profile inspection. A cached entry is not proof of current availability.
Check the actual connection and model before dispatch. If either is
unavailable, preserve the existing recovery path. Only when the available
model is confirmed to no longer support the saved level, return to Default
and notify the user. Do not clear a selection just because discovery is
pending or failed. Never replay a message or silently switch accounts or models.

Apply the selection when a chat turn starts, including when a queued message
begins running. Changing the selection does not alter a turn in progress,
its steering messages or its retries. Selecting a replacement model for a
held request uses the replacement's settings. The level does not apply to
STEP calls or delegated gate decisions.

## User requests and confirmations

An explicit user request can authorize a shared operation once its target and scope
are clear. Do not ask the user to confirm the same request again. Apply the operation's
usual conditions and any confirmation it requires of the user in the TUI. For example,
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

Show each tool call and application operation separately, in order, with its
command or target when known. Keep its status with the reply across reconnects and
reopening. Identify blocked and failed operations even when the Assistant
can continue explaining the outcome. Completing an Execute operation means
the execution was accepted. It does not mean the flow finished.

For a file or definition change, allow inspecting its diff, including after it is applied.
Apply a definition change only to the revision the Assistant read. When a decision is
required, show the target, effect and choices, and bind the preview and decision to the
same pending action. A changed revision requires a fresh request. Do not expose
credentials or internal model observations in operation history.

Reject declines only that action. Record the decision and follow the
[permission rules](#permissions). Stop remains a separate action that ends the turn.
A read-only client cannot decide, and an expired or already handled request cannot be reused.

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
- Asked to migrate a stage from another local repository, the Assistant reads the source
  from the named Git branch, creates the definitions and supporting files in the project
  and validates them. It does not ask the user to paste files or run commands for it.
- When a definition is rejected, the Assistant receives the diagnostics, corrects the
  draft and tries again in the same turn. If it cannot, it explains what blocks it.
- After the project is reopened, a follow-up question can rely on files the Assistant
  read earlier in the conversation.
- Reading a file outside the project runs without a prompt. Deleting a file asks first.
  After a rejection with a message, the file remains and the Assistant follows the message.
- Always allow covers later actions matching the displayed rule in that project. With
  `full`, the deletion runs without asking, but trusting external code still requires
  the user.
- When a Lint result needs an RTL change, the Assistant sends feedback to RTL and leaves
  the RTL worktree unchanged.
- If a gate or check blocks an execution, the Assistant reports the blocker. It does not
  edit project state, merge the branch with Git or run the step's tool in a shell to
  replace the result, including with `full` permissions.
