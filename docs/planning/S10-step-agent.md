# S10 · STEP agents

Keep one logical agent per project, flow key and qualified STEP instance.
Tasks in that instance share knowledge. Use separate instances to isolate
knowledge. A prior observation can explain a decision but cannot establish
current file contents, grant access or authorize publication.

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S10-A | - | DEV_BE | Web declaration | Validate and capture the STEP boolean. Preserve legacy resume when omitted. No network activation. | Delivered at `3e8d9d2` |
| S10-B | - | DEV_BE | SDK feasibility | Identify reusable Assistant mechanisms and boundaries requiring independent checks. | Delivered at `3e8d9d2` |
| S10-C | - | DEV_BE | Isolated SDK read | A scripted gateway observes separate roles, a single native read tool and a bounded follow-up. No ambient tools or production routing. | Delivered at `3e8d9d2` |
| S10-D1 | S10-C | DEV_BE | Ordinary task inputs | Supply file paths, not file contents. Preserve current read grants, worktree checks and evidence freshness. | Delivered at `6ad38cb` |
| S10-D2 | S10-C | DEV_BE | Ordinary task instructions | Separate stage instructions from assignment data on the OpenAI-compatible gateway without promoting user data. | Delivered at `6ad38cb` |
| S10-D3 | S10-D1, S10-D2 | DEV_BE | Invocation turn limits | Hold before another call after 32 follow-ups or three consecutive invalid choices. Only explicit Retry of this hold renews the allowance. | Delivered at `6325eb7` |
| S10-D4 | S10-D3 | DEV_BE | OpenAI Responses transport | Separate trusted instructions using the SDK developer role. Offer only the native artifact read on eligible requests. Prevent hidden follow-ups. | Delivered at `2574d07` |
| S10-D5 | S10-D3 | DEV_BE | Native read authorization | Check active grants and worktree before the read. Revalidate stored results, charge each turn and preserve limits. | Delivered at `2574d07` |
| S10-D6 | S10-D4, S10-D5, S10-E2 | DEV_BE | Native read recovery | Pause a continuation, reopen and explicitly resume. Check per-attempt charges, completed effects, output validation and branch selection. | Delivered at `2829f3b` |
| S10-D | S10-D6 | DEV_BE | Invocation runtime | Recheck each native call against current grants and worktree. Bound requests, corrections and costs. Verify cancellation, output schema, branching and restart without repeating effects. | Verified for native reads through `2829f3b` |
| S10-E1 | S10-D4, S10-D5 | DEV_BE | Completed task findings | Recall validated outcomes across task grants and executions without replaying raw inputs or inheriting permissions. Verify provenance on reopen. | Delivered at `f74cd0d` |
| S10-E2 | S10-E1 | DEV_BE | Ticket and repair continuity | Supply only the assigned STEP's findings. Keep nested inspections isolated and enforce current evidence and repair grants. | Delivered at `97cbe35` |
| S10-E3 | S10-D, S10-E2 | DEV_BE | Finding compaction | Keep the newest exact repeat per task without losing distinct decisions or changing bound replay. | Delivered at `0a7ae05` |
| S10-E | S10-E3 | DEV_BE | Continuity | Carry decisions through compaction, worktree changes and restart. Distinguish historical evidence from current state. Reject expired grants. | Verified for completed findings through `0a7ae05` |
| S10-F1 | S10-E | DEV_BE | Reasoning transport | Validate an optional variant against the selected model before inference. Preserve Default and native read checks. | Delivered at `75a1e03` |
| S10-F2 | S10-F1 | DEV_BE | Selection storage and dispatch | Isolate selections by execution and STEP. Keep in-flight accounting pinned and resolve the next eligible send after waits or reopen. | Delivered at `ebedbd4` |
| S10-F3 | S10-F2 | DEV_BE | Project client selection | Check manager authority, execution, target, prior selection and catalog. Reject stale writes and notify clients after saving. | Delivered at `2883683` |
| S10-F4 | S10-F3 | DEV_UI | Step Inspect controls | Show the effective selection, narrow by connection, select a model and reasoning level, and restore the workflow model. Protect read-only and stale views. | Delivered at `86993e3` |
| S10-F | S10-F4 | DEV_BE, DEV_UI | Step Inspect selection | Override connection, model and reasoning for one execution including resume. Pin in-flight requests. Use the override at the next dispatch and restore workflow defaults on new Execute. | Verified offline through `86993e3` |
| S10-G1 | S10-A, S10-E | DEV_BE | Isolated HTTPS transport | Verify public addresses at every hop, connect to the approved address with origin TLS identity and bound the response. No tool activation. | Delivered at `6641521` |
| S10-G2 | S10-G1 | DEV_BE | Outbound data checks | Accept free-form queries and independent public HTTPS URLs. Screen for recognizable credentials, including redirects before DNS. No tool activation. | Delivered at `9b88ab1` |
| S10-G3 | S10-G2 | DEV_BE | SDK search assessment | Identify a public query API independent of model inference. | Static review complete |
| S10-G4 | S10-G3 | DEV_BE | Provider assessment | Inspect built-in provider registration and accounting limits. | Static review complete |
| S10-G5 | S10-G4 | DEV_BE | Offline SDK search proof | Test fresh and disabled defaults, keyless requests, failover and cancellation using mocked fetch. No production settings or activation. | Delivered at `73ab5cd` |
| S10-G6 | S10-G5 | DEV_BE | Isolated keyless adapter | Restrict SDK selection to Tavily and TinyFish. Check each request independently, allow one switch after HTTP 429 and bound untrusted results. Use injected transport only. | Delivered at `61fa85e` |
| S10-G7 | S10-G6 | DEV_BE | Pinned search transport | Validate each keyless POST before DNS, connect to the approved address with origin TLS identity and reject redirects. Verify offline without activation. | Delivered at `b26c1a1` |
| S10-G8 | S10-G7 | DEV_BE | STEP consent storage | Detect eligible offline findings. Preserve approval for the logical STEP and keep a decline local to its execution, including Resume. Never override a disabled declaration. | Delivered at `ad3bbc9` |
| S10-G9 | S10-G8 | DEV_BE | Project client consent API | Read consent without exposing findings. Accept a pending decision only from the attached manager for the current execution and notify clients without dispatching work. | Delivered at `6a443fb` |
| S10-G10 | S10-G9 | DEV_UI | Step Inspect consent | Explain disclosure and decision scope. Allow explicit manager choices only for the displayed pending STEP. Protect read-only and stale views. | Delivered at `5a0c4bc` |
| S10-G11 | S10-G7 | DEV_BE | Private SDK search worker | Run one query in a private child. Validate each request in the server, authorize attempts separately and stop on cancellation or timeout. Verify with injected transport only. | Delivered at `01559e6` |
| S10-G12 | S10-G11 | DEV_BE | Web effect journal | Reserve each send once. Bind receipts to the request and scope. Prevent duplicate sends after reopen when an outcome is unknown or final. | Delivered at `114ee5a` |
| S10-G13 | S10-G12 | DEV_BE | Search and fetch effects | Reserve before DNS. Recheck permission before each send and before returning data. Verify cancellation, competition and replay offline. | Delivered at `535be11` |
| S10-G14 | S10-G13 | DEV_BE | SDK web proposals | Accept one unexecuted proposal only on explicit opt-in. Validate arguments and ordered tool history independently of artifact read grants. | Delivered at `7826c35` |
| S10-G15 | S10-G10, S10-G14 | DEV_BE | Ordinary STEP web continuations | Save proposals before effects. Recheck assignment and consent before sending or reusing results. Verify recovery and accounting with injected network operations. | Delivered at `7818b2d` |
| S10-G16 | S10-G15 | DEV_BE | SDK web proposals for repairs | Require explicit repair and web opt-in. Keep ticket data and web results separate from trusted instructions. Do not grant native artifact reads. | Delivered at `6382872` |
| S10-G17 | S10-G16 | DEV_BE | Repair web continuations | Check the current repair assignment, scoped plan, ticket, consent and checkout before sending or reusing results. Verify recovery with injected network operations. | Delivered at `2f316de` |
| S10-G18 | S10-G17 | DEV_BE | SDK web proposals for STEP ticket discussions | Require explicit opt-in for STEP replies and parent investigations. Keep discussion history separate from web calls and feedback. Exclude nested inspections and decision classification. | Delivered at `1bf617a` |
| S10-G19 | S10-G18 | DEV_BE | STEP ticket model dispatch | Recheck authority, selection and budget on every attempt. Preserve usage on rejection and return validated web proposals without executing them. | Delivered at `21b1a0b` |
| S10-G20 | S10-G19 | DEV_BE | Ticket web checkpoints | Save proposals on the active STEP discussion job. Rebuild ordered web history only from terminal receipts matching the current assignment, prompt and phase. | Delivered at `fc9642f` |
| S10-G21 | S10-G20 | DEV_BE | STEP ticket web continuations | Recheck authority for replies and parent investigations before sending, reusing results or publishing. Verify recovery with injected network operations and keep nested inspections isolated. | Delivered at `83f4143` |
| S10-G22 | S10-G21 | DEV_BE | Project server integration | Exercise ordinary STEP tasks, ticket discussions and repairs through the local server with injected network operations only. Check consent, result isolation, receipts and usage. | Delivered at `694f52a` |
| S10-G23 | S10-G22 | DEV_BE | Project server search | Verify exact keyless requests, HTTP 429 failover, receipts and model usage through the local project server without public network calls. | Delivered at `09c40d7` |
| S10-G24 | S10-G23 | DEV_BE | Linux daemon integration | Supply the guarded DNS and HTTPS dependencies at project startup only. Verify composition offline without changing the default, permissions or client contract. | Delivered at `dcbca77` |
| S10-G | S10-G24 | DEV_BE, DEV_UI | Web tools | Block web by default. Confirm once before enabling web with previously offline memory. Enforce public destinations including redirects and treat responses as data. | Linux composition verified offline; live behavior unverified |
| S10-H1 | S10-G24 | DEV_BE | Shared SDK tool contract | Separate STEP grants, trusted instructions, history and proposals from Responses-specific checks. Test the contract without broadening provider eligibility or changing Assistant behavior. | Delivered at `3f06897` |
| S10-H2a | S10-H1 | DEV_BE | ChatGPT subscription | Verify authentication routes, exact requests, tool proposals, ordered history and usage with isolated SDK workers. Enable only proven routes. | Delivered at `63df8a3` |
| S10-H2b | S10-H1 | DEV_BE | Anthropic API | Verify first-party Messages requests, proposal-only tools, history, stream integrity and usage categories with the installed SDK offline. | Delivered at `171a1e7` |
| S10-H2c | S10-H1 | DEV_BE | Compatible gateway | Offer authorized STEP tools over Chat Completions without extra settings. Keep requests without tools unchanged. Report unsupported tools without automatic fallback or retry. | Delivered at `7c3dfc6` |
| S10-H2d | S10-H1 | DEV_BE | Claude subscription | Use a simulated CLI to assess tool authority, replay and per-attempt usage through the external agent. Keep production behavior unchanged during assessment. | Assessment delivered at `6b89fea`; text-only |
| S10-H2 | S10-H2a, S10-H2b, S10-H2c, S10-H2d | DEV_BE | SDK adapters | Enable only verified tool paths. Preserve existing text inference and document unsupported effects. | Offline assessment complete; Claude subscription tools blocked |
| S10-H3 | S10-H2 | DEV_BE | Switching and recovery | Verify that switching connections or models preserves STEP identity and knowledge, isolates current permissions and charges each physical attempt to its actual selection. | Delivered at `2dac2a5` |
| S10-I1 | S10-H3 | DEV_BE, LEAD | SDK-first STEP proposals | Use the SDK proposal once across providers. Retain checks for evidence lost in decoding, accept inert ChatGPT metadata and distinguish invalid streams from unavailable connections. Verify recovery before repeating the isolated live read. | Delivered at `c09710f` |
| S10-I2 | S10-I1 | DEV_BE, LEAD | Manual STEP approval | Reproduce the publication failure offline, verify the Git dependency in the trial sandbox and cover manual approval through publication without weakening review or ref checks. | In progress |

## Multi-provider boundaries

Reuse the SDK mechanisms used by Assistant, not its agent session, shell,
permissions or tool list. Q3 owns the assignment, authorization, execution,
checkpoints and accounting. A model can propose an action but cannot execute
it or dispatch another turn independently. A provider's ability to call a
function does not grant permission to use hosted search. Keep search routing
and disclosure separate from model selection. Do not add workflow fields.

## First review

Review A and C together with the [audit findings](../verification/reviews/S10.md). The SDK can host a separate
agent and native tools. Assistant permissions are not STEP permissions.
Keep tool authorization in Q3. Do not assume an SDK HTTP hook covers external
provider processes, or that URL checks alone constrain the connected address.
Use isolated offline fixtures, not real logins or public network requests.
The production runtime and its current history rules stay in effect until
their replacements pass independent review.
