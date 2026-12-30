# AI integration

Use the OpenCode SDK for the agent loop, provider communication, model sessions,
streaming and tool calling. An internal plugin exposes Q3 operations. The server
retains authority over workflow transitions, permitted context, tool effects,
usage, budgets and recovery.

| Caller | Scope and authority |
| --- | --- |
| Assistant | Share one active conversation across project workbenches. Resolve user intent, target and authorization before dispatching a project operation. |
| STEP model | Supply current assignment inputs, scoped evidence and tools, and eligible same-STEP findings as a separate historical projection. Route questions and feedback through the appropriate ticket. |

Apply the same server checks to UI and plugin calls. Preserve the acting identity,
delegation and target revision. On a task-to-ticket transition, rebuild authorized
context and verify the actual outbound request. Reuse sessions only when the
[continuity rules](../../spec/llm.md#model-changes-and-session-continuity) permit it.

## Connections and accounting

Support API keys, ChatGPT subscriptions and Claude subscriptions. Keep authentication
material out of project configuration, prompts, logs and evidence. Expose connection
status and recovery actions to Settings. Verify each live path separately, including
any local provider runtime it requires.

Open an embedded SDK host lazily for each user connection. Coalesce concurrent
opens of the same connection. Keep separate hosts and private credential databases
for different IDs or provider destinations. Never route a request by activating a
credential on a host used by a different account. Release idle hosts once calls
finish. Wait for the selected integration method to appear before attempting
authentication. Use the SDK catalog for available models and their metadata.

A connection's credential database holds logins only. STEP, Group Chat and
delegated requests are one-shot: their SDK session lives in a database in the
worker's temporary directory with a stand-in login, and the real credential is
added to each outgoing request.

Track usage per model attempt, including retries. Persist the owning execution or
Assistant budget and the project session. A delegated Assistant decision counts
toward the Assistant budget. Counting it in the session summary must not charge
the execution a second time.

Apply [usage and cost](../../spec/llm.md#usage-and-cost) consistently. Use a reported
charge when supplied. Otherwise estimate from token categories at the applicable
API rates, including reference API prices for subscriptions. Count cached inputs once.
Store rates and currency with the estimate. Mark missing prices or usage as unknown
and disclose incomplete totals. Keep provider quotas separate from Q3 spending limits.

Check the applicable budget before dispatch. Hold covered calls at the threshold,
account for in-flight usage as it arrives and allow unrelated eligible work to proceed.
Verify that the integration can observe attempts and enforce holds before declaring
a connection supported. Record gaps explicitly in acceptance evidence.

## Subscription sign-in

On Linux or WSL 2 with native Bun dependencies, run
`bun scripts/sign-in.ts chatgpt personal` or
`bun scripts/sign-in.ts claude work`. The last argument names the user
connection. The helper uses an ephemeral project and the real socket API.
A new connection remains in user settings if login is cancelled. No project
credentials are written. The helper does not connect the fixture TUI.

In Settings, ChatGPT offers two SDK browser methods and a legacy device
method. Browser callbacks require access to the SDK loopback listener.
For SSH or headless use, select device code and enter the displayed code on
the provider page on another device. All three use automatic SDK completion.
Only the manager receives the private prompt through authenticate or
reconnect. Keep it out of lists, events and logs. Poll the
[matching attempt](api.md) even after its prompt arrives. The worker expires
after five minutes. The SDK handles OAuth state and credential storage.

Listing saved connections does not open an SDK host. When Settings first
requests models for a saved ChatGPT connection, the server waits for a
noninteractive lookup of its private SDK store and local catalog. Concurrent
lookups share the result. A subsequent connection list reflects a usable
catalog, but does not verify live provider access. Missing credentials,
unusable catalogs and failed probes do not mark the connection connected.
This lookup starts neither browser sign-in nor inference, and it does not
resume held turns. Explicit authentication and reconnect still manage sign-in
and recovery.

OpenCode loads its optional Claude Agent SDK peer for the Claude Agent provider.
Keep the runtime dependency pinned to the version declared by @opencode/core.
Build the standalone application with `bun run build`, which bundles its
Linux server without externalizing that peer. Q3 Studio calls OpenCode only.
A successful build verifies dependency resolution, not sign-in or inference.

Claude Agent uses the external Claude Code login. Install Claude Code on
the server and launcher PATH. For separate login, the launcher temporarily
returns the foreground terminal to `claude auth login` with the connection's
isolated HOME and CLAUDE_CONFIG_DIR. The SDK external marker is not a login.
The existing-login option points Claude Code at the server user's default
`.claude` profile while keeping Q3 SDK storage separate. Claude Code may
write its own session history there. Changes to that profile outside Q3
can invalidate access. Do not copy credentials, log out or remove the
shared profile. Require a verified first-party subscription at discovery
and dispatch. The SDK must report usable models before the connection is ready.
No gateway URL is needed. Custom endpoints and environment keys remain
unavailable in this adapter.

The worker checks `claude auth status --json` in a restricted environment.
It requires a logged-in `claude.ai` account on `firstParty`, no API key
source, a Pro, Max, Team or Enterprise subscription and enough identity
information to distinguish the account and organization. An unsupported
status format fails closed. Keep raw status and diagnostics out of the
client and logs. This check does not lock the profile against changes by
another process between verification and a request.

Verify both providers' live sign-in and requests in the final live checks. Offline
tests cover the SDK browser prompt, cancellation, manager access and adapter
responses. They do not establish provider access or inference.

## Single-request inference through OpenCode

The one-shot model worker accepts an optional internal reasoning variant per
request. Omission keeps the SDK default. An explicit choice must be advertised
as a reasoning variant for the exact selected model on a supported native
connection. Custom destinations and non-reasoning overlays are rejected before
inference. Pass the choice in the SDK model reference, not in the prompt.

Store the internal STEP override in project SQLite by execution ID and qualified
STEP ID, separate from the captured execution record and invocation checkpoints.
Store only the full connection/model reference and nullable reasoning variant.
Clearing the override deletes its row. It changes no workflow definition or
scheduler eligibility. Assistant and its delegated decisions do not read this table.

Read the override for each eligible physical send, including retries after their
waits and each phase of a STEP ticket investigation. Pin usage and provider errors
to that attempt's connection and model. Keep the earlier selection for legacy
checkpoints that never used an override, and preserve the captured default for
reset after an override. Keep the same STEP session and replay only Q3-validated
history; a new selection does not carry provider-specific continuation state.

Reuse the project-local STEP session identity for ordinary built-in LLM tasks.
At successful invocation completion, persist a bound final finding in the same
checkpoint transaction as the completed invocation and any branch choice.
Do not use older unbound responses as findings. Scan at most 32 recent candidates.
Validate provenance and screen responses before projecting up to eight findings
with at most 4 KiB of response text each. For an exact repeat within a task ID,
keep its newest validated provenance, including origin HEAD. Fill available slots
with older distinct findings from the same window. Do not merge different tasks
or responses, summarize, or change stored history. Do not reconstruct findings by
reading files or replaying tools. Assigned STEP discussion replies, parent report
investigations, and authorized LLM repair tasks can receive this projection for
their acting STEP.
Ticket and repair outputs are not sources of ordinary findings.

`historical_findings` is assignment data, never a provider instruction or
tool grant. Bind it to the scope receipt so a resumed exchange cannot silently
change the memory it depended on. Keep the scoped evidence and evidence-open
checks separate; do not repeat a new final response as raw model evidence.
Bind the repair projection before the first dispatch or hold. On retry or reopen,
rebuild bound ordinary and repair projections from verified sources. Use the
uncompacted projection only when it reproduces an existing binding exactly.
Stop if neither projection matches; keep ordinary lineage and authorization
checks unchanged.
Existing repair checkpoints without a binding do not gain findings on retry,
including when they have no saved reply.
In discussion, use the triggering message's timestamp as the cutoff and reuse
the projection when the parent resumes after inspection in the same pass.
The read-only child, Assistant, and user-answer classifier do not receive it.
Findings are private model context, not published messages or attachments.

Delegated decisions and STEP requests outside the native STEP route carry no
SDK tools. A returned tool call fails the request before the SDK can execute it
or follow up. The offline transport checks this.

For tool-less ordinary STEP invocations on the OpenAI-compatible Chat Completions
adapter, the server marks the request internally. The SDK sends the stage's
`assignment.system_prompt` as the sole system message and the remaining
assignment JSON as one user message. The outbound check requires those exact
messages and denies ambient tools, context and continuation. Task instructions,
skills, file data, evidence and authorized ticket feedback stay in the user
message. Checkpoints and injected model senders still see the complete logical
prompt.

On a supported first-party Responses route, an ordinary STEP request with the
internal native-read opt-in, a tool-capable model and nonempty read grants exposes
`q3_read_artifact`. The same adapter can independently accept an internal
native-web opt-in to expose `q3_web_search(query)` and `q3_web_fetch(url)`.
The web definitions accept exactly one string argument each. They are local,
unimplemented function definitions, not provider-hosted search or fetch. The
web opt-in works without read grants and never adds artifact-read authority.
The same wire accepts an explicitly marked repair request with the native-web
opt-in on the same eligible models. It accepts invocation-shaped repair prompts
without a ticket ID and proposal repair prompts with `kind: "ticket"` and a
nonempty `assignment.ticket_id`. An ordinary request cannot use a ticket shape
on this wire. Repair never exposes native reads, even with declared read grants;
a competing native-read opt-in or native-read history fails validation.
An internally marked `ticket-step` request can use the same web-only wire with
the native-web opt-in. It accepts assigned STEP discussion replies and parent
investigations, including after inspection, but not answer classification or
the nested inspection task. It checks the STEP session, discussion actor and
reply target, and the ticket ID in the corresponding reply or parent shape.
The Linux daemon can enable native web only through the dispatch gates below.

The SDK encodes only the trusted `assignment.system_prompt` as a `developer`
message for an invocation or repair, including when it is empty. For an opted-in
ticket reply or parent investigation it encodes only the top-level
Q3-generated `instructions` in that role. On the legacy Codex route the
outbound gate moves that exact message to top-level `instructions` after
checking the SDK body. It does not copy data into instructions. The SDK worker
returns the typed ID and arguments of one unexecuted native call. It does not read files,
search, or fetch. A web proposal is validated with the same argument policy
as the private web runner; this is not authority to send. Only a separate
authorized and metered Q3 request can continue. It converts validated
call/feedback pairs from logical history to ordered Responses function call and
output items, with no duplicate copies in the user JSON. When web is opted in,
those pairs may mix the declared tools; IDs must be unique across both kinds
of history and feedback is limited to 256 KiB per output. Repair history supports
only web pairs. Ticket requests use a separate top-level `web_history` array of
web pairs, stripped from user JSON. Discussion history is preserved as user data,
even when it resembles a tool pair. Results and errors are tool output strings,
never messages in the developer role. Nested instructions, ticket and assignment
data, inspection results, repair decisions, and findings remain user data. The SDK
does not replay provider response IDs, encrypted reasoning, or other continuation
state.

The transport checks the complete Responses payload before dispatch, including
reasoning settings for an explicit variant. It disables parallel calls and
blocks automatic continuation. Undeclared, multiple, namespaced or malformed
calls fail without a second dispatch and retain reported usage. The typed call,
raw argument string, streamed call identity and terminal response must agree.
A completed response cannot contain both a message and a call. The read-only
route still discards provisional streamed text for a native read; the web-enabled
route rejects a proposal mixed with streamed text. Task data and tool results
never supply instructions or grants.

JSON fields alone cannot select a native route. Without native-tool eligibility,
OpenAI and ChatGPT Responses and Anthropic Messages retain the logical user
prompt and offer no SDK tools. Custom bases for the first-party API adapters
and the external Claude Agent adapter do not use those native STEP routes;
the external adapter does not use the HTTP hook.
Repair and ticket discussion without the explicit opt-in, nested inspection,
delegated requests and Assistant chat do not use native STEP roles or tools.
The internal ticket dispatcher shares selection, retries, budget checks and
per-attempt accounting with text-only dispatch. It requires explicit STEP
discussion attribution (`discussion:<id>`) and a trusted synchronous predicate
that verifies the current assignment and exact prompt before each send and
before returning the result. It returns text or one validated, unexecuted web
proposal. Proposals cannot contain final or streamed text, request a native read,
or reuse an ID from `web_history`. Rejected or cancelled replies retain reported
usage. Text-only dispatch rejects unsolicited native calls. The ticket dispatcher
does not write discussion checkpoints; the authorized STEP discussion runner
owns them.
The roles and wire checks are exercised with the installed SDK and scripted
offline transports, not with live providers.

Assistant chat instead runs on the [agent host](backend/assistant.md): a worker
per connection with a persistent SDK session per conversation, the SDK's working
tools and Q3 operations as typed tools. The server decides every permission,
runs the operations, and meters each model call before it is sent. Provider and
subscription behavior still need live verification.

### Shared STEP proposal contract and adapter seams

[`step-tools.ts`](../../src/server/runtime/opencode/step-tools.ts) selects
proposal definitions using the internal request kind and opt-ins, separates
trusted instructions from user data, and projects checked history into ordered
SDK assistant-call and tool-result messages. The SDK's `session.tool.called`
event is the only source of a proposal. One shared check compares its name,
ID and input bytes with the raw wire evidence, decodes the argument string
once to compare it with the typed input, and checks the selected tools,
allowed arguments and prior call IDs. The Responses, Messages and compatible
gateway observers return only wire evidence, not parsed arguments or a
second proposal. Registration removes the SDK's ambient tools, disables
Code Mode for the registered definitions and rejects execution. It grants no authority to
perform an effect or reuse a result. [`step-wire.ts`](../../src/server/runtime/opencode/step-wire.ts)
still owns the exact first-party Responses body, options, reasoning variant
encoding and raw response checks. The installed SDK and scripted transports
exercise the API-key and supported ChatGPT routes offline.

The [project-server recovery test](../../tests/integration/model-runtime.test.ts)
uses a real local socket, SQLite and a disposable Git checkout with injected
model sends. A manager changes the connection, model and reasoning while an
attempt is in flight, then pauses, reopens and explicitly resumes. The logical
STEP retains the completed finding and checked current history without inheriting
the earlier task's read grant or rerunning completed effects. The interrupted
attempt remains billed to its original selection; the resumed attempt records
usage against the new connection and model.

Separately, the [isolated SDK suite](../../tests/integration/opencode-model.test.ts)
passes an actual returned Anthropic Messages read proposal into checked fixture
history on the compatible gateway adapter. Intercepted HTTP checks the exact
call ID, arguments and result in ordered assistant and tool messages, separate
from the system and user messages. Each adapter uses its own synthetic credential
and only the authorized tool; neither sends a follow-up on its own. An ID that
cannot survive gateway encoding unchanged fails before sending. These checks do
not join the SDK handoff to live project execution or verify provider acceptance,
sign-in, public network access, external CLI behavior or installation.

The one-shot worker can reuse the Assistant's mechanisms for provider selection,
model catalogs, credential sources, plugin registration, context and HTTP
hooks. It must not reuse Assistant's session history, permissions, effect
executor, compaction or multi-turn loop. Keep one Q3-authorized physical model
send per attempt, with no SDK retry or follow-up outside the worker's gates.
A validated proposal comes back to Q3 for checkpointing, reauthorization and
effects before a new, separately budgeted dispatch. Tool support in a catalog
is necessary, not proof of those boundaries.

| Connection | Installed SDK path and next offline proof |
| --- | --- |
| OpenAI API, first-party Responses | Existing production route. Keep the body and raw SSE/typed-event cross-check, including reported usage on rejection. Custom bases stay excluded. |
| ChatGPT OAuth | The isolated SDK 2.5.1 model worker exercises token sharing at `https://api.openai.com/v1/responses` and each account-bound legacy method at `https://chatgpt.com/backend-api/codex/responses`. These routes have separate URL and payload checks from API-key inference, including omission of the output token limit. Token sharing keeps the exact developer message; legacy Codex uses top-level instructions and does not advertise remote compaction. Without the legacy account binding the route remains text-only. |
| Anthropic API | SDK 2.5.1 uses `POST https://api.anthropic.com/v1/messages?beta=true`. The native route is limited to tool-capable `claude-sonnet-4-6` on a first-party API-key connection without a custom base. Other models and destinations remain text-only. |
| OpenAI-compatible gateway | Uses the shared STEP proposal contract over Chat Completions on the selected connection, without additional settings. The worker offers only the tools selected by the trusted STEP gates, without trying to detect live tool capability. The synthetic SDK catalog flag is not evidence that any gateway or model accepts tools. Assistant and tool-less requests keep their own behavior. |
| External Claude Agent subscription | Keep existing text inference only. The installed bridge flattens structured STEP context, can continue after a denied tool, and does not expose a gate or accounting for each physical model send. See [External Claude Agent](#external-claude-agent). |

For native ChatGPT, the worker selects the route from the SDK stand-in login.
Before transport it checks the exact endpoint and SDK account header, and
rechecks the active login identity and method before replacing the stand-in
bearer credential. The [offline worker suite](../../tests/integration/agent-worker-login.test.ts)
uses synthetic OAuth logins and fake fetch. It checks each method separately,
including refresh routing, tool definitions and proposals, replay, malformed
responses, usage on rejection and no second send. It does not establish live
sign-in, endpoint availability or provider acceptance.

On the native ChatGPT OAuth wire only, accept `response.metadata` before
completion as inert. It must be a bounded JSON object with unique keys
and a nonnegative integer sequence number. Its opaque fields do not
contribute to usage or charges, output, proposals or completion. The SDK
and raw response must still agree; unknown and hosted events remain rejected.
A native ChatGPT protocol rejection after successful HTTP preserves reported
usage and returns a fixed diagnostic through the existing manual Retry
hold, without scheduling, reconnecting or changing selection. HTTP auth,
quota and rate-limit rejections retain their own handling. An upstream
response body read error is an interruption even after successful HTTP;
a clean end without a required terminal event is a protocol rejection.

[`step-anthropic.ts`](../../src/server/runtime/opencode/step-anthropic.ts)
checks the complete Anthropic Messages body before sending it. Only the trusted
stage or discussion instructions go in top-level `system`. The adapter
validates local `tools` with `input_schema`, the selected adaptive reasoning
settings, SDK cache markers and ordered assistant `tool_use` and user `tool_result`
pairs with unchanged IDs. Ordinary STEP can propose a read, search or fetch
when opted in; repairs and ticket discussions can propose search or fetch only.
The worker disables parallel tool use and requires a single closed tool block
to agree with the SDK's unexecuted typed proposal. Mixed text and tool blocks,
hosted blocks and unsupported stopping sequences are rejected. Q3 does not
replay provider thinking or use SDK execution or continuation.

The isolated [model worker tests](../../tests/integration/opencode-model.test.ts)
use a synthetic API key and fake HTTP. They check reported usage on both
accepted and rejected responses, treating Anthropic non-cached input, cache
reads and cache writes as separate categories. Usage updates retain reported
zeros and cannot override the first terminal's counts. These checks do not
establish live provider acceptance, including reasoning with replayed tool
results.

The [compatible gateway adapter](../../src/server/runtime/opencode/step-gateway.ts)
checks the complete SDK request and the configured endpoint before replacing
the synthetic model ID and stand-in login with the exact model ID and API
key for that connection. It preserves the SDK's output token limit when
present and the connection's `stream_usage` setting. The trusted
prefix goes in the sole `system` message. Assignment and ticket data stay in
the `user` message, and checked history replays as ordered assistant
`tool_calls` and `tool` messages. Ordinary requests may offer artifact reads
and web proposals; repairs and STEP ticket requests may offer web proposals
only. The adapter denies SDK tool execution before handlers run and permits
no second physical send, SDK retry or continuation. An explicit unsupported-tool
diagnosis in an HTTP 400 or 422 response holds for selection of a model that
supports tool calling. The fixed reason does not contain provider text. This
hold does not retry or fall back to a text-only request or another model.
Unrecognized rejections retain their ordinary error handling.

The adapter cross-checks the SDK's typed proposal against the raw call ID,
index, name, argument fragments, `finish_reason` and `[DONE]`. It rejects
multiple, mixed, malformed or hosted output, including extra data after
`[DONE]`, and preserves reported usage and charges on rejection. Call IDs longer
than 40 characters are rejected because this SDK adapter truncates them during
history encoding. The offline model suite checks `stream_usage` on and off,
including unrequested reported charges, reported zero and missing usage. It
intercepts the production inference entry point with synthetic credentials.
It does not establish acceptance by a real gateway or model, or exercise live
or packaged project dispatch on that wire.

For HTTP adapters the seam is the one-shot worker's outbound `http.request`
body check and the shared agreement check at the SDK step boundary. Raw
observers retain only checks for evidence the installed SDK may lose:
duplicate keys, unsupported or hosted output, contradictory or implicitly
closed tool blocks, terminal ordering, trailing delivered data and reported
metering. The gateway observer reads a bounded body through `[DONE]` and the
trailing data because the SDK may stop pulling early. Unlike Assistant's
persistent SDK agent loop, STEP does not run SDK tools or let the SDK start
its own follow-up. The project runtime checkpoints and authorizes each
effect and subsequent send. Offline adapter tests do not establish live
provider support.

Native STEP calls are local function **proposals**, not hosted web search.
Hosted tools can run on the provider side of a model call without Q3 seeing a
pre-send effect to authorize. Do not expose them, the Assistant's search tool
or the SDK's built-in search/fetch through the STEP model adapter. The private
STEP search worker below is a separate, Q3-gated effect path, not a capability
of the selected model connection.

### External Claude Agent

Keep Claude subscription STEP inference text-only and leave Assistant unchanged.
The [Linux bridge fixture](../../tests/integration/agent-worker-login.test.ts)
uses the installed OpenCode SDK 2.5.1 and Anthropic Agent SDK with a scripted
Claude CLI executable, a private home and a synthetic isolated profile. It
observes CLI arguments, JSON lines and SDK events. It does not run real Claude
Code, sign in, install anything or send provider requests.

- **Current text route.** The production model worker sends the original JSON as
  one CLI user message, with no MCP server even when STEP opts into native tools.
  It passes the private profile to the child and rejects a changed synthetic
  account before another prompt. An in-flight abort reaches the fake CLI as an
  interrupt and the worker returns `interrupted`. This verifies local path and
  identity checks and cancellation signaling, not the account used by a physical
  send, remote cancellation or charges.
- **Trusted instructions and replay.** A test-only SDK session applies the
  shared STEP projection. At the CLI boundary, the trusted instruction is a
  `<system-update>` text block inside a user message, not part of the CLI's
  initialized system prompt. Checked assistant calls and tool results become
  tagged text in a conversation checkpoint in that same user message. Their IDs
  and order remain visible but the roles do not. Untrusted assignment and result
  text can contain look-alike tags. The installed primary adapter builds the CLI
  system prompt from its preset and bridge-specific options, not the shared STEP
  message projection; changing that prompt alone would not fix structured replay.
- **Registration and denial.** The candidate advertises only the selected
  artifact-read schema through the SDK MCP server. The launch requests no
  built-in tools or settings sources, strict MCP config and `dontAsk` with the
  OpenCode MCP namespace allowed. The fake CLI's unbound MCP call is rejected,
  but the bridge's `PreToolUse` callback for the correlated call acknowledges it
  without denying it. The Q3 `execute.before` hook throws before the handler.
  Despite the denial, the SDK requests another context and starts a second CLI
  exchange before the Q3 caller submits any follow-up. The fixture terminates
  that second exchange with text. Neither exchange hits `http.request` or the SDK
  retry hook. This is SDK continuation, not evidence of a physical CLI retry.
  The flags and callbacks do not establish OS isolation or rule out hosted tools.
- **Limits and accounting.** The bridge launches a normal persistent CLI session
  without a max-turn or budget argument. The installed source implements parked
  MCP calls and CLI session resume and does not set a CLI `maxTurns` for this
  path. An SDK no-retry hook is not a limit on requests made inside Claude Code.
  In the text fixture, a single CLI exchange emits two synthetic assistant
  messages; Q3 receives the last message's input/cache counts, summed output
  counts and no CLI result cost. Those are logical exchange counters. A process,
  user message, assistant message or CLI turn count is not a physical send count.

Do not activate native STEP tools on this route. A future bridge would have to
preserve separately typed instructions and stateless call/result history, give
Q3 control before every physical send and before any tool effect, and expose
usage and account binding for each actual attempt, including cancellation and
failure. Neither a local MCP denial nor a CLI turn-limit flag can replace that
boundary. The first-party Anthropic Messages route remains separate.

## Isolated STEP web transport

The [STEP web declaration](../../spec/step.md#agent-web-access-declaration)
does not activate tools on its own. Do not use the SDK's built-in fetch for
STEP access: its permission check does not establish which address the socket
connects to.
The isolated server transport is not used by the Assistant. The project
server accepts optional trusted in-process DNS and send dependencies and
passes them only to built-in STEP model dispatch (ordinary tasks and repairs)
and STEP discussion dispatch (assigned replies and parent investigations).
Only the Linux project daemon supplies the production resolver (`resolveHost`)
and `node:https` request function. Startup loads their references without
invoking them; worker entry points do not do this composition. Other platforms
and direct `serveProject` calls without explicit injection stay offline for
STEP web operations. There is no IPC, client, settings or environment switch
for supplying these dependencies. Each dispatch path still enforces the
captured declaration, current assignment, consent for offline memory and the
outbound checks below. A public destination is not authorization to send project
data.

The internal consent gate re-reads the captured execution definition. Only an
explicit `true` can proceed to consent checks. Project SQLite schema 21 stores
an explicit allow for the logical STEP session or an offline decision scoped to
the execution and STEP session. A decline takes precedence for its execution.
The trusted decision entry point checks that confirmation is still pending for
the exact current execution and STEP in the same transaction as the write.
It does not expose finding contents, grant tools, or schedule work.

Detect offline memory from validated ordinary findings in the existing bounded
candidate window, not from session existence. Findings without a web-eligibility
marker include findings from before the Linux daemon supported web access, even
when web was declared. At admission, mark findings from web-eligible work so
they do not create a confirmation requirement for a fresh agent's next task.
This records gate eligibility, not use of a web tool or permanent approval.
The marker is bound to the stored finding and is not part of the projected
model context.

The isolated policy accepts exactly `{ "query": "…" }` for search and
`{ "url": "…" }` for fetch. Search validates nonempty text up to 4 KiB without
calling a provider. Fetch accepts a public HTTPS URL up to 8,192 characters
whether or not it came from search. No topic or domain catalog is used.
Proposals cannot supply headers or a body. Before DNS, screen the initial URL
and each redirect for recognizable credentials and private key material,
including percent-encoded components. Screening does not rewrite the outbound
values. Redirects still pass the same public HTTPS checks as the first hop.

Instruct the agent to use web access for public technical research only and
never send project content, file paths, tickets, memory or credentials. Do not
attach project context or prompt history to either operation. There is no
per-query approval. Credential screening is heuristic: it can reject some
benign text and cannot detect every secret or determine whether free text
reveals private project details. A search service sees the exact query; HTTP
429 failover may disclose it to the other service, and either may retain it.
A fetch destination sees the requested URL. The policy does not activate tools.

The transport takes an HTTPS URL, sends GET on port 443 with fixed headers
and no body, credentials, cookies or proxy, and authorizes each redirect from
scratch. It rejects an entire DNS answer if any address is nonpublic or
special-use. It connects to one approved numeric address with a fresh agent,
using the original host for the HTTP Host header and TLS identity. DNS names
also supply SNI. No connection is carried from one authorization to the next.

The call allows up to three redirects, ten seconds including DNS and
256 KiB of streamed response data. It only returns successful UTF-8 HTML,
plain text or Markdown with identity encoding. The returned text is untrusted
data, not rendered markup, instructions, evidence or a tool grant. Offline
fixtures exercise this boundary without public requests or provider calls.
The loopback HTTPS test uses the installed OpenSSL to create a disposable
certificate in a private temporary directory. Only fixture requests trust it.

### Embedded SDK search assessment

The [offline SDK search suite](../../tests/integration/opencode-search.test.ts)
exercises the installed `@opencode/sdk` 2.5.1 public API on Linux. It uses an
isolated child with a private working directory, home and state, an allowlisted
environment and an in-memory database. Project and Claude discovery are disabled;
the fixture refuses to run with machine OpenCode configuration present. It loads
no external plugins or credentials, disables local model discovery probes, and
replaces outbound fetch. It uses no public DNS, sockets, user data, model
inference or live services.

On a fresh host, `websearch.providers({ location })` lists Exa, Firecrawl,
Parallel, Tavily and TinyFish after initialization. This is a registration list,
not a default or an availability check. `websearch.query({ location, query })`
rejects with `InvalidRequestError`, kind `websearch_provider_required`, field
`providerID` and message “Web search provider is required,” without prompting or
calling fetch. A disabled default instead rejects with `websearch_disabled` and
“Web search is disabled.” An explicit provider ID bypasses that default, so
disabling the SDK default does not enforce Q3's STEP grant.

With the SDK default explicitly set to `random` and only Tavily and TinyFish
eligible in the fixture, a query with no ID uses one provider, then sends the
same query to the other after the first returns a simulated HTTP 429. Either
initial pick is allowed; the fallback is unambiguous. An explicit ID makes
only one attempt under the same simulated failure, even with the default set
to `random`. These are embedded API observations, not claims about CLI
selection prompts, saved preferences, credentials, or defaults in another
process or version.

Without credentials, Tavily sends a JSON POST to `https://api.tavily.com/search`
with `X-Tavily-Access-Mode: keyless` and `X-Client-Name: opencode2`. TinyFish sends a
JSON-RPC `tools/call` POST to `https://agent.tinyfish.ai/mcp` with
`X-TinyFish-Access-Mode: keyless` and no MCP initialization or session header.
Neither carries authentication, cookies, project context or model/session
inputs. Alongside protocol fields, the SDK sends its `User-Agent` and trace
headers (`b3`, `traceparent`). The synthetic responses return a provider ID
and normalized results, not usage or charges.

An in-flight caller abort rejects the public SDK call with the caller's reason
and aborts both the SDK fetch signal and the derived request signal. The suite
observes both abort events before releasing the mock or closing the host. A
separate test-only fetch boundary combines the original caller signal with the
SDK fetch signal. It rejects before forwarding when the caller is already
cancelled, and interrupts the mock when cancelled in flight, without another
attempt or fallback for the explicit ID. Neither test proves that a remote
service stops processing or does not charge.

The SDK requests permit fetch's default redirect handling. The mocks do not
follow redirects, resolve addresses, or verify real egress. A provider may log
queries and metadata, and automatic failover discloses the query to another
provider. Keyless wire behavior establishes neither live availability nor free
quota, billing, privacy terms or budget enforcement. Before any activation,
Q3 must independently enforce the STEP grant, consent and outbound data policy,
control destinations and redirects, bound each attempt and enforce cancellation
and accounting at its own transport boundary. This assessment adds no settings,
provider activation or production search path.

### Isolated keyless search adapter

The server has an internal adapter for a dedicated STEP search worker. It
does not register any tool or change inference, Assistant or settings.
The Linux worker starts in a fresh private scratch home and working directory
with an allowlisted environment. It refuses machine OpenCode configuration.
The SDK uses an in-memory database, no project or Claude discovery, and a
fetch boundary with no default network. The parent validates the G2 search
proposal and passes only the exact query by private IPC. It does not pass a
connection, provider, credential, or project location. The worker does not
start an agent or model session.

The adapter requires the exact Tavily and TinyFish catalog, then calls
`websearch.query` without a provider ID. It checks the SDK method, endpoint,
keyless headers and protocol body against the exact validated query. It
builds a new POST for an injected transport: no SDK trace, user agent,
credentials, cookies, or session fields cross that boundary. The transport
must pin public HTTPS as above and reject redirects. Each outbound attempt
requires a fresh server authorization and accounting decision from the
injected gate. Each endpoint can be sent to once per query; only an HTTP
429 permits an attempt at the other provider. This sends the same query
to a second service, which may retain it independently.

One ten-second deadline covers the query, including authorization, both
sends and reads. The adapter bounds each successful identity-encoded JSON
response to 128 KiB as it reads it and rejects unsupported response formats
including streaming event payloads. It returns at most eight results with
bounded plain strings and optional inert HTTPS URL text. Results cannot
authorize, fetch or execute anything. Errors do not return provider
messages. The [offline suite](../../tests/integration/opencode-search.test.ts)
injects transport and accounting; it does not exercise real POST egress,
provider quota or terms, production grants, or durable accounting.

### Pinned keyless POST transport and worker relay

A separate server transport implements the adapter's injection contract.
The private worker host requires trusted transport injection and is called only
by the gated STEP web effect runner. Before DNS the pinned transport checks
the exact Tavily or TinyFish request, rechecks the G2 query policy, and rebuilds
the endpoint, headers and JSON body. It uses the same public-address pin and
TLS origin checks as GET. POST sends only the keyless protocol and HTTP
framing headers, with no proxy, credentials, redirects or reusable connection.

The transport closes each attempt after reading at most 128 KiB of identity
UTF-8 JSON. A 429 returns status only, without waiting for its body; all
redirects and other non-success statuses are rejected. Cancellation and a
ten-second per-attempt ceiling cover DNS, the request and the body. The
adapter's query-wide deadline still applies. The
[offline HTTPS suite](../../tests/integration/step-web.test.ts) reroutes a
synthetic public pin to loopback TLS with fixture-only trust. It does not
contact either provider or verify availability, privacy, quota or accounting.

The parent rebuilds each canonical POST against the original query and
rechecks provider order before consulting the asynchronous authorization and
accounting callback. Denial, cancellation or loss of the worker stops the
relay. Only a transport response with HTTP 429 allows a second provider. IPC
relays bounded JSON or status alone for 429, never transport errors or SDK
headers. The parent enforces the query-wide deadline, discards late responses,
reaps the single-use worker and removes its scratch directory. The
[worker suite](../../tests/integration/step-search-worker.test.ts) runs the
installed SDK in a real child with injected server transport. It does not
exercise production grants, durable accounting, a compiled executable or
live network. The process separation limits supplied data and SDK access
paths; it is not an OS sandbox.

### STEP web effect journal

Project SQLite schema 22 adds a private effect journal separate from model
usage, model checkpoints and command tool records. For an invocation and model
request pair, the first binding fixes the exact STEP run, call ID, operation
kind, argument digest and scope digest. The trusted runtime supplies
digests for the exact arguments and current assignment, revision and lineage.
The journal checks equality; it does not validate those grants or authorize
sending or replay. It stores no query, URL, redirect target, credentials or
diagnostic error text as attempt metadata.

The runtime must commit each physical send reservation in SQLite before dispatch. Only
the writer that acquires a reservation gets its settlement token. A second
search send requires a recorded HTTP 429 and the other provider; fetch allows
only the initial send and up to three subsequent hops, each requiring a
recorded redirect. Reopening a pending reservation leaves its outcome unknown
and blocks further sends for that binding. A settled redirect is not sufficient
to reconstruct its destination. The caller must independently validate and
authorize each send and decide whether continuation is possible.

Successful and failed settlements record terminal feedback atomically with the
attempt. The caller may also close without sending, or stop after a known
intermediate outcome. Terminal feedback can be read only with the same binding:
a bounded, inert result string (at most 256 KiB of UTF-8) or a fixed error
code. Only safe projected results belong here, not headers or raw errors.
Terminal receipts cannot be overwritten or used for more attempts. This store
does not dispatch work, reissue sends, change model accounting or activate
web tools. The [journal tests](../../tests/integration/step-web-store.test.ts)
use real isolated SQLite databases without a project server or live network.

### Private STEP web effect runner

The internal runner connects the private SDK child and pinned HTTPS transports
to the journal. The assignment gate supplies exact invocation, request, STEP run
and call IDs, the current scope digest, a cancellation signal and a synchronous
predicate that rechecks current authority for that binding. The runner validates and
hashes the exact proposed query or URL before any asynchronous work. It requires
explicit DNS and socket dependencies and does not attach project context.

For each provider or hop it checks authority before resolution and commits a
reservation outside any ambient transaction. After resolving or validating a
literal public address, ordinary STEP dispatch verifies the managed checkout's
registration and HEAD before each send, including redirects and provider fallback.
The transport then rechecks cancellation, deadline and synchronous authority
immediately before sending. A reservation may remain even if DNS
or cancellation prevented a send. Only the live reservation owner can continue
after an actual 429 or redirect, once that intermediate outcome is recorded.
A competing invocation of the runner or a reentry after interruption cannot
continue a pending or intermediate receipt. Reentry may return terminal feedback
only under the same exact binding and fresh authority. Results are bounded
inert text or projected search fields; failures use fixed codes, not network
diagnostics.

The [runner suite](../../tests/integration/step-web-effects.test.ts) uses
temporary SQLite, the real SDK child and injected DNS and socket responses.
It checks commitment, revocation, cancellation, competition and reopen without
project server dispatch, public DNS, credentials or live provider calls.

### Ordinary STEP web continuations

The ordinary built-in invocation enables native web proposals only when its
internal context explicitly carries trusted DNS and send dependencies, the
managed checkout and assignment are current, and the consent gate returns
allowed. This is independent of artifact reads. Missing dependencies, pending
confirmation and an offline decision leave the flag off. Nested inspection
and Assistant requests do not opt in.

The server meters the model reply and saves one validated proposal before
starting any effect. Bind it to the exact outbound prompt, ordered lineage,
assignment, managed checkout and revision, invocation ID and start time,
request and call.
Recheck persisted authority, consent, cancellation and the matching
checkpoint at the effect boundary before DNS, send and feedback. After the
effect returns, verify the checkout and prompt again. Advance the checkpoint
once with bounded inert feedback from the matching terminal receipt, never
with the runner's transient return value. Proposals do not select a branch
or become findings.

On each physical model send, including retry and Resume, rebuild ordered
history from matching terminal web receipts and separately revalidated
artifact reads. History projection does not resolve names or send requests.
Unknown and intermediate effects cannot supply feedback, and invalid or
inapplicable web history prevents continuation. Continuations use the same
turn window, per-attempt model selection and execution budget as other turns.
The [offline dispatch suite](../../tests/integration/step-web-turn.test.ts)
uses isolated SQLite, managed fixture checkouts, scripted model replies and
injected DNS and send operations. It does not establish production activation,
packaged behavior or live access.

### Repair STEP web continuations

The same explicit injection can enable web proposals inside an authorized
built-in repair. Invocation-shaped repairs retain their repair projection;
proposal repairs use the assigned ticket and the runner's scoped coordinator
or selected task. Neither shape enables native reads or adds grants.

Rebuild the current repair assignment from persisted execution, run, ticket
and task data. Check the recipient, artifact authority, originating work and
decisions as well as the managed checkout and STEP consent. Approved STEP or
log feedback reruns the responsible STEP with its existing grants; output
feedback and handbacks require their specific artifact authority. A handback
also requires the original STEP to still own the non-running source run and
the reporting STEP to remain blocked in the repair execution. Open blocking
questions prevent web access except for the proposal's own reporting issue.
Bind the exact repair scope and rendered prompt to a separate journal digest;
an ordinary invocation cannot reuse a repair receipt or vice versa. Verify
the repair projection again after DNS, before each send, and before supplying
or replaying feedback. Recovery reuses only matching terminal receipts and
never re-sends a completed effect. The offline dispatch suite exercises these
paths with injected operations only; it does not exercise live access.

### STEP ticket web checkpoints

The private discussion helper checkpoints a single running STEP reply, parent
investigation, or resumed parent on the ticket's active job. Compare the
current head, including its inspection and previous web checkpoint, inside the
ticket transaction. Require renewed synchronous caller authorization against
the fresh thread and exact base prompt. The caller still owns assignment,
checkout, consent and cancellation checks. The binding covers the discussion
invocation, source revision, phase, exact outbound prompt and validated call.

Commit a proposal and its journal intent together before effects. Only a
matching terminal journal receipt can advance to a fresh model request ID.
Rebuild ordered `web_history` from the linked receipts, not from copied feedback or thread
messages. Only a matching intent without reservations is exposed as
unstarted; missing, pending or intermediate journal state cannot be restarted.
A completed inspection starts the resumed parent's web lineage separately.
Child inspections, Assistant replies and user-answer classification never opt in.
An active handler owns the complete job snapshot, including inspection and
web checkpoints. Only its committed transitions advance that claim. A stale
handler cannot publish, hold or clear a replacement job with the same trigger.
When a cited result is superseded, discussion recovery can ask for direction
against the verified replacement on the same run and worktree. The question
keeps the original evidence and adds the replacement result. Answering rechecks
that result and records direction without reopening the stale discussion or
authorizing repair or verification.
An explicit STEP mention can select another Work for the reply, but this
changes neither the ticket's cited result nor its freshness requirement.
Validate that result independently at claim, web boundaries and publication.
The explicitly selected STEP run must also remain the current selection for
that Work, even if another run there has the same checkout revision. Do not
retarget the original mention to the new run.
Superseded-result guidance stays on the ticket's Work, even if the separately
selected Work also changed.
Text-only STEP replies and investigations also recheck the owned job, route
and cited result before billing and sending each model attempt, including
retries. This check does not enable native tools.

Only an explicit internal DNS and send injection can activate this path.
The discussion runner checks the current execution, routing, scheduler pass
where required, consent, live evidence and actual managed checkout. A ticket
may cite a result revision independently of the Git HEAD. Rebuild the exact
phase prompt without publishing evidence or creating sessions during
authorization. Recheck before model attempts, DNS, every physical send,
feedback, inspection transitions and atomic publication. Each physical model
call uses the current STEP selection and execution budget; one published reply
counts as one ticket discussion turn. The safety ceiling is 32 distinct
web-capable requests across both parent phases of that turn, excluding
provider retries and the offline child.

Known model holds preserve the checkpoint. After interruption, only the
matching ready intent or a terminal receipt can continue an effect; a model
request already attempted with no saved outcome or a reservation with no
terminal settlement requires existing ticket guidance. A persisted web
checkpoint cannot fall back to a non-web reply. The [discussion tests](../../tests/integration/ticket-discussion.test.ts)
use temporary SQLite, managed Git fixtures, scripted model replies and
injected network operations. They do not establish production activation or
live access.

The [project-server suite](../../tests/integration/model-runtime.test.ts)
drives the local socket with isolated SQLite and Git, scripted model replies
and injected DNS and send operations. It exercises ordinary, reply, parent
investigation and repair continuations, including consent across reopen,
receipt and model-usage isolation, and the exclusion of Assistant replies
and child inspections. This is offline server coverage, not a check of public
DNS, live network access, packaged behavior or provider integration.

The [daemon composition test](../../tests/integration/server.test.ts) checks
that Linux startup passes the expected resolver and HTTPS request function to
the server without calling either. It intercepts the server boundary and does
not verify public DNS, live requests, packaged behavior or provider availability.
