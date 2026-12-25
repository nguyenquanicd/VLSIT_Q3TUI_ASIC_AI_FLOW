---
id: storage-choice
title: "Right storage element (SRAM / register file / FF)"
class: library
owner: spec
scores: {power: 8, performance: 4, area: 9}
---
# Right storage element (SRAM / register file / FF)

Large arrays go to SRAM macros; small or many-port arrays to a register file or flip-flops. At large capacity SRAM is smaller and uses less power than flip-flops.

- **Use when:** The ports and the read latency of an SRAM fit the design.
- **Function:** Needs a macro or cell of the library
- **Watch:** SRAM limits the number of ports and has 1 cycle of read latency. For a very small array flip-flops are smaller.

## Before

```systemverilog
// becomes 32768 FFs + a huge read mux
logic [31:0] mem [0:1023];
always_ff @(posedge clk) begin
  if (ce && we) mem[addr] <= wd;
  if (ce && !we) rd <= mem[addr];
end
```

## After

```systemverilog
// SRAM macro (cell name depends on the memory compiler)
sram_1024x32 u_mem (
  .CLK(clk), .CE(ce), .WE(we),
  .A(addr), .D(wd), .Q(rd));
```

## Tool support

- Design Compiler: Does not infer SRAM. A reg array becomes flip-flops; instantiate a macro from the memory compiler.
- Genus: Same as DC.
- Yosys: ASIC: same as DC. FPGA: infers block RAM (memory_libmap).

Check with: report_area: an unusually large noncombinational part is the sign.
