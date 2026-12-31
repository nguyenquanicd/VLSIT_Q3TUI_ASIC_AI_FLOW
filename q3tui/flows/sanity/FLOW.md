---
name: sanity
title: Sanity checks — LINT, CDC, RDC, GCA lanes; env_setup → run_sanity → add_waiver → handoff → summary in each
version: 2
session: fresh
tools:
- vc_lint
- cdc
- rdc
- gca
steps:
- lint
- sdc
- cdc
- rdc
- gca
---
Sanity checks on the RTL the VLSIT flow produced (`src/rtl/`, read only), as workflow → step → task (TASKS.md). The steps are the lanes: `lint`, `cdc`, `rdc` (Synopsys VC Static: `check_lint`, `check_cdc`, `check_rdc`) and `gca` (Synopsys Galaxy Constraint Analyzer: the SDC checked on the asic flow's netlist); `sdc` is the SDC the FPGA and ASIC flows share (`constraints/sdc/`), which CDC and RDC read. Every lane uses the same five tasks (`tasks/`), and differs only in its environment and in how its tool runs: `env_setup` checks that the analysis environment is there and fits the design, else decides it again (CDC / RDC: an LLM decides the resets, the black boxes, the quasi-static signals, the constants and the reset synchronizers — `schemas/sanity_setup.json`, shared by both; code writes the script) ; `run_sanity` runs the tool (a tool error goes back to `env_setup`) and keeps every violation as data; `add_waiver` proposes a waiver for each one with its evidence, or what removes it (fix the RTL, ask the spec, change the SDC), or asks you — and your mark on a violation (waive / cannot be waived) wins; `handoff` sends what cannot be waived to the flow that owns it, as the ASIC flow does (`sanity_handoff`: you are asked first); `summary` writes the issues and the waivers for reading. When every violation of a lane is waived, its tool runs again with the waivers and nothing may be left. GCA is not in this flow yet (no tool here).
