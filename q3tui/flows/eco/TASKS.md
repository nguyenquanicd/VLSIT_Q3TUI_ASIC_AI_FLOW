# ECO flow — Workflow → Step → Task

```
q3tui/flows/eco/                 workflow: FLOW.md, addon.py, panels.py, lib/ (shared)
  eco_rtl/                       step: md/skill.md (front matter, description), step.py (class Step: inputs / outputs, run = the tasks in order)
    plan/                        task: task.py (TASK = (name, description), code) + prompt.md (when the task calls the LLM)
    decide/  edit/  …
```

- Each task is a folder `<step>/<task>/`: `task.py` holds the code, `prompt.md` the prompt when the task calls the LLM (read with `task_prompt(__file__)`).
- `task.py` never imports the step's `step.py` (the loader loads `step.py` by its file path).
- Each task records what it did in the run (`EcoStep.task` → `schemas/eco_tasks.json`: done / skipped / waiting / handed / failed); the TUI shows it in the step's **Tasks** tab.
- There is no `check_inputs` task: the engine calls `missing_input()` before it runs a step, and a step with a missing input does not run.

## eco_inputs

| Task | What it does |
|---|---|
| `inputs` | Chooses the ORG RTL, the ORG netlist and the requirement (the asic flow's by default, or the paths you give). |
| `mode` | Finds out whether the RTL is the project's (project mode) or comes from outside (external mode). |
| `ref` | Keeps the ORG version in `ref/<name>/` to compare with and to restore from later. |
| `record` | Writes these choices to `schemas/eco_inputs.json`. |

## eco_eq1

| Task | What it does |
|---|---|
| `decide` | Chooses to reuse the asic flow's LEC result, to run Formality, or to skip. |
| `formality` | Formality compares the ORG RTL with the ORG netlist, to be sure they match before anything is changed. |
| `advise` | When they do not match: the AI explains why and what to do (`eco/reports/eq1.md`). |

## eco_spec

| Task | What it does |
|---|---|
| `check_requirement` | Checks whether the requirement changed: if so, starts again from the ORG spec; if not, only updates from the change requests. |
| `edit` | The AI edits the spec for the requirement with the smallest change. |
| `concerns` | Each concern of the AI becomes a question for you: keep the change, or answer otherwise. |
| `diff` | Writes `eco/spec.diff`: the new spec against the ORG spec. |

## eco_rtl

| Task | What it does |
|---|---|
| `check_requirement` | Checks whether the requirement or the ORG RTL changed: if so, starts again from ORG; if not, only updates from the change requests. |
| `plan` | The AI reads the RTL (no edits) and finds the smallest change that meets the requirement. |
| `decide` | Asks you when there is a smaller way than the one the requirement asks for (auto-answer takes the smaller one). |
| `edit` | The AI edits the RTL by the agreed plan. |
| `concerns` | Each concern of the AI becomes a question for you. |
| `check` | Parses the new RTL and writes `eco/rtl.diff`. |

## eco_verify

| Task | What it does |
|---|---|
| `ask` | Asks whether to run dv + Sanity again before the netlist is changed. |
| `dv` | Runs the dv flow: every test must pass. |
| `sanity` | Runs Sanity: no CDC / RDC may be left open; an RTL error goes back to `eco_rtl`. |

## eco_patch

| Task | What it does |
|---|---|
| `edits` | The AI writes the netlist edit commands (Design Compiler) from `eco/rtl.diff` and the ORG netlist. |
| `check` | Adds the path from the top to instance / net names that lack it (`tcl.qualify`), then refuses commands that are not netlist edits or do not match the netlist (returned to the AI for one round). |

## eco_apply

| Task | What it does |
|---|---|
| `dc` | Design Compiler applies the patch to the ORG netlist, giving the ECO NETLIST; an error goes back to `eco_patch`. |

## eco_eq2

| Task | What it does |
|---|---|
| `formality` | Formality compares the new RTL with the ECO NETLIST. |
| `advise` | When they do not match: the AI finds the cause and the step to fix it in (`eco_rtl` or `eco_patch`). |
| `route` | Sends the error back to that step, by your answer or by the proposal (auto-answer). |

## eco_sta

| Task | What it does |
|---|---|
| `primetime` | PrimeTime checks setup / hold of the ECO NETLIST with the ORG constraints. |
| `fix` | On a setup violation: the AI writes the timing fix commands, then it goes back to `eco_apply`. |
