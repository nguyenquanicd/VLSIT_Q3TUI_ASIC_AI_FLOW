---
id: operand-isolation
title: "Operand isolation"
class: logic
owner: rtl
scores: {power: 7, performance: 4, area: 4}
---
# Operand isolation

Hold the inputs of a large combinational block still (force 0 or latch) while its output is not used.

- **Use when:** The block is large and its output is often unused.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** Worth it only for multipliers, dividers and other large blocks. If use_mul changes every cycle it can cost power.

## Before

```systemverilog
wire [63:0] prod = a * b;          // toggles all the time
assign y = use_mul ? prod : {32'd0, other};
```

## After

```systemverilog
wire [31:0] a_i = a & {32{use_mul}};
wire [31:0] b_i = b & {32{use_mul}};
wire [63:0] prod_i = a_i * b_i;
assign y = use_mul ? prod_i : {32'd0, other};
```

## Tool support

- Design Compiler: No operand isolation command found in the DC V-2023.12-SP3 man pages.
- Genus: No operand isolation attribute found in Genus 23.1.
- Yosys: Not done by the tool.

Check with: report_power with SAIF, before and after.
