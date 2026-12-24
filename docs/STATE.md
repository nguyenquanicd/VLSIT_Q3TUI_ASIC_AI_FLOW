# Q3 Studio project state

Updated 2026-12-24. Tracked checkpoint: `67d48e5` (S06-G12).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-WF and scoped G6–G12 work. The latest Linux
staged regression passed 980/980 across 82 files. See the
[S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 40 Covered,
39 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

G13 is auditing [Interactions lines 106–110](../spec/interactions.md#L106)
and [116–120](../spec/interactions.md#L116) for mention routing, the reply
queue, original-ticket replies, worktree choice and authorized Assistant
answers. Both groups remain Partial pending verification and QC. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
