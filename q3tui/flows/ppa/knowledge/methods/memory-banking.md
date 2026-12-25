---
id: memory-banking
title: "Memory banking"
class: library
owner: spec
scores: {power: 8, performance: 7, area: 4}
---
# Memory banking

Split a large memory into small banks. Each access enables only the bank it needs, and several banks can be read in parallel.

- **Use when:** The memory is large enough; each access touches one part selected by the address.
- **Function:** Needs a macro or cell of the library
- **Watch:** Area rises because each macro has its own periphery.

## Before

```systemverilog
// 1 SRAM 4K x 32
wire ce = cs;
```

## After

```systemverilog
// 4 SRAM 1K x 32, only 1 bank enabled
wire [3:0] bank_ce = cs ? (4'b0001 << addr[11:10]) : 4'b0000;
wire [9:0] row     = addr[9:0];
```

## Tool support

- Design Compiler: Not done. You instantiate the macros yourself.
- Genus: Not done by the tool.
- Yosys: Does not split banks by address for an ASIC.
