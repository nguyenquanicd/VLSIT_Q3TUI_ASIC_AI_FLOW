# Delivery plans

Start with [project state](../STATE.md). Each active plan names a lead, links
to requirements and lists work units with scope and acceptance evidence.
The lead assigns a developer before work starts and links the review at handoff.
Use the [delivery states](../guidelines/conventions.md#delivery-and-review).
A dependency must be accepted before its dependent unit starts.

Each active plan has one Markdown table headed **Task** and **Depends on**.
Use unique IDs within the plan and comma-separated prerequisites or a dash.
Include scope and acceptance evidence in the same row. Run `bun run check:docs` after edits.
When complete, move the plan to the archive and update links and state.
Historical plans retain their original format.

- [Active backend delivery](active/backend-delivery.md)
- [Archived Phase 01 API contract](archive/phase-01-api.md)

## Assignment and handoff

LEAD records the assigned role, current status and relevant decisions alongside
the task. Before editing, list file additions, changes and deletions with their
purpose, writer and checks. LEAD approves this plan within agreed product scope.
Transfer write ownership explicitly before another developer edits the same file.

At handoff, record completed work, remaining actions, blockers, the next step
and the candidate evidence reference. Link to the review when available.
LEAD updates [state](../STATE.md) at scope changes and checkpoints.
