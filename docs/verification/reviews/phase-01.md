# Phase 01 exit review · 2026-12-13

## Correction review

**Accepted for Phase 02.** Independent review accepted API-01 through API-13
for the mock client handoff. The reviewed candidate SHA-256 is
`5a234e12739c2158040c00a0e414bd3d466a75395b41329dcbe9b47c1e8b3ecb`
using the digest procedure below.

The reviewer independently ran `bun test ./src/api/mock` and
`bun ./node_modules/typescript/bin/tsc --noEmit --incremental false`.
Public-client probes verified all 42 ordered pairs of distinct UART steps,
the prerequisites of dv.sim, observer permissions, manager replacement,
offline log recovery and tool completion during reconnect. All passed.
The interaction map below is the handoff inventory. The fixture limitations
still apply and real integration remains a separate review.

The [original mock regression suite](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/phase-exit.test.ts) covered S1–S4,
F1, E1, E2 and both predecessor states for E3. All nine tests failed on the
original candidate and passed after correction. The public API is unchanged.

The current checks for these behaviors run against the
[socket server](../../../tests/integration/server.test.ts),
[scheduler](../../../tests/integration/scheduler.test.ts),
[definition updates](../../../tests/integration/definition-update.test.ts),
[execution planning](../../../tests/integration/plan.test.ts) and
[saved execution history](../../../tests/integration/phase-exit.test.ts).

- Session closure excludes concurrent writes. Disconnected clients retain the
  terminal event until reconnect. Old buffered updates are discarded and an
  exception in one listener no longer prevents delivery to others.
- Definition edits use the recorded flow and source identity. Preview follows
  graph edges and invalidates plans on relevant definition or settings edits.
  Replacing paused or stale work preserves its step history as superseded.
- Windows with Bun 1.4.4 passed `bun run check` (22 tests, 92 assertions,
  typecheck and Biome) and `bun run build`. Ubuntu 22.04 on WSL2 with Bun 1.4.4
  passed `bun test src/api/mock` (17 tests, 79 assertions). Counts overlap.
  The full build used the installed Windows dependencies.

## Original findings

The original candidate received Changes Requested. The following cases
record its behavior before correction.

### Reproduction and acceptance

Start each case with a fresh active [launcher from the reviewed revision](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/index.ts).
Open two clients on /demo. Use the first as manager and the second as observer.
For End Session pass the snapshot session ID and current execution ID as
`pauseExecutionId`. An independent reviewer reproduced the session cases.
The lead repeated them on WSL2.

| Case | Action and observed behavior | Required outcome |
| --- | --- | --- |
| S1 | Start End Session and immediately call Resume on the same execution without awaiting the first promise. Both succeed. The next session sees running work. | Once End Session succeeds, preserve paused work and reject the competing Resume. |
| S2 | Start End Session, set reconnecting before awaiting it, then restore connected. Neither client receives session.ended. An old client reports session-1 while its snapshot reports session-29. | Deliver the terminal event once to each original client and disconnect. Never attach either to a new session. |
| S3 | Delay events, end the session, open a replacement client, subscribe and flush. Revisions 2 and 3 reach the replacement after its revision 4 snapshot. | Discard the old session's queued notifications. |
| S4 | Throw in the manager's session.ended listener. End Session rejects and the observer stays connected. | Isolate listener failures so termination and delivery to other clients complete. |
| F1 | Duplicate UART as other, pause UART, select other and rename only the copy. UART becomes stale and all seven UART steps receive an update. | Keep UART paused with no update. Compare the affected flow key and actual dependencies. |
| E1 | Preview from dv.lint to dv.sim. The mock accepts the range. Preview to dv.sim also includes dv.lint. | Reject the unreachable range with VALIDATION_ERROR. The second preview should include rtl.spec, rtl.generate and dv.sim only. |
| E2 | Pause UART, preview Execute, apply project execution.max_step_loops = 9 and execute the old preview. It starts. | Reject the obsolete preview with CONFLICT and request a fresh preview. |
| E3 | Pause UART and start another confirmed execution. Read the old execution by ID. It still says paused. The same check on stale work returns stale. | Record superseded in both cases and retain history. |

