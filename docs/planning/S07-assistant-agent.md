# S07 · Assistant agent

## Objective

Let the Assistant investigate, author workflows and act for the user without
asking them to run commands or paste files.

## Scope

A dedicated agent session, working tools, typed Q3 operations, permissions and
their TUI. The restricted STEP path, delegated gate decisions and Group Chat
replies keep their current model path and authority.

## Requirements

Follow [Assistant](../../spec/assistant.md), [Settings](../../spec/configuration.md#execution-settings),
[Assistant conversation](../../spec/tui.md#assistant-conversation) and
[ADR-0005](../decisions/ADR-0005-assistant-agent.md). The owner approved this scope
on 2026-12-25.

## Dependencies

Build on the delivered S04 conversations and S05 accounting. S06-G30 was
delivered at `f71d706`. This work takes priority over the remaining S06 gaps.

## Work items

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S07-A | - | LEAD | Specification, ADR and plan | The owner approves the role, tools, permission defaults and acceptance cases. | Approved by owner; delivery pending |
| S07-B | S07-A | LEAD | Remaining SDK risks | Establish with a disposable probe how budget holds between calls, Steer, Stop, web tools and the packaged executable behave. Record any limit before fixing the contract. | Probe complete; delivery pending |
| S07-C | S07-B | LEAD, DEV_BE | Client contract | Define tool activity, permission requests, saved rules and diffs in the shared API and its fixtures. | Implemented; verification pending |
| S07-D | S07-C | DEV_BE | Agent session | Persist context across turns and reopen, stream activity, stop running tools, meter each call, hold at the budget and compact long history. Existing conversations stay readable and continue. Tests prove STEP requests remain isolated. | Implemented; verification pending |
| S07-E | S07-D | DEV_BE | Q3 operation tools | Provide typed schemas, reasons and diagnostics for failures, all permitted project reads and authoring of supporting files. Refuse file-tool writes to project state and active step worktrees. Retire the `Q3_ACTION` protocol for Assistant chat. | Implemented; verification pending |
| S07-F | S07-D | DEV_BE | Permissions | Apply `ask` and `full`, saved rules, user-only decisions and credential protection. Add the setting to the schema and ignore it in Project files. Cover compound commands and rejection. | Implemented; verification pending |
| S07-G | S07-C | DEV_UI | Conversation and permission UI | Show grouped activity, output, diffs and permission requests. Manage saved rules and show when `full` is active. Cover keyboard, focus and read-only clients. | Implemented; verification pending |
| S07-H | S07-E, S07-F, S07-G | LEAD, DEV_BE, DEV_UI | Live acceptance | Repeat the reported journey in the packaged TUI with a live Claude connection: read the legacy branch, create the first `spec` step with its supporting files, recover from a validation error and continue after reopening. | Planned |

## Exit criteria

Pass the new [Assistant acceptance cases](../../spec/assistant.md#acceptance), the
existing Assistant and STEP isolation suites, and S07-H. Add conformance entries
with the implementation. Record API key and ChatGPT results separately; an unrun
connection remains unverified.

## Outstanding items

Assistant replies in Group Chat remain discussion only. Operating system sandboxing
is out of scope. Migrating the owner's complete `spec` stage is separate project work
that uses this result.

Follow up after this sprint:

- Offer the machine's existing Claude Code login as a connection choice.
- Report an unsupported Git version clearly. Q3 Studio needs 2.31 or newer.
- Review `interventionRevision` in Group Chat for presses lost during a reload.
- Remove extension worker directories without failing when a file is still open.
- Pass the user home to the project server explicitly instead of reading the
  environment on the first request.

## Verification

See the [S07 review](../verification/reviews/S07.md). The integrated
implementation awaits feature verification and independent review. The prototype
described in ADR-0005 informs the design and is not acceptance evidence.
