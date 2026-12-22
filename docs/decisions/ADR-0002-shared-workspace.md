---
id: ADR-0002
title: Shared development workspace
status: accepted
authority: product-owner
date: 2026-12-22
supersedes: []
---

# Shared development workspace

## Context

Separate worktrees can diverge from the current plan and trigger intermediate commits.

## Decision

Use the main workspace by default. The lead assigns disjoint write scopes and serializes overlapping edits.

## Rationale

Developers share the index of project knowledge and installed dependencies.

## Consequences

Check existing changes before assignment. Never stage unrelated work. Use isolation only when coordinated by the lead.

See the [related guidance](../planning/README.md).
