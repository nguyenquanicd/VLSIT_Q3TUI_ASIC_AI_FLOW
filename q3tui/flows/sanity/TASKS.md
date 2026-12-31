# Sanity flow — Workflow → Step → Task

```
q3tui/flows/sanity/              workflow: FLOW.md, addon.py, panels.py, lib/ (shared)
  tasks/                         tasks of the whole workflow: any step takes the ones it needs
    env_setup/                   task: task.py (TASK = (name, description), code) + prompt.md (a task that calls the LLM)
    run_sanity/  add_waiver/  handoff/  summary/
  lint/  cdc/  rdc/  gca/        step (lane): md/skill.md (front matter, the lane's reviewer prompt), md/knowledge.md, step.py
  sdc/                           step: the SDC shared with the FPGA / ASIC flows (CDC and RDC read it)
```

- A step is a lane: `lint`, `cdc`, `rdc`, `gca`. The tasks are in `tasks/` and belong to no single step. A lane's `step.py` declares `tasks = (...)`;
  the run order and the loops back are in `lib/lane.py` (`LaneStep.run`).
- The four lanes use the same 5 tasks and differ only in the **environment** and in **how the tool is run**:

  | Lane | Tool role | Tool command | Environment |
  |---|---|---|---|
  | `lint` | `vc_lint` | `check_lint`, goal `options.goal` | the script only: no SDC, no setup decided by the AI |
  | `cdc` | `cdc` | `check_cdc` | the shared SDC + `schemas/sanity_setup.json` |
  | `rdc` | `rdc` | `check_rdc` | like `cdc` (reuses the setup of `cdc` when RTL / SDC / spec did not change) |
  | `gca` | `gca` | GCA (`pt_shell -constraints`): `analyze_design` | the shared SDC + the netlist of the `asic` flow, made from the RTL as it is; no setup decided by the AI. No netlist: the lane asks whether to run `asic`, and is NOT RUN until then |

- Each task records what it did in the run (`StepTasks.task` → `schemas/sanity_tasks.json`: done / skipped / waiting / handed / failed);
  the TUI shows it in the lane's **Tasks** tab.
- The engine does not let a step stop halfway: a lane always runs to the end. Work that waits for you (a question, a mark) leaves the lane at its gate; an answer / a mark makes the lane stale,
  and the next run keeps what still matches (environment, report, decisions) and goes on.

## The flow inside a lane

```
env_setup → run_sanity ─┬─ tool error ────────────→ env_setup          (limit: options.max_rounds)
                        ├─ violations ────────────→ add_waiver
                        └─ clean ─────────────────→ summary
add_waiver ─┬─ every violation waived ─→ run_sanity (run again with the waivers) → summary
            └─ some cannot be waived ──→ handoff (the gate asks you first) → summary
```

## Task

| Task | What it does | LLM |
|---|---|---|
| `env_setup` | Checks whether there is an environment that matches the design (RTL, SDC, spec: `key`). If not, the AI decides it again (resets, black boxes, quasi-static signals, constants, reset synchronizers); code checks the names and tries the tool. Writes the script `build/sanity/<lane>_setup.tcl` from the template in `lib/script.py` (the AI decides data, it does not write Tcl). Takes tool errors back from `run_sanity`. | yes (`prompt.md`), only when it must decide again |
| `run_sanity` | Runs the tool and reads the report into violations (`schemas/<lane>_report.json`). A report of the same design + script is kept, the tool is not run again. Tool error → `env_setup`. When every violation is waived: runs again with the waivers (`build/sanity/<lane>_waive.tcl`), and nothing may be left (`schemas/<lane>_check.json`). | no |
| `add_waiver` | One decision per violation: the AI proposes a waiver with concrete evidence (file:line, signal), or a way to handle it (`fix_rtl` / `spec` / `sdc`), or asks you when it cannot conclude. **Your mark wins**: `waive` (with a reason) is a waiver at once; with `no_waive` the AI must propose a fix to hand off. | yes (reviewer prompt: `<lane>/md/skill.md`) |
| `handoff` | What cannot be waived goes to the flow that owns it (rtl / spec; SDC commands into `constraints/sdc/extra.tcl`), with the report, the tool's log and your reason. Sent only when you agree (the gate asks, or `sanity_handoff`). | no |
| `summary` | `reports/<lane>_summary.md` (overview → by type → each open issue) and the full table `reports/<lane>_report.md` / `.csv`. | no |

## The designer's marks

The **Waivers** tab (`w` waive · `n` cannot be waived · `u` remove the mark), or `q3tui act sanity_mark lane=cdc ids=V1,V2 mark=waive reason='…'`.
Stored in `reviews/<lane>_marks.json` by the violation's stable id (a reset does not delete them). A mark on the violation that represents a group applies to the whole group.
