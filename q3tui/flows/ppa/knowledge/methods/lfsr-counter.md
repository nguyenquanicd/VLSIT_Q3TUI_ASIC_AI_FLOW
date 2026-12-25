---
id: lfsr-counter
title: "LFSR instead of a binary counter"
class: state
owner: rtl
scores: {power: 3, performance: 9, area: 7}
---
# LFSR instead of a binary counter

Count in a pseudo-random sequence that needs a few XORs instead of a carry chain.

- **Use when:** Only "N reached" matters, not the binary value.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Only when the binary value is not needed (timeout, internal FIFO). It toggles more than a binary counter, so it uses more power.

## Before

```systemverilog
// q <= q + 1;  (carry chain 8 bit)
```

## After

```systemverilog
// period 255, taps 8,6,5,4
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) q <= 8'h01;
  else        q <= {q[6:0], q[7] ^ q[5] ^ q[4] ^ q[3]};
```

## Tool support

- Design Compiler: Not done by the tool.
- Genus: Not done by the tool.
- Yosys: Not done by the tool.
