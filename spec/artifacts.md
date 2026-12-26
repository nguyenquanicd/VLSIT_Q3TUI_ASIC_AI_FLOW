# Artifacts, Revisions, and Freshness

## Artifact identity and ownership

An artifact ID identifies a file set in a resolved flow. Resolve its declared paths and
exclusions according to [Flow Definition](flow.md#artifact-sources) and
[Workspace paths](workspace.md#paths-and-resources).

An artifact has one active source, either a step's output or a supplied source. A step
that declares the artifact in `modifies` can update it in place while preserving its ID and
file set. Several modifiers of the same artifact MUST be ordered by dependencies. If the
dependencies leave them unordered, report the artifact and the conflicting steps during
resolution. An ordinary reader consumes the version after the last modifier. A modifier
reads the version available at its position in the declared order and records the version
it writes.

A supplied source uses its [declared write access](flow.md#artifact-sources). A read-only
source stays protected during generation and retries. A supplied result must still pass
the applicable checks and gate before consumers can use it.

## Revision and input freshness

An artifact fingerprint reflects the resolved set of files and their contents. Adding or
removing a file changes the fingerprint. A timestamp change alone does not change it.

For a completed step, record the fingerprint of each input it used. If the current fingerprint
of an input differs and that input has `invalidate_on_change: true`, the step's result is stale.
A new result on that input requires running the step again. `invalidate_on_change: false`
leaves the dependency in place and disables this cause of staleness.

Compare fingerprints in the checkout where the result would be used. An unrelated commit
does not change freshness. The same result can be current in its worktree and stale against
the target branch. The [engine](engine.md#freshness-and-execution-outcomes) governs when stale
work is scheduled.

For work that reads and modifies the same artifact, distinguish the input used by the attempt
from the completed write. A step's own successful write leaves its result current when that
write is the only change. An authorized modifier's write alone also leaves the creator's result
in place. Consumers that read the modified artifact compare their own input fingerprints with
the artifact version they now receive.

For example, Generate creates `core.sv` and Format rewrites it under `modifies: [rtl]`. Format's
completed write is part of its result. Lint becomes stale if it previously read a different
version of `rtl` and invalidation is enabled.

## Manual edits and missing inputs

Mark a managed output as edited when it has changed outside a recorded step write. An
[accepted manual edit](engine.md#manual-edits) is a user-authored revision. Treat that content
as changed input for readers under the same fingerprint rule.

If a required input file is missing when a consumer is about to run, report the missing file or
unresolved file set and stop that step. The producer's earlier run stays in history.

## Overlapping write claims

Q3 Studio MUST report a conflict when two different artifact IDs claim the same resolved file
path for writing. The diagnostic identifies the file, both artifact IDs, and both step
instances. A declared chain of modifiers of one artifact follows the ownership rule above.

Check paths during flow resolution where the conflict is already determinable. For example,
two explicit file paths can conflict before either file exists. Two glob patterns that might
match the same future file are allowed until a conflicting path is identified. Check again
before accepting the attempt's outputs so newly created files are included.

For example, an RTL output matching `src/rtl/**/*.sv` overlaps a CSR output if both claim
`src/rtl/csr/regs.sv`. A flow can give the CSR step sole ownership of the file by excluding
`src/rtl/csr/**` from the RTL output.

## Failed attempts and retries

If an attempt fails during task execution, output validation, or a required check, retain its
written outputs and logs in its worktree for inspection. Mark the step failed and block its
dependent steps.
The failed attempt's files do not establish a usable result.

After the execution ends in failure, start a fresh [Execute](engine.md#execute-and-scope).
[Tool retry](tools.md#interrupt-and-retry-a-tool-call) continues an interrupted invocation in the
same worktree and may overwrite files within its write permissions. Before releasing results,
validate outputs and apply the required checks and gate. Earlier-attempt files count as evidence
only if they satisfy the new attempt's requirements, including any check that a report describes the current netlist.

## Affected step definitions

For each previously executed step instance, compare its effective definition with the
definition recorded for the earlier work. Compare the resolved declarations and resources used
by that instance, including effective parameters, applicable checks, and prompts it uses.
Evaluate changes by content, including when the version string stays the same. Descriptive
metadata alone does not change the work of a step.

Use the resulting set of affected steps in the
[definition update prompt](workspace.md#definition-updates).
For example, a `max_cycles` override for `dv_uvm.simulate` affects that instance. It leaves
`dv_plain.simulate` outside the prompt if the latter's effective definition is unchanged.
When the affected step reruns, evaluate its consumers by their own input fingerprints.

## Acceptance

- Changing the contents or membership of a tracked input makes its consumer stale. An
  unchanged file set and content keep the same fingerprint.
- An input with invalidation disabled still has a dependency on its producer. A change to
  that input alone leaves the consumer's result current.
- After Format writes through `modifies`, the write alone leaves both the creator and Format
  current. A consumer of an earlier RTL version is evaluated against its changed input.
- Report two explicit write claims for one path during resolution. Report a newly generated
  overlapping file before its output can be accepted.
- If synthesis writes a netlist then fails to produce its required report, the partial files
  remain available for inspection and dependent steps stay blocked. A fresh Execute can
  release a new result only after validation, required checks, and approval under its gate.
- A missing required input blocks the consumer and leaves the producer's historical run
  available for inspection.
- Changing one step's effective parameter without changing its version prompts for that step.
  Other instances with unchanged effective definitions stay outside the prompt.
