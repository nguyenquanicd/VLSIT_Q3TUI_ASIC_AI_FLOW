---
id: register-duplication
title: "Register duplication (lower fanout)"
class: state
owner: rtl
scores: {power: 4, performance: 7, area: 4}
---
# Register duplication (lower fanout)

Duplicate a register with a large fanout so each copy drives less and sits near its loads.

- **Use when:** A report shows a high-fanout net on the critical path.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Normally let synthesis / P&R duplicate; write it by hand only when a report points at it.

## Before

```systemverilog
logic en_q;
always_ff @(posedge clk) en_q <= en;   // drives thousands of bits
```

## After

```systemverilog
(* keep *) logic en_q_a;
(* keep *) logic en_q_b;
always_ff @(posedge clk) begin
  en_q_a <= en;   // for half A
  en_q_b <= en;   // for half B
end
```

## Tool support

- Design Compiler: set_register_replication. Equal registers are merged by default: set_register_merging ... false.
- Genus: Set optimize_merge_flops false or preserve so they are not merged.
- Yosys: opt_merge merges them; keep them with (* keep *).

Check with: report_net_fanout -high_fanout.
