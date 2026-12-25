---
id: block-sleep
title: "Block sleep (architectural clock gating)"
class: library
owner: rtl
scores: {power: 8, performance: 5, area: 5}
---
# Block sleep (architectural clock gating)

Stop the clock of a whole module while it has no work, which also stops the clock tree below it.

- **Use when:** The block has idle phases that control signals can tell.
- **Function:** Needs a macro or cell of the library
- **Watch:** Always use the ICG cell of the library; never write assign gclk = clk & en, it makes glitches. As enables on registers it is the method clock-gating-enable.

## Before

```systemverilog
// the module always gets clk
```

## After

```systemverilog
// ICG cell of the library (name depends on the PDK)
wire blk_en = req | busy;
CKLNQD1 u_icg (.CP(clk), .E(blk_en), .TE(scan_en), .Q(gclk));
```

## Tool support

- Design Compiler: Gates registers by enable when clock gating is on. You write the idle detection.
- Genus: Same as DC.
- Yosys: clockgate gates by flip-flop enable. You write the idle detection.

Check with: report_clock_gating.
