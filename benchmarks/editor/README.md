# Flow Manager editor benchmark

Run `bun benchmarks/editor/run.ts 3` from the root. Windows, Bun 1.4.4,
OpenTUI core and React 0.8.4. Synthetic YAML-like ASCII lines, 80 x 24
headless renderer. Three fresh processes per variant per size, rotating order.
Timings include React act and one render, excluding process startup, file I/O,
terminal painting, highlighting, line numbers, validation and preview.

- tcn uses the installed uncontrolled Textarea and onValueChange.
- copy reads OpenTUI plainText on every content change.
- native uses the same OpenTUI buffer and reads text on demand.
- window splits the source and draws visible lines. It only implements Down,
  x and Backspace with a simulated cursor. No selection, undo, paste or IME.

Each trial moves down 70 times, inserting and deleting x at each stop near
the start of the file. Check edited text and visible row twice and verify
final round trip. Pool 360 edits and 135 scrolling frames per variant and
size after warmup. Open and read are medians of three observations. Read
returns cached text for TCN, reads the native buffer for copy and native,
and joins all lines for window. All measurements in ms.

```text
mode   lines  open50 edit50 edit95 down95 read50
tcn      100  40.138  1.411  3.362  1.189  0.005
copy     100  21.823  0.679  1.537  0.984  0.053
native   100   7.503  0.602  1.347  1.066  0.090
window   100  17.373  1.248  2.308  2.110  0.022
tcn     1000  33.873  2.453  4.275  1.730  0.006
copy    1000  20.760  0.846  1.939  1.318  0.087
native  1000  25.261  0.670  1.620  1.256  0.350
window  1000  18.540  1.214  2.361  2.067  0.126
tcn    10000  84.840  6.567 10.269  1.467  0.006
copy   10000  51.987  3.195  5.370  1.109  1.905
native 10000  54.246  0.766  1.764  1.018  2.201
window 10000  25.120  1.146  2.353  1.994  0.834
tcn    50000 286.908 23.595 33.167  1.702  0.006
copy   50000 158.970 11.837 17.238  1.295  9.599
native 50000 147.635  1.806  3.031  1.387 12.649
window 50000  30.249  1.777  8.365 10.166  2.765
```

Use native edits as the baseline. Avoid reading the whole buffer per key.
Recheck with syntax highlighting and line numbers before choosing a final
editor. Results vary with system load and do not cover long lines or deep edits.

## Line numbers and syntax highlighting

Run `bun benchmarks/editor/run.ts 3 decorated` and then
`bun benchmarks/editor/run.ts 3 compare`. These are separate batches.
Each row pools three fresh processes as above, with an unwrapped 70-column
native textarea in the 80 x 24 renderer. The fixture has YAML frontmatter
through zero-based row 36 and Markdown below. The edit trace covers both.
Checks include rendered line numbers and token foreground colors after
insertion at lines 11 and 71 for enabled features.

- plain uses the native buffer alone.
- lines adds the OpenTUI line-number component.
- color highlights visible lines using a small regex lexer, updating the
  changed line and lines entering the viewport. Exiting lines lose highlights.
- both combines lines and color.
- compact combines color with a separate text column updated only when the
  first visible row changes. It assumes fixed height, no wrapping and no
  changes to line count.

The lexer uses a known frontmatter boundary. It does not handle multiline
context, fenced blocks or general Markdown/YAML parsing. The trace only
visits the top 71 rows. No deep jumps, long lines, or Unicode. Timing
includes the decoration update before rendering. The columns use ms.

