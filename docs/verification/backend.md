# Backend verification

## Contract checks

The launcher and session transport cover API-02 and the initial API-12 handshake.
The complete client must satisfy ProjectClient before production TUI binding.
Add capability routes only with runtime validation, access checks and API-01
errors. No unsupported operation should return fabricated success. Repeat API-13
scenarios on real stores. Treat a disconnected or changed server as a new source
of state. Never automatically resubmit a lost command.

Use the SDK catalog and supported sign-in methods first. Keep stable user connection
IDs and map them to provider credentials without changing an active credential
under another call. Require explicit gateway details only when discovery is
insufficient. Keep historical cost evidence and subscription API estimates under
server control. A synthetic transport cannot certify provider access.

## Initial verification

OpenCode SDK 2.5.1 was exercised under WSL 2 with a temporary home, network
namespace and synthetic transport. Run the probe with a Linux dependency install
using `bun --no-install scripts/probe-opencode.ts`. The first integration list
could be empty. After provider registration the catalog included OpenAI OAuth
and Claude Agent external login. Wait for the requested method, without treating
the first partial list or a fixed catalog count as authoritative.

Two synthetic credentials for one provider coexisted. The first request used A.
After activation of B, both an existing session and a new session used B.
Do not switch credentials on a shared host to route concurrent calls.
Model discovery returned costs, capabilities and limits after connection.
With two in-process hosts and separate databases, two parallel request pairs
both retained the selected synthetic keys. In one WSL 2 run the second host
reached key registration in 472 ms. Process RSS increased from 343,797,760 to
408,002,560 bytes after opening it and dispatching both pairs. This includes
runtime caches and request work, not a guaranteed per-host footprint.
The probe enables loopback inside its isolated namespace for the SDK browser callback. It obtains and cancels a ChatGPT authorization attempt without visiting the private URL. It does not authenticate a live account or verify a charge. See [subscription sign-in](../architecture/ai-integration.md#subscription-sign-in) for interactive verification.

The server launcher currently runs from source under Linux with util-linux
`flock`. Use a native Linux installation of dependencies in WSL 2 rather than
a Windows node_modules tree. The real transport currently covers project
attachment, sessions, settings, workflow operations and the first connection
routes. Listing connections reads user settings without starting the SDK.
An isolated child process runs the credential store and bundled model catalog
on demand. Both idle hosts and the idle process retire after 60 seconds.
The socket probe verifies local key storage and model references. A stored key
does not establish live access. Reconnect checks storage after a restart. The remaining snapshot
areas initially represented a fresh project until their services were
integrated. At that stage the TUI used explicitly selected fixtures.

## Review record

| Unit | Verified in isolated projects | Open items |
| --- | --- | --- |
| B0 | SDK 2.5.1 catalog, authentication method discovery, A/B selection and parallel isolation | Live sign-in evidence for the approved on-demand host per connection |
| B1 | Canonical discovery, concurrent manager and observer, stale socket, SSE disconnect, reconnect, end and reopen | Long-running work and packaged launch |
| B2 | Schema upgrade, failed closure rollback, session overrides, event revision, execution reservations and restart | Partial checkout or ambiguous Git state requires intervention |
| B3 | User and Project authoring, selection, previews, reference checks, [artifact write claims](../architecture/backend/artifacts.md#artifact-write-claims) and read-only linked definitions | External resource discovery and execution-aware guards |
| B4 | File and session layers, inherited fields, field diagnostics, optimistic revisions, SDK browser prompt, cancellation, observer isolation, cross-server notifications and paused settings comparisons | Live ChatGPT and Claude sign-in and live requests |
| B5 | Preview and confirmation over Unix sockets, scoped gates, SQLite execution slot, step scheduling, Git worktrees, Pause, Resume, restart, activity history and [tool resource fingerprints](../architecture/tool-runtime.md#tool-resource-fingerprints) | Paths known only after setup or dynamic dispatch are checked from recorded run evidence |
| B6 | Linux tool process trees, environment setup, revision trust, Unix API, call history and bounded logs, metrics, interrupt, retry, Pause, extension parsers, [verified call recovery](../architecture/tool-runtime.md#recovering-managed-calls-on-linux-and-wsl-2) and [direct interpreter script trust](../architecture/tool-runtime.md#direct-interpreter-scripts) | Dynamic script lookup and calls without verified termination evidence |
| B7 | Output validation and history, item and gate decisions, scoped add/update/delete, crash reconciliation, selected manual edits, independent integrations, branch switching, merge decisions, cleanup, freshness, reuse and bounded paging | Ambiguous design changes require a ticket |
| B8 | Durable ticket threads, questions, answers, automatic Group Chat replies, feedback, repair previews, tool dispatch, handback verification and downstream freshness | Live model verification |
| B9 | Scoped tool and LLM tasks, OpenCode streaming with an offline OpenAI transport, request checkpoints, retry and quota waits, loop authorization, usage and budget holds | Live provider and subscription verification, Claude Agent live inference, live gateways and live SDK tool calls |
| B10 | Shared Assistant history, workbench binding, Steer, Queue, Stop, model selection, typed operations including sites and definition changes, native OpenCode action transport, confirmation and gate delegation | Live provider behavior, complete Problems navigation and TUI connection |
| B11 | In progress | Real client and standalone Linux entry point wired. See release checks below. |

Run `bun test tests/integration` from the repository root on Linux. The Unix
socket cases require a Linux installation of Bun and util-linux. Run the SDK
probe separately. Its offline transport intentionally rejects inference.

## Verification

Run `bun test tests/integration/{acceptance,cleanup,worktrees,merge-*}.test.ts`
under Bash on Linux or WSL 2. The merge flow tests use Git, the Unix client
and temporary projects. The competing writer is injected into the resolved
execution to exercise both sides without depending on tool timing.

Run `bun benchmarks/artifacts/run.ts 32 12 3` on Linux for a 32 MiB
artifact, 12 sequential 64 KiB reads after the first page, and three rounds.
The benchmark measures local evidence access and excludes IPC, parsing
and rendering. Linux read counters include the counter read itself.

Run bun test tests/integration on Linux or WSL 2. The tool-runtime suite
exercises manager and observer access, changed evidence, failed attempts,
separate item and gate actions, dependent worktrees, forced execution,
target freshness, reuse and step-local definition changes. The acceptance,
evidence, artifact-views, manual, integration-store and result-store suites cover the corresponding
filesystem, rendering, validation and persistence boundaries.

## Verification boundaries

- Run `bun test tests/integration` on Linux. The model-runtime tests use injected
  responses over the project socket with real Git and SQLite. The isolated
  opencode-model test uses the installed SDK with synthetic provider responses.
- Run `bun run check:release` on Linux. The startup check forks the model
  worker from `dist/q3studio` with an empty credential database outside the
  repository and expects an authentication hold.
- Live OpenAI, Anthropic and ChatGPT requests still require account verification.
  The gateway test uses the installed SDK with a local synthetic transport. It
  checks nested model IDs and reported charges. Claude Agent requires Claude
  Code in the server PATH and provider sign-in. A configured credential
  environment variable is checked on each request and never saved in the SDK database.

## B11 release checks

WSL 2 verification on 2026-12-21 used isolated projects and temporary credentials.
Both server and standalone builds passed the lifecycle and worker checks below.
Opening a project with a missing local Git site displayed Restore All before any
checkout. Restoring it created the recorded relative link and returned to Home.
An Assistant request through the standalone project server reached a loopback
gateway with the exact nested model ID and returned streamed text. Separate runs
used a synthetic SDK key and an environment credential. Neither run used an
external provider or demonstrated live subscription access.

Run `bun run check:release` on glibc Linux or WSL 2. To isolate a check after
building, run `bash scripts/check-release.sh` or `bun scripts/check-server.ts`.
Both check `dist/q3studio`.
The shell check uses util-linux script and a temporary project outside the
checkout. It verifies help, missing-project guidance, initialization, nested
discovery, two concurrent TUI instances, the read-only notice and Ctrl+C.
The worker check uses an empty local account store and loads a bundled addon.
It also executes the [chip fixture](../../tests/fixtures/flows/chip/README.md),
including section review, Git publication and a reuse preview.
It verifies manager handoff, kills only its own standalone server, then reconnects
and checks the session, draft and overrides. End Session must notify both clients,
clear session overrides and preserve the draft. The idle server must exit cleanly.

Run `bun test tests/integration` on Linux for the real server, including
Problems snapshots, event delivery, reconnect and idle shutdown. The first
Problems snapshot establishes a baseline. Later changes advance the event
revision. Active jobs and scheduled retries keep the daemon alive after Quit.
Run `bun test tests/runtime` for headless navigation with fixtures.

The executable checks do not verify live sign-in or a complete model-backed
design flow.

## Contract audit

The static review found client and server routes for all 90 domain methods.
Route coverage alone does not establish behavioral conformance. The following
regressions have targeted integration checks.

| Case | Expected behavior | Integration tests |
| --- | --- | --- |
| Assistant changes | Confirmed edits publish the affected settings and workflow areas to both clients. | `assistant-runtime` |
| Connection recovery | A successful authentication or subscription completion releases only matching reconnect holds. Preserve the invocation and request IDs, respect Pause, capacity and budget, and clear resolved Problems. | `model-runtime`, `assistant-runtime` |
| Definition diagnostics | Open the source definition responsible for the diagnostic, preserving its layer, path and line when known. | `problems` |
| Trust | Check the current source revision before denial, including previously trusted sources. Reject stale decisions without running setup. | `tool-runtime` |
| Subscriptions | A failed client event handler does not interrupt delivery or force a transport reconnect. | `listeners` |
| Rejected edits | Preserve safe target IDs, submitted revisions and available current revisions across IPC. A removed target may have no current revision. | `edit-errors`, `server`, `listeners`, `manual`, `definition-update`, `result-store` |

The subscription completion scenario simulates the worker callback. The API
key scenario verifies SDK storage with an isolated home. Neither establishes
live provider access. A provider that rejects a saved credential can place the
same request on hold again.

Live gateway and Claude Agent inference and live model-driven ticket handling need
separate verification before acceptance.

## Group Chat verification

The Linux ticket transport suite uses a temporary Git project, the server,
Unix sockets and an offline model transport. It verifies a finished step
consulting the Assistant, a user answer from the managing client, observer
visibility, separate model choices and budget release without restarting
the run. A separate case checks blocking questions before gate approval.
The WSL terminal walkthrough uses the same offline boundary. These checks
do not establish live provider behavior.

## Packaged flow walkthrough

Verified in a 135 by 36 tmux terminal on WSL 2 using a temporary Git project
and an isolated user home. The test tool ran a shell script that emitted two
log messages and wrote a Markdown report with two reviewable sections.
Git initialization, tool configuration, fixture commits and external file
changes used the shell. All application actions below used the executable's
terminal interface without direct client API calls.

1. Create and save the step, stage and flow in Flow Manager. Check the
   resolved dependency diagram. Select the new project flow with F6.
2. Execute without trust. Open the blocker in Problems and grant Trust.
   The matching run continues without a manual Pause or Retry.
3. Pause during execution, quit, reopen and resume. Inspect the second
   call's log and the two report sections while the gate is waiting.
4. Confirm one item, use Approve All for the other, then Approve Step.
   Verify the report in the target Git commit and Completed 1/1.
5. Execute again with Reuse. Open Outputs on the skipped step and verify
   the original approved evidence remains readable.
6. Rename the task in the editor, save and commit the fixture change.
   Check that Execute plans a run and the changed command requires trust.
   Review the unchanged sections and approve the new gate.
7. Modify the published file externally. Preview must change to Run.
   Restore its contents and verify the preview returns to Reuse.

The walkthrough covers one manual tool step. It does not exercise a live
model, a delegated gate or the separate definition update prompt.
