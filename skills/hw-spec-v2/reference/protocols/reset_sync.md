# Card: reset synchronization

Status: checked.

## Sources

- Common practice (asynchronous assert, synchronous de-assert), as in Cummings & Mills, "Synchronous Resets?
  Asynchronous Resets? I am so confused!" (SNUG 2002) and "Asynchronous & Synchronous Reset Design Techniques - Part
  Deux" (SNUG 2003).

## Rules

- Assert asynchronously, de-assert synchronously to the destination clock: two (or more) flops whose async reset is the
  raw reset and whose D of the first flop is tied high.
- One synchronized reset per clock domain; a module uses only the reset of its own clock.
- Release order matters when one block's output feeds another's input across domains.
- Reset is not a substitute for a protocol: a bus slave still in reset must not leave the bus hanging.

## Invariants an HDD must state

- **RST-I1** Each reset's source, polarity, whether it is raw or synchronized, and to which clock. The raw reset and
  each synchronized reset have **different names** (e.g. `i_rst_n` raw, `rst_n_sync_apb` synchronized); no port name
  means two things.
- **RST-I2** Synchronizer depth N and the de-assert latency in cycles of the destination clock, as a min–max range, never one number: the output of an N-flop synchronizer changes on the Nth destination clock edge after its input changes, i.e. N−1 to N cycles later (2 flops: 1 to 2). Anything after the synchronizer (an extra flag register) adds its own cycles, stated separately. The HAS states the number once; an HDD refers to it.
- **RST-I3** What a requester sees while a slave is still in reset or just released: the bus answers (PSLVERR or a
  bounded stall, see APB-I2) — never "the host must wait N cycles" alone. While a generated register block is in
  reset, logic outside it (the decoder or the IP's wrapper) gives that answer with fixed PREADY / PSLVERR: nothing
  may rely on how the generated block behaves in reset or on a transfer held across the release.
- **RST-I4** If the release of a reset waits for a bus to be idle, it waits for a **transfer boundary**
  (`!PSEL | (PENABLE & PREADY)`), which always comes, not for the requester to stop (`!PSEL`), which may never come.
- **RST-I5** Software reset (if any): which state it clears, which it keeps, and how long it lasts.
- **RST-I6** Flops without reset (data paths) are listed with why it is safe (never read before written).
- **RST-I7** What the bus outputs (PREADY, PSLVERR, PRDATA) and the interrupt output do when the reset asserts:
  driven from flops, never from the raw reset through combinational logic (that glitches them mid-cycle); the RDC
  argument for every path from the raw reset to a flop of another reset domain.

## Bus behaviour in and across reset (APB): COPY VERBATIM into the HAS reset section (§4.2)

Copy the text between the two marker lines into HAS §4.2 as it is, once per APB clock domain. The only change allowed is
the names in angle brackets. Do not paraphrase, reorder or add to it, and do not describe this behaviour anywhere else:
every other section and every HDD cites its labels (`RST-BUS-4`) and never restates it or describes an in-reset bus
answer of its own. It meets RST-I3, RST-I4 and the bus part of RST-I7; the RDC argument of RST-I7 is still the HAS's to
write. For a bus other than APB the HAS writes the equivalent with the same three properties: no IP sees a partial
transfer, a transfer in or across reset completes in bounded time with an error, and the bus outputs do not depend on a
reset combinationally.

--- copy from here ---
**Bus behaviour in and across reset (RST-BUS)** — the APB4 bus of the clock domain `<apb clock name>`, whose synchronized
reset is `<apb synchronized reset name>`.

- **RST-BUS-1** The decoder holds one flop `r_bus_open`, clocked by `<apb clock name>` and cleared asynchronously by
  `<apb synchronized reset name>`: it is 0 while that reset is low.
- **RST-BUS-2** After release `r_bus_open` is set at the first clock edge that ends a transfer-boundary cycle,
  `!PSEL | (PENABLE & PREADY)`: its next state is `r_bus_open | !PSEL | (PENABLE & PREADY)`. Only the reset clears it.
  So `r_bus_open` is still 0 in the first 1 to 2 cycles in which `<apb synchronized reset name>` is high.
- **RST-BUS-3** An IP's select is `PSEL & (its address hit) & r_bus_open`. No IP ever sees an ACCESS cycle without its
  SETUP cycle: a transfer reaches its IP only if `r_bus_open` = 1 in its SETUP cycle.
- **RST-BUS-4** While `r_bus_open` = 0 the decoder answers every transfer itself, as an error transfer with the timing of
  CSR-BUS-3: PREADY = 1 and PSLVERR = 1 (fixed values), PRDATA = 0 (only for a transfer the decoder answers
  itself under this rule; an error transfer an IP answers keeps CSR-BUS-7), and the transfer changes nothing (no IP sees it). A transfer that starts in reset or straddles the release completes with this
  answer in its first ACCESS cycle; one that is in ACCESS when the reset asserts completes with it in that cycle or the
  next. The next transfer that starts with `r_bus_open` = 1 is served normally.
- **RST-BUS-5** PREADY, PSLVERR and PRDATA are functions of `r_bus_open`, the bus inputs and the IPs' registered outputs
  only: neither the raw reset nor `<apb synchronized reset name>` appears in their equations.
- **RST-BUS-6** The bus-facing flops of every IP on this bus (its register block and any logic that sees its select) are
  reset by `<apb synchronized reset name>`, the same reset as `r_bus_open`, so every IP is out of reset before it can be
  selected.
--- copy to here ---

## Typical mistakes

- `rst_release = r_sync2 & !i_apb_psel`: stalls forever under continuous traffic.
- `i_rst_n_apb` used both as the raw reset and as the IP's synchronized reset.
- "Host must not access for 3 cycles after reset" with nothing in hardware enforcing it.
- `o_pready = r_ready & i_rst_n_ext`: the raw reset gates a bus output combinationally.
