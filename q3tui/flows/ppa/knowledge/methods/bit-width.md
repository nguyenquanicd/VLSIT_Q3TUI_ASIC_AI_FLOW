---
id: bit-width
title: "Bit-width reduction / quantization"
class: state
owner: rtl
scores: {power: 8, performance: 7, area: 8}
---
# Bit-width reduction / quantization

Use only the bits that data, counters and addresses need. Example: FP32 to INT8.

- **Use when:** The value range is known, or a measured error is acceptable.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Measure the error on real data before you lower precision. Function is preserved only when the value range is proven.

## Before

```systemverilog
integer cnt;               // 32 bit, counts only to 99
always_ff @(posedge clk)
  cnt <= (cnt == 99) ? 0 : cnt + 1;
```

## After

```systemverilog
logic [6:0] cnt7;          // enough for 0..99
always_ff @(posedge clk)
  cnt7 <= (cnt7 == 7'd99) ? '0 : cnt7 + 1'b1;
```

## Tool support

- Design Compiler: Removes constant bits and unconnected logic (constant propagation). Does not lower precision.
- Genus: Same as DC.
- Yosys: Same as DC (passes wreduce, opt_clean).

Check with: report_resources: number and width of operators.
