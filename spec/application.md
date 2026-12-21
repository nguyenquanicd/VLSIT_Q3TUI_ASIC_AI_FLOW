# Application Contract

## Local clients and execution ownership

Q3 Studio owns each project execution and its state for the local user. Clients attach
to that execution. Closing a client detaches it while the execution continues under the
ordinary [engine rules](engine.md#execute-and-scope). The [TUI](tui.md) is the execution
interface for the [initial release](cli.md).

The first client to open a project manages it. While that client is connected, other
clients opening the same project receive read-only access. They can inspect project
data and receive live updates. The server MUST reject operations from read-only clients
that change data or control execution, including requests through the Assistant.
When the managing client disconnects, the next client to open the project can manage it.
Clients already observing the project retain read-only access until they reopen it.

Apply the [one-execution rule](workspace.md#execution-coordination) to Execute requests
from the managing client. If the current execution owns the slot and the request cannot start under
the engine rules, return its execution ID and current status. End that request there.
An Execute can supersede a paused or stale execution under the [engine rules](engine.md#execute-and-scope).

Commands which act on existing work identify the target. Pause identifies the execution,
a [ticket reply](tickets.md#answers-and-decisions) identifies the question or ticket it
addresses, and an [approval](interactions.md#result-approval) identifies the result and
revision being approved. Check the target's current state before applying the command.
If it no longer accepts that command, report the conflict and the current state or its
reference so the client can refresh.

## Project session

Each project has at most one active project session. Clients that open the same project
use that session. On opening a project with no active session, start one. Persist the
active session identity and its [temporary configuration overrides](configuration.md#configuration-layers)
in project-local state so reopening the project restores the same session.

Only the managing client can request **End Session**. Check the active session ID
before changing any state. If an execution needs to be paused, require confirmation
for that execution and complete [Pause](engine.md#pause-and-resume) before ending
the session. Never pause a replacement execution on an earlier confirmation.
If Pause fails, keep the session, its overrides and cost interval open. Leave
clients connected and report the failure.

Ending the session clears its overrides and closes its cost interval. The next session
starts with inherited settings and its own cost total. Recorded execution configuration,
project history, and project-wide usage remain available.
Preserve paused work and its recovery state. Notify every attached client, including
read-only clients, that the session has ended before disconnecting them.

## Shared operations

The TUI, [Assistant](assistant.md#role-in-project-operations), and CLI use the same behavior
and target identities for the operations they expose. The owning specification defines each
operation's eligibility, inputs, and effects. Clients present the outcomes using the project
state and the detail views described below.

| Operation | Target and observable outcome |
| --- | --- |
| Open project, list or select flows | A project path or flow key. Report the current project, discovered flows, or selected flow and its validation state under [workspace rules](workspace.md#flow-selection-and-execution). |
| End project session | The project and its active session ID. Close it under the [project session rules](#project-session) and report its resulting state. |
| Validate and resolve a definition draft | A project and the draft definitions in context. Return the resolved preview or diagnostics under the [definition validation rules](flow.md#validation-and-completion). |
| Execute | A flow and optional [execution scope](engine.md#execute-and-scope). Report the accepted execution ID and its current state, or the validation error or execution blocker. |
| Pause or Resume | The execution ID. Apply the [execution control rules](engine.md#pause-and-resume) and reflect the resulting state in the project snapshot. |
| Check tools | The selected flow. Return [tool availability and blockers](tools.md#tool-checks-and-environment-setup) for its active steps. |
| Trust or deny an external source | The project, code source, and revision. Record the user's [trust decision](configuration.md#extension-code) and update the affected blockers. |
| Interrupt or retry a tool call | The tool call ID. Report the [interruption or the new call](tools.md#interrupt-and-retry-a-tool-call) within the same task invocation. |
| Retry a model request | The held model request. Authorize another attempt under the [model retry and blocker rules](llm.md#connection-blockers-and-diagnostics) and report the resulting state. |
| Reply in chat or respond to a ticket | The conversation and the addressed message, question, or ticket. Record the result under the [chat](interactions.md#group-chat) and [ticket](tickets.md#answers-and-decisions) rules. |
| Approve or Approve All | Confirm the selected [review item](interactions.md#item-review) or all remaining items of the displayed result revision. Report how many remain. |
| Approve Step | Apply the [result gate](interactions.md#result-approval) to the displayed result and its evidence. Report the approval or the blockers. |
| Discuss or Request Changes | Create a [feedback ticket](tickets.md#user-feedback) for the selected context. Report its ID and blocking status. |
| Read details | The selected conversation, artifact, result, or tool call. Return the requested detail under the snapshot and log rules below. |

Report rejected actions with their target and reason. Report an unavailable prerequisite as
a blocker on the affected work. Report failures that occur during an accepted execution in
the execution state and, when applicable, its tool call record and log.

## Project snapshot

When a client opens a project, return a snapshot of the current project state. Include the
[selected flow](workspace.md#listing-and-selecting-flows) and its validation status, the active
[flow execution](engine.md#execution-identity) when present, and current summaries of steps,
waiting tickets and approvals, and active tool calls. Include whether the project has started
a flow execution so the TUI can select its [default view](tui.md#home).
Include the [session and project cost summaries](tui.md#cost) for the title bar.
Identify the flow associated with each execution and its work. If the selected flow and
active execution refer to different flows, report both identities and their respective state.

Provide references for opening conversations, logs, result details, and artifacts. Load
the corresponding content on request. For example, opening a ticket thread retrieves its
messages, and opening a tool call retrieves the recent portion of its log. Allow reading
older messages and log sections on demand.

## State updates and reconnect

Clients can observe project state changes while the execution runs. When the state changes,
make the current summaries available to connected clients so their views can update. Include
changes made while a client is opening or reconnecting. When reconnecting, read the current
snapshot and continue observing changes. Keep the [log reading position](#tool-logs) for each
open log independently of the project snapshot.

## Tool logs

Each [tool call](tools.md#process-supervision) has a log with its own position. When opening
the log, return the latest available portion and the position after that portion. Stream
later output from that position. On reconnect, use the last received position for that
call to continue reading. Fetch older content separately on request. The project snapshot
contains tool status summaries and references used to open logs.

## Acceptance

- An observer cannot end the session. A stale session ID or a confirmation for a
  different active execution cannot end the current session or pause its work.
- If Pause fails during End Session, both clients remain attached to the same
  session. On success both receive the session-ended notification and disconnect.
- With two clients connected, the second sees execution updates. The server rejects
  its Pause and Save requests without changing the execution or the definition.
- The user starts a flow in the TUI, closes the TUI, and reopens it while DV is running.
  The TUI shows DV as running, Lint's waiting ticket, and the active simulator call.
  It retrieves the simulator log when the user opens it.
- The user can answer the Lint ticket from the TUI while DV continues.
- Two Execute requests arrive while the project can start one execution. The accepted request
  starts work, and the other receives its execution ID and status. It creates no queued execution.
- An approval sent from a client showing an older result cannot approve its replacement.
  The app reports the conflict so the client can display the current result.
- If DV finishes while a client is opening the project, the client displays its completed
  state as it begins observing the execution.
- A reconnecting client displays the current state from a fresh snapshot and continues
  reading the selected log from its last received position.
- Closing and reopening the TUI restores the project's active session, overrides, and
  cost total. After **End Session**, opening the project starts a fresh session.
