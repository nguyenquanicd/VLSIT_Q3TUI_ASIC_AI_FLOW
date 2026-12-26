# Tool Runtime

## Command template

Configure a tool using its ID under `tools` in the [configuration layers](configuration.md#configuration-layers).
An active tool task selects one ID and uses the nonempty `cmd` for that ID in the execution's
captured configuration. Individual layers may inherit `cmd` from a lower layer. The step
author selects the tool ID that matches the operation, such as `simulate_sva` for an assertion
check. A missing binding for the selected ID follows the [tool availability rules](#tool-checks-and-environment-setup).

For example, the `lint` tool takes the same named arguments as the
[Lint step](step.md#example-stepslint_and_summarizestepmd).

```yaml
tools:
  lint:
    cmd: lint-tool --profile {profile} --report {report} {sources}
    ok_returncodes: [0]
```

First split `cmd` at unquoted whitespace using POSIX-style single quotes, double quotes,
and backslash escaping. The first word must be a nonempty literal executable name or path.
Then replace `{name}` placeholders in the remaining words with the resolved
[argument values](#argument-resolution). A scalar fills one word or part of a word. A list
expands to one argument per element when its placeholder occupies a whole word. Reject a list
embedded in a word or a placeholder with no value before launch. Spaces and shell characters
in inserted values stay in their argument.

Launch the executable directly with the resulting argument list. For pipelines, redirection,
or several commands, configure an explicit script subject to the existing
[source trust rules](configuration.md#extension-code).

## Argument resolution

A tool task selects a configured tool by ID. Resolve its named [tool arguments](step.md#tool-arguments)
from the effective `with` map, applying an invocation override by argument name. Resolve
explicit artifact references against the assigned worktree and the task's active artifact
declarations. Validate the resulting paths against the task's access scope.

For a readable artifact, resolve its selected files. For a new output destination, use the
concrete writable paths in its declaration. A glob can collect files after a tool has produced
them. Substitute the resolved paths into the [command template](#command-template). A single
path supplies one value. A file set expands one argument per path when the placeholder occupies
a whole word. Before launch, report the tool and argument name if the placeholder cannot
be resolved or the task's grants do not permit the mapping.

## Tool checks and environment setup

On flow selection, check the tool bindings selected by the active steps. Report a missing
tool binding or command as a resource blocker for the affected step. For declarative calls,
validate required arguments and artifact mappings using the resolved definitions. Validate
values that depend on the assigned worktree or runtime input before launch. A definition
error follows [flow validation](flow.md#validation-and-completion). A resource blocker leaves
independent work eligible.

Flow selection uses configuration and definitions to check tool requirements. If the tool
needs environment setup and its executable has yet to be checked in the effective environment,
show it as unchecked. Before the first call, prepare the environment under the existing
[trust rules](configuration.md#extension-code), then check that the command's executable
is available in it. Resolve a bare executable name using that environment's `PATH`. Report
setup errors and unavailable executables for the affected tool and step. Reuse a prepared
environment while the effective environment configuration and setup inputs are unchanged.
Use the execution's [captured configuration](configuration.md#configuration-layers) when
preparing its tools.

The user can request **Check tools** for the selected flow. Prepare environments with trusted setup scripts
and check executable availability for the flow's active tools ahead of Execute. Report the
result for each tool, including steps affected by a blocker. If an executable can only be
verified in the assigned worktree, show that check as pending until dispatch. Check tools
verifies setup and executable availability without launching a flow task.

### Environment settings

Each tool can configure its environment with two fields under `tools.<tool-id>`.

| Field | Type and default | Behavior |
| --- | --- | --- |
| `setup_script` | Script path or `null`. Defaults to `null`. | Runs a trusted environment setup script and uses the environment it prepares. A null value skips setup and can clear a path inherited from a lower layer. |
| `env` | Map from variable name to string. Defaults to an empty map. | Adds or replaces environment variables after script setup. |

Resolve a relative script path from the directory of the file that supplied the effective
`setup_script`. For a session override, use the project's `.q3studio/` as that base. Evaluate
the script in an isolated setup process so the resulting variables apply to the selected tool.
Use `setup_script` for site-specific setup, including loading environment modules on systems
that use them. Then apply `env` and use the resulting environment for both executable checks
and tool launches. The setup script's revision is part of the setup inputs used for reuse.

```yaml
tools:
  simulate:
    setup_script: ../scripts/setup-eda.sh
    env:
      EDA_MODE: batch
```

## Working directory

Create a separate working directory for each tool call under the execution's
[local state](workspace.md#local-state-layout). Use it as the process working directory by
default. Tools can write call-local intermediate files there. Resolve declared artifact
arguments from the assigned worktree regardless of the working directory. A file that
another task needs is written to the worktree as a declared artifact.
Preserve call working directories for inspection until their owning work is merged. Apply
[workspace cleanup](workspace.md#recovery-and-cleanup) to remove them after merge.

The optional `tools.<tool-id>.cwd` is a directory path relative to the assigned worktree.
An omitted or `null` value uses the call's managed directory. Use `.` to select the worktree
root. Before launch, check that the resolved directory exists inside the assigned worktree
or is its root, including after resolving symbolic links. Choosing a directory neither
expands [task grants](step.md#task-access) nor confines the trusted process to that directory.

## Process supervision

Track each configured command launched by the runner for a declared
[tool task](step.md#task-definitions) as a separate tool call. Associate the call with its step,
task invocation, worktree, start time, managed process tree, and log. Record the observed
exit status or interruption with the call.

The execution engine owns the lifetime of each managed process tree. Before starting a
command, set up platform process supervision so the entire tree, including subprocesses,
terminates if the engine exits or crashes. [Closing a client](application.md#local-clients-and-execution-ownership)
detaches it from the engine and leaves the tool call running.

A tool call may run for as long as its work continues. Q3 Studio applies no elapsed-time
limit to the call. The tool or testbench can apply its own limits and report the resulting
outcome. Treat time without a log, CPU activity, or I/O as monitoring data. A tool-reported
phase or wait reason can explain the current state. Use [Pause and Resume](engine.md#pause-and-resume)
to interrupt the active execution and restart the tool calls interrupted by Pause.

## Process outcome and check results

Q3 Studio determines the process outcome from the launch and exit status. The tool's
`ok_returncodes` is a nonempty list of distinct integer exit codes accepted as successful.
Use `[0]` when the effective tool configuration omits it. A higher configuration layer
replaces the lower layer's list. Record a launch failure, an unexpected termination, or
an exit code outside the effective list as a tool execution failure.

For a tool execution failure, end the affected task with an error and tell the user which
tool call failed, the exit code or reason when available, and where to find its log. Keep
the log and partial output at their recorded locations for inspection. Read and evaluate
check results only after a successful tool exit. Work that needs the failed call's result
cannot advance. Independent work stays eligible.

A tool can exit successfully and produce a report with findings. The runner or the LLM
task can use the authorized report for analysis, and the step's declared
[pass checks](step.md#pass-checks) evaluate the relevant evidence. A user interruption
follows the [interrupt and retry rules](#interrupt-and-retry-a-tool-call).

### Log parsing and report artifacts

The optional `tools.<tool-id>.parse` selects a registered log parser by name. An omitted
or `null` value leaves the log unparsed. A configured parser must be available and any
extension code must meet the existing [trust rules](configuration.md#extension-code).
For example, this binding selects a registered parser named `lint-log`.

```yaml
tools:
  lint:
    parse: lint-log
```

A trusted `addons.ts` can register log parsers through the SDK for its STEP, including
when the step uses the built-in runner. Resolve `parse` in the calling step's registrations
first, then among Q3 Studio's built-in parsers. A name can identify only one parser within
a step's registrations. Separate steps can register the same name and can import shared
parser code into their respective addons. Report an unresolved parser for the tool and
step that require it once its applicable registrations are available. While trust for
an addon required to resolve the parser is pending, report the source trust blocker.

After a successful tool exit, run the configured parser on the call's log. Record each
diagnostic with its severity and message, and include file and line when identified.
Expose the diagnostics as `diagnostics` and their error and warning counts as `errors`
and `warnings` in the tool result for display and [tool checks](step.md#pass-checks).
Record zero for a count when parsing completed successfully and found no matching
diagnostics. If parsing fails, report the failure and keep the log for inspection.
Parser-derived fields are missing evidence when the parser is absent or fails.

Use a declared artifact for a structured report written by the tool. For example, a
`kind: json` check can read timing slack from a JSON report produced by a successful call.

### Tool results in model context

Include relevant authorized results from successful tool calls as structured entries in
[`WorkContext.evidence`](engine.md#work-context). Use `ref` to identify the particular
tool call and `invocation_id` to identify its parent task invocation. Use the evidence's
origin, including the applicable worktree and revision or input fingerprint. Include
the call's `exit_code` and the `errors` and `warnings` counts when available and allowed.

Supply `report_refs` for authorized report snapshots and `log_ref` for the authorized
call log when present. The LLM can open those references when it needs detail. Apply
the [task access scope](step.md#task-access) to the metadata and again when the LLM
opens the underlying record or file.

```yaml
evidence:
  - ref: tool-call-17
    invocation_id: lint-invocation-4
    worktree_id: lint-42
    revision: a82f19c
    exit_code: 0
    errors: 0
    warnings: 3
    report_refs: [artifact-result-18]
    log_ref: tool-log-17
```

## Interrupt and retry a tool call

The user can interrupt one running tool call by its call ID. Stop its managed process
tree and record `interrupted` when it has stopped. If the call already finished, report
its recorded outcome. If termination cannot be confirmed, report the unresolved process
state and withhold a new attempt until the original call has stopped.

Retain the log and partial files at their recorded locations. Keep the affected task
invocation at the tool call while it waits for the user's retry. The interrupted call
supplies history and inspection evidence. Work that depends on a completed result waits,
and independent work stays eligible.

An explicit retry starts the tool again from the beginning in the same worktree, retaining
the task invocation and creating a new tool call record linked to the interrupted call.
Reuse earlier results under the usual [freshness rules](engine.md#freshness-and-execution-outcomes).
When the new call produces a result, return it to the runner so the workflow can continue
from the same task invocation. Keep the retry requirement across
[Pause and Resume](engine.md#pause-and-resume) and recovery. Retry requires an active execution
with an interrupted invocation. If the execution ends in failure, use a fresh Execute, not tool retry.

## Tool process view

Show one row for each tool call with these fields. Open the call's log and details from its
row. The step and worktree identify concurrent calls to the same tool.

| Field | Meaning |
| --- | --- |
| Step and tool | The step instance and the tool it called. |
| Worktree | The worktree assigned to the call. |
| CPU | CPU use over the latest sample interval for the monitored process tree. Express the value in logical cores. |
| RAM | Memory in use by the monitored process tree at the latest sample. |
| I/O | Read and write rates over the latest sample interval for the monitored process tree. |
| Latest status and time | The latest observed process status or the latest phase or wait reason reported by the tool. Include the time that status was recorded. |
| Latest log time | The time of the most recent log output for that tool call. |

Distinguish unavailable measurements from observed zero values. Keep the status time separate
from the latest log time. Surface the reason for a wait when the tool reports one. When
progress cannot be determined, show the available observations and that progress is unknown.

## Acceptance

- A step selecting `tool: simulate_sva` uses the command configured for `simulate_sva`.
  If that binding is missing, report the missing binding for the affected step.
- A command template with `{sources}` receives two separate arguments for two RTL files.
  A space in either file name remains part of that argument.
- A missing `{report}` value or a list used in `--sources={sources}` produces a diagnostic
  before launch.
- Selecting a flow reports a missing `simulate` binding for its DV step before Execute.
  A configured simulator that needs setup is shown as unchecked until its executable has
  been checked in the effective environment.
- A user can run Check tools before Execute. If a trusted environment setup makes a
  simulator executable available, its check succeeds. If a different tool's setup fails,
  report that tool and its affected steps. Selecting the flow and checking tools launch no
  flow tasks.
- A simulator's setup script sets `EDA_MODE` to `interactive`. The tool's `env` sets it
  to `batch`, so the simulator receives `batch`. Other tools retain their own environments.
- Two calls from the same step can each create `simv` in their default working directory.
  Each report still goes to the worktree path selected by its explicit argument mapping.
- A tool with `cwd: .` starts in its assigned worktree. A directory that resolves outside
  that worktree prevents launch.
- An interrupted call's intermediate files stay available while its work is unmerged.
  After a successful retry and merge, the work's call working directories are removed.
  Logs and recorded outcomes remain accessible for both calls.
- When the engine exits unexpectedly, a running simulator and the subprocesses it launched
  stop. Closing only the TUI leaves the simulator running.
- A long-running place-and-route call remains active through an extended quiet phase. Its
  last log time and measured activity stay visible while the process runs.
- DV and Lint can call the same tool in separate worktrees. Their rows show distinct state,
  measurements, and logs.
- A tool that exits unsuccessfully after writing a partial report produces an execution error
  for the user. Its report remains available for inspection, and its dependent task stays blocked.
  A successful call with lint findings supplies evidence for analysis and the step's pass checks.
- After a successful lint call, a configured parser can supply `warnings` for a tool check.
  Without parser output, a check of `$.warnings` reports missing evidence. A valid JSON report
  from that successful call remains available for a JSON check.
- RTL Lint and Netlist Lint each register `lint-log` in their own `addons.ts`. A shared
  tool binding with `parse: lint-log` resolves to the parser of the step making the call.
- An LLM task that analyzes a successful lint result receives its call reference, exit code,
  available counts, and authorized report and log references. It can read the detailed log
  on request when its scope permits access.
- The user can interrupt Lint while place-and-route continues in another worktree. Lint keeps
  its log and partial files and waits for an explicit retry. The retry records a new call
  and reruns the same tool from the beginning in the Lint worktree.
- When a tool reports it is waiting for a license, the row shows that reason and the time it
  was reported. An unavailable I/O measurement is distinguishable from a measured zero.
