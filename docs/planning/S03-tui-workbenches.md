# S03 · TUI workbenches

## Objective

Keep workbench actions bound to the project, flow, run and revision the
user actually selected.

## Scope

Shell, project switching, Flow Manager, execution, review, Group Chat,
Task Manager, Settings, Assistant drafts and cost. Respect the installed
TCN controls and ownership boundaries.

## Requirements

Use [TUI](../../spec/tui.md), [Interactions](../../spec/interactions.md),
the [client contract](../../src/api/client.ts) and
[workbench ownership](../architecture/tui.md#feature-ownership).

## Dependencies

Use the existing real-server contract and the S02 transport and recovery
baseline. Keep backend launcher changes and TUI integration coordinated.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S03-A | - | DEV_BE, DEV_UI | File New and Open | Provide explicit paths, exclusive creation, draft retention, safe nested discovery and switching without End Session. | Delivered |
| S03-B | - | DEV_UI | Execution status | Bind status and history updates to the selected flow. | Delivered |
| S03-C | - | DEV_UI | Bulk approval | Pin approval to the displayed result and order live updates without changing the review target. | Delivered |
| S03-D | - | DEV_UI | Output feedback | Capture the selected output revision and section; do not retarget feedback during updates. | Delivered |
| S03-E | - | DEV_UI | Selected log excerpts | Bind the selected excerpt to the displayed tool call. | Delivered |
| S03-F | - | DEV_UI | Activity navigation | Preserve source and execution identity when opening activity details. | Delivered |
| S03-G | - | DEV_UI | Flow Manager diagnostics | Open the exact definition and buffer revision. | Delivered |
| S03-H | - | DEV_UI | Task Manager History | Revalidate actions against their selected call while preserving selection. | Delivered |
| S03-I | - | DEV_UI | Settings refresh | Refresh all layers coherently after Apply and retain drafts and error recovery. | Delivered |
| S03-J | - | DEV_UI | Assistant draft restoration | Restore drafts for the current client and conversation on reconnect. | Delivered |
| S03-K | - | DEV_UI | Group Chat routing | Isolate replies across flow source changes. | Delivered |
| S03-L | - | DEV_UI | End Session readiness | Reject stale confirmations across reconnects without ending a new session. | Delivered |
| S03-M | - | DEV_UI | Cost | Show session and project cost with details on demand; preserve estimates, incomplete usage and narrow-screen controls. | Delivered |

## Exit criteria

Exercise the affected workbenches against the real client; verify focus,
keyboard and pointer activation, resize and read-only or failure paths when
applicable. Keep headless results separate from terminal observations.

## Outstanding items

The full walkthrough and packaged/platform evidence remain in
[S06](S06-integration-acceptance.md).

## Verification

See the [S03 review](../verification/reviews/S03.md) and the
[Shell](../../tests/runtime/shell.test.tsx) and
[Execution](../../tests/runtime/execution.test.tsx) tests.
