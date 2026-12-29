# Tickets

A ticket tracks a question or an observed problem from its first report through acceptance.
Assign it a stable ID. Record the requester, the issue, whether it blocks progress, and the
relevant step run, worktree, revision, and evidence. The requester can open it before it
knows the cause or what action is needed. A blocking ticket holds work that needs its
resolution. Work to resolve the ticket and independent work can continue.

Use the same runtime routing for questions and proposed repairs. Participants can reply,
mention another eligible participant, and discuss the evidence in the ticket's group chat
thread. Keep the ticket and its history when the investigation changes direction or the
recipient changes. Clear cases can be resolved or assigned in the first exchange.

The discussion can produce an explanation, a user decision, or an authorized repair. A
handback is the action of assigning that repair to an earlier step. A ticket can contain
questions and decisions during the investigation or while a repair is in progress.

## User feedback

**Discuss** and **Request Changes** each create a ticket and its first message in
Group Chat. The user is the requester. Record the initial intent and the blocking
choice separately. Discuss starts with a question or observation and defaults to
non-blocking. Request Changes starts with a proposed change and defaults to blocking.
The user may override either default before submission.

From Group Chat, the user can start either intent for a step in the selected flow
without selecting an output or log first. Resolve the step run, worktree and
revision before submission. Let the user choose among eligible targets when the
selection is ambiguous. If no eligible target exists, explain why and keep the
draft. Create the ticket and its opening message together.

Keep the step, displayed run, worktree and revision where available. Include the
selected artifact and path, section or row identity, selected text or source line
range as applicable. Preserve the original selection against its revision when the
file changes. A log selection identifies the invocation or tool call it came from.
Feedback is available independently of item review.

