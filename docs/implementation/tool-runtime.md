# Tool runtime

The engine schedules a task invocation. The runtime owns its process, environment,
output and termination. Identify every call separately so a retry retains the
previous call's diagnostics and log.

## Launch and supervision

1. Resolve the command, arguments, working directory and environment using the
   [tool contract](../../spec/tools.md). Check trust for the exact revision of
   external code before loading it or running a setup script.
2. Use the same environment preparation for Check tools and execution. Report a
   missing executable or untrusted source against the affected step.
3. Establish process-tree supervision before launching the executable with
   `Bun.spawn`. Pass arguments directly and use a shell only when required by
   the trusted setup or command.
4. Collect stdout and stderr incrementally. Record process outcome separately
   from parser diagnostics and workflow checks. Route trusted custom parsers
   through the extension SDK.

A client disconnect leaves tools running. Server death must terminate descendants,
including subprocesses. A child handle and normal shutdown callbacks alone cannot
establish that guarantee. Verify the platform mechanism by killing the server while
a fixture has a live child and grandchild. Check both process exit and cessation
of writes. On Linux and WSL 2 the server launches a separate TypeScript
supervisor per command using Bun or the compiled server executable. It uses
Bun FFI to call glibc (libc.so.6) directly and requires Linux
child subreaping and procfs. The supervisor registers as a subreaper before
starting the command and watches a lifetime pipe from Bun. On EOF it kills
and reaps descendants, including adopted descendants in other process groups.
A surviving supervisor can stop the tree even if the server is killed.
A supervisor crash may leave writers alive. This mechanism does not sandbox
tool code.

The process view samples live descendants at 500 ms intervals. RAM is summed
resident memory. CPU and logical read and write rates use counter deltas for
the observed processes. Missing measurements are null. Short-lived descendants
can exit between samples. A sampling interval never acts as an execution timeout.

