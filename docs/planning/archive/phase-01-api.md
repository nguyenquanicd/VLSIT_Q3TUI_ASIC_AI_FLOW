# Phase 01 · Complete client API contract

[Roadmap](../../ROADMAP.md) · [Application contract](../../../spec/application.md) · [Communication design](../../architecture/client-server.md)

**Status:** Accepted. The [phase exit review](../../verification/reviews/phase-01.md) records the independent verification and limits of the mock client handoff.
The product owner and technical lead review the full client surface before implementing product screens.

## Deliverables and boundaries

Define shared TypeScript contracts under `src/api/` and a mock client with deterministic
fixtures. Use pseudocode to discuss signatures and event sequences before committing
to types. Keep the mock and future real client interchangeable. The mock simulates
outcomes without implementing a scheduler, persistence or provider integrations.

For each operation record its caller and target, request, success result, rejected
result, affected summaries and follow-up events. For a query, distinguish an empty
result from unavailable data. For a command, distinguish rejection from failure
after acceptance. Define which actions a read-only client can perform. Include
examples of each applicable outcome and link them to the owning spec section.

Leave HTTP routes, SSE framing, socket handling, storage schemas, Git operations,
OpenCode calls and UI rendering to later phases. Keep public types independent of
those implementations. Validate external data at the real boundary during backend work.

## Milestone order

The dependencies below are prerequisites for review. Shared identity types come
first. Domain milestones describe their updates locally. API-12 assembles them
into one synchronization contract. API-13 exercises the complete interface.

| ID | Deliverable | Requires |
| --- | --- | --- |
| API-01 | Common types and outcomes | None |
| API-02 | Projects, sessions and access | API-01 |
| API-03 | Workflow definitions and resolution | API-02 |
| API-04 | Execution and activities | API-03 |
| API-05 | Artifacts, edits and review | API-04 |
| API-06 | Tickets and conversations | API-05 |
| API-07 | Tools and logs | API-04 |
| API-08 | Assistant | API-06, API-07 |
| API-09 | Settings and connections | API-03, API-07, API-08 |
| API-10 | Usage, cost and budgets | API-04, API-08, API-09 |
| API-11 | Problems and navigation targets | API-02 through API-10 |
| API-12 | Snapshot and live updates | API-01 through API-11 |
| API-13 | Mock client and contract review | API-12 |

## Acceptance by milestone

### API-01 · Foundation

**Accepted.** See [API conventions](../../architecture/api.md) and
[error tests](../../../src/api/error.test.ts). On Windows with Bun 1.4.4,
`bun run check` passed typecheck, lint and five tests (four API tests and one
Home smoke test). `bun run build` passed for the terminal preview. The shared
types describe identities. Verifying runtime ID assignment requires later work.

