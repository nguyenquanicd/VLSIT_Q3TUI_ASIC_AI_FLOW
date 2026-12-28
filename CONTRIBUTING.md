# Contributing to Q3 Studio

Start with the [local setup](README.md#try-q3-studio), the relevant
[product requirements](SPEC.md) and the [implementation guide](docs/architecture/README.md).
Agree on an observable outcome and its acceptance checks before changing behavior.
Before pushing, follow the [branch and release checklist](#branch-and-release-checklist).

## Branch and release checklist

**Merge integrates code. A version tag requests a draft. Only the owner publishes.**
These are separate decisions. Write access is not approval.

1. **Develop on `dev/<topic>`.** Keep each accepted change in its own
   commit. Give LEAD a short user-facing summary and any known limitations.
   Push only the approved development branch. Never push directly to
   `dev/candidate` or `main`, force-update shared history or move release tags.
2. **Open a PR to `dev/candidate`.** Include scope, affected tests, evidence
   and limitations. Wait for review and green Linux CI on the latest revision.
   An authorized maintainer merges. Until maintainers coordinate the switch
   from `develop`, ask for the integration target; do not rename branches
   or bypass integration by targeting `main`.
3. **Prepare a version through review.** LEAD maintains English entries under
   `## Unreleased` in [CHANGELOG.md](CHANGELOG.md). When the owner selects
   a version, move only included entries into a dated section below it.
   Use a development PR to update the candidate. QC checks the notes against
   the included changes, including known issues. Example format only:

   ```markdown
   ## Unreleased

   ## [2.0.0] - 2026-12-28

   ### Fixed
   - Preserve unsaved Flow Manager edits when the file changes on disk.
   ```

   Preview the exact Markdown locally before requesting review. Replace
   the example version with the approved one. This creates no tag and
   contacts no service; the output file must not already exist.

   ```sh
   preview=$(mktemp -d) &&
     bun scripts/ci/release-notes.ts v2.0.0 CHANGELOG.md "$preview/notes.md" &&
     cat "$preview/notes.md"
   ```

4. **Open `dev/candidate` → `main` as a PR.** Require independent review,
   full regression and standalone verification before a maintainer merges.
   Wait for the separate successful Linux CI **push** run on the actual
   `main` commit. For the first rollout, the updated workflow must itself
   complete on `main` before tagging. A PR, manual run or older workflow
   without the main-branch verification marker does not qualify.
   Branch builds produce artifacts, not releases.
5. **Tag only with explicit owner approval for the version and SHA.**
   An authorized maintainer creates and pushes just the new `vMAJOR.MINOR.PATCH`
   tag at that verified `main` tip. Do not push all tags. Tags are public
   in this repository even while the release is a draft. CI verifies the
   target, repeats full checks, rebuilds and tests Linux x64, and uses the
   matching dated section body as release notes. Missing, duplicate or empty
   notes block the draft. Never substitute `Unreleased` or another version.
6. **Owner reviews and publishes manually.** Compare the tag, SHA, notes,
   `build-info.txt`, archive and `SHA256SUMS`. On failure, inspect the run
   and any partial draft. Never publish incomplete assets, overwrite a
   release or retarget a tag to repair it. Correct source through PRs and
   obtain approval for a new version if the commit must change.

Maintainers: before rollout, restrict updates to integration branches to
reviewed PRs with required CI, restrict `v*` tag creation to authorized
releasers, and block tag updates and deletion. Confirm Actions permissions.
These are repository settings, not protections installed by this workflow.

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
describes when integration CI takes over full regression. Check the
[activation checklist](docs/planning/S09-verification-delivery.md#activation-checklist)
before using scoped checks as the sole local test gate. Local commits
do not trigger GitHub Actions or imply permission to push.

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
Only a [new approved version tag](#branch-and-release-checklist) can trigger
a draft. Manual runs and branch pushes never create one.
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
