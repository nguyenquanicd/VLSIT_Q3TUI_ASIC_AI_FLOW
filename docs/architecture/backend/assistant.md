# Backend assistant

## Project Assistant

The project owns one active local conversation. Its history outlives the
project spending session. First open creates a conversation without a model
call. A new conversation resets the selected model and preserves late replies
in their original conversation. Startup interrupts abandoned turns and keeps
their partial messages. The draft shared by Home and Assistant panels clears only on
acceptance of the matching submission. Schema 12 migrates the former
project draft to the active Assistant session and tracks activity per session.
Earlier conversations use their last message timestamp until new activity.
Draft writes can specify the originating session so late saves cannot
overwrite another conversation. Switching changes the project selection
without cancelling work. History returns summaries without reply bodies.

The server resolves the submitted workbench selection before queueing it.
Steer attaches the new binding to the running turn. Queue preserves submission
order. A stop cancels that turn and leaves an accepted execution under engine
control. Deltas identify the message and its UTF-16 offset. Reload history
after a disconnect.

The model can request a listed operation or clarification. It has no direct
shell or database access. The Assistant receives scoped workbench context,
workflow reference material on demand and results from the application
operations. The current adapter asks for explicit confirmation of proposed
mutations. Approval and answer records retain the acting party and a separate
confirmation or delegation reference. A conversation model call and a delegated
decision both use the Assistant budget, including decisions carrying an
execution ID.

Store ordered operations on the Assistant reply. Publish each persisted
change as an `assistant.operation` event keyed by session, turn, message and
operation ID. Clients update the matching row or reload missing history.
Legacy replies may omit operations. Keep executable proposals in memory.
Resolve `getConfirmationDiff(confirmationId)` only for a pending proposal,
check its revision and return a path and unified patch. Do not store the
patch in chat history. Applying the change uses the original revision through
the workflow API. A declined proposal becomes a cancellation observation
for that turn and cannot be resubmitted with reordered JSON keys.

The scheduler offers eligible results to the Assistant under the recorded
auto or unattended grant. Only unattended can cover workflow questions.
Budget increases, additional loop returns and user repair acceptance remain
user decisions. Recheck the candidate against the current work and revision
before publication. Unavailable models and connections add a readiness
diagnostic. A user review request stays in Activities. Durable claims prevent
duplicate automatic decisions. An interruption after claiming a decision can
require manual review.

Run `bun test tests/integration/assistant*.test.ts` on Linux or WSL2.
The tests use injected responses, local SQLite, Unix sockets and isolated Git
worktrees. They verify operations and event delivery with deterministic replies.
They do not establish live model judgment or live subscription access.
