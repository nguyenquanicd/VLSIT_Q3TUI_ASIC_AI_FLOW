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
| S06 | Verify packaged operation and reconcile remaining acceptance criteria. | Record [conformance](../spec/conformance.md) evidence by platform and explicitly retain gaps outside the accepted scope. | Closed: owner accepted Linux and live ChatGPT subscription scope; G60 delivered at `4083102`. API-key and Claude subscription inference remain unverified and nonblocking for this scope. Release acceptance remains open. | [Plan](planning/S06-integration-acceptance.md) · [Review](verification/reviews/S06.md) |
| S07 | Make the Assistant an agent that can investigate, author and act for the user. | Complete a live migration journey without asking the user to paste files, with risky actions governed by permissions and STEP isolation preserved. | Delivered at `3eba15a` in `origin/dev/v2.0.0`; packaged Linux trial covered the first STEP and its assets, not full-stage parity. Not released. | [Plan](planning/S07-assistant-agent.md) · [Review](verification/reviews/S07.md) |
| S08 | Select stages and steps in Execute. | Dependency-aware preview and partial execution without dispatching excluded work. | Delivered at `18b547d` in `origin/dev/v2.0.0`; scoped Linux source and isolated terminal evidence. Not released. | [Plan](planning/S08-selective-execution.md) · [Review](verification/reviews/S08.md) |
| S09 | Scope local tests and automate Linux integration and delivery. | Verify selection, full integration coverage, tested artifacts and version-tag drafts with reviewed notes. | Scoped push passed at `a370ecc`; hosted integration and artifacts pending. | [Plan](planning/S09-verification-delivery.md) · [Review](verification/reviews/S09.md) |
| S10 | Give each STEP instance a continuous agent with assignment-specific permissions. | Verify native tools, continuity, bounded execution, model changes and controlled web access. | STEP ticket replies and investigations verified offline. Combined project server checks are in progress with injected network operations. Production web access remains disabled. | [Plan](planning/S10-step-agent.md) · [Review](verification/reviews/S10.md) |

[Post-acceptance follow-ups](planning/S06-integration-acceptance.md#outstanding-items):
S06-FB-001 delivered Flow Manager refresh and draft recovery locally at
`a2c19d1`. S06-FB-002 delivered Assistant Markdown locally at `245eacf`.
S06-FB-005 delivered subscription sign-in choices and reconnection locally
at `35c18bc`. S06-FB-002-1 delivered [Assistant Markdown readability](verification/reviews/S06.md#assistant-markdown-readability)
at `30d5f2e`. S06-FB-003 delivered user message padding at `ecd142e`.
S06-FB-004 and FB-004-1 delivered [Assistant selection](verification/reviews/S06.md#assistant-reasoning-levels)
at `7cef40d`. [S09 scoped delivery](planning/S09-verification-delivery.md#activation-checklist)
is active from `784d1ca`.
[FB-006 STEP resource paths](verification/reviews/S06.md#step-resource-paths)
delivered locally at `91387f5` and [FB-007 step branching](verification/reviews/S06.md#step-branching)
at `347b37e`. [FB-011 Assistant continuity](verification/reviews/S06.md#active-assistant-selection-changes)
verified locally at `dba21fb`. [FB-008 companion text files](verification/reviews/S06.md#companion-text-files)
delivered locally at `4d5f50c` and [FB-009 Task Details](verification/reviews/S06.md#task-details)
at `fa23284`. [FB-010 editor wrapping](verification/reviews/S06.md#editor-wrapping)
delivered locally at `0422cef` and [FB-012 Flow Manager diagrams](verification/reviews/S06.md#flow-manager-diagram-readability)
at `b67fda1`. QC accepted [FB-013 connector spacing](verification/reviews/S06.md#flow-manager-connector-spacing) locally at `184a391`.

Current evidence is Linux-only. The [WSL 2 rerun](verification/backend.md#wsl-2-handoff)
is supplementary and does not gate Linux acceptance or live checks.
Native Windows and macOS are deferred, not removed from the
[platform commitment](../spec/scope.md#supported-platforms-and-prerequisites).
Remaining live AI verification comes last. S07's scoped live trial does not
verify full-stage migration.
Private flows are not migrated.
