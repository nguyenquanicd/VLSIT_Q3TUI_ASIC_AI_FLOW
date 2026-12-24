# Q3 Studio project state

Updated 2026-12-24. Product delivery checkpoint: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06 is delivered through G5a:
independent QC accepted its scope, and Linux offline staged regression passed
900/900 tests across 82 files. See the [S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 37 Covered,
42 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

Next: S06-G6, owned by DEV_BE under LEAD coordination. Verify parallel DV
and Lint handbacks in their respective worktrees and serialized turns in
one shared RTL STEP session against [Engine acceptance](../spec/engine.md#acceptance),
lines 380–384. Keep the separate [artifact retry semantics](../spec/artifacts.md#failed-attempts-and-retries)
gap open. Follow the [team workflow](guidelines/workflow.md) for verification,
review and handoff.
