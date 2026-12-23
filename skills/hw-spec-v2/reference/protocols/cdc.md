# Card: clock-domain crossings (CDC) and asynchronous FIFOs

Status: checked.

## Sources

- C. E. Cummings, "Clock Domain Crossing (CDC) Design & Verification Techniques Using SystemVerilog", SNUG 2008.
- C. E. Cummings, "Simulation and Synthesis Techniques for Asynchronous FIFO Design", SNUG 2002.

## Rules

- A single-bit level crosses through a 2-flop (or deeper) synchronizer only if it stays stable for at least two
  destination cycles plus one source cycle; a shorter pulse can be missed. A pulse crosses as a toggle or a handshake.
- A multi-bit value crosses as a Gray code that changes one bit per source cycle (FIFO pointers), or as data held
  stable under a synchronized handshake / enable. Never synchronize the bits of a binary count independently.
- Asynchronous FIFO: write pointer in Gray, synchronized into the read domain for "empty"; read pointer in Gray,
  synchronized into the write domain for "full". Each flag is computed in the domain that uses it, from the
  synchronized pointer; a flag of one domain is never sent through a level synchronizer to the other (it can pulse
  for one source cycle).
- Constraints: each crossing path has a bound (`set_max_delay -datapath_only`, at most one destination period for a single bit or held data). A Gray bus is
  bounded by its SOURCE clock: the pointer can change every source cycle, so both its max delay and the skew between
  its bits are below one source period, and never above one destination period (use the smaller of the two periods,
  written as a number in ns: 200 MHz into 75 MHz gives 5.00 ns, not 13.33 ns). Each direction of a FIFO has its own
  number. In common STA tools `set_clock_groups -asynchronous` overrides `set_max_delay` on the
  same paths. The HAS chooses ONE of the two for the whole design and states it once (HAS §8.1); it never leaves the
  choice to the integrator, and no HDD states the other. A design with a Gray bus or data held under a handshake
  needs the bound, so it uses `set_max_delay` and forbids clock groups on those paths.
- A glitch filter of N samples at period T rejects a pulse only if the pulse covers fewer than N samples: a pulse of
  width W covers up to floor(W / T) + 1 samples, so rejecting every pulse up to W needs N > floor(W / T) + 1.
- Latencies across a crossing are ranges in destination clock cycles: the output of an N-flop synchronizer changes on
  the Nth destination clock edge after its input changes, i.e. N−1 to N cycles later (2 flops: 1 to 2). Anything after
  the synchronizer (an extra flag register) adds its own cycles, stated separately. The number is stated once, in the
  HAS; other documents refer to it.

## Invariants an HDD must state

- **CDC-I1** Every crossing: source and destination clocks, signal, kind (level, pulse, multi-bit), the structure used
  (synchronizer depth, toggle, handshake, Gray) and why it is safe for that kind.
- **CDC-I2** For a level: the minimum time it stays stable in the source domain against the destination period.
- **CDC-I3** For multi-bit data: what keeps it stable while it is sampled (Gray, held under handshake).
- **CDC-I4** The latency of every crossing as a min–max range in destination cycles, and what each side sees meanwhile
  (a FIFO's "full" may stay set for that long after a read: conservative, never optimistic).
- **CDC-I5** The constraints of every crossing (max delay / skew bound / clock groups, one of them per path) and the
  synthesis attributes that keep synchronizer flops together.
- **CDC-I6** Reset of each domain and how the two sides come out of reset (no crossing reads a value from a domain
  still in reset as valid).

## Typical mistakes

- A "full" flag registered in the write domain sent to the read domain through a level synchronizer.
- `set_clock_groups -asynchronous` and `set_max_delay` on the same CDC paths, with the max delay silently ignored.
- The HAS offers "clock groups or max delay" while an HDD relies on the max delay: with clock groups the bound is gone.
- A Gray pointer from a fast clock into a slow one bounded by the destination period: two pointer changes fit in the
  bound, so the synchronizer can capture a value that is not a Gray neighbour.
- A 3-sample glitch filter claimed to reject pulses up to 3 sample periods.
