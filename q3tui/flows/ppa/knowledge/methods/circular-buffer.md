---
id: circular-buffer
title: "Circular buffer instead of a shift register"
class: state
owner: rtl
scores: {power: 8, performance: 5, area: 4}
---
# Circular buffer instead of a shift register

In a deep FIFO or delay line move a pointer instead of all the data every cycle.

- **Use when:** The FIFO or delay line is deep and the word wide.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** The read mux costs area and delay. A shift register is better for a shallow buffer.

## Before

```systemverilog
logic [31:0] sh [0:15];        // 16 words toggle
always_ff @(posedge clk) begin
  sh[0] <= din;
  for (int i = 1; i < 16; i++) sh[i] <= sh[i-1];
end
assign dout = sh[15];
```

## After

```systemverilog
logic [31:0] buf_r [0:15];     // 1 word written per cycle
logic [3:0]  wp;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) wp <= '0;
  else        wp <= wp + 1'b1;
always_ff @(posedge clk) buf_r[wp] <= din;
assign dout2 = buf_r[wp];       // same delay of 16 cycles
```

## Tool support

- Design Compiler: Not done by the tool.
- Genus: Not done by the tool.
- Yosys: Not done by the tool.

Check with: report_power with SAIF, before and after.
