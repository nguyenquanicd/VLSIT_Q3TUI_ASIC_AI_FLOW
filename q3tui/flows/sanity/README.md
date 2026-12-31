# Sanity flow (LINT, CDC, RDC, GCA)

Runs Synopsys VC Static on the RTL of a project (lint) and on the RTL with the **shared SDC** (CDC, RDC). Every lane is the same five tasks:
set up the environment, run the tool, settle every violation (a waiver with its evidence, a fix to hand off, or a question for you — your own
mark wins), hand off what cannot be waived, write the summary. GCA is not implemented yet.

Design notes: `docs/spec/sanity-flow.md`; workflow → step → task: `TASKS.md`. This page is the short guide to use it.

## Quick start

```bash
cd projects/<your_project>          # needs src/rtl/ (+ filelist.f) from the vlsit flow
q3tui --flow sanity run             # or press Shift+F in the TUI and pick "Sanity"
```

Or set `pipeline.flow: sanity` in the project's `q3tui.yaml`. The tool comes from `config/tools.json`; the flow's default runs `vc_static_shell` from PATH.
To use a given install, set the role's `cmd` (full path) and `env` (`VC_STATIC_HOME`) there, or under `tools.roles` in `q3tui.yaml`
(docs/user_guide.md#setting-up-the-eda-tools-for-your-site).

## Steps and tasks

| Step | What it is |
|---|---|
| `lint` | the lint lane (`check_lint`, role `vc_lint`, `options.goal` default `lint_rtl`): no SDC; **human gate** |
| `sdc` | the shared SDC: `constraints/sdc/sdc.json` → `constraints/sdc/*.tcl` (same step as the FPGA / ASIC flows). A hand-written `constraints/sdc/sdc.tcl` without `sdc.json` is used as is |
| `cdc`, `rdc` | the CDC and RDC lanes (`check_cdc`, `check_rdc`); **human gate** each |
| `gca` | the constraints themselves (Galaxy Constraint Analyzer, role `gca`) on the netlist of the `asic` flow; **human gate**. Only errors keep it open; NOT RUN without a netlist |

| Task (every lane) | What it does | LLM |
|---|---|---|
| `env_setup` | CDC / RDC: keeps the analysis environment (`schemas/sanity_setup.json`: resets, black boxes, quasi-static, constants, reset synchronizers) when it fits the design, else decides it again; writes `build/sanity/<lane>_setup.tcl` | only when deciding |
| `run_sanity` | runs the tool, reads the report into `schemas/<lane>_report.json`; a tool error goes back to `env_setup`; with every violation waived, runs again with `build/sanity/<lane>_waive.tcl` and nothing may be left | no |
| `add_waiver` | one decision per violation, against the RTL, SDC, spec and the lane's knowledge; your mark wins | yes (read-only) |
| `handoff` | what cannot be waived, to the owner flow — when you say so | no |
| `summary` | `reports/<lane>_summary.md` and the table | no |

## The violation table

`reports/<lint|cdc|rdc|gca>_report.md` (to read) and `.csv` (spreadsheet). Columns: **No., Name, Severity, Description, Waived, Comment**.
The Comment gives the evidence for a waiver (`designer:` when it is yours), or says what happens to the violation.
Start from `reports/<lane>_summary.md` (overview → by kind → open issues). In the TUI: the lane's **Summary** and **Waivers** tabs.

## Your marks

In the **Waivers** tab: `w` waive (you give the reason: it is the waiver's comment), `n` cannot be waived, `u` clear. Or
`q3tui act sanity_mark lane=cdc ids=V1,V2 mark=waive reason='…'`. A mark wins over the AI's proposal; then run the flow again. A violation marked
"cannot be waived" gets a fix proposed, and the gate asks you whether to hand it off.

## What the AI proposes

| Decision | Meaning | Goes to |
|---|---|---|
| `waive` | safe, evidence cited (RTL line, SDC, spec, knowledge rule K1–K5) | a `waive_*` command, applied when every violation is waived |
| `fix_rtl` | the RTL is unprotected | a scoped change request for the owner flow's `rtl` step |
| `spec` | the spec owner has to decide | a change request for its `spec` step |
| `sdc` | a constraint is missing or wrong | the SDC command(s) in the request; `sanity_handoff` adds plain constraint commands to `constraints/sdc/extra.tcl` (with `sdc.json`), else it stays yours |
| `ask` | something cannot be verified | **you**: a question with suggested answers |

- Knowledge: `cdc/md/knowledge.md` (K1–K5), `lint/md/knowledge.md` (L1–L5). Add your own rules in the project:
  `config/sanity/<lint|cdc|rdc|gca>_knowledge.md`.
- A decision stays while the RTL, SDC and knowledge are unchanged. Only new violations and the ones waiting for an answer go to the LLM again.
- Violations are identified across runs by what they are (tag + objects), not by the tool's per-run number.
- A waiver the tool cannot express (the report names no objects) becomes a question, never an assumption.

## Hand-off and SDC

- After you approve a gate with `fix_rtl` / `spec` decisions, the TUI offers to hand them to the owner flow (option `handoff_flow`,
  default `vlsit`) and switch to it. Without the TUI: `q3tui act sanity_handoff`. Then run the owner flow, come back and run `sanity` again.
- An SDC request is applied by `sanity_handoff` only when it is plain constraint commands and the SDC comes from `sdc.json` (added to `constraints/sdc/extra.tcl`); otherwise it stays yours. Answer the question: "I will update the SDC" (change `constraints/sdc/sdc.json`, the SDC tab, then run again) or
  "No SDC change: decide again".

## Settings (`pipeline.step_options.<lint|cdc|rdc|gca>.…` in `q3tui.yaml`, or the Settings dialog)

| Option | Meaning |
|---|---|
| `extra_tcl` | Tcl lines added after the SDC (`configure_cdc_*`, `set_input_delay` for resets, …). The run with the waivers is the same script |
| `resets` | reset ports, when not taken from `sdc.json` or the RTL |
| `batch` | violation groups per LLM stage (default 40) |
| `goal` | `lint` only: the rule set (default `lint_rtl`) |
| `max_rounds` | rounds `run_sanity` → `env_setup` when the tool fails (default `pipeline.max_fix_iterations`) |
| `handoff_flow` | the flow that owns the RTL and spec (default `rtl`) |

The Tcl script is rewritten by code every run (`build/sanity/<role>_setup.tcl`): put your own lines in `extra_tcl`, not in that file.
Each clock of `sdc.json` is put in its own asynchronous group by the script unless the SDC already has clock groups.

## Rules the flow follows

- The tool failing, or not being installed, is a failed step, never a pass. A report that counts violations the reader cannot parse fails the step.
- Once every violation is waived the tool runs again with the waivers: the lane fails when anything is left, or a waiver cannot be written.
- The tool does not run again for the same design and script: after an answer or a mark only the decisions are updated.
- The RDC report is read with `-include_compressed`: the tool folds similar violations otherwise.

## Layout

```
FLOW.md  TASKS.md  addon.py  panels.py  flow, tasks, actions (sanity_mark, sanity_handoff) + settings, TUI tabs
tasks/<task>/task.py (+ prompt.md)      env_setup, run_sanity, add_waiver, handoff, summary: shared by every lane
lint/ cdc/ rdc/ gca/ sdc/               one folder per step: step.py, md/skill.md (+ md/knowledge.md)
lib/                                    lane (the step the lanes share), base, vcstatic (report reader), script, setup, waivers, table, memory
```

Tests: `tests/test_sanity.py` (a fake `vc_static_shell` and a fake LLM).
