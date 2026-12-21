# Terminal Mermaid comparison

From this directory run `bun install --frozen-lockfile --ignore-scripts`,
then `bun run.ts --preview` for side-by-side evaluation in the same terminal
and `bun run.ts` for timings. Dependencies are isolated from the application.

Windows, Bun 1.4.4. Times in milliseconds, median / p95 of 51 synchronous
renders after five warmups. Includes conversion to plain text. Excludes
imports, Markdown parsing, OpenTUI layout and painting. Each chain runs in
a separate process with a three-second budget including startup. The
beautiful-mermaid chain probe attempts just two draws due to memory cost.

| Input | beautiful-mermaid 1.1.3 | grok-mermaid 0.2.3 |
| --- | --- | --- |
| Linear | 0.404 / 1.093 | 0.427 / 0.953 |
| Branch | 0.594 / 1.046 | 0.201 / 0.614 |
| Sequence | 0.042 / 0.088 | 0.171 / 0.258 |
| State | 0.215 / 0.319 | 0.166 / 0.318 |
| Class | 0.066 / 0.153 | 0.250 / 0.457 |
| 32 nodes | timeout | 1.158 / 2.799 |
| 128 nodes | timeout | 4.840 / 8.616 |

Prefer grok-mermaid for the next integration trial. It draws the return
transition separately, preserves send() and flags the unclosed label.
The wrapper rejects warnings to avoid displaying partial diagrams.
Beautiful-mermaid draws a single A node for that malformed example.
Label checks alone do not verify edges or full Mermaid compatibility.
Keep source and a diagnostic available on failure. Cache successful output
by source, then verify scrolling and expansion in OpenTUI.

## Block diagram prototype

