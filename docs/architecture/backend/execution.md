# Backend execution

## Execution preview

Live account checks run last and are independent of local scheduling work.
Verify scheduling with isolated Git repositories and offline evidence, without a provider login.
A provider-dependent invocation still requires its selected connection.

The server resolves the active definitions and checks the Git checkout on
preview. Only manager previews are retained for confirmation. The server keeps
up to 32 requests and their fingerprints per project session. A changed branch,
commit, source document revision, settings revision or reviewed plan invalidates
the confirmation. The check currently uses the whole settings revision, so an
unrelated settings edit can require a new preview.

Scope traversal includes every dependency reason. Additional prerequisites
outside the requested scope use manual decisions and are exempt from Force.
Production previews compare each recorded step, relevant tool configuration,
[tool resource revisions](../tool-runtime.md#tool-resource-fingerprints),
approval and artifact fingerprints. A reused step retains its source run ID.
Force bypasses reuse inside the requested scope.

## Execution scheduling

The server accepts Execute only for a confirmed manager preview. The SQLite
transaction returns the existing execution ID if another request owns the
project slot. A new execution supersedes a paused or stale predecessor and
keeps its history. The checkpoint includes the recorded branch and commit,
resolved flow and documents, effective settings, authorized delegation, step
runs and activities. Updates check the record version before replacing it.

Reserve ready step runs in SQLite before creating detached Git worktrees.
Dispatch at most the captured worktree limit concurrently. A blocked or
waiting step yields capacity. A failed run holds back dependent steps while
independent steps continue. The execution API exposes the snapshot, status,
recorded flow, run history and activities. Pause stops dispatch and cancels
active workers. On restart, interrupted executions pause until explicit
Resume. Resume verifies the effective settings and definitions, then reuses
reserved work IDs and checks the worktree registration and recorded commit.
Changing descriptive metadata alone preserves eligibility.

Scheduler isolation tests use real SQLite and Git with an injected step runner.
The socket integration tests in tests/integration/tool-runtime.test.ts also run
real tool commands in isolated projects. Linux tool execution uses Bun FFI,
glibc and procfs. See [tool supervision](../tool-runtime.md).
A successful exit records the invocation. Output checks and gate decisions
remain separate. The server holds work that needs an unavailable parser,
extension, model, artifact validation or review. Verify with bun test tests/integration
on Linux or WSL 2.

### Same-work continuation

G10a starts with ordinary cross-stage execution; ticket handback is
follow-through. A unique linear artifact
continuation in the resolved plan has one producer, one successor and no
independent prerequisite. When it continues the same Work goal, keep the
Work ID and checkout at the producer's approved local revision, even across
stages. A dependency alone does not establish shared Work. Independent
forks, joins and separate goals remain distinct and follow the existing
fork and convergence rules.

An accepted local prefix can feed that continuation without marking the
Work complete, publishing to the target or making the result globally
reusable. A failed tail leaves the prefix and failed files available.
Publication follows the [artifact and merge rules](artifacts.md#same-work-publication),
not the stage boundary. The [S06 review](../../verification/reviews/S06.md)
records demonstrated coverage separately.

## Model execution and accounting

The builtin runner uses the recorded step selection or the captured default.
An invocation keeps its request ID through retries. A tool result or corrected
branch uses a new request under the same invocation. Step history is reconstructed
from permitted evidence. The SDK worker receives the prepared prompt, with a
separate session per attempt and no ambient project tools. The server rechecks
the actual outgoing primary request before allowing transport.

On eligible OpenAI Responses requests, the SDK can return a native artifact
read call. The worker has no checkout authority. Q3 verifies the active
assignment and managed checkout before reading and accounts for the next
request separately. Other operations and unsupported adapters use structured
text requests. The scoped plugin checks file operations in the assigned
checkout. The final response must
pass the task format, branch and applicable JSON schema checks before publication.
An authorized return beyond the loop limit applies once for that run and ordinal.

### Scoped tool evidence

After a successful tool process closes, capture its declared output snapshots
before parsing and before another invocation can overwrite them. SQLite schema
14 records the private manifest with the call outcome, using the existing
immutable artifact blobs. Older calls retain their recorded summaries but do
not acquire reconstructed reports or log grants.

Within the same step run and Work, a model can receive a successful call's
`ref`, `report_refs`, and `log_ref` when its read grants cover all the call's
declared inputs and outputs, and its input fingerprints still match. Evidence
references are not paths. `read_evidence` opens a displayed reference, with
bounded report file listings and text pages or bounded log pages. The server
rechecks current authorization on every request. A closed log must still match
the original file identity, size and timestamps; opened files are checked
before and after reading. Missing, invalid and unauthorized references return
the same denial. The operation cannot call the user-facing Tools API.

When restoring a checkpoint, the same scope receipt and history lineage must
still apply. The server reauthorizes and compares the bounded evidence response
before replaying it. If the response can no longer be reproduced, it drops that
exchange and turns that depended on it.

### Accounting

Each attempt starts with unknown usage. A completed stream updates that record.
A reported charge takes precedence over estimates. Preserve the pricing source,
reference API rates for subscriptions and totals by currency. Incomplete totals
remain visible. Budget increases and retry authorizations require the manager.
An execution waiting on a future retry time releases its worktree slot. The
scheduler restores timers only after explicit Resume following a pause or restart.

## Definition updates

For the selected flow, compare each instance with its most recent actual run.
A skipped or unreached plan entry does not replace that baseline. Compare the
resolved step, incoming dependencies, used artifact declarations, applicable
prompt blocks and captured resource digests. Ignore display names, descriptions
and version-only edits. A referenced resource missing from older snapshots may
trigger a conservative update on first comparison.

Only a manager can choose Later or Rerun. SQLite schema 11 stores the deferred
revision per flow across sessions. Later leaves history and ordinary Execute
intact. Rerun issues a preview for the affected instances and their necessary
prerequisites, including disjoint branches. Confirmation rechecks the revision,
selection, settings and Git target before starting. Flow Execution prompts the manager when the selected flow is valid, has history
and is not running, waiting or blocked. Later persists the revision. Closing the
prompt without choosing Later only dismisses the current notice. Rerun shows
the server plan without range or force controls. Cancel returns to the choice.
Only Execute submits the preview ID.

Run the integration tests for definition-update, definition-resources, plan,
previews and project-state. The socket scenario uses real files, SQLite and
Git with local deterministic model replies.

## Step reports

The task protocol accepts `create_ticket` with `recipient`, `title`, `content`,
optional `blocking` and optional `artifacts` (input IDs). It shares the question
checkpoint and delivery mechanism. A step report records the originating invocation
and input revisions. The discussion model receives matching text files from the
reporting checkout within the recipient's declarations, up to 32 files and 32 KiB
in total. The recipient can request clarification in the same thread.
An informational response records a resolution and resumes eligible work.

## Step work queue

The scheduler reserves step reports before ordinary invocations. A running
invocation finishes its turn before yielding. Completed invocation checkpoints
are skipped when the same run returns to its flow. Each executing ticket turn
occupies one project slot and excludes other turns for its step and checkout.
The ticket store orders reports by queue entry time and insertion sequence.
A report awaiting clarification holds the recipient's ordinary work but frees
its slot for another eligible ticket or an independent step.

The execution record tracks active passes. The thread retains the original
assignment, discussion claim, messages and answers. Pause cancels active calls.
Restart restores the queue under explicit Resume. An interrupted model request
requires user guidance before another attempt because it may have been billed.
An investigation receives a fresh read-only ticket context on each turn.
The reporting invocation receives its answer through its original checkpoint.
Repair authorization and verification remain separate from investigation.
The assigned investigator may return `propose_repair` with a cited input artifact,
its upstream recipient, reason and change. Recheck the checkout, input revision,
write rights, effective delegation and repair limit at reservation. Manual mode
requires a current preview and confirmation. Auto and Unattended reserve the
repair through the scheduler. A proposal by itself grants no write access.

The repair agent works in the reporter's checkout using the recipient step model
or the captured execution default, including for tool-only steps. It may edit
the target directly or request a declared, in-scope invocation with `run_task`.
It does not replay the whole task flow. Required checks still apply. An unchanged
artifact or failed check cannot satisfy the ticket. A successful change returns
the revised input to the waiting invocation or schedules a new verification run
for an existing result. Only verification by the reporter completes the ticket.
Output approval remains a separate gate.

For same-work handback to the adjacent producer, keep both repair and
verification in the ticket's Work checkout. After successful reporter
verification and applicable approvals, record the accepted producer
repair before the accepted reporter delta. Publish only after the Work
goal and its gates are satisfied.

If the reporter's checks fail, retain the original ticket and append the failed
verification to its history. Reopen the investigation against the latest reporter
invocation in the same worktree. Supply the current revisions of the cited inputs
and the failing checks. Previous revisions remain evidence, never write grants.
Each Manual round needs a fresh preview and confirmation. Auto and Unattended
can proceed within the captured grants. Escalate to the user at either configured
limit or if the investigator cannot propose a fix. An explanation alone cannot
override failed verification.
