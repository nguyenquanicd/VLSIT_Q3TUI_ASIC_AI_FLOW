# Stage Definition

A `STAGE.md` file defines a working role and organizes the steps that carry out
its work. The stage definition ID comes from its directory entry, as described
in [Workflow Definition Storage](workspace.md#definition-storage). A [flow](flow.md) can use the
same stage under different stage instance IDs by assigning `as`.

The file starts with YAML frontmatter between two lines containing `---`.
The Markdown body can contain documentation for readers and a `SYSTEM PROMPT`
block for steps that use an LLM.

See the [common metadata](flow.md#common-metadata) and
[definition version rules](flow.md#definition-versions).

## Stage parameters

`params` is an optional map keyed by parameter name. A flow author supplies
values through `with` on the stage entry in `FLOW.md`. A stage can use those
values in `when` to select steps or pass them to one or more steps through
the step entries' `with` fields.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `type` | `string`, `integer`, `number`, `boolean`, `array` or `object` | Yes | Determines which kind of value the stage accepts. |
| `description` | String | No | Explains how the choice affects the stage. |
| `enum` | List of values of the declared type | No | Restricts the value to the listed choices. |
| `default` | Value of the declared type | No | Supplies the value when the flow omits the parameter. |
| `required` | Boolean | No | Requires the flow to supply a value when set to `true`. Defaults to `false`. |

A parameter with `required: true` MUST omit `default`. A default and any value
supplied by the flow MUST satisfy the parameter's type and constraints.
An optional parameter with neither a supplied value nor a default is unset.

| Field | Applies to | Required | Purpose |
| --- | --- | --- | --- |
| `minimum`, `maximum` | `integer`, `number` | No | Set inclusive lower and upper bounds. |
| `minLength`, `maxLength`, `pattern` | `string` | No | Limit string length or require a regular expression match. |
| `items`, `minItems`, `maxItems`, `uniqueItems` | `array` | No | Validate elements, limit their count or require distinct values. |
| `properties` | `object` | No | Declare the types and constraints of named properties. |

Declarations in `items` and `properties` use the same parameter format.

## Step sequence

`steps` is a required list with at least one entry. An entry is a step name
or a mapping with exactly one key, the step name.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `as` | Step instance ID | No | Names this use of the step. The default is the step name written in `STAGE.md`, including when the site's link uses a different name. |
| `with` | Map from parameter name to value | No | Assigns a literal value or forwards a stage parameter, for example `{{testbench}}`. |
| `when` | Expression over stage parameters | No | Selects the step when the flow loads. For example, include `prepare` only when `testbench == "plain"`. |
| `gate` | `manual`, `auto` or `unattended` | No | Selects the approval rule for this use of the step. |
| `next` | Step reference, terminal or ordered choices | No | Selects the successor after approval. A [flow override](flow.md#step-branches) replaces the entire value. |

An exact `{{parameter}}` reference in `with` passes the value with its original
type. Forwarding an unset optional stage parameter leaves the corresponding
step parameter unassigned. The step can use its declared default or a value in
`FLOW.md`. Explicit values such as `false` and `0` are forwarded as supplied.
Values assigned by the flow's `overrides.with` take precedence over values
assigned here for the same step instance.

Q3 Studio resolves the stage's parameter values before evaluating `when`. A
condition can compare a declared parameter with a JSON scalar using `==` or
`!=`, or test membership using `in` with a list of JSON scalars. Use `not`,
`and` and `or` in descending order of precedence and parentheses for grouping.
Unknown parameter names, incompatible operands, and references to an unset
parameter in a `when` being resolved MUST fail validation. Report the
condition and the missing parameter. An entry without `when` is selected
by default. A `when` in `STEP.md` uses the same expression rules with the
effective step parameters.

Q3 Studio applies the flow's `drop` to the selected steps. The remaining steps run
in their declared order unless redirected by `next`. Their IDs MUST be unique within the stage instance.
The flow uses its [step reference rules](flow.md#step-overrides) to identify a
step in another stage.

### Step transitions

A stage groups steps. It has no agent, model session or branch inference.
The engine evaluates [step branches](flow.md#step-branches) at runtime.
For example, if `lint` produces JSON with an integer `errors` field:

```yaml
steps:
  - lint:
      next:
        - when: lint_report.errors > 0
          step: fix_rtl
          reason: Correct the violations before running simulation.
        - otherwise: simulation
  - fix_rtl:
      next: lint
  - simulation
```

This is separate from the load-time `when` on the step entry and the
[LLM's choice of task invocation](step.md#runtime-branching).

## System prompt

A stage with an active step that uses an LLM MUST contain one nonempty block
between `<!-- SYSTEM PROMPT -->` and `<!-- /SYSTEM PROMPT -->`. The block
defines the working role and common instructions for that stage.

Each step instance that uses an LLM has its own
[session](engine.md#llm-session-context), reused across worktrees. Q3 Studio
supplies the stage's system prompt and the prompt of the task the step calls.
Markdown outside the system prompt block is for human readers.

## Validation

Q3 Studio MUST validate the frontmatter against the
[STAGE.md JSON Schema](schemas/stage.schema.json). When assembling a flow,
it MUST resolve step references, validate parameter values and conditions,
check step instance IDs, and verify the system prompt requirement for the
active steps.

## Example `stages/dv/STAGE.md`

```markdown
---
schema_version: 1
version: "1.0.0"
display_name: Design Verification
description: Plan verification, build the testbench and run simulation.

params:
  testbench:
    type: string
    description: Testbench mode selected by the flow author.
    enum: [plain, uvm]
    required: true

steps:
  - testplan:
      with:
        testbench: "{{testbench}}"
      gate: manual
  - tb:
      with:
        testbench: "{{testbench}}"
  - prepare:
      when: 'testbench == "plain"'
  - simulate:
      with:
        testbench: "{{testbench}}"
        max_cycles: 50000
  - coverage_summary
---

# Design Verification

Review the test plan before building the testbench. Use `plain` for a
standalone testbench or `uvm` for a UVM environment.

<!-- SYSTEM PROMPT -->
You are the verification engineer for this design. Derive expected behavior
from the approved requirements. Report discrepancies with evidence and record
any gaps in verification coverage.
<!-- /SYSTEM PROMPT -->
```
