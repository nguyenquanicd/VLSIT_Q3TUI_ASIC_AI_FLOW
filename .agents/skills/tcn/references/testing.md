# Verify a change

Read package scripts. Run route generation before checking new route types. In the starter run `bun run typecheck`, `bun test tests/components/button.test.tsx` (replace with the relevant suite), `bun run lint` and `bun run build`. In embedded projects run the host check and `bun run build:tui`. UI-only projects do not require router commands.

Use `testRender` from `@opentui/react/test-utils` with explicit width and height. Render a frame, send input inside React `act`, and assert visible cells, callback counts or focused ID. Destroy the renderer in `finally`. Include a narrow viewport and keyboard reversal. Distinguish headless assertions from actual terminal observations.