Run `bun run.ts --block --preview` for bends, detours, UART, bus and labeled links.
Use `bun run.ts --block` for timings and `bun test block.test.ts` for checks.
This standalone renderer implements a subset of
[Mermaid block syntax](https://mermaid.js.org/syntax/block).
It accepts block and block-beta headers, rectangular nodes, columns,
space, column spans, named nested groups and orthogonal links.
Arrowheads replace a cell on the destination border. Routing tries
straight paths and centered bends before looking for a free detour.
Links start in declaration order. A failed route or label placement
can trigger a full redraw in another order.
Declare links on separate lines. Styling and other shapes are unsupported.

On the same Windows and Bun setup, median / p95 in milliseconds were
0.089 / 0.175 for bends, 0.043 / 0.205 for detours, 0.072 / 0.266 for UART,
0.078 / 0.127 for the bus and 0.070 / 0.238 for the labeled link.
Eight-column grids without links measured
0.133 / 0.296 for 32 nodes and 0.800 / 1.161 for 128 nodes.
These grids exercise layout and text drawing only. They are different
workloads from the connected chains above.

### Routing stress test

The following two sections record historical single-port results.
Run `bun stress.ts --no-crossings --preview` to exercise the same fixtures with the current
port allocator. The original renderer exhibited an order-sensitive
failure. Each successful render is checked by tracing every junction through
the line glyphs to the intended arrowhead. This check assumes flat, unlabeled
links and fixed-width node IDs. Reported times exclude verification and
terminal painting. After one initial draw, 21 samples give these results.

| Layout | Blocks | Links | Median / p95 ms |
| --- | ---: | ---: | --- |
| Empty grid | 512 | 0 | 1.688 / 3.170 |
| Vertical chain | 512 | 511 | 5.736 / 6.763 |
| 16 by 16 nearest neighbors | 256 | 480 | 2.324 / 3.788 |
| 17 by 17 partial mesh | 289 | 512 | 3.383 / 5.804 |

The parser rejects item 513 or link 513. The routing limit varies by layout.
Four cardinal links from the center of a 3 by 3 grid work. Adding a fifth
to a corner fails. Connecting two rows in reverse column order works at
three columns but fails at four in the tested order.

On a 2 by 2 grid numbered 0, 1, 2, 3 in reading order, link 1 to 2, then
0 to 3, then 1 to 3. The last link fails. Reversing declaration order works.
Testing every ordered subset of the six unique lower-to-higher ID links
gave 6/6, 30/30, 118/120, 320/360, 382/720 and 0/720 successes for
one through six links. All 15 orders on three blocks in a row worked.

The seeded trials shuffle all lower-to-higher pairs and cap each node at
three incident edges. Results below count successful prefixes out of 100
per grid. These synthetic distributions do not estimate production reliability.

| Grid | 4 links | 6 links | 8 links | 10 links | 12 links |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 by 3 | 88 | 46 | 10 | 1 | 0 |
| 4 by 4 | 92 | 62 | 28 | 6 | 1 |

### Perpendicular crossings

Compare `bun stress.ts --no-crossings` with `bun stress.ts` using the same
seed. Add `--preview` to inspect an example. A second search runs only
when no clear route exists. It can cross straight wire interiors at right
angles. The verifier follows both paths straight through each ╪ and
requires exactly one pass on each axis.

| Grid | 4 links | 6 links | 8 links | 10 links | 12 links |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 by 3 | 98 | 91 | 67 | 32 | 14 |
| 4 by 4 | 99 | 96 | 89 | 72 | 51 |

On the 4 by 4 grid, 15 of 100 samples with 16 links succeeded.
Across 250 successful prefixes containing crossings on this grid,
median / p95 render times were 0.693 / 1.855 ms. This mixes link counts.
The exhaustive 2 by 2 results were 6/6, 30/30, 118/120, 329/360,
501/720 and 176/720. The three-link order failure, fifth central
connection and four-column reverse connection failure persist.

### Multiple ports and variable block sizes

Run `bun run.ts --block --preview` for the controller with separate request
and return paths. Single-column blocks keep their natural width. Explicit
spans still fill the requested columns. Blocks grow with label width,
incident link count and parallel links. Ports exclude corners. The renderer
tries straight links first and prefers a gap between neighboring ports.

`bun stress.ts --preview` checks the borders of each rectangle and follows
each wire independently. The 3 by 3 center now reaches all eight neighbors
(median 0.168 ms, p95 0.225 ms). All 720 orders of the six forward links on
the 2 by 2 grid succeeded. Reverse matching between two rows succeeds at
four columns but still fails at five and eight in the tested order.

| Grid | 4 links | 6 links | 8 links | 10 links | 12 links | 16 links |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 3 by 3 | 100 | 98 | 90 | 70 | 44 | n/a |
| 4 by 4 | 100 | 100 | 95 | 90 | 81 | 32 |

Counts use the same 100 seeded samples per grid. The 307 successful
4 by 4 prefixes containing crossings took 0.762 / 1.779 ms median / p95.
The 289-block partial mesh with 512 links took 4.275 / 8.138 ms.

### Retrying link order

Compare `bun stress.ts --no-retry` and `bun stress.ts`. Both runs use the
same samples and check each prefix independently. After a failure the
renderer tries the blocked link first, then reverse declaration order,
then the newly blocked link first in that reversed order. Each redraw
starts with the same blocks and empty wiring. The retry cap is three
or the integer part of 120,000 divided by canvas area, whichever is less.

Counts are successes per 100 seeded samples. Times are median / p95 ms
across all 100 attempts, including failures and excluding verification.

| Grid | Links | First order | With retries | First order ms | With retries ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 by 3 | 10 | 70 | 94 | 0.473 / 1.203 | 0.548 / 2.188 |
| 3 by 3 | 12 | 44 | 76 | 0.570 / 1.240 | 0.972 / 3.031 |
| 4 by 4 | 10 | 90 | 100 | 0.545 / 1.334 | 0.591 / 2.002 |
| 4 by 4 | 12 | 81 | 96 | 0.723 / 1.932 | 0.762 / 3.200 |
| 4 by 4 | 16 | 32 | 64 | 0.995 / 2.837 | 2.708 / 6.020 |

The two-row reverse matching sample now succeeds at five columns.
Eight columns still fail. These measurements cover the renderer only.
