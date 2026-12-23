# Generator facts: the APB-CSR-Generator

The APB-CSR-Generator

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

## Bus behaviour of the register block: COPY VERBATIM into the HAS bus section (§3.2)

Copy the text between the two marker lines into HAS §3.2 as it is. The only change allowed is the tie-off values on its
first line. Do not paraphrase, reorder or add to it, and do not describe this behaviour anywhere else: every other
section and every HDD cites its labels (`CSR-BUS-3`) and never restates it or draws other timing for it.

--- copy from here ---
**Register block bus behaviour (CSR-BUS)** — the APB4 slave port of every register block of this design (APB-CSR-Generator,
synchronous build). Tie-offs: `i_slverr_en` = <0, 1 or the top-level port that drives it>, `i_protect_en` = <0, 1 or the
top-level port that drives it>.

- **CSR-BUS-1** One transfer at a time, no pipelining. A transfer is a SETUP cycle followed by ACCESS cycles.
- **CSR-BUS-2** A transfer without error completes after one fixed wait state: PREADY = 0 in the first ACCESS cycle, 1
  in the second.
- **CSR-BUS-3** An error transfer completes in the first ACCESS cycle (PREADY = 1) with PSLVERR = 1, and no field changes.
- **CSR-BUS-4** With `i_slverr_en` = 1 a transfer is an error transfer when the address is not aligned to the data
  width, when a write has PSTRB not all ones, or when `i_protect_en` = 1 and PPROT[1] = 1. With `i_slverr_en` = 0 there
  is no error response.
- **CSR-BUS-5** Only PPROT[1] is looked at. It causes an error transfer only when `i_slverr_en` = 1 and
  `i_protect_en` = 1.
- **CSR-BUS-6** PSTRB always selects the byte lanes a write updates. With `i_slverr_en` = 0 a partial write updates only
  its lanes; with `i_slverr_en` = 1 it is an error transfer (CSR-BUS-4).
- **CSR-BUS-7** PRDATA comes from a flop and holds the data of the last read without error: a write and an error
  transfer do not change it.
- **CSR-BUS-8** Cycle by cycle, for a transfer without error (cycle 0 is the SETUP cycle). Cycle 0: the address, and
  for a write the write data, are captured. Cycle 1 (first ACCESS, PREADY = 0): a write loads its fields at the end of
  this cycle; a read loads PRDATA at the end of this cycle with the value the register has in this cycle. Cycle 2
  (second ACCESS, PREADY = 1): the written value is on the field outputs and PRDATA is valid. An error transfer takes
  two cycles (CSR-BUS-3) and captures nothing.
- **CSR-BUS-9** An aligned address inside the block that is not a register offset is not an error: a read returns 0, a
  write changes nothing, and the transfer completes with the timing of CSR-BUS-2.
- **CSR-BUS-10** While the block's reset is asserted PREADY, PSLVERR and PRDATA are 0, and a transfer in progress is
  abandoned (no write takes effect). After an error transfer PSLVERR stays 1 until the next SETUP cycle.
--- copy to here ---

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

