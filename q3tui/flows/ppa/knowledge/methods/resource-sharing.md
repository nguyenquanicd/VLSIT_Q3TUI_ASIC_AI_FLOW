---
id: resource-sharing
title: "Resource sharing"
class: logic
owner: rtl
scores: {power: 5, performance: 4, area: 8}
---
# Resource sharing

Merge mutually exclusive operations into one operator and select its operands with muxes.

- **Use when:** The operations are never needed in the same cycle.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** The mux is in front of the adder, so a late sel makes timing worse.

## Before

```systemverilog
assign y = sel ? (a + b) : (c + d);        // 2 adder
```

## After

```systemverilog
assign y = (sel ? a : c) + (sel ? b : d);  // 1 adder
```

## Tool support

- Design Compiler: compile_ultra does it in datapath optimization.
- Genus: dp_sharing (root default advanced, applies at syn_generic effort high).
- Yosys: synth has the share pass, but this example still gave 2 adders; only share -aggressive merged them.

Check with: report_resources: number and width of operators.
