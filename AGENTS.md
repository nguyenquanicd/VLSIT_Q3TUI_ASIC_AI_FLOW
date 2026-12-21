# Q3 Studio agent instructions

Q3 Studio is a local terminal application for authoring and running integrated
circuit design workflows. Reply in the user's preferred language. Write repository
content in English, preserving localization and external contracts.

## Before editing

1. Confirm the requested scope. Discussion and review do not authorize edits.
   Preserve user changes and inspect the working tree when Git is available.
2. Read the relevant [spec chapters](SPEC.md), [implementation decisions](docs/implementation/README.md)
   and assigned task, if present. The spec defines observable behavior. Discuss
   conflicts before changing requirements. Always keep the spec and implementation
   consistent. Verify behavior against the spec and include approved changes to
   the spec, implementation and tests in the same unit of work.
3. Before substantial source exploration, check for a CodeGraph index. If missing,
   run `codegraph init --local-only` from the repository root. Reuse an existing
   index and sync only when needed. Prefer CodeGraph for symbols, dependencies
   and impact analysis. Fall back to ordinary tools if unavailable.
4. Work on one independently verifiable outcome at a time. Keep implementation,
   relevant tests and documentation together. Avoid unrelated refactors.
5. Before implementation, present a file-by-file plan covering additions, edits,
   deletions, the purpose of each change and verification. Wait for explicit
   approval. Reuse an approved plan and discuss scope changes before proceeding.

## Implementation boundaries

- Follow the [module boundaries](docs/implementation/architecture.md#module-ownership)
  and [coding conventions](docs/implementation/conventions.md). Use strict TypeScript,
  Biome and the project-local tooling with compatible installed Bun and Node versions.
- Agree on the [client contract](docs/implementation/client-server.md) before
  implementing a screen. Use fixtures behind the same interface as the server.
  Keep server imports, persistence and authorization decisions out of the TUI.
- The product owner and lead develop the TUI together. Backend developers implement
  the agreed contract and submit verification evidence for independent review.
- For TUI work, read and follow the [UI guidelines](docs/ui-guidelines.md).
  Consult the [TCN skill](.agents/skills/tcn/SKILL.md) and
  [feature ownership guide](docs/implementation/tui.md). Discuss new product
  features before adding them.
- For keyboard or focus changes, follow the [keymap and focus rules](docs/implementation/tui.md#keymaps-and-focus-info)
  and verify the [interaction checklist](docs/implementation/testing.md#keyboard-and-focus-review).
- Compose [panel layouts](docs/implementation/tui.md#panel-layout) directly in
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
[acceptance rules](docs/implementation/testing.md). Review the diff and report
what changed, checks actually run, failures and limitations. Distinguish fixture
results from live integration and headless tests from terminal observations.

Developers submit work as Ready for Review. Only the independent reviewer marks
it Accepted. Follow the [delivery rules](docs/implementation/conventions.md#delivery-and-review).
Never discard, stash or commit unrelated work. Require explicit authorization
for commits, pushes and releases separately.
