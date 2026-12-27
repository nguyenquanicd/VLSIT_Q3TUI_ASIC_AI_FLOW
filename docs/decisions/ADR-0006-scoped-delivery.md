---
id: ADR-0006
title: Scoped local verification and hosted regression
status: accepted
authority: product-owner
date: 2026-12-27
supersedes: []
---

# Scoped local verification and hosted regression

## Decision

Keep [delivery authority](ADR-0003-delivery-authority.md) with LEAD. Move the
full-suite requirement to integration CI after the transition below. The
local staged gate then consists of exact candidate comparison, current
affected verification and independent acceptance. Commit each reviewed
feedback unit separately; board completion never authorizes delivery.

Run scoped checks on development pushes. Require full offline regression
and a tested standalone build for `dev/candidate` and `main`, including
pull requests targeting them. A successful main push may prepare a draft
for that exact revision, never publish it. A draft is not release acceptance.
An authorized push and an authorized publication are distinct decisions.

## Transition

Apply the existing staged full regression to the migration itself. Do not
disable or bypass installed hooks. Before retiring the mandatory local
regression, maintainers must confirm hosted checks and adopt the new policy
in the checkout's governing instructions. Until then retain the staged
full gate. No new local hook is required by the hosted policy.

## Rationale

Selecting every feature that consumes an edited test can make an isolated
rendering change run most of the project. Select a changed test directly,
keep cross-feature checks for shared source and rely on independent full
test discovery at the integration boundary. A missing mapping is a visible
planning error, not permission to skip a change.
