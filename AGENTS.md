# Q3 Studio agent instructions

Q3 Studio is a local terminal application for authoring and running integrated
circuit design workflows. Reply in the user's preferred language. Write repository
content in English, preserving localization and external contracts.

Resume from [project state](docs/STATE.md) and follow the [team workflow](docs/guidelines/workflow.md).

For OpenCode, use the [Ensemble role and recovery guide](docs/guidelines/ensemble.md).
After compaction or session replacement, recover the task checkpoint and check
the current diff before resuming. Keep verification evidence bound to the candidate.

## Project structure

- `README.md` introduces the project, `SPEC.md` and `spec/` define product
  behavior, `CONTRIBUTING.md` explains contribution checks, and `AGENTS.md`
  records repository instructions. `CHANGELOG.md` holds unreleased changes
  and the versioned source of release notes.
- `src/` contains the product, including the client contract, server, CLI and
  TUI. `tests/` holds tests and isolated fixtures; `scripts/` holds project tools.

| Where | What belongs there |
| --- | --- |
| [Documentation index](docs/README.md) | Navigation only. |
| [Project state](docs/STATE.md) | Resume checkpoint, blockers and next action. |
| [Roadmap](docs/ROADMAP.md) | Sprint order, scope and exit criteria. |
| [Sprint plans](docs/planning/README.md) | Tasks, dependencies, assigned roles and status. |
| [Architecture](docs/architecture/README.md) | Implementation design and boundaries. |
| [Decisions](docs/decisions/README.md) | Durable choices and their rationale. |
| [Verification](docs/verification/README.md) | Sprint review evidence and coverage against the specification. |
| [Guidelines](docs/guidelines/workflow.md) | Team process, engineering conventions and review rules. |

- `.opencode/` and `opencode.json` configure project-local OpenCode; `.agents/`
  contains shared agent resources and skills; `.githooks/` contains versioned
  Git hooks.
- `.tcn/` contains TCN registry and schema metadata; `.tcn-router/` contains
  generated routes. `.codegraph/` is a local analysis index.
- `.runtime/` contains transient reports, logs and handoffs, never the
  authoritative project record. `.q3studio-dev/` is local trial state.
  `dist/` holds build output and `node_modules/` installed dependencies.

## Documentation responsibilities

LEAD keeps tracked [state](docs/STATE.md), the [roadmap](docs/ROADMAP.md) and
[sprint plans](docs/planning/README.md) synchronized at delivery, handoff and
when blockers change. Developers update assigned documentation with the work;
QC independently reviews the candidate and evidence. Record completed review
in a subsequent candidate. Use stable roles, relative links and durable
evidence, not local tool paths or agent/session identifiers. Discuss uncertain
deletions with the owner through LEAD; do not automatically archive plans.

## Before editing

1. Confirm the requested scope. Discussion and review do not authorize edits.
   Preserve user changes and inspect the working tree when Git is available.
2. Read the relevant [spec chapters](SPEC.md), [implementation decisions](docs/architecture/README.md)
   and assigned task, if present. The spec defines observable behavior. Discuss
   conflicts before changing requirements. Always keep the spec and implementation
   consistent. Verify behavior against the spec and include approved changes to
   the spec, implementation and tests in the same unit of work.
3. Before substantial source exploration, check for a CodeGraph index. If missing,
   run `codegraph init --local-only` from the repository root. Reuse an existing
   index and sync only when needed. Prefer CodeGraph for symbols, dependencies
   and impact analysis. Fall back to ordinary tools if unavailable.
4. Group related tasks by independently verifiable outcome and risk. Keep
   implementation, relevant tests and documentation together. Avoid unrelated
   refactors and separate delivery cycles for mechanical follow-up edits.
5. The owner approves product scope. Within it, LEAD approves the file-by-file
   plan, verification and role assignments. Reuse an approved plan. Refer product
   changes or decisions beyond delegation to the owner. Only LEAD delegates work.
   Use one writer per file in the shared workspace.

## Implementation boundaries

- Follow the [module boundaries](docs/architecture/architecture.md#module-ownership)
  and [coding conventions](docs/guidelines/conventions.md). Use strict TypeScript,
  Biome and the project-local tooling with compatible installed Bun and Node versions.
- Agree on the [client contract](docs/architecture/client-server.md) before
  implementing a screen. Use fixtures behind the same interface as the server.
  Keep server imports, persistence and authorization decisions out of the TUI.
- The owner sets UX direction. LEAD settles the technical contract. DEV_UI
  implements the TUI and fixtures. DEV_BE implements the server contract.
- For TUI work, read and follow the [UI guidelines](docs/guidelines/ui.md).
  Consult the [TCN skill](.agents/skills/tcn/SKILL.md) and
  [feature ownership guide](docs/architecture/tui.md). Discuss new product
  features before adding them.
- For keyboard or focus changes, follow the [keymap and focus rules](docs/architecture/tui.md#keymaps-and-focus-info)
  and verify the [interaction checklist](docs/guidelines/testing.md#keyboard-and-focus-review).
- Compose [panel layouts](docs/architecture/tui.md#panel-layout) directly in
  each route's `page.tsx`. Keep controls in the feature that owns their
  behavior. Import named components directly across features when necessary.
  Avoid cycles. Shared UI must remain independent of features and routes.
- Preserve TCN-managed source, generated routes, glyph sets, registry metadata
  and license notices. Reuse installed controls, focus handling and overlays.
- Validate external input at its boundary. Keep credentials out of project files,
  model context, logs and verification evidence. Isolate tests from real project data.

## Tools and verification

Use relevant skills only. Check installed versions before consulting Context7 for
uncertain library behavior. Use Playwright for browser work. Invoke Chrome DevTools
MCP only on explicit request. Use OpenTUI tests and a terminal for native UI work.

Follow the [check commands](CONTRIBUTING.md#verification-and-review) and
[acceptance rules](docs/guidelines/testing.md). Review the diff and report
what changed, checks actually run, failures and limitations. Distinguish fixture
results from live integration and headless tests from terminal observations.

Developers run assigned [preflight checks](docs/guidelines/testing.md#developer-preflight)
and fix scoped failures before sending READY and stopping writes. READY is
not acceptance evidence. LEAD checks the manifest and freezes the combined
candidate before authorizing feature verification.
Developers submit verified work as Ready for Review. Only the independent reviewer marks
it Accepted. Follow the [delivery rules](docs/guidelines/conventions.md#delivery-and-review).
QC reviews evidence without editing the candidate or running tests. Never discard,
stash or commit unrelated work. Only LEAD may commit after independent acceptance
and the [staged gate](docs/guidelines/workflow.md#review-and-delivery):
match the staged diff to the accepted candidate and recheck fresh affected
reports. Full regression belongs to integration CI, not every local commit.
Never bypass hooks. Push and release each need separate owner approval.
Follow the [branch and release checklist](CONTRIBUTING.md#branch-and-release-checklist).
Use reviewed PRs from `dev/<topic>` to `dev/candidate` and from there to
`main`. No direct integration pushes. LEAD writes the changelog; QC checks
it. Never infer permission to merge, tag or publish from a green build.
Only a separately approved stable version tag requests a draft. Publication
is manual and reserved for the owner.
