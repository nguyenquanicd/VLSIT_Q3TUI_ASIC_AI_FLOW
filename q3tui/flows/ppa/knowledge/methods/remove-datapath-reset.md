---
id: remove-datapath-reset
title: "No reset on datapath flip-flops"
class: state
owner: rtl
scores: {power: 6, performance: 6, area: 7}
---
# No reset on datapath flip-flops

Data registers that travel with a valid bit need no reset. The flip-flops are smaller and there is less reset routing.

- **Use when:** The data always travels with a valid bit, and it is not secret: keys and plaintext must be cleared by reset.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Run X-propagation to be sure nobody reads the data before it is valid. Sensitive data (keys) must still be cleared.

## Before

```systemverilog
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n)   q <= '0;
  else if (vld) q <= d;
```

## After

```systemverilog
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) vld_q <= 1'b0;   // control keeps its reset
  else        vld_q <= vld;
always_ff @(posedge clk)
  if (vld) q2 <= d;            // data has no reset
```

## Tool support

- Design Compiler: Not done (it changes behaviour).
- Genus: Same as DC.
- Yosys: Same as DC.

Check with: report_area, before and after.
