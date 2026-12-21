# Backend delivery

Target Linux and WSL 2 first. Use the [client contract](../../src/api/client.ts)
and [reviewed scenarios](../planning/phase-01-api.md) as the acceptance boundary.
Run deterministic interface tests against the project server with isolated
[client test fixtures](testing.md#client-test-fixtures).
Each row has an independent review before dependent work is accepted.

| Unit | Implementation and dependencies | Evidence required for acceptance |
| --- | --- | --- |
| B0 | Review API-01 through API-13 and probe the embedded SDK in scripts/probe-opencode.ts | Record catalog metadata, available authentication methods, credential selection and limits of offline verification. |
| B1 | workspace/project.ts, ipc/server.ts, api/transport/project-client.ts, cli/launcher.ts, server/main.ts | Initialize and discover nested roots. Race two opens, enforce manager access, detach, reconnect, recover a stale socket and deliver End Session once over SSE. |
| B2 | persistence/project-state.ts and subsequent store migrations | Reopen SQLite after restart. Reject future schema versions, roll back failed writes, resume the same session and clear overrides only on End Session. Verify crash recovery for each additional store. |
| B3 | workspace and definitions, after B1 and B2 | Resolve project, user and site sources. Exercise workflow CRUD, previews, references, cycles, Git worktrees and revision conflicts against real files. |
| B4 | settings, connections and credential adapters, after B0 and B2 | Test atomic inheritance across clients, isolated sign-in and provider discovery. Verify each authentication path with explicit live evidence. |
| B5 | engine, after B3 and B4 | Exercise Execute scopes, scheduling, modes, Pause, Resume, stale detection, checkpoint recovery and activities. |
| B6 | runtime and workspace, after B3 and B5 | Exercise trust, process trees, cancellation, offset log reads, retries and unexpected exits. |
| B7 | artifacts and review, after B5 and B6 | Verify evidence identity, bounded reads, freshness, individual and batch approval and distinct gate decisions. |
| B8 | ticket service, after B7 | Exercise discussion, no-change resolution, repair, verification, handbacks and revision conflicts. |
| B9 | model runtime, plugin and usage stores, after B0, B4 and B8 | Verify permitted requests, streaming, retries, missing usage, subscription estimates, quota and budget holds. |
| B10 | assistant, after B8 and B9 | Verify shared history, workbench context, cancellation, authorization and delegation through the same operations as the client. |
| B11 | application and release entry point, after B1 through B10 | Verify Problems and navigation, complete snapshot and event recovery, background work, executable launch outside checkout and end-to-end conformance. |

## Site management

Opening a project checks its registrations. Missing project sites open Sites with
explicit restore actions. A server checks shared settings and site registry stamps
every 500 ms, serializing changes with writes and End Session. Changes that affect
an execution while paused invalidate Resume.

At confirmation, copy declared model assets, skills and response schemas for
included steps into the private project state directory under `model-inputs/`.
Identify each input by SHA-256, publish through a temporary file and verify the
digest before use. A changed or missing pinned input cannot fall back to a different
version on disk. Legacy records without pins retain their original lookup behavior.

The definition service reads each scope's `sites.yaml` and uses `project:<id>` or
`user:<id>` for registered sources. Legacy links retain their original IDs. Resolve
bundled resources under the supplying site after checking project and user overrides.
Stage Git contents and validate link ownership before publication. Keep managed project
links out of Git through a bounded section in `.q3studio/.gitignore`. Preserve unrelated
rules. Restore uses the pinned commit without resolving a moving branch again.

## Contract checks

The launcher and session transport cover API-02 and the initial API-12 handshake.
The complete client must satisfy ProjectClient before production TUI binding.
Add capability routes only with runtime validation, access checks and API-01
errors. No unsupported operation should return fabricated success. Repeat API-13
scenarios on real stores. Treat a disconnected or changed server as a new source
of state. Never automatically resubmit a lost command.

Use the SDK catalog and supported sign-in methods first. Keep stable user connection
IDs and map them to provider credentials without changing an active credential
under another call. Require explicit gateway details only when discovery is
insufficient. Keep historical cost evidence and subscription API estimates under
server control. A synthetic transport cannot certify provider access.

## Initial verification

OpenCode SDK 2.5.1 was exercised under WSL 2 with a temporary home, network
namespace and synthetic transport. Run the probe with a Linux dependency install
using `bun --no-install scripts/probe-opencode.ts`. The first integration list
could be empty. After provider registration the catalog included OpenAI OAuth
and Claude Agent external login. Wait for the requested method, without treating
the first partial list or a fixed catalog count as authoritative.

Two synthetic credentials for one provider coexisted. The first request used A.
After activation of B, both an existing session and a new session used B.
Do not switch credentials on a shared host to route concurrent calls.
Model discovery returned costs, capabilities and limits after connection.
With two in-process hosts and separate databases, two parallel request pairs
both retained the selected synthetic keys. In one WSL 2 run the second host
reached key registration in 472 ms. Process RSS increased from 343,797,760 to
408,002,560 bytes after opening it and dispatching both pairs. This includes
runtime caches and request work, not a guaranteed per-host footprint.
The probe enables loopback inside its isolated namespace for the SDK browser callback. It obtains and cancels a ChatGPT authorization attempt without visiting the private URL. It does not authenticate a live account or verify a charge. See [subscription sign-in](ai-integration.md#subscription-sign-in) for interactive verification.

The server launcher currently runs from source under Linux with util-linux
`flock`. Use a native Linux installation of dependencies in WSL 2 rather than
a Windows node_modules tree. The real transport currently covers project
attachment, sessions, settings, workflow operations and the first connection
routes. Listing connections reads user settings without starting the SDK.
An isolated child process runs the credential store and bundled model catalog
on demand. Both idle hosts and the idle process retire after 60 seconds.
The socket probe verifies local key storage and model references. A stored key
does not establish live access. Reconnect checks storage after a restart. The remaining snapshot
areas initially represented a fresh project until their services were
integrated. At that stage the TUI used explicitly selected fixtures.

## Review record

| Unit | Verified in isolated projects | Open items |
| --- | --- | --- |
| B0 | SDK 2.5.1 catalog, authentication method discovery, A/B selection and parallel isolation | Live sign-in evidence for the approved on-demand host per connection |
| B1 | Canonical discovery, concurrent manager and observer, stale socket, SSE disconnect, reconnect, end and reopen | Long-running work and packaged launch |
| B2 | Schema upgrade, failed closure rollback, session overrides, event revision, execution reservations and restart | Partial checkout or ambiguous Git state requires intervention |
| B3 | User and Project authoring, selection, previews, reference checks, [artifact write claims](#artifact-write-claims) and read-only linked definitions | External resource discovery and execution-aware guards |
| B4 | File and session layers, inherited fields, field diagnostics, optimistic revisions, SDK browser prompt, cancellation, observer isolation, cross-server notifications and paused settings comparisons | Live ChatGPT and Claude sign-in and live requests |
| B5 | Preview and confirmation over Unix sockets, scoped gates, SQLite execution slot, step scheduling, Git worktrees, Pause, Resume, restart, activity history and [tool resource fingerprints](tool-runtime.md#tool-resource-fingerprints) | Paths known only after setup or dynamic dispatch are checked from recorded run evidence |
| B6 | Linux tool process trees, environment setup, revision trust, Unix API, call history and bounded logs, metrics, interrupt, retry, Pause, extension parsers, [verified call recovery](tool-runtime.md#recovering-managed-calls-on-linux-and-wsl-2) and [direct interpreter script trust](tool-runtime.md#direct-interpreter-scripts) | Dynamic script lookup and calls without verified termination evidence |
| B7 | Output validation and history, item and gate decisions, scoped add/update/delete, crash reconciliation, selected manual edits, independent integrations, branch switching, merge decisions, cleanup, freshness, reuse and bounded paging | Ambiguous design changes require a ticket |
| B8 | Durable ticket threads, questions, answers, automatic Group Chat replies, feedback, repair previews, tool dispatch, handback verification and downstream freshness | Live model verification |
| B9 | Scoped tool and LLM tasks, OpenCode streaming with an offline OpenAI transport, request checkpoints, retry and quota waits, loop authorization, usage and budget holds | Live provider and subscription verification, Claude Agent live inference, live gateways and live SDK tool calls |
| B10 | Shared Assistant history, workbench binding, Steer, Queue, Stop, model selection, typed operations including sites and definition changes, native OpenCode action transport, confirmation and gate delegation | Live provider behavior, complete Problems navigation and TUI connection |
| B11 | In progress | Real client and standalone Linux entry point wired. See release checks below. |

Run `bun test tests/integration` from the repository root on Linux. The Unix
socket cases require a Linux installation of Bun and util-linux. Run the SDK
probe separately. Its offline transport intentionally rejects inference.

## Execution preview

B4 live account checks remain independent of local scheduling work. Use isolated
Git repositories and offline evidence to verify B5 without a provider login.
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
[tool resource revisions](tool-runtime.md#tool-resource-fingerprints),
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
glibc and procfs. See [tool supervision](tool-runtime.md).
A successful exit records the invocation. Output checks and gate decisions
remain separate. The server holds work that needs an unavailable parser,
extension, model, artifact validation or review. Verify with bun test tests/integration
on Linux or WSL 2.

## Artifact evidence and result review

SQLite schema 7 stores step results, user confirmations and a publication intent. The project state
directory holds private, content-addressed blobs. A review reads its recorded
revision even if files change in the worktree. File responses are capped at
64 KiB, with UTF-8 boundaries preserved. Text patches over 16 KiB are marked
as omitted. The first read verifies the complete blob. For unchanged read-only
blobs, a 64-entry metadata cache enables positional reads on later pages.
Writes, replacements or cache misses require full verification. A view is
parsed before pagination, so page limits alone do not bound parsing cost.

The builtin tool runner captures input fingerprints before dispatch, checks
the declared outputs, and records available evidence even for failed attempts.
A failed attempt is inspectable but cannot be approved. Recheck the current
result and worktree before confirming one item or all remaining items.
A manual gate requires a separate approval even when there are no items.
Delegated gates require a decision from the Assistant or the user and retain
the actual item confirmations. Missing authorization or insufficient evidence
leaves the gate open for the user.

The gate verifies target inputs and worktree evidence, prepares a scoped
tree from the current target using a temporary Git index, and checks the
expected target revision under a ref transaction. A successful publication
records the commit and releases successors. Unchanged files require no new
commit. Each attempt records its original output paths before launch.
An explicit deletion requires a missing worktree path, a tracked base file
and unchanged target content. An extra target file never authorizes deletion.
Every active output still needs at least one file.

### Artifact write claims

Flow resolution compares concrete output paths against all active writing
artifacts after parameter substitution, stage selection and modifier ordering.
A supplied source claims writes only when a step modifies it. Ordered
modifiers of the same artifact share its claim. Normalize dot segments and
repeated separators, then apply exclusions before comparing ownership.

Two glob declarations can coexist until a concrete path matches both.
Check captured files and original output paths, including deletions, before
making an attempt reviewable. Check selected manual changes before writing
them and verify the reviewed and incoming target paths again during approval.
Each conflict reports the path, both artifact IDs and both step instances.
The shared matcher in `src/api/artifact-claims.ts` operates on path strings.
Worktree traversal and file safety checks remain in the server.

Run `bun test tests/api/definition-preview.test.ts tests/integration/artifact-claims.test.ts`
on Linux or WSL 2 to exercise resolution, execution, manual edits and approval.

### Gate and merge decisions

The result store records a gate decision for an exact revision and its evidence.
A pending result retains its actor, authorization and approval time. Its step
remains waiting. Only a merged result has a published commit and can release
successors or supply a reusable revision. Replacing a pending result or
invalidating its evidence withdraws the approval. A branch advance alone
requires a new comparison but does not invalidate unchanged gate evidence.

When another active worktree writes the same artifact or changes an input,
retain the prepared commit under `refs/q3studio/comparisons/<commit>` and
open a blocking Group Chat question. The user can merge the current result
or wait for the competing work. A wait keeps both integrations pending.
The same thread presents the available results when work finishes or stops.
Choosing a competing result does not satisfy its own gate. Other work can
continue. Revalidate the target, results, work IDs and question context
before accepting the decision. The Assistant needs the recorded unattended
question grant. Resume explicitly after a restart.

### Publication and restart

Serialize target publications. Rebuild the integration once if another
commit wins the ref lock. Compare changes since the original worktree
revision as well as live fingerprints, so local drafts cannot mask a
committed input change. Conflicting paths keep the step waiting. Other
ready work can proceed. Retry approval if the initial attempt was blocked
before the gate decision was recorded. If a local edit blocks an already
approved comparison, retain its approval and retry publication every two
seconds while the execution is active. A change to reviewed evidence
requires a new gate decision.

Under the Git ref lock, journal the approval reference, execution, branch
and old and proposed commits before updating the checkout. Commit the
approval, scheduler checkpoint and journal removal together in SQLite before
dispatching successors. On opening the project, verify the recorded branch
and commit ancestry. Retire a wholly unapplied change, finish a fully
prepared checkout using a conditional ref update, or record an already
published commit. Preserve mixed files and staging on ambiguous outcomes
and require reconciliation before further mutations. Restart does not
automatically dispatch interrupted work.

The target branch is fixed when execution starts. If the user switches
branches, check inputs in an isolated snapshot and update only the original
branch ref under Git's lock. Preserve the current checkout and index.
Block publication if the target is checked out in another worktree or its
registration cannot be verified.

### Worktree retirement

After the approved result and Git publication are durable, check every run
sharing the checkout. Defer cleanup while a verifier, repair or tool still
owns it. Verify the detached checkout, registration, target ancestry, index,
output hashes and archived evidence before removal. Retain logs, historical
results and approvals. Delete the default call scratch directory separately.

The tool runner inventories untracked paths before and after a tool process.
Only regular files first seen during that interval with matching device,
inode, size and timestamps qualify for scratch cleanup. Unknown files,
later edits and unsafe registrations retain the checkout and produce a
Problems warning. Startup retries unfinished cleanup, including a crash
between removal and saving the completion marker.

### Manual edits

The manager queries stable diffs against HEAD or the last recorded result.
Recheck the exact source, scope, staging and selected paths on confirmation.
An unmerged worktree keeps its current work ID. Selected commits use the
recorded bytes for unselected paths and preserve pending drafts. Imports
and moves create new managed worktrees. Keep manual commits reachable via
private Git refs. Only a move may remove selected edits from the original
checkout, after checking the durable copy and recording the new result.
Reject an overlapping distinct staged change. Using committed files and
leaving work pending create no new artifact revision.

Manual results pass through output validation, checks and a separate gate.
Tool evidence from an earlier attempt cannot prove a manually revised file.
Conflicting target drafts, including an imported draft, can keep a merge
pending. Preserve conflicting edits until the user resolves them. A merge
decision cannot authorize the engine to overwrite local changes.

### Verification

Run `bun test tests/integration/{acceptance,cleanup,worktrees,merge-*}.test.ts`
under Bash on Linux or WSL 2. The merge flow tests use Git, the Unix client
and temporary projects. The competing writer is injected into the resolved
execution to exercise both sides without depending on tool timing.

Run `bun benchmarks/artifacts/run.ts 32 12 3` on Linux for a 32 MiB
artifact, 12 sequential 64 KiB reads after the first page, and three rounds.
The benchmark measures local evidence access and excludes IPC, parsing
and rendering. Linux read counters include the counter read itself.

Run bun test tests/integration on Linux or WSL 2. The tool-runtime suite
exercises manager and observer access, changed evidence, failed attempts,
separate item and gate actions, dependent worktrees, forced execution,
target freshness, reuse and step-local definition changes. The acceptance,
evidence, artifact-views, manual, integration-store and result-store suites cover the corresponding
filesystem, rendering, validation and persistence boundaries.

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
Delegated Assistant decisions belong to B10.

## Model execution and accounting

The builtin runner uses the recorded step selection or the captured default.
An invocation keeps its request ID through retries. A tool result or corrected
branch uses a new request under the same invocation. Step history is reconstructed
from permitted evidence. The SDK worker receives the prepared prompt, with a
separate session per attempt and no ambient project tools. The server rechecks
the actual outgoing primary request before allowing transport.

The current adapter uses a structured text request for Q3 list, read, search
and direct write operations. The scoped plugin checks each operation in the
assigned checkout. Native SDK tool calls are disabled. The final response must
pass the task format, branch and applicable JSON schema checks before publication.
An authorized return beyond the loop limit applies once for that run and ordinal.

Each attempt starts with unknown usage. A completed stream updates that record.
A reported charge takes precedence over estimates. Preserve the pricing source,
reference API rates for subscriptions and totals by currency. Incomplete totals
remain visible. Budget increases and retry authorizations require the manager.
An execution waiting on a future retry time releases its worktree slot. The
scheduler restores timers only after explicit Resume following a pause or restart.

### Verification boundaries

- Run `bun test tests/integration` on Linux. The model-runtime tests use injected
  responses over the project socket with real Git and SQLite. The isolated
  opencode-model test uses the installed SDK with synthetic provider responses.
- Run `bun run check:release` on Linux. The startup check forks the model
  worker from `dist/q3studio` with an empty credential database outside the
  repository and expects an authentication hold.
- Live OpenAI, Anthropic and ChatGPT requests still require account verification.
  The gateway test uses the installed SDK with a local synthetic transport. It
  checks nested model IDs and reported charges. Claude Agent requires Claude
  Code in the server PATH and provider sign-in. A configured credential
  environment variable is checked on each request and never saved in the SDK database.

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

## B11 release checks

WSL 2 verification on 2026-12-21 used isolated projects and temporary credentials.
Both server and standalone builds passed the lifecycle and worker checks below.
Opening a project with a missing local Git site displayed Restore All before any
checkout. Restoring it created the recorded relative link and returned to Home.
An Assistant request through the standalone project server reached a loopback
gateway with the exact nested model ID and returned streamed text. Separate runs
used a synthetic SDK key and an environment credential. Neither run used an
external provider or demonstrated live subscription access.

Run `bun run check:release` on glibc Linux or WSL 2. To isolate a check after
building, run `bash scripts/check-release.sh` or `bun scripts/check-server.ts`.
Both check `dist/q3studio`.
The shell check uses util-linux script and a temporary project outside the
checkout. It verifies help, missing-project guidance, initialization, nested
discovery, two concurrent TUI instances, the read-only notice and Ctrl+C.
The worker check uses an empty local account store and loads a bundled addon.
It also executes the [chip fixture](../../tests/fixtures/flows/chip/README.md),
including section review, Git publication and a reuse preview.
It verifies manager handoff, kills only its own standalone server, then reconnects
and checks the session, draft and overrides. End Session must notify both clients,
clear session overrides and preserve the draft. The idle server must exit cleanly.

Run `bun test tests/integration` on Linux for the real server, including
Problems snapshots, event delivery, reconnect and idle shutdown. The first
Problems snapshot establishes a baseline. Later changes advance the event
revision. Active jobs and scheduled retries keep the daemon alive after Quit.
Run `bun test tests/runtime` for headless navigation with fixtures.

The executable checks do not verify live sign-in or a complete model-backed
design flow.

### Definition updates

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

### Contract audit

The static review found client and server routes for all 90 domain methods.
Route coverage alone does not establish behavioral conformance. The following
regressions have targeted integration checks.

| Case | Expected behavior | Integration tests |
| --- | --- | --- |
| Assistant changes | Confirmed edits publish the affected settings and workflow areas to both clients. | `assistant-runtime` |
| Connection recovery | A successful authentication or subscription completion releases only matching reconnect holds. Preserve the invocation and request IDs, respect Pause, capacity and budget, and clear resolved Problems. | `model-runtime`, `assistant-runtime` |
| Definition diagnostics | Open the source definition responsible for the diagnostic, preserving its layer, path and line when known. | `problems` |
| Trust | Check the current source revision before denial, including previously trusted sources. Reject stale decisions without running setup. | `tool-runtime` |
| Subscriptions | A failed client event handler does not interrupt delivery or force a transport reconnect. | `listeners` |
| Rejected edits | Preserve safe target IDs, submitted revisions and available current revisions across IPC. A removed target may have no current revision. | `edit-errors`, `server`, `listeners`, `manual`, `definition-update`, `result-store` |

The subscription completion scenario simulates the worker callback. The API
key scenario verifies SDK storage with an isolated home. Neither establishes
live provider access. A provider that rejects a saved credential can place the
same request on hold again.

Live gateway and Claude Agent inference and live model-driven ticket handling need
separate verification before acceptance.

### Questions from a running task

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

### Step reports

The task protocol accepts `create_ticket` with `recipient`, `title`, `content`,
optional `blocking` and optional `artifacts` (input IDs). It shares the question
checkpoint and delivery mechanism. A step report records the originating invocation
and input revisions. The discussion model receives matching text files from the
reporting checkout within the recipient's declarations, up to 32 files and 32 KiB
in total. The recipient can request clarification in the same thread.
An informational response records a resolution and resumes eligible work.

### Step work queue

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

If the reporter's checks fail, retain the original ticket and append the failed
verification to its history. Reopen the investigation against the latest reporter
invocation in the same worktree. Supply the current revisions of the cited inputs
and the failing checks. Previous revisions remain evidence, never write grants.
Each Manual round needs a fresh preview and confirmation. Auto and Unattended
can proceed within the captured grants. Escalate to the user at either configured
limit or if the investigator cannot propose a fix. An explanation alone cannot
override failed verification.

### Intervention and verification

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
[step SDK](tool-runtime.md#step-extension-sdk) provides scoped ticket operations
to extension runners. The server retains control of dispatch and approval.

### Answer application

The asking step classifies a user decision through the discussion queue. The server
validates the proposed artifact and path against result evidence and any output
feedback scope. Only the existing repair authorization can start a run. Reservation
captures matching question and answer IDs for that source run, worktree and revision.
Model tasks receive these decisions as data in their repair assignment.

After successful verification, compare stored output evidence. A new literal must
be present in the repaired file and absent from the original. Deletion requires
a recorded removal. Unproven changes remain pending. Shared answer copies update
atomically per target. This check cannot establish semantic equivalence.

### Group Chat verification

The Linux ticket transport suite uses a temporary Git project, the server,
Unix sockets and an offline model transport. It verifies a finished step
consulting the Assistant, a user answer from the managing client, observer
visibility, separate model choices and budget release without restarting
the run. A separate case checks blocking questions before gate approval.
The WSL terminal walkthrough uses the same offline boundary. These checks
do not establish live provider behavior.

### Packaged flow walkthrough

Verified in a 135 by 36 tmux terminal on WSL 2 using a temporary Git project
and an isolated user home. The test tool ran a shell script that emitted two
log messages and wrote a Markdown report with two reviewable sections.
Git initialization, tool configuration, fixture commits and external file
changes used the shell. All application actions below used the executable's
terminal interface without direct client API calls.

1. Create and save the step, stage and flow in Flow Manager. Check the
   resolved dependency diagram. Select the new project flow with F6.
2. Execute without trust. Open the blocker in Problems and grant Trust.
   The matching run continues without a manual Pause or Retry.
3. Pause during execution, quit, reopen and resume. Inspect the second
   call's log and the two report sections while the gate is waiting.
4. Confirm one item, use Approve All for the other, then Approve Step.
   Verify the report in the target Git commit and Completed 1/1.
5. Execute again with Reuse. Open Outputs on the skipped step and verify
   the original approved evidence remains readable.
6. Rename the task in the editor, save and commit the fixture change.
   Check that Execute plans a run and the changed command requires trust.
   Review the unchanged sections and approve the new gate.
7. Modify the published file externally. Preview must change to Run.
   Restore its contents and verify the preview returns to Reuse.

The walkthrough covers one manual tool step. It does not exercise a live
model, a delegated gate or the separate definition update prompt.

## Reconciliation and workspace reads

For concurrent edits to one text output, try a three-way Git merge using the
original, incoming and current target bytes. Limit each input and result to
1 MiB of UTF-8 text. Reject binary data, markers and ambiguous merges. Preserve
the competing versions for ticket resolution. Changed evidence requires fresh
checks and review before publication.

The Unix event stream sends a comment every four seconds to keep idle clients
connected. Comments carry no application event or revision. A workflow store
can reuse up to 4,096 parsed labels for documents of up to 16,384 UTF-16 code
units. Read the bytes and check location and site ownership on every lookup.
The cache key includes kind, ID and content digest. See the
[workspace measurements](../../benchmarks/workspace/README.md).
