---
id: constant-multiply
title: "Constant multiply as shift-add"
class: logic
owner: rtl
scores: {power: 7, performance: 7, area: 8}
---
# Constant multiply as shift-add

Replace a multiplication by a constant with a few shifts and additions.

- **Use when:** One operand is a constant.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** For a constant with many 1 bits use CSD (additions and subtractions).

## Before

```systemverilog
assign y = x * 12'd10;
```

## After

```systemverilog
assign y = ({4'd0,x} << 3) + ({4'd0,x} << 1);   // 8x + 2x
```

## Tool support

- Design Compiler: compile_ultra optimizes constant multiplication.
- Genus: Optimized in the datapath.
- Yosys: Partly: in a trial x*10 gave 54 gates and the hand-written shift-add 41.

Check with: report_area, before and after.
