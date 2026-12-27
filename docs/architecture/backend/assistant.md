# Backend assistant

## Project Assistant

The project owns one active local conversation. Its history outlives the
project spending session. First open creates a conversation without a model
call. A new conversation resets the selected model and preserves late replies
in their original conversation. Startup interrupts abandoned turns and keeps
their partial messages. The draft shared by Home and Assistant panels clears only on
acceptance of the matching submission. Schema 12 migrates the former
project draft to the active Assistant session and tracks activity per session.
Earlier conversations use their last message timestamp until new activity.
Draft writes can specify the originating session so late saves cannot
overwrite another conversation. Switching changes the project selection
without cancelling work. History returns summaries without reply bodies.

The server resolves the submitted workbench selection before queueing it.
Steer attaches the new binding to the running turn. Queue preserves submission
order. A stop cancels that turn and leaves an accepted execution under engine
control. Deltas identify the message and its UTF-16 offset. Reload history
after a disconnect.

The Assistant runs as an agent in the project checkout, in one worker process per
model connection, separate from the STEP model worker. STEP requests, Group Chat
replies and delegated decisions keep the single tool-less request path. The
worker holds a persistent SDK session per conversation and connection. A missing
session is seeded from Q3 history, including recorded activity, and a resumed
session receives what other connections added since. Both directions of the
worker IPC are schema-validated. A crashed worker fails its turn with a reason;
the next turn starts another and resumes the session. The SDK's request to
continue an interrupted turn is withheld from the model, because Q3 has already
ended that turn. A steered message joins a running turn or one waiting for
permission.

The server decides each step: budget hold before every model call, usage after
each step and compaction, permission evaluation of the action, resources and
exact command, and execution of Q3 tools. SDK retries, subagents, Code Mode, background shells,
the SDK browser and its skills are off. Shell commands get the user's `HOME` and
`PATH` without the worker's private directories or configured credential
variables, as configured at the latest turn's start. Web search is offered only
when the connection has a provider. A worker reopens its SDK host when the
instructions or tool list differ from those it registered. File changes keep the
patch proposed to the permission check, which covers `write`, whose result has
none.
The worker's `TMPDIR` is a `scratch` directory inside its private temporary
directory, reported to the server before each turn. Only changes strictly inside
it need no permission. SDK state and the credential lock link are outside it.

One rule covers every provider: a connection's `accounts.db` holds logins only,
and no session database holds a real credential. Assistant sessions are at
`.q3studio/state/assistant/<connection key>.db` with an account marker beside it,
in a private directory without links. Between the two the worker has one
interface, `credentialSource`, which names the account, stores a stand-in of the
login's type in the session database and supplies the current credential for each
request. An API key is the environment or stored key. A ChatGPT token is read,
and refreshed, from `accounts.db`; its stand-in keeps the sign-in method and
account ID, which select the endpoint, and the real token goes only to that
method's host. Claude Code holds its own login, so that source supplies nothing.

Opening an SDK host resumes every unfinished session in its database. Keeping
sessions out of `accounts.db` makes reading a login harmless. Sessions an earlier
version left there are deleted before a host opens it, unless another process has
the database open: that may be an older version running one, so they stay for a
later open and resume as before until then. The host that reads logins sends no
model request. The accounts,
sign-in, STEP model and Assistant workers keep separate SDK state but link its
lock directory to `credentials/locks` in the private user home, so an expired
token is refreshed once.

A worker
holds an operating-system lock on its session database while it has a turn. Its
turns share the lock, so conversations of one connection run at once, and the
worker of a restarted server waits for a turn that is still running. A turn that
needs the SDK host reopened waits for the turns on it to end. A session recorded
for another directory, as in a moved or copied project, is replaced and seeded
again.

A worker that does not confirm Stop within five seconds is killed with every
process it started. Other turns on it fail with a reason and can be retried.

A tool call that the SDK records as interrupted is reported as failed, even when
its command finished.

SDK sessions belong to one account, identified by the API key digest, the ChatGPT
account or the verified Claude Code profile and account. Before a turn under
another account the worker deletes that project's session database, then seeds a
new session from Q3 history; other projects do the same at their next turn. If
the Claude subscription or account cannot be verified, reject the request
rather than continuing an unverified session. The shared Claude profile
and its configuration are credential stores for the Assistant path policy.
This is not a sandbox for arbitrary shell commands. Removing a
connection refuses further turns and leaves its private directory; only the same
name, provider, profile and destination reach it again, under the same account check. Any
other replacement uses another directory.

