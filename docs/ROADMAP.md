# Q3 Studio delivery roadmap

The [project checkpoint](STATE.md) identifies the current candidate and next
action. Sprints deliver scoped work against the [specification](../SPEC.md);
they do not constitute whole-product or release acceptance.

| Sprint | Objective and scope | Exit criteria | Status | Plan and review |
| --- | --- | --- | --- | --- |
| S01 | Validate runnable workflow definitions and access declarations. | Reject invalid branches, prompts and artifact access; preserve valid execution and runtime navigation. | Scoped delivery complete. | [Plan](planning/S01-workflow-validation.md) · [Review](verification/reviews/S01.md) |
| S02 | Recover parallel execution and keep artifacts and sessions consistent. | Reopen and explicitly resume genuine parallel work; preserve detach, freshness and reuse rules. | Scoped delivery complete. | [Plan](planning/S02-engine-artifacts-recovery.md) · [Review](verification/reviews/S02.md) |
| S03 | Connect and harden TUI workbench interactions. | Exercise normal, failure and read-only paths against the client contract; preserve selection, focus and state across transitions. | Scoped delivery complete; remaining walkthroughs tracked in S06. | [Plan](planning/S03-tui-workbenches.md) · [Review](verification/reviews/S03.md) |
| S04 | Preserve exact workbench, ticket and Assistant targets. | Verify revision-bound decisions, collaboration, drafts and safe fallback after rejected or stale operations. | Scoped delivery complete. | [Plan](planning/S04-assistant-collaboration.md) · [Review](verification/reviews/S04.md) |
| S05 | Verify offline model isolation, accounting and recovery. | Exercise reauthentication, budgets and interrupted work without live accounts or provider calls. | Scoped offline delivery complete; live checks remain in S06. | [Plan](planning/S05-offline-ai.md) · [Review](verification/reviews/S05.md) |
| S06 | Verify packaged operation and reconcile remaining acceptance criteria. | Complete end-to-end [conformance](../spec/conformance.md), record evidence by platform and resolve or explicitly retain open blockers. | Scoped G6–G24 and S06-WF delivered. [ADR-0004](decisions/ADR-0004-tool-trust-boundary.md) clarifies the trusted tool boundary. G25 LLM connection and model-selection verification is pending. Live provider checks remain last. Release acceptance remains open. | [Plan](planning/S06-integration-acceptance.md) · [Review](verification/reviews/S06.md) |

Current evidence is Linux-only; WSL 2 verification is pending. Native Windows
and macOS are deferred, not removed from the
[platform commitment](../spec/scope.md#supported-platforms-and-prerequisites).
Live AI verification comes last. Private flows are not migrated.
