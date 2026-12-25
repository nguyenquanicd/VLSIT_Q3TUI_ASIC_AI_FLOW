---
id: retiming
title: "Retiming"
class: tool
owner: tool
scores: {power: 5, performance: 8, area: 4}
---
# Retiming

Move registers through logic to balance the delay of the stages without changing the function at the I/O.

- **Use when:** There are registers next to deep logic; registers may change name and place.
- **Function:** Tool option, no RTL change
- **Watch:** Registers change name and place: debug, ECO and equivalence checking get harder. False and multicycle paths block retiming.

## Before

```systemverilog
// spare registers written at the output
logic [31:0] r1, r2;
always_ff @(posedge clk) begin
  r1 <= a * b;
  r2 <= r1;
end
assign y = r2;
```

## After

```systemverilog
// the tool moves r1 into the multiplier, the RTL is unchanged
```

## Tool support

- Design Compiler: compile_ultra -retime, or optimize_registers for a pipeline.
- Genus: Attribute retime true on the module before syn_generic.
- Yosys: Very limited (abc -dff).

Check with: report_timing, before and after.
