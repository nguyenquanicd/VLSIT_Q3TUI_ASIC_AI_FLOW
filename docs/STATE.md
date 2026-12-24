# Q3 Studio project state

Updated 2026-12-24. Tracked checkpoint: `e40c468` (S06-G6c).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-G6a unpublished forks and S06-G6b per-worktree
handbacks, then accepted S06-G6c shared STEP sessions. The latest Linux
staged regression passed 937/937 across 82 files. See the [S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 38 Covered,
41 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

G6 covers [Engine acceptance](../spec/engine.md#L380) lines 380–384 only.
G7 implementation is underway under DEV_BE and LEAD; verification and
independent QC are pending. Verify the Lint assignment after DV and bind
repair continuation to the authorized answer, saved checkpoint and reusable
completed tool results. Exclude stale or foreign results. See
[Engine](../spec/engine.md#L385).
Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
