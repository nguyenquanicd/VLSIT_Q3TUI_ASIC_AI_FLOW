# Persistence

The project server owns one SQLite database per project under
[`.q3studio/state/`](../../spec/workspace.md#local-state-layout). Use direct SQL through
`bun:sqlite`. Version the schema from the first migration and test upgrades against
existing records before accepting work.

| Store | Owns |
| --- | --- |
| SQLite | Sessions, executions, attempts, checkpoints, tickets, reviews, conversations, usage, budgets and references to evidence. |
| Filesystem | Definitions, configuration, resources, artifacts, tool logs, caches and backups. |
| Git | Revision history, worktree bases, pending commits and integration into the execution target. |

Keep log contents and large artifacts in files. Index them by stable work identities.
Keep project-local run data out of version control. Follow the workspace rules for
user-wide and project definitions and the configuration rules for session overrides.

## Recovery across stores

Group related database writes in a transaction. A transaction cannot cover a Git merge
or a tool process. Record enough information before an external effect to identify
the attempt and inspect its outcome on restart. Publish a completed result only after
its required evidence is durable.

For example, if Git advanced the target before the database recorded integration,
compare the target with the prepared commit and recorded base. Record a confirmed
integration once. Preserve unresolved work for inspection if the result is ambiguous.
Apply the [recovery and cleanup rules](../../spec/workspace.md#recovery-and-cleanup)
before deleting a worktree or releasing a reference.
