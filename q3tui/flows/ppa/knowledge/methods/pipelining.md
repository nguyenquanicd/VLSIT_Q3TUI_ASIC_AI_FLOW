---
id: pipelining
title: "Pipelining"
class: interface
owner: spec
scores: {power: 4, performance: 9, area: 4}
---
# Pipelining

Cut a long combinational path into stages with registers. Fmax and throughput rise; latency in cycles rises.

- **Use when:** Extra latency is acceptable; no feedback loop needs the result in the next cycle.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** Data and control must be delayed by the same number of cycles. With a data dependency, a stage that needs a result not written yet must forward it or stall.

## Before

```systemverilog
always_ff @(posedge clk)
  y <= a * b + c;
```

## After

```systemverilog
logic [31:0] m; logic [15:0] c_q;
always_ff @(posedge clk) begin
  m   <= a * b;     // stage 1
  c_q <= c;         // keep c aligned with m
  y   <= m + c_q;   // stage 2
end
```

## Tool support

- Design Compiler: Does not add stages (that changes latency). Retiming only moves registers you already added.
- Genus: Same as DC.
- Yosys: Not done. Only HLS tools pipeline by themselves.

Check with: report_logic_levels finds paths that are too deep.
