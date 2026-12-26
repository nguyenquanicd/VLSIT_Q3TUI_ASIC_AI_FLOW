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
| S06 | Verify packaged operation and reconcile remaining acceptance criteria. | Complete end-to-end [conformance](../spec/conformance.md), record evidence by platform and resolve or explicitly retain open blockers. | Scoped G6–G50 and S06-WF delivered. The accepted G50 audit leaves public missing-default reachability Partial; credential routing also remains Partial. G51 Linux offline diagnostics passed; frozen verification and independent review are pending. Record platform and packaged evidence separately; live provider checks remain last. Release acceptance remains open. | [Plan](planning/S06-integration-acceptance.md) · [Review](verification/reviews/S06.md) |
| S07 | Make the Assistant an agent that can investigate, author and act for the user. | Complete a live migration journey without asking the user to paste files, with risky actions governed by permissions and STEP isolation preserved. | Delivered at `3eba15a` in `origin/dev/v2.0.0`; packaged Linux trial covered the first STEP and its assets, not full-stage parity. Not released. | [Plan](planning/S07-assistant-agent.md) · [Review](verification/reviews/S07.md) |
| S08 | Select stages and steps in Execute. | Dependency-aware preview and partial execution without dispatching excluded work. | Delivered at `18b547d` in `origin/dev/v2.0.0`; scoped Linux source and isolated terminal evidence. Not released. | [Plan](planning/S08-selective-execution.md) · [Review](verification/reviews/S08.md) |

Current evidence is Linux-only; WSL 2 verification is pending. Native Windows
and macOS are deferred, not removed from the
[platform commitment](../spec/scope.md#supported-platforms-and-prerequisites).
Remaining live AI verification comes last. S07's scoped live trial does not
verify full-stage migration.
Private flows are not migrated.
