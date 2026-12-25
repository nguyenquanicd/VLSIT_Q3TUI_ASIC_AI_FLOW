# Card: interrupts

Status: checked.

## Sources

- Common practice of peripheral interrupt logic (raw status, enable mask, sticky status cleared by writing 1, combined
  output). The register block's priority on a same-cycle set and clear: `../csr_generator.md` (the hardware load wins).

## Rules

- Each source sets a sticky status bit on its event; software clears it by writing 1 (`w1c`). The interrupt output is
  `|(status & enable)`, a level, held until software clears the cause.
- Level sources (a FIFO above threshold) are either the status itself (cleared by removing the cause) or latched; say
  which.
- A combined SoC interrupt is an OR of the IPs' outputs; software reads each IP's status to find the source.

## Invariants an HDD must state

- **IRQ-I1** Per source: event, status bit, enable bit, type (edge-latched or level) and how it is cleared. Each
  status bit is its own 1-bit register field with its own hardware load: one multi-bit `w1c` field loaded by one
  `hw_we` loses a same-cycle software clear of its other bits.
- **IRQ-I2** A set and a software clear in the same cycle: the event is not lost (with the generator, the hardware load
  wins — state it, cite `csr_generator.md`).
- **IRQ-I3** Whether status sets while its enable is 0 (pending visible) and whether enabling it then raises the output.
- **IRQ-I4** Output: level, polarity, registered (always registered when it leaves the chip or may reach another clock domain: a combinational OR can glitch into a synchronizer), latency from event to output (from an asynchronous event: as a min–max range in cycles (N−1 to N for an N-flop synchronizer, plus the cycles of each register after it), never one number, stated once in the HAS).
- **IRQ-I5** The SoC combine: which IP outputs are ORed, where (top module), and that no IP's output is dropped.
- **IRQ-I6** Every buffer a driver fills or drains by interrupt has a cause for it (TX empty / below threshold, RX not
  empty / above threshold). The reference ISR reads the status, clears the bits it read, THEN serves them, so an
  event that arrives during the service raises the interrupt again instead of being cleared unseen.

## Typical mistakes

- An interrupt status driven from a register type that cannot be set by hardware.
- Clearing the status while the level cause is still present, then losing the next event.
- An ISR that drains a FIFO and clears the status afterwards (a byte arriving after the last check is never seen).
- A FIFO feature with only a "done" cause, so an interrupt-driven driver cannot keep it filled.
