---
id: clock-domains
title: "Several clock domains"
class: interface
owner: spec
scores: {power: 7, performance: 6, area: 4}
---
# Several clock domains

Each block runs at the frequency it needs, so slow blocks do not follow the fast clock.

- **Use when:** Some blocks run much slower than the rest.
- **Function:** Changes latency, throughput or interface: the spec decides first
- **Watch:** A multi-bit bus needs a handshake or an async FIFO. A CDC check is mandatory.

## Before

```systemverilog
// slow blocks (UART, timer) on the fast clock
```

## After

```systemverilog
// 2-FF synchronizer for a 1-bit signal into clk_slow
always_ff @(posedge clk_slow or negedge rst_n)
  if (!rst_n) {req_sync, req_meta} <= 2'b00;
  else        {req_sync, req_meta} <= {req_meta, req_async};
```

## Tool support

- Design Compiler: Does not split domains and does not add synchronizers.
- Genus: Same as DC.
- Yosys: Not done by the tool.
