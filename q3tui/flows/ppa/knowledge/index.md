# PPA knowledge: index

One line per method; open `methods/<id>.md` only for the methods that fit the finding. Scores are a qualitative judgement (1-10, 5 = no change, above 5 better), never a measurement: do not turn them into percentages.

| Class | Meaning |
|---|---|
| `logic` | Logic only: registers unchanged (Formality can check it) |
| `state` | Same I/O per cycle, but registers or assumptions change (simulation / sequential check) |
| `tool` | Tool option, no RTL change |
| `interface` | Changes latency, throughput or interface: the spec decides first |
| `intent` | Power intent or constraints (UPF / SDC), not RTL |
| `library` | Needs a macro or cell of the library |

| id | Class | Owner | Improves | Costs | Use when |
|---|---|---|---|---|---|
| `pipelining` | interface | spec | performance | power, area | Extra latency is acceptable; no feedback loop needs the result in the next cycle. |
| `parallelism` | interface | spec | performance | power, area | Items can be processed independently; there is area budget left. |
| `time-multiplexing` | interface | spec | area | performance | The required throughput is below what the hardware can do; inputs can be held stable. |
| `memory-banking` | library | spec | power, performance | area | The memory is large enough; each access touches one part selected by the address. |
| `storage-choice` | library | spec | power, area | performance | The ports and the read latency of an SRAM fit the design. |
| `memory-hierarchy` | interface | spec | power, performance | area | The same data is read again in a known pattern. |
| `bit-width` | state | rtl | power, performance, area | - | The value range is known, or a measured error is acceptable. |
| `clock-domains` | interface | spec | power, performance | area | Some blocks run much slower than the rest. |
| `dvfs` | intent | spec | power | area | The load varies a lot; there are a regulator, a PLL and a controller. An SoC-level decision. |
| `power-gating` | intent | spec | power | performance, area | The block is idle long enough to pay for switching off and on; leakage matters. |
| `block-sleep` | library | rtl | power | - | The block has idle phases that control signals can tell. |
| `clock-gating-enable` | logic | rtl | power, area | performance | Many bits share one enable and often keep their value. |
| `self-gating` | tool | tool | power | performance, area | The register has no explicit enable and its data changes rarely. |
| `clock-gating-activity` | state | rtl | power | performance | There is a SAIF of a real workload; sequential equivalence can be shown. |
| `operand-isolation` | logic | rtl | power | performance, area | The block is large and its output is often unused. |
| `memory-enable` | state | rtl | power | - | The design has SRAMs. |
| `fsm-encoding` | state | rtl | power, performance | area | The FSM decode is on the critical path. |
| `resource-sharing` | logic | rtl | area | performance | The operations are never needed in the same cycle. |
| `datapath-rewrite` | logic | rtl | power, area | - | The expression has a common factor or operator. |
| `adder-tree` | logic | rtl | power, performance, area | - | Three or more operands are added. |
| `arithmetic-architecture` | logic | rtl | power, performance, area | - | The design has wide arithmetic. |
| `constant-multiply` | logic | rtl | power, performance, area | - | One operand is a constant. |
| `priority-to-parallel` | state | rtl | power, performance, area | - | The conditions are proven mutually exclusive. |
| `late-arriving` | logic | rtl | performance | area | You know which signal arrives late; there is area left. |
| `retiming` | tool | tool | performance | area | There are registers next to deep logic; registers may change name and place. |
| `register-duplication` | state | rtl | performance | power, area | A report shows a high-fanout net on the critical path. |
| `remove-datapath-reset` | state | rtl | power, performance, area | - | The data always travels with a valid bit, and it is not secret: keys and plaintext must be cleared by reset. |
| `circular-buffer` | state | rtl | power | area | The FIFO or delay line is deep and the word wide. |
| `gray-code` | state | rtl | power | performance, area | The value changes step by step. |
| `bus-invert` | interface | spec | power | performance, area | The bus is wide with a large load (off-chip, very long wires) and many bits change. |
| `lfsr-counter` | state | rtl | performance, area | power | Only "N reached" matters, not the binary value. |
| `multicycle-path` | intent | sdc | power, performance, area | - | The RTL guarantees launch and capture are N cycles apart. |
| `glitch-reduction` | interface | spec | power, performance | area | A large consumer sits behind deep logic. |
