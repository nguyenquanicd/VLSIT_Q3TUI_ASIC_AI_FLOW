# Q3 Studio project state

Updated 2026-12-30. Tracked checkpoint: `c09710f` (SDK-first STEP proposals).
Earlier product baseline: `4d4edf8` (S06-G5a).

## Resume here

Resume from this checkpoint, the [roadmap](ROADMAP.md) and the
[STEP agent plan](planning/S10-step-agent.md).
Confirm the checkout and current diff against the assignment before editing.

## Delivered and still open

S01–S05 delivered their scoped work locally. S06-G5a retains its accepted
Linux offline product baseline of 900/900 tests across 82 files. Independent
QC accepted S06-DOCS, S06-WF and scoped G6–G60 work. The G60 Linux staged
hook passed 5 verification tests and 1,877/1,877 product tests across 103
files. The owner accepted S06 for Linux and live ChatGPT subscription use.
QC accepted the scoped closure record at `62abccb`. The sprint is closed in
that scope; [release acceptance](verification/backend.md#standalone-and-release-checks)
remains open.

The [conformance inventory](verification/conformance.md) has 84 Covered,
0 Partial and 1 Live numbered entry, plus a separate Covered File menu
entry. API-key and Claude subscription inference remain unverified and do not
block scoped S06 acceptance. The [WSL 2 rerun](verification/backend.md#wsl-2-handoff)
is supplementary and remains unverified for G60. Native Windows and macOS
are deferred, not dropped. No private flow migration, push or release.

## Next checkpoint

Independent QC accepted [Flow Manager refresh and draft recovery](verification/reviews/S06.md#flow-manager-refresh-after-an-assistant-save)
at `a2c19d1` after corrections. The staged Linux regression passed 5
verification tests and 1,896 product tests across 105 files. Local delivery only.
Independent QC accepted [Assistant Markdown](verification/reviews/S06.md#assistant-markdown)
at `245eacf`. Both feedback changes are local, not a release.
S09 delivered scoped selection and Linux CI locally at `9254401`.
Independent QC accepted version-tag drafts and reviewed changelog notes
locally at `8e1927d`. Follow the [branch checklist](../CONTRIBUTING.md#branch-and-release-checklist)
and [verification record](verification/reviews/S09.md#pipeline). Scoped
Linux CI passed at `a370ecc`. Integration, artifact and release checks
remain separate; no branch migration or release is implied.

Independent QC accepted [subscription sign-in choices](verification/reviews/S06.md#subscription-sign-in-choices)
offline at `35c18bc`. No live subscription trial is authorized.
Independent QC accepted [Assistant Markdown readability](verification/reviews/S06.md#assistant-markdown-readability)
at `30d5f2e` and [user message padding](verification/reviews/S06.md#assistant-user-message-padding)
at `ecd142e`. QC accepted [Assistant model switching and reasoning](verification/reviews/S06.md#assistant-reasoning-levels)
offline at `7cef40d`.
The owner confirmed team agreement on [S09 activation](planning/S09-verification-delivery.md#activation-checklist).
Scoped local delivery is active at `784d1ca`. Use affected reports,
exact staged comparison and independent QC. Full regression runs at
integration. See [migration evidence](verification/reviews/S09.md#pipeline).
Independent QC accepted removal of the inactive transition hook at `ea50efb`
with 87 automation tests and documentation checks. QC accepted
[FB-006 resource paths](verification/reviews/S06.md#step-resource-paths)
at `91387f5` and [FB-007 step branching](verification/reviews/S06.md#step-branching)
at `347b37e`. QC accepted the local [Assistant selection tests](verification/reviews/S06.md#active-assistant-selection-changes)
at `dba21fb` and [companion text files](verification/reviews/S06.md#companion-text-files)
at `4d5f50c`. QC accepted [Task Details](verification/reviews/S06.md#task-details)
at `fa23284` and [editor wrapping](verification/reviews/S06.md#editor-wrapping)
at `0422cef`. QC accepted [Flow Manager diagrams](verification/reviews/S06.md#flow-manager-diagram-readability)
at `b67fda1` and [connector spacing](verification/reviews/S06.md#flow-manager-connector-spacing)
at `184a391`. QC accepted [S10-A through C](verification/reviews/S10.md)
at `3e8d9d2` and [ordinary invocation changes](verification/reviews/S10.md#ordinary-invocation-review)
at `6ad38cb`. QC accepted [turn limits and explicit continuation](verification/reviews/S10.md#invocation-turn-limits)
at `6325eb7` and [native reads](verification/reviews/S10.md#native-artifact-read)
at `2574d07`. QC accepted [completed task findings](verification/reviews/S10.md#completed-task-findings)
at `f74cd0d` and [ticket and repair continuity](verification/reviews/S10.md#ticket-and-repair-continuity)
at `97cbe35` and [native read recovery](verification/reviews/S10.md#native-read-recovery)
at `2829f3b`. QC accepted [finding compaction](verification/reviews/S10.md#finding-compaction)
at `0a7ae05` and [STEP reasoning transport](verification/reviews/S10.md#step-reasoning-transport)
at `75a1e03` and [selection storage and dispatch](verification/reviews/S10.md#selection-storage-and-dispatch)
at `ebedbd4`. QC accepted [project client selection](verification/reviews/S10.md#project-client-selection)
at `2883683` and [Step Inspect controls](verification/reviews/S10.md#step-inspect-controls)
at `86993e3`. QC accepted the [isolated HTTPS transport](verification/reviews/S10.md#isolated-https-transport)
at `6641521` and [outbound data checks](verification/reviews/S10.md#outbound-data-checks)
at `9b88ab1`. QC accepted the [embedded SDK search proof](verification/reviews/S10.md#embedded-sdk-search)
at `73ab5cd` and the [isolated keyless adapter](verification/reviews/S10.md#isolated-keyless-adapter)
at `61fa85e`. QC accepted the [pinned search transport](verification/reviews/S10.md#pinned-search-transport)
at `b26c1a1` and [STEP consent storage](verification/reviews/S10.md#step-consent-storage)
at `ad3bbc9`. QC accepted the [project client consent API](verification/reviews/S10.md#project-client-consent-api)
at `6a443fb` and [Step Inspect consent](verification/reviews/S10.md#step-inspect-consent)
at `5a0c4bc`. QC accepted the [private SDK search worker](verification/reviews/S10.md#private-sdk-search-worker)
at `01559e6` and the [web effect journal](verification/reviews/S10.md#web-effect-journal)
at `114ee5a`. QC accepted [search and fetch effects](verification/reviews/S10.md#search-and-fetch-effects)
at `535be11` and [SDK web proposals](verification/reviews/S10.md#sdk-web-proposals)
at `7826c35`. [Ordinary STEP web continuations](verification/reviews/S10.md#ordinary-step-web-continuations)
were verified with injected network operations at `7818b2d`. Independent QC
accepted [SDK web proposals for repairs](verification/reviews/S10.md#sdk-web-proposals-for-repairs)
at `6382872` and [repair web continuations](verification/reviews/S10.md#repair-web-continuations)
at `2f316de`. [SDK web proposals for STEP ticket discussions](verification/reviews/S10.md#sdk-web-proposals-for-step-ticket-discussions)
were verified offline at `1bf617a`. Independent QC accepted
[STEP ticket model dispatch](verification/reviews/S10.md#step-ticket-model-dispatch)
at `21b1a0b` and [ticket web checkpoints](verification/reviews/S10.md#ticket-web-checkpoints)
at `fc9642f`. Independent QC accepted [STEP ticket web continuations](verification/reviews/S10.md#step-ticket-web-continuations)
at `83f4143` and [combined project server checks](verification/reviews/S10.md#combined-project-server-checks)
at `694f52a`. QC accepted [project server search](verification/reviews/S10.md#project-server-search)
at `09c40d7` with simulated DNS and HTTPS and [Linux daemon integration](verification/reviews/S10.md#linux-daemon-integration)
at `dcbca77` with an intercepted startup. QC accepted the
[shared SDK tool contract](verification/reviews/S10.md#shared-sdk-tool-contract)
at `3f06897` and [ChatGPT subscription routes](verification/reviews/S10.md#chatgpt-subscription-routes)
at `63df8a3`. QC accepted [Anthropic API proposals](verification/reviews/S10.md#anthropic-api-proposals)
at `171a1e7` for Claude Sonnet 4.6 and [compatible gateway proposals](verification/reviews/S10.md#compatible-gateway-proposals)
at `7c3dfc6`. QC accepted the [Claude subscription assessment](verification/reviews/S10.md#claude-subscription-bridge)
at `6b89fea`. That route remains text-only for STEP. QC accepted
[provider switching and recovery](verification/reviews/S10.md#provider-switching-and-recovery)
at `2dac2a5`. QC accepted [SDK-first proposals and ChatGPT recovery](verification/reviews/S10.md#chatgpt-step-response-metadata)
at `c09710f`. Live ChatGPT read the sample and returned the correct output.
The trial sandbox lacked the library needed by Git's line-buffering helper.
[Manual approval](verification/reviews/S10.md#manual-step-approval) completed
offline after restoring the library. Next: verify the regression test and
sandbox preflight guidance. No publication rule changed.

The [packaged Linux ChatGPT trial](verification/reviews/S06.md#packaged-linux-chatgpt-trial)
records Assistant and STEP inference, blocker reports in `ask` and `full`,
and complete synthetic named-branch migration. G59 documentation is accepted.
[G60](verification/reviews/S06.md#cold-chatgpt-restore-and-git-compatibility)
separately verifies cold catalog restore and Git 2.30.2 compatibility
offline, not live sign-in or native picker behavior. Any further provider trial
requires separate owner authorization, isolated tester accounts and approved
limits; see the [live AI trial](verification/backend.md#live-ai-trial).

[S07 · Assistant agent](planning/S07-assistant-agent.md) was delivered
at `3eba15a` after independent QC, the packaged live S07-H journey and staged
regression. See the [S07 review](verification/reviews/S07.md) for the evidence
and limits: the packaged Linux trial migrated the first STEP and its assets,
not the full stage.

S08 selective execution was delivered at `18b547d` after independent
acceptance and staged regression. See the [S08 review](verification/reviews/S08.md)
for scoped Linux evidence and limitations. Both deliveries are in
`origin/dev/v2.0.0`; neither is a release.

G31 covers [failed attempts and recovery](verification/reviews/S06.md#failed-attempts-and-fresh-execute):
fresh Execute after the execution ends in failure; Retry only for an
interrupted active tool invocation. G32 covers the File menu with the
real launcher in Linux headless IPC, not packaged terminal behavior.
G33 verified the worktree chooser with an injected missing default.
[G57 combined evidence](verification/reviews/S06.md#assigned-and-defensive-step-mention-acceptance)
covers the defensive contract without establishing public assignment loss.
G34 covers read-only nested
inspection during a STEP ticket investigation while the ordinary
invocation waits, including restoration of its scope and authorized
history. G35 covers publication to the captured target after a fresh
selected Execute and explicit approval. G36 covers [new dependent dispatch
after a competing merge](verification/reviews/S06.md#dependent-dispatch-after-a-competing-merge).
G37 covers [session exit and observer inspection](verification/reviews/S06.md#tui-session-exit-and-read-only-access)
in Linux headless IPC. G38 covers [session Cost, View, status and Problems](verification/reviews/S06.md#tui-session-cost-view-and-problems).
G39 covers [Home and workbench routing](verification/reviews/S06.md#home-and-workbench-routing).
G40 covers [Step Inspect and result review](verification/reviews/S06.md#step-inspect-and-result-review).
G41 covers [tool logs, blocker clearing and addon trust](verification/reviews/S06.md#tool-logs-blocker-clearing-and-addon-trust).
G42 covers [Flow Manager diagrams and source diagnostics](verification/reviews/S06.md#flow-manager-diagrams-and-source-diagnostics).
G43 covers [Group Chat ticket and reply routing](verification/reviews/S06.md#group-chat-ticket-and-reply-routing).
G44 covers [Task Manager calls, retry and history](verification/reviews/S06.md#task-manager-calls-retry-and-history).
G45 covers [Settings precedence and validation](verification/reviews/S06.md#settings-precedence-and-validation).
G46 covers [Workspace resolution and site restoration](verification/reviews/S06.md#workspace-resolution-and-site-restoration).
G47 covers [flow selection, switching and execution history](verification/reviews/S06.md#flow-selection-switching-and-execution-history).
G48 covers [tool recovery and Step Inspect](verification/reviews/S06.md#tool-recovery-and-step-inspect).
G49 covers [publication recovery and cleanup](verification/reviews/S06.md#publication-recovery-and-cleanup).
The accepted [G50 read-only audit](verification/reviews/S06.md#public-reachability-of-a-missing-default)
found no supported path to the G33 missing-default state. G57 verifies the
defensive contract instead; no eligibility rule changed.
[G51 Linux offline standalone verification](verification/reviews/S06.md#linux-offline-standalone-verification)
was accepted at `d70588b`, including the separate source fixture and the
full packaged check with a private local `TMPDIR`.
See [remaining work outside the accepted scope](planning/S06-integration-acceptance.md#outstanding-items).

The [accepted G25 and G53 evidence](verification/reviews/S06.md#shared-step-credential-routing)
covers [LLM lines 224–234](../spec/llm.md#L224) offline. The grouped live
connection requirement ([LLM lines 222–223](../spec/llm.md#L222)) remains Live:
only the ChatGPT subscription path was exercised.
The revised [STEP lines 477–482](../spec/step.md#L477) are Covered under
[ADR-0004](decisions/ADR-0004-tool-trust-boundary.md). Q3 Studio enforces
task grants at its interfaces and does not sandbox trusted scripts. Follow
the [team workflow](guidelines/workflow.md) for review and handoff.
