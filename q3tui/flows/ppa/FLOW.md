---
name: ppa
title: PPA — targets → baseline → proposals → apply → verify
version: 1
session: fresh
tools:
- asic_synth
- asic_lec
steps:
- ppa_target
- ppa_baseline
- ppa_propose
- ppa_apply
- ppa_verify
---
Power, performance and area of the RTL, as workflow → step → task (TASKS.md). Two options, yours to choose: **A** changes the RTL until the spec's PPA requirements are met; **B** improves beyond the spec with the AI's judgement, the spec's hard requirements staying met. `ppa_target` takes your option and traces the requirements in the spec; `ppa_baseline` makes sure the asic flow has synthesized this RTL and measures it; `ppa_propose` reads the RTL, proposes changes from the flow's knowledge (`knowledge/`) with a predicted range, and you choose; `ppa_apply` keeps a copy and hands the choice to the flows that own the RTL, the spec and the SDC; `ppa_verify` runs them, checks the function (Formality, dv), synthesizes again and compares the measurement with the prediction. A result that is not better is yours to revert or keep; unattended, a wrong, worse or useless one is reverted by itself. After a revert the next proposals start from what it taught, at most `max_retries` times in a row.
