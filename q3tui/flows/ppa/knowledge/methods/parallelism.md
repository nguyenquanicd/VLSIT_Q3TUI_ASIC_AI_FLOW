---
id: parallelism
title: "Parallelism (duplicated datapath)"
class: interface
owner: spec
scores: {power: 4, performance: 9, area: 2}
---
# Parallelism (duplicated datapath)

Duplicate hardware to process several items per cycle. At the same throughput the clock and the voltage can drop, and power falls sharply.

- **Use when:** Items can be processed independently; there is area budget left.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** The power score of 4 is at the same voltage. With a lower voltage it can reach about 8.

## Before

```systemverilog
// 1 item / cycle
always_ff @(posedge clk) y0 <= a0 * b0;
```

## After

```systemverilog
// 2 items / cycle
always_ff @(posedge clk) begin
  y0 <= a0 * b0;
  y1 <= a1 * b1;
end
```

## Tool support

- Design Compiler: Not done by the tool.
- Genus: Not done by the tool.
- Yosys: Not done by the tool.
