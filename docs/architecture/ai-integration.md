# AI integration

Use the OpenCode SDK for the agent loop, provider communication, model sessions,
streaming and tool calling. An internal plugin exposes Q3 operations. The server
retains authority over workflow transitions, permitted context, tool effects,
usage, budgets and recovery.

| Caller | Scope and authority |
| --- | --- |
| Assistant | Share one active conversation across project workbenches. Resolve user intent, target and authorization before dispatching a project operation. |
| STEP model | Supply only the inputs, evidence and tools authorized for the current assignment. Route questions and feedback through the appropriate ticket. |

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

ChatGPT uses the SDK browser flow. Open the private link on a machine that
can reach the SDK loopback callback. Only the manager receives the prompt
through authenticate or reconnect. Keep it out of lists, events and logs.
Poll reconnect while connecting and cancel on dismissal. The worker expires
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
the server PATH. The interactive helper runs claude auth login with the
connection's isolated HOME and CLAUDE_CONFIG_DIR before asking the SDK to
connect. The SDK must report usable models before the connection is ready.
No gateway URL is needed. Custom endpoints and environment keys remain
unavailable in this adapter.

Verify both providers' live sign-in and requests in the final live checks. Offline
tests cover the SDK browser prompt, cancellation, manager access and adapter
responses. They do not establish provider access or inference.

## Single-request inference through OpenCode

STEP, ticket discussion and delegated decision requests carry no tools. A
returned tool call fails the request before the SDK can execute it or follow up.
The offline transport checks this.

Assistant chat instead runs on the [agent host](backend/assistant.md): a worker
per connection with a persistent SDK session per conversation, the SDK's working
tools and Q3 operations as typed tools. The server decides every permission,
runs the operations, and meters each model call before it is sent. Provider and
subscription behavior still need live verification.
