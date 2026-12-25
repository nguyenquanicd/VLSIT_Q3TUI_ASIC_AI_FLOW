---
id: time-multiplexing
title: "Time-multiplexing (folding)"
class: interface
owner: spec
scores: {power: 5, performance: 2, area: 9}
---
# Time-multiplexing (folding)

Use one hardware block for several operations in different cycles.

- **Use when:** The required throughput is below what the hardware can do; inputs can be held stable.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** Inputs must be stable for 2 cycles. Throughput is halved. The added muxes can cost more than a small shared block saves.

## Before

```systemverilog
// 2 multiplier
always_ff @(posedge clk) y <= a0*b0 + a1*b1;
```

## After

```systemverilog
// 1 multiplier, 2 cycle
wire [15:0] a = phase ? a1 : a0;
wire [15:0] b = phase ? b1 : b0;
wire [31:0] p = a * b;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n)                phase <= 1'b0;
  else if (start || phase)   phase <= ~phase;
always_ff @(posedge clk)
  if (!phase) p0 <= p;
  else        y  <= p0 + p;
```

## Tool support

- Design Compiler: Shares only within one cycle (see Resource sharing). Does not spread operations over cycles.
- Genus: Same as DC.
- Yosys: Same as DC.

Check with: report_resources: number and width of operators.
