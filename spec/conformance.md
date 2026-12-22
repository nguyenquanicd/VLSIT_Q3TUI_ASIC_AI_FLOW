# Conformance and Release Acceptance

## Coverage requirement

Acceptance for Q3 Studio v2.0.0 MUST cover 100% of the requirements in the
[v2.0.0 release scope](scope.md#release-and-compatibility). Use the independently
verifiable behaviors defined in this specification and its schemas as the coverage
inventory. Include the [initial CLI](cli.md) and all TUI workbenches.

For each requirement, record its specification reference, applicable cases, expected
observable outcomes, and results for the release candidate. A case may cover several
requirements when its assertions verify each one. A requirement is covered for release
acceptance when every applicable case has passed. Missing cases, unverified requirements,
and failures keep the release candidate from meeting the coverage requirement.

Coverage includes the observable success, rejection, and recovery outcomes defined
by each applicable contract.

The verification plan in [the verification inventory](../docs/verification/conformance.md) defines the acceptance cases and
their fixtures. For workflow execution, the plan MUST include conforming fixture flows
that the release candidate executes to completion. Verify each successful run against
the outputs, checks, and completion criteria of its fixture flow. Identify the fixtures
used by each case in the recorded results.

## LLM candidate checks

Run LLM acceptance on Linux or WSL 2. Use accounts and credentials supplied by the
tester. Through the Q3 backend, complete both an Assistant request and an LLM step
task with an API key, a ChatGPT subscription, and a Claude subscription. Use the
configured connection for each case and record the connection type, the candidate,
and the outcome. Keep credentials out of the evidence. An unrun live connection case
leaves its requirement unverified.

Use controlled provider responses to verify failures and transitions independently of
live account limits. Check the outbound model context when switching between a task and
a ticket. Exercise rate limits, quota reset, reauthentication, Pause and Resume,
application restart, and budget enforcement. Check both the model requests and the
recorded state, including the visible Activities, Problems, and Cost outcomes when
applicable.

## Coverage areas

| Specification | Behaviors to verify |
| --- | --- |
| [Product scope](scope.md) and [initial CLI](cli.md) | Project initialization and launch, authoring and running flows in the TUI, and workflow conformance across Q3, user, and third-party sources. |
| [Flow](flow.md), [Stage](stage.md), and [Step](step.md) | Definition schemas and versions, composition and resolution, parameters and overrides, dependencies, artifact declarations, task types and access, branching and loops, pass checks, output views, and gates. |
| [Workspace](workspace.md) | Discovery and project ownership, definition lookup, sites, paths, selected flow, definition updates, project-local state, and recovery and cleanup. |
| [Artifacts](artifacts.md) and [Flow execution](engine.md) | Artifact ownership and freshness, missing inputs, failed attempt outputs, execution scopes, parallel worktrees, scheduling, Git integration, manual edits, requests for changes, task continuation, and gate delegation. |
| [Tickets](tickets.md) and [Workflow interactions](interactions.md) | Routing, lifecycle, discussion and repair, shared answers, delegation and escalation, Reply and mentions, item review, and approval validity and attribution. |
| [Configuration and extensions](configuration.md) | Precedence, inheritance, validation, execution settings, external source trust, and SDK behavior through trusted extensions. |
| [Tool runtime](tools.md) | Tool bindings, commands, arguments, environment, setup, process supervision, outcomes, log parsing, monitoring, interruption, and retry. |
| [LLM selection and usage](llm.md) | Connection and model selection, session continuity, retries and recovery, usage and cost, and execution budgets. |
| [Application contract](application.md) | Shared operations and outcomes, execution ownership, snapshots, live updates, reconnect, and log reading positions. |
| [Terminal interface](tui.md) | Application frame, menus and keyboard controls, Home and drafts, Cost, and the navigation and behavior of every workbench. |
| [Assistant](assistant.md) | Shared operations, authoring guidance and validation, workbench context, conversation history and `/new`, step isolation, scoped requests, and delegated decisions. |
