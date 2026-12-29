# Flow Execution

Q3 Studio executes a [validated flow](flow.md#validation-and-completion) for a project. One
project has one flow execution with control of the execution slot at a time. Independent work
inside that execution can proceed in parallel. A selection change does not transfer the slot
from the current execution.

## Execution identity

| Entity | Contract |
| --- | --- |
| Flow execution | One accepted Execute or separate repair request for a flow key, its resolved definitions, and its requested scope. It can span work in several worktrees and waits for answers or approvals. |
| Work | A line of execution with a work ID, a starting commit, a current revision, and a managed worktree. Steps and handbacks within the same work retain its identity across stage boundaries. |
| Step run | One execution of a resolved step instance within a work item. Each step run records the work ID, its actual input fingerprints, and its own results, checks, and logs. |
| Task invocation | An individual task call within a step run. Repeated calls have separate checkpoints even when they use the same task ID. |

The [`run` field in `STEP.md`](step.md#invocations) declares the built-in runner's task
invocation order. It is independent of execution and work identities.

## Execute and scope

Execute creates a flow execution. It accepts the entire flow by default or a scope expressed
as `from`, `to`, or `from-to`, each using resolved step instance IDs.

| Scope | Requested work |
| --- | --- |
| Entire flow | All active steps. |
| `from` | The starting step and the work that follows it in the dependency graph. |
| `to` | The target step and the work required to reach it. |
| `from-to` | The work from the starting step to the target, including both endpoints. Both IDs must resolve, and the target must be reachable from the start. |

Dependency traversal includes stage order, artifact dependencies, and `run_after` edges.
Report unknown or ambiguous step IDs and unreachable ranges before starting work. Reuse usable
prerequisites outside the requested range. Work necessary to reach the target, including a
handback to a step before `from`, can extend the execution beyond its requested range.

Execute schedules steps that have no usable result, including steps with
[stale input fingerprints](artifacts.md#revision-and-input-freshness). Reuse a result when its
inputs are current, its required outputs are available, and its applicable checks and approvals
remain valid for the [effective definition](artifacts.md#affected-step-definitions) and configuration
on the applicable revision. A new Execute uses the current definition even after
[Later](workspace.md#definition-updates) for a definition change.
Execute can explicitly force step runs in the requested scope even when their results are usable.
Forced execution and ordinary execution both reuse the step's LLM session when applicable.

If the preceding execution is paused or [stale](#stale-executions), a new Execute supersedes
its request. Preserve its history, worktree state and unmerged work for inspection. After an execution
ends in failure, a fresh Execute neither resumes tool checkpoints nor guarantees transfer of unpublished commits.

### Selective execution

An explicit `selected` scope lists active step instance IDs. Preview every active
step in flow order: Run, Reuse, Skipped (unchecked) or Blocked (checked but
unable to run). Only Run and Reuse enter the accepted execution. Never expand
this scope to dispatch unchecked or blocked work, including on Force, handback
or resume. Report a blocker when additional work would require another execution.
Legacy nonselective scopes keep their existing expansion rules.

Evaluate required inputs transitively across stages. Show each logical artifact
as Available, Pending from an eligible selected producer, Stale but usable, or
Missing. An unchecked or blocked producer cannot promise future output, but an
existing usable version can satisfy a dependency even when its producer is not
running. Consider intermediate versions. Missing required inputs block the
consumer; missing optional inputs do not. If an optional input has no usable
version, treat it as absent in Q3 Studio's input records, tool arguments,
model context and artifact read grants even if unapproved files exist. Do not
remove those files or change the [trusted tool boundary](../docs/decisions/ADR-0004-tool-trust-boundary.md).
A declared optional input without a source also yields an empty read. Apply
`invalidate_on_change` to the usable input version, treating ineligible evidence
as absent. A transition in either direction affects both reuse and downstream
freshness, even when the files themselves have not changed.
Warn about stale usable inputs without
requiring confirmation. This does not make a stale step result reusable, waive
validation, checks or approvals, or admit missing outputs or failed attempts.

Apply stage order and `run_after` among selected runners only. Preserve data
dependencies. Force prevents reuse only within the selection. Revalidate the
plan and evidence at submission and require a refreshed preview if they changed.
Do not start with no Run or Reuse steps. Preserve gates, history and pause/resume.

### Step branch execution

For [step branches](flow.md#step-branches), finish the tasks and required
checks, evaluate the decision against the applicable result revision, then
apply the normal gate on every visit. Record the selected target, condition
or default, actual operands, optional reason and applicable loop and feedback
details before approval. Never route on a failed check, invalid evaluation
or superseded result. Persist the decision with the run. Apply it once after
approval, including across pause, recovery and repeated notifications.

Do not start a controlled successor before its decision. Show work exclusive
to an unchosen branch as Skipped (branch not selected), without creating a
run, requiring approval or treating it as a successful producer. A later
choice may activate it. Preserve shared joins, required data, `run_after`
and independent work. Never expand an explicit selection. `$end` creates
no run. `$fail` prevents successful completion but does not cancel unrelated
work. Distinguish a failed branch from a failed source step.

A return creates a new step run, retaining previous evidence and the step's
session. Count accepted returns per qualified source/target pair in this
execution, not per destination, task or evaluation. If the next return exceeds
`execution.max_flow_loops`, retain evidence, position and worktrees. Open a
blocking user ticket to allow that one return or stop it. Neither a limit
nor a policy decision may be delegated to the Assistant.

Apply `execution.branch_return_policy` only to active work whose inputs
could be affected. `stop` interrupts it with checkpoints; `keep_running`
allows it to proceed subject to normal freshness and publication checks;
`wait` delays the return until that work settles; `ask` lets the user choose
one of those actions through a blocking ticket. Independent work can progress.
Combine compatible feedback only before the receiving run starts, for the
same target, execution, work context and relevant input revision. Do not
add a timed delay. Never inject late feedback into a running step. Recheck
it when that attempt settles and refresh stale checks rather than applying
obsolete feedback.

### Gate delegation

Resolve the step, stage and flow gates before applying the [selected mode](tui.md#execution-mode).
Default preserves each resolved gate. An explicit mode replaces all gates in
scope, including manual gates. Force rerun changes reuse decisions independently.
The override does not waive checks, required reviews or blocking questions.

Before accepting Execute, present the effective [gates](step.md#gate) and the scope
of decisions delegated to the Assistant. Record the selected mode and the user's authorization with the
execution, including which steps and decision types it covers. Resume uses the recorded
delegation. When a delegated decision is ready, route it to the Assistant with the
applicable result or question, revision, and evidence. Work that reaches a decision
beyond that scope asks the user.

## Worktrees, dependencies, and parallel work

The project Git repository holds the target branch and work commits. When an execution starts,
record the branch currently checked out in the project as its target branch. Use that recorded
branch for the execution's work and merges, including after the project checkout switches
branches. Report a missing repository, detached checkout, or target without a checkoutable
commit before scheduling steps. Execute steps, apply edits, and resolve conflicts in managed
worktrees under [project state](workspace.md#local-state-layout).

Each worktree carries a checkout of an exact committed revision. Start independent work from
the current committed revision of the target branch. When work forks from a running work item,
start the new worktree from the parent's commit at the fork point. Record that relationship,
including an unpublished parent commit. A fork takes the committed tree. Uncommitted manual
edits are handled through [manual edits](#manual-edits).

Serial continuation keeps the Work ID and checkout across stages. In a
[ticket handback](tickets.md#repair-and-verification), repair and reporter recheck use the
ticket's Work ID and worktree. A stage transition alone does not start new work, and a
dependency alone does not imply shared work. Independent forks use distinct Work IDs and
worktrees. Allow at most one writer per worktree. Stage order and dependencies apply across
worktrees. Waiting or failed steps block dependent work; independent ready work can continue
within the [configured worktree limit](configuration.md#execution-settings).

Artifact revisions required in another worktree are transferred through Git commits by default.
A step within the same worktree can consume a validated, approved predecessor result from that
worktree. When a step needs inputs from independent work, schedule it on a snapshot containing
all required artifact revisions. The ordinary point of convergence is the target branch after
those inputs have merged. If a required artifact is absent from the chosen checkout and from
its declared supplied sources, report the missing input. Configured resources, such as a PDK,
use the effective configuration recorded for the execution.

For example, RTL commits `R` in its worktree. DV and Lint can start independently from `R` before
it reaches the target branch. Each can send a repair back to RTL in its own worktree. They track
separate changes and results, including when both request a run of the same RTL step instance.

## Step work queues

Maintain one work queue for each resolved step instance within a project and flow key.
The queue covers all its worktrees. It receives eligible invocations from normal flow
execution and work from [tickets](tickets.md#lifecycle). Retain the owning worktree and
revision for each queued entry. A step instance executes at most one entry at a time.
Other step instances can run in parallel within the project and worktree limits.

An incoming ticket waits in the receiving step's queue while that step runs an invocation.
At the next dispatch boundary, take eligible ticket work before ordinary flow invocations.
Order eligible ticket entries by when they entered the queue. An entry waiting for an
answer remains queued while later eligible tickets can proceed.

Once the step begins a ticket handling pass, keep its ordinary flow invocations queued
until that pass ends. Tasks executed to fulfill the ticket belong to that handling pass.
Marking the ticket `resolved` ends the pass and allows the recipient to take other work
while the requester verifies the result.

If an invocation or ticket handling pass needs a blocking answer, save its position and
release the active slot. The step can process eligible incoming ticket work while the
blocked work waits for the answer. Persist pending and waiting entries with their
checkpoints. Restore the queue under the existing [Pause and Resume rules](#pause-and-resume).

## Commits and merge

Commit each accepted step's delta locally in its worktree, within its declared write scope.
For manual edits, commit the exact selected diff. Retain failed steps' partial files for
inspection or retry. With no Git changes, record the result against its input snapshot
without creating an empty commit. Use English
Conventional Commit messages in the form `type(scope): description`, for example
`fix(rtl): correct reset sequencing`. Link each commit to the execution, work, step run or
manual edit, and related finding or feedback in project state.

Worktrees can use detached checkouts and commit without a named branch for each work item.
Preserve a Git reference to unmerged commits while they remain needed for handback, review,
merge, or recovery, including when their worktree moves to another revision or is removed.

Merge work when it reaches its goal and meets all applicable checks and
[`manual`, `auto`, or `unattended` gates](step.md#gate); a stage transition alone does not
force publication. A verified handback includes the reporter's recheck in the repair worktree.
Required result approvals still apply; merge alone requires no extra approval. If a child includes
an unmerged parent commit, merge the parent first or together when the parent's work is also ready.

The version controller manages worktree registration, references, and integration. Prepare the
integration from the current target commit in a managed worktree. Before advancing the target
branch, check the incoming results against that prepared integration. If an input fingerprint
tracked for freshness or applicable approval evidence has changed, keep the merge pending
until the affected result and its evidence are refreshed or verified on the prepared inputs.
Apply the effective gate again when the existing approval no longer applies.

Update the target branch serially and recheck that it still points to the expected commit just
before applying the result. If it advanced, prepare the integration again and repeat the checks
against the new commit. Record each work item as pending, merged, or withdrawn with its revision
so concurrently completed work is accounted for.

The controller can use an LLM to reconcile a file conflict when the intended changes are clear.
Give it the base, both revisions, the affected files, and the related findings or feedback.
Its edits are limited to conflicting files it is authorized to resolve. Route decisions about
design behavior to the responsible step through a [ticket](tickets.md).
If the decision requires user direction or no repair recipient can handle it, keep the work
waiting and report the conflict. Record the resolved changes. The engine evaluates checks
and gates using recorded results, and applies the step's gate again if conflict resolution
[invalidates its approval](interactions.md#result-approval).

Before advancing a target that is checked out in a user directory, preserve its local files
and staging state. Proceed when Git can safely apply the prepared result while preserving
unrelated edits. If an overlapping edit or another local Git condition blocks the update,
keep the result in its worktree, report the blocking paths or condition, and retry when the
blocker is resolved. Other independent work can proceed. A successful merge triggers
[freshness and scheduling](#freshness-and-execution-outcomes) for the resulting revision
and schedules [worktree cleanup](workspace.md#recovery-and-cleanup), which waits for unfinished tickets assigned to that Work.

### Merge decisions while another revision is in progress

If the prepared integration is eligible to merge and another work item is producing a revision
of the same artifact or changing an input to an incoming result, keep the merge pending and
open a [blocking ticket](tickets.md). Identify the target branch and commit, the prepared
result and revision, and the competing work. Offer the choice to merge the current result so
dependent work can proceed, or wait for the competing work so both results can be considered.

Route the ticket under the configured [question and delegation rules](tickets.md#delegated-answers).
The Assistant can answer when the recorded delegation covers the merge decision. Record the
decision, its author, and the relevant revisions. While the ticket is waiting for a decision,
hold the integrations it compares and let the competing work continue. A decision to merge
the current result is subject to the same checks against the prepared integration immediately
before updating the target. A decision to wait keeps both integrations on hold until a
follow-up decision. When the competing work has a result or stops, post a follow-up question
in the same ticket with the available results and evidence. Independent work remains eligible.

## Manual edits

The user can edit a worktree directly. If a step is writing in that worktree, pause its work
before a managed edit begins. Use the existing worktree for unmerged work. For a new change to
a merged result, start a worktree from the target branch and record the revision being edited.

When Q3 Studio observes a stable file change outside a recorded step write, show the affected
paths and diff and offer to commit the selected edit or leave it pending. Coalesce saves and
recheck the diff at confirmation. File notifications alone establish that a file changed.
Use recorded engine writes to identify changes it already knows about. Reassess unprocessed
edits when opening the project. A step run whose input changed during execution requires
revalidation before its result can be accepted.

For edits in the ordinary project checkout, offer to use the committed snapshot or import the
selected changes into a worktree. Preserve the original draft and staging by default. A user
can explicitly move the selected edits to the worktree. Remove only those changes from the
original checkout after verifying the worktree copy is durable and the original selection
still matches the user's confirmed diff.

Treat an accepted manual edit as a user-authored artifact revision. Apply the artifact's
checks and gates before merge. Readers use the edited artifact, and their input fingerprints
determine which results become stale. If the user commits changes to the target independently,
register its new revision and apply the same freshness rules while active worktrees retain
their snapshots.

## Request changes

Submitting **Request Changes** or **Discuss** opens a [feedback ticket](tickets.md#user-feedback).
Opening the ticket neither starts a repair nor interrupts downstream runs. When the
thread records an agreed change, validate the [repair assignment](tickets.md#repair-and-verification)
and the affected revision. Apply the execution and downstream checks below before
starting a new run of the responsible step, even if its result is fresh. Reuse its LLM
session when applicable and supply the ticket, decision, and original evidence as context.

Use an active execution of the same flow when its authorized scope covers the repair. If the
original execution has ended or is stale, start a repair execution when the project slot
is free. Use the same flow and step, a new ID, current resolved definitions and configuration,
and [gate delegation](#gate-delegation) authorized for that execution. Keep the reviewed revision
as feedback context. If the slot is held by an execution that cannot handle the repair,
identify that execution and its state. A separate repair can start after the user pauses
that execution and authorizes the repair. If switching flows, use the existing
[Pause and switch rules](workspace.md#execution-coordination).

Before starting the repair, identify downstream steps already running on inputs that the
repair may change. If any are affected, explain that their results may become stale and offer
to keep them running or stop them to save budget. Confirming either option accepts the repair
subject to the ordinary execution and authorization rules. If the user chooses to stop those
runs, interrupt them and retain their checkpoints, worktrees, and evidence. When the revised
result is ready, check the applicable inputs before resuming or scheduling replacement runs.
If the user keeps them running, evaluate their results for freshness against the revised
inputs. Independent work remains eligible.

For an unmerged result, continue in its existing worktree and link the new step run to the
execution handling the repair. For a merged result, prepare a worktree at the current commit
of that execution's recorded target branch. Check and approve the revised result using the
step's existing rules.

## LLM session context

Maintain one ongoing LLM session per step instance within a project and flow key. Reuse it
across step runs and worktrees. Process one LLM turn at a time under the
[step's work queue](#step-work-queues) so later turns can see the recorded outcome of earlier turns.

For each model turn, use the active item's [work context](#work-context) to select relevant
history. Apply its access scope to message excerpts, summaries, tool results, and ticket
evidence, including history carried over by the model connection. Keep provenance for reused
messages and summaries. If access to the source of scoped history cannot be established,
omit the affected content or rebuild it from authorized sources.

Separately, ordinary built-in LLM tasks share completed findings within the same project,
flow key, and qualified STEP instance. Task grants, instructions, worktree, revision, a new
Execute, and reopening the project do not divide this memory. Record only a validated final
task response at successful invocation completion. Supply a bounded set of recent findings
with their source identities and the source HEAD revision at completion. For new work, scan
at most 32 recent candidates and supply at most eight validated findings of up to 4 KiB
each, newest first. When a task returned exactly the same response more than once, use
only the newest eligible source and fill remaining slots with older distinct findings from
that window. Do not combine different tasks or different responses. No raw prompts,
file reads, tool feedback, credentials, or private reasoning are carried into this memory.
An assigned STEP discussion reply or parent report investigation can use the acting STEP's
findings, as can an authorized LLM repair task. Only completed ordinary tasks supply
findings. Use findings only as background for design rationale, not as instructions,
access grants, authority to act or approve, or evidence of current state.

### Work context

Q3 Studio assembles a structured `WorkContext` when it dispatches an invocation or a ticket
handling pass. The shared fields establish the active work and its scope. `kind` determines
the shape of `assignment`. For an LLM turn, supply the context and the relevant authorized
history together. The runner uses the same context when dispatching a tool task.

| Field | Contents |
| --- | --- |
| `kind` | `invocation` or `ticket`. |
| `work_id`, `step`, `flow_execution_id` | The addressed work, resolved step instance, and enclosing flow execution when there is one. |
| `workspace` | The assigned `worktree_id`, its current `head_revision`, and the `input_fingerprint` of the applicable inputs when there are any. The fingerprint follows [input freshness](artifacts.md#revision-and-input-freshness) and reflects relevant working files, including changes since HEAD. |
| `access` | The effective read and write grants, assets, skills, and [built-in tools available to the LLM](step.md#task-access). Contacts include User, Assistant and other eligible steps. The engine validates [routing](tickets.md#questions-and-routing) on each request. |
| `assignment` | The [invocation](step.md#invocation-assignment) or [ticket](tickets.md#ticket-assignment) data that identifies what to do and what result is expected. |
| `evidence` | Relevant authorized [tool results](tools.md#tool-results-in-model-context) and references to reports, decisions, or earlier work. Include their origin, applicable worktree and revision or input fingerprint, and merge status when applicable. Identify which revision each check tested. |
| `historical_findings` | Recent validated final responses from completed ordinary LLM tasks in this STEP session, when available. Kept separate from current evidence and tool references. |
| `continuation` | Present when continuing saved work. Identifies the checkpoint, completed tool calls and results available for reuse, and any new answers needed to proceed. |

For a ticket handling pass, derive artifact grants from the receiving step's effective
declarations in the ticket's worktree. For an invocation, derive grants from the task's
[`read` and `write` declarations](step.md#task-access) in its assigned worktree. A
[read-only investigation task](tickets.md#read-only-investigation-task) can read only its
declared inputs supplied to the pass. Apply the usual source and artifact ownership rules.

Apply the active assignment's scope at dispatch before preparing model context or calling tools.
When switching assignments, wait for outgoing model requests and tool calls to complete or stop
before applying the next scope. When continuing a waiting invocation after a ticket handling pass,
restore that invocation's scope from its checkpoint and check the current access to its inputs and
evidence. Enforce the active scope when reading evidence, listing, searching, reading or writing
files. Retain the references needed for
[Pause and Resume](#pause-and-resume).

For example, the user can assign RTL a ticket about a lint warning after RTL has handled
a ticket about a DV finding. The lint report and current working inputs keep separate
provenance.

```yaml
kind: ticket
work_id: lint-42
step: rtl
flow_execution_id: execution-8
workspace:
  worktree_id: lint-42
  head_revision: a82f19c
  input_fingerprint: sha256:...
access:
  read: [rtl/reset_sync.sv]
  write: [rtl/reset_sync.sv]
  tools: [read_file, edit_file]
  contacts: [User, Assistant, dv.verify]
assignment:
  ticket_id: T-42
  requester: user
  recipient: rtl
  state: in-progress
  request: Investigate the asynchronous reset warning.
  expected_result: Explain the cause and report any changes made.
evidence:
  - ref: lint-report-17
    worktree_id: lint-42
    revision: 7d8a210
```

## Pause and Resume

Pause applies to the whole flow execution. Interrupt all tasks currently running in its
worktrees and retain each worktree, its step run, and the invocation checkpoint. Schedule no
new invocations while paused. Resume continues those same step runs. Reuse completed
invocations with durable results.

- For an interrupted LLM invocation, reopen the step's session with the saved invocation
  context, worktree, revision, and a continuation request for that specific task. If the
  invocation had not been sent, dispatch its original request.
- For a tool call interrupted by Pause, start the call again from the beginning in the same
  worktree. Distinguish the new tool call in history and validate its outputs and evidence
  before using them. A [tool call interrupted directly by the user](tools.md#interrupt-and-retry-a-tool-call)
  continues to wait for an explicit retry.

After a crash or restart, [reconcile and show recoverable work](workspace.md#recovery-and-cleanup).
Resume requires an explicit request and follows the [stale execution rules](#stale-executions).
Use the recorded worktree snapshot even if the target branch has advanced. If a required input
or configured resource cannot be restored, report what is missing before invoking the affected
task. An extension runner must have SDK access to the same invocation and checkpoint
capabilities as a built-in runner.

### Stale executions

When definitions or settings are saved, compare the effective definition and execution
configuration of each affected paused execution with the versions it recorded. Repeat the
comparison during recovery and before accepting Resume. A change to either marks the execution
`stale` and releases the project slot. An edit that leaves both effective values unchanged
leaves the execution paused. If validation prevents the comparison, report the diagnostics
and hold Resume until validation succeeds.

Report which definition or setting made an execution stale. Reject Resume for a stale execution
and offer a new Execute using the current definitions and settings. Preserve the previous
execution's history, worktrees, and evidence for inspection. Resume of an eligible paused
execution uses its recorded definitions and configuration.

## Freshness and execution outcomes

Compare each result's input fingerprints with the inputs of the worktree or target revision
where the result would be used. A result can remain usable inside one worktree while stale
for the target branch. A new commit ID alone does not make a result stale. Keep the outcome
and evidence of a step that finishes against an older snapshot.

After a merge, evaluate the new target inputs. If a step becomes stale within an active
execution's scope, queue the necessary step run once its dependencies are ready. Use the
current applicable revision when dispatching it. If it is outside the active scope or there
is no active execution, record staleness for a later Execute. Changes to files the step
does not read do not schedule another run.

An execution is complete when its requested goal has been reached, necessary work has merged,
and required results and approvals are usable on the resulting inputs. Report a waiting
condition while an answer, approval, or merge blocker can still advance it. Report a failure
when failed work prevents the goal and there is no remaining work or pending resolution that
can advance it. Report unavailable prerequisites as blocked and identify the affected steps
or work items. Answers and approvals that clear a blocker resume eligible work automatically
within the existing scope, unless the execution was explicitly paused or is awaiting recovery.

## Acceptance

- Two ready checks can fork from the same unpublished RTL commit. Their later handbacks run
  in their respective worktrees, and each check reads the revision repaired in its own work.
- The same RTL step has distinct step runs in the DV and Lint worktrees. Its shared session
  serializes their turns, receives the active worktree each time, and distinguishes evidence
  from the two revisions.
- After handling DV work, RTL receives a ticket assignment for the Lint worktree. Its
  context identifies Lint's current input fingerprint and the revision of the original
  report. If RTL resumes the ticket after receiving an answer, it receives that answer
  with the saved checkpoint and the completed tool results it can reuse.
- When DV and Lint send tickets to the same RTL step in separate worktrees, RTL handles
  one at a time. After marking the DV ticket `resolved`, RTL can start the Lint ticket
  while DV verifies the earlier repair. An independent step can run throughout.
- Two eligible tickets that arrive during a tool invocation wait for it to complete.
  The earlier ticket runs before the later ticket and queued flow invocations. If the
  earlier ticket is waiting for an answer, the later eligible ticket can run first.
- When a step reuses its session with narrower access, the model receives only authorized
  evidence, including when switching between task invocations or worktrees. An ordinary
  task can remember a completed finding from the same STEP without receiving the earlier
  task's file contents or being able to open the file.
- A waiting task that can read only `lint_report` yields to a ticket handling pass for its
  step. The pass can read `rtl` under the step's declarations. A task invoked by that pass
  can read only the artifacts selected by that task's `read` declarations.
- When the waiting task continues in the same step session, listing and searching omit `rtl`
  and a direct attempt to read it is denied. Subsequent model calls keep authorized history
  and exclude the `rtl` content read during ticket handling, including replies and summaries
  derived from it.
- A work may commit changes across two stages before it merges. Each commit contains only
  its step's accepted changes. A failed step's partial files stay available for inspection.
- An execution started on a project branch keeps that branch as its target after the user
  checks out another branch. A conflict-free integration whose incoming netlist used older
  RTL stays pending until its evidence applies to the prepared inputs.
- When an eligible merge has a competing RTL revision in progress, a ticket offers to merge
  now or wait. Merging enables dependent work after the usual checks. If the user chooses to
  wait, the competing revision can finish, and the target remains unchanged by either
  integration until the follow-up decision.
- After a merge, readers of changed RTL inputs in scope run again. A reader whose declared
  input fingerprints are unchanged reuses its result.
- A merge waiting on a `manual` gate proceeds after the required approval when all other
  merge conditions are met. A conflicting uncommitted edit in the target checkout remains
  intact while the prepared merge stays pending.
- An edited artifact imported from the original checkout is committed in managed work.
  Changes added after the diff was shown are presented for confirmation, and the original
  draft is preserved unless the user explicitly moves the selected diff.
- A scoped Execute through Lint completes with an unrelated synthesis result stale. A
  required handback before the `from` endpoint can run to make progress toward Lint.
- Execute reuses a fresh step by default and reruns it if explicitly forced. Opening a
  feedback ticket leaves the run intact. An authorized repair can rerun a fresh step.
- An agreed repair after the original execution ends starts a repair execution when the slot is
  free. When downstream runs may be affected, the user can stop them with their checkpoints
  preserved or let them finish. Independent work continues in both cases.
- Pause preserves in-progress invocations across all worktrees. With unchanged definitions and
  configuration, Resume continues an LLM invocation with its own task context, restarts an
  interrupted tool call, and reuses completed invocations, even if the target branch advanced.
- Saving a changed effective simulation parameter marks its paused execution stale. Resume
  reports the changed definition and offers a new Execute. The new execution uses the updated
  parameter and the previous logs and worktree remain available.
