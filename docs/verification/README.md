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
