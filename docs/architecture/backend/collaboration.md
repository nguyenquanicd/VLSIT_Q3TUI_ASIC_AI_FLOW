# Backend collaboration

## Tickets and repairs

### Group Chat dispatch

Publishing a message queues one reply per directly mentioned agent or
addressed question recipient. The queue lives in the same SQLite thread
record as the message. Reading an old thread, quoting a participant or
listing a recipient never queues work. A plain User mention leaves the
answer queue unchanged. An explicit question to User stays open until
answered or closed under the ticket rules. When an agent asks for clarification
before answering a direct question, the clarification resumes that question once.

The server processes each thread in order. Independent tickets can run
concurrently. Before dispatch and again before publishing, validate the
participant, worktree and revision. Persist the running claim before calling
the model. After interruption, ask for guidance instead of repeating a
potentially billed call. Publish the reply, any follow-up requests, the
shared turn count and any limit escalation in one transaction.

Use the public ticket history, selected context and matching result metadata
and checks. Keep private Assistant messages and private model overrides out
of the discussion. Group Chat uses the user default for Assistant replies.
A step uses its resolved model or captured default. A tool-only step with
neither can use the configured user default. Attribute step discussion costs
to the ticket execution, even after completion. A synthetic discussion
identifier distinguishes the charge from an original task invocation.
Assistant charges use the Assistant budget.

A budget hold keeps the turn pending. A missing model or unavailable
connection leaves the request waiting for a settings update or reconnect.
These conditions consume no discussion turns. A malformed response cannot
authorize actions. Only the validated reply, mentions and optional question
can be published. A blocking question can hold an unapproved result even
on a non-blocking ticket. Answering it leaves approval separate.

### Repairs

A repair starts only after an explicit
decision or an authorized step assignment and confirmation of a current preview.
The preview binds the work, result revision, delegation and affected runs.
Unmerged work keeps its checkout. A merged result starts from the recorded
target branch. A no-change resolution releases its own blocker.

A stopped consumer retains its evidence and gets a replacement after approval.
A continuing consumer cannot publish ahead of the upstream repair. When both
are ready, the scheduler checks its tracked inputs and replaces stale work.
A handback runs the owner and then the reporting step in the same checkout.
Passing verification and accepting a ticket leave step approval separate.

The Linux tool-runtime suite uses local tools, real Git checkouts and Unix
sockets. Its handback case seeds an authorized step assignment in SQLite.
The repair, ticket-store, ticket-service, ticket-discussion, questions and ticket-transport suites
exercise revision conflicts, persistence, access control and answer routing.
Verify delegated decisions with the [Assistant runtime](assistant.md).

## Questions from a running task

A model can request `Q3_TOOL {"tool":"ask","recipient":"User","content":"Which reset?"}`.
Recipients are User, Assistant or another eligible step ID. The server derives
the asking step and checkout from the invocation. A new issue creates a ticket.
A follow-up may name a ticket from the same invocation. Repair questions stay
in the assigned ticket. Existing routing and wait-cycle checks apply.

The server saves the question, its exchange in model history and any invocation
wait in a single transaction. Blocking defaults to true and releases the scheduler
slot. A non-blocking request continues immediately. Each later turn reads the
answer for the original run, worktree and revision as tool feedback. No separate
classification request is made for these answers. The existing assignment,
write grants, checks and gate still apply.

A user, delegated Assistant or addressed agent can settle a question through
the existing ticket paths. Only the waiting invocation becomes eligible.
Pause and server restart require explicit Resume. On Resume, an unanswered
question stays waiting without a new model call or duplicate ticket.

## Intervention and verification

The ticket thread stores suspended discussion jobs, additional allowances and
the pending user guidance. Resume the interrupted queue in order, retaining
both lifetime counters. Credit only exhausted limits. A plain answer cannot
authorize additional attempts. The discussion prompt treats the current user's
guidance as data. It supplies no write access.

After failed reporter verification, the manager can request a manual check in
the same worktree. Validate the assignment, current reporter result, active
work ID, Git registration and artifact change. Capture the producer's outputs
and apply its checks before scheduling the reporting step. Approval remains
separate. Reject a stale or unchanged submission without consuming the answer.
A selected prior commit must be a local ancestor of the detached checkout.
Keep a Git reference to the original commit, reject pending changes including
ignored files, and roll back a revision switch if recording the request fails.
A failed later check retains its evidence for the next handling pass.

A trusted runner can call `reportToolTicket` during a running tool call. Check
the call and task identity and intersect recorded inputs with both steps'
grants. Tool stdout has no authority to open tickets. The
[step SDK](../tool-runtime.md#step-extension-sdk) provides scoped ticket operations
to extension runners. The server retains control of dispatch and approval.

## Answer application

The asking step classifies a user decision through the discussion queue. The server
validates the proposed artifact and path against result evidence and any output
feedback scope. Only the existing repair authorization can start a run. Reservation
captures matching question and answer IDs for that source run, worktree and revision.
Model tasks receive these decisions as data in their repair assignment.

After successful verification, compare stored output evidence. A new literal must
be present in the repaired file and absent from the original. Deletion requires
a recorded removal. Unproven changes remain pending. Shared answer copies update
atomically per target. This check cannot establish semantic equivalence.
