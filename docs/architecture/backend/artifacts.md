# Backend artifacts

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
expected target revision under a ref transaction. Successful publication
records the commit and releases successors that require published evidence.
An approved local result can release a qualifying same-work successor before
publication. Unchanged files require no new commit. Each attempt records
its original output paths before launch.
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
A pending result retains its actor, authorization and approval time.
Successors that require integration still wait. An applicable approved
local revision can supply an eligible continuation in the same Work;
that does not make the revision published or globally reusable. Replacing
a pending result or invalidating its evidence withdraws the approval.
A branch advance requires a new comparison but does not by itself
invalidate unchanged gate evidence.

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
dispatching successors that depend on publication. Local continuation
instead uses the recorded approved revision in its own checkout. On opening
the project, verify the recorded branch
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

### Same-work publication

For [ordinary cross-stage continuation](execution.md#same-work-continuation),
commit only each accepted STEP delta to the existing Work checkout. With
no Git changes, record the result without an empty commit. Preserve
unrelated drafts, staging, failed tail files and the accepted local
prefix. A local prefix can supply the next step in that Work but does not
publish, become globally reusable or complete the Work.

When the Work goal and applicable checks and gates are satisfied, prepare
integration against the captured target. Validate the results against
the prepared inputs and retain approvals while their evidence still
applies. Keep stale evidence pending rather than publishing it. Journal
the target update and publish the accepted commits for the Work goal
together, using the existing recovery and merge decision constraints.
Existing result approvals apply; publication alone adds no approval.
For a verified same-work handback to the adjacent producer, record the
accepted repair delta before the reporter's accepted delta in the ticket's
checkout. The reporter must recheck the repair there; neither local commit
publishes on its own. See the [S06 review](../../verification/reviews/S06.md)
for demonstrated coverage and remaining validation.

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
[workspace measurements](../../../benchmarks/workspace/README.md).