Check [session ownership](../../../spec/application.md#project-session),
[reconnect](../../architecture/client-server.md#opening-and-reconnecting),
[flow identity](../../../spec/workspace.md#flow-identity-and-history) and
[execution scope](../../../spec/engine.md#execute-and-scope). Add public-client
regression tests for these cases and repeat the review after corrections.

## Interaction map

The [examples](../../../tests/api) exercise types. The [original mock tests](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/mock.test.ts)
and review probes exercise behavior. A mapped operation alone is not a passing test.

| Surface | Public operations and examples | Evidence |
| --- | --- | --- |
| CLI, File, Home | init and New Project use initializeProject. Open and --open-tui use discoverProject and openProject. getSnapshot selects the default view. Quit calls close. | project.types.ts, empty. Nested discovery and reset passed. |
| Session and access | subscribe, getSnapshot, project.endSession, close | active and read-only. Normal exit and manager replacement passed. Observer Save, Execute, Pause, Interrupt, Assistant submission and End Session were denied. See S1–S4. |
| Flow selector and Flow Manager | workflow.listFlows, selectFlow, listDefinitions, getDefinitionTemplate, getDefinition, createDefinition, duplicateDefinition, saveDefinition, getDefinitionDependents, deleteDefinition, validateDefinition, previewFlow and resolveFlow | workflow.types.ts, empty and active. Invalid Save preserved revision. Referenced lint deletion was blocked. Pause and switch retained both keys. See F1. |
| Execution, tree and activities | execution.preview, execute, pause, resume, getState, getResolvedFlow, listExecutions, listActivities, getDefinitionUpdate and resolveDefinitionUpdate | execution.types.ts, active and stale. Stale Resume rejected. See E1–E3. |
| Step Inspect | execution.listStepRuns, getStepRun, listInvocations, artifacts revision, file, diff, output view and manual edit operations | artifacts-review.types.ts, waiting. Opened the exact output. Manual edits have no positive fixture. |
| Review and repair | review.getResult, getChecks, getReviewItems, confirmItem, approve, previewRequestChanges and requestChanges | waiting and active. Answered parity, confirmed the item, rejected stale approval and approved the current revision. Repair identified both running branches. |
| Group Chat | tickets.listTickets, getTicket, listMessages, listParticipants, sendMessage, getQuestion, submitAnswer and getResolution | tickets.types.ts, waiting. Answer cleared the blocker. |
| Tools and trust | tools.check, listCalls, listHistory, getCall, interrupt, retry, readLog and workspace trust or deny | tools.types.ts, active and failed. Five tools listed. Injected trust blocker cleared. Interrupt and retry retained separate logs. |
| Home and Assistant sidebar | assistant session, history, draft, send, stop, confirm, model selection and subscription events | assistant.types.ts, active. Rejected send preserved draft. Queued replies kept their original conversation. |
| Settings and provider recovery | settings.get, validate, apply, connections.list, listModels, authenticate, reconnect and retryRequest | settings.types.ts and problems.types.ts. Invalid settings left saved state unchanged. Authentication is simulated. |
| Cost and budget | snapshot usage, usage.getSummary, getBreakdown, listCalls, getBudget, increaseBudget and getQuota | usage.types.ts, active with holdBudget. Equality kept the ticket open. A sufficient increase resolved it. |
| Problems and recovery | problems.list, get, domain remedies, subscribe, getSnapshot, readLog and assistant.listMessages | problems.types.ts and sync.types.ts, failed and disconnected. Reconnect recovered a run finished while offline. See S2–S3. |

Local actions include CLI help, focus, menus, palette and About, workbench and
sidebar visibility, resizing, tab and diagram selection, tree expansion, editor
undo and clipboard operations, confirmation cancellation and Decide Later.
Navigation can trigger detail reads. Home draft persistence uses the Assistant API.

## Original evidence and limits

No Git metadata was present. Candidate SHA-256 on WSL2 was
`0eb0c29d9d2268ca3e6dd78138397b1f1a7b8a9b8388f8367743f9c428130a25`.
Hash all TypeScript files recursively in src/api then tests/api, sorted by
relative path within each root. Feed each repository-relative path with forward
slashes, one LF and the original file bytes into the same digest.

- Windows, Bun 1.4.4 and Node 24.18.0. `bun run check` passed typecheck, Biome
  and 13 tests with 61 assertions. `bun run build` passed.
- Ubuntu 22.04 on WSL2, Bun 1.4.4. `bun test src/api/mock` passed 8 tests with
  48 assertions. Additional public-client probes ran via Bun stdin as described
  above. These tests overlap the Windows suite.
- The empty fixture can resolve the fixed seven-step UART graph with zero
  stored step definitions. The authoring walkthrough verifies client calls,
  not a Markdown compiler. The mock does not verify scheduling, durable storage,
  provider behavior, real transport or terminal rendering. Native Linux and
  the full WSL2 build were not tested in this review.
