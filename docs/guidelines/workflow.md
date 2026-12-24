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

Developers submit [evidence](../verification/README.md) with each unit.
LEAD checks the combined diff and assigns affected integration tests to a
developer. QC reviews the exact combined candidate without editing it or running
tests. Send gaps to the responsible developer for correction and renewed review.
If no independent reviewer is available, record the blocker.

Under [delivery authority](../decisions/ADR-0003-delivery-authority.md), LEAD
alone may commit accepted work. Inspect the index first. If unrelated changes
are staged, preserve them and defer the commit. Stage only reviewed paths or
hunks and compare the staged diff with the accepted candidate. Require the
pre-commit hook to run full regression on that staged tree. If the hook is
missing or fails, stop delivery. Never bypass it. A changed candidate requires
fresh affected evidence and QC acceptance before retrying. Push and release
each require separate explicit owner authorization.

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

Keep developers through related fixes. Rotate at a task boundary after
handoff, not at a fixed token count. Start fresh QC for each independent
review; the same reviewer may assess corrections within that review.

After compaction or replacement, read [state](../STATE.md), the assigned task
and its decision links. Compare the checkpoint with the current diff and
evidence before resuming. Load only the relevant source and documentation.
