# S05 · Offline AI

## Objective

Verify model connection isolation, accounting and interrupted-work recovery
without using live credentials or provider traffic.

## Scope

Injected model and subscription adapters, STEP and Assistant usage,
delegated fallback and checkpoint recovery.

## Requirements

Follow [LLM](../../spec/llm.md), [Assistant](../../spec/assistant.md) and
[Engine](../../spec/engine.md); distinguish quota from project budgets and
reported charges from estimates or unknown usage.

## Dependencies

Use the existing runtime and accounting contract and the S04 Assistant and
ticket decision baseline.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S05-A | - | DEV_BE | STEP reauthentication | Hold only the affected connection, ignore mismatched callbacks, and resume the original invocation and worktree once. | Delivered |
| S05-R | - | DEV_UI | Settings retry verification | Verify deterministic refresh failure and retry while retaining drafts and a single durable Apply. | Delivered with S05-A |
| S05-B | - | DEV_BE | Same-ticket budgets | Attribute STEP and Assistant independently and exercise the budget boundary in a shared thread. | Delivered |
| S05-C | - | DEV_BE | Delegated budget fallback | Preserve held request and exact manual fallback across conversations. | Delivered |
| S05-D | - | DEV_BE | Model interruption and crash | Preserve durable RTL changes and reuse eligible work after recovery without replaying completed work. | Delivered |

## Exit criteria

Confirm isolation, exact identity and recovery using offline fixtures.
Do not infer live provider access or charging from injected adapters.

## Outstanding items

Live API key, ChatGPT and Claude verification for both Assistant and STEP
is deferred to the last verification stage in [S06](S06-integration-acceptance.md).

## Verification

See the [S05 review](../verification/reviews/S05.md), the
[model runtime tests](../../tests/integration/model-runtime.test.ts) and
[Assistant delegation tests](../../tests/integration/assistant-delegation.test.ts).
