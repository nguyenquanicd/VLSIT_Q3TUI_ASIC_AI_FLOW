---
label: "4"
title: Logic equivalence check (Formality)
deps: [asic_synth]
gate: human
options:
  message_filter: []
  extra_tcl: []
view: [build/syn/asic/reports/lec.rpt]
---
Formality: the RTL (reference) against the netlist of `asic_synth` (implementation, with the library and the SVF Design Compiler wrote). Equivalent → pass. Not equivalent or inconclusive is a failed step with the failing points in `build/syn/asic/reports/lec.rpt`; a netlist that differs from the RTL is the synthesis' (or the SDC's) to fix, never waived here. `message_filter` lists RTL interpretation messages (FMR_ELAB-…) you accept as warnings: Formality refuses to link on them otherwise, and the step says which.

Apply R-053 to equivalence setup. Never force, assume or cut an internal compare point to obtain an equivalent verdict. Document any permitted constant on a real top input with its specification source. For an unavoidable diagnostic, analyze the mismatch, legal alternatives and the affected compare points, then ask the user before applying the exception. Keep approved diagnostics outside this sign-off step and preserve them separately.
