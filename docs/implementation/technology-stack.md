# Technology stack

| Area | Choice | Role |
| --- | --- | --- |
| Language | Strict TypeScript | Share contracts across the client and server. |
| Application | Bun | Run both processes, install dependencies and build the executable. |
| TUI | TCN 0.4.0, tcn-router, React and OpenTUI | Local UI source, routing and terminal rendering. |
| UI state | React and Zustand | Local interaction state and shared UI subscriptions. |
| Storage | bun:sqlite and Git CLI | Transactional project records and versioned worktrees. |
| Definitions | yaml, Ajv, unified and remark-parse | Parse frontmatter and Markdown, validate schemas and locate diagnostics. |
| AI | OpenCode SDK and internal plugin | Provide agent execution and provider access. |
| Quality | bun:test and Biome | Run tests and enforce formatting and lint rules. |

Use the compatible Bun and Node installations available on the machine. Node supports
CLI tooling. Use project-local TCN scripts to avoid an unrelated global CLI. Record
the actual tool versions in verification evidence. Resolve dependencies through
[package.json](../../package.json) and the lockfile as modules are added.

## Packaging

The [TCN configuration](../../tcn.json) sets the TUI root and router. Generate route
metadata before typechecking and building. Include the manifest in the application
build so launching from a user's project needs no source checkout or route generation.
Verify the final executable from a separate directory with Git available. A successful
TUI build alone establishes only the frontend build.
