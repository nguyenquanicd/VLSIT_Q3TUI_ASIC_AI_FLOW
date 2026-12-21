# Contributing to Q3 Studio

Start with the [local setup](README.md#run-the-terminal-preview), the relevant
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

### Review and feedback preview

Run `bun run dev:flow` and select a step in Flow Tree. Use the Outputs tab
to review the content. Restart the preview to reset the in-memory project.

| Step | What to inspect |
| --- | --- |
| Specification | Open Outputs for a six-section UART specification. Four sections need review. Baud rate and Transmit handshake are confirmed. Frame format has a discussion ticket. Use Next to select it, then Approve to jump to Reset. |
| RTL Generation | Three pending metric rows, source files, a Markdown generation report with document feedback, and a previous worktree. Select text or source lines before opening feedback. |
| Synthesis | Three sections and 32 utilization rows across four pages. Five items are pending. Use Prev from the first file to reach the last row. Select Clock constraints or uart_bank_27 to open a linked ticket. The netlist group includes a long source file, an empty file and a binary file. |
| Timing Analysis | A manual gate ready for Approve Step with no review items. |
| Simulation | Open Log and select `sim - running`. Call 2 has 640 loopback frames. Scroll to the top and use Load more twice, then scroll to the bottom for Load more and Go to latest. Call 1 shows the reset timeout. Discuss and Request Changes target the invocation. |
| Formal Verification | A blocked step with no run. |

Set `Q3STUDIO_DEMO` before running `bun run dev` for these variants.
For example, in PowerShell run `$env:Q3STUDIO_DEMO='review-blocked'` and
then `bun run dev`. Clear the override with `Remove-Item Env:Q3STUDIO_DEMO`.

| Value | What to inspect |
| --- | --- |
| `review-blocked` | Approve All in Synthesis. The ticket on uart_bank_27 still blocks Approve Step. |
| `review-read-only` | Inspect the fully approved Specification and pending RTL Generation content and follow tickets without write controls. |
| `review-error` | Approve a single pending item to simulate a revision conflict. Reload reads the unchanged review state. |

## Verification and review

Run the relevant checks from the project root.

| Command | Checks |
| --- | --- |
| `bun run typecheck` | Route generation and TypeScript |
| `bun run lint` | Formatting and lint rules |
| `bun run test` | Route generation and automated tests |
| `bun run build` | Current terminal build |
| `bun run routes:generate && bun test tests/runtime/home.test.tsx` | Home screen smoke test |

Biome still lints TCN-managed files in `src/tui/components/ui/` and
`src/tui/lib/ui/` but leaves their formatting unchanged.

For terminal changes, also verify the affected interactions in a terminal when
available. For documentation, check relative links, anchors and the changed text.
Report the environment, actual results and remaining gaps. Separate existing
failures from regressions. See [verification](docs/implementation/testing.md) and
[review status](docs/implementation/conventions.md#delivery-and-review).
