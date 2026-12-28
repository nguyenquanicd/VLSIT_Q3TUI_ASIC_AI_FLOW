# Project Workspace

## Project layout

A project is a working directory with a project-local `.q3studio/` directory. Q3 Studio owns this
directory. Flow declarations specify where project artifacts are read and produced. During
execution, relative artifact paths resolve from the assigned worktree.

`Q3STUDIO_HOME` is the user-wide Q3 Studio directory. It defaults to `~/.q3studio` and can be
configured separately from project directories.

### User-wide directory

```text
$Q3STUDIO_HOME/
  config.yaml          User defaults shared across projects
  sites.yaml           Registry of installed user-wide sites
  sites/               Local copies of those sites
  flows/               Shared flow definitions
  stages/              Shared stage definitions
  steps/               Shared step definitions
  skills/              Shared skills
  assets/              Shared supporting resources
```

### Project directory

```text
<project>/
  .gitignore
  .q3studio/
    config.yaml        Project configuration
    sites.yaml         Registry of sites selected for this project
    sites/             Local copies of project sites
    flows/             Project-local flow definitions
    stages/            Project-local stage definitions
    steps/             Project-local step definitions
    skills/            Project-local skills
    assets/            Project-local supporting resources
    state/             Execution state, history, logs, caches, and backups
```

The layouts describe where each kind of data lives when present. Project configuration, the
project site registry, and the definitions and resources maintained by the project can be shared
through version control. Downloaded site contents, managed site links, and project run state are
local.

## Discovery and initialization

When discovering a project, Q3 Studio MUST examine the starting directory and then its parents.
For each candidate, check for a `.q3studio/` directory. If its resolved path equals the resolved
`Q3STUDIO_HOME`, skip the candidate and continue searching. The first eligible directory is the
project root. A search with no eligible directory reports a missing project. Discovery is read-only.

When discovery begins inside a managed worktree, resolve it to the owning project. A checkout
can contain tracked `.q3studio/` files as part of its revision. The managed worktree continues
to use the owning project's configuration, definition lookup, and state.

| Starting path | Eligible marker | Discovery result |
| --- | --- | --- |
| `~/work/chip/src/` | `~/work/chip/.q3studio/` | `~/work/chip/` |
| `~/work/chip/subproject/src/` | Markers in both `chip` and `subproject` | `~/work/chip/subproject/` |
| `~/work/chip/.q3studio/state/worktrees/lint/src/` | The `lint` worktree is registered to `chip` | `~/work/chip/` |
| `~/work/scratch/` | Only `~/.q3studio/`, the user-wide directory | Missing project |

Project creation requires an explicit initialization operation. Initialization creates the
project-local `.q3studio/` and creates or updates `.gitignore`. It adds missing ignore entries for
local application data such as `.q3studio/state/` and `.q3studio/sites/`. It preserves existing
`.gitignore` contents.

## Definition storage

Both lookup roots use the same directory layout for workflow definitions. Each definition has an
entry under `flows/`, `stages/`, or `steps/` and MUST have the corresponding Markdown file.
Supporting resources may live beside it.

```text
<definition-root>/
  flows/signoff/FLOW.md
  stages/verification/STAGE.md
  steps/lint/STEP.md
  steps/lint/report.schema.json
```

The directory entry name is the lookup ID. For example, `steps/lint/STEP.md` defines `lint`.
Look up names separately by definition kind, so a stage and a step can both use that ID. If
`display_name` is absent, display the lookup ID.

## Definition authoring

Create or duplicate a flow, stage, or step under the chosen User (`$Q3STUDIO_HOME`)
or Project (`<project>/.q3studio`) root using an unused ID for that kind of definition.
A directory holding only supporting files does not use its ID; keep those files on creation.
Edit existing definitions in place. Site definitions are read-only and can be duplicated
into either writable root.

Save only on explicit request. Validate the draft in its destination context before
writing it. If validation fails, report the diagnostics, retain the draft for correction,
and leave the files on disk unchanged.

