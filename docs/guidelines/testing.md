# Testing and acceptance

| Level | Location | What to exercise |
| --- | --- | --- |
| Unit | `*.test.ts` or `*.test.tsx` beside the owner | Resolution, scheduling, freshness, access checks, cost calculations and state transitions. |
| Integration | `tests/integration/` | Real module boundaries with temporary SQLite databases, files, Git repositories and local servers. |
| Acceptance | `tests/acceptance/` | User-visible outcomes through the executable and terminal, including recovery. |

Use `bun:test` for automated checks and OpenTUI test utilities for component behavior.
Copy writable fixtures from `tests/fixtures/` into temporary directories. Keep test
credentials and project state isolated from the developer's environment.

Run `bun test` from the repository root. The [preload](../../tests/preload.ts) gives
every test process a private `Q3STUDIO_HOME`. Never point a test or trial at the
real user home; use `.q3studio-dev/home/` for manual and live trials. When `/tmp` is
a network file system, set `TMPDIR` to a private local directory.

## Client test fixtures

The application, `bun run dev`, and TUI integration tests use the project
server. Tests create temporary projects and connect over a local socket.
Use the same client contract as the application. A second client on the same
project receives read-only access.

```ts
await using project = await openTestProject()
const { client } = project
const snapshot = await client.getSnapshot()
```

Use [`openTestProject`](../../tests/fixtures/project.ts) for temporary server
sessions and the [UART fixtures](../../tests/fixtures/flows/uart) for Git
worktrees, tools and artifact data. Inject individual client events, delayed
responses or errors for UI timing and failure cases. Supply controlled model
replies at the provider boundary so tests do not require external credentials.
The [viewer integration benchmark](../../benchmarks/viewers/integration.tsx)
also uses a disposable Git project and a real server.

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

For affected interactions, check the [keymap and focus rules](../architecture/tui.md#keymaps-and-focus-info)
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
architecture and regression risk, and independently evaluates the test design
and evidence. QC does not rerun tests. Return missing or stale evidence to the
developer. Developers run the affected feature suites during implementation.
Reserve full regression for integration CI after the one-time
[migration gate](../decisions/ADR-0006-scoped-delivery.md#transition).
Include typecheck, lint, tests and build as applicable. Report failures and skipped
checks separately. Keep secrets out of records.

Start with Linux and WSL 2. Record the environment used for each result. Headless
TUI checks with controlled model replies do not verify live provider behavior.

Follow the [release contract](../../spec/conformance.md). Map every independently
verifiable requirement to cases, fixtures and candidate results. Release acceptance
requires every applicable case to pass. No arbitrary line coverage percentage applies.

## Developer preflight

LEAD assigns files, expected results and offline checks together. Before
READY, review the diff and resolve ordinary errors inside that assignment.
On a fresh checkout, run `bun run typecheck` after installing dependencies
and again after route changes. This generates the ignored route files
needed by some runtime suites. Coordinate that write with LEAD; direct
test selections and preflight do not regenerate routes.
Use the installed verifier from the repository root, one command at a time:

| Level | Example | Purpose |
| --- | --- | --- |
| L0 | `bun run verify --preflight scripts/verification/verify.ts` | Check formatting and lint on selected paths and typecheck the project without regenerating routes. Fix with scoped edits. |
| L0 | `bun run check:docs` | Check documentation structure and links. Review the meaning of changed references separately. |
| L1 | `bun run verify --diagnose tests/integration/model-runtime.test.ts "real RTL tool dispatches"` | Exercise a mapped test file, optionally selecting a literal part of a test name. Check the intended positive and negative cases ran. |

These commands are diagnostics, not evidence for acceptance. Run them only
on relevant, trusted project inputs. Do not modify another writer's files
to fix a project-wide error. Report missing generated prerequisites, an
unexpected failure outside scope or a product defect in a test-only task
to LEAD. Do not weaken assertions or retry an unchanged failure blindly.
Stop all writes at READY until LEAD returns an issue for correction.

## Feature verification

Each feature ships with tests. Select suites from the changed behavior and
direct consumers of shared code. Record the selection and ask LEAD to resolve
unclear impact. Use `bun run check:docs` for documentation changes.

Maintain [feature paths and suites](../../scripts/verification/features.yaml)
with the feature. Assign each new test file to at least one group. The unit of
selection is a test file. An edited suite runs directly, not every group
that lists it. Include integration checks for affected consumers when
changing a shared helper, contract, fixture or dependency. For event-driven
behavior, check subscribers as well as direct imports. Review the plan
before running it: path matching alone cannot infer those dependencies.

| Developer command | Purpose |
| --- | --- |
| `bun run verify --manifest` | Inspect candidate identity and sorted staged, unstaged and untracked paths. Compare with the approved file list; review actual diffs and new file contents separately. |
| `bun run verify --plan shell execution` | Preview the deduplicated command list without running tests |
| `bun run verify shell execution` | Test the named groups and write evidence |
| `bun run verify --plan --affected` | Inspect all workspace changes against HEAD, including untracked files |
| `bun run verify --affected` | Run mapped suites when the entire workspace belongs to the task |
| `bun run verify --plan --since BASE` | Preview the committed change from a full base commit ID to HEAD (not local edits) |
| `bun run verify --since BASE` | Verify that committed range in a clean CI checkout |
| `bun run verify automation docs` | Check tooling and documentation without product suites |
| `bun run verify --check UUID` | Compare an existing report with current files and commands without rerunning tests |

L2 is the official verification of the frozen candidate. Use explicit
groups in concurrent sessions. Unknown paths, including shared
controls without a mapping, require LEAD to choose the relevant groups.
Automatic selection stops on unmapped input. It cannot infer every dependency.
Never substitute a full run for missing scope. Serialize route generation and
pause writers while collecting evidence.

Reports in `.runtime/reports/UUID.json` contain the Git base, a SHA-256 digest
of non-ignored workspace files including tracked changes and untracked additions,
the selection, command results, test counts when applicable and environment.
Changing the base or any included file invalidates freshness. An in-flight
change detected at completion also fails verification. Ignored files and
external services are outside the digest. Report matching detects drift and
does not authenticate authorship. Review skipped tests and manual checks
separately. LEAD supplies QC the report and freshness result. Bind final review
to the proposed staged diff as well, since the workspace may include other edits.

Use `results[].elapsedMs` in new reports to compare command durations
across similar units (test-only, product fixes,
integration or tooling). Separate fixture and preflight failures from product
defects and review findings. Parallel durations overlap; do not sum them as
delivery time or treat fewer reports as success. L3 is full regression
with independent test discovery, not another diagnostic. Keep it in the
staged hook during migration. L4 verifies the packaged standalone artifact;
neither level substitutes for live or cross-platform evidence.

## Cross-feature verification

Developers apply the following checks to affected journeys and release candidates.
QC reviews their evidence. Release acceptance still requires full coverage.

Use the [acceptance inventory](../verification/conformance.md) to identify the assertions and
manual checks for each change. Run the [chip flow](../../tests/fixtures/flows/chip/README.md)
through the source server and the compiled executable. Run
`bun run test tests/integration/fixture-flow.test.ts` for the source server and
`bun run check:release` for the packaged checks, including the two
pseudo-terminals. Record live provider results separately.

Run the [workspace benchmark](../../benchmarks/workspace/README.md) on an idle
machine. A disconnected client invalidates the run. Check that a quiet SSE
stream retains manager identity without adding events or advancing revisions.
