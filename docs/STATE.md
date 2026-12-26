# Q3 Studio project state

Updated 2026-12-26. Tracked checkpoint: `f71d706` (S06-G30).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this tracked checkpoint, the [roadmap](ROADMAP.md), and the active
[S07 plan](planning/S07-assistant-agent.md). The
[S06 plan](planning/S06-integration-acceptance.md) holds the remaining gaps.
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-WF and scoped G6–G29 work. The latest Linux
staged regression passed 1044/1044 across 82 files. See the
[S06 review](verification/reviews/S06.md)
and the [backend evidence and release checks](verification/backend.md). This is
not release acceptance; integration and release checks remain open.

The [conformance inventory](verification/conformance.md) has 62 Covered,
20 Partial and 2 Live numbered entries, plus a separate Partial File menu
entry. Evidence is Linux-only. WSL 2 verification is pending; native Windows
and macOS are deferred, not dropped. Run live AI verification last, after
offline and platform work. No private flow migration, push or release.

## Next checkpoint

The owner approved [S07 · Assistant agent](planning/S07-assistant-agent.md) and
prioritized it over the remaining S06 gaps. S07-B to S07-G are implemented. The
next action is feature verification of the integrated candidate, then independent
QC and the live S07-H journey. Nothing from S07 is committed or accepted.
S06-G30 was delivered at `f71d706`; continue with the S06 gaps after S07.

S08 is approved. The selective
execution contract is defined and both developers have stopped writing.
The [first S08 review](verification/reviews/S08.md) requested changes despite
passing scoped Linux checks. Ordering, artifact handling and warning severity
corrections passed targeted preflight. Expanded verification found two shell
journeys waiting for old preview totals. Both now pass targeted checks for
the selected work, gates and recovery. Re-review after 717 passing tests
found two optional-input defects. Corrections for source-less reads and
downstream freshness passed re-review. The inverse transition, losing eligibility
without changing bytes, now passes targeted preflight. Repeat integrated
verification, terminal checks and independent review before delivery. Remaining
[S06 gaps](planning/S06-integration-acceptance.md) stay open.

The [credential routing clause](../spec/llm.md#L233) remains
Partial: G25 verified distinct local settings, not credential delivery.
[LLM lines 222–223](../spec/llm.md#L222) remain Live and run last.
The revised [STEP lines 477–482](../spec/step.md#L477) are Covered under
[ADR-0004](decisions/ADR-0004-tool-trust-boundary.md). Q3 Studio enforces
task grants at its interfaces and does not sandbox trusted scripts. Keep the
separate [artifact retry gap](../spec/artifacts.md#failed-attempts-and-retries)
open. Follow the [team workflow](guidelines/workflow.md) for review and handoff.
