# Q3 Studio project state

Updated 2026-12-25. Tracked checkpoint: `402931e` (S06-G25).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S06 integration and acceptance plan](planning/S06-integration-acceptance.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-WF and scoped G6–G25 work. The latest Linux
staged regression passed 1028/1028 across 82 files. See the
[S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 56 Covered,
23 Partial and 1 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

G26 is auditing [LLM lines 238–241](../spec/llm.md#L238): STEP session
identity across providers, authorized prior evidence, and paused execution
freshness and recorded model selection on Resume. Verification and QC are
pending. The [credential routing clause](../spec/llm.md#L233) remains
Partial: G25 verified distinct local settings, not credential delivery.
[LLM lines 222–223](../spec/llm.md#L222) remain Live and run last.
The revised [STEP lines 477–482](../spec/step.md#L477) are Covered under
[ADR-0004](decisions/ADR-0004-tool-trust-boundary.md). Q3 Studio enforces
task grants at its interfaces and does not sandbox trusted scripts. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
