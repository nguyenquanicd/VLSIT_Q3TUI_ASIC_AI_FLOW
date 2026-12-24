# Q3 Studio project state

Updated 2026-12-24. Tracked checkpoint: `302ccba` (S06-G7).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, the scoped G6 work and G7 Lint assignment and
continuation. The latest Linux staged regression passed 945/945 across
82 files. See the [S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 38 Covered,
41 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

G8 verification work is underway under DEV_BE and LEAD, pending combined
checks and independent QC. For [Engine lines 389–394](../spec/engine.md#L389),
verify independent progress
while RTL handles tickets one at a time, ticket FIFO ahead of queued flow
invocations after an active tool completes, and yielding while an earlier
ticket waits for an answer. The grouped Engine inventory entry remains
Partial. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
