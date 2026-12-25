---
label: "4"
title: Apply
deps: [ppa_propose]
options:
  handoff_flow: rtl    # the flow that owns the spec and the RTL
view: [schemas/ppa_apply.json]
---
Keeps a copy of the RTL, the SDC and the spec, then hands your choice to the flows that own them, after you agree.
