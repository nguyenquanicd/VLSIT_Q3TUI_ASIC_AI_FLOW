---
id: memory-hierarchy
title: "Memory hierarchy / local buffer"
class: interface
owner: spec
scores: {power: 7, performance: 9, area: 3}
---
# Memory hierarchy / local buffer

Keep reused data in a small memory near the datapath instead of reading a large or off-chip memory many times.

- **Use when:** The same data is read again in a known pattern.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** In the example the accesses to the large memory drop by a factor of 3.

## Before

```systemverilog
// 3-tap filter: 3 reads of the large memory per output
```

## After

```systemverilog
// read 1 new sample, keep the 2 old ones here
always_ff @(posedge clk)
  if (smp_en) begin
    p0 <= smp;
    p1 <= p0;
    p2 <= p1;
  end
```

## Tool support

- Design Compiler: Not done by the tool.
- Genus: Not done by the tool.
- Yosys: Not done by the tool.