Both intents follow the same lifecycle. A blocking ticket holds approval of the affected result until the requester accepts the resolution.
A non-blocking ticket does not by itself hold approval. Neither intent authorizes repair; a discussion can lead to
repair, and an accepted explanation can resolve a proposed change. Record the decision and evidence in the same thread.
Any ticket not `done`, even a non-blocking discussion, holds [cleanup of its assigned Work](workspace.md#recovery-and-cleanup).
This is not a merge or approval gate, changes no repair or mention eligibility, and does not recreate a removed checkout.

## Lifecycle

| Status | Transition |
| --- | --- |
| `open` | The requester creates the ticket. Work for a receiving step enters its [queue](engine.md#step-work-queues) when it is eligible. |
| `in-progress` | The recipient starts processing an `open` or `re-open` ticket. |
| `resolved` | The recipient completes its assigned work and records the answer or repair, with evidence and the relevant revision where applicable. |
| `re-open` | The requester finds the resolved result insufficient, records why, and returns it for another handling pass. |
| `done` | The requester accepts the resolved result after any required verification. |

When the recipient marks a ticket `resolved`, its handling pass ends and it can take
other work while the requester evaluates the result. A reopened ticket keeps its ID,
history, worktree, and counters. If a receiving step handles the next pass, queue it
for that step and move it to `in-progress` when it starts. A recipient that answers in
the first exchange can start and finish its handling pass in that exchange.

### Ticket assignment

For `WorkContext.kind: ticket`, the [work context](engine.md#work-context) assignment
identifies the `ticket_id`, requester, current recipient, and ticket state. It describes
the issue, affected work and any blocking condition, and the expected result of this
handling pass. A reopened ticket includes the reason for reopening and references to the
previous resolution and verification. The shared context's `evidence` carries supporting
material and its provenance under the recipient's effective access.

The handling pass uses the receiving step's artifact grants in the ticket's worktree.
An invoked task uses its own scope; see [read-only investigation tasks](#read-only-investigation-task).
An assigned STEP reply or parent report investigation, including its resumed turn,
can use that STEP's [compacted historical findings](engine.md#llm-session-context) available when
the triggering message was posted. Keep them separate from thread messages,
attachments, and current evidence. Do not automatically share them with the requester
or other participants. Read-only investigation tasks, Assistant replies, and
user-answer classification do not receive them.

The initial assignment can ask for investigation or an answer. If the discussion identifies
a repair, validate its recipient and write access under the [repair rules](#repair-and-verification)
before dispatching it. A resolution that reports changes or checks identifies the revision
to which each applies.

### Step reports

The reporting step opens a ticket in its own worktree. Record the initiating
invocation and the revisions of any cited inputs. The receiving step may examine
the supplied evidence within its grants and ask for clarification in the same
thread. An informational resolution returns the findings to the reporting
invocation. The requester still evaluates the resolution. Reporting an issue,
answering it and approving a step are separate actions.

## Questions and routing

A STEP model that cannot resolve a ticket within its assignment asks the user a blocking
question in the same thread. It explains the blocker, identifies the relevant revision
and evidence, and asks for the information, decision, or repair authorization needed to
continue. The model can compose the question at runtime. The flow definition needs no
catalog of question kinds.

The engine validates the recipient and the relevant access permissions before delivering the
question. For a blocking question, the engine checks whether waiting for the recipient
would create a cycle with existing work or dependencies. If routing is invalid, report why
to the requester so it can choose a different recipient. A valid blocking question puts the
asking work and its dependents into a waiting state. Independent work remains eligible.

Assign each question a stable ID. Record the asker, recipient, question text, whether it
blocks progress, and the step run, worktree, and revision about which it was asked. Include
relevant evidence and any proposed options or default provided by the asker. A non-blocking
question stays available for a later reply while the work proceeds under its gate.

For example, if the design spec leaves the intended reset behavior open, DV's model asks
the user which behavior to expect in the revision under test.

## Answers and decisions

Record the answer, its author, and the question IDs it resolves. A step can answer with
facts, evidence, or a recommendation. A design choice requiring user authority is a user
decision. A shared answer is recorded once and explicitly linked to each intended question.
An answer about implementation behavior must have supporting evidence for the revision each
question refers to. A message can carry separate answers for separate revisions.

For example, DV and Lint can ask about the same unresolved reset requirement in two
worktrees. The user can give one answer to both. The engine tracks its application in each
worktree independently. When the question is how reset actually behaves, DV and Lint each
need evidence that applies to the RTL revision they were testing.

An informational answer can unblock an invocation when it supplies the required context.
For a user decision addressed to an asking step, that step distinguishes a clarification
from an output change. Classification grants no repair authority. Show Pending while
classification or application is outstanding, Applied n/m for partial application and
Applied when all required targets have been verified. Exclude informational targets
from both counts and hide the badge when no target requires a change.
If applying the answer requires a file change, assign that change to a step allowed to
write the artifact in the affected worktree. If the result already merged, prepare a
worktree from the current target commit as in [feedback repairs](engine.md#request-changes)
and verify that the decision still applies. Apply the responsible step's checks and gate.
Keep the answer visible as waiting to be applied until the needed result is ready. When
the change affects an asking step's inputs, reevaluate that step using
[input freshness](artifacts.md#revision-and-input-freshness).
Eligible work continues automatically. An execution that was explicitly paused still needs
[Resume](engine.md#pause-and-resume).

Before recording an answer, check that each selected question is open and that its relevant
context still applies. An unrelated change to the target branch leaves a question valid in
its worktree. Close a question when the underlying issue has been resolved or superseded.
Retain late replies in the conversation history without changing the closed decision. The
first valid answer settles an open question. Changing a settled decision requires reopening
it and identifying the work to which the new answer applies.

If any question selected for a shared answer becomes invalid before submission, show the
updated selection for confirmation before applying the answer. This keeps the accepted scope
visible when a question closes or its context changes during composition.

## Delegated answers

Questions the Assistant asks the user and [limit escalations](#limits-and-escalation)
require a human decision even under `unattended`. The Assistant cannot answer its
own question on the user's behalf.

Under `unattended`, the Assistant can answer a step's question addressed to the user when the
execution's [delegation](engine.md#gate-delegation) covers the decision. It evaluates the
applicable evidence and can consider any proposed default. Submit the answer through the
normal answer operation and record the Assistant as the author, with its evidence and
authorization. Send the question to the user when the decision is outside the delegation
or the evidence is insufficient. Under `manual` and `auto`, user-facing questions go to
the user.

## Repair and verification

For step-to-step repair, apply the effective mode of the receiving step.

- Manual allows investigation and requires user confirmation before editing.
- Auto permits repairs within existing grants and asks the user for design decisions.
- Unattended permits repairs within existing grants. The Assistant may decide only
  within its delegation. Other decisions wait for the user.

Every mode enforces artifact ownership, dependency checks, worktree scope,
repair limits and verification. User feedback follows its own confirmation path.

Once a repair is identified, record the affected artifact, requested change, supporting
evidence, and proposed recipient. The LLM or runner can propose a recipient at runtime.
The engine validates that the recipient is active and is allowed to write the artifact
in the ticket's worktree. For a handback from a step, the recipient must also be a
dependency of the reporting step. The resolved flow's artifact ownership and supplied-source
access still apply. If a read-only source or an unresolved assignment prevents repair,
report the blocker in the ticket and ask for direction.

When the repair can proceed, schedule the receiving step in the ticket's worktree. A repair
can be scheduled while the reporting step's verification result is unresolved. The
reporting step's gate applies when its result is ready for approval. A failed check
supplies evidence for the ticket. Validate the runtime route and authorization before
scheduling. For user feedback, apply the [repair rules](engine.md#request-changes)
once the ticket records a decision to make a change.

The recipient marks the ticket `resolved` when it reports the repair. Use the reporting
step to recheck the revised artifact when it performed the original check. Otherwise,
use the check that applies to the affected result. If the same problem remains, the
requester marks the ticket `re-open` and attaches the new evidence. Other affected steps
follow the usual [freshness and scheduling rules](engine.md#freshness-and-execution-outcomes).

The requester marks the ticket `done` after accepting sufficient evidence on the
applicable revision. An informational answer can provide that evidence. A decision
that requires a change requires evidence that the change was applied and verified.
The complete step result remains subject to all of its required checks and its gate.

## Limits and escalation

Enforce separate [configurable limits](configuration.md#execution-settings) for automated
discussion and repair on each ticket.
Count one discussion turn per automatic reply from a step or the Assistant in the
thread. All participants share the ticket's `tickets.max_discussion_turns` limit.
Check the remaining allowance before dispatch so concurrent mentions cannot exceed
it. Streaming fragments, logs, user messages and private Assistant conversations
do not count as automated turns. Count one repair round after the repair has been
attempted and the associated verification has run.

If an unresolved ticket reaches either limit, stop dispatching automatic work for that
ticket and ask the user in the group chat. Escalate earlier when a user decision is
required or the available actions cannot make progress. Include the affected revision,
the evidence so far, what remains unresolved, and the decision or guidance needed.
Use this escalation in unattended executions as well. Work that does not depend on the
ticket remains eligible.

Preserve the worktree, commits, evidence, and both counts while the ticket waits. Retargeting
and [Resume](engine.md#pause-and-resume) preserve the counts. The user can provide direction,
authorize more attempts, or leave the ticket waiting. A manual edit can be verified in
the same worktree. To continue from a prior commit, the user identifies it in the ticket.
Keep the recorded revisions available and verify the selected revision before proceeding.

## Acceptance

- With two turns available, an automatic step reply and an automatic Assistant
  reply exhaust the allowance. If the ticket is unresolved, a further mention
  waits for user direction even under `unattended`.
- A question from the Assistant to the user stays open under `unattended` until
  the user answers or the question becomes obsolete.
- A user opens Request Changes on selected lines, clears the blocking option, and
  accepts the recipient's explanation. The ticket reaches `done` without a repair run.
- A user marks Discuss as blocking on a table row. An agreed change, repair and
  verification remain in the same thread with the original row and revision.

- A STEP model blocked by an unanticipated design issue sends a question to the user
  without requiring a declaration in `STEP.md`. The ticket waits for a recorded answer
  and continues under its active assignment when the answer becomes available.
- A question to an unavailable recipient or a blocking question that would cause a
  dependency cycle reports the routing error to the requester.
- Questions about different worktree revisions remain traceable to their original context.
  The user can reply to the intended question in the group chat.
- One answer can address the same design decision in two worktrees. It is recorded once,
  and the two worktrees can finish applying it at different times.
- If a selected question closes while a shared answer is being composed, submission
  shows the revised selection before recording the answer. A reply to a closed question
  remains visible without changing the decision.
- Under `unattended`, an Assistant answer within the delegated scope is recorded with
  Assistant as its author. An out-of-scope blocking question waits for the user.
  Under `auto`, user-facing questions go to the user.
- A DV ticket can begin with a failed reset test and no known cause. It can be resolved
  with an explanation, request a design decision, or assign repair to the eligible RTL or
  testbench step after investigation. It keeps the same ID and worktree context.
- A proposed repair to a read-only artifact is blocked. An authorized repair can run before
  the reporting step is approved. Its completion marks the ticket `resolved`
  and makes it eligible for verification.
- If verification still finds the same issue, the requester marks the ticket `re-open`.
- Reaching either ticket limit asks the user even in unattended mode. Retargeting and
  Resume preserve the counters and the worktree. An independent task continues to run.
- RTL marks a Lint repair ticket `resolved` and can take eligible work while Lint
  verifies the revision RTL handed over. A passing verification lets Lint mark the
  ticket `done`.
- A requester that rejects a resolution records the reason and returns the same ticket
  to the receiving step's queue. The receiving step marks it `in-progress` when it
  starts the next handling pass. The ticket retains its earlier history.

## Read-only investigation task

During a STEP report investigation, the recipient may explicitly request one
listed invocation per automated turn with `{"tool":"run_task","invocation":"<id>"}`.
Only a resolved built-in invocation of that STEP with a read-only LLM task
is eligible. Every declared read must be available in the bounded evidence
already authorized and supplied to the investigation in the ticket's worktree
and revision. Do not supply other files, assets, skills, or the parent history.

Use the declared task prompt and output format, without scripts, tools,
writes, successor dispatch, or another nested invocation. Return at most 8 KiB
of result data only to the resumed investigation. That turn can explain the
finding or ask for clarification; the child cannot grant repair authority or
publish a message. Count only the published reply as a discussion turn, and
meter all model calls under the ticket's execution.

Recheck the assignment and evidence before dispatch, on continuation, and before
publishing. Keep phase data private to the active discussion. A known budget
or connection hold can continue that phase without replaying completed calls;
an interrupted request of uncertain outcome requires guidance. Keep the
ordinary invocation's checkpoint intact. Exclude child results and wider
ticket content, including derived replies and summaries, from its history
unless their provenance is independently authorized in that scope.
