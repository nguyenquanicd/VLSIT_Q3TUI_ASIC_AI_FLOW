---
id: datapath-rewrite
title: "Datapath rewrite (common factor)"
class: logic
owner: rtl
scores: {power: 7, performance: 5, area: 8}
---
# Datapath rewrite (common factor)

Turn an arithmetic expression into an equivalent one with fewer operators, for example a·b + a·c into a·(b+c).

- **Use when:** The expression has a common factor or operator.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** A wrong intermediate width changes the result. If b or c is late, measure timing again. 20000 random vectors were compared: match. Arithmetic proofs can be slow.

## Before

```systemverilog
assign y = a * b + a * c;     // 2 multiplier
```

## After

```systemverilog
wire [16:0] bc = b + c;       // keep all 17 bits
assign y = a * bc;            // 1 multiplier
```

## Tool support

- Design Compiler: compile_ultra optimizes datapaths, but this rewrite was not tried.
- Genus: Not checked.
- Yosys: No: in a synth trial a·b + a·c gave 3358 cells and a·(b+c) 1823 cells.

Check with: report_resources: number and width of operators. An equivalence check is mandatory.
