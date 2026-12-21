# Workspace benchmark

Measure workspace reads through the Q3 Studio project client, Unix socket,
server, definition resolver and SQLite stores. The client and server share one
Bun process. Each run creates an isolated project and user catalog under the
system temporary directory and removes them on exit. It never opens an existing
project, runs a design task, calls a model or creates a Git commit.
Reject results if the manager ID changes or the connection is lost. Seed
history in a single transaction outside the measured reads.

## Run

Use Linux or WSL 2 with Git and the repository's Bun dependencies installed.
Run from the repository root. A short local temporary path keeps the socket
within the Linux path limit. Keep the same filesystem for comparisons.

```sh
# Smoke test
TMPDIR=/tmp bun benchmarks/workspace/run.ts 10 50 20 3 1

# Default mixed workload
TMPDIR=/tmp bun benchmarks/workspace/run.ts

# Isolate one scale factor at a time. Each command prints one JSON line.
TMPDIR=/tmp bun benchmarks/workspace/run.ts 1000 50 50 30 2
TMPDIR=/tmp bun benchmarks/workspace/run.ts 10 10000 50 30 2
TMPDIR=/tmp bun benchmarks/workspace/run.ts 10 50 5000 30 2
```

Arguments are positional. Omit trailing arguments to use the defaults.

| Argument | Default | Range | Fixture |
| --- | ---: | ---: | --- |
| `catalog` | 1000 | 1–10000 | Flow, stage and step triples, alternating between project and user roots. The default writes 3000 Markdown files. |
| `turns` | 5000 | 2–100000 | Completed Assistant turns with two messages each. Also sets the latest execution's activity count. |
| `executions` | 2000 | 2–100000 | Completed executions of the selected project flow, each with one step run. Older executions have one activity each. |
| `samples` | 20 | 1–1000 | Measured rounds per operation. |
| `warmups` | 2 | 0–100 | Discarded rounds before measurement. |

The fixture uses predictable IDs, ordering, timestamps and content. The selected
flow always resolves to one stage and one step, so increasing the catalog tests
lookup cost with a fixed graph. Execution records include the captured definitions
and synthetic revision IDs. The temporary Git repository has no commits, managed
worktrees or artifact evidence. The benchmark covers workspace reads and excludes
task execution, artifact freshness scans, model inference and terminal rendering.

## What the output measures

Each round runs the following requests serially, rotating the first request
between rounds. An unexpected response, page boundary or cursor fails the run.

| Result name | Operation |
| --- | --- |
| `snapshot` | Load the selected flow, validation, latest execution and project summaries. |
| `listFlows`, `listSteps` | List all flow or step summaries across both catalogs. |
| `resolveFlow` | Resolve the selected flow against the catalog. |
| `oldestRun` | Find the oldest execution's step run by ID. |
| `executions.first`, `executions.tail` | Read newest and oldest execution summaries. |
| `activities.first`, `activities.tail` | Read newest and oldest activities in the latest execution. |
| `messages.first`, `messages.tail` | Read earliest and latest messages in the Assistant conversation. |

Pages contain 50 rows or half the available rows rounded down, whichever is
smaller. Tail reads use the known predecessor ID from the fixture as the cursor.
They measure a single deep request without walking preceding pages.

`setupMs` covers project creation and seeding. `connectMs` covers server startup
and client connection. Each result includes raw `samplesMs`, minimum, nearest-rank
p50, p95, p99 and maximum in milliseconds. Timings include the client round trip,
decoding and response checks. With only 20 samples, p99 equals the maximum. Use
at least 100 samples for a more informative tail and compare several fresh runs.

`memory` reports resident bytes, Linux process high-water RSS and Bun heap usage
before setup, after seeding, after connection and after measurement. Each
`maxRssBytes` is the largest process RSS sampled immediately after that operation,
outside the timer. Memory includes the fixture, client, server and prior work.
The high-water mark includes warmup and setup. Garbage collection runs normally.

## Results

Record the revision, Bun and Git versions, CPU, RAM, Linux or WSL version,
temporary filesystem and exact arguments with each result. Keep the raw JSON
lines for comparison across runs.

### Local WSL 2 measurements

Working tree based on `a415e7c`, Ubuntu 22.04, kernel 5.15.167.4, Intel
i5-13420H, 7.6 GiB guest RAM, Linux /tmp on the guest filesystem, Bun 1.4.4,
Git 2.34.1. Run `bun benchmarks/workspace/run.ts` with the defaults above.
The original run lost its SSE connection during round seven. Sending SSE
comments allowed the full run to finish. The final run also reused parsed
labels and checked manager identity. Each column reports milliseconds.
These are individual local runs with different background load and tracing,
so the differences cannot be attributed exclusively to caching.

| Read | Keepalive only p50 | Final p50 | Final p95 |
| --- | ---: | ---: | ---: |
| `snapshot` | 771.991 | 188.776 | 271.07 |
| `listFlows` | 107.114 | 22.88 | 38.913 |
| `listSteps` | 138.16 | 24.876 | 34.129 |
| `resolveFlow` | 313.294 | 65.123 | 126.59 |
| `oldestRun` | 24.671 | 26.201 | 46.133 |
| `executions.first` | 33.429 | 29.571 | 56.295 |
| `executions.tail` | 31.988 | 27.261 | 42.659 |
| `activities.first` | 3.839 | 4.087 | 6.907 |
| `activities.tail` | 3.518 | 3.748 | 7.227 |
| `messages.first` | 25.215 | 18.967 | 41.778 |
| `messages.tail` | 25.678 | 26.043 | 35.192 |

Final connection time was 89.9 ms and peak process RSS was 156.1 MiB.
The snapshot still reads the catalog and is the slowest measured operation.
