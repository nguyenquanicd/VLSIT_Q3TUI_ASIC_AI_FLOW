# Q3 Studio project state

Updated 2026-12-25. Tracked checkpoint: `15ee1b1` (S06-G23).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-WF and scoped G6–G23 work. The latest Linux
staged regression passed 1023/1023 across 82 files. See the
[S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 55 Covered,
24 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

G24 is auditing [LLM lines 218–221](../spec/llm.md#L218): separate
STEP and Assistant usage in the same ticket, and distinct configured
connections and model IDs within one flow. Verification and QC are pending.
The revised [STEP lines 477–482](../spec/step.md#L477) are Covered under
[ADR-0004](decisions/ADR-0004-tool-trust-boundary.md). Q3 Studio enforces
task grants at its interfaces and does not sandbox trusted scripts. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
