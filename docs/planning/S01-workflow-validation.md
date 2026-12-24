# S01 · Workflow validation

## Objective

Reject invalid active definitions before they execute, without rejecting
valid inactive declarations or reachable paths.

## Scope

Definition preview and validation, task declarations and their runtime
regressions. No private workflow migration.

## Requirements

Follow [flow definitions](../../spec/flow.md), the
[STEP specification](../../spec/step.md), and the [client contract](../../src/api/client.ts).
Use typed diagnostics; distinguish invalid declarations from unavailable
runtime resources.

## Dependencies

Start from the existing client contract and fixture definitions. Within S01,
the active-invocation checks precede prompt and artifact-scope validation.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S01-A | - | DEV_BE | Active invocation paths | Validate `run.when`, implicit and explicit successors, and LLM-only choices with valid and invalid cases. | Delivered |
| S01-R | - | DEV_UI | Runtime test synchronization | Wait for authoritative rows and visible state without changing product behavior. | Delivered with S01-A |
| S01-B | S01-A | DEV_BE, DEV_UI | Prompt and artifact validation; affected runtime checks | Validate resolved STEP and active STAGE prompt blocks and declared artifact access; keep failed-call navigation verifiable. | Delivered |

## Exit criteria

Run affected workflow, execution and runtime checks. Accept the exact
candidate independently before staged regression and local delivery.

## Outstanding items

Broader source resolution, topology, conflict and integrated release coverage
remain in [S06](S06-integration-acceptance.md).

## Verification

See the [S01 review](../verification/reviews/S01.md),
[definition preview tests](../../tests/api/definition-preview.test.ts) and
[workflow integration tests](../../tests/integration/workflow.test.ts).
