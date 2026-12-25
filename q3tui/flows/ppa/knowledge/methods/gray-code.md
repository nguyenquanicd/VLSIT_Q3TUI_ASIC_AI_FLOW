---
id: gray-code
title: "Gray code for counters / pointers"
class: state
owner: rtl
scores: {power: 6, performance: 4, area: 4}
---
# Gray code for counters / pointers

Only 1 bit changes per step: less toggling on an address bus, and safe across clock domains.

- **Use when:** The value changes step by step.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Adds flip-flops and XORs, so it saves power only on a bus with a large load. Function is preserved only when the code is not visible outside the block.

## Before

```systemverilog
// bin drives the long bus directly
```

## After

```systemverilog
wire [7:0] bin_nx = bin + 8'd1;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) {bin, gray} <= '0;
  else begin
    bin  <= bin_nx;
    gray <= bin_nx ^ (bin_nx >> 1);
  end
```

## Tool support

- Design Compiler: Not done. (For an FSM see FSM encoding.)
- Genus: Not done by the tool.
- Yosys: Not done by the tool.

Check with: report_power with SAIF, before and after.
