# Step Inspect viewer benchmark

## Decisions supported by this run

1. Stop reloading unchanged output first. With the real screen and mock client,
   completing Simulation caused a second read of the open RTL Generation file in
   **every trial**. Keep the mounted view, selected path, loaded pages and scroll
   offset when the execution, run, worktree, artifact, revision, file and view
   configuration still match. Refresh status independently. Test for zero
   additional content reads on unrelated events and a fresh read on revision change.
2. For code, prototype a small overlapping buffer with line numbers. Show
   plain text immediately and apply syntax spans when ready. Preserve lexer
   state across boundaries before relying on viewport highlighting. A
   48-line buffer for a 24-row viewport is a measured starting point.
3. For documents and sections, try a block-aware Markdown reader using
   marked and OpenTUI styled text. Render the first screen before processing
   later blocks. Keep section IDs and revisions for review. Benchmark real
   documents with nested lists, fences, links, tables and non-ASCII text before
   choosing a production renderer.
4. Keep bounded row counts even with TCN Table. A compact read-only grid
   merits a separate prototype for large reports. The flat text baseline below
   has no selection, column resizing, borders or cell interaction.
5. Avoid a file-size cutoff based solely on these data. A single long ASCII
   line in a native text buffer was inexpensive. The density of syntax tokens,
   Markdown blocks and UI nodes matters.

The baseline predates the output refresh fix below. No alternative renderer
or benchmark-only dependency was added to the application.

## Follow-up on unrelated updates

The [follow-up data](after-refresh.jsonl) use the same WSL2 integration case
and the same three runs of 20 round trips with the refresh fix applied.

| Metric | Baseline | After refresh fix |
| --- | ---: | ---: |
| RTL file reads per unrelated Simulation update | 1, 1, 1 | 0, 0, 0 |
| Median update time | 32.0 ms | 14.2 ms |
| Overview switch p95 | 88.6 ms | 90.5 ms |
| Outputs switch p95 | 81.4 ms | 86.4 ms |

The fix targets the mounted viewer. Switching tabs still remounts content.
These trials show no tab-switch speedup. The mock measures read counts and
headless frame time, not latency with a live server. Runtime tests separately
cover revalidation, changed revisions, scroll, focus and previously loaded rows.

```sh
bun benchmarks/viewers/summary.ts benchmarks/viewers/after-refresh.jsonl
```

## Measurements

Ubuntu 22.04.5 on WSL2, kernel 5.15.167.4, Intel i5-13420H, 12 logical CPUs,
7,787 MiB available to the VM in total. Bun 1.4.4, OpenTUI core and React
bindings 0.8.4, React 19.3.1. TCN 0.4.0 components from this checkout.
Synthetic ASCII fixtures on the Linux filesystem. The integration case uses
the working-tree version of Step Inspect and UART mock, not a server.

Open is the median in milliseconds from toggling the viewer to capturing a
frame with the expected first content marker. Peak is median process peak RSS
in MiB, including the runtime, source and second mount. Each successful
configuration ran in three fresh processes. Scroll is the pooled nearest-rank
p95 of 20 synthetic key-to-render samples per trial, in milliseconds. It
excludes terminal emulation, display and human input latency. A small scroll
time does not compensate for a long initial block.

| Input | Implementation | Open ms | Scroll p95 ms | Peak MiB |
| --- | --- | ---: | ---: | ---: |
| 10k RTL lines | Full highlight | 432 | 4.3 | 161 |
| 10k RTL lines | 24 highlighted lines | 51 | 13.8 | 80 |
| 100k RTL lines | TCN CodeBlockContent, uncolored | 355 | 10.7 | 246 |
| 100k RTL lines | OpenTUI text with line numbers, uncolored | 189 | 4.9 | 215 |
| 100k RTL lines | Full highlight | RSS stop | — | >768 |
| 100k RTL lines | 24 highlighted lines | 62 | 10.5 | 96 |
| 100 kB Markdown | OpenTUI Markdown | 2,547 | 1.7 | 173 |
| 100 kB Markdown | marked subset, entire file | 151 | 3.5 | 98 |
| 100 kB Markdown | marked subset, first block page | 53 | 3.5 | 71 |
| 1 MB Markdown | OpenTUI Markdown | Timeout | — | — |
| 1 MB Markdown | marked subset, entire file | 662 | 8.4 | 248 |
| 1 MB Markdown | marked subset, first block page | 37 | 2.1 | 73 |
| 1k sections | OpenTUI Markdown per section | 1,215 | 5.0 | 203 |
| 1k sections | First eight sections in styled text | 48 | 3.0 | 71 |
| 1k rows | Full TCN Table | 914 | 16.0 | 257 |
| 10k rows | Full TCN Table | RSS stop | — | >768 |
| 10k rows | TCN Table, 12 visible rows | 87 | 21.5 | 91 |
| 1M characters | Native text, horizontal scroll | 26 | 3.3 | 70 |

### Paired scrolling stress test

