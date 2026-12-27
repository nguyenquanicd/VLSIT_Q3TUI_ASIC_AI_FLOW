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

Schema 15 adds the Assistant's saved permission rules and the diffs of applied
changes, keyed by operation ID. Operations stored by earlier versions load with
kind `operation`, text offset 0 and no output or diff.

Schema 16 adds bounded, sanitized operation output and the Agent SDK session
kept for each conversation and model connection, with the last reply that session
has seen. Conversation history and recorded activity remain authoritative.

The SDK session database is project state, one per connection, at
`.q3studio/state/assistant/<connection key>.db` in a 0700 directory, with 0600
files and its account marker and lock beside it. It holds no key or token; the
login stays in the connection's `accounts.db` in the private user home, which
holds logins only. No code creates a session there; sessions left by earlier
versions are deleted once no other process has the file open. It is a disposable cache of the
conversation: it needs no migration or backup, and a moved or copied project is
seeded again from Q3 history. Nothing else about the conversation is kept in the
user home, apart from what the Claude CLI writes in its own configuration
directory.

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

After durable publication, use persisted ticket assignments to hold cleanup of
the managed checkout and default tool scratch. Query by the ticket's original
`context.workId` across executions, not by current execution, recipient or
blocking flag. All statuses except `done` hold cleanup. Recheck the persisted
state after the last assigned ticket becomes `done` and during recovery; apply
the existing removal guards. Publication does not wait for this cleanup, and
a later ticket does not recreate a removed checkout.
