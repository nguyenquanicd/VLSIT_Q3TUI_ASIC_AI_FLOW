---
id: ADR-0001
title: Documentation structure
status: accepted
authority: product-owner
date: 2026-12-22
supersedes: []
---

# Documentation structure

## Context

Delivery plans and review history had accumulated in design documents.

## Decision

Separate architecture, guidelines, decisions, planning and verification. Keep the product specification at the repository root.

## Rationale

A new session can find the current plan without reading past reviews.

## Consequences

Update links with every move and validate them with `bun run check:docs`.

See the [related guidance](../README.md).
