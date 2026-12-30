# LLM Selection and Usage

Q3 Studio MUST support multiple LLM providers and models. Different step instances in the same
flow MUST be able to select different providers or models. A step's selection applies to its LLM
tasks. A step with no active LLM tasks does not require a model selection.

## Model references

The optional `model` field in `STEP.md` and in a step instance override in `FLOW.md` uses the form
`<connection-id>/<model-id>`. The first slash separates the connection ID assigned by the user in
Settings from the model ID. The rest of the string is the model ID as accepted by that connection,
including any additional slashes. Both parts MUST be nonempty.

## Connections and credentials

The user creates provider and gateway connections in Q3 Studio Settings and assigns a distinct
ID to each connection in their user scope. Multiple connections can use the same provider and
offer the same model. Q3 Studio MUST support connections authenticated with API keys and with
ChatGPT and Claude subscriptions. Both [Assistant requests](assistant.md) and
[LLM step tasks](step.md#task-definitions) can select models through either authentication method.

A model reference selects a connection by its ID. For example, `team_gateway/model-x` selects
`model-x` through the current user's `team_gateway` connection. Another user can run the same
definition with their own connection configured under that ID.

Authenticate model requests through the selected connection. Keep credential values out of
shared project configuration, workflow definitions, execution records, and model context. If a
required connection is missing or cannot authenticate, report its ID and the affected step or
Assistant request so the user can configure or reconnect it. Provider sign-in and credential
storage details belong in implementation documentation.

Use the selected subscription method without falling back to a different
account, API key or gateway. Claude connections without an explicit profile
remain isolated. Only an explicit User connection choice may reuse the local
Claude Code profile. Use the same profile for model discovery, Assistant
and STEP requests. Do not import its tokens into Q3 Studio or sign the user
out of Claude Code when cancelling or removing a connection.

## Selection order

The first available value in this order takes precedence.

1. The `model` in the `FLOW.md` override for the step instance.
2. The `model` in the step's `STEP.md`.
3. The effective [`llm.model` setting](configuration.md#execution-settings).

A higher-priority value replaces the complete model reference. An absent field inherits from the
next lower priority. When an LLM task needs a selection that is missing or unusable, Q3 Studio MUST
report the affected step and block its LLM execution until a usable selection is configured.

Use the [Assistant model selection rules](assistant.md#assistant-model-selection) for
Assistant conversations and delegated gate decisions.

## Model changes and session continuity

Record the effective connection and model for a step run using the configuration
[captured for its execution](configuration.md#configuration-layers). An execution-only
selection replaces the connection, model, and optional reasoning variant for one qualified
STEP instance. Clearing the selection restores the captured model and default reasoning;
selecting Default reasoning with an explicit model keeps that model and removes the variant.
Selections survive reopening but do not change the captured workflow, other STEP instances,
or a new Execute.

A managing client can set or clear the selection for a qualified STEP with LLM
tasks in the current running, waiting, blocked, or paused execution. Read-only
clients and history can display the captured model and stored selection but
cannot edit them. Use an exact connection/model reference from the configured
catalog and, when not Default, a variant offered for that model. Do not infer
a connection, start sign-in, or change the selection when the previous value
or target has changed. Clearing remains possible if the connection is no
longer available.

At each physical dispatch, use the latest execution-only selection, if any. This
includes ordinary turns, tool continuations, authorized repair turns, and the acting
STEP's ticket calls, including read-only inspections. Without a change, eligible Resume
retains the recorded selection; older checkpoints without an override keep their recorded
connection and model. An unavailable selection blocks the request without falling back.
Changing a selection does not trigger a dispatch, release a hold, or Resume an execution.
An in-flight call, its usage and any provider error remain attributed to the selection
with which that attempt started. This does not affect Assistant selections.

When a later run resolves a different connection or model, keep the same
[step session](engine.md#llm-session-context). Q3 Studio retains its session identity,
history, checkpoints, decisions, and tool evidence. Build the new model's context using
the current [task access scope](step.md#task-access) for evidence, plus eligible
[completed findings](engine.md#llm-session-context) for ordinary built-in LLM tasks,
assigned STEP ticket replies and parent investigations, and authorized LLM repairs.
Provider-specific conversation state belongs to the connection that produced it.

## Connection errors and retry

If the connection rejects a model request temporarily and supplies a retry delay, wait
at least that long before retrying. Retry within the same task invocation and step session,
using the dispatch selection rules above. Record each attempt separately for history and
[usage](#usage-and-cost). Before retrying, apply the execution's
[pause rules](engine.md#pause-and-resume) and [budget](#execution-budget).

Allow at most three automatic retries per model request after its initial attempt.
Keep the retry count and checkpoint with the invocation. If the request is still
rejected after three retries, report the reason and wait for the user to authorize
another attempt. A separate model request within the same task has its own retry count.

If a connection requires reauthentication, block the affected task and report which
connection the user needs to reconnect. When that connection is usable again, keep the
same invocation eligible to continue. Independent work remains eligible while a task
waits to retry or reconnect.

### Connection blockers and diagnostics

Record scheduled automatic retries in [Activities](tui.md#activities-and-problems), including
the attempt and the next retry time when known. When a request exceeds its automatic retry
allowance, requires reauthentication, or is held because a subscription quota is exhausted,
show the held request in Step Inspect or Assistant. Identify the connection, model,
affected invocation or Assistant request, and reason. Update the same request as its
state changes. Report a connection-wide fault once in [Problems](tui.md#problems-panel)
regardless of how many requests are waiting. Clear it when the connection recovers.

Use an exhausted quota diagnosis only when the connection reports that its subscription quota
is exhausted. A rate-limit response without that detail is a rate limit. Hold work affected by
exhausted quota at its saved position, show the reset time if the connection supplies it, and
identify whether Q3 Studio is waiting or the user can retry. Independent work remains eligible.

Offer **Retry** when the request is waiting for authorization to attempt it again. Apply the
normal execution state, connection, and budget checks before dispatching the recorded request.
For a blocker that requires reauthentication, **Reconnect** opens the affected connection in
[Settings](tui.md#settings-workbench).

If a native ChatGPT STEP response is rejected because its format is invalid
after a successful HTTP response, hold the affected request with a format
diagnostic and **Retry**. Do not automatically retry, recommend another
model or report a connection-wide fault for that rejection. Retain usage
reported by the attempt without exposing provider response data in the
diagnostic.

### Retrying after a quota reset

When a connection reports exhausted quota and a future reset time, persist that time with the
held flow invocation. At or after that time, retry the same request once if the execution is
active, the invocation is eligible, and the dispatch selection and budget allow it.
Count this attempt toward the automatic retry allowance and record it in Activities.

If the retry still reports exhausted quota, schedule another attempt only if the connection
reports a new future reset time and the request has automatic retries left. If the connection
reports no future reset time or the automatic retry allowance is used up, hold the request for
**Retry**. Update the held request to reflect the wait.

An execution paused by the user or reopened after a crash waits for explicit
[Resume](engine.md#pause-and-resume). After Resume, a recorded retry that is due can run when
it passes the same dispatch checks.

### Interrupted responses

If the connection drops while a model response is in progress, record the interruption
and retain the invocation checkpoint. When the connection is usable and the execution is
still active, Q3 Studio continues the same task invocation in the same step session from
that checkpoint. Reuse durably recorded tool results. Apply the dispatch selection rules
and the recorded worktree and access scope to the continuation.

An execution that was explicitly paused or reopened after an application crash waits for
an explicit [Resume](engine.md#pause-and-resume). The [execution budget](#execution-budget)
still applies to continuation requests.

### Native STEP artifact reads

For an ordinary STEP task with declared reads, a compatible model transport
may return one structured call to read a file instead of a text response.
Q3 Studio records the call with its model checkpoint and authorizes it against
the current assignment, checkout and task grants before opening the file.
The SDK does not read the checkout. Invalid, mixed or duplicate calls are
rejected; denied reads disclose no file contents or internal error details.

A continuation receives a structured call and result only when the original
scope and preceding exchanges still match and Q3 Studio can revalidate the
result. Each continuation is a separate budget-checked model request and
counts toward the limits below. Text tools remain available; repair and
investigation requests do not opt into native artifact reads.

Bind replay scope to the completed findings included in the original request.
On retry or reopen, keep an already bound findings projection, including repeated
responses from before compaction, only if it can be rebuilt from validated sources.
Do not substitute other findings when that binding cannot be reproduced.
Older checkpoints can retain their existing scoped history but do not establish
completed findings without a bound final response and completion record. Existing
repair checkpoints without a findings binding do not gain findings on retry.

## STEP invocation turn limits

Within a STEP model task invocation, hold before the next call after 32
completed model turns that need follow-up, or after three consecutive invalid
branch choices. A valid final response completes the invocation without a hold,
including on the last permitted turn. These limits are separate from provider
retries and from [task flow loops](step.md#loop-limits).

Show the reason in Step Inspect and offer **Retry** on the held request, or
let the user stop the execution. Only Retry of this hold opens a fresh window
for the same invocation. Preserve the checkpoint, authorized history and recorded
tool results; do not repeat completed effects. Blocking questions still wait
for their answers, and an answer does not open a fresh window.

Pause and Resume, reopening, reconnecting, raising the budget and retrying a
provider error do not reset the window. Normal dispatch checks still apply
after Retry. Older checkpoints without window counts retain their history and
start counting from their next completed follow-up.

## Usage and cost

Record each model call with its time, connection, model, and reported usage. Associate
the record with the project session in which it was dispatched and with the task invocation,
step run, and flow execution when applicable.
Attribute Assistant calls to the Assistant, including calls that handle a delegated
decision. Retain the originating execution reference when applicable. Count Assistant
charges in the project session and project totals and apply the [Assistant budget](#assistant-budget).
Record each attempt separately. Combine usage reports within a streamed response into
one call total. Keep unavailable usage distinguishable from reported zero usage.

Use the reported charge and its billing currency when the connection supplies the cost of
the call. Otherwise, estimate the cost from token usage and the API rates in effect at the
time of the call. For an API connection, use the rates applicable to that connection and
model. For a subscription connection, use the reference API rates for the corresponding
model. Multiply each token category by its applicable rate and sum the amounts. When input
usage already includes cached tokens, count each cached token at its applicable rate once.

Label each cost as reported, estimated, or unknown. Label a subscription estimate as
calculated at API rates. For each estimate, record the rate source, currency, and rates used
with the call. Use unknown when the connection supplies no charge and the token usage or
pricing needed for an estimate is unavailable. Preserve historical estimates when pricing
changes. Aggregate costs by currency and disclose when some calls have unknown costs.

## Execution budget

Charge a step agent's ticket discussion calls to the execution associated with
the ticket, including replies requested after the original invocation ended.
Apply the same budget checks before dispatch regardless of who mentioned the step.

If configured, capture the [`execution.llm_budget` threshold](configuration.md#execution-settings)
at the start of a flow execution. Add reported charges and estimates in the budget's currency
for model calls dispatched for that execution, excluding Assistant calls. Include subscription
estimates calculated at API rates. Show that this sum is incomplete when covered calls have
unknown costs or use a different currency.

Before dispatching a model call subject to the execution budget, check the recorded sum.
At or above the threshold, hold new calls against that budget and ask the user directly
through a [blocking ticket](tickets.md).
Continue work that is otherwise eligible, including tool tasks. Record the charges of calls
already sent as their usage arrives. These calls can take the total above the configured amount.

On the blocking ticket, show recorded spend, the current limit and its currency.
**Increase Budget** lets the user enter a higher total limit in that currency.
Resolve the ticket automatically only when recorded spend is below the new limit.
**Decide Later** keeps the hold and ticket open. A text reply cannot authorize an increase.

Persist the spend and any user-authorized budget increase with the execution. When an
increase puts the sum below the threshold, eligible work can continue under the existing
[Pause and Resume rules](engine.md#pause-and-resume). Apply the increase to the execution
it was granted for.

## Assistant budget

Use the effective [`assistant.llm_budget`](configuration.md#execution-settings) for the
active [project session](application.md#project-session). Count all Assistant calls in
that project session, including private chat, Group Chat replies and delegated
decisions. Charge an Assistant reply only to the Assistant budget, even when a
step requested it. Use the execution budget
rules for reported charges, estimates, currency, and incomplete totals, including subscription
estimates at API rates. Changing the budget, the Assistant model, or the Assistant conversation
retains the spend accumulated in the current project session.

At or above the configured threshold, hold new Assistant model calls and show the user
the budget and recorded spend. The user can update the Assistant budget in Settings
or handle a waiting workflow decision directly. An affected decision remains pending
until it is handled. Eligible execution work continues under its own budget and rules.

## Example

This `STEP.md` excerpt sets a default model for the reusable RTL generation step.

```yaml
model: anthropic/authoring-model-id
```

The following `FLOW.md` excerpt changes the model for `rtl.generate` in this flow.

```yaml
stages:
  - rtl:
      overrides:
        generate:
          model: team_gateway/vendor/authoring-model-id
```

The effective connection is `team_gateway`, and the model ID sent to it is
`vendor/authoring-model-id`. Other step instances resolve their own model independently.

## Acceptance

- When a step and the Assistant respond in the same ticket, the execution
  records the step's model usage and the Assistant budget records the Assistant's
  usage. Each model call contributes to exactly one of the two budgets.
- Two steps in one flow can use different configured connections and model IDs.
- An API key connection, a ChatGPT subscription connection, and a Claude subscription connection
  can each complete an Assistant request and an LLM step task.
- Two steps in one flow select different connections to the same provider. When one connection
  requires reauthentication, its step waits and identifies that connection. The step using the
  other connection remains eligible to run. After reauthentication, the held invocation can
  continue with its recorded connection and model.
- A flow override wins over both the step definition and the configured default. Removing the
  override reveals the step definition's choice. A step with neither field uses the default.
- For `team_gateway/vendor/model-id`, the connection receives the model ID `vendor/model-id`.
- An explicit override naming an unconfigured connection reports the affected step and blocks its
  LLM work even if the step definition contains a usable model.
- Two users can run a shared flow that selects `team_gateway/model-x`. Each uses their own
  configured `team_gateway` credentials with the same flow definition.
- A flow containing only tool tasks can run its tasks and checks without an LLM provider or
  model. It completes when its required approvals and other completion conditions are met.
  Report a missing Assistant model when an affected approval relies on the Assistant.
- A later run of the same step with another provider keeps the session identity and can use
  authorized decisions and tool evidence from the earlier run.
- A change to the default model that changes a paused execution's effective model makes
  that execution stale. An eligible Resume follows the recorded configuration and any
  execution-only selection for the STEP.
- Changing a STEP selection during a paid request does not reassign its usage. The next
  eligible request uses the changed selection. Reset restores the captured model and default
  reasoning; a fresh Execute does not inherit the selection.
- A rate-limited request with a retry delay waits for that delay and retries within the
  same invocation and session. Each attempt has its own record and scheduled retries appear in
  Activities. A rate-limit response without quota details is identified as a rate limit.
- A request rejected on the initial attempt and all three automatic retries waits for
  user authorization before any further attempt. The affected step or Assistant turn offers
  Retry. Pause and Resume preserve the count.
- An expired credential holds the affected task and identifies its connection. Restoring
  the connection lets the task continue while unrelated work can proceed independently.
  Reconnect from Problems opens the affected connection. Resolving the blocker clears the
  problem and preserves its activity history.
- When a subscription reports exhausted quota, the affected step or Assistant turn identifies the wait
  and shows the reset time when supplied. Updating the waiting state updates the same request.
- A held invocation in an active execution waits until its reported quota reset, then retries
  the recorded request once. If quota is still exhausted and the response repeats the elapsed
  reset time, the affected step or Assistant turn offers Retry and the engine does not dispatch again automatically.
- A held invocation with an unknown reset time offers Retry. For a paused or recovered
  execution with a recorded reset time, that time can pass without dispatch. An eligible
  request retries after explicit Resume.
- If the connection drops after an RTL edit tool records its result, restoring the
  connection lets an active execution continue the same LLM task with that saved result.
  If the application crashes while waiting, the execution waits for explicit Resume.
- Two calls to the same model through connections with different rates produce different
  estimates for the same usage. An estimate records the rates in effect for that call.
- A gateway-reported charge is recorded as reported. A subscription response with 10,000
  input tokens and 2,000 output tokens is estimated at 0.018 USD when the corresponding
  model's API rates are 1 USD per million input tokens and 4 USD per million output tokens.
  Cost identifies it as a subscription estimate at API rates. If reference API rates are
  unavailable, the response records the token counts and unknown cost.
- An execution with a 2 USD budget and 1.98 USD in recorded charges dispatches a call that
  costs 0.05 USD. It records 2.03 USD, holds the next model call, and can still run eligible
  tool tasks. An authorized increase applies to the same execution.
- A subscription estimate at API rates contributes to the execution or Assistant budget that
  covers the call. Reaching that budget with the estimate holds the next covered model call.
- A delegated gate decision contributes to the Assistant budget and to the project session
  and project totals. Starting a fresh Assistant conversation with `/new` retains the spend
  of the current project session. After reaching the Assistant limit, the user can handle
  the pending decision directly while eligible execution tasks continue.
