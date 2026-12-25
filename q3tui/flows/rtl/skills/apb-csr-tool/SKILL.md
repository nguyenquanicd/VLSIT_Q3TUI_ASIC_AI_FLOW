---
name: apb-csr-tool
description: What the APB-CSR-Generator makes (APB4 slave, field types, ports, CDC bridge), its limits, and how the generated module connects to the rest of the design.
---

# The APB-CSR-Generator

Python tool (https://github.com/nguyenquanicd/APB-CSR-Generator), version 3.7 (its `README.md` "Version history" and
`spec/CSR_Generator_Specification.md` are the authority). Input: an Excel workbook, one sheet per register block (Q3TUI
writes it from `src/rtl/csr/csr_map.json`). Output: one SystemVerilog CSR module (`RTL/<module>.sv`, `RTL/filelist.f`)
and, under `RTL/models/`, the 2-flop synchronizer model `m_csr_sync` (used only when asynchronous). Bus per sheet:
**APB4** (8/16/32-bit data), AXI4-Lite or AHB-Lite; Q3TUI uses APB4.

## What the APB4 module does
- SETUP / ACCESS; synchronous build: `PREADY` = 1 in the first ACCESS cycle of an error transfer, after one fixed wait
  state otherwise; `PRDATA` comes from a flop and holds the data of the last read without error. One transfer at a time.
- `PSTRB` always selects the byte lanes a write updates. With `i_slverr_en` = 1 a SETUP is an error (PSLVERR = 1, no
  field changes) when the address is not aligned to the data width, when a write has `PSTRB` not all ones, or when
  `i_protect_en` = 1 and `PPROT[1]` = 1. With `i_slverr_en` = 0 there is no error response and a partial write updates
  only its lanes. Only `PPROT[1]` is looked at.
- Field types and the next value of the field's flop (`we` a write to the register, `rd` a read, `hw_we`/`hw_wdata` the
  hardware load):

| Type | Software read | Software write | Next value |
|---|---|---|---|
| `rw` | stored value | loads | `we ? wdata : Q` |
| `ro` | live input `i_<reg>_<field>` | ignored | no flop |
| `rwi` | stored value | loads | `hw_we ? hw_wdata : (we ? wdata : Q)` |
| `w1c` | stored value | a 1 clears the bit | `hw_we ? hw_wdata : (we ? ~wdata & Q : Q)` |
| `w0c` | stored value | a 0 clears the bit | `hw_we ? hw_wdata : (we ? wdata & Q : Q)` |
| `w2c` | stored value | any write clears the field | `hw_we ? hw_wdata : (we ? 0 : Q)` |
| `r2c` | value before the clear | ignored | `hw_we ? hw_wdata : (rd ? 0 : Q)` |
| `wo` | 0 | loads | `we ? wdata : Q` (a synchronous clear `i_hw_clr_<reg>_<field>`) |
| `reserved` | 0 | ignored | no flop |

  A hardware load and a software access in the same cycle: **the hardware load wins** for every type that has one, so a
  hardware event is never lost. Every stored bit has an asynchronous reset to its reset value.

## Ports of the generated module
- Clocks / resets: `i_clk_apb i_rst_n_apb`; `i_clk_reg i_rst_n_reg` (tie to the APB ones when `PARA_ASYNCHRONOUS` = 0).
  The module has no reset synchronizer: the integrator releases each reset synchronously to its clock.
- APB: `i_apb_psel i_apb_penable i_apb_pwrite i_apb_paddr i_apb_pwdata i_apb_pstrb i_apb_pprot`,
  `o_apb_pready o_apb_pslverr o_apb_prdata`; static inputs `i_protect_en i_slverr_en` (constant after reset).
- Per field, `<reg>_<field>`: `ro` -> `i_<reg>_<field>`; `rw` -> `o_<reg>_<field>`; `wo` -> `o_<reg>_<field>` and
  `i_hw_clr_<reg>_<field>`; `rwi`/`w1c`/`w0c`/`w2c`/`r2c` -> `o_<reg>_<field>`, `i_hw_we_<reg>_<field>` (one bit for
  the field) and `i_hw_wdata_<reg>_<field>`. Hardware ports belong to the register clock domain.
- The csr step lists the generated module's real ports (`csr_report.json` `ports`, `q3tui act csr_show`): use those.

## Connecting it (the design's side)
- Bus ports connect to the design's own APB slave ports; `i_protect_en`/`i_slverr_en` come from the design's ports or
  are tied as the spec says; PREADY / PSLVERR / PRDATA go back to the bus.
- Per-field ports go to the logic that produces (`ro`, hardware loads) or consumes (outputs) the value. A hardware input
  tied to 0 is a decision the spec must support; say so in a comment.

## Limits you must respect
- One transfer at a time, no pipelining; APB4 only in Q3TUI (no APB5 signals); a field is never wider than the data.
- The synchronizer model `m_csr_sync` is a placeholder for a verified library cell: tell the integrator when the design
  is asynchronous.
- The generated file is never edited by hand or rewritten by an LLM: change the register map (or the spec) and
  generate again.
