# Card: GPIO

Status: checked.

## Sources

- No standard. Common practice of microcontroller GPIO blocks (direction / output / input / interrupt registers) and
  metastability practice for asynchronous inputs (two-flop synchronizer).

## Rules

- Each pin has an output value, an output enable (direction) and an input. In reset, pins are inputs (OE = 0) so the
  SoC does not drive the board before software sets it up.
- Pin inputs are asynchronous: synchronize each with two flops (or more at high clock rates) before any logic uses
  it. A multi-bit input bus is not coherent across bits after synchronization.
- Edge detection compares the synchronized value with its previous value (one more flop); the minimum pulse width
  that is always seen is about two clock periods plus setup / hold.
- Reading the input register returns the synchronized value, two to three cycles late.

## Invariants an HDD must state

- **GPIO-I1** Reset state of every pin: OE = 0 (input) unless the HAS says otherwise, output value.
- **GPIO-I2** Input synchronizer depth and the latency from pin to input register and to interrupt, each as a min–max range in cycles (N−1 to N for an N-flop synchronizer, plus the cycles of each register after it), never one number, stated once in the HAS.
- **GPIO-I3** Interrupt modes per pin (rising, falling, both, level) and the minimum pulse width that is detected;
  shorter pulses may be missed — the HDD says so.
- **GPIO-I4** Whether there is a debounce / glitch filter (none is fine, but stated).
- **GPIO-I5** Read of the input register when a pin is an output (reads the pad, or the output value).
- **GPIO-I6** Atomic per-pin updates if more than one software agent writes (set / clear registers or byte strobes) —
  or that read-modify-write is the only way.

## Typical mistakes

- A note that an edge can be "falsely" detected without saying when (only on a change of mode or right after reset).
- Interrupt status that misses an event when software clears it in the same cycle (see `interrupt.md`).