```text
mode      lines  open50 edit50 edit95 down95 read50
plain       100  29.136 1.148  3.008  3.205  0.107
lines       100  63.004 1.733  4.320  4.861  0.083
color       100  44.698 1.246  4.274  3.053  0.116
both        100  58.498 1.957  5.292  6.084  0.116
plain      1000  27.604 1.148  8.230  9.357  0.380
lines      1000  50.113 2.054 20.970 20.676  0.348
color      1000  44.275 1.140  2.581  2.446  0.337
both       1000  83.230 1.875  3.901  3.780  0.347
plain     10000  48.733 1.453  3.495  2.743  2.187
lines     10000  70.565 3.190  7.488  9.468  2.516
color     10000  53.204 1.508  3.417  2.817  2.234
both      10000  87.719 3.057  6.809  8.813  7.559
plain     50000  97.783 2.876  4.892  2.818 16.402
lines     50000 242.674 8.444 17.816 13.203 10.793
color     50000 106.706 3.301  9.258  5.010 16.398
both      50000 159.917 8.640 18.009 16.687 12.090

Comparison batch
both      10000  91.180 3.363  9.296  6.172  2.317
compact   10000  75.601 1.651  3.651  2.714  2.905
color     10000  67.679 1.679  4.016  2.831  2.694
both      50000 152.056 8.594 15.800 14.229 11.081
compact   50000 115.701 2.959  5.028  2.792 17.651
color     50000 109.360 3.267 13.599  9.703 18.197
```

The compact gutter reduced median edit time at both sizes in the comparison.
Tail latencies varied substantially even for the same mode across batches.
Do not infer that adding a gutter speeds up highlighting.

## Tree-sitter and editing stress tests

Run from the repository root with the installed web-tree-sitter 0.25.10.
Markdown block and inline grammars and queries come from OpenTUI 0.8.4.
For YAML, unpack the npm tarball for @tree-sitter-grammars/tree-sitter-yaml
0.7.1 outside the project and set YAML_PACKAGE to the extracted package
directory containing tree-sitter-yaml.wasm and queries/highlights.scm.
Only the grammar and query files are read.

```sh
bun benchmarks/editor/parser.ts markdown 10000
bun benchmarks/editor/parser.ts yaml 10000
bun benchmarks/editor/parser.ts markdown_inline 24
bun benchmarks/editor/stress.tsx
```

Each size runs in a fresh process. Init includes WASM and query loading.
Cold parse and full query are single observations. The last two columns
are ranges over three edit positions (start, middle, 96 percent), using
the upper middle of six timed samples after one warmup at each position.
Editing inserts one ASCII character, reusing a copy of the original tree.
The edited string is prepared outside timing. View captures cover up to
24 rows and include name and position extraction. Each result is compared
with a fresh parse. Timings in ms exclude worker transport and rendering.

| Grammar | Lines | Init | Cold parse | Full query | Incremental parse | View query |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Markdown | 1000 | 440 | 111 | 56 | 12.2-15.0 | 0.33-0.39 |
| Markdown | 10000 | 319 | 298 | 116 | 64-72 | 0.34-0.41 |
| Markdown | 50000 | 258 | 1144 | 385 | 326-356 | 0.27-0.36 |
| YAML | 1000 | 103 | 81 | 69 | 1.86-3.81 | 0.70-0.76 |
| YAML | 10000 | 113 | 361 | 288 | 18-25 | 0.63-0.76 |
| YAML | 50000 | 143 | 1159 | 1332 | 113-136 | 0.74-1.09 |

These are separate synthetic grammars. YAML sizes are stress cases for
large frontmatter. Removing a fence marker or YAML block scalar indicator
was also checked against a fresh parse and captures on short inputs.
Inline parsing as one 1000-line fragment was stopped for excessive runtime.
The harness now limits that case to 24 rows. One short inline fragment took
2.02 ms p50 and 7.12 ms p95 to parse and query over 30 samples. Parsing
24 lines together took 15-19 ms per incremental edit before query time.
Cache individual inline fragments. Keep parsing off the input path.

### Native textarea stress

Two runs in a 42 x 16 headless viewport without gutters, wrapping or
highlighting. Each position has 60 measured insertion/deletion frames.
The first run overlapped parser work. Second run edit p95 at rows 0,
25000 and 49999 was 6.67, 3.93 and 2.08 ms. First run was 14.35, 5.47
and 5.22 ms. For 1k, 10k and 100k ASCII characters plus end markers,
second run horizontal movement p95 was 1.93, 3.05 and 3.36 ms. First
run was 17.88, 27.75 and 7.03 ms. Home and End revealed both markers.

