# OpenCode Ensemble operations

The project targets OpenCode 2.5.1 and pins Ensemble 0.23.0. OpenCode reads
[project settings](../../opencode.json) and the four project agents. The
Balanced profile uses the active OpenAI connection with medium reasoning.
LEAD and QC use `openai/gpt-6.3-astra#medium`. Both developers use
`openai/gpt-6.2-sol#medium`. Pass the corresponding model explicitly to
team_spawn to avoid inheriting the lead selection. Check for competing global
plugin registrations before starting a team. A trusted project may load plugin
code on startup. Do not put credentials in project settings.

## Start only the roles needed

Use [lead](../../.opencode/agents/lead.md) for discussion. For approved delivery,
inspect existing team status first and reuse the active team. Create tasks in
dependency order with the actual IDs returned by Ensemble. Keep the project
task ID in every assignment. Use the following agent IDs for team_spawn.

| Agent | Assignment | Workspace |
| --- | --- | --- |
| [dev-ui](../../.opencode/agents/dev-ui.md) | UI, fixtures and interactions | Shared |
| [dev-be](../../.opencode/agents/dev-be.md) | Services, storage and contracts | Shared |
| [qc](../../.opencode/agents/qc.md) | Independent evidence review | Shared, read-only |

Set `worktree: false` explicitly on every spawn. Use a unique member name
for each assignment. For example, pass the following arguments for an approved
UI task after replacing the placeholders.

```json
{
  "name": "ui-s06-e1",
  "agent": "dev-ui",
  "model": "openai/gpt-6.2-sol#medium",
  "worktree": false,
  "claim_task": "<returned task ID>",
  "prompt": "S06-E1. Read the assigned plan and checkpoint. Edit only the listed files. Send READY to LEAD and wait for verification authorization."
}
```

Confirm the effective role, checkout and permissions before writes. A spawn
using the wrong agent or an isolated branch must stop. Workspace selection
and file ownership are coordination rules. Shell filters do not provide full
process isolation. LEAD supplies QC a bounded diff including added files,
evidence JSON and the freshness result by direct message if ignored files
cannot be read. Avoid broadcasting logs. Do not auto-merge or clean up branches.

## Resume the original LEAD

Use OpenCode and Ensemble for session and team management. Give sessions
searchable titles such as `Q3 | LEAD | S06 | Integration and Acceptance` or
`Q3 | DEV_BE | S06-G6 | Parallel Handbacks`. Titles help locate sessions;
they do not establish identity. Keep the team name and original LEAD session
ID in the local LEAD checkpoint, not in tracked project state.

1. Find the original session in OpenCode `/sessions`. If needed, match the
   project and team in the Ensemble dashboard and confirm `leadSessionId`.
2. Resume that session and check `team_status` against the expected team and
   checkout. Stop on a mismatch. No membership in the current session does
   not mean the project has no team.
3. If the original session is unavailable, report the blocker and obtain
   owner approval before creating a replacement team. Confirm prior writers
   have stopped before reassigning files. Do not clean up the original team.
4. Reconcile the board with the checkpoint, full diff, report freshness and
   recorded QC verdict. Reuse completed work only when its scope and candidate
   still match. Do not repeat implementation, tests or review just to rebuild
   board history.

## Handoff and recovery

Keep one compact local checkpoint per active unit and role under
`.runtime/handoffs/`, targeting 2–4 KB. Record LEAD identity, task and role,
base and candidate digest, file ownership, blockers and completion state,
in-flight authorizations, reports and freshness, QC verdict, staging state
and next action. Link older logs rather than pasting or deleting them. The
writer owns its checkpoint; LEAD records QC verdicts from direct messages
because QC cannot edit. Keep portable progress in
[project state, plans and reviews](workflow.md#tracked-progress).

Save at meaningful milestones, blockers, scope changes and before shutdown.
Prefer compaction and resume for LEAD throughout the team's lifetime. For a
developer replacement, confirm handoff and stop the outgoing writer with
`team_shutdown` before the replacement takes ownership. Use the same role,
task ID and checkpoint path with a new member name, for example `be-s06-g6-02`
after `be-s06-g6-01`. Check the existing work before continuing.

Idle is not completion. Wait for READY without polling. After writers freeze,
send verification authorization to the assigned developer. Only if that
developer has already reported completion and still owns the work may LEAD
use `team_message` with `force: true` to reactivate them. Never wake a replaced
writer or duplicate an authorization already being acted on. Keep messages
brief; while waiting, do only useful read-only lookahead within scope.

After clean delivery, capture the reviewer's handoff before shutting down
the reviewer. Preserve the team and its records; do not run team cleanup.

Automatic compaction is enabled. On resume, follow the project instructions,
read the checkpoint and reconcile it with the plan, diff and report freshness.
If the checkpoint is absent, recover from durable state and ask LEAD for any
missing assignment. This is an instruction-based recovery procedure. No timer
or plugin automatically rotates sessions or writes checkpoint files.

## Delivery gates

See [feature verification](testing.md#feature-verification) and the
[team workflow](workflow.md#review-and-delivery). Only LEAD can commit after
independent acceptance and the [staged gate](workflow.md#review-and-delivery).
Check the effective hook before delivery. Never bypass it. Task board
completion alone cannot authorize a commit.
