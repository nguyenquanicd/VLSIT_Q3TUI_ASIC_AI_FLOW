---
id: clock-gating-enable
title: "Clock gating (enable coding)"
class: logic
owner: rtl
scores: {power: 9, performance: 4, area: 6}
---
# Clock gating (enable coding)

Stop the clock of registers whose data does not change. Write the enable form so the tool recognizes it.

- **Use when:** Many bits share one enable and often keep their value.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** Narrow buses (1 to 2 bits) are not worth gating. The enable path into the ICG is often timing critical. Without -gate_clock the tool inserts no ICG.

## Before

```systemverilog
// enable hidden in a mux: hard or impossible for the tool to extract
always_ff @(posedge clk)
  q <= d & {32{en}} | q & {32{~en}};
```

## After

```systemverilog
// the tool can infer an ICG
always_ff @(posedge clk)
  if (en) q <= d;
```

## Tool support

- Design Compiler: compile_ultra -gate_clock. Tune with set_clock_gating_style -minimum_bitwidth.
- Genus: set_db lp_insert_clock_gating true (default false).
- Yosys: Pass clockgate (-liberty or -pos). The default synth does not run it.

Check with: compile_ultra -gate_clock, then report_clock_gating -ungated.