Define identifiers, revisions, source locations, detail references, paging and
[operation outcomes](../../../spec/application.md#shared-operations). Identify project,
session, client, flow, execution, work, step run, invocation and call independently.

**Check:** A repeated task has distinct invocations. A stale action identifies its
target and current revision. A permission denial, validation error and prerequisite
blocker can each be presented without parsing an error string.

### API-02 · Projects and sessions

**Accepted.** See the [project contract](../../architecture/api.md#projects-and-sessions)
and [compile-only checks](../../../tests/api/project.types.ts). On Windows with Bun 1.4.4,
`bun run check` passed typecheck, lint and the five existing tests. `bun run build`
passed for the terminal preview. Session ownership, pause failure and exit notifications
still require mock scenarios and live integration checks.

Cover [initialization and discovery](../../../spec/cli.md), open, switch, attach, detach,
access mode, session identity and End Session. Separate launch operations available
before attachment from operations that require a project.

**Check:** An explicit initialization target differs from discovery in a subdirectory.
A second client can observe but cannot write. Closing the manager leaves work running.
A subsequent open can manage the project. End Session handles active work under the
[session rules](../../../spec/application.md#project-session).

### API-03 · Workflow definitions

**Accepted.** See the [workflow contract](../../architecture/api.md#workflow-definitions)
and [compile-only examples](../../../tests/api/workflow.types.ts). On Windows with Bun 1.4.4,
`bun run check` passed typecheck, lint and five existing tests. `bun run build` passed.
Mock and integration checks for selection, resolution and filesystem effects remain pending.

Cover source-aware listing, browsing, selection, creation, duplication, editing,
validation, explicit save and dependency-aware deletion. Describe site references,
resolved instances, parameters, effective configuration, artifact edges and task
branches for all four [Flow Manager views](../../../spec/tui.md#flow-manager-workbench).
Use the [flow](../../../spec/flow.md), [stage](../../../spec/stage.md) and
[step](../../../spec/step.md) schemas and resolution rules.

**Check:** Previewing another flow preserves execution selection. An invalid draft
retains its contents and points to the relevant declaration. A site copy can be saved
to a writable root. A blocked delete identifies dependents. Show how a saved change
is surfaced to an existing execution.

### API-04 · Execution and activities

**Accepted.** See the [execution contract](../../architecture/api.md#execution-and-activities)
and [compile-only examples](../../../tests/api/execution.types.ts). On Windows with Bun 1.4.4,
`bun run check` passed typecheck, lint and five existing tests. `bun run build` passed.
Preview revalidation, concurrent requests, recovery and live state transitions
remain pending for mock and integration verification.

Describe [scope and execution identity](../../../spec/engine.md), gate and delegation
preview, Execute, Pause, Resume, execution history, ordered flow tree, step details,
task invocations, activities and [definition update decisions](../../../spec/workspace.md#definition-updates).

**Check:** Cover full and bounded scopes, a competing Execute, parallel step updates,
an accepted run that later fails, a paused run that resumes and a stale run that
explains why Resume is unavailable. Preserve the identity of a selected step across updates.

### API-05 · Artifacts and review

**Accepted.** See the [contract](../../architecture/api.md#artifacts-and-review)
and [compile-only examples](../../../tests/api/artifacts-review.types.ts). On Windows with
Bun 1.4.4, `bun run check` passed typecheck, lint and five existing tests.
`bun run build` passed. Mock and integration checks for file changes, revision
conflicts, approval and downstream repair decisions remain pending.

Expose [artifact](../../../spec/artifacts.md) provenance, freshness, revisions, result
views, diffs, manual edit confirmation, checks, evidence and [review actions](../../../spec/interactions.md).
Bind item confirmation, approval and request changes to the correct target revision.

**Check:** A replacement result rejects an earlier approval. Show an edit's affected
work and rerun choice. Distinguish failed attempt evidence from usable outputs.
A change request links the original result to the repair.

### API-06 · Tickets and Group Chat

**Accepted.** See the [ticket contract](../../architecture/api.md#tickets-and-group-chat)
and [compile-only examples](../../../tests/api/tickets.types.ts). On Windows with Bun 1.4.4,
`bun run check` passed typecheck, lint and five existing tests. `bun run build` passed.
Thread routing, late replies, shared decisions and repair verification still need
mock and integration checks.

Describe [ticket lifecycle](../../../spec/tickets.md), queues, routing, conversation
history, replies, mentions, questions, answers, decisions, handback and escalation.
Represent sender, decision author and delegated authority separately.

**Check:** Identify what needs the user's reply. A response addresses a specific
open question. Reject a late response to a resolved question. Trace an answer
through repair, verification and reopening or completion.

### API-07 · Tools and logs

**Accepted.** See the [contract](../../architecture/api.md#tools-and-logs) and [examples](../../../tests/api/tools.types.ts).

Cover Check tools, environment blockers, [external source trust](../../../spec/configuration.md#extension-code),
process summaries, [tool call details](../../../spec/tools.md), interrupt, retry and
bounded log reads. Bind trust to project, source and revision.

**Check:** Concurrent calls to the same tool have separate IDs and log positions.
A retry links to its predecessor without replacing its log. Opening a log returns
the tail and next position. Fetching older data preserves the live position.
Show blocked retries when termination cannot be confirmed.

### API-08 · Assistant

**Accepted.** See the [contract](../../architecture/api.md#assistant) and [examples](../../../tests/api/assistant.types.ts).

Define [Assistant](../../../spec/assistant.md) session and history, Home draft persistence,
submission, streaming, retry, `/new`, workbench context,
operation confirmations and delegated decisions. Include held model request identities.

**Check:** A failed submission preserves the draft. Switching workbenches preserves
the active conversation. A request with ambiguous scope needs clarification before
an action. Show a delegated decision with attribution and a rejected unauthorized
operation. Keep restricted STEP context out of public responses.

### API-09 · Settings and connections

**Accepted.** See the [contract](../../architecture/api.md#settings-and-connections)
and [examples](../../../tests/api/settings.types.ts).

Cover [configuration layers](../../../spec/configuration.md), inherited and effective
values, override removal, validation, Apply, tools, model assignments, provider and
gateway connections, authentication status and reconnect.

**Check:** An invalid edit returns field diagnostics without changing saved settings.
Removing an override reveals the inherited source. A change that invalidates Resume
identifies the affected execution. Represent API key, ChatGPT and Claude connection
states without returning credentials in snapshots, fixtures or events.

### API-10 · Usage, cost and budgets

**Accepted.** See the [contract](../../architecture/api.md#usage-cost-and-budgets)
and [examples](../../../tests/api/usage.types.ts).

Define call usage, [cost attribution](../../../spec/llm.md#usage-and-cost), session totals,
execution and Assistant budgets, threshold holds, increases and provider quota status.

**Check:** Distinguish reported charges, API-rate estimates for subscriptions and unknown
cost. Mark incomplete totals and group by currency. A delegated call counts once in the
session and against the Assistant budget. Holding new model calls leaves eligible tools
available. Separate provider limits from budget decisions.

### API-11 · Problems

**Accepted.** See the [contract](../../architecture/api.md#problems)
and [examples](../../../tests/api/problems.types.ts).

Unify [diagnostic summaries and navigation](../../../spec/tui.md#activities-and-problems)
across definitions, settings, tools and connections. Describe severity,
affected scope, detail references, source location when available and permitted remedies.

**Check:** A definition problem opens the exact declaration. A missing tool or
unavailable connection appears once. Run failures do not affect diagnostic counts. Updates can clear
a resolved problem without losing unrelated issues.

### API-12 · Synchronization

**Accepted.** See the [contract](../../architecture/api.md#synchronization)
and [examples](../../../tests/api/sync.types.ts).

Assemble the [snapshot and update contract](../../../spec/application.md#project-snapshot).
Include access, session, flow selection and validation, execution history indicator,
active execution, step summaries, pending decisions and tool activity. Link to details
on demand. Define how the client subscribes, reconciles changes and reconnects.

**Check:** A step finishes during initial load and is visible even without another
event. Reconnect restores authoritative state without duplicating conversation output.
Resume each open log independently. Exclude bulk histories and log bodies from snapshots.

### API-13 · Mock client and review

**Accepted.** See the [original in-memory launcher](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/index.ts),
[original scenario inventory](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/docs/implementation/testing.md#mock-client),
[original mock client tests](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/mock.test.ts) and
[phase exit regression tests on the original branch revision](https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/blob/54fdc8c5553ce564c2a59ef09b7fc18f15b84577/src/api/mock/phase-exit.test.ts).

Implement the complete client interface with repeatable scenarios and a way to reset
fixture state. Provide empty, active, read-only, waiting, failed, stale and disconnected
states. Simulate delayed events and rejected commands through the public interface.

**Check:** Typecheck the contract and mock together. Exercise scenarios without a
renderer, socket, database, Git repository or live credentials. Drive the same
operations a screen will use. No fixture-only methods should be required by a screen.

## Phase exit review

- Map every [shared operation](../../../spec/application.md#shared-operations), CLI entry,
  Home action and workbench interaction to its contract and an example or fixture.
  Identify purely local UI actions explicitly so they do not become server calls.
- Walk through opening a project, authoring a flow, executing it, resolving a blocker,
  reviewing a revision and reconnecting. Repeat relevant actions as an observer.
- Record the reviewed revision, scenario results and outstanding gaps using the
  [verification rules](../../guidelines/testing.md). Resolve missing operations and
  inconsistent identities before accepting the phase.
- Hand the reviewed types, scenario inventory and mock client to Phase 02.
  Real transport, runtime and release evidence remain separate acceptance work.
