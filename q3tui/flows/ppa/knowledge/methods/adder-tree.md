---
id: adder-tree
title: "Balanced adder tree / carry-save"
class: logic
owner: rtl
scores: {power: 6, performance: 8, area: 6}
---
# Balanced adder tree / carry-save

Turn a chain of additions into a tree, or into carry-save form with a single carry propagation.

- **Use when:** Three or more operands are added.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** Do not expose an intermediate sum to other logic if you want the tool to build a CSA.

## Before

```systemverilog
assign y = ((a + b) + c) + d;   // 3 levels
```

## After

```systemverilog
assign y = (a + b) + (c + d);   // 2 levels
```

## Tool support

- Design Compiler: compile_ultra builds CSAs by itself.
- Genus: dp_csa (default basic).
- Yosys: Partly: alumacc merges into $macc.

Check with: analyze_datapath_extraction: the RTL lines that break the CSA.
