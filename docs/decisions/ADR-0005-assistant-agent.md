---
id: ADR-0005
title: Assistant as an agent with working tools
status: accepted
authority: product-owner
date: 2026-12-25
supersedes: []
---

# Assistant as an agent with working tools

## Context

The Assistant shared the restricted inference path used by steps. Each model call
could request one listed operation, SDK tools were removed and results were lost
between turns. In a live trial, it could not read a legacy repository for a requested
migration. It then failed to create a definition and could not explain why.

## Decision

Run the Assistant in its own persistent OpenCode agent session, located in the project
checkout. Give it file, shell and web tools and expose Q3 operations as typed tools.
Guide its role through instructions. Use [permissions](../../spec/assistant.md#permissions)
to ask only before risky actions, with saved approvals and a `full` option.

Keep steps on their existing isolated path and [task grants](ADR-0004-tool-trust-boundary.md).
The engine continues to own gates, worktrees, revisions and evidence.

## Rationale

The Assistant represents the user, while a step produces evidence that needs a
controlled scope. An allowlist of commands was considered. In a trial it still prompted
for routine investigation because the model combines commands.

A disposable prototype using the pinned SDK and a Claude subscription read a Git branch,
created a definition accepted by the project validator, diagnosed a failing tool,
respected a rejected deletion and kept its context after the host restarted.

## Consequences

Shell commands have the user's operating system permissions. Prompts and permission
rules reduce mistakes but do not contain a hostile command. The prototype does not
cover API key or ChatGPT connections, web tools, budget holds during a turn, steering
or the packaged executable. Verify these before delivery. Assistant acceptance requires
a live model because injected replies did not reveal the original failure.
