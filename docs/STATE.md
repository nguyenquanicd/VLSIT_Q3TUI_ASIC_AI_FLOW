# Q3 Studio project state

Updated 2026-12-24. Tracked checkpoint: `812dabb` (S06-G6b).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-G6a unpublished forks and S06-G6b per-worktree
handbacks. Their Linux staged regressions passed 922/922, 928/928 and
933/933 respectively across 82 files. See the [S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 37 Covered,
42 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

S06-G6 remains open under DEV_BE and LEAD. G6c implementation is underway;
verification and independent QC are pending. Verify durable logical STEP
identity by project, full flow key and resolved STEP, independent of
provider attempts; serialize turns and scope history to the active item's
work context and authorized provenance. See
[LLM session context](../spec/engine.md#llm-session-context),
lines 245–257. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
