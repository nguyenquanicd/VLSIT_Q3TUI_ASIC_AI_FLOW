---
id: ADR-0003
title: Delivery authority
status: accepted
authority: product-owner
date: 2026-12-22
supersedes: []
---

# Delivery authority

## Context

Routine delivery should proceed within the approved product scope.

## Decision

The lead may commit the reviewed unit after independent QC acceptance and successful staged regression. Push and release each require separate owner approval.

## Rationale

Automation can verify the staged candidate without another planning conversation.

## Consequences

Return changed candidates for renewed evidence and review. Align agent rules in the governance phase before activating this workflow.

See the [related guidance](../guidelines/conventions.md#delivery-and-review)
and [staged gate transition](ADR-0006-scoped-delivery.md#transition).
