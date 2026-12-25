---
id: clock-gating-activity
title: "Activity-driven clock gating (workload-driven)"
class: state
owner: rtl
scores: {power: 9, performance: 4, area: 5}
---
# Activity-driven clock gating (workload-driven)

Use real toggle data (SAIF) to find registers that are clocked often while their data rarely changes, then derive the enable the RTL does not have.

- **Use when:** There is a SAIF of a real workload; sequential equivalence can be shown.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Equivalent only when K is constant and vld = 0 during reset. Run a sequential equivalence check. 5000 random cycles were simulated: s2 matches.

## Before

```systemverilog
// s2 is clocked every cycle, even when s1 did not change
always_ff @(posedge clk) begin
  if (vld) s1 <= d;
  s2 <= s1 + K;
end
```

## After

```systemverilog
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) vld_q <= 1'b0;
  else        vld_q <= vld;
always_ff @(posedge clk) begin
  if (vld)   s1 <= d;
  if (vld_q) s2 <= s1 + K;   // capture only after s1 changed
end
```

## Tool support

- Design Compiler: Gates only by written enables and self-gating. No command found that derives an enable from activity.
- Genus: Not checked.
- Yosys: Not done by the tool.

Check with: RTL Architect: report_clock_gating_efficiency (needs SAIF). Design Compiler does not have it.
