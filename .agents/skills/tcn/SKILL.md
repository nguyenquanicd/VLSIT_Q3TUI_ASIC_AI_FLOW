---
name: tcn
description: Build or modify React/OpenTUI terminal applications using TCN source-owned components, routing, themes and focus.
---

Read `tcn.json`, `package.json` and project instructions first. Resolve paths from the configured root and alias. Use the project's installed `tcn` executable with Bun.

Choose the relevant references before editing:

- [Configuration](references/configuration.md) and [CLI](references/cli.md): identify project mode, aliases and source ownership.
- [Architecture](references/architecture.md) and [features](references/features.md): decide where new code belongs.
- [Routing](references/routing.md): implement screens and typed navigation.
- [Components](references/components.md) and [interaction](references/interaction.md): find existing controls and preserve keyboard behavior.
- [State management](references/state-management.md) and [styling](references/styling.md): choose state owners and apply semantic colors.
- [Testing](references/testing.md): verify the changed behavior and report limits.

Run the project's typecheck and focused headless tests. Review keyboard navigation, clipping, mouse activation and focus restoration in a terminal when possible. State which checks ran.
