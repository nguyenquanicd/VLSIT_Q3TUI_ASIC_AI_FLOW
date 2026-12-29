# Verification records

Use the [testing guide](../guidelines/testing.md) to scope checks and the
[conformance inventory](conformance.md) to identify required outcomes.

- [Backend checks and evidence limits](backend.md#contract-checks)
- [Standalone and release evidence](backend.md#standalone-and-release-checks)
- [S01: Workflow validation](reviews/S01.md)
- [S02: Engine, artifacts and recovery](reviews/S02.md)
- [S03: TUI workbenches](reviews/S03.md)
- [S04: Assistant and collaboration](reviews/S04.md)
- [S05: Offline AI](reviews/S05.md)
- [S06: Integration and acceptance](reviews/S06.md)
- [S07: Assistant agent](reviews/S07.md)
- [S08: Selective execution](reviews/S08.md)
- [S09: Scoped verification and delivery](reviews/S09.md)
- [S10: STEP agents](reviews/S10.md)

Use stable case names and file links for evolving tests. L0/L1 diagnostics
guide corrections but never replace frozen L2 reports. LEAD checks each
report with `bun run verify --check UUID` and supplies QC one handoff with
the complete diff (including new files), criteria, reports and freshness
results. A manifest is a path inventory, not a substitute for that diff.

For each review, identify the plan unit, candidate, environment, expected
behavior, actual results, skipped checks and limitations. Link the evidence
to the candidate it describes. Changes affecting that evidence require a new
developer report. QC reviews the diff, test design and report independently.
Only the reviewer records acceptance. Keep raw logs and credentials out of Git.

Identify the candidate by base revision and a tree ID or digest covering all
reviewed changes, including new files and deletions. Report suite selection,
commands, exit status, expected and observed outcomes and omissions. Distinguish
fixtures from live services and headless checks from terminal observations.
QC checks that evidence covers the integrated diff and rejects stale results.
Record the decision against the candidate outside the reviewed changes so that
the review itself does not invalidate the candidate.