Do not infer failure from silence or elapsed time. Distinguish an explicit interrupt,
a retry and an execution-wide Pause under the [tool operation rules](../../spec/tools.md#interrupt-and-retry-a-tool-call).

## Log access

Write output to files as it arrives. Notify subscribers of available data and serve
bounded reads by call ID and position. Open at the latest portion and return its end
position. Resume from the last received position after reconnect. Reading earlier
history must leave the live position intact. A retry starts a separate log.

## Local execution

Project-supplied tool bindings require a project trust decision for the
binding and its task declarations. Setup scripts and executables outside
the system bin directories have separate content revisions. Selection
inspects requirements without executing setup. Check tools can run an
authorized Bash setup script in a separate process. The runtime passes a
small base environment, applies the prepared environment and then the tool
overrides. Do not pass credentials through configuration or log output.
A tool can access files as the local user. Trust covers the checked code and
configuration. Files read indirectly by a tool can change independently.
Check tools reports worktree-local commands as pending until checkout. If
dispatch blocks on a local executable, check again to review its content
revision. Pause and Resume recheck the file before launch.

### Direct interpreter scripts

A project binding, interpreter executable and entry script can each require a
separate trust decision. For example, a tool can run a tracked Python file
from the assigned checkout.

```yaml
tools:
  lint:
    cmd: python3 -u scripts/lint.py
    cwd: .
```

Check tools inspects the first script operand of common Python, shell, Tcl,
Node.js and Bun invocations, including Bun's explicit run form. It resolves
scalar arguments using the task and invocation overrides. Absolute paths can
be inspected before checkout. Relative paths require a configured worktree
working directory. The default private call directory does not contain the
project's scripts. Worktree-dependent paths remain pending until checkout.

Dispatch checks the final argument list against the actual working directory
before creating a tool call. Worktree identities use the relative file path
so identical revisions can share trust between checkouts of the same project.
A relative script may not escape the checkout through a link. External paths
use their absolute location. Both use a digest of the file contents.

For dynamic runner arguments, Check tools can inspect the entry path recorded
by a blocked dispatch without replaying the addon. A changed file invalidates
a pending Trust or Deny decision. Check again and grant the current revision to
release the matching blocked step. Pause still requires an explicit Resume.

Follow literal shell source directives, supported interpreter launches and
explicit Node or Bun preload files. Check these dependencies without executing
the script. Dynamic imports, computed command paths and package-manager scripts
cannot be exhaustively discovered. Use explicit file paths for dependencies.

### Tool resource fingerprints

Preview reads the effective setup script, external executable and direct
interpreter entry file when their paths are known. It never launches setup
or addon code to discover a path. Each planned step has its own set of source
IDs and content digests. Confirming a preview compares the resources and
reused run IDs in its scope. Changing a timestamp alone has no effect.
A missing resource produces a step diagnostic. Independent steps can run.

Dispatch records the revisions checked for the actual call on its step run,
including executables found through a prepared PATH and entry files selected
by an addon. The execution record retains these revisions in SQLite, without
file contents or the prepared environment. A running command can finish if a
file changes. Every later call still checks trust for the current revision.
Keep all observed revisions so a result produced with different versions of
the same file cannot be attributed to just the last version.

Recovery and Resume compare paused work against its recorded files. Report
the step and source when a change makes the execution stale. If an expected
file cannot be read, keep the execution paused and reject Resume until the
comparison can be made. Compare live worktree files for unfinished runs and
the target checkout for published results. A reused result keeps the evidence
of its original run even after worktree cleanup.

Approval requires current evidence in the assigned checkout. Target freshness
and reuse require matching tool revisions as well as the normal definition,
input, output and approval checks. A source change affects the steps using
that source. Downstream steps still follow their own input fingerprints.

See `previews.test.ts`, `tool-resources.test.ts` and `tool-runtime.test.ts`
for the confirmation, restart, live command and reuse cases.

### Call history

SQLite schema 5 records task invocations, calls and source decisions.
Record a new call before launching it. Persist the final call and invocation
together. An explicit interrupt requires Retry, even after Pause and Resume.
A pause interruption starts a linked replacement on Resume. Preserve the
earlier call directory and log. Skip completed invocations on the same run.

### Recovering managed calls on Linux and WSL 2

Before sending the command, the server records the execution, call, checkout,
supervisor PID, boot ID, process start ticks and a per-launch proof digest in
the private call directory. Only the supervisor receives the proof over stdin.
It writes a matching receipt after cleanup. A receipt establishes termination
only. Reuse completed results from durable invocation history.

On project open, reconcile each unfinished call before serving operations.
With no receipt, check the recorded process identity and request cleanup via
the launch-specific stop file. Never signal a PID from a previous session.
The supervisor checks the request during its normal sampling tick. Recovery
waits up to one second for evidence. This bounds the recovery check, without
setting a time limit on tool execution.

If the process record is lost, compare the full stop receipt with the
launch commitment in `launch.sha256`. Only an exact match establishes termination.
The commitment cannot authorize sending signals or issuing a stop request.
Missing, unsafe or inconsistent evidence leaves the call unresolved. Show the
call ID and checkout in Activities and the step reason. Exclude the checkout
from dispatch, ticket work and writes while other checkouts remain eligible.
Resume rechecks unresolved calls. Retry rechecks the selected call and still
requires an explicit interrupt. Missing receipts after supervisor failure or
for older unfinished calls require independent investigation. A missing PID
alone cannot establish that detached descendants have stopped.

Run `tool-process.test.ts` and `tool-recovery.test.ts` for server and supervisor
loss, detached descendants, identity mismatch, delayed receipts, parallel work
and replay after reopening SQLite.

Log cursors include the execution and call IDs and a byte position.
The default tail is 200 lines. Each page is limited to 64 KiB and preserves
UTF-8 boundaries. The server emits tools.log_available events for active logs.

## Step extension SDK

The [SDK contract](../../src/sdk/index.ts) is independent of server storage and
the TUI. Place `addons.ts` beside the resolved `STEP.md`. Import `defineAddon`
from `@q3studio/sdk` and default-export its result. A step may provide any
combination of named parsers, named checks and one runner. Registration validates
the shape and preserves handler names for TypeScript completion.

See the [lint example](../../tests/fixtures/sdk/steps/lint/addons.ts). Run
`bun test tests/integration/sdk.test.ts` to exercise it with fixture contexts.

### Resolution and execution

Put `addons.ts` next to the resolved `STEP.md`. The server supplies
`@q3studio/sdk` at runtime. For editor support, map `@q3studio/sdk` to the
[SDK source](../../src/sdk/index.ts) with TypeScript `compilerOptions.paths`
in the addon's editor project. Use the SDK source from the Q3 Studio version
running the addon. No package installation is required in the project.

Discovery snapshots static relative imports inside the definition library.
Changing any imported helper changes the revision. Check tools can load a
trusted revision to validate its registrations. Selection never executes the
addon. Jobs run in a separate Bun process with a temporary working directory
and a reduced environment. This isolates failures. Trusted code still has OS
access under the server account. Review it before granting trust.

The worker has a 30 second idle deadline, suspended during server operations.
Parsers stream the closed log. A line over 1,048,576 UTF-16 code units, more
than 10,000 diagnostics or over 4 MiB of encoded diagnostic objects fails
parsing. Task Manager shows the failure and retains the original log.
Pausing during parsing resumes from that log without launching the tool again.

### Handler contracts

- A parser consumes asynchronous log lines for a successful call and emits
  diagnostics. Use one-based source lines. Missing or failed parsing yields
  null counts and diagnostics. A successful empty parse yields zero counts
  and an empty list. Never interpret missing evidence as a clean run.
- A check reads artifacts and applicable tool results. Return `passed: false`
  with a reason on failure. The engine owns the configured `on_fail` policy.
- A runner calls declared tasks by ID. Use `as` for the check's invocation
  name and `with` for arguments. Narrow the returned `type` before reading
  tool results or model responses. The host supplies scoped inputs, permitted
  settings, artifact operations, ticket routing, logging and an abort signal.
  A ticket proposal never grants permission to edit. The host must enforce
  task access, approval and evidence rules independently of TypeScript types.
  For example, a lint tool reports violations. The step evaluates the report
  and can write a tool-specific waiver file as a declared output. A later
  tool invocation can consume that file as an input. Q3 Studio tracks the
  artifact and its revision without interpreting the file's contents.

### Resume contract

The host owns durable invocation and operation history. Resume must reuse
completed results for matching operations in the same assignment. Repeated
calls to the same task are separate invocations. A different operation at a
recorded position must stop for reconciliation. Apply the normal pause and
explicit retry rules to interrupted calls.

`checkpoint.save(value)` records the runner's own JSON state for the assignment.
`checkpoint.load()` returns the latest saved value or `undefined` before the
first save. Use it for progress such as a loop cursor. It cannot mark a task
complete, approve a result or authorize replay. Automatic recovery applies
only to operations performed through the host.

Call `checkpoint.load()` first to resume at the last explicit save. Otherwise
the host replays operations from the start. Keep the sequence deterministic.
An interrupted artifact edit with no recorded outcome requires reconciliation.
Questions use `User`, `Assistant` or a resolved step ID. A blocking question
releases the worker. The answer is delivered when the same operation resumes.
Use `ticket.create` for a report to another step and `ticket.proposeRepair`
within a repair assignment. Neither operation approves a change.

### Verification

Run `bun test tests/integration/extension*.test.ts tests/integration/sdk.test.ts`
on Linux or WSL 2. The runtime fixture uses an isolated Git project, a real
tool, the Unix socket, and a user answer with and without an explicit save.
Run `bun benchmarks/sdk/runtime.ts` for worker startup, IPC and streaming
parser timings. Each measurement includes process creation and cleanup,
with one warmup and eleven timed runs. The IPC callback returns a fixture
value. It excludes database writes, bundling and actual task duration.