Bracketed paste and backspace preserved Vietnamese, combining marks,
CJK and emoji including a ZWJ sequence. Paste of 16000 characters
followed by undo and redo took 18/6.67/2.77 ms in the second run and
47.5/13.9/6.8 ms in the first. No native IME or real terminal was tested.
These tests do not establish Unicode mapping between parser and renderer.

## Inline completion

Run `bun benchmarks/editor/completion.tsx` on the same machine. The headless
100 x 24 case alternates typing and deleting one character. It shows eight
options and a description from 500 matching stage IDs. After warmup, one
sample run gave the following timings in milliseconds.

| Operation | p50 | p95 |
| --- | ---: | ---: |
| Fuzzy ranking only | 0.096 | 0.176 |
| Native typing and frame | 0.369 | 1.005 |
| Typing, ranking and popup frame | 2.287 | 4.213 |

This isolates rendering and filtering. It excludes initial YAML context
discovery, definition loading, the rest of Flow Manager and terminal painting.

## Data-aware completion and indentation prototype

Run `bun benchmarks/editor/context.tsx` on Linux or WSL 2 for the current
benchmark, which uses a disposable project and the real server for stage
previews. The historical measurements below used the mock client on Windows,
Bun 1.4.4 and 110 x 26 headless OpenTUI. The table reports the median of three fresh processes'
p95 timings in milliseconds. Each case discards 20 warmups and measures 100
samples (40 for mock preview and parsing). Cases run in increasing size order.

| Operation | 50 | 500 | 2,500 |
| --- | ---: | ---: | ---: |
| Mock preview of a stage draft | 0.462 | 3.797 | 17.584 |
| Parse synthetic Flow and Step fragments and build lists | 0.350 | 4.787 | 22.908 |
| Build lists from parsed data | 0.017 | 0.195 | 0.949 |
| Enter, indent and open cached override suggestions | 3.247 | 2.241 | 2.383 |
| Type or erase a prefix with the popup open | 2.650 | 2.855 | 2.595 |

Plain Enter measured 0.362 ms and Enter with indentation 0.245 ms.
Small differences can reflect warmup and scheduling. Each UI sample includes
one render. The indentation probe preserves leading spaces and adds two after
a mapping colon. It does not implement general YAML indentation.

Size counts instances in one mock stage draft and entries per parameter,
output and invocation collection in synthetic fragments. Assertions cover
aliases, a dropped step, an existing override after the cursor, qualified
prerequisites, parameters, invocation IDs and distinct read/write scopes.
The probe assumes one output already produced and supplies active steps
without evaluating conditions. The stage preview is measured separately.
The UI cases reuse prepared lists and exercise the actual popup with a small
buffer. They exclude live server calls, terminal paint, full workbench
rendering, incomplete YAML recovery and cache invalidation.

## Editor completion hook

The same command also measures the production completion hook, indentation
logic and popup in an isolated OpenTUI editor. Each Enter sample starts with
a closed popup and a small Flow buffer. A cached mock Stage draft contains
the indicated number of step aliases. The test excludes a dropped step and
a key below the cursor, checks the eighth suggestion, then measures typing
and erasing a prefix with the popup open.

Median p95 across three fresh processes, in milliseconds, after 20 warmups
and 100 timed samples per case on the same Windows machine.

| Operation | 50 | 500 | 2,500 |
| --- | ---: | ---: | ---: |
| Enter, resolve overrides, open popup and render | 6.927 | 4.956 | 6.414 |
| Type or erase and render | 1.718 | 1.008 | 3.579 |

The 2,500-instance Enter p95 ranged from 5.573 to 9.010 ms. The harness
injects Bun YAML parsing and measures warm interactions. It excludes cold
dependency loading, worker startup, the surrounding workbench, rendering to a
physical terminal and server latency. Sample order and scheduling affect
comparisons between sizes.
