---
id: multicycle-path
title: "Multicycle path"
class: intent
owner: sdc
scores: {power: 6, performance: 6, area: 7}
---
# Multicycle path

Declare a data path that may take N cycles, so the tool does not use large cells to force it into 1 cycle.

- **Use when:** The RTL guarantees launch and capture are N cycles apart.
- **Function:** Power intent or constraints (UPF / SDC), not RTL
- **Watch:** With a wrong declaration STA passes and the silicon fails. The RTL must guarantee the enable timing; add an assertion.

## Example

```tcl
# data is captured every 2 cycles
set_multicycle_path 2 -setup -from [get_cells a_reg*] -to [get_cells y_reg*]
set_multicycle_path 1 -hold  -from [get_cells a_reg*] -to [get_cells y_reg*]
```

## Tool support

- Design Compiler: Not inferred; declare set_multicycle_path in the SDC.
- Genus: Same as DC.
- Yosys: Yosys synth does not use an SDC.

Check with: report_timing_requirements -ignored.
