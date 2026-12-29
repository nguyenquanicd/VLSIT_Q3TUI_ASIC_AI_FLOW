# Delivery plans

Start with [project state](../STATE.md) and the [roadmap](../ROADMAP.md).
Each sprint has a plan and a separate review. Plans describe assigned work and
exit criteria; reviews record the scope and limits of independent acceptance.

- [S01 · Workflow validation](S01-workflow-validation.md)
- [S02 · Engine, artifacts and recovery](S02-engine-artifacts-recovery.md)
- [S03 · TUI workbenches](S03-tui-workbenches.md)
- [S04 · Assistant and collaboration](S04-assistant-collaboration.md)
- [S05 · Offline AI](S05-offline-ai.md)
- [S06 · Integration and acceptance](S06-integration-acceptance.md)
- [S07 · Assistant agent](S07-assistant-agent.md)
- [S08 · Selective execution](S08-selective-execution.md)
- [S09 · Scoped verification and delivery](S09-verification-delivery.md)
- [S10 · STEP agents](S10-step-agent.md)

## Sprint plan format

Use one table per plan with **Task**, **Depends on**, **Owner**, **Scope**,
**Acceptance criteria** and **Status**. Task IDs are plain, unique and
sprint-prefixed. List only exact local IDs as comma-separated prerequisites
or `-` when none are recorded. Describe cross-sprint prerequisites in prose.
A prerequisite must be accepted before dependent work begins.

Use stable roles. LEAD assigns work and confirms prerequisites; DEV_BE and
DEV_UI implement their assigned slices and submit evidence; QC reviews it
independently. Follow the [delivery states](../guidelines/conventions.md#delivery-and-review):
Ready for Review is a developer handoff, Accepted is an independent verdict,
and Delivered means the accepted work passed the staged gate and was committed.
Use Planned or Pending for unstarted work and record changes requested or
blockers explicitly.

## Assignment and handoff

LEAD records the assigned role, current status and relevant decisions alongside
the task. Before editing, list file additions, changes and deletions with their
purpose, writer and checks. LEAD approves this plan within agreed product scope.
Transfer write ownership explicitly before another developer edits the same file.

Identify which related tasks share a delivery unit. Assign bounded
[preflight and diagnostic checks](../guidelines/testing.md#developer-preflight)
with their expected outcomes, separately from the suites required after
freeze. Keep acceptance references in the [inventory](../verification/conformance.md)
rather than creating another backlog.

At handoff, record completed work, remaining actions, blockers, the next step
and the candidate evidence reference. Link to the review when available.
LEAD synchronizes [tracked progress](../guidelines/workflow.md#tracked-progress)
at delivery, handoff and when blockers change.

Verify documentation with `bun run verify docs` on the assigned candidate.
Update plans and remove obsolete text in place; do not automatically archive
or delete files. Discuss uncertain deletions with the owner through LEAD.
