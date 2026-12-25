# Q3 Studio v2.0.0 verification inventory

Target Linux and WSL 2. This review covers the [acceptance clauses](../../spec/conformance.md)
and identifies the related tests. A clause can require several independent
assertions. Links point to the first and last bullet in each group. Read the
intervening bullets too. The specification is authoritative for exact behavior.
Where a group has a semantic acceptance ID, use it for review references.
Find named cases in the linked test file rather than relying on shifting test lines.

## Reproduce the review

Use an isolated Linux checkout with the dependencies installed. Follow the
[verification commands](../guidelines/testing.md) and [binary checks](backend.md#standalone-and-release-checks).
Run the [chip flow](../../tests/fixtures/flows/chip/README.md) with both the test
server and the standalone application. The test uses an isolated Git repository,
local tools, a manual review and two publication commits. Failure to reject
early approval, wrong file contents or unexpected reruns fails the check.

- **Covered** means the selected checks exercise the stated outcome. It does
  not grant independent release acceptance.
- **Partial** means related checks exist but do not prove the entire group,
  including all UI, timing, topology or failure variants.
- **Live** requires the tester's accounts. For each of API key, ChatGPT and
  Claude, record the candidate, connection type, Assistant outcome and STEP
  outcome. Use no credentials or raw provider responses in the report.

## Schema and authoring checks

| Contract | Evidence | Limits |
| --- | --- | --- |
| [Flow](../../spec/schemas/flow.schema.json) and [stage](../../spec/schemas/stage.schema.json) | [Preview](../../tests/api/definition-preview.test.ts), [workflow](../../tests/integration/workflow.test.ts), [fixture](../../tests/integration/fixture-flow.test.ts) | Check parameters, stage reuse, drops, overrides, qualified references, ordering and invalid graphs. The fixture uses a single stage. |
| [Step](../../spec/schemas/step.schema.json) | [Completions](../../tests/api/definition-completions.test.ts), [runtime](../../tests/integration/model-runtime.test.ts), [extensions](../../tests/integration/extension-runtime.test.ts) | Exercise transitions, model responses and extension authorization. A completion suggestion alone does not validate a definition. |
| [Settings](../../spec/schemas/config.schema.json) | [Settings](../../tests/integration/settings.test.ts), [connections](../../tests/integration/connections.test.ts) | Validate precedence, invalid edits, server propagation and credential isolation. |
| [Stage system prompt](../../spec/stage.md#system-prompt) | [Model context](../../tests/integration/model-context.test.ts), [definition changes](../../tests/integration/definition-update.test.ts) | Compare captured instructions with effective stage and step scope. |

## Acceptance clauses

### [Application](../../spec/application.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L111](../../spec/application.md#L111), [L113](../../spec/application.md#L113), [L115](../../spec/application.md#L115) | An observer cannot end a session. Rejected or failed exits preserve both clients and the running work. | [server](../../tests/integration/server.test.ts), [project-state](../../tests/integration/project-state.test.ts), [connection](../../tests/runtime/connection.test.tsx) | Covered |
| [L117](../../spec/application.md#L117) | Start the flow in the headless TUI, detach over real IPC, and reopen to the same running DV, waiting Lint ticket, and active simulator call. Read the bounded simulator log only when opened. | [shell: detach and reopen](../../tests/runtime/shell.test.tsx#L7343), [background](../../tests/integration/background.test.ts), [server](../../tests/integration/server.test.ts) | Covered |
| [L120](../../spec/application.md#L120) | Answer the exact Lint question in the reopened headless TUI over real IPC. Lint resumes the same invocation with the answer; DV keeps the same simulator process and call. The model replies are injected offline. | [shell: answer while DV runs](../../tests/runtime/shell.test.tsx#L7567), [ticket-service](../../tests/integration/ticket-service.test.ts), [ticket-transport](../../tests/integration/ticket-transport.test.ts) | Covered |
| [L121](../../spec/application.md#L121) | Concurrent starts produce one execution. | [scheduler](../../tests/integration/scheduler.test.ts), [execution-store](../../tests/integration/execution-store.test.ts) | Covered |
| [L123](../../spec/application.md#L123) | Stale approvals leave the latest result unchanged. | [assistant-actor](../../tests/integration/assistant-actor.test.ts), [result-store](../../tests/integration/result-store.test.ts) | Covered |
| [L125](../../spec/application.md#L125), [L127](../../spec/application.md#L127), [L129](../../spec/application.md#L129) | Over real IPC, the opening headless TUI reflects DV completion across an in-flight snapshot. After SSE interruption it refreshes state and resumes the already selected log at its last cursor without restarting the simulator. Quit and reopen preserve the session, override, and cost; End Session starts a fresh session on the next open, retaining project settings and costs. The cost fixture uses an injected offline model reply. | [execution: startup race](../../tests/runtime/execution.test.tsx#L493), [execution: SSE reconnect](../../tests/runtime/execution.test.tsx#L2887), [shell: session lifecycle](../../tests/runtime/shell.test.tsx#L3529), [listeners](../../tests/integration/listeners.test.ts), [background](../../tests/integration/background.test.ts), [connection](../../tests/runtime/connection.test.tsx), [execution](../../tests/runtime/execution.test.tsx) | Covered |

### Artifacts

See [Artifacts acceptance](../../spec/artifacts.md#acceptance).

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L99](../../spec/artifacts.md#L99), [L101](../../spec/artifacts.md#L101), [L103](../../spec/artifacts.md#L103) | Tracked content or membership changes invalidate readers; unchanged files and bytes keep the fingerprint. Disabling invalidation preserves the producer dependency and the current result. After Format's ordered `modifies` write, Generate and Format stay current while the earlier Lint result becomes stale. | [“captures the sorted union minus excludes with stable immutable SHA-256 evidence”](../../tests/integration/evidence.test.ts), [“publication reruns only the reused reader with changed tracked inputs” (normal and recovered), and “Format keeps itself and the generated RTL creator current but stales the earlier Lint result”](../../tests/integration/tool-runtime.test.ts) | Covered |
| [L105](../../spec/artifacts.md#L105) | Detect overlapping normalized write claims. | [artifact-claims](../../tests/integration/artifact-claims.test.ts), [definition-preview](../../tests/api/definition-preview.test.ts) | Covered |
| [L107](../../spec/artifacts.md#L107), [L110](../../spec/artifacts.md#L110) | A missing report leaves the failed netlist and log inspectable and blocks readers; a fresh Execute can release a validated replacement. A separate interrupted-tool retry overwrites partial bytes in the same worktree, rejects a mismatched report, and requires approval before release. Same-worktree retry after terminal failure is unverified. A missing required input blocks dispatch while the producer's approved history remains inspectable. | [“synthesis without a report retains failed evidence; a fresh Execute releases only validated netlist bytes”, “interrupted synthesis retries in the same worktree” (matching and mismatched reports), and “a missing required input blocks dispatch without removing approved producer history”](../../tests/integration/tool-runtime.test.ts) | Partial |
| [L112](../../spec/artifacts.md#L112) | With the STEP version unchanged, changing one instance's effective FLOW parameter prompts only for that instance over local IPC. The rerun uses the new value with an injected offline model reply; the unchanged sibling retains its approved run. | [parameter update and instance reuse](../../tests/integration/definition-update.test.ts#L127) | Covered |

### [Assistant](../../spec/assistant.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L192](../../spec/assistant.md#L192) | A private explanation leaves the ticket unchanged. After a separate confirmation, the relay is posted as the Assistant and RTL replies to the Assistant in the same thread without seeing the private exchange. | [private UART explanation](../../tests/runtime/shell.test.tsx#L8941), [private explanation and confirmed RTL relay](../../tests/integration/assistant-runtime.test.ts#L1507) | Covered |
| [L195](../../spec/assistant.md#L195) | Assistant Execute to Lint matches the headless TUI Execute dialog's scope, prerequisites and gates. Local IPC also verifies that a prerequisite gate holds Lint, unrelated work stays out of scope, and a detached HEAD blocks execution. | [UART Execute dialog parity](../../tests/runtime/shell.test.tsx#L9070), [scoped Execute and prerequisite gate](../../tests/integration/assistant-runtime.test.ts#L858) | Covered |
| [L197](../../spec/assistant.md#L197) | Validate proposed definitions and reject stale edits. | [assistant-runtime](../../tests/integration/assistant-runtime.test.ts), [assistant-context](../../tests/integration/assistant-context.test.ts), [assistant-transport](../../tests/integration/assistant-transport.test.ts) | Covered |
| [L200](../../spec/assistant.md#L200), [L203](../../spec/assistant.md#L203), [L206](../../spec/assistant.md#L206) | Compare exact authorized DV and Lint reports and refuse unrelated files. Confirmed Lint feedback blocks approval without dispatch; a separately confirmed RTL mention receives scoped feedback and evidence for read-only discussion, not repair. Navigating to DV retains the submitted Lint worktree and revision; a later Settings turn binds the selected setting and layer. After switching flows and reopening the local project server and SQLite state, the headless TUI resumes the same Assistant session with the earlier turn's binding intact and uses the newly selected flow for the next turn. `/new` starts an empty conversation, and History restores the earlier one. Model replies are injected offline. | [exact report comparison](../../tests/integration/assistant-runtime.test.ts#L1752), [scoped RTL discussion](../../tests/integration/assistant-runtime.test.ts#L1980), [Lint and Settings bindings](../../tests/runtime/shell.test.tsx#L9228), [flow switch, full project reopen and History](../../tests/runtime/shell.test.tsx#L9439) | Covered |
| [L209](../../spec/assistant.md#L209) | `/model` changes the effective model on a subsequent call in the same conversation. Changing the model retains submitted history, and `/new` uses the configured default on its next call while the previous conversation remains available. Calls use injected offline replies. | [effective model and history through the shell](../../tests/runtime/shell.test.tsx#L2795), [submitted turn across model change](../../tests/integration/assistant-runtime.test.ts#L604) | Covered |
| [L211](../../spec/assistant.md#L211), [L214](../../spec/assistant.md#L214), [L217](../../spec/assistant.md#L217) | A selected Lint assessment does not approve; ambiguous approval asks the user to choose, and explicit confirmation approves only the exact result revision. Passing checks do not themselves approve an `auto` result; the Assistant must decide. An eligible `unattended` DV question records the Assistant as the author in its shared ticket. A failed delegated decision leaves the result waiting while independent work completes; the user can defer, review the exact result and approve as the recorded user actor. | [assessment, clarification and exact approval](../../tests/integration/assistant-runtime.test.ts#L1220), [auto decision](../../tests/integration/assistant-runtime.test.ts#L1112), [auto Lint decision with passing checks](../../tests/integration/assistant-delegation.test.ts#L242), [unattended DV answer](../../tests/integration/assistant-delegation.test.ts#L418), [failure and exact user fallback](../../tests/integration/assistant-delegation.test.ts#L662), [headless defer and review](../../tests/runtime/execution.test.tsx#L792) | Covered |
| [L219](../../spec/assistant.md#L219) | Separate changes at different settings scopes. | [assistant-runtime](../../tests/integration/assistant-runtime.test.ts) | Covered |

### [Cli](../../spec/cli.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L18](../../spec/cli.md#L18), [L20](../../spec/cli.md#L20) | The standalone binary shows help with no arguments and reports a missing project with exit status 1 within the timeout. In isolated, automated Linux PTYs, `--open-tui` from `rtl/` discovers the enclosing project without creating a local marker. Then `init .` initializes `rtl/` itself, preserves its `.gitignore` sentinel, adds the required ignore entries, and leaves the parent's `.gitignore` and chip definitions unchanged. | [help and missing project](../../scripts/check-release.sh#L22), [enclosing discovery](../../scripts/check-release.sh#L45), [nested initialization](../../scripts/check-release.sh#L80) | Covered |

### [Configuration](../../spec/configuration.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L104](../../spec/configuration.md#L104), [L108](../../spec/configuration.md#L108), [L110](../../spec/configuration.md#L110) | Respect inheritance, per-field precedence and diagnostics. Preserve drafts across external changes. | [settings](../../tests/integration/settings.test.ts), [shell](../../tests/runtime/shell.test.tsx) | Covered |
| [L112](../../spec/configuration.md#L112) | Enforce capacity across worktrees. | [scheduler](../../tests/integration/scheduler.test.ts), [settings](../../tests/integration/settings.test.ts) | Covered |
| [L114](../../spec/configuration.md#L114) | Over local IPC on Linux, two local Git sites provide the same STEP name with distinct addon bytes. Each flow resolves its site alias and runs only the `addons.ts` beside that STEP after trust is granted for its exact source and revision. Missing or untrusted code blocks the affected step without loading or falling back to another addon. A site update that changes the addon requires renewed trust before the new code runs. | [site addon resolution and revision trust](../../tests/integration/extension-runtime.test.ts#L505) | Covered |

### [Engine](../../spec/engine.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| ENGINE-PARALLEL-HANDBACK · [L380](../../spec/engine.md#L380), [L382](../../spec/engine.md#L382) | Ready DV and Lint checks fork from the same unpublished RTL commit, then verify their own repairs in separate worktrees. Distinct RTL runs share a logical STEP session with serialized turns and worktree-scoped evidence. | [model-runtime](../../tests/integration/model-runtime.test.ts): “ready DV and Lint readers fork from the same approved RTL commit before target publication” and “Lint can start its own RTL repair while DV verifies the earlier handback”; [model-context](../../tests/integration/model-context.test.ts): scoped history and outbound replay. | Covered |
| ENGINE-TICKET-CONTINUATION-QUEUE · [L385](../../spec/engine.md#L385), [L389](../../spec/engine.md#L389), [L392](../../spec/engine.md#L392) | Bind the Lint assignment and resumed repair to the correct evidence, answer and checkpoint. Process tickets serially while independent work continues; after an active tool, eligible tickets run FIFO before ordinary work and a waiting answer yields. | [model-runtime](../../tests/integration/model-runtime.test.ts): “Lint can start its own RTL repair while DV verifies the earlier handback” and “real RTL tool dispatches queued reports before ordinary work” (FIFO and waiting question); [model-context](../../tests/integration/model-context.test.ts): continuation provenance. | Covered |
| ENGINE-NARROWED-STEP-SESSION · [L395](../../spec/engine.md#L395), [L397](../../spec/engine.md#L397), [L400](../../spec/engine.md#L400) | Separate journeys verify a lint-only task resuming after a wider ticket pass and a downstream repair coordinator invoking a narrower task. The nested invocation during the ordinary task's wait is not established. | [model-runtime](../../tests/integration/model-runtime.test.ts): “narrowed STEP session restores a waiting task after a wider ticket pass” and “Lint can start its own RTL repair while DV verifies the earlier handback” (narrowed STEP session during repair); [model-context](../../tests/integration/model-context.test.ts) | Partial |
| ENGINE-WORK-COMMITS-TARGET · [L404](../../spec/engine.md#L404), [L406](../../spec/engine.md#L406) | Retain step-scoped commits across stages in the same worktree until the Work goal is accepted, and preserve failed partial files. Keep the captured target and leave stale netlist integration pending despite disjoint paths. Later publication after refreshed netlist evidence is not shown. | [merge-flow](../../tests/integration/merge-flow.test.ts): “same-work cross-stage acceptance keeps scoped commits unpublished until the goal” and “an approved disjoint netlist stays pending when the captured target has newer RTL”; [git-target](../../tests/integration/git-target.test.ts), [merge-state](../../tests/integration/merge-state.test.ts), [worktrees](../../tests/integration/worktrees.test.ts) | Partial |
| ENGINE-COMPETING-MERGES-READER-FRESHNESS · [L409](../../spec/engine.md#L409), [L413](../../spec/engine.md#L413), [L415](../../spec/engine.md#L415) | Merge-current and wait decisions respect manual approvals and conflicting target drafts. Normal publication reruns changed readers and reuses unchanged readers. Dependent publication is shown only for an already-dispatched run; new dependent dispatch is not shown. | [model-runtime](../../tests/integration/model-runtime.test.ts), [tool-runtime](../../tests/integration/tool-runtime.test.ts); named cases in the [S06 review](reviews/S06.md#competing-merges-and-reader-freshness) | Partial |
| [L418](../../spec/engine.md#L418) | Import only the selected edits and retain the original draft. | [manual](../../tests/integration/manual.test.ts), [manual-transport](../../tests/integration/manual-transport.test.ts) | Covered |
| [L421](../../spec/engine.md#L421), [L423](../../spec/engine.md#L423) | Scope and force determine prerequisites, reuse and completion. | [plan](../../tests/integration/plan.test.ts), [previews](../../tests/integration/previews.test.ts), [scheduler](../../tests/integration/scheduler.test.ts) | Covered |
| ENGINE-FEEDBACK-REPAIR-AFFECTED-RUNS · [L425–427](../../spec/engine.md#L425) | Agreed repair starts in a free slot after completion or reuses an active execution. Stop retains checkpoints; keep-running withholds stale results from merging. An independent invocation reaches review in both cases and publishes only through its own gate. | [tool-runtime](../../tests/integration/tool-runtime.test.ts): “discussion repair, verification and gate remain separate” (merged true and false), and “downstream repair stop never merges stale input” / “downstream repair keep_running never merges stale input” | Covered |
| [L428](../../spec/engine.md#L428), [L431](../../spec/engine.md#L431) | Pause preserves invocations. A changed effective definition or setting invalidates Resume. | [scheduler](../../tests/integration/scheduler.test.ts), [settings](../../tests/integration/settings.test.ts), [sites](../../tests/integration/sites.test.ts) | Covered |

### [Flow](../../spec/flow.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L222](../../spec/flow.md#L222), [L224](../../spec/flow.md#L224), [L225](../../spec/flow.md#L225) | Resolve repeated stages, conditional exclusions and qualified dependencies. | [definition-preview](../../tests/api/definition-preview.test.ts), [workflow](../../tests/integration/workflow.test.ts) | Covered |
| [L227](../../spec/flow.md#L227), [L231](../../spec/flow.md#L231) | Partial substitution preserves the supplied files and produces the remaining report. A required mixed writer fails resolution with the step, invocation, and supplied artifact named; a dynamically selected unsafe branch blocks before its tool runs. Missing required check evidence withholds the supplied output from dependent steps, including cached descendants. Local IPC tests exercise built-in and extension paths; model controls use injected offline replies. | [definition-preview: mixed writes](../../tests/api/definition-preview.test.ts#L465), [tool-runtime: selected branch](../../tests/integration/tool-runtime.test.ts#L85), [tool-runtime: publication and missing check](../../tests/integration/tool-runtime.test.ts#L305), [tool-runtime: cached descendants](../../tests/integration/tool-runtime.test.ts#L1169), [extension-runtime: supplied validation](../../tests/integration/extension-runtime.test.ts#L192), [model-runtime: read-only validation](../../tests/integration/model-runtime.test.ts#L149), [workflow](../../tests/integration/workflow.test.ts), [plan](../../tests/integration/plan.test.ts), [artifact-claims](../../tests/integration/artifact-claims.test.ts) | Covered |

### [Interactions](../../spec/interactions.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| INTERACTIONS-MENTIONS-REPLY-QUEUE · [L106](../../spec/interactions.md#L106), [L109](../../spec/interactions.md#L109) | Route User → RTL → Assistant → User in the same thread. Plain `@User` does not queue a reply; a direct question does. Mentioning a finished step produces a discussion reply without restarting its invocation or changing outputs. | [S06 named IPC and headless cases](reviews/S06.md#group-chat-mentions-and-authorized-answers) | Covered |
| INTERACTIONS-FILTERED-REVIEW-GATE · [L111](../../spec/interactions.md#L111), [L113](../../spec/interactions.md#L113) | Filtered Approve All confirms pending items across two artifacts, including unloaded output content. A blocking discussion holds the gate with zero pending items. Accepting an explanation clears only the blocker; explicit Approve Step remains separate. | [S06 named IPC and headless cases](reviews/S06.md#filtered-item-confirmation-and-gate-approval) | Covered |
| INTERACTIONS-ORIGINAL-TICKET-WORKTREE-AUTHORSHIP · [L116](../../spec/interactions.md#L116), [L119](../../spec/interactions.md#L119) | The shared feed opens the original ticket; mentions preserve DV worktree context without starting repair. An authorized Assistant answer keeps its author and authorization. A default checkout and deliberate override do not demonstrate an unresolved mention that requires a choice. | [S06 named IPC and headless cases](reviews/S06.md#group-chat-mentions-and-authorized-answers) | Partial |
| INTERACTIONS-REVISED-ITEM-CONFIRMATIONS · [L121](../../spec/interactions.md#L121) | Editing one of twelve requirements retains eleven exact confirmations. Manual approval waits for review of the changed item and fresh approval of the revised result; a fresh auto decision can approve while that item stays unreviewed. | [S06 named IPC cases](reviews/S06.md#filtered-item-confirmation-and-gate-approval) | Covered |

### [Llm](../../spec/llm.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L218](../../spec/llm.md#L218), [L221](../../spec/llm.md#L221) | Keep actor context and model identity separate. | [model-context](../../tests/integration/model-context.test.ts), [model-runtime](../../tests/integration/model-runtime.test.ts), [assistant-runtime](../../tests/integration/assistant-runtime.test.ts) | Partial |
| [L222](../../spec/llm.md#L222) | Run both an Assistant turn and a STEP invocation with each required credential type. | Live accounts | Live |
| [L224](../../spec/llm.md#L224), [L228](../../spec/llm.md#L228), [L230](../../spec/llm.md#L230), [L231](../../spec/llm.md#L231), [L233](../../spec/llm.md#L233) | Preserve model precedence, destination, credential isolation and nested IDs. | [connections](../../tests/integration/connections.test.ts), [opencode-hosts](../../tests/integration/opencode-hosts.test.ts), [opencode-model](../../tests/integration/opencode-model.test.ts), [model-runtime](../../tests/integration/model-runtime.test.ts) | Partial |
| [L235](../../spec/llm.md#L235) | A tool-only flow completes without a model account. | [fixture-flow](../../tests/integration/fixture-flow.test.ts) | Covered |
| [L238](../../spec/llm.md#L238), [L240](../../spec/llm.md#L240) | Reuse only compatible context and respect model changes. | [model-runtime](../../tests/integration/model-runtime.test.ts), [settings](../../tests/integration/settings.test.ts) | Partial |
| [L242](../../spec/llm.md#L242), [L245](../../spec/llm.md#L245), [L248](../../spec/llm.md#L248), [L252](../../spec/llm.md#L252), [L254](../../spec/llm.md#L254), [L257](../../spec/llm.md#L257), [L260](../../spec/llm.md#L260) | Distinguish retry, authentication, quota, Pause and uncertain delivery without replay. | [model-runtime](../../tests/integration/model-runtime.test.ts), [assistant-runtime](../../tests/integration/assistant-runtime.test.ts), [subscriptions](../../tests/integration/subscriptions.test.ts) | Partial |
| [L263](../../spec/llm.md#L263), [L265](../../spec/llm.md#L265) | Attribute charges to connections. Keep reported, estimated and unknown charges distinct. | [usage](../../tests/integration/usage.test.ts), [opencode-model](../../tests/integration/opencode-model.test.ts), [usage-transport](../../tests/integration/usage-transport.test.ts) | Partial |
| [L270](../../spec/llm.md#L270), [L273](../../spec/llm.md#L273), [L275](../../spec/llm.md#L275) | Enforce execution and Assistant budgets and avoid double charging delegated calls. | [usage](../../tests/integration/usage.test.ts), [model-runtime](../../tests/integration/model-runtime.test.ts), [assistant-runtime](../../tests/integration/assistant-runtime.test.ts) | Partial |

### [Scope](../../spec/scope.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L52](../../spec/scope.md#L52) | Author and reopen all three definition kinds. | [workflow](../../tests/integration/workflow.test.ts), [shell](../../tests/runtime/shell.test.tsx) | Covered |
| [L53](../../spec/scope.md#L53), [L54](../../spec/scope.md#L54) | Apply the same validation to local and third-party definitions. | [workflow](../../tests/integration/workflow.test.ts), [sites](../../tests/integration/sites.test.ts), [fixture-flow](../../tests/integration/fixture-flow.test.ts) | Partial |
| [L56](../../spec/scope.md#L56) | Use declared outputs and checks as the success criteria. | [fixture-flow](../../tests/integration/fixture-flow.test.ts) | Covered |

### [Step](../../spec/step.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L465](../../spec/step.md#L465), [L467](../../spec/step.md#L467), [L470](../../spec/step.md#L470) | Preserve invocation identity, declared access and resolved artifact parameters. | [extension-runtime](../../tests/integration/extension-runtime.test.ts), [model-context](../../tests/integration/model-context.test.ts), [workflow](../../tests/integration/workflow.test.ts) | Partial |
| [L472](../../spec/step.md#L472), [L474](../../spec/step.md#L474) | Evaluate recorded checks using the intended invocation. | [extension-checks](../../tests/integration/extension-checks.test.ts), [tool-runtime](../../tests/integration/tool-runtime.test.ts) | Partial |
| [L477](../../spec/step.md#L477), [L480](../../spec/step.md#L480) | Expose only the declared resources and allowed reads. | [model-context](../../tests/integration/model-context.test.ts), [extension-access](../../tests/integration/extension-access.test.ts) | Partial |
| [L483](../../spec/step.md#L483), [L485](../../spec/step.md#L485), [L488](../../spec/step.md#L488), [L492](../../spec/step.md#L492) | Apply branching, loop limits and response validation. | [model-runtime](../../tests/integration/model-runtime.test.ts), [loop-limit](../../tests/integration/loop-limit.test.ts), [extension-runtime](../../tests/integration/extension-runtime.test.ts) | Covered |

### [Tickets](../../spec/tickets.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| TICKETS-UNATTENDED-DISCUSSION-LIMITS · [L226](../../spec/tickets.md#L226), [L229](../../spec/tickets.md#L229) | Step and Assistant replies exhaust the two-turn allowance; a further mention waits for user direction. A direct Assistant question to User remains open even under `unattended`, independently of result delegation. | [S06 named IPC cases](reviews/S06.md#ticket-limits-feedback-anchors-and-continuation) | Covered |
| TICKETS-FEEDBACK-ANCHORS-AND-CONTINUATION · [L231](../../spec/tickets.md#L231), [L233](../../spec/tickets.md#L233), [L236](../../spec/tickets.md#L236) | Nonblocking selected-line Request Changes closes without a repair. Blocking table-row Discuss retains the original item and revision in the same thread through repair and verification. An unplanned STEP question waits for a recorded answer and resumes the exact active assignment. | [S06 named IPC and headless cases](reviews/S06.md#ticket-limits-feedback-anchors-and-continuation) | Covered |
| TICKETS-ROUTING-AND-SHARED-ANSWERS · [L239](../../spec/tickets.md#L239), [L241](../../spec/tickets.md#L241), [L243](../../spec/tickets.md#L243), [L245](../../spec/tickets.md#L245) | Return routing errors to the requester. Group Chat selects the intended revision, reviews a stale selection before recording, and shows a late reply without changing the closed decision. One shared answer applies independently across distinct worktrees. | [S06 named IPC and headless cases](reviews/S06.md#question-routing-and-shared-answers) | Covered |
| TICKETS-DELEGATED-ANSWER-FALLBACK · [L248–250](../../spec/tickets.md#L248) | Record in-scope unattended answers as Assistant. Insufficient grants, an out-of-scope cross-STEP asker and `auto` leave the user-facing question for User. Answering does not approve the result gate. | [S06 named IPC cases](reviews/S06.md#delegated-answer-authorship-and-fallback) | Covered |
| [L251](../../spec/tickets.md#L251), [L254](../../spec/tickets.md#L254), [L257](../../spec/tickets.md#L257) | Repair only authorized artifacts and reopen failed verification. | [repair](../../tests/integration/repair.test.ts), [model-runtime](../../tests/integration/model-runtime.test.ts) | Covered |
| TICKETS-LIMITS-HANDOVER-REQUEUE · [L258](../../spec/tickets.md#L258), [L260](../../spec/tickets.md#L260), [L263](../../spec/tickets.md#L263) | Both unattended limits escalate while independent work progresses. Selecting a prior commit for verification and resuming preserves counters and worktree. A verified Lint handover completes; a rejected resolution preserves its reason and history as the same ticket reenters the receiving step's queue. | [S06 named IPC cases](reviews/S06.md#ticket-limits-handover-and-requeue) | Covered |

### [Tools](../../spec/tools.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L248](../../spec/tools.md#L248), [L250](../../spec/tools.md#L250), [L252](../../spec/tools.md#L252) | Resolve templates and list arguments or reject missing and incompatible values. | [tool-command](../../tests/integration/tool-command.test.ts), [tool-runtime](../../tests/integration/tool-runtime.test.ts) | Covered |
| TOOLS-PRE-EXECUTION-CHECKS · [L254](../../spec/tools.md#L254), [L257](../../spec/tools.md#L257) | Flow selection shows missing and unchecked bindings. Check tools shows a ready simulator and failed sibling setup with their affected steps, without starting any flow tasks. | [S06 named IPC and headless cases](reviews/S06.md#tool-readiness-and-worktree-isolation) | Covered |
| TOOLS-ENVIRONMENT-AND-CALL-DIRECTORIES · [L261](../../spec/tools.md#L261), [L263](../../spec/tools.md#L263), [L265](../../spec/tools.md#L265) | Tool environment values override setup without leaking to siblings. Same-step calls isolate default directories and map reports explicitly into the worktree. `cwd: .` uses that worktree; an outside directory blocks launch. | [S06 named IPC cases](reviews/S06.md#tool-readiness-and-worktree-isolation) | Covered |
| [L267](../../spec/tools.md#L267), [L270](../../spec/tools.md#L270), [L272](../../spec/tools.md#L272), [L274](../../spec/tools.md#L274) | Preserve evidence and distinguish interrupted, long-running and concurrent calls. | [tool-recovery](../../tests/integration/tool-recovery.test.ts), [tool-process](../../tests/integration/tool-process.test.ts), [tool-store](../../tests/integration/tool-store.test.ts) | Covered |
| TOOLS-FAILED-OUTPUTS-AND-LINT-EVIDENCE · [L276](../../spec/tools.md#L276), [L279](../../spec/tools.md#L279), [L282](../../spec/tools.md#L282), [L284](../../spec/tools.md#L284) | Failed partials stay inspectable and unusable, without approval or dependent dispatch. Successful lint checks distinguish trusted STEP-local parser output from missing evidence, and JSON checks remain independent. STEP analysis receives successful call metadata and authorized report and closed-log references; bounded reads and replay recheck scope. | [G20 failed output and parser cases](reviews/S06.md#failed-tool-evidence-and-step-local-lint-checks), [G20b scoped STEP evidence](reviews/S06.md#scoped-step-model-evidence) | Covered |
| TOOLS-INTERRUPT-RETRY-AND-PROCESS-STATUS · [L287](../../spec/tools.md#L287), [L290](../../spec/tools.md#L290) | Interrupt the intended call without stopping independent work. Preserve its log and partial files and require explicit Retry to start a linked call in the same worktree. Display a supplied wait reason and its time, and distinguish unavailable I/O from measured zero. This verifies process status, not license detection or a reporting protocol. | [S06 named IPC, process sampling and headless cases](reviews/S06.md#tool-interruption-retry-and-process-status) | Covered |

### [Tui](../../spec/tui.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [File menu](../../spec/tui.md#file-menu) | Create only at a new root, discover existing projects, and protect drafts and the current attachment on failure. | [project](../../tests/integration/project.test.ts), [shell](../../tests/runtime/shell.test.tsx) | Partial |
| [L564](../../spec/tui.md#L564), [L566](../../spec/tui.md#L566) | Cancel exit safely and preserve read-only access. | [connection](../../tests/runtime/connection.test.tsx), [shell](../../tests/runtime/shell.test.tsx), [standalone checks](../../scripts/check-release.sh) | Partial |
| [L568](../../spec/tui.md#L568), [L570](../../spec/tui.md#L570), [L572](../../spec/tui.md#L572) | Retain invalid drafts and support palette and selector navigation. | [shell](../../tests/runtime/shell.test.tsx) | Covered |
| [L574](../../spec/tui.md#L574), [L577](../../spec/tui.md#L577), [L579](../../spec/tui.md#L579), [L581](../../spec/tui.md#L581) | Show correct cost, menus, project path, focus and complete key hints. | [shell](../../tests/runtime/shell.test.tsx), [usage-transport](../../tests/integration/usage-transport.test.ts) | Partial |
| [L583](../../spec/tui.md#L583), [L588](../../spec/tui.md#L588) | Open the home prompt or execution as appropriate. | [home](../../tests/runtime/home.test.tsx), [shell](../../tests/runtime/shell.test.tsx) | Partial |
| [L590](../../spec/tui.md#L590), [L592](../../spec/tui.md#L592), [L594](../../spec/tui.md#L594), [L596](../../spec/tui.md#L596), [L598](../../spec/tui.md#L598) | Preserve inspection and navigation across tabs, item pages and live updates. | [execution](../../tests/runtime/execution.test.tsx), [shell](../../tests/runtime/shell.test.tsx) | Partial |
| [L601](../../spec/tui.md#L601), [L603](../../spec/tui.md#L603) | Open the target log and diagnose untrusted tools. | [execution](../../tests/runtime/execution.test.tsx), [problems](../../tests/runtime/problems.test.tsx) | Partial |
| [L606](../../spec/tui.md#L606), [L609](../../spec/tui.md#L609) | Keep the diagram, selected definition and draft diagnostics synchronized. | [shell](../../tests/runtime/shell.test.tsx), [definition-completions](../../tests/api/definition-completions.test.ts) | Partial |
| [L611](../../spec/tui.md#L611), [L614](../../spec/tui.md#L614) | Route Group Chat replies and pending user action. | [shell](../../tests/runtime/shell.test.tsx), [ticket-transport](../../tests/integration/ticket-transport.test.ts) | Partial |
| [L617](../../spec/tui.md#L617) | Show distinct process and worktree identities. | [shell](../../tests/runtime/shell.test.tsx), [tool-store](../../tests/integration/tool-store.test.ts) | Partial |
| [L620](../../spec/tui.md#L620) | Display inherited and overridden values per scope. | [shell](../../tests/runtime/shell.test.tsx), [settings](../../tests/integration/settings.test.ts) | Partial |
| [L624](../../spec/tui.md#L624), [L627](../../spec/tui.md#L627) | Retain drafts and the Assistant conversation when switching workbenches. | [home](../../tests/runtime/home.test.tsx), [shell](../../tests/runtime/shell.test.tsx) | Covered |

### [Workspace](../../spec/workspace.md#acceptance)

| Clauses | Expected outcome | Related checks | Review |
| --- | --- | --- | --- |
| [L302](../../spec/workspace.md#L302), [L303](../../spec/workspace.md#L303) | Duplicate read-only definitions and prevent deleting referenced entries. | [workflow](../../tests/integration/workflow.test.ts), [sites](../../tests/integration/sites.test.ts) | Covered |
| [L306](../../spec/workspace.md#L306), [L307](../../spec/workspace.md#L307), [L309](../../spec/workspace.md#L309), [L311](../../spec/workspace.md#L311) | Discover the correct root, exclude user home and preserve ignore rules. | [project](../../tests/integration/project.test.ts), [standalone checks](../../scripts/check-release.sh) | Covered |
| [L313](../../spec/workspace.md#L313), [L314](../../spec/workspace.md#L314), [L316](../../spec/workspace.md#L316), [L318](../../spec/workspace.md#L318), [L321](../../spec/workspace.md#L321) | Resolve scoped definitions and bundled files. Restore the exact pin and preserve aliases. | [sites](../../tests/integration/sites.test.ts), [definition-resources](../../tests/integration/definition-resources.test.ts), [workflow](../../tests/integration/workflow.test.ts) | Partial |
| [L322](../../spec/workspace.md#L322), [L324](../../spec/workspace.md#L324), [L327](../../spec/workspace.md#L327) | Keep invalid entries inspectable and histories separate during switches. | [workflow](../../tests/integration/workflow.test.ts), [scheduler](../../tests/integration/scheduler.test.ts), [shell](../../tests/runtime/shell.test.tsx) | Partial |
| [L329](../../spec/workspace.md#L329), [L333](../../spec/workspace.md#L333), [L335](../../spec/workspace.md#L335) | Recover recorded work without replay and clean up only safe worktrees. | [tool-recovery](../../tests/integration/tool-recovery.test.ts), [acceptance](../../tests/integration/acceptance.test.ts), [cleanup](../../tests/integration/cleanup.test.ts), [merge-state](../../tests/integration/merge-state.test.ts) | Partial |
| [L337](../../spec/workspace.md#L337) | Compare effective changes with the prior recorded definition. | [definition-update](../../tests/integration/definition-update.test.ts), [definition-resources](../../tests/integration/definition-resources.test.ts), [sites](../../tests/integration/sites.test.ts) | Covered |

## Release decision

Record the exact candidate revision and rerun the affected cases after every
change. Before release, split compound clauses into their individual positive,
rejection and recovery cases. Confirm the normative requirements outside the
Acceptance sections too. A passing suite or a link to a test is insufficient
to mark every clause accepted. Live verification and any partial rows remain
open. The platform rollout beyond Linux and WSL 2 is tracked separately.
