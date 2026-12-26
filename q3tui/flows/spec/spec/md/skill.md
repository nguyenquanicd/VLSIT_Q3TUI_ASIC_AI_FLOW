---
kind: spec
label: '0'
gate: human
options:
  template: vlsit
---

For a new design, or a user-requested hierarchy redesign, analyze datapath, control, clock and reset domains, interfaces and reuse before drafting diagrams or module specs. The LLM must propose one initial hierarchy with the fewest modules that satisfy the design constraints. Keep non-shared logic estimated at fewer than 200 RTL code lines or fewer than 500 gates as a named function block inside its owning module, never in the IP top: the top holds connections only (HIE-02), so logic without another owner goes into one child module, for example `m_<ip>_core`, instead of several small ones. Estimate from the design at spec time. Exclude blank and comment-only lines and use no line-counting, synthesis or gate measurement to make the decision. State why each separate module is needed. Retain required integration and technology boundaries. Put only actual modules in the hierarchy and map requirements to the owning modules. For bug fixes, modifications and rework of an existing design, preserve the existing hierarchy unless the user explicitly requests a hierarchy change.
