# Backend verification

## Contract checks

The production TUI uses [ProjectClient](../../src/api/client.ts). The
[typed API examples](../../tests/api) show the operation contracts; types and
route presence do not prove behavior. Verify the launcher, session handshake,
runtime validation, access checks and typed errors against the real store and
transport. No unsupported operation should return fabricated success. Treat a
disconnected or changed server as a new source of state. Never automatically
resubmit a lost command.

Independent review accepted the corrected mock client for handoff on
2026-12-13. Its probes covered all 42 ordered pairs of distinct UART steps,
observer permissions, manager replacement and reconnect. That verdict applied
only to fixtures, not scheduling, durable storage, real transport, provider
access or terminal behavior.

Use these regression pointers for the contract boundaries exposed by that review:

| Boundary | Expected outcome | Current checks |
| --- | --- | --- |
| [Session ownership](../../spec/application.md#project-session) | End Session succeeds without allowing a competing Resume; the execution remains paused. | [scheduler](../../tests/integration/scheduler.test.ts) "socket enforces execution ownership, history, stale settings, supersession and exact Pause and Exit" |
| [Reconnect and event delivery](../architecture/client-server.md#opening-and-reconnecting) | A disconnected observer gets the original terminal event, never attaches to the replacement session, and old buffered updates do not reach the replacement. A throwing listener does not prevent terminal delivery to peers; buffered events drain once. | [offline observer](../../tests/integration/server.test.ts) "an offline observer cannot reconnect to the replacement session", [terminal listener failure](../../tests/integration/server.test.ts) "concurrent opens share one daemon and end the same session once", [listener replay](../../tests/integration/listeners.test.ts) "buffered replay continues after a throw and drains once" |
| [Flow identity](../../spec/workspace.md#flow-identity-and-history) | Definition changes target the recorded flow and source; editing a copy does not invalidate the paused original. | [definition updates](../../tests/integration/definition-update.test.ts) "edits to a same-named flow copy do not invalidate the paused original" |
| [Execute scope and confirmation](../../spec/engine.md#execute-and-scope) | Follow prerequisite edges, reject an unreachable range, and invalidate previews when effective definitions or settings change. | [execution planning](../../tests/integration/plan.test.ts), [preview confirmation](../../tests/integration/previews.test.ts) "manager confirmation checks the original definitions, branch, commit, settings and session" |
| Execution history | Replacing paused or stale execution marks it superseded and retains its step history. | [saved execution history](../../tests/integration/phase-exit.test.ts) "starting new work preserves the superseded" |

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

The initial source launcher checks used Linux with util-linux `flock`. Use
a Linux installation of dependencies in WSL 2 rather than a Windows
`node_modules` tree. The initial transport probes exercised project attachment,
sessions, settings, workflow operations and the first connection routes.
Listing connections reads user settings without starting the SDK.
An isolated child process runs the credential store and bundled model catalog
on demand. Both idle hosts and the idle process retire after 60 seconds.
The socket probe verifies local key storage and model references. A stored key
does not establish live access. Reconnect checks storage after a restart. The remaining snapshot
areas initially represented a fresh project until their services were
integrated. At that stage the TUI used explicitly selected fixtures.

## Verification

Run `bun test tests/integration/{acceptance,cleanup,worktrees,merge-*}.test.ts`
under Bash on Linux or WSL 2. The merge flow tests use Git, the Unix client
and temporary projects. The competing writer is injected into the resolved
execution to exercise both sides without depending on tool timing.

Run `bun benchmarks/artifacts/run.ts 32 12 3` on Linux for a 32 MiB
artifact, 12 sequential 64 KiB reads after the first page, and three rounds.
The benchmark measures local evidence access and excludes IPC, parsing
and rendering. Linux read counters include the counter read itself.

Run `bun test tests/integration` on Linux or WSL 2. The tool-runtime suite
exercises manager and observer access, changed evidence, failed attempts,
separate item and gate actions, dependent worktrees, forced execution,
target freshness, reuse and step-local definition changes. The acceptance,
evidence, artifact-views, manual, integration-store and result-store suites cover the corresponding
filesystem, rendering, validation and persistence boundaries.

- **Persistence and settings:** Check schema upgrades, rollback on failed session
  closure, event revisions, inherited settings, optimistic writes and paused
  execution comparisons. Partial checkout or ambiguous Git state still requires
  intervention.
- **Authoring and scheduling:** Check read-only site links,
  [artifact write claims](../architecture/backend/artifacts.md#artifact-write-claims),
  execution reservations, scoped gates and
  [tool resource fingerprints](../architecture/tool-runtime.md#tool-resource-fingerprints).
  Paths discovered only during setup or dispatch must be checked against the
  captured run evidence.
- **Tools:** Check process trees and bounded logs, revision-bound setup and addon
  trust, [direct interpreter scripts](../architecture/tool-runtime.md#direct-interpreter-scripts)
  and [verified call recovery](../architecture/tool-runtime.md#recovering-managed-calls-on-linux-and-wsl-2).
  Do not infer recovery for a call without verified termination evidence, or
  trust for dynamically resolved scripts.
- **Collaboration and Assistant:** Check durable threads, approval and repair
  decisions, exact workbench binding and history, request checkpoints, quota and
  budget holds. Use the [inventory](conformance.md) to distinguish verified
  handbacks from open variants. Offline SDK transport and injected replies do
  not establish live gateway, provider or subscription behavior.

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

## Standalone and release checks

Release acceptance remains open. The [S06 review](reviews/S06.md)
records the accepted Linux evidence for specific candidates. Automated PTYs show
the standalone launcher, manager and read-only observer working from `rtl/`.
Separate terminal observations cover the scoped chip workflow; headless tests
exercise TUI behavior over real local IPC with isolated Git and SQLite. None of
these evidence types substitutes for all the others.

Earlier WSL 2 checks used isolated projects and temporary credentials. They
covered a missing local Git site's Restore All path, server and worker lifecycle,
and an Assistant request through a loopback gateway with the exact nested model
ID and streamed response. Those observations do not reverify the current
candidate on WSL 2, authenticate a live account, or verify charges.

Run `bun run check:release` on glibc Linux or WSL 2. To isolate a check after
building, run `bash scripts/check-release.sh` or `bun scripts/check-server.ts`.
Both check `dist/q3studio`.
The [shell check](../../scripts/check-release.sh) uses util-linux `script` and a
temporary project outside the checkout. Set `TMPDIR` to an existing, private,
absolute directory on a local filesystem, especially if `/tmp` is network-mounted.
The harness resolves this parent to its canonical path (default `/tmp`), creates
an isolated sandbox, and leaves it before removing it. The launcher still uses
its fixed per-user lock directory under `/tmp`; the harness checks the lock for
the canonical sandbox project. It verifies help, bounded missing-project
failure, manager and observer discovery of the enclosing project, and Ctrl+C.
After both clients exit, explicit `init .` in `rtl/` creates the nested project
without changing the parent's ignore rules or chip definitions.
The worker check uses an empty local account store and loads a bundled addon.
It also executes the [chip fixture](../../tests/fixtures/flows/chip/README.md),
including section review, Git publication and a reuse preview.
It verifies manager handoff, kills only its own standalone server, then reconnects
and checks the session, draft and overrides. End Session must notify both clients,
clear session overrides and preserve the draft. The idle server must exit cleanly.

The [accepted G51 Linux evidence](reviews/S06.md#linux-offline-standalone-verification)
at `d70588b` covers a separate source fixture and the full packaged check
with a private local `TMPDIR`. It does not establish that the revised
harness passes with the default temporary directory or on NFS.

Run `bun test tests/integration` on Linux for the real server, including
Problems snapshots, event delivery, reconnect and idle shutdown. The first
Problems snapshot establishes a baseline. Later changes advance the event
revision. Active jobs and scheduled retries keep the daemon alive after Quit.
Run `bun test tests/runtime` for headless navigation with fixtures and real local
IPC cases.

### WSL 2 handoff

The current candidate is unverified on WSL 2; G51 is Linux evidence only.
Use these supplementary steps when the owner provides a WSL 2 environment.
The rerun does not gate Linux acceptance or live checks.

1. Confirm the test distro is running under WSL 2 (for example, check its
   version with `wsl --list --verbose` on the Windows host). Use a disposable
   checkout on the distro's Linux filesystem and confirm with `git status --short`
   and `git rev-parse HEAD` that it is clean and at
   `d70588b326431ec899bd968f502a549ff2df519b`. Use Linux-native dependencies
   and tools, not Windows installations.
2. From the checkout root, use an isolated test account or disposable distro
   without real project data, provider credentials or inherited provider
   variables. Set and export `TMPDIR` to a fresh private absolute directory
   on the distro's local Linux filesystem, outside the checkout; avoid Windows
   mounts and network shares. Use the committed chip fixture only.
3. Run `bash -n scripts/check-release.sh`,
   `bun run test tests/integration/fixture-flow.test.ts`, and
   `bun run check:release`. Record the source test separately from the packaged
   CLI, automated PTY and worker/server checks. Confirm the packaged sandbox is
   gone after exit, and in a separate negative check confirm that
   `TMPDIR=relative bash scripts/check-release.sh` rejects the path after the
   binary has been built. Report failures rather than treating partial output
   as a pass.
4. Report the exact revision, WSL version, distro, architecture, glibc and Bun
   versions, temporary filesystem type, commands, exit codes, counts and
   cleanup results. Keep credentials and private paths or data out of evidence.
   Label the scope as automated offline WSL 2, not a manual terminal trial,
   provider check or release.

Finish the remaining Linux offline [conformance scenarios](conformance.md)
before live AI verification. The [LLM candidate checks](../../spec/conformance.md#llm-candidate-checks)
allow Linux or WSL 2; use Linux for this round. Run the required Assistant and
STEP cases through the Q3 backend with isolated tester-supplied accounts, and
keep credentials out of evidence. Native Windows and macOS are deferred, not
removed. The executable checks do not establish a complete model-backed design
flow or authorize private flow migration, push, or release.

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
The earlier WSL 2 terminal walkthrough uses the same offline boundary. These checks
do not establish live provider behavior.

## Packaged flow walkthrough

An earlier walkthrough used a 135 by 36 tmux terminal on WSL 2, a temporary Git project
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
