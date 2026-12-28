# Team workflow

## Decide scope

The owner sets product direction, requirements, UX and delegation limits.
Before seeking approval, LEAD resolves questions about user journeys, failure
cases, acceptance criteria, constraints and exclusions with the owner. Record
approved behavior in the specification and durable choices in the
[decision index](../decisions/README.md).

Once scope is approved, LEAD decides architecture within that scope, client
contracts, task order, staffing, implementation plans and verification scope.
Ask the owner again only for a product decision, an unresolved requirements
conflict or authority beyond the delegation. Continue unaffected work.

## Assign work

LEAD checks dependencies and approves a [file plan](../planning/README.md#assignment-and-handoff).
Use the [shared workspace](../decisions/ADR-0002-shared-workspace.md) by default.
Agree on the contract first. Run independent tasks in parallel only when write
scopes are disjoint, including generated files. Serialize changes to shared
contracts, fixtures and generators. Stop on unexpected edits to an assigned file
and reconcile ownership with LEAD before continuing.

Bundle related cases and their documentation around one independently
verifiable outcome. Split where acceptance, risk or ownership differs, not
by a fixed count of cases or files. Within the agreed outcome and write scope,
developers fix formatting, types, fixtures, tests and implementation without
requesting separate approval for each correction. Do not weaken checks or
expand scope; stop on a requirement conflict or ownership gap.

| Role | Responsibility | Handoff |
| --- | --- | --- |
| LEAD | Assign scope, resolve technical issues and coordinate integration | Submit the integrated candidate to independent QC |
| DEV_UI | Implement TUI behavior, client fixtures and interaction tests | Report affected suites and terminal observations |
| DEV_BE | Implement services, validation, persistence and contract tests | Report affected suites and integration limits |
| QC | Inspect the candidate, requirements, test design and developer evidence | Record Accepted, Changes Requested or Blocked with reasons |

LEAD activates only needed roles. Teammates do not delegate further or commit.
Use deterministic tools for repeatable checks. A developer who changes a
candidate cannot review it as QC, even in a fresh session.

## Review and delivery

Use the [verification levels and commands](testing.md#feature-verification).
L0 and L1 guide diagnosis; neither is acceptance evidence. When the scoped
work is ready, each writer sends one compact READY and stops editing. LEAD
freezes the combined candidate and assigns fresh L2 verification. QC reviews
that exact candidate and its [evidence](../verification/README.md) without
editing it or running tests. Return gaps to the responsible developer; if
no independent reviewer is available, record the blocker.

Under [delivery authority](../decisions/ADR-0003-delivery-authority.md), LEAD
alone may commit accepted work. Inspect the index first. If unrelated changes
are staged, preserve them and defer the commit. Stage only reviewed paths or
hunks and compare the staged diff with the accepted candidate. Recheck
the selected L2 reports and commit each accepted feedback unit separately.
During the [S09 transition](../decisions/ADR-0006-scoped-delivery.md#transition)
the pre-commit hook must run full regression on the unchanged staged tree.
Stop if a required hook is missing or any hook fails. Never bypass a hook.
After migration, full regression belongs to integration CI rather than
each local commit. The [activation checklist](../planning/S09-verification-delivery.md#activation-checklist)
tracks the cutover. Under the scoped policy, inspect the affected plan,
verify coverage of every changed path, and recheck the accepted reports
against the exact staged candidate. Do not repeat passing suites merely
because files moved into the index. A changed candidate requires
fresh affected evidence and QC acceptance before retrying. Push and release
each require separate explicit owner authorization.

## Integration and release responsibilities

Use the [contributor checklist](../../CONTRIBUTING.md#branch-and-release-checklist)
for every handoff. DEV supplies user-visible effects, verification limits and
known issues. LEAD owns `CHANGELOG.md`, consolidates accepted changes in
`Unreleased` and prepares a dated section for the owner-selected version.
Include the notes in the reviewed candidate, not an unreviewed post-QC edit.
QC checks accuracy, omissions, tag/heading agreement and the extracted text.

Only maintainers with approval merge reviewed PRs through `dev/candidate`
to `main`. Record the exact successful main push SHA before requesting
separate tag approval. A tag requests a draft, not publication. Stop on
missing permissions, failed checks or a changed target. The owner alone
reviews the final draft and publishes it manually.

## Tracked progress

At delivery, handoff and whenever blockers change, LEAD synchronizes
[project state](../STATE.md), the applicable plan, and verification links.
Record the scoped outcome, what remains open, the responsible role and the
next action. Link durable evidence by commit, specification section and
tracked review path. Keep session-local identifiers, logs, names and machine
paths out of these portable records.

Record completed independent QC and its evidence in a subsequent candidate.
A candidate must not claim that its own review or regression has already
passed. Track changes after acceptance as a new candidate and distinguish
scoped delivery from release acceptance.

## Session recovery

Keep the original LEAD session for the lifetime of the team, even across
milestones. A [checkpoint](ensemble.md#handoff-and-recovery) transfers
knowledge, not team ownership. Follow the [LEAD recovery procedure](ensemble.md#resume-the-original-lead)
before assigning more work.

Keep developers through related fixes. Rotate after handoff at a task
boundary, not by token count. Start fresh QC for each independent review;
the same reviewer may assess corrections within that review.

After compaction or replacement, read [state](../STATE.md), the assigned task
and its decision links. Compare the checkpoint with the current diff and
evidence before resuming. Load only the relevant source and documentation.
