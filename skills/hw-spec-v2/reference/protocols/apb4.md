# Card: AMBA APB4 (slave, decoder)

Status: checked.

## Sources

- Arm, *AMBA APB Protocol Specification*, ARM IHI 0024C (APB4, the revision with PSTRB and PPROT): chapters
  "Transfers" (write, read, error response), "Operating States", "Signal Descriptions". Check section numbers against
  your copy; later issues (IHI 0024D/E, APB5) add signals but keep these rules.
- The register block's own behavior: `../csr_generator.md` (wait states, PSLVERR cases): its block CSR-BUS is copied
  verbatim into the HAS bus section; an HDD cites it by label.

## Rules

- All signals are sampled on the rising edge of PCLK; PRESETn is active low.
- A transfer has a **SETUP** phase (PSEL = 1, PENABLE = 0), exactly one cycle, then an **ACCESS** phase (PSEL = 1,
  PENABLE = 1) that lasts until PREADY = 1. The transfer **completes** in the cycle with PSEL & PENABLE & PREADY.
- PADDR, PWRITE, PWDATA, PSTRB, PPROT stay stable from SETUP to the end of ACCESS.
- A new SETUP may follow the completing cycle directly (back-to-back, no idle cycle needed).
- PRDATA and PSLVERR are sampled only in the completing cycle. PSLVERR is valid only there; driving it low otherwise
  is recommended.
- PSTRB[n] enables byte lane PWDATA[8n+7:8n] on a write. The requester drives PSTRB low on a read.
- PPROT[0] = privileged, PPROT[1] = non-secure, PPROT[2] = instruction.
- On an error the spec does not promise the peripheral's state is unchanged: the design must say what happens.
- PSEL to a slave that never raises PREADY hangs the bus: there is no timeout in the protocol.

## Invariants an HDD must state

- **APB-I1** Every transfer completes in a bounded number of cycles: the HDD gives the wait states (min / max) for each
  register and for every other address the slave answers.
- **APB-I2** Nothing gates or delays PREADY on a condition the requester controls or cannot see (a reset still
  releasing, a FIFO state) without a bound: if the slave cannot serve, it completes with PSLVERR (or stalls a stated,
  bounded number of cycles).
- **APB-I3** Every address in the IP's window has a defined answer: mapped registers, reserved / unmapped offsets
  (PREADY = 1 with the stated PSLVERR and PRDATA value), and the decoder answers addresses no slave owns (default
  slave), never leaving PSEL without a PREADY.
- **APB-I4** The PSLVERR cases are listed (partial write, misaligned, PPROT, unmapped, …) with which enable controls
  each (`i_slverr_en`, `i_protect_en` for the generator) and the register state after an error (changed or not).
- **APB-I5** PRDATA's value outside a read's completing cycle and on a read with an error is stated (held / zero).
- **APB-I6** Byte writes: which fields a partial PSTRB writes, or that a partial write is refused.
- **APB-I7** Read side effects (read-to-clear, FIFO pop) happen once per completed read, in the completing cycle, and
  never on a read that ends with PSLVERR — or the HDD says otherwise. With the generator, PRDATA comes from a flop
  loaded before the completing cycle (`../csr_generator.md`): the side effect must act on the value that flop
  captured (a value stored between capture and clear is lost) — prefer the generator's `r2c` type to an IP that
  decodes PSEL / PADDR itself.
- **APB-I8** The decoder: address map (base, size per slave), how PSEL is formed, how PREADY / PRDATA / PSLVERR are
  muxed back (by the selected slave only: PSLVERR back is the selected slave's PSLVERR, the default slave's own
  for unmapped addresses), and the latency it adds (combinational or registered).
- **APB-I9** The reset state: every output the slave drives (PREADY, PSLVERR, PRDATA) has a value during and right after
  reset.

## Typical mistakes

- `o_pslverr = sel_default & PENABLE`: the slaves' own PSLVERR (partial write, misaligned) never reaches the host.
- APB3 used (no PSTRB / PPROT) while the generator needs APB4.
- A reset-release gate like `sync & !PSEL` that waits for the requester to stop: it can wait forever. Release at a
  transfer boundary (`!PSEL | (PENABLE & PREADY)`) or answer PSLVERR until ready.
- Two slaves answer unmapped offsets differently (one relies on the generator's idle PREADY, one muxes its own).
- PSLVERR on PPROT tied to the wrong enable.
