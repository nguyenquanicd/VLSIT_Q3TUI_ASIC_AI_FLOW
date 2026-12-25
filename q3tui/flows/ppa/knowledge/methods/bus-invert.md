---
id: bus-invert
title: "Bus-invert coding"
class: interface
owner: spec
scores: {power: 6, performance: 3, area: 3}
---
# Bus-invert coding

When more than half of the bits would toggle, send the inverted value and a flag bit.

- **Use when:** The bus is wide with a large load (off-chip, very long wires) and many bits change.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** Worth it only for an off-chip bus or very long wires. The receiver must invert back.

## Before

```systemverilog
always_ff @(posedge clk) bus <= d;
```

## After

```systemverilog
wire flip = $countones(d ^ bus) > 4;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) {inv, bus} <= '0;
  else        {inv, bus} <= {flip, flip ? ~d : d};
```

## Tool support

- Design Compiler: Not done by the tool.
- Genus: Not done by the tool.
- Yosys: Not done by the tool.

Check with: report_power with SAIF, before and after.
