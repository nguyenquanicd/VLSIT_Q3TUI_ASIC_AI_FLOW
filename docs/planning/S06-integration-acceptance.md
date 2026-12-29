# S06 · Integration and acceptance

## Objective

Verify selected real workbench journeys and the packaged executable, then
close the remaining acceptance gaps against the specification.

## Scope

Isolated Linux builds and terminal observations, real local IPC and Git,
offline provider replies, and the packaged Linux ChatGPT subscription trial.
The owner accepted and closed S06 in that scope. Unverified provider and
platform cases remain outside that acceptance; release acceptance is open.

## Requirements

Use the [specification](../../SPEC.md), especially
[Conformance](../../spec/conformance.md), [Application](../../spec/application.md),
[Engine](../../spec/engine.md) and [Assistant](../../spec/assistant.md).
Check outcomes through the [client contract](../../src/api/client.ts), not
through test-only shortcuts. Preserve project, flow, execution, worktree,
session and revision identity.

## Dependencies

Build on S01–S05 scoped deliveries. Use the
[contract checks](../verification/backend.md#contract-checks) and the
[conformance inventory](../verification/conformance.md) to choose the next
unverified slice. A delivered slice is not a blanket dependency sign-off.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S06-A | - | DEV_BE, LEAD | Packaged Linux readiness | Isolate the executable and report baseline blockers with exact observed outcomes. | Assessment complete |
| S06-A1 | S06-A | DEV_BE | Missing-project startup | Report diagnostics and exit promptly without creating a project. | Delivered |
| S06-B | S06-A1 | DEV_UI, LEAD | Packaged chip journey | Verify trust, gates, approval, publication and reuse with an isolated fixture in a native Linux terminal. | Evidence accepted |
| S06-C | - | DEV_BE, DEV_UI | Coverage assessment | Map existing evidence and gaps without promoting partial entries by association. | Assessment complete |
| S06-D1 | - | DEV_BE | Partial substitution validation | Reject mandatory combined writes to supplied and remaining outputs without rejecting valid optional paths. | Delivered |
| S06-D2 | - | DEV_BE | Supplied outputs at runtime | Retain supplied bytes and evidence through generation and publication. | Delivered |
| S06-D3 | - | DEV_BE | Cross-stage dependency | Gate downstream readers on validation of a partially supplied output. | Delivered |
| S06-D4 | - | DEV_BE | Cached reader validation | Withhold cached readers until supplied outputs pass validation. | Delivered |
| S06-D5a | - | DEV_BE | Supplied output views | Preserve supplied output views and resolve schema checks from their declaring step. | Delivered |
| S06-D5b | - | DEV_BE | Fully supplied outputs | Run validation and gates without regenerating supplied outputs. | Delivered |
| S06-D6a | - | DEV_BE | Repairs and proposal grants | Protect supplied outputs during repair and validate grants before setup. | Delivered |
| S06-D6b | - | DEV_BE | Extension validation and replay | Preserve supplied outputs during extension validation and checkpoint replay. | Delivered |
| S06-D6c | - | DEV_BE | Optional mixed writes | Cover the selected branch and recorded result without changing protected outputs. | Delivered |
| S06-E1 | - | DEV_UI | Detach and reattach during execution | Keep the simulator running, lazily open its log and answer Lint without interrupting DV. | Delivered |
| S06-E2a | - | DEV_UI | Observer startup | Observe DV completion during the initial snapshot boundary without missing the transition. | Delivered |
| S06-E2b | S06-E2a | DEV_UI | Log restoration after SSE interruption | Continue the selected simulator log from its own cursor after reconnect. | Delivered |
| S06-E3a | - | DEV_UI | Quit versus End Session | Distinguish settings and cost recovery for detach and explicit session end. | Delivered |
| S06-F1 | - | DEV_BE | Model access to supplied outputs | Permit only explicitly scoped reads of supplied STEP outputs. | Delivered |
| S06-F2a | - | DEV_BE | Shared supplied evidence | Apply the same authorized evidence checks to reporting and investigation. | Delivered |
| S06-G1 | - | DEV_BE | Application and supplied-flow mapping | Link the verified offline cases to their exact acceptance clauses. | Delivered |
| S06-G2a | - | DEV_BE | Repeated step parameters | Isolate definition updates to the affected step instance. | Delivered |
| S06-G2b | - | DEV_BE | Modifier writes and freshness | Track downstream reader freshness across approved artifact changes. | Delivered |
| S06-G2c | - | DEV_BE | Missing required input | Block the affected work without losing the producer's history. | Delivered |
| S06-G2d | - | DEV_BE | Failed synthesis evidence | Keep failed evidence inspectable and gate fresh execution. | Delivered |
| S06-G2e | - | DEV_BE | Interrupted synthesis retry | Verify retry and report consistency on the tested fixture. | Delivered |
| S06-G2f | S06-G2a, S06-G2b, S06-G2c, S06-G2d, S06-G2e | DEV_BE | Artifact evidence mapping | Link freshness and recovery evidence without closing unresolved retry semantics. | Delivered |
| S06-G3a | - | DEV_UI, DEV_BE | Private explanation and explicit relay | Preserve shared state for private explanation; route a confirmed relay and its reply through the correct thread. | Delivered |
| S06-G3b | - | DEV_UI, DEV_BE | Execute to Lint parity | Match the direct preview's scope, prerequisites and gates; start only after confirmation. | Delivered |
| S06-G3c | - | DEV_BE | DV and Lint evidence | Compare authorized reports at the exact revisions through IPC. | Delivered |
| S06-G3d | - | DEV_BE | Blocking Lint feedback | Distinguish blocking feedback from scoped discussion with RTL. | Delivered |
| S06-G3e | - | DEV_UI | Context across navigation | Preserve a real Lint binding through Simulation navigation; bind the next turn to the selected Settings item and layer. | Delivered |
| S06-G3f | - | DEV_BE | Assessment versus approval | Require clarification or exact authorization; do not approve from assessment alone. | Delivered |
| S06-G3g | - | DEV_BE | Delegated DV answers | Verify scoped delegated answers, including refusal and fallback boundaries. | Delivered |
| S06-G3g-R | - | DEV_UI | Original worktree draft readiness | Restore the focused draft before typing; preserve the exact original run and result revision after submission. | Delivered with S06-G3g |
| S06-G3h | S06-G3a, S06-G3b, S06-G3c, S06-G3d, S06-G3e, S06-G3f, S06-G3g | DEV_BE | Assistant evidence mapping | Link verified offline journeys and leave the project reopen gap open. | Delivered |
| S06-G3i | - | DEV_UI | Full project reopen and history | Reopen on the same state, preserve the conversation across flow changes, and verify real `/new` and history selection. | Delivered |
| S06-G3j | S06-G3i | DEV_BE | Continuity evidence | Record exact offline evidence for Assistant continuity and history after reopen. | Delivered |
| S06-G4 | - | DEV_BE | Standalone CLI | Verify discovery from a subdirectory and initialization of an explicit nested project. | Delivered |
| S06-G4a | S06-G4 | DEV_BE | CLI evidence | Record standalone CLI coverage and its platform limits. | Delivered |
| S06-G5 | - | DEV_BE | Site-specific add-ons | Resolve matching names by site and trust each revision independently. | Delivered |
| S06-G5a | S06-G5 | DEV_BE | Add-on evidence | Link the scoped site resolution and trust result in the inventory. | Delivered |
| S06-DOCS | - | DEV_UI, DEV_BE, LEAD | Portable sprint records and checker | Maintain linked state, roadmap, plans and reviews; verify the sprint checker and obtain independent review. | Delivered |
| S06-G6 | - | DEV_BE | Parallel handbacks and shared STEP session | Verify [Engine lines 411–415](../../spec/engine.md#L411): parallel checks fork from unpublished RTL, handbacks operate on their own repaired revisions, and distinct RTL runs serialize turns in one STEP session with the exact worktree and evidence. | Delivered |
| S06-G6a | - | DEV_BE | Unpublished RTL fork | Under normal gates and limits, eligible siblings fork in distinct worktrees from retained RTL commit `R` before publication. Publish the parent before child approval, and check failure, disjoint target advance and durable restart controls. | Delivered |
| S06-G6b | S06-G6a | DEV_BE | Authorized handbacks in separate worktrees | Route DV and Lint handbacks to the same RTL step in their respective worktrees. Verify distinct RTL run identities, each lane's repaired bytes and input fingerprint, and run-specific approval isolation. | Delivered |
| S06-G6c | S06-G6b | DEV_BE | Shared logical RTL STEP session | Verify durable identity by project, full flow key and resolved STEP, independent of provider attempts. Serialize turns and scope history to the active work context with authorized provenance across turns and worktrees. Exclude derived content whose provenance cannot be established under a narrower scope. | Delivered |
| S06-G7 | S06-G6 | DEV_BE | Lint assignment and continuation after DV | Verify [Engine lines 416–419](../../spec/engine.md#L416): distinguish the original report revision from Lint's current input fingerprint. Bind resumed repair to the authorized answer, saved checkpoint and reusable completed tool results in its work context, excluding stale or foreign results. | Delivered |
| S06-G8 | S06-G7 | DEV_BE | Serialized ticket handling and independent progress | Verify [Engine lines 420–425](../../spec/engine.md#L420) with separate evidence for independent progress and ticket ordering. | Delivered |
| S06-G8a | - | DEV_BE | Independent progress during handbacks | Verify that independent work completes a task and starts another during each RTL handback without publishing unapproved output. | Delivered |
| S06-G8b | - | DEV_BE | Ticket ordering at tool and answer boundaries | Admit two tickets during a real tool invocation; verify they wait for completion and run FIFO before the next ordinary task, and that an earlier ticket waiting for an answer yields to later eligible work. | Delivered |
| S06-WF | - | DEV_BE, DEV_UI, LEAD | Lean development workflow and verifier | Bundle related work and allow scoped corrections before READY. Bound preflight and diagnostics, keep feature coverage in the verification manifest, and record evidence timing without changing freeze, independent review or staged regression. Preserve compact local handoffs and portable evidence. | Delivered |
| S06-G9 | S06-G8 | DEV_BE | Narrowed STEP session | Verify [Engine lines 426–434](../../spec/engine.md#L426) in separate journeys: a waiting task resumes under its narrower grants after a wider ticket pass; a downstream repair coordinator invokes a narrower task and regains its own grants on return. | Scoped delivery; grouped coverage remains Partial |
| S06-G10 | - | DEV_BE | Scoped commit and integration target | Verify [Engine lines 435–439](../../spec/engine.md#L435) for a single managed netlist commit, retained failed partials and a captured target where stale-netlist integration stays pending despite disjoint changes. | Scoped delivery; grouped coverage remains Partial |
| S06-G10a | S06-G10 | DEV_BE, DEV_UI | Same-work cross-stage commits and handbacks | Retain Work ID and checkout, commit accepted STEP deltas locally, and publish only after the Work goal and applicable checks and gates. Exercise durable recovery, failure and checkout protections, authorized handbacks and feedback stop/keep. | Scoped delivery; grouped coverage remains Partial |
| S06-G11 | - | DEV_BE | Competing work, reader freshness and merge gates | Verify [Engine lines 440–448](../../spec/engine.md#L440): merge-current and wait decisions, later publication of an already-dispatched dependent, changed-reader rerun, unchanged-reader reuse, and manual gates that preserve conflicting target edits. | Scoped delivery; grouped coverage remains Partial |
| S06-G12 | - | DEV_BE | After-execution feedback repair | Verify [Engine lines 456–458](../../spec/engine.md#L456): an agreed repair starts after the original execution ends and a slot is free. Exercise stopping affected runs with checkpoints preserved or letting them finish, while independent work progresses in both cases. | Delivered; scoped coverage recorded |
| S06-G13 | - | DEV_BE, DEV_UI | Group Chat interaction journeys | Verify [Interactions lines 106–110](../../spec/interactions.md#L106) and [116–120](../../spec/interactions.md#L116): mentions versus queued questions, original-ticket replies, assigned worktree and explicit override, and authorized Assistant answers. | Scoped delivery; [G57 records combined coverage](../verification/reviews/S06.md#assigned-and-defensive-step-mention-acceptance) |
| S06-G14 | - | DEV_BE, DEV_UI | Item confirmation and gate approval | Verify [Interactions lines 111–115](../../spec/interactions.md#L111) and [121–123](../../spec/interactions.md#L121): filtered bulk approval across artifacts, accepting a blocking explanation without approving the gate, and retained confirmations and revised-item status under manual and auto gates. | Delivered; scoped coverage recorded |
| S06-G15 | - | DEV_BE, DEV_UI | Ticket limits, feedback anchors and continuation | Verify [Tickets lines 226–238](../../spec/tickets.md#L226): unattended turn limits and open questions, nonblocking selected-line feedback without repair, blocking table-row discussion through repair and verification, and an unplanned STEP question that resumes the active assignment. | Delivered; scoped coverage recorded |
| S06-G16 | - | DEV_BE, DEV_UI | Question routing and shared answers | Verify [Tickets lines 239–247](../../spec/tickets.md#L239): routing errors, choosing the intended question across revisions, one answer with independent application, and review of a stale selection with visible replies that do not alter closed decisions. | Delivered; scoped coverage recorded |
| S06-G17 | - | DEV_BE, DEV_UI | Delegated answer authorship and fallback | Verify [Tickets lines 248–250](../../spec/tickets.md#L248): in-scope unattended answers name Assistant, out-of-scope blocking questions wait for User, and auto user-facing questions route to User. | Delivered; scoped coverage recorded |
| S06-G18 | - | DEV_BE, DEV_UI | Ticket limits, requeue and history | Verify [Tickets lines 258–265](../../spec/tickets.md#L258): escalation at either limit, preservation of counters and worktree when selecting a prior commit and resuming, independent progress, and original-thread verification or rejection followed by another handling pass. | Delivered; scoped coverage recorded |
| S06-G19 | - | DEV_BE, DEV_UI | Pre-execution tool checks and worktree isolation | Verify [Tools lines 254–266](../../spec/tools.md#L254): missing and unchecked bindings before Execute, success or failure of setup checks without dispatch, environment precedence, per-call directories with explicit output mapping, and refusal of paths outside the assigned worktree. | Delivered; scoped coverage recorded |
| S06-G20 | - | DEV_BE, DEV_UI | Failed tool evidence and lint checks | Verify [Tools lines 276–283](../../spec/tools.md#L276): inspect unusable failed partials without dispatching dependents, distinguish successful findings from failure, check STEP-local parser output versus absence, and evaluate JSON independently. | Scoped delivery; grouped coverage remains Partial |
| S06-G20b | S06-G20 | DEV_BE, DEV_UI | Scoped STEP model evidence | Verify [Tools lines 284–286](../../spec/tools.md#L284): supply the call reference, exit code, available counts and authorized report and log references; allow detailed log reads only within scope. | Delivered; combined Tools coverage recorded |
| S06-G21 | - | DEV_BE, DEV_UI | Tool interruption, retry and process status | Verify [Tools lines 287–291](../../spec/tools.md#L287): interrupt one worktree while another progresses, retain its log and partials until explicit Retry creates a linked call in the same checkout, and show wait reason and time with unavailable versus measured-zero I/O. | Delivered; process status only, not license detection or reporting |
| S06-G22 | - | DEV_BE, DEV_UI | STEP invocation, diagnostics and check evidence | Verify [STEP lines 465–476](../../spec/step.md#L465): alias evidence without replacing task identity, enforce scoped argument mapping and overrides, resolve only active declarations, distinguish empty JSON evidence from missing fields, and retain earlier invocations when the newest check evidence becomes stale. | Delivered; scoped coverage recorded |
| S06-G23 | - | DEV_BE, DEV_UI | STEP scoped access and declared successor | Verify built-in list, search and read access, authorized Lint inputs, and a separate invocation and result for a declared Lint successor. | Scoped delivery; current [STEP lines 477–482](../../spec/step.md#L477) are Covered under [ADR-0004](../decisions/ADR-0004-tool-trust-boundary.md), not by sandbox proof |
| S06-G24 | - | DEV_BE, DEV_UI | LLM budget attribution and model identity | Verify [LLM lines 218–221](../../spec/llm.md#L218): each STEP or Assistant call in the same ticket contributes to only its own budget, and two STEPs in one flow use distinct configured connections and model IDs. Verify configured setup-library use under [ADR-0004](../decisions/ADR-0004-tool-trust-boundary.md). | Delivered; scoped coverage recorded |
| S06-G25 | - | DEV_BE, DEV_UI | LLM connection holds and model precedence | Verify [LLM lines 224–232](../../spec/llm.md#L224): independent connections, targeted recovery, override precedence, nested model IDs and missing-override blocking. | Scoped delivery; G25 verified local settings only for [lines 233–234](../../spec/llm.md#L233), then G53 verified offline credential routing. Separate live evidence for [lines 222–223](../../spec/llm.md#L222) is tracked in the inventory |
| S06-G26 | - | DEV_BE, DEV_UI | STEP session continuity and Resume freshness | Verify [LLM lines 238–241](../../spec/llm.md#L238): preserve STEP session identity and authorized prior evidence when a later run uses another provider, mark paused runs stale when their effective model changes, and retain the recorded connection and model on eligible Resume. | Delivered; scoped coverage recorded |
| S06-G27 | - | DEV_BE, DEV_UI | Model retry, holds and recovery | Verify [LLM lines 242–262](../../spec/llm.md#L242): scheduled and authorized retries, connection and quota holds, and recovery that preserves request identity and recorded edits. | Delivered; scoped coverage recorded |
| S06-G28 | - | DEV_BE, DEV_UI | Model costs and rate attribution | Verify [LLM lines 263–269](../../spec/llm.md#L263): capture each connection's rates at dispatch, prefer reported charges, and distinguish subscription estimates from unknown costs. | Delivered; scoped coverage recorded |
| S06-G29 | - | DEV_BE, DEV_UI | Model budgets and manual fallback | Verify [LLM lines 270–278](../../spec/llm.md#L270): record completed charges, hold later covered calls without stopping eligible tool work, count subscription estimates against budgets, retain project-session spend across `/new`, and allow the user to handle a delegated decision at the Assistant limit. | Delivered; scoped coverage recorded |
| S06-G30 | - | DEV_BE, DEV_UI | Workflow source validation and diagnostics | Verify [Scope lines 53–55](../../spec/scope.md#L53): apply the same validation across sources and identify an offending third-party declaration before any of its steps execute. | Delivered; scoped coverage recorded |
| S06-G31 | - | DEV_BE, DEV_UI | Failure recovery and acceptance records | Verify [failed attempts](../../spec/artifacts.md#failed-attempts-and-retries): fresh Execute after execution failure, reuse of valid results on the applicable revision, retained failed evidence and an approved unpublished prefix. Retry is only for an interrupted active tool invocation. Reconcile G30 and split test references. | Delivered at `d459894`; [scoped coverage recorded](../verification/reviews/S06.md#failed-attempts-and-fresh-execute) |
| S06-G32 | - | DEV_BE, DEV_UI | Real-launcher File menu | Drive [New Project and Open Project](../../spec/tui.md#file-menu) in the headless shell through the real launcher and local IPC. Verify canonical and exact-directory behavior, managed-worktree rejection and preservation of the current attachment on failure. | Delivered at `878d34e`; [scoped coverage recorded](../verification/reviews/S06.md#file-menu-with-the-real-launcher) |
| S06-G33 | - | DEV_BE, DEV_UI | Unresolved STEP mention worktree choice | Verify the chooser and exact target in the original thread without starting repair when the participant response has no default. Audit production reachability separately for [Interactions lines 94–102](../../spec/interactions.md#L94) and [116–120](../../spec/interactions.md#L116). | Delivered at `fcd56a9`; [headless contract coverage recorded](../verification/reviews/S06.md#unresolved-step-mention-worktree-choice), not proof of public reachability |
| S06-G34 | S06-G9 | DEV_BE, DEV_UI | Nested read-only STEP inspection | Verify [Engine lines 426–434](../../spec/engine.md#L426): while an ordinary STEP invocation waits, its ticket investigation invokes a narrower read-only inspection. Verify that returning restores the investigation scope, and that resuming the ordinary invocation restores its narrower access and authorized history without exposing evidence or derived content outside that scope. | Delivered at `f2f1404`; [scoped coverage recorded](../verification/reviews/S06.md#nested-read-only-step-inspection) |
| S06-G35 | S06-G10, S06-G10a | DEV_BE, DEV_UI | Refreshed netlist publication | Verify [Engine lines 435–439](../../spec/engine.md#L435): a fresh selected Execute captures the advanced target and publishes refreshed netlist evidence only after explicit approval, preserving the scratch index, draft and old history. | Delivered at `9ae8a6b`; [scoped coverage recorded](../verification/reviews/S06.md#refreshed-netlist-publication) |
| S06-G36 | S06-G11 | DEV_BE, DEV_UI | Dependent dispatch after a competing merge | Verify [Engine lines 440–448](../../spec/engine.md#L440): the new dependent dispatches only after the winning proof publishes, reads that exact evidence and requires its own manual approval. Keep the existing wait, draft and reader controls. | Delivered at `11053ee`; [scoped coverage recorded](../verification/reviews/S06.md#dependent-dispatch-after-a-competing-merge) |
| S06-G37 | - | DEV_UI | TUI session exit and read-only access | Verify [TUI lines 589–592](../../spec/tui.md#L589): canceling Pause and Exit leaves work running, a rejected Pause and Exit keeps the TUI open, End Session exits both clients, and a second TUI permits inspection without editing or execution after the read-only popup is dismissed. | Delivered at `d44244b`; [scoped coverage recorded](../verification/reviews/S06.md#tui-session-exit-and-read-only-access) |
| S06-G38 | - | DEV_UI | TUI Cost, View, status and Problems | Verify [TUI lines 599–607](../../spec/tui.md#L599): same-session cost and breakdown on reopen, View selection independent of Assistant visibility, the full path tooltip and status hint layout, and Problems count, toggle and resize behavior. | Delivered at `90172df`; [scoped coverage recorded](../verification/reviews/S06.md#tui-session-cost-view-and-problems) |
| S06-G39 | - | DEV_UI | Home and workbench routing | Verify [TUI lines 608–614](../../spec/tui.md#L608): Home before execution, route transitions after accepted messages and execution, reopen after completion, and Flow Manager, Settings and empty Task Manager before execution. | Delivered at `20b9528`; [scoped coverage recorded](../verification/reviews/S06.md#home-and-workbench-routing) |
| S06-G40 | - | DEV_UI | Step Inspect and result review | Verify [TUI lines 615–625](../../spec/tui.md#L615): inspection across panel switches and execution updates, source-range discussion and Request Changes, pending item navigation and gate separation, output viewers and exact revision approval. | Delivered at `dbafdae`; [scoped coverage recorded](../verification/reviews/S06.md#step-inspect-and-result-review) |
| S06-G41 | - | DEV_UI | Tool logs, blocker clearing and addon trust | Verify [TUI lines 626–630](../../spec/tui.md#L626): open the exact failed-call log from Activities, retain earlier events when a later check clears a blocker, and show the required addon trust blocker again after a revision change. | Delivered at `7300cd1`; [scoped coverage recorded](../verification/reviews/S06.md#tool-logs-blocker-clearing-and-addon-trust) |
| S06-G42 | - | DEV_UI | Flow Manager diagrams and source diagnostics | Verify [TUI lines 631–635](../../spec/tui.md#L631): selecting a step in Dependencies updates Details without closing `FLOW.md`, `run_after` identifies its prerequisite, Task Flow shows the return edge, and selecting a frontmatter error opens `STEP.md` at the reported location when available. | Delivered at `f7a4325`; [scoped coverage recorded](../verification/reviews/S06.md#flow-manager-diagrams-and-source-diagnostics) |
| S06-G43 | - | DEV_UI | Group Chat ticket and reply routing | Verify [TUI lines 636–641](../../spec/tui.md#L636): creating a ticket opens the selected worktree and revision in the STEP's thread, a plain User mention does not queue a reply, and an awaiting-answer ticket opens its original thread. Replying to one question and adding a second shows both references before submission. | Delivered at `6d71bc8`; [scoped coverage recorded](../verification/reviews/S06.md#group-chat-ticket-and-reply-routing) |
| S06-G44 | - | DEV_UI | Task Manager calls, retry and history | Verify [TUI lines 642–644](../../spec/tui.md#L642): separate rows and matching logs for calls to the same tool in different worktrees, a separate row for an eligible retry, and the previous log still available from History. | Delivered at `fa4782e`; [scoped coverage recorded](../verification/reviews/S06.md#task-manager-calls-retry-and-history) |
| S06-G45 | - | DEV_UI | Settings precedence and validation | Verify [TUI lines 645–648](../../spec/tui.md#L645): retain User and Project limits under a session override, restore the Project value and update the User annotation after removal, and leave saved configuration unchanged on invalid Apply. | Delivered at `e917bab`; [scoped coverage recorded](../verification/reviews/S06.md#settings-precedence-and-validation) |
| S06-G46 | - | DEV_BE, DEV_UI | Workspace resolution and site restoration | Verify [Workspace lines 314–322](../../spec/workspace.md#L314): scoped definition lookup, site aliases and recorded versions on restore, precedence for relative assets and skills, and schemas beside symlinked definitions. | Delivered at `d3ff290`; [scoped coverage recorded](../verification/reviews/S06.md#workspace-resolution-and-site-restoration) |
| S06-G47 | - | DEV_UI, DEV_BE | Flow selection, switching and execution history | Verify [Workspace lines 323–329](../../spec/workspace.md#L323): an invalid flow is listed and its selection persists without dispatch; canceling a switch keeps the original flow running, while confirmation pauses it and selects the new flow for explicit Execute. Two flows reading the same input keep separate results and approvals for same-ID steps, and versions from the same flow source share one execution history. | Delivered at `34583e7`; [scoped coverage recorded](../verification/reviews/S06.md#flow-selection-switching-and-execution-history) |
| S06-G48 | - | DEV_UI, DEV_BE | Tool recovery and Step Inspect | Verify [Workspace lines 330–333](../../spec/workspace.md#L330): reuse saved results, replace incomplete calls only after confirmed termination, and identify the held call and worktree in Step Inspect while independent work can continue. | Delivered at `8a7dc6c`; [scoped coverage recorded](../verification/reviews/S06.md#tool-recovery-and-step-inspect) |
| S06-G49 | - | DEV_BE | Publication recovery and cleanup | Verify [Workspace lines 334–337](../../spec/workspace.md#L334): reconcile publication once, resume pending merges only on request, and preserve history after checkout removal while follow-on work uses a new checkout. | Delivered at `99a7917`; [scoped coverage recorded](../verification/reviews/S06.md#publication-recovery-and-cleanup) |
| S06-G50 | S06-G33 | DEV_BE | Public reachability of a missing default | Audit whether supported public operations can reach the unresolved STEP mention state for [Interactions lines 99–101](../../spec/interactions.md#L99) and [116–120](../../spec/interactions.md#L116), without injecting a missing default into the participant response. | Delivered at `e4c35d6`; [accepted read-only findings](../verification/reviews/S06.md#public-reachability-of-a-missing-default) found no supported public path |
| S06-G51 | S06-G50 | DEV_BE, LEAD | Linux offline standalone verification | Record the isolated source fixture separately. Recheck the packaged CLI, automated PTY and server worker using a local temporary directory. | Delivered at `d70588b`; [accepted Linux evidence](../verification/reviews/S06.md#linux-offline-standalone-verification) |
| S06-G52 | S06-G51 | DEV_BE, LEAD | Platform handoff | Record G51 acceptance and the Linux-first verification order; document a supplementary WSL 2 rerun. | Delivered at `7cfafbc`; [WSL 2 rerun remains optional and unverified](../verification/backend.md#wsl-2-handoff) |
| S06-G53 | S06-G25, S06-G52 | DEV_BE | Shared STEP credential routing | Verify [LLM lines 233–234](../../spec/llm.md#L233) through the default STEP worker, with two sequential isolated homes and one loopback gateway using synthetic credentials. | Delivered at `3b9e103`; [accepted offline evidence](../verification/reviews/S06.md#shared-step-credential-routing) completes the G25 row |
| S06-G54 | S06-G53 | DEV_BE, DEV_UI | Conformance reconciliation and live trial procedure | Record G53 acceptance, reconcile the open S06 cases, and document the [Linux live AI trial](../verification/backend.md#live-ai-trial) without running it. | Delivered at `d5f2fc9`; [accepted documentation and separate offline evidence](../verification/reviews/S06.md#live-trial-procedure-and-offline-recheck); no live trial run |
| S06-G55 | S06-G49, S06-G54 | DEV_BE, DEV_UI | Ticket-aware post-merge cleanup | Retain the managed checkout and default tool scratch while any ticket assigned to that Work is not `done`, without delaying publication. Verify the last-ticket trigger, restart, Work isolation and preservation of removal guards. | Delivered at `458a60f`; [accepted cleanup evidence](../verification/reviews/S06.md#ticket-aware-post-merge-cleanup) |
| S06-G56 | S06-G55 | DEV_BE, DEV_UI | Assigned STEP mention on retained merged work | Over local IPC, verify that a discussion opened before merge still defaults an implicit STEP mention to its assigned checkout after merge and before the last ticket is `done`. This is not a missing-default case and does not change eligibility. | Delivered at `426725b`; [accepted local IPC evidence](../verification/reviews/S06.md#assigned-step-mention-on-retained-merged-work) |
| S06-G57 | S06-G33, S06-G43, S06-G50, S06-G56 | DEV_BE, DEV_UI | Assigned and defensive STEP mention acceptance | Distinguish an implicit assignment, a valid explicit override, and controlled missing-default responses with multiple choices. Require selection before sending or dispatch in the defensive case; do not introduce a public path to lose the assignment. | Delivered at `1d586fe`; [accepted combined evidence](../verification/reviews/S06.md#assigned-and-defensive-step-mention-acceptance) |
| S06-G58 | S06-G57 | DEV_UI | Verification handoff | Record G57 acceptance and checkpoint the remaining live-only evidence. | Delivered at `1726e2b`; [accepted documentation](../verification/reviews/S06.md#verification-handoff) |
| S06-G59 | S06-G58 | LEAD, DEV_UI | Packaged Linux ChatGPT evidence | Record observed ChatGPT Assistant and STEP inference, blocker reporting and synthetic branch migration, with their limits. | Delivered at `6279d62`; [accepted evidence record](../verification/reviews/S06.md#packaged-linux-chatgpt-trial) |
| S06-G60 | S06-G59 | DEV_BE, DEV_UI | Cold ChatGPT restore and Git compatibility | Verify saved ChatGPT catalog discovery without implicit sign-in, reconnect or inference. Verify Git 2.30.2 checkout and approval path handling without weakening repository identity or safety checks. | Delivered at `4083102`; [accepted offline evidence](../verification/reviews/S06.md#cold-chatgpt-restore-and-git-compatibility) |
| S06-G61 | S06-G60 | LEAD, DEV_UI | Scoped acceptance record | Separate live ChatGPT evidence from offline checks and retain unverified providers. | Delivered at `62abccb` |
| S06-FB-001 | S06-G61 | DEV_UI, DEV_BE | Flow Manager refresh and draft conflicts | Refresh lists, clean documents and dependent views on workflow changes. Preserve dirty drafts and require an explicit, revision-safe conflict decision. | Delivered locally at `a2c19d1` |
| S06-FB-002 | S06-FB-001 | DEV_UI | Assistant Markdown | Verify compact tables, rich text, streaming transitions and offline code highlighting. | Delivered locally at `245eacf` |
| S06-FB-005 | S06-FB-002 | LEAD | Subscription sign-in | Verify three ChatGPT choices, two Claude profiles, private cancellation, isolated foreground login and held navigation. | Delivered locally at `35c18bc` |
| S06-FB-002-1 | S06-FB-002 | DEV_UI | Assistant readability | Compare responsive bordered tables, visible heading levels, wrapped prose, links and code blocks against the installed baseline. | Delivered locally at `30d5f2e` |
| S06-FB-003 | S06-FB-002-1 | DEV_UI | User message padding | Verify one muted row above and below user text, wrapping, queue label and unchanged prompt. | Delivered locally at `ecd142e` |
| S06-FB-004 | S06-FB-005 | DEV_BE, DEV_UI | Assistant reasoning | Check supported levels, session persistence and isolation from running turns, STEP and automatic decisions. | Delivered locally at `7cef40d` |
| S06-FB-004-1 | S06-FB-004 | DEV_BE, DEV_UI | Assistant model switching | Verify cached catalogs, independent refresh, per-model preferences, fallback notices, connection recovery and observer updates. | Delivered locally at `7cef40d` |
| S06-FB-006 | S06-G46 | DEV_BE | [STEP resource paths](../verification/reviews/S06.md#step-resource-paths) | Check relative assets, strict skill layout, protected paths, precedence and pinned inputs. | Delivered locally at `91387f5` |
| S06-FB-007 | S06-FB-006 | DEV_BE, DEV_UI | [Step branching](../verification/reviews/S06.md#step-branching) | Resolve routes, evaluate evidence, enforce gates, feedback, parallel policies and limits, and expose choices in the TUI. | Delivered locally at `347b37e` |
| S06-FB-011 | S06-FB-007 | DEV_BE | [Active Assistant selection changes](../verification/reviews/S06.md#active-assistant-selection-changes) | Check active and queued turns with local IPC and simulated providers. | Delivered locally at `dba21fb` |
| S06-FB-008 | S06-FB-011 | DEV_BE, DEV_UI | [Companion text files](../verification/reviews/S06.md#companion-text-files) | Create, edit and confirm deletion in definition directories and subdirectories in Flow Manager. Protect primary files, read-only sources and paths outside the definition. | Delivered locally at `4d5f50c` |
| S06-FB-009 | S06-FB-008 | DEV_UI | [Task Details](../verification/reviews/S06.md#task-details) | Remove repeated information from Flow Manager Task Details without losing distinct values. | Delivered locally at `fa23284` |
| S06-FB-010 | S06-FB-009 | DEV_BE, DEV_UI | [Editor wrapping](../verification/reviews/S06.md#editor-wrapping) | Default off, toggle in the editor, remember per user and preserve file contents. | Delivered locally at `0422cef` |
| S06-FB-012 | S06-FB-010 | DEV_UI | [Flow Manager diagrams](../verification/reviews/S06.md#flow-manager-diagram-readability) | Space out nodes and stages, remove route lists, show connector information in Details, dash feedback and color only the selection. | Delivered locally at `b67fda1` |
| S06-FB-013 | S06-FB-012 | DEV_UI | [Connector spacing](../verification/reviews/S06.md#flow-manager-connector-spacing) | Widen parallel branches and separate feedback and return lines from forward paths. Preserve connector selection and scrolling. | Delivered at `184a391` |

## Exit criteria

- Verify typed identities and outcomes at the real boundary: empty versus
  unavailable, rejection versus post-acceptance failure, and validation versus
  permission denial. Verify discovery and competing opens, manager/observer
  access, stale sockets, End Session delivery, snapshot ordering and event
  recovery. Verify SQLite reopen, transaction rollback and future-schema
  rejection; distinguish detach from ending a session.
- Verify project/user/site workflow resolution and conflicts, active task
  declarations, scope and prerequisite resolution, gates, modes, Pause,
  Resume, stale detection, process supervision, cancellation, log positions
  and retry. Check artifacts, freshness, failed evidence, approvals and
  ticket discussions, questions, handbacks and repair against exact revisions.
- Walk through Shell menus, command palette, status and About; project open,
  switch and end; Home draft, streaming and failed sends; Flow Manager browse,
  edit, diagram and diagnostics; execution and stale runs; Outputs and review;
  Group Chat; Task Manager log, interrupt and retry; Settings layers,
  overrides and model connections. Include Cost, Problems and Assistant as
  applicable. Check read-only access, focus, keyboard, pointer, resize, live
  updates and context across screens.
- Verify Settings inheritance and atomic Apply, authorized Assistant requests
  and decisions, model isolation and recovery, and attribution of reported,
  estimated and unknown cost. Keep quota, budgets and live authentication
  evidence distinct. Verify executable launch outside the checkout.

## Outstanding items

The [Assistant Markdown follow-up](../verification/reviews/S06.md#assistant-markdown)
is complete for the scoped Linux source checks.

For [Assistant readability](../verification/reviews/S06.md#assistant-markdown-readability),
DEV_UI owns table layout and prose rendering in separate modules, with
focused tests. LEAD owns the benchmark, shell integration, specification
and verification mapping. QC reviews the combined result.

For [subscription sign-in](../verification/reviews/S06.md#subscription-sign-in-choices),
LEAD owns the API, schema, IPC, settings tests and documentation. DEV_BE
owns subscription attempts, profile routing and CLI login in distinct
modules. DEV_UI owns Settings and the STEP and terminal handoff paths.
Review these together; do not infer live provider access from fixtures.

The API-key and Claude subscription parts of
[LLM lines 222–223](../../spec/llm.md#L222) remain Live and do not block
scoped S06 acceptance. If separately authorized, run applicable offline
checks first, then follow the [live AI trial](../verification/backend.md#live-ai-trial)
with isolated tester-supplied accounts and approved limits. Keep credentials
out of evidence.

The current [conformance inventory](../verification/conformance.md) has
84 Covered, 0 Partial and 1 Live numbered entry, plus the separate
Covered File menu entry. See the remaining [release checks](../verification/backend.md).

Current delivery evidence is Linux-only. A later
[WSL 2 rerun](../verification/backend.md#wsl-2-handoff) is supplementary, not a
prerequisite for Linux acceptance or live checks. Native Windows and macOS are
deferred, not dropped. Do not migrate private flows. Push and release require
separate owner approval.

## Verification

See the [S06 review](../verification/reviews/S06.md). The G5a baseline
`4d4edf8` passed Linux offline staged regression: 900/900 tests across 82
files. S06-DOCS at `348aa4b` passed independent review, docs and automation
checks, and Linux staged regression: 922/922 tests across 82 files. The
independently accepted G6a slice at `dc5c513` passed Linux staged regression:
928/928 tests across 82 files, and G6b at `812dabb` passed 933/933 across
82 files. G6c at `e40c468` passed 937/937 and G7 at `302ccba` passed
945/945 across 82 files. G8 at `4171ebf` passed 948/948 across 82 files.
Separate source/headless results from
native terminal observations and live provider evidence. See the
[server tests](../../tests/integration/server.test.ts) and
[Shell suite mapping](../../scripts/verification/features.yaml).
