---
id: memory-enable
title: "Memory enable gating"
class: state
owner: rtl
scores: {power: 9, performance: 5, area: 5}
---
# Memory enable gating

Assert the chip enable of an SRAM only in cycles that really read or write.

- **Use when:** The design has SRAMs.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** Often one of the cheapest ways to save power. The read data is only valid after a request: check nobody reads it otherwise.

## Before

```systemverilog
wire ce = 1'b1;               // the SRAM reads every cycle
```

## After

```systemverilog
wire ce_g = rd_req | wr_req;  // enabled only when needed
```

## Tool support

- Design Compiler: Does not create the CE condition.
- Genus: Same as DC.
- Yosys: Not done by the tool.

Check with: report_power with SAIF, before and after.
