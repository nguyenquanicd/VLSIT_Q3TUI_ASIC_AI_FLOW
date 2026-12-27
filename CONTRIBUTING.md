# Contributing to Q3 Studio

Start with the [local setup](README.md#try-q3-studio), the relevant
[product requirements](SPEC.md) and the [implementation guide](docs/architecture/README.md).
Agree on an observable outcome and its acceptance checks before changing behavior.

## Working on the client

Use the [client boundary](docs/architecture/client-server.md) for both fixtures
and live data. Keep UI behavior independent of the data source. When a screen
reveals a missing operation or failure case, update the agreed contract and its
fixture together before handing off backend work.

Follow [feature ownership](docs/architecture/tui.md#feature-ownership). For example,
the shell title bar imports the flow selector from workflow and the cost indicator
from cost. A new place to display a control does not change its owner.

For manual TUI checks, use `bun run dev` with the real project server. The
[chip flow fixture](tests/fixtures/flows/chip/README.md) documents the offline
integration and release checks for result review and Git publication.

## Verification and review

Follow the [team workflow](docs/guidelines/workflow.md). From the project
root, use [developer preflight](docs/guidelines/testing.md#developer-preflight)
to fix scoped failures before READY. Run affected suites on the frozen
candidate and report evidence for independent QC.
Inspect `bun run verify --plan --affected` before running scoped checks.
Keep a separate commit for each accepted feedback unit. The
[delivery transition](docs/decisions/ADR-0006-scoped-delivery.md#transition)
describes when integration CI takes over full regression.

| Command | Checks |
| --- | --- |
| `bun run dev` | Open the [isolated development project](README.md#try-q3-studio); reload the TUI on changes under `src/tui/` |
| `bun run typecheck` | Route generation and TypeScript |
| `bun run lint` | Formatting and lint rules |
| `bun run format` | Apply formatting with Biome |
| `bun run test` | Route generation and automated tests |
| `bun run check:docs` | Validate local documentation links, decisions and task dependencies |
| `bun run verify --preflight PATH...` | Check selected source files with Biome and typecheck the project without generating routes |
| `bun run verify --diagnose TEST_FILE [NAME]` | Run a mapped file, optionally filtering by a literal test name fragment; no acceptance report |
| `bun run verify --manifest` | List changed paths and identify the workspace candidate |
| `bun run verify --plan FEATURE` | Preview [feature verification](docs/guidelines/testing.md#feature-verification). Omit `--plan` to run and record evidence |
| `bun run verify --check UUID` | Validate a passing report against current files and commands without rerunning tests |
| `bun run check` | Full regression covering docs, route generation, typecheck, lint and all tests (eight Bun workers across files) |
| `bun run build` | Build the standalone TUI and server in `dist/q3studio` |
| `bun run check:release` | Build and check the standalone CLI, TUI, server and workers |

For [OpenCode team setup](docs/guidelines/ensemble.md), use the project role
files and local provider settings. Review the effective hooks path with
`git config --get core.hooksPath`. Preserve existing hooks. The
[versioned transition hook](.githooks/pre-commit) runs `bun run check` on
the staged tree. If the active delivery policy requires it and it is
missing, stop and resolve checkout setup before committing. Never bypass
a hook. The hosted policy requires no new client-side hooks.

## Linux CI

The [workflow](.github/workflows/ci.yml) scopes ordinary `dev/**` pushes
to the previous tip. For a new branch it tries a merge base with
`dev/candidate`, then `develop`, then `main`. Missing history requires a
full run. For an ordinary development push with identical base and HEAD
trees, CI reports no changed files and retains lint and type checking.
The local verifier still rejects empty selections. Review a committed range locally with
`bun run verify --plan --since <full-base-commit-id>`. For workspace edits,
use `--plan --affected` instead. Check for shared consumers before treating
the plan as complete.

Pushes and pull requests targeting `dev/candidate` or `main`, and manual
runs, use full Linux x64 regression and `bun run check:release`. The
standalone artifact contains the tested executable in a tar archive,
its checksum and build metadata. Download it within 14 days and run
`sha256sum -c SHA256SUMS` before extraction. Treat PR artifacts as untrusted.
Only a successful push to `main` can prepare a release draft; review the
commit, version, assets and release notes before authorizing publication.
See the [rollout checks](docs/verification/reviews/S09.md#pipeline).

For a focused diagnostic, run `bun run verify --diagnose tests/runtime/home.test.tsx`.
The dev command never reloads the backend. Press Ctrl+C to stop the TUI, watcher
and dev server, then run `bun run dev` again to load backend changes.

Biome still lints TCN-managed files in `src/tui/components/ui/` and
`src/tui/lib/ui/` but leaves their formatting unchanged.

For terminal changes, also verify the affected interactions in a terminal when
available. For documentation, check relative links, anchors and the changed text.
Report the environment, actual results and remaining gaps. Separate existing
failures from regressions. See [verification](docs/guidelines/testing.md) and
[review status](docs/guidelines/conventions.md#delivery-and-review).
