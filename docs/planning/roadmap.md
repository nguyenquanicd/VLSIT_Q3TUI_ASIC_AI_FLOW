# Q3 Studio v2.0.0 roadmap

**Current position:** [Phase 01 is accepted](phase-01-review.md). Continue
[Phase 03 backend delivery](../implementation/backend.md) before further Phase 02
screen development. Keep the existing screens and fixtures for contract checks.
The [product specification](../../SPEC.md)
defines release scope. The phases below define delivery order.

| Phase | Lead and collaborators | Deliverable | Exit criteria |
| --- | --- | --- | --- |
| 01 · [API contract](phase-01-api.md) | Product owner and technical lead | Complete TypeScript client contract, fixtures and mock client | Review every product operation and state transition exposed to the client. Accept API-01 through API-13 before starting product screens. |
| 02 · Terminal interface | Product owner and technical lead, working together | Interactive workbenches backed by the mock client | Walk through the agreed user journeys in a terminal, including failures and read-only access. Record any agreed contract corrections in types and fixtures. |
| 03 · Backend | Technical lead assigns and reviews developer work | Project server implementing the reviewed contract | Verify real operations, persistence, process supervision and recovery independently of the TUI. Run applicable contract scenarios against the real client. |
| 04 · Integration | Technical lead and developer | One executable with a connected TUI | Replace mock bindings by capability. Verify end-to-end workflows, disconnects, reconnects and failure paths through the executable. |
| 05 · Release acceptance | Technical lead verifies, product owner makes the release decision | Candidate and evidence for the full release scope | Meet the [conformance requirements](../../spec/conformance.md). Record unresolved or unverified cases explicitly. |

## Phase 02 working order

Use the [ten feature owners](../implementation/tui.md#feature-ownership) across screens.
The order below groups user journeys for review. It does not define new feature directories.

| Milestone | Terminal walkthrough |
| --- | --- |
| M01 · Shell | Navigate menus and the command palette, inspect status and open About. |
| M02 · Projects | Open and switch projects, distinguish managing and read-only clients, and end a session. |
| M03 · Home and Assistant | Restore a draft, send a message, inspect streaming output and recover a failed submission. |
| M04 · Flow Manager | Browse without changing the selected flow, edit definitions, follow diagnostics and inspect diagrams. |
| M05 · Flow execution | Choose a scope, inspect gates, run, pause, resume and investigate a stale execution. |
| M06 · Results and review | Inspect artifact revisions and checks, approve an eligible result or request changes. |
| M07 · Group Chat | Follow a ticket from question through answer, repair and verification. |
| M08 · Task Manager | Inspect concurrent calls, open a specific log, interrupt and retry. |
| M09 · Settings | Inspect configuration sources, apply overrides and manage model connections. |
| M10 · Cross-screen review | Verify focus, keyboard navigation, resizing, live updates and context preservation across workbenches. |

Include Cost, Problems and Assistant where each journey needs them. Review screens
with representative fixtures before moving on. Mock results establish UI behavior only.

## Planning and acceptance

Detail later phases when their inputs are available. For each backend assignment,
provide the relevant spec sections, contract, fixture scenarios, bounded scope,
acceptance criteria and verification instructions. The developer submits evidence.
The technical lead independently reviews it under the [delivery rules](../implementation/conventions.md#delivery-and-review).

Start implementation and verification on Linux and WSL 2. Track native Windows and
macOS separately under the [platform commitment](../../spec/scope.md#supported-platforms-and-prerequisites).
Record actual outcomes per platform and live provider. An unrun check remains open.