Before deleting a definition, check for references using the [lookup rules](#reference-lookup).
If any definition still references it, reject deletion and identify the dependent definitions.

### Companion text files

A saved flow, stage or step can have supporting text files in its directory
and subdirectories. For example, `notes/checks.md` belongs to the selected
definition, not to the workspace root. Editing it does not declare a STEP
resource, grant task access, change the active flow or rewrite the definition.

List and open regular UTF-8 text files up to 1 MiB without NUL bytes. Use
relative paths separated by `/`. Reject absolute paths, empty, `.` or `..`
segments, backslashes, control characters, Unicode line and paragraph
separators, globs and private or protected names under the
[resource path rules](#paths-and-resources). Reserve
`FLOW.md`, `STAGE.md` and `STEP.md` for definition authoring and names
starting with `.q3studio-companion-` for internal operations. Allow up to
16 path components of at most 255 UTF-8 bytes each. Report a scan limit
instead of a partial list beyond 4,096 entries or 64 MiB of scanned content.
Never follow companion links, expose linked external directories or edit
hard-linked files.

Only a manager can write to a local Project or User definition. Site content
is read-only. Create missing subdirectories only on explicit creation and
never replace a file on create. Updates and single-file deletions must match
the revision that was opened. Reject stale edits without overwriting the
newer contents. Never delete a directory or other supporting files.

## Sites and symbolic links

A site is a read-only source directory with definitions under the same layout. Q3 Studio records
the site's identity, source, selected version or revision, and assigned links in the scope's
`sites.yaml`. It stores downloaded contents under that scope's `sites/` directory. Q3 Studio uses
the registry to recreate the managed links when restoring the site in another checkout of the
project.

Installing or updating a site requires an explicit user choice. Restoring a site uses the
recorded version or revision. A user-wide installation of a different version does not
change the project registry. Report an unavailable recorded version before attempting to
use its definitions. On update, apply the [definition update rules](#definition-updates).
A running execution keeps the resolved definitions it started with. A site update that
changes a paused execution's effective definition [makes it stale](engine.md#stale-executions).

Each installation belongs to Project or User. The registry pins the exact Git commit
resolved from an absolute local Git repository path or remote URL and a branch, tag or
commit. Restoring a missing checkout or link requires an explicit action and keeps
the original commit and link names. Installation does not grant trust to site code.
Block removal of definitions referenced by definitions that will remain installed.

To expose a site definition, create a symbolic link to its directory under the corresponding
`flows/`, `stages/`, or `steps/` directory in that lookup root. Within one root and definition
kind, use the original name if available. On a name collision, use `<site>-<name>` and record
the collision and assignment. For example, when VLSIT is installed first and Firmware also
provides `lint`, the entries are as follows.

```text
<definition-root>/
  sites/vlsit/steps/lint/STEP.md
  sites/firmware/steps/lint/STEP.md
  steps/lint           -> ../sites/vlsit/steps/lint/
  steps/firmware-lint  -> ../sites/firmware/steps/lint/
```

When updating a site, preserve the assigned names of definitions that still exist. If the
prefixed name is already occupied by another definition, report the collision and preserve the
existing links.

## Reference lookup

Resolve a definition by its kind and entry name. The ordinary search checks the project's
`.q3studio/` first, followed by `Q3STUDIO_HOME`. A reference from a site to that site's
definition involved in a name collision uses its recorded link assignment. Other references
follow the ordinary order.

In the example above, VLSIT's `lint` reference resolves to `lint`, and Firmware's `lint`
reference resolves to `firmware-lint`. A project-authored stage can explicitly reference
`firmware-lint`.

## Paths and resources

A definition entry can be a directory or a symbolic link to one. Its Markdown file can be a
regular file or a symbolic link. A link target may be outside the lookup root. Report a broken
or cyclic link and identify the selected entry.

Resolve relative `assets` and `skills` paths by looking under the project's `.q3studio/` first
and then `Q3STUDIO_HOME`. For a step from an installed site, look under the root of the pinned
site that supplied the resolved `STEP.md` after both of those roots. The first match supplies
the resource. Use the declared path directly, without prepending `assets/`
or resolving it from `STEP.md`. For example, `.q3studio/templates/report.md`
overrides a site's `templates/report.md`, just as `.q3studio/assets/lint-rules.md`
overrides its `assets/lint-rules.md`. Only a missing file permits fallback.
An unsafe or unreadable override must not silently select a different copy.

[STEP resources](step.md#resources-and-work-units) name individual relative
files, not absolute paths, parent traversals or globs. Do not follow resource
links or read private files such as credentials and keys. Paths cannot address
the lookup root's `state/`, `credentials/`, `config.yaml`, `sites.yaml` or
`sites/` directly. The site lookup above selects the supplying site, not
an arbitrary checkout. These restrictions do not change definition links.

Resolve a relative schema path from the directory of the definition's Markdown file after
following symbolic links. Resolve relative artifact paths from the root of the
[assigned worktree](engine.md#worktrees-dependencies-and-parallel-work) during execution and
from the project root when inspecting the ordinary project checkout.

## Flow selection and execution

### Listing and selecting flows

Q3 Studio MUST list all flow entries found in the project and user-wide lookup roots. Apply
[reference lookup](#reference-lookup) when entries have the same ID. Listing can read display
metadata. It uses the lookup ID when the metadata is absent or unreadable. Full
[flow validation](flow.md#validation-and-completion) begins when the user selects a flow.

The user can select any listed flow, including one with invalid definitions. Q3 Studio MUST
retain that selection, show the validation errors, and block execution of that flow until it
passes validation. Selecting a flow by itself starts no execution.

Q3 Studio MUST remember the last selected [flow key](#flow-identity-and-history) in project-local
state, including when the selected flow failed validation. When reopening the project, restore
and validate the flow identified by that key. If the referenced definition is unavailable,
report what could not be found and let the user choose a flow.

### Execution coordination

Q3 Studio MUST limit execution to one flow at a time in each project. If a selection change
would select a flow other than the one currently running, ask the user to confirm pausing that
execution and switching. On confirmation, apply [Pause](engine.md#pause-and-resume) and change
the selection once Pause completes. Dismissing the confirmation keeps the selection and leaves
the execution alone. Outside that case, apply the selection immediately. Selecting a flow
leaves execution ownership to the [execution controls](engine.md#execute-and-scope).

Completing one flow before starting the next is the usual working order. A user can choose another
order. Running the selected flow evaluates that flow's own inputs and reports any missing data
that blocks execution.

## Flow identity and history

A flow key combines the definition's source identity and its flow ID. For definitions provided by
a site, the source identifies the site recorded in `sites.yaml`. Project-authored and user-wide
definitions have their respective lookup roots as their source. Two flows with the same ID and
different sources have separate state.

Revisions of the same flow retain one history under the same flow key. Each execution records the
versions and content identities of the flow, stage, and step definitions it used. Changing
the selected flow preserves earlier executions and their associated step results, questions,
answers, review records, and approvals. An identically named step in a different flow has
its own records.

Flows can share design files through their declared artifact paths and sources. For example,
two flows can read the same netlist. Each flow maintains its own result and approval records
for work on that netlist.

## Local state layout

The project state under `.q3studio/state/` uses the following logical layout.

```text
.q3studio/state/
  project                            Last selected flow and active project session state
  drafts/assistant/<session-id>      Unsent prompt per Assistant conversation
  assistant/                         Assistant history and active session reference
  flows/<flow-key>/
    steps/<stage-id>/<step-id>/       Results, reviews, approvals, and LLM session references
    decisions/                       Tickets, conversations, questions, and answers
    executions/<execution-id>/       Executions, work records, step runs, checkpoints, and logs
      tools/<call-id>/work/          Default working directory for one tool call
  worktrees/<work-id>/               Managed worktrees
  cache/                             Data that can be rebuilt
  backups/                           Data used for recovery
```

`project` is a logical project record. This layout defines the scope of the data. The persistence
design determines its encoding. Drafts, questions, answers, results, reviews, approvals, and
logs in this layout stay local to the checkout and are excluded from version control.
The tool runtime defines how a call selects its [working directory](tools.md#working-directory).

## Recovery and cleanup

Record the execution scope, [target branch](engine.md#worktrees-dependencies-and-parallel-work),
resolved definitions and configuration, gate delegation, and each work item's worktree,
starting commit, current revision, and merge state. Keep step input fingerprints, outputs
and evidence, ticket state and counters, and the session references and context needed to
continue work. Git retains committed files. Project state links those commits to their work,
results, and history.

Before starting a task invocation or updating the target branch, record the operation and its
expected starting state. For a merge, also record the prepared integration commit.
Checkpoints required to resume an execution are durable execution state. Record an invocation
as complete when its result and required evidence have been saved. Keep incomplete files in
the worktree for inspection and recovery.

On reopening after an interruption, reconcile pending operations with Git and the worktree.
If the target branch already contains the prepared integration commit, record the merge once
and update freshness. If the target is unchanged and the merge is pending, retain the prepared
result. If the target advanced and does not contain that commit, retain the work for
integration against the new target. Show recovered and interrupted work. Wait for explicit
[Resume](engine.md#pause-and-resume) before continuing pending tasks or merges.

After a successful merge, retain commit references, results, evidence, logs, tickets and approvals in local history.
Once that history is durable, remove the merged Work's managed checkout and default tool scratch only when safe
and every ticket assigned to its Work ID (`ticket.context.workId`), across executions, is `done`. This includes
non-blocking tickets and does not gate the merge. Retry cleanup automatically when the last ticket becomes `done`
and on recovery, preserving existing safety guards. Tickets created after cleanup do not recreate the checkout.
Unmerged work retains its checkout and tool working directories. Follow-on work from a merged result checks out
the current target commit in a new worktree. Earlier committed versions remain available in Git history.

### Tool process recovery

Reuse a completed tool result with durable evidence. Before restarting an incomplete tool
call on Resume, confirm that its previous managed process tree has stopped. If the tree is
still running and the engine can verify that it belongs to the recorded call, stop it through
[process supervision](tools.md#process-supervision) and confirm termination before retrying.

If termination cannot be confirmed, report the call ID and worktree in
[Activities](tui.md#activities-and-problems) and Step Inspect. Hold retries and other writes to that worktree
until termination is confirmed. Independent work can continue under the usual
[Pause and Resume rules](engine.md#pause-and-resume).

## Definition updates

When a valid selected flow has prior execution state, identify its
[affected step definitions](artifacts.md#affected-step-definitions). Show the affected stages
and steps and ask the user to choose before starting a rerun.

| Choice | Effect |
| --- | --- |
| Rerun | Run the affected steps in update mode using existing results where available. Apply the normal execution limits. |
| Later | Defer the rerun, retain prior results in history, and remember the deferred revision. |

Suppress further prompts for the same deferred change. A subsequent definition change can
produce a new prompt. Showing the change or deferring it does not start a rerun. An explicit
[Execute](engine.md#execute-and-scope) uses the current definition and reruns affected steps
when their results are required for its goal.

## Acceptance

- Duplicating a site step into Project and saving edits leaves the site copy unchanged.
- Deleting a step referenced by a stage fails and identifies that stage. Once no
  references remain, deletion succeeds.

- Starting in a nested project directory discovers the closest project root.
- Starting inside a managed worktree discovers its owner, including when the worktree has
  its own copy of tracked `.q3studio/` files.
- Discovering from under the home directory reports a missing project when the only marker is the
  user-wide `Q3STUDIO_HOME`. This also holds if the paths are equivalent through a symbolic link.
- Initialization creates `.q3studio/` and `.gitignore` for a new project. With an existing
  `.gitignore`, it adds only missing ignore entries.
- Ordinary lookup chooses a project definition ahead of a user-wide definition with the same ID.
- Each site resolves its own definition after a name collision. Restoring the sites recorded in
  a cloned project preserves the assigned link names.
- If the project and user have different versions of a site, restoring the project uses its
  recorded version. Updating the site requires an explicit choice.
- If the project, user-wide directory, and pinned site provide the same relative asset or
  skill, the project copy wins. Removing it reveals the user-wide copy. Removing both copies
  reveals the copy bundled with the pinned site.
- A schema beside the resolved Markdown file loads through a definition symlink.
- An invalid flow appears in the list. Selecting it reports validation errors, and attempting
  to run it cannot execute any of its steps. Reopening restores the selection if it is available.
- Selecting flow B while flow A is running asks for confirmation. Confirming pauses A and
  selects B. Cancel keeps A selected and running. An explicit Execute starts B under its own
  input and execution rules.
- Two flows can read the same netlist and keep separate results and approvals for steps with the
  same ID. A new version from the same flow source keeps both versions' executions in one history.
- If the application stops after a tool result has been saved, Resume reuses that result.
  For an incomplete call, Resume starts a new call after confirming the previous process
  tree has stopped. When termination cannot be confirmed, Step Inspect identifies the affected
  call and worktree, and independent work can continue.
- If Git advanced the target before interruption but the merge was not recorded, reopening
  records it once. A pending merge resumes only on request and uses the current target.
- A successful merge allows cleanup when safe and no assigned ticket remains unfinished.
  Local history remains available after cleanup; follow-on work uses a new checkout.
- A change to a previously used definition is detected even if its version string is unchanged.
  Choosing Later retains the result in history and suppresses the prompt for that change.
  A new Execute that requires the affected step runs it with the updated definition.
  An unrelated Execute leaves that work deferred. A later definition change can prompt again.
- A durable merge with an `open`, `in-progress`, `resolved` or `re-open` ticket retains the
  managed checkout and default tool scratch, even for a non-blocking ticket from another
  execution on the same Work ID. Restart preserves the hold. The last assigned ticket
  becoming `done` triggers cleanup without another request if the guards permit it.
  An unfinished ticket for a different Work ID does not hold cleanup. Unsafe and unmerged
  work is preserved, and a later ticket does not recreate a removed checkout.
