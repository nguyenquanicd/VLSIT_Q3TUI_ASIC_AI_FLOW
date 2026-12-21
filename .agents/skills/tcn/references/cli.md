# Safe command sequence

Run the installed CLI from the directory containing `tcn.json`. Use `tcn list`, `tcn list --icons`, `tcn add button --dry-run`, then `tcn add button`. An existing file is not permission to overwrite it. Inspect `tcn diff button`, merge conflicting local edits deliberately and preserve `.tcn/manifest.json`. Remove references before `tcn remove button --dry-run`. Shared dependencies must remain available.

For new projects use `tcn init dashboard`; for an existing host preview `tcn init --root src/tui --alias @tui --dry-run`. Omit the router with `--no-router`. `--no-install` skips dependency installation, not source writes. `tcn skills add`, `update` and `remove` manage only tracked project skill files. Do not bypass a local-edit conflict by deleting metadata.
