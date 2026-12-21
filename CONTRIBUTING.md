# Contributing to Q3 Studio

Start with the [local setup](README.md#try-q3-studio), the relevant
[product requirements](SPEC.md) and the [implementation guide](docs/implementation/README.md).
Agree on an observable outcome and its acceptance checks before changing behavior.

## Working on the client

Use the [client boundary](docs/implementation/client-server.md) for both fixtures
and live data. Keep UI behavior independent of the data source. When a screen
reveals a missing operation or failure case, update the agreed contract and its
fixture together before handing off backend work.

Follow [feature ownership](docs/implementation/tui.md#feature-ownership). For example,
the shell title bar imports the flow selector from workflow and the cost indicator
from cost. A new place to display a control does not change its owner.

For manual TUI checks, use `bun run dev` with the real project server. The
[chip flow fixture](tests/fixtures/flows/chip/README.md) documents the offline
integration and release checks for result review and Git publication.

## Verification and review

Run the relevant checks from the project root.

| Command | Checks |
| --- | --- |
| `bun run dev` | Open the [isolated development project](README.md#try-q3-studio); reload the TUI on changes under `src/tui/` |
| `bun run typecheck` | Route generation and TypeScript |
| `bun run lint` | Formatting and lint rules |
| `bun run format` | Apply formatting with Biome |
| `bun run test` | Route generation and automated tests |
| `bun run check` | Generate routes once, then typecheck, lint and test |
| `bun run build` | Build the standalone TUI and server in `dist/q3studio` |
| `bun run check:release` | Build and check the standalone CLI, TUI, server and workers |

For a focused test, run `bun run test tests/runtime/home.test.tsx`.
The dev command never reloads the backend. Press Ctrl+C to stop the TUI, watcher
and dev server, then run `bun run dev` again to load backend changes.

Biome still lints TCN-managed files in `src/tui/components/ui/` and
`src/tui/lib/ui/` but leaves their formatting unchanged.

For terminal changes, also verify the affected interactions in a terminal when
available. For documentation, check relative links, anchors and the changed text.
Report the environment, actual results and remaining gaps. Separate existing
failures from regressions. See [verification](docs/implementation/testing.md) and
[review status](docs/implementation/conventions.md#delivery-and-review).
