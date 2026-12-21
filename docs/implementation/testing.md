# Testing and acceptance

| Level | Location | What to exercise |
| --- | --- | --- |
| Unit | `*.test.ts` or `*.test.tsx` beside the owner | Resolution, scheduling, freshness, access checks, cost calculations and state transitions. |
| Integration | `tests/integration/` | Real module boundaries with temporary SQLite databases, files, Git repositories and local servers. |
| Acceptance | `tests/acceptance/` | User-visible outcomes through the executable and terminal, including recovery. |

Use `bun:test` for automated checks and OpenTUI test utilities for component behavior.
Copy writable fixtures from `tests/fixtures/` into temporary directories. Keep test
credentials and project state isolated from the developer's environment.

## Mock client

Create a fresh [mock launcher](../../src/api/mock/index.ts) for each scenario.
Pass only the public launcher or project client to screens. Paths are virtual.
Opening a second client on the same project gives it read-only access.

```ts
const launcher = createMockLauncher('active')
const client = await launcher.openProject('/demo')
const snapshot = await client.getSnapshot()
```

| Scenario | Initial state |
| --- | --- |
| `empty` | No definitions or executions. An empty Assistant conversation exists. |
| `active` | UART RTL is complete. Lint and simulation are running in parallel. |
| `read-only` | The active project already has a manager. |
| `waiting` | A parity question blocks review of the generated RTL. |
| `failed` | A lint diagnostic links to the failed call's log. |
| `stale` | Changed execution settings prevent Resume. |
| `disconnected` | Snapshot reads fail until the test restores the connection. |

Use `launcher.reset(scenario)` to discard in-memory state and reopen the project.
Only tests and the development entry point drive `launcher.control()`. Use
`startStep`, `finishRun`, `respond` and `appendLog` to advance work explicitly.
Use `delayEvents` and `flushEvents` for delivery races, `rejectNext` for a failed
command and `setConnection` for disconnects. Inject a problem with `problem` or
open a budget ticket with `holdBudget`.

The fixture uses a fixed UART graph, sample file contents and basic validation.
Editing Markdown does not compile a new graph. Manual file edits are absent.
Connections simulate status only. Use synthetic inputs. These scenarios supply
screen data without running a scheduler, a provider or a transport.

## Evidence by stage

1. Exercise the TUI against controlled client responses. Cover loading, empty,
   read-only, stale, disconnected and failure states relevant to the screen.
2. Exercise the same contract against the real server. Include simultaneous open,
   rejected observer writes, an update during reconnect and independent log positions.
3. Drive the executable through a pseudo-terminal. Verify keys, focus, resize,
   project switching, detach and reconnect. Record manual observations when an
   automated assertion cannot establish the visible result.
4. Run conforming fixture flows to completion. Include interrupted tools, server
   death, recovery, blocked approvals and stale revisions. Use controlled model
   responses for reproducible failures and real connections for required live checks.

## Keyboard and focus review

For affected interactions, check the [keymap and focus rules](tui.md#keymaps-and-focus-info)
before marking the work Ready for Review.

- Trace each binding and its displayed hints to the same keymap entry. Check
  that the change introduces no duplicate handler for a TCN or runtime binding.
- Exercise the actual shortcut and its on-screen action. Verify the same outcome
  exactly once and check that unavailable actions cannot run or appear as active hints.
- Move focus between controls, open and dismiss an overlay, and verify that
  breadcrumb and hints follow the active context and return together on close.
- At narrow and wide widths, check spacing, glyphs, breadcrumb shortening and
  complete key and action pairs. Test the application's integration with TCN
  rather than repeating the library's component tests.

## Review and release

The developer records the candidate, environment, exact commands or steps, expected
outcomes, observed results and limitations. The reviewer inspects the diff, checks
architecture and regression risk, and independently repeats relevant checks.
Include typecheck, lint, tests and build as applicable. Report failures and skipped
checks separately. Keep secrets out of records.

Start with Linux and WSL 2. Record the environment used for each result. Mocked TUI
checks alone cannot verify backend integration or live provider behavior.

Follow the [release contract](../../spec/conformance.md). Map every independently
verifiable requirement to cases, fixtures and candidate results. Release acceptance
requires every applicable case to pass. No arbitrary line coverage percentage applies.

## Cross-feature verification

Use the [acceptance inventory](conformance.md) to identify the assertions and
manual checks for each change. Run the [chip flow](../../tests/fixtures/flows/chip/README.md)
through the source server and the compiled executable. Build with `bun run build`,
then run `bun scripts/check-server.ts dist/q3studio` and `bash scripts/check-release.sh`.
The latter exercises two pseudo-terminals. Record live provider results separately.

Run the [workspace benchmark](../../benchmarks/workspace/README.md) on an idle
machine. A disconnected client invalidates the run. Check that a quiet SSE
stream retains manager identity without adding events or advancing revisions.
