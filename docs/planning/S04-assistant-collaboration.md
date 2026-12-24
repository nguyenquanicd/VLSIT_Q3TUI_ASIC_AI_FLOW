# S04 · Assistant and collaboration

## Objective

Keep Assistant submissions and shared interventions bound to the selected
context and explicitly authorized decision.

## Scope

Workbench navigation, conversation changes, shared answers, proposals,
approvals and repair confirmation.

## Requirements

Follow [Assistant](../../spec/assistant.md), [Tickets](../../spec/tickets.md)
and [Interactions](../../spec/interactions.md). Do not grant authorization in
the TUI or substitute a new target after confirmation.

## Dependencies

Build on the S03 workbench, draft, project-switch and result-identity checks.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S04-A | - | DEV_UI | Revised shared answers | Preserve draft and require explicit confirmation of revised eligible questions after a conflict. | Delivered |
| S04-B | - | DEV_UI | Displayed result context | Bind to the displayed execution run and observed result revision, including historical views. | Delivered |
| S04-R | - | DEV_BE | Concurrent project creation regression | Preserve exclusive creation and distinguish competing outcomes while retaining no-write guarantees. | Delivered with S04-B |
| S04-C | - | DEV_UI | Authorized submissions | Do not retarget an authorized send during navigation; preserve text when it cannot be sent. | Delivered |
| S04-D | - | DEV_UI | Drafts and model selection | Keep drafts by conversation and reject stale model choices. | Delivered |
| S04-E | - | DEV_UI | Assistant proposals and decisions | Revalidate the exact preview, decision and connection before acting. | Delivered |
| S04-F | - | DEV_UI | Delegated review fallback | Offer exact manual review when delegated approval fails. | Delivered |
| S04-G | - | DEV_UI | Group Chat interventions | Invalidate stale intervention controls and restore focus. | Delivered |
| S04-H | - | DEV_UI | Repair decisions | Bind the chosen repair and affected runs to the active preview. | Delivered |

## Exit criteria

Exercise positive and stale or rejected cases using the existing client
contract. Independently review the exact candidate and distinguish terminal
observations from headless assertions.

## Outstanding items

Real persisted Assistant journeys and remaining parallel handbacks are in
[S06](S06-integration-acceptance.md).

## Verification

See the [S04 review](../verification/reviews/S04.md) and
[Shell runtime tests](../../tests/runtime/shell.test.tsx).
