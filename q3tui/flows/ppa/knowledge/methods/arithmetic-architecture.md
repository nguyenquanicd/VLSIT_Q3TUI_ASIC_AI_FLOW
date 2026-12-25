---
id: arithmetic-architecture
title: "Multiplier / adder architecture (Booth, prefix)"
class: logic
owner: rtl
scores: {power: 6, performance: 8, area: 6}
---
# Multiplier / adder architecture (Booth, prefix)

Choose the arithmetic structure from the constraints: ripple (small), prefix (fast), Booth or Wallace for multipliers.

- **Use when:** The design has wide arithmetic.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** Hand-code only after you measured that the tool chose badly.

## Before

```systemverilog
// hand-built ripple-carry from full adders: hard for the tool to optimize
```

## After

```systemverilog
assign y = a * b;   // write the operator, let the tool choose
```

## Tool support

- Design Compiler: Chooses the DesignWare implementation. Force it with set_implementation.
- Genus: Chooses it in datapath optimization.
- Yosys: Booth must be enabled: synth -booth.

Check with: report_resources: number and width of operators.
