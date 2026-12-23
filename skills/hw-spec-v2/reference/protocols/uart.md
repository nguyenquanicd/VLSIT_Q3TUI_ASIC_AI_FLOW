# Card: UART (asynchronous serial)

Status: checked.

## Sources

- No single standard. Functional reference: Texas Instruments, *PC16550D Universal Asynchronous Receiver/Transmitter
  with FIFOs* datasheet (frame format, 16× sampling, line status: overrun, parity, framing, break; FIFO trigger
  levels). Electrical levels (RS-232: TIA-232-F) are outside an on-chip UART.

## Rules

- Line idles high (mark). Frame: start bit (low), 5–8 data bits LSB first, optional parity (even / odd / stick), 1, 1.5
  or 2 stop bits (high). 8N1 = 8 data, no parity, 1 stop.
- Baud divisor: `div = f_clk / (oversampling × baud)`; the error from rounding must stay within the receiver's tolerance
  (about ±2 % total between both ends for 8N1 with 16× sampling).
- Receiver: synchronize RX (2 flops) first; detect the falling edge of the start bit; with 16× sampling, check the start
  bit again at its middle (sample 8) to reject glitches; sample each bit at its middle (majority of 3 samples is common).
- Framing error: the stop bit is sampled low. Break: RX low for longer than a whole frame (start + data + parity +
  stop). Parity error: received parity wrong. Overrun: a byte arrives with the receive buffer full — the new byte (or
  the oldest, say which) is lost.
- Transmitter: TX is high in reset and when idle; a byte written while busy is queued (FIFO / holding register) or
  refused.

## Invariants an HDD must state

- **UART-I1** Frame format and which options software can set (data bits, parity, stop bits), with the reset value.
- **UART-I2** Baud generation: divisor formula, its register, the baud error at the target clock for each supported
  baud rate, and what a divisor of 0 does.
- **UART-I3** RX path: synchronizer (depth N, its latency a min–max range of N−1 to N cycles plus the cycles of each register after it, never one number, stated once in the HAS), start-bit validation (false start rejected), sample point(s) per bit.
- **UART-I4** Each error (framing, parity, overrun, break): how it is detected, which status bit, whether the byte is
  kept, and how the receiver recovers (waits for idle-high before the next start bit).
- **UART-I5** TX: idle level, what happens when software writes while full (dropped, refused with PSLVERR, or
  overwrites), and when "TX empty" vs "TX done" (last stop bit sent) are true.
- **UART-I6** FIFO depths, full / empty / threshold flags, and what reading an empty RX buffer returns.
- **UART-I7** Behavior when software changes the format or divisor during a frame (finish the frame, or undefined and
  forbidden — then a check refuses it or the HAS says it is safe).
- **UART-I8** How a write to the TX data register and a read of the RX data register reach the logic (the strobe or
  flag the UART uses to see a new byte and to pop one), using only the ports `../csr_generator.md` gives for the field
  types the map may use (`../csr.md`); what software reads back from TX data.
- **UART-I9** Every way a TX byte can leave the buffer without being sent (replaced while full, flushed, dropped
  when TX is disabled, reset) and the flag software sees for it; the "TX done / empty" event fires on every path that
  empties the buffer, sent or not, so an interrupt-driven driver never waits forever.

## Typical mistakes

- TX data typed `rwi` with a hardware clear (only `wo` has `i_hw_clr_`).
- Read of an empty RX FIFO returns X.
- Error recovery described differently in the HAS and the HDD.
