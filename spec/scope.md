# Product Scope

## Application and workflow focus

Q3 Studio is an application for authoring and running workflows. In v2.0.0, users can
[initialize projects and launch the TUI from the command line](cli.md), then author
and operate workflows in the [terminal interface](tui.md).

Integrated circuit design, including flows from specification to GDSII, guides product
priorities. Each flow defines its own steps, outputs, checks, and completion criteria.
For workflow execution, [release acceptance](conformance.md#coverage-requirement) uses
fixture flows to verify the engine's behavior.

## Supported platforms and prerequisites

Q3 Studio supports Linux, Windows, macOS, and WSL 2. Git must be installed and
available on the system path before using Q3 Studio.

## Release and compatibility

Q3 Studio v2.0.0 succeeds the Q3TUI implementation on the `main` branch of
`VLSIT_Q3TUI_ASIC_AI_FLOW`. This specification is the sole compatibility target for
the release, including its workflow, workspace, and execution contracts. The development
team ports legacy flow definitions to the current Q3 Workflow Spec before using them with
v2.0.0.

## Authoring and execution

The Q3 Workflow Spec is the workflow definition contract within this product specification.
Q3 Studio MUST support creating and editing `FLOW.md`, `STAGE.md`, and `STEP.md` definitions as
specified by the [workflow format](flow.md#definition-files).

Q3 Studio MUST accept conforming workflows from Q3, users, and third parties. Every workflow,
including a third-party workflow, MUST conform to the Q3 Workflow Spec before it can execute.
Apply the same validation rules regardless of origin. Reject a nonconforming workflow before
execution and report the offending definition and declaration so the author can correct it.

In v2.0.0, STEP models can ask the user, the Assistant or another eligible step
for help through a [ticket thread](tickets.md#questions-and-routing). A step can
report a finding directly to another step for investigation. The engine enforces
routing, artifact permissions and repair authorization throughout the exchange.

## Official Q3 packages

| Package | Purpose |
| --- | --- |
| Q3 Flow | The official Q3 package of flows, stages, steps, skills, and supporting resources. |
| Q3 IP | The official Q3 package of reusable IP. A workflow can use the IP its project selects. |

## Acceptance

- A user can create and later edit a flow, stage, and step definition with Q3 Studio.
- The same validation rules accept a conforming workflow from Q3, a user, or a third party.
- A third-party workflow that violates the contract reports the offending declaration before
  any of its steps execute.
- A selected flow's declarations determine its steps, checks, and completion criteria.