The policy reads `assistant.permissions` from the effective settings at each
evaluation, ignoring the Project layer, so a change applies to the next tool call
of a running turn. If settings cannot be read, the mode is `ask`. It also takes
the saved rules, the project and state directories, the private credential
directory, the worktrees of unfinished steps and the user's `HOME`. In both modes
file tools cannot write project state, an active step worktree or a User or
Project `config.yaml`; settings change through `q3_apply_settings`. A shell
command asks once even when the SDK splits its resources. `full` allows what
would ask and answers confirmations, keeping their authorization. Denials stay.
Only a decision the user made requires its conversation to still be shown.

Shell commands cannot write those settings files either, whether named, reached
through their directory, a link or a pattern that matches them, or named in
inline code that writes. Reading is free. Removing or moving a directory that
holds protected files is refused. `sqlite3` needs `-readonly` for a database in
project state. A command without rules of its own asks when an argument names a
protected file. A write the analysis sees but cannot place asks, as do
`git apply`, `git am` and `patch` unless they only report, and inline code with a
delete call other than on a new `Map` or `Set`. `full` allows what asks, and
scripts and build tools are not inspected: the analysis is not a sandbox. In a patch, a deleted or moved file is judged
like `rm` or `mv`, saved edit rules do not cover it, and a patch that cannot be
parsed asks. The named files are checked first, so a refusal holds either way.
Patch headers are read as the SDK's parser reads them; prefixed lines are
content. A doubt about a command never replaces a refusal found in the rest of
it. `rsync` and `scp` ask before replacing local files unless
`--ignore-existing` or a dry run is given.

A steered message is sent to a running attempt only after that attempt has
received its own prompt, so a retry does not receive a message twice.
`q3_apply_settings` compares a budget with both the edited layer's own value and
the effective one.

Shell analysis follows a variable only when its value is certain where it is
used, and classifies a script function at its definition and at each call.
When the runtime reports its private temporary directory, writing and deleting
strictly inside it does not ask. Deletion needs an absolute path in a script
without commands that could create links, and moving project files into that
directory still asks.

Q3 operations are exposed as typed `q3_` tools over the application API. An
explicit request runs under `assistant_request` authorization. Deleting or
duplicating a definition, changing a site, saving User definitions or settings,
forcing execution, switching flows with active work and repairing over running
steps also need `assistant_confirmation`. Trust, authentication, budget
increases, permission settings and saved rules have no tool. Approval and answer
records retain the acting party and a separate request, confirmation or
delegation reference. A conversation model call and a delegated decision both use
the Assistant budget, including decisions carrying an execution ID.

Store ordered operations on the Assistant reply. Publish each persisted
change as an `assistant.operation` event keyed by session, turn, message and
operation ID. Clients update the matching row or reload missing history.
Legacy replies may omit operations, and the store supplies defaults for fields
their operations lack. Keep executable proposals in memory.
Resolve `getConfirmationDiff(confirmationId)` only for a pending proposal,
check its revision and return a path and unified patch. Do not store the
patch in chat history. Applying the change uses the original revision through
the workflow API and saves the patch read just before it, for
`getOperationDiff`. It passes the same credential check as the pending preview.
A patch that fails the check is not saved and does not block the change. A rejected proposal becomes a cancellation observation
for that turn, with the user's message, and cannot be resubmitted with
reordered JSON keys. Q3 operation proposals carry no rule, so they can only be
allowed once. A working tool request with a rule can be saved as `always`; Q3
owns saved rules and answers the SDK once or reject. Waiting requests are shown
one at a time, and Stop rejects them and ends running tools. Each tool call is an
operation with sanitized, bounded output that clients page through
`getOperationOutput`.

The scheduler offers eligible results to the Assistant under the recorded
auto or unattended grant. Only unattended can cover workflow questions.
Budget increases, additional loop returns and user repair acceptance remain
user decisions. Recheck the candidate against the current work and revision
before publication. Unavailable models and connections add a readiness
diagnostic. A user review request stays in Activities. Durable claims prevent
duplicate automatic decisions. An interruption after claiming a decision can
require manual review.

Run `bun test tests/integration/assistant*.test.ts tests/integration/agent*.test.ts`
on Linux or WSL2. The tests use injected responses, a scripted agent, local SQLite,
Unix sockets and isolated Git worktrees. The worker tests run the real SDK against
a local fake gateway. None establishes live model judgment or live subscription
access.
