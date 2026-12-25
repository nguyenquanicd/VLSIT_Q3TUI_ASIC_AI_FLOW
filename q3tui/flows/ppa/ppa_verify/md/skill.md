---
label: "5"
title: Verify
deps: [ppa_apply]
options:
  handoff_flow: rtl    # the flow that owns the spec and the RTL
  dv: true             # the dv flow's tests on the changed RTL
  formality: true      # RTL before against RTL now when only logic changed, and the new netlist against the RTL
view: [reports/ppa_summary.md, schemas/ppa_result.json, schemas/ppa_rounds.json]
---
The changed RTL: function check, synthesis, the measurement against the prediction. When it is not better you decide: revert or keep (unattended, a bad round is reverted by itself).
