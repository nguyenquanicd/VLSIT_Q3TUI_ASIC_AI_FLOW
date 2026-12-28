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
pull requests targeting them. Integrate by reviewed PR only. A successful
main push builds an artifact, not a draft. Only a separately approved new
stable version tag at the verified main tip requests a draft. Match the tag
to one dated changelog section, verify the build again and fail closed if
the target or notes cannot be verified. The owner publishes manually.
See the [release checklist](../../CONTRIBUTING.md#branch-and-release-checklist).

## Transition

The owner approved scoped local commits on 2026-12-28, independently of
permission to push. This approval sets the target policy; it is not evidence
that hosted checks have run. Record activation separately in the
[S09 plan](../planning/S09-verification-delivery.md#activation-checklist).

The owner confirmed team agreement after the successful
[development push](../verification/reviews/S09.md#pipeline). The migration
adopts this policy in the governing instructions. It requires independent
review and the existing full staged regression. Scoped delivery takes effect
for subsequent commits. Do not disable or bypass installed hooks. No new
local hook is required by the hosted policy.

## Rationale

Selecting every feature that consumes an edited test can make an isolated
rendering change run most of the project. Select a changed test directly,
keep cross-feature checks for shared source and rely on independent full
test discovery at the integration boundary. A missing mapping is a visible
planning error, not permission to skip a change.

Separating integration from tagging avoids a draft per merge. Keeping the
notes in the tagged source makes them reviewable alongside the changes.
