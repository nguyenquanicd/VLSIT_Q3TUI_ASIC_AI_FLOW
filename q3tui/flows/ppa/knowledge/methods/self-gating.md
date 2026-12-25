---
id: self-gating
title: "Self-gating (XOR gating)"
class: tool
owner: tool
scores: {power: 7, performance: 4, area: 4}
---
# Self-gating (XOR gating)

Compare D with Q and clock the register only when the value differs. For registers without an explicit enable.

- **Use when:** The register has no explicit enable and its data changes rarely.
- **Function:** Tool option, no RTL change
- **Watch:** Pays off only when the data rarely toggles. The XOR tree costs area and timing.

## Before

```systemverilog
always_ff @(posedge clk) q <= d;
```

## After

```systemverilog
// equivalent by hand; normally left to the tool
always_ff @(posedge clk)
  if (|(d ^ q)) q <= d;
```

## Tool support

- Design Compiler: compile_ultra -gate_clock -self_gating (topographical mode only). A SAIF is recommended.
- Genus: No matching attribute found in Genus 23.1.
- Yosys: Not done by the tool.

Check with: report_clock_gating.
