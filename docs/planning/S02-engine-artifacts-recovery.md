# S02 · Engine, artifacts and recovery

## Objective

Preserve execution and artifact identity through restart, explicit detach,
input publication and definition edits.

## Scope

Parallel crash recovery, detach ordering, skipped-reader revalidation and
STEP definition reuse. This sprint does not close engine conformance.

## Requirements

Follow [Engine](../../spec/engine.md), [Artifacts](../../spec/artifacts.md),
[Workspace](../../spec/workspace.md) and [project sessions](../../spec/application.md#project-session).

## Dependencies

Use the validated workflow and real client contract from S01 and the
existing local Git and project-server fixtures.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S02-A | - | DEV_BE | Parallel crash recovery | Crash two genuine execution lanes, reopen with durable identities and paused work, and retry only after explicit Resume. | Delivered |
| S02-R | - | DEV_UI | Definition Update runtime check | Wait for the resolved Simulation label before asserting the dialog. | Delivered with S02-A |
| S02-B | - | DEV_BE | Explicit client detach | Stop delivery and drain the stream through detach acknowledgment without dropping normal session notifications. | Delivered |
| S02-C | - | DEV_BE | Stale reused readers | Requeue stale planned readers after publication; a usable omitted input must not block scoped fan-in. | Delivered |
| S02-D | - | DEV_BE | STEP prose and reuse | Ignore human-only prose changes without weakening prompt, resource, structural or settings checks for reuse and Resume. | Delivered |

## Exit criteria

Verify the affected execution, artifacts, tools and transport paths on
isolated fixtures and record independent review before delivery.

## Outstanding items

Parallel handbacks with a shared STEP session, remaining artifact retry
semantics and platform coverage are tracked in [S06](S06-integration-acceptance.md).

## Verification

See the [S02 review](../verification/reviews/S02.md),
[recovery tests](../../tests/integration/tool-recovery.test.ts) and
[execution plan tests](../../tests/integration/plan.test.ts).
