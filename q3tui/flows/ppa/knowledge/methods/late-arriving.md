---
id: late-arriving
title: "Late-arriving signal"
class: logic
owner: rtl
scores: {power: 5, performance: 8, area: 4}
---
# Late-arriving signal

Move the late signal close to the output and compute both branches in advance.

- **Use when:** You know which signal arrives late; there is area left.
- **Function:** Logic only: registers unchanged (Formality can check it)
- **Watch:** The opposite of Resource sharing: it buys timing with area.

## Before

```systemverilog
assign y = (sel_late ? a : b) + c;              // sel goes through mux and adder
```

## After

```systemverilog
assign y = sel_late ? (a + c) : (b + c);        // sel goes through the mux only
```

## Tool support

- Design Compiler: Restructures logic by timing, within limits.
- Genus: Same as DC (dp_speculation default basic).
- Yosys: Limited (abc).

Check with: report_timing.
