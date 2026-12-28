# Flow Definition

## Definition files

A `FLOW.md` file describes a flow that its author has assembled and configured.
The flow ID comes from the directory entry name, as defined in
[Workflow Definition Storage](workspace.md#definition-storage).

The file starts with YAML frontmatter between two lines containing `---`.
Q3 Studio uses the frontmatter to resolve and run the flow. The Markdown body
is for human readers only. Authors can use it to explain when to choose the
flow, which files to prepare and what results to expect.

## Common metadata

These fields apply to `FLOW.md`, `STAGE.md`, and `STEP.md`.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `schema_version` | Integer | Yes | Selects the format version used to read and validate the file. This version uses `1`. |
| `version` | `MAJOR.MINOR.PATCH` string | Yes | Identifies a content revision of the definition. |
| `display_name` | String | No | Sets a readable label in Q3 Studio. The directory entry ID is the default. |
| `description` | String | Yes | Summarizes the work so users can choose the right flow. |

## Definition versions

`schema_version` identifies the authoring format governed by this specification and
is independent of the [Q3 Studio release version](scope.md#release-and-compatibility).
The author assigns `version` independently to each flow, stage, and step definition.
Its three components are non-negative decimal integers written without leading zeroes.

Starting with `1.0.0`, the author MUST increment the definition version according to
the effect on its published contract. This contract includes the declared inputs,
outputs, parameters, and behavior that callers can rely on.

| Component | Change |
| --- | --- |
| MAJOR | An incompatible change, such as renaming a required artifact ID or adding a required parameter. Reset MINOR and PATCH to zero. |
| MINOR | A compatible addition or a deprecation, such as adding an optional parameter with a default that preserves existing behavior. Reset PATCH to zero. |
| PATCH | A compatible correction, such as fixing a report parser to meet the existing contract. |

Versions `0.x.y` are for initial development without a stable compatibility guarantee.
A published version identifies fixed contents. Publish a change under a new version.
Q3 Studio validates version syntax. The author is responsible for choosing the increment
that matches the change. These rules use the three-component form of
[Semantic Versioning 2.0.0](https://semver.org/).

## Stage composition

`stages` is a required list with at least one entry. Each entry is either a
stage name or a mapping with exactly one key, the stage name. Use the short
form for a stage that needs its default settings. Use the mapping to configure
that stage for this flow.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `as` | Stage instance ID | No | Names this use of the stage, for example `dv_uvm`. The default is the stage name written in the entry. |
| `with` | Map from parameter name to value | No | Assigns parameters declared in `STAGE.md`, such as selecting UVM for `dv`. An omitted parameter uses the stage default when available. |
| `drop` | List of step instance IDs | No | Omits selected step instances from this use of the stage, such as a coverage summary step. |
| `overrides` | Map from step instance ID to options | No | Changes the parameters, approval rule or execution order of an active step in this stage. |

A flow MAY use a stage definition more than once. Stage instance IDs MUST be
unique within the flow. When reusing a stage, configure its artifact IDs and
output paths with [step parameters](step.md#artifact-parameters) so each artifact
has a single active source. The order of `stages` determines display order.
Dependencies between steps determine execution order across stages.

## Step overrides

Each key in `overrides` MUST identify an active step instance in the enclosing
stage instance. If a step definition is used more than once, the override
applies only to the instance with the specified ID in that stage instance.
`drop` also uses local step instance IDs.

A step instance ID is unique within its stage instance. A `run_after` entry
can use `stage_id.step_id` to select a particular step instance. A short ID
such as `smoke` is valid when exactly one active step in the flow has that ID.
Stage and step instance IDs MUST be nonempty and reserve `.` for the
separator in a qualified reference.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `with` | Map from parameter name to value | No | Assigns parameters declared in `STEP.md`, such as a high optimization level for `asic_synth`. These values take precedence over assignments for the same instance in `STAGE.md`. |
| `gate` | `manual`, `auto` or `unattended` | No | Selects the approval rule for this step instance. For example, `manual` requires the user to approve the ASIC synthesis result. |
| `model` | Model reference | No | Selects the provider or gateway and model for this step instance's LLM tasks. See [LLM Selection](llm.md). |
| `run_after` | List of step instance references | No | Requires the listed steps to complete, including any required approval, before this step can start. References can select steps in other stages. |
| `next` | Step reference, terminal or ordered choices | No | Replaces the instance's stage transition, including all conditions and reasons. |

Use `run_after` when the outcome of an earlier step determines whether a later
step should run. For example, `smoke` and `asic_synth` both read RTL, so artifact
dependencies can allow them to run in parallel. Set `run_after: [smoke]` on
`asic_synth` to wait for the smoke test to pass before running synthesis. Files
that a step reads are declared in its `inputs`.

## Step branches

Omitting `next` inherits the stage declaration. With neither declaration,
retain ordinary scheduling. A direct string selects one target. Otherwise
use ordered entries with `when` and `step`, ending in exactly one `otherwise`
target. Any entry may include a nonempty `reason`. The first true condition
wins. A single `otherwise` can explain an unconditional jump.

```yaml
stages:
  - rtl
  - verification:
      overrides:
        lint:
          next:
            - when: lint_report.fatal > 0
              step: $fail
              reason: Manual investigation required.
            - when: lint_report.errors > 0
              step: rtl.generate_rtl
            - otherwise: verification.simulation
```

Resolve targets across the active flow after parameters, `when`, `drop`
and overrides. Use unique short step IDs or qualified `stage.step` instance
IDs. Reject unknown and ambiguous targets. `$end` and `$fail` terminate
only this branch, successfully or unsuccessfully respectively. They are
not step invocations. A successful check or approval on the source does
not turn `$fail` into a successful branch.

Conditions may reference only the current step's effective parameters,
declared JSON artifacts it reads or produces, and its own applicable tool
results (for example `lint.exit_code` for an invocation named `lint`).
`invocation.exit_code` uses the last applicable tool call in this run.
Use a short operand such as `lint_report.errors` or `mode` when unambiguous.
Explicit prefixes are `inputs`, `outputs`, `modifies` and `parameters`.
For a prefixed artifact reference, use the longest declared ID ending at
a dot boundary that leaves a field to read. For example, if both `lint`
and `lint.report` are outputs, `outputs.lint.report.errors` reads `errors`
from `lint.report`. Reject ambiguous shorthand rather than guessing.
An artifact reference uses one JSON file at step completion, including
for an input modified by this step. Use dotted fields, JSON scalars,
`==`, `!=`, `<`, `<=`, `>`, `>=`, `in` with a list, `not`, `and`, `or`
and parentheses. Do not execute code or coerce types. Validate syntax and
references at load. Missing, invalid or ambiguous evidence and type errors
on evaluation are errors, not a false condition or permission to fall back.
See [branch execution](engine.md#step-branch-execution).

## Artifact sources

`sources` is an optional map keyed by artifact ID. Use it to bind an artifact
to existing files, such as input documents or RTL from an earlier flow. Steps
reference the selected files by artifact ID.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `paths` | List of paths or glob patterns | Yes | Selects the files in the artifact. The list MUST contain at least one item. |
| `excludes` | List of paths or glob patterns | No | Removes files from the selected set, such as drafts in a reference directory. Defaults to `[]`. |
| `writable` | Boolean | No | Allows a step that declares `modifies` to update the supplied files in place. Defaults to `false`, which makes the source read-only. |

Relative paths in `paths` and `excludes` follow the
[workspace path rules](workspace.md#paths-and-resources). Q3 Studio combines the
files matched by `paths` and removes those matched by `excludes`.

Each artifact has one active source. When `sources` selects existing files for
an artifact the flow can generate, those files become the source. The `sources`
keys refer to the effective artifact IDs after parameter substitution.

A source can replace all or part of a step's active output set. Skip generation
of the replaced outputs and preserve the supplied files. For partial substitution,
the flow MUST select work that can generate the remaining outputs while preserving
the supplied files. If the resolved declarations show that a required invocation
would write a replaced output, flow validation MUST report the step, invocation,
and artifact and block execution. If the conflict can only be established during
execution preflight, report the unsupported substitution and block the affected
step before launch.

Dependent steps MUST wait for the checks and approvals that apply to the
selected source. If a required check lacks evidence, report the missing evidence
and withhold the result from consumers. A fully supplied output set still needs
source validation and any required approval.

## Validation and completion

Q3 Studio MUST validate the frontmatter against the
[FLOW.md JSON Schema](schemas/flow.schema.json), then resolve references and
validate the assembled flow.

1. Resolve stage parameters, evaluate stage conditions, and apply `drop`.
2. Apply the active step overrides and resolve step parameters.
3. Evaluate the step's conditions, then substitute
   [artifact parameters](step.md#artifact-parameters) in the active declarations.
4. Validate the resulting artifact IDs and [source substitutions](#artifact-sources),
   then build dependencies.
5. Check active tool bindings and declarative arguments under the
   [tool validation rules](tools.md#tool-checks-and-environment-setup).

Q3 Studio validates [ticket routing](tickets.md#questions-and-routing) at runtime
against the resolved flow.

- Each referenced stage MUST exist. Every stage instance ID MUST be unique in
  the flow, and every step instance ID MUST be unique in its stage instance.
- Each ID in `drop` MUST belong to the enclosing stage instance. Each key in
  `overrides` MUST select one of its active step instances.
- Each reference in `run_after` MUST identify exactly one active step instance
  in the flow. An ambiguous short ID MUST be reported with its matching
  qualified IDs.
- Parameter values MUST satisfy their stage or step declarations.
- Each required input MUST have a source on every path that reaches its
  consumer. Reject a branch that can bypass the only required producer.
  The prerequisite graph MUST be acyclic. Control returns and inferred
  [feedback inputs](step.md#input-artifacts) are not prerequisite edges.
- Two active producers of the same effective artifact ID are an error. Report
  both step instances. A required input with a declared source that matches no
  files at execution time is reported as missing input.
- Check resolved output paths for [overlapping write claims](artifacts.md#overlapping-write-claims).
- After applying `drop` and step selection conditions, the flow MUST have at
  least one active step.

A flow is complete when every required step on the selected paths has passed or has a valid source
validation result on its current inputs, and all required approvals are
complete and no selected branch failed. A stale result on a required path
means the flow still has work to do. The engine
evaluates a scoped [flow execution](engine.md#freshness-and-execution-outcomes)
against its requested goal.

## Local customization

An author can customize a shared flow by copying it into an editable definition and
changing its `FLOW.md`. Per-instance settings are declared in the copied flow.

## Example `flows/vlsit/FLOW.md`

The `dv` stage declares `testbench` and includes `coverage_summary`. The
`synthesis` stage declares `target` and contains `asic_synth`, which declares
`optimization_level`. The `sanity` stage contains `smoke`. The `spec` step reads
the document set with artifact ID `intent`.

```markdown
---
schema_version: 1
version: "1.0.0"
display_name: VLSIT ASIC Flow
description: Define requirements, build RTL, verify the design and run ASIC synthesis.
stages:
  - spec
  - rtl
  - dv:
      as: dv_uvm
      with:
        testbench: uvm
      drop: [coverage_summary]
  - sanity
  - synthesis:
      with:
        target: asic
      overrides:
        asic_synth:
          with:
            optimization_level: high
          gate: manual
          run_after: [sanity.smoke]
sources:
  intent:
    paths:
      - spec/intent.md
      - spec/references/**/*.md
    excludes:
      - spec/references/drafts/**
    writable: false
---

# VLSIT ASIC Flow

Place the design intent in `spec/intent.md` and supporting documents in
`spec/references/`. Review the ASIC synthesis result at its manual gate.
```

## Acceptance

- Two uses of a stage have distinct qualified step IDs. A short reference that
  matches both reports both full IDs.
- A `run_after` target excluded by `when` is reported during resolution.
- Two uses of one stage can resolve to separate output IDs, paths, and model selections
  based on each instance's configuration.
- Partial source substitution preserves the supplied files and produces the remaining outputs.
  A flow that supplies its netlist but selects an invocation that must write both the
  netlist and a required report fails validation when loaded. The diagnostic identifies
  the step, invocation, and supplied artifact.
- A supplied output with a required check that lacks evidence remains
  unavailable to dependent steps.
