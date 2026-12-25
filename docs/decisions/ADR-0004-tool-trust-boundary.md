---
id: ADR-0004
title: Task grants and trusted tool resources
status: accepted
authority: product-owner
date: 2026-12-25
supersedes: []
---

# Task grants and trusted tool resources

## Context

EDA commands often use a site installation, technology libraries, helper scripts
and a license service. These resources are not necessarily workflow artifacts.

## Decision

Enforce [task grants](../../spec/step.md#task-access) at Q3 Studio interfaces:
model file operations, SDK artifact access, artifact arguments and evidence
supplied to the model. An extension runner cannot widen a task's grants.

Trusted commands and scripts use their [configured environment](../../spec/tools.md#environment-settings)
and the operating system permissions of the account running them. Q3 Studio
does not sandbox their direct file or network access. Keep source trust checks,
working directory validation and process supervision in place.

## Rationale

Artifact declarations describe workflow inputs and outputs. Requiring every
site dependency to be an artifact would make shared flows depend on local
installation details without providing OS isolation.

## Consequences

Existing flows need no migration. Continue to declare files passed between
tasks as artifacts. Review trusted code and its outputs: a command can access
other files available to its account and can copy their contents into a report
or log. Use OS-level controls when stronger isolation is required. See
[tool runtime](../architecture/tool-runtime.md) for the supervision boundary.
