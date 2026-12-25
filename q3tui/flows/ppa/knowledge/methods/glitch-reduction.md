---
id: glitch-reduction
title: "Glitch reduction"
class: interface
owner: spec
scores: {power: 6, performance: 6, area: 4}
---
# Glitch reduction

Glitches are extra toggles from paths with different delays. Put registers in front of the large consumer, or balance the paths.

- **Use when:** A large consumer sits behind deep logic.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** Changes latency; the control must follow.

## Before

```systemverilog
assign y = (a + b) * (c + d);   // adder glitches spread into the multiplier
```

## After

```systemverilog
logic [15:0] s0, s1;
always_ff @(posedge clk) begin
  s0 <= a + b;
  s1 <= c + d;
end
wire [31:0] y_q = s0 * s1;      // stable inputs, 1 more cycle
```

## Tool support

- Design Compiler: Gate-level dynamic power optimization from SAIF. Does not add registers.
- Genus: Like DC.
- Yosys: Not done by the tool.

Check with: A SAIF from RTL simulation does not show glitches; use gate-level simulation with delays.