120 inputs per trial, 60 forward then 60 backward. Each windowed frame was
checked for the expected first visible row. CPU time is user plus system time
for opening, scrolling, resizing, leaving and reopening, including test work.
It is not a percentage. Row validation is outside the scroll timer.

| Variant | Open ms | Scroll p95 ms | CPU ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: |
| 100k RTL, highlight 24 lines per movement | 68.4 | 6.4 | 1,216 | 126 |
| 100k RTL, highlight 48 lines every 24 lines | 68.5 | 4.3 | 740 | 119 |
| 10k rows, window of 12 TCN rows | 107.8 | 12.5 | 2,328 | 130 |
| 10k rows, 12 padded text rows | 19.0 | 3.2 | 509 | 82 |

The stress run and short run have different cold-key proportions. Compare
variants within a run. Buffered code reduced CPU time by 39% in the stress run.

### Existing screen

At 110 × 30, three runs of 20 Overview → Outputs round trips gave p95 times
of 88.6 ms for Overview and 81.4 ms for Outputs. Simulation completion while
viewing rtl/uart.sv took a median 32 ms and always re-read that file.
These measurements use the small mock file and include React act and capture.

One additional 100-cycle run sampled memory after forced JS GC every five
cycles. JS heap grew from 15.22 to 18.95 MiB at cycle 20 and 19.94 MiB at
cycle 100. RSS went from 95.5 to 121.8 to 145.3 MiB. RSS includes native
buffers, caches and allocator retention. This does not establish a leak or
a stable upper bound.

## Scope and limitations

- OpenTUI test renderer, 100 × 24 resized to 80 × 24, native debug frame
  verification off. Only the viewer is cold. The renderer and host are ready
  and input strings already exist. No network, disk throughput, full terminal
  FPS or live backend performance was measured. Wait for a marker rather than
  treating an empty Markdown frame as ready. This measures first visible
  content, not completion of every asynchronous highlight.
- Each case checks scroll motion, reversal, resize and remount. The parent
  stops a process after 12 seconds total or an RSS sample above 768 MiB and
  skips further repetitions of that case. The timeout is for the whole
  process, not a measured first-frame time. Three cases hit these limits.
- Code fixtures repeat independent SystemVerilog assignments. The highlight.js
  Verilog grammar and its private token tree are experimental. A color-count
  check catches missing styles. It does not verify HDL semantics. Windowed
  code still splits the input string once. Real reads need bounded chunks
  or an index. No multi-line comments or cross-window declarations were tested.
- Markdown uses headings, emphasis, inline code and lists. The marked adapter
  handles this subset only. Its page case stops at the last complete fixture
  boundary within 4,096 bytes. The section page formats eight sections.
  These cases measure a first page, not rendering the rest or navigating
  across page boundaries. Native Markdown and this subset differ in fidelity.
- Tables synthesize three columns. Windowed variants build only the visible
  records. Native scrolling moves by cells, while windowed tables advance by
  row. The long-line case measures unstyled horizontal scrolling. Fixture
  generation and file reads are outside the isolated viewer timer.
- No outlier filtering. Compare trends, not small differences. An exploratory
  integration run overlapped the Markdown sweep. The four recorded integration
  runs ran separately after the sweep. Data are in [results.jsonl](results.jsonl).

## Reproduction

Use Bun on Linux or WSL2. From the project root, read the recorded
results without installing any additional library.

```sh
bun benchmarks/viewers/summary.ts
```

For a new run, use a disposable copy with the same working tree, locked
dependencies and generated routes. Install highlight.js in a separate
directory. The benchmark relies on the existing marked 17.0.1 dependency.
The scripts append output, so always use a new file.

```sh
bun install --frozen-lockfile
bun run tcn typegen
extra=$(mktemp -d)
echo '{"private":true}' > "$extra/package.json"
(cd "$extra" && bun add --ignore-scripts highlight.js@11.11.1)
export NODE_PATH="$extra/node_modules"
out=$(mktemp)
bun benchmarks/viewers/run.ts '^(code|long|table):(?!window-buffer-color|window-flat)' "$out"
bun benchmarks/viewers/run.ts '^(md|sections):' "$out"
FRAMES=120 bun benchmarks/viewers/run.ts '^(code:window(-buffer)?-color:100000|table:window(-flat)?:10000)$' "$out"
for i in 1 2 3; do bun benchmarks/viewers/integration.tsx >> "$out"; done
CYCLES=100 bun benchmarks/viewers/integration.tsx >> "$out"
bun benchmarks/viewers/summary.ts "$out"
```

The baseline file has 135 initial cases including limits, 12 stress trials
and 4 integration runs. Set REPEATS=1 and pass a narrow regular expression
to run.ts for a smoke test. Check for errors before interpreting medians.

`integration.tsx` now opens a disposable Git project over a real project socket.
It measures opening generated RTL, then observes an unrelated tool completion
while the RTL stays open. Its integration timings include server work and are
not comparable with the archived mock-client timings.
