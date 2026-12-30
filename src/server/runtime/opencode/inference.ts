import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import type { OpenCode } from '@opencode/sdk'
import type { ConnectionConfig } from '../../../api/settings'
import { ModelFailure, type ModelInput, type ModelReply } from '../models/types'
import { type Credential, placeholder } from './agent-credentials'
import { verifyClaudeProfile } from './claude-profile'
import { connectionProblem, integrationId } from './hosts'
import { allowsReasoning, reasoningIds } from './reasoning'
import {
  type AnthropicStep,
  anthropicContext,
  anthropicEnvelope,
  anthropicRequest,
  anthropicStep,
  anthropicTokens,
  anthropicUsage,
  isAnthropicTerminal,
  observeAnthropicCounts,
} from './step-anthropic'
import {
  boundGatewayResponse,
  type GatewayStep,
  gatewayEnvelope,
  gatewayErrorDetails,
  gatewayOptions,
  gatewayRequest,
  gatewayStep,
} from './step-gateway'
import {
  acceptStepResponse,
  callReply,
  hasStepToolOptIn,
  invocationJson,
  record,
  registerStepTools,
  type SdkStepCall,
  type StepEnvelope,
  splitAssignment,
  stepContext,
} from './step-tools'
import {
  isResponsesTerminal,
  maxEventSize,
  type ResponsesRoute,
  responsesEnvelope,
  responsesOptions,
  type StepWire,
  stepRequest,
  stepWire,
} from './step-wire'
import { subscriptionModels } from './subscriptions'

type Attempt = {
  input: ModelInput
  user: string
  system?: string
  step?: StepWire | AnthropicStep | GatewayStep
  stepLogin?: ChatGPTLogin
  envelope?: StepEnvelope
  maxTokens?: number
  sent: boolean
  chatGPTResponse?: boolean
  chatGPTReadFailed?: boolean
  failure?: ModelFailure
  subscription: boolean
  config: ConnectionConfig
  credential?: () => Promise<Credential | undefined>
  charge?: ModelReply['charge']
  reported: { input: boolean; output: boolean }
  nativeUsage?: {
    counts: ReportedCounts
    terminal: boolean
    anthropic: boolean
  }
}
type Transport = (request: Request) => Promise<Response>

type ChatGPTLogin = {
  id: string
  method: string
  account: string | undefined
}

function chatGPTLogin(
  credential: Credential | undefined,
): ChatGPTLogin | undefined {
  // The worker's ChatGPT source exposes the resolved login identity. Never
  // estimate it from the bearer token or fall back to an API credential.
  if (
    credential &&
    'id' in credential &&
    typeof credential.id === 'string' &&
    credential.id &&
    'methodID' in credential &&
    typeof credential.methodID === 'string'
  )
    return {
      id: credential.id,
      method: credential.methodID,
      account: credential.accountId,
    }
}

function splitPrompt(
  input: ModelInput,
  config: ConnectionConfig,
): Pick<Attempt, 'user' | 'system'> {
  if (
    input.promptKind !== 'ordinary-step' ||
    config.provider !== 'openai-compatible'
  )
    return { user: input.prompt }
  const { system, user } = splitAssignment(invocationJson(input.prompt))
  return { system, user: JSON.stringify(user) }
}

// Reject unexpected content, tool or continuation fields instead of trying to
// strip them from the final SDK request.
const gatewayRequestFields = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'max_completion_tokens',
  'max_tokens',
  'store',
])

function allowedRequest(
  body: Record<string, unknown> & {
    tools?: { length: number }
    system?: { length: number }
    instructions?: { length: number }
  },
  attempt: Attempt,
) {
  if (attempt.system !== undefined)
    return (
      Object.keys(body).every((field) => gatewayRequestFields.has(field)) &&
      body.model === gatewayModel &&
      body.stream === true &&
      (body.store === undefined || body.store === false) &&
      isDeepStrictEqual(body.messages, [
        { role: 'system', content: attempt.system },
        { role: 'user', content: attempt.user },
      ])
    )

  const messages = body.input ?? body.messages
  if (
    body.tools?.length ||
    body.system?.length ||
    body.instructions?.length ||
    body.previous_response_id ||
    !Array.isArray(messages) ||
    messages.length !== 1 ||
    messages[0]?.role !== 'user'
  )
    return false
  const content = messages[0].content
  return (
    content === attempt.user ||
    (Array.isArray(content) &&
      content.length === 1 &&
      ['input_text', 'text'].includes(content[0]?.type) &&
      content[0]?.text === attempt.user)
  )
}

export async function rejection(response: Response, subscription: boolean) {
  const { status, headers } = response
  if (status === 401 || status === 403) return new ModelFailure('auth')
  const delay = headers.get('retry-after')
  let time =
    delay === null
      ? NaN
      : /^\d+(\.\d+)?$/.test(delay)
        ? Date.now() + Math.ceil(Number(delay) * 1000)
        : Date.parse(delay)
  let quota = false
  if (subscription && status === 429) {
    const error = (
      await response
        .clone()
        .json()
        .catch(() => null)
    )?.error
    quota = [
      'usage_limit_reached',
      'quota_exhausted',
      'insufficient_quota',
    ].includes(error?.type)
    if (quota && Number.isFinite(error.resets_at))
      time = Math.max(time || 0, error.resets_at * 1000)
  }
  const retryAt =
    Number.isFinite(time) && time > Date.now() && time < 8.64e15
      ? new Date(time).toISOString()
      : undefined
  return new ModelFailure(
    quota
      ? 'quota'
      : status === 429 || status === 408 || status >= 500
        ? 'retry'
        : 'invalid',
    retryAt,
  )
}

// SDK step counters normalize missing values to zero. Track which totals the
// provider actually reported without storing or re-emitting response content.
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type ReportedCounts = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

function observeResponsesCounts(
  counts: ReportedCounts,
  usage: {
    input_tokens?: unknown
    output_tokens?: unknown
    input_tokens_details?: {
      cached_tokens?: unknown
      cache_write_tokens?: unknown
    }
    output_tokens_details?: { reasoning_tokens?: unknown }
  },
) {
  // Each value is cumulative but need not be present in each update. Keep
  // subsets at their last reported values until splitting the final totals.
  const reported = {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.input_tokens_details?.cached_tokens,
    cacheWrite: usage.input_tokens_details?.cache_write_tokens,
    reasoning: usage.output_tokens_details?.reasoning_tokens,
  }
  for (const key of Object.keys(reported) as (keyof ReportedCounts)[]) {
    const value = reported[key]
    if (count(value)) counts[key] = value
  }
}

function observeGatewayCounts(
  counts: ReportedCounts,
  usage: Record<string, unknown>,
) {
  // Use the SDK's inclusive totals and compatibility aliases in both the SSE
  // and the HTTP rejection paths.
  const { prompt_tokens: input, completion_tokens: completion } = usage
  const prompt = record(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined
  const completionDetails = record(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined
  const reasoning =
    completionDetails?.reasoning_tokens ?? usage.reasoning_tokens
  const output =
    count(input) &&
    count(completion) &&
    count(reasoning) &&
    usage.total_tokens === input + completion + reasoning
      ? completion + reasoning
      : completion
  observeResponsesCounts(counts, {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: {
      cached_tokens:
        prompt?.cached_tokens ??
        usage.prompt_cache_hit_tokens ??
        usage.cached_tokens ??
        usage.cache_read_input_tokens,
      cache_write_tokens:
        prompt?.cache_write_tokens ?? usage.cache_created_input_tokens,
    },
    output_tokens_details: { reasoning_tokens: reasoning },
  })
}

function reportedCharge(usage: Record<string, unknown>) {
  const cost = record(usage.cost) ? usage.cost : undefined
  const charge = record(usage.charge) ? usage.charge : undefined
  const amount = cost?.amount ?? usage.cost ?? charge?.amount
  const currency = cost?.currency ?? usage.currency ?? charge?.currency
  if (
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    typeof currency === 'string' &&
    /^[A-Z]{3}$/.test(currency)
  )
    return { amount, currency }
}

function responsesTokens(counts: ReportedCounts): ModelReply['tokens'] {
  const { input, output, cacheRead = 0, cacheWrite = 0, reasoning = 0 } = counts
  const tokens: ModelReply['tokens'] = {}
  if (input === undefined) {
    if (counts.cacheRead !== undefined) tokens.cacheRead = cacheRead
    if (counts.cacheWrite !== undefined) tokens.cacheWrite = cacheWrite
  } else if (cacheRead <= input && cacheWrite <= input - cacheRead) {
    tokens.input = input - cacheRead - cacheWrite
    tokens.cacheRead = cacheRead
    tokens.cacheWrite = cacheWrite
    tokens.inputIncludesCache = false
  }
  if (output === undefined) {
    if (counts.reasoning !== undefined) tokens.reasoning = reasoning
  } else if (reasoning <= output) {
    tokens.output = output - reasoning
    tokens.reasoning = reasoning
  }
  return tokens
}

// Observe only upstream reads, not a clean EOF, downstream SDK cancellation
// or an error raised while decoding the returned bytes.
function observeReadFailure(
  body: ReadableStream<Uint8Array>,
  failed: () => void,
) {
  const reader = body.getReader()
  let cancelled = false
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch (error) {
          if (cancelled) return
          failed()
          reader.releaseLock()
          throw error
        }
        if (cancelled) return
        if (chunk.done) {
          reader.releaseLock()
          controller.close()
        } else controller.enqueue(chunk.value)
      },
      async cancel(reason) {
        cancelled = true
        try {
          await reader.cancel(reason)
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 0 },
  )
}

export function observeUsage(
  response: Response,
  attempt: Pick<Attempt, 'charge' | 'reported' | 'nativeUsage'>,
  observeFrame?: StepEnvelope['observe'],
  protocol: 'responses' | 'anthropic' | 'gateway' = 'responses',
  onReadFailure?: () => void,
) {
  if (!response.body) return response
  const anthropic = protocol === 'anthropic'
  const compatible = protocol === 'gateway'
  let gatewayFinished = false
  const decoder = new TextDecoder()
  if (observeFrame)
    attempt.nativeUsage = { counts: {}, terminal: false, anthropic }
  const nativeUsage = observeFrame ? attempt.nativeUsage : undefined
  let pending = ''
  let skipLF = false
  let oversizedLine = false
  let oversizedEvent = false
  let data: string[] = []
  let dataLength = 0
  let eventName: string | undefined

  function observeData(raw: string) {
    if (compatible && raw.trim() === '[DONE]') {
      observeFrame?.(undefined, raw, eventName)
      if (nativeUsage) nativeUsage.terminal = true
      return
    }
    if (
      (!observeFrame && !raw.includes('"usage"')) ||
      (!anthropic && raw.trim() === '[DONE]')
    )
      return
    try {
      const frame = JSON.parse(raw)
      // The raw OAuth observer excludes inert or ambiguous frames from metering.
      if (observeFrame?.(frame, raw, eventName) === false) return
      // Subsequent delivered frames still participate in envelope validation,
      // but cannot alter any of the metering that the first terminal fixed.
      if (nativeUsage?.terminal) return
      if (nativeUsage && compatible) {
        if (!record(frame) || !Array.isArray(frame.choices)) return
        // The standard usage-only chunk may follow the first finish. Do
        // not count duplicate choices/finishes or anything past [DONE].
        const first = frame.choices[0]
        if (gatewayFinished) {
          if (frame.choices.length !== 0 || !record(frame.usage)) return
          nativeUsage.terminal = true
        } else if (record(first) && typeof first.finish_reason === 'string') {
          gatewayFinished = true
          if (record(frame.usage)) nativeUsage.terminal = true
        }
      } else if (
        nativeUsage &&
        (anthropic
          ? isAnthropicTerminal(frame)
          : isResponsesTerminal(frame.type))
      )
        nativeUsage.terminal = true
      const usage = anthropic
        ? anthropicUsage(frame)
        : compatible
          ? frame.usage
          : (frame.response?.usage ?? frame.message?.usage ?? frame.usage)
      if (!record(usage)) return
      const charge = reportedCharge(usage)
      if (charge) attempt.charge = charge
      const input = usage.input_tokens ?? usage.prompt_tokens
      const output = usage.output_tokens ?? usage.completion_tokens
      if (count(input)) attempt.reported.input = true
      if (count(output)) attempt.reported.output = true
      if (nativeUsage) {
        if (anthropic) observeAnthropicCounts(nativeUsage.counts, usage)
        else if (compatible) observeGatewayCounts(nativeUsage.counts, usage)
        else observeResponsesCounts(nativeUsage.counts, usage)
      }
    } catch {
      // The SDK decodes the stream independently. A malformed event must not
      // disappear from the native response cross-check.
      observeFrame?.(undefined, '')
    }
  }

  function oversized() {
    if (!oversizedEvent) observeFrame?.(undefined, '')
    oversizedEvent = true
    data = []
    dataLength = 0
  }

  function endLine(line: string) {
    if (!line) {
      if (!oversizedEvent && dataLength > 0) observeData(data.join('\n'))
      data = []
      dataLength = 0
      oversizedEvent = false
      eventName = undefined
    } else if (
      !oversizedEvent &&
      (line.startsWith('data:') || line === 'data')
    ) {
      const field = line.slice(line.startsWith('data: ') ? 6 : 5)
      // Count the join separator too, so empty data fields still cost space.
      dataLength += field.length + 1
      if (dataLength > maxEventSize) oversized()
      else data.push(field)
    } else if (
      (anthropic || compatible) &&
      (line.startsWith('event:') || line === 'event')
    ) {
      if (eventName !== undefined) {
        // Reject ambiguous framing without discarding bounded data: its
        // first terminal still fixes the reported usage.
        observeFrame?.(undefined, '')
      } else eventName = line.slice(line.startsWith('event: ') ? 7 : 6)
    }
  }

  function linePart(part: string, ends: boolean) {
    if (!oversizedLine) {
      if (pending.length + part.length > maxEventSize) {
        oversized()
        oversizedLine = true
        pending = ''
      } else pending += part
    }
    if (ends) {
      if (!oversizedLine) endLine(pending)
      pending = ''
      oversizedLine = false
    }
  }

  function observeChunk(text: string) {
    if (text.length === 0) return
    // CR terminates a line immediately, including at the end of a chunk.
    // If its paired LF arrives later, it is not a second line break.
    let cursor = skipLF && text.startsWith('\n') ? 1 : 0
    skipLF = text.endsWith('\r')
    const endings = /\r\n?|\n/g
    endings.lastIndex = cursor
    for (const end of text.matchAll(endings)) {
      linePart(text.slice(cursor, end.index), true)
      cursor = end.index + end[0].length
    }
    linePart(text.slice(cursor), false)
  }

  const body = onReadFailure
    ? observeReadFailure(response.body, onReadFailure)
    : response.body
  const stream = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // Check every complete frame in the delivered bytes before the SDK can
        // act on a terminal event in this same chunk. Forward original bytes.
        observeChunk(decoder.decode(chunk, { stream: true }))
        controller.enqueue(chunk)
      },
      flush() {
        observeChunk(decoder.decode())
        if (dataLength > 0 || pending.startsWith('data:'))
          observeFrame?.(undefined, '')
      },
    }),
  )
  return new Response(stream, {
    headers: response.headers,
    status: response.status,
  })
}

function nativeTokens(usage: NonNullable<Attempt['nativeUsage']>) {
  return usage.anthropic
    ? anthropicTokens(usage.counts)
    : responsesTokens(usage.counts)
}

export function providerRequest(
  request: Request,
  body: Record<string, unknown>,
  config: ConnectionConfig,
  input: Pick<ModelInput, 'modelId' | 'signal'>,
  credential?: Credential,
) {
  if (connectionProblem(config)) throw new ModelFailure('invalid')
  if ('credential_env' in config && config.credential_env && !credential)
    throw new ModelFailure('auth')
  const headers = new Headers(request.headers)
  if (credential) {
    const { token, accountId } = credential
    headers.delete('authorization')
    headers.delete('x-api-key')
    if (config.provider === 'anthropic') headers.set('x-api-key', token)
    else headers.set('authorization', `Bearer ${token}`)
    if (accountId) headers.set('chatgpt-account-id', accountId)
  }
  let url = request.url
  // A ChatGPT login goes only where its sign-in method belongs.
  if (
    config.provider === 'chatgpt' &&
    new URL(url).hostname !== credential?.host
  )
    throw new ModelFailure('invalid')
  if ('base_url' in config && config.base_url) {
    const base = config.base_url.replace(/\/+$/, '')
    const path =
      config.provider === 'openai-compatible'
        ? '/chat/completions'
        : new URL(request.url).pathname.replace(/^\/v1\//, '/')
    url = base + path
  }
  if (config.provider === 'openai-compatible') {
    body.model = input.modelId
    if (config.stream_usage) body.stream_options = { include_usage: true }
    else delete body.stream_options
  }
  headers.delete('content-length')
  return new Request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
    redirect: 'error',
  })
}

export const gatewayModel = 'q3-gateway'

type ProviderEditor = Parameters<
  Parameters<Plugin.Context['provider']['transform']>[0]
>[0]

// The adapter supplies the wire format. The selected gateway owns the model
// name, capabilities and pricing, independent of the catalog.
export function gatewayProvider(
  editor: ProviderEditor,
  gateway: string,
  tools: boolean,
) {
  const template = editor.get('openai')?.models.values().next().value
  if (!template) return
  const id = gatewayModel as typeof template.id
  editor.models.set('openai', [
    {
      ...template,
      id,
      modelID: id,
      name: id,
      type: 'chat',
      enabled: true,
      status: 'active',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: gateway, provider: 'openai' },
      headers: {},
      body: {},
      variants: [],
      cost: [],
      capabilities: { tools, input: ['text'], output: ['text'] },
    },
  ])
}
export function inference(transport: Transport, gateway?: string) {
  const attempts = new Map<string, Attempt>()
  const plugin: Plugin.Plugin = {
    id: 'q3studio',
    async setup(ctx) {
      await ctx.provider.transform((editor) => {
        editor.update('openai', (provider) => {
          provider.settings = {
            ...provider.settings,
            transport: 'http',
            encoding: 'none',
          }
        })
        // This registers a wire format, not a provider capability verdict.
        if (gateway) gatewayProvider(editor, gateway, true)
      })
      await ctx.tool.transform((editor) => registerStepTools(editor, true))
      if (gateway)
        await ctx.tool.hook('execute.before', () => {
          throw new ModelFailure('invalid')
        })
      await ctx.session.hook('title', (event) => {
        event.result = 'Q3'
      })
      await ctx.session.hook('retry', (event) => {
        event.decision = { retry: false }
      })
      await ctx.session.hook('context', async (event) => {
        const attempt = attempts.get(event.sessionID)
        if (!attempt || attempt.sent) throw new ModelFailure('invalid')
        if (attempt.step) {
          if (attempt.step.route === 'anthropic')
            attempt.maxTokens = anthropicContext(event, attempt.step)
          else {
            stepContext(event, attempt.step)
            attempt.maxTokens =
              attempt.step.route === 'gateway'
                ? gatewayOptions(event, attempt.step)
                : responsesOptions(event, attempt.step)
          }
          return
        }
        event.system =
          attempt.system === undefined
            ? []
            : [{ type: 'text', text: attempt.system }]
        event.tools = {}
        event.messages = [
          {
            role: 'user',
            content: [{ type: 'text', text: attempt.user }],
          },
        ]
        // Claude Agent dispatches through the isolated external SDK, without HTTP hooks.
        if (attempt.config.provider === 'claude-agent') {
          try {
            await verifyClaudeProfile(attempt.input.signal)
          } catch (error) {
            if (error instanceof ModelFailure) attempt.failure = error
            throw error
          }
          attempt.sent = true
        }
      })
      await ctx.session.hook('http.request', async (event) => {
        const attempt = attempts.get(event.sessionID)
        event.response = new Response(null, { status: 400 })
        if (
          !attempt ||
          attempt.sent ||
          event.kind !== 'primary' ||
          attempt.input.signal.aborted
        )
          return
        const request = event.request
        const sdkBody = await request.clone().json()
        if (attempt.sent || attempt.input.signal.aborted) return
        const { step } = attempt
        const body =
          step?.route === 'gateway'
            ? gateway &&
              gatewayRequest(
                event,
                sdkBody,
                step,
                gatewayModel,
                gateway,
                attempt.maxTokens,
              )
            : step
              ? event.model.id === attempt.input.modelId &&
                (step.route === 'anthropic'
                  ? anthropicRequest(event, sdkBody, step, attempt.maxTokens)
                  : stepRequest(event, sdkBody, step, attempt.maxTokens))
              : allowedRequest(sdkBody, attempt) && sdkBody
        if (!body) return
        attempt.sent = true
        try {
          const credential = await attempt.credential?.()
          if (step?.route === 'gateway') {
            if (!credential?.token) {
              attempt.failure = new ModelFailure('auth')
              return
            }
            if (
              credential.host !== undefined ||
              credential.accountId !== undefined ||
              request.headers.get('authorization') !==
                `Bearer ${placeholder}` ||
              request.headers.has('chatgpt-account-id')
            ) {
              attempt.failure = new ModelFailure('invalid')
              return
            }
          }
          if (
            step &&
            (step.route === 'codex' || step.route === 'token-sharing')
          ) {
            const account = request.headers.get('chatgpt-account-id')
            if (
              !credential ||
              credential.host !== new URL(request.url).hostname ||
              !attempt.stepLogin ||
              !isDeepStrictEqual(chatGPTLogin(credential), attempt.stepLogin) ||
              account !== (attempt.stepLogin.account ?? null) ||
              request.headers.get('authorization') !== `Bearer ${placeholder}`
            ) {
              attempt.failure = new ModelFailure('invalid')
              return
            }
            if (step.route === 'codex')
              request.headers.delete('x-codex-beta-features')
          }
          attempt.input.signal.throwIfAborted()
          const response = await transport(
            providerRequest(
              request,
              body,
              attempt.config,
              attempt.input,
              credential,
            ),
          )
          attempt.chatGPTResponse =
            response.ok &&
            (step?.route === 'codex' || step?.route === 'token-sharing')
          if (!response.ok) {
            attempt.failure = await rejection(response, attempt.subscription)
            if (step?.route === 'gateway') {
              const details = await gatewayErrorDetails(
                response,
                attempt.input.signal,
              )
              if (details?.unsupportedTools)
                attempt.failure = new ModelFailure('unsupported_tools')
              if (details?.usage) {
                const counts: ReportedCounts = {}
                observeGatewayCounts(counts, details.usage)
                attempt.nativeUsage = {
                  counts,
                  terminal: true,
                  anthropic: false,
                }
                attempt.charge = reportedCharge(details.usage)
              }
              // The bounded diagnostic body is consumed; it is never sent
              // back into the SDK or copied to the project.
              event.response = new Response(null, { status: response.status })
              return
            }
          }
          if (response.ok && step?.route === 'gateway') {
            // The SDK may stop pulling at [DONE] or on a decoding error.
            // Validate the entire bounded response before exposing its bytes,
            // including the trailing usage frame and any later corruption.
            const bounded = boundGatewayResponse(response, attempt.input.signal)
            const observed = observeUsage(
              bounded,
              attempt,
              attempt.envelope?.observe,
              'gateway',
            )
            event.response = new Response(await observed.arrayBuffer(), {
              headers: observed.headers,
              status: observed.status,
            })
          } else
            event.response = response.ok
              ? observeUsage(
                  response,
                  attempt,
                  attempt.envelope?.observe,
                  step?.route === 'anthropic' ? 'anthropic' : 'responses',
                  attempt.chatGPTResponse
                    ? () => {
                        attempt.chatGPTReadFailed = true
                      }
                    : undefined,
                )
              : response
        } catch (error) {
          attempt.failure =
            step?.route === 'gateway' && error instanceof ModelFailure
              ? error
              : new ModelFailure('interrupted')
        }
      })
    },
  }
  const options: OpenCode.CreateOptions = {
    models: { fetch: false, snapshot: true },
    config: { project: false, claude: false },
    log: { emit: () => {} },
    plugins: [plugin],
    fetch: async () => new Response(null, { status: 403 }),
  }
  async function send(
    host: OpenCode.Interface,
    config: ConnectionConfig,
    input: ModelInput,
    credential?: Attempt['credential'],
  ): Promise<ModelReply> {
    const { modelId, variant, prompt, signal, onText } = input
    signal.throwIfAborted()
    if (
      connectionProblem(config) ||
      gateway !==
        (config.provider === 'openai-compatible' ? config.base_url : undefined)
    )
      throw new ModelFailure('invalid')
    const wirePrompt = splitPrompt(input, config)
    const subscription =
      config.provider === 'chatgpt' || config.provider === 'claude-agent'
    const providerID = integrationId(config)
    const selectedId = gateway ? gatewayModel : modelId
    if (subscription) {
      const account = await subscriptionModels(host, config.provider, signal)
      if (!account.stored) throw new ModelFailure('auth')
      if (!account.models.includes(modelId)) throw new ModelFailure('invalid')
    } else if (
      !(await host.credential.list()).some(
        (c) =>
          c.active && c.integrationID === providerID && c.value.type === 'key',
      )
    )
      throw new ModelFailure('auth')
    const find = async () =>
      (await host.model.list(undefined, { signal })).data.find(
        (m) =>
          m.enabled &&
          m.id === selectedId &&
          m.providerID === providerID &&
          (!m.type || m.type === 'chat'),
      )
    let selected = await find()
    for (let i = 0; !selected && i < 60; i++) {
      await Bun.sleep(100)
      selected = await find()
    }
    if (!selected) throw new ModelFailure('invalid')
    if (
      variant !== undefined &&
      (!allowsReasoning(config) || !reasoningIds(selected).includes(variant))
    )
      throw new ModelFailure('invalid')
    let route: ResponsesRoute | undefined
    let stepLogin: ChatGPTLogin | undefined
    if (hasStepToolOptIn(input) && selected.capabilities.tools === true) {
      if (config.provider === 'openai' && config.base_url === undefined)
        route = 'api-key'
      if (config.provider === 'chatgpt' && credential) {
        const active = (await host.credential.list()).find(
          (c) => c.active && c.integrationID === providerID,
        )?.value
        if (active?.type === 'oauth') {
          const account = active.metadata?.accountID
          if (
            active.methodID === 'chatgpt-token-sharing' &&
            account === undefined
          )
            route = 'token-sharing'
          if (
            (active.methodID === 'chatgpt-browser' ||
              active.methodID === 'chatgpt-headless') &&
            typeof account === 'string' &&
            account.trim()
          )
            route = 'codex'
          if (route) {
            stepLogin = chatGPTLogin(await credential())
            if (
              !stepLogin ||
              stepLogin.method !== active.methodID ||
              stepLogin.account !== account
            )
              throw new ModelFailure('invalid')
          }
        }
      }
    }
    const variantSettings = selected.variants?.find(
      ({ id }) => id === variant,
    )?.settings
    const step =
      config.provider === 'openai-compatible'
        ? gatewayStep(prompt, input)
        : route
          ? stepWire(prompt, selected.modelID, input, variantSettings, route)
          : config.provider === 'anthropic' &&
              config.base_url === undefined &&
              selected.capabilities.tools === true &&
              selected.id === selected.modelID
            ? anthropicStep(input, selected.modelID, variantSettings)
            : undefined
    const price = selected.cost.find((c) => !c.tier)
    const rates =
      config.models?.[modelId]?.pricing ??
      (!gateway && price && (price.input || price.output)
        ? {
            currency: 'USD',
            input: price.input,
            output: price.output,
            reasoning: price.output,
            cache_read: price.cache.read,
            cache_write: price.cache.write,
          }
        : undefined)
    const session = await host.sessions.create(
      {
        title: 'Q3',
        model: {
          providerID,
          id: selectedId,
          ...(variant !== undefined && { variant }),
        },
        location: { directory: process.cwd() },
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          ...(step?.tools.map((action) => ({
            action,
            resource: '*',
            effect: 'allow' as const,
          })) ?? []),
        ],
      },
      { signal },
    )
    const sessionID = session.id
    const attempt: Attempt = {
      input,
      ...wirePrompt,
      step,
      stepLogin,
      envelope:
        step?.route === 'anthropic'
          ? anthropicEnvelope(step)
          : step?.route === 'gateway'
            ? gatewayEnvelope()
            : step && responsesEnvelope(step),
      config,
      credential,
      sent: false,
      subscription,
      reported: { input: false, output: false },
    }
    attempts.set(sessionID, attempt)
    const stop = new AbortController()
    const events = host.events.subscribe({
      signal: AbortSignal.any([signal, stop.signal]),
      types: [
        'session.text.delta',
        'session.execution.failed',
        'session.execution.interrupted',
        'session.execution.succeeded',
        'session.step.ended',
        'session.step.failed',
        'session.retry.scheduled',
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
      ],
    })
    let text = ''
    let tokens: ModelReply['tokens'] = {}
    let finished = false
    let started = false
    let callId: string | undefined
    let callName: string | undefined
    let rawInput: string | undefined
    let sdkCall: SdkStepCall | undefined
    let invalidCall = false
    const responseFailure = () =>
      new ModelFailure(attempt.chatGPTResponse ? 'protocol' : 'invalid')
    try {
      for await (const event of events) {
        if (event.type === 'server.connected') {
          if (started) break
          started = true
          await host.sessions.prompt({ sessionID, text: prompt }, { signal })
          continue
        }
        if (event.data.sessionID !== sessionID) continue
        if (event.type === 'session.text.delta') {
          text += event.data.delta
          if (!step) onText(event.data.delta)
        } else if (event.type === 'session.tool.input.started') {
          if (!step) break
          const { id, name } = event.data
          if (callId !== undefined) invalidCall = true
          callId = id
          callName = name
        } else if (event.type === 'session.tool.input.ended') {
          if (!step || rawInput !== undefined || event.data.id !== callId)
            invalidCall = true
          rawInput = event.data.text
        } else if (event.type === 'session.tool.called') {
          const { id, input, executed } = event.data
          if (!step || id !== callId || executed || sdkCall) invalidCall = true
          else sdkCall = { name: callName, callId: id, input, raw: rawInput }
        } else if (
          event.type === 'session.step.ended' ||
          event.type === 'session.step.failed'
        ) {
          if (event.type === 'session.step.failed' && !step) continue
          const t = event.data.tokens
          // The native observer preserves reported counts by category, even on
          // errors where SDK counters may include untrusted trailing events or
          // default a missing value to zero.
          if (attempt.nativeUsage) tokens = nativeTokens(attempt.nativeUsage)
          else if (t)
            tokens = {
              ...(attempt.reported.input ||
              (config.provider === 'claude-agent' && t.input > 0)
                ? {
                    input: t.input,
                    cacheRead: t.cache.read,
                    cacheWrite: t.cache.write,
                    inputIncludesCache: false,
                  }
                : {}),
              ...(attempt.reported.output ||
              (config.provider === 'claude-agent' && t.output > 0)
                ? { output: t.output, reasoning: t.reasoning }
                : {}),
            }
          if (event.type === 'session.step.failed') {
            if ((invalidCall || callId !== undefined) && !attempt.failure)
              attempt.failure = responseFailure()
            break
          }
          if (step) {
            const reply = !invalidCall
              ? acceptStepResponse(step, attempt.envelope?.evidence(), sdkCall)
              : undefined
            if (callId !== undefined || event.data.finish === 'tool-calls') {
              if (
                attempt.sent &&
                reply &&
                reply !== 'text' &&
                (!step.web || !text) &&
                event.data.finish === 'tool-calls'
              ) {
                signal.throwIfAborted()
                return {
                  text: '',
                  ...callReply(reply),
                  tokens,
                  rates,
                  subscription,
                  charge: attempt.charge,
                }
              }
              attempt.failure = responseFailure()
              break
            }
            if (reply !== 'text') {
              attempt.failure = responseFailure()
              break
            }
          }
          finished = event.data.finish === 'stop'
        } else if (
          event.type === 'session.execution.succeeded' &&
          finished &&
          attempt.sent
        ) {
          if (step && text) {
            signal.throwIfAborted()
            onText(text)
          }
          return { text, tokens, rates, subscription, charge: attempt.charge }
        } else {
          if (event.type === 'session.execution.interrupted')
            attempt.failure = new ModelFailure('interrupted')
          if (
            event.type === 'session.execution.failed' &&
            !attempt.failure &&
            !attempt.chatGPTResponse
          ) {
            const error = event.data.error
            if (
              error.status === 401 ||
              error.status === 403 ||
              /auth/i.test(error.type)
            )
              attempt.failure = new ModelFailure('auth')
            else if (
              error.retryAfterMs !== undefined &&
              error.retryAfterMs >= 0 &&
              error.retryAfterMs < 8e15
            )
              attempt.failure = new ModelFailure(
                'retry',
                new Date(Date.now() + error.retryAfterMs).toISOString(),
              )
          }
          break
        }
      }
      throw new ModelFailure('invalid')
    } catch {
      const kind =
        signal.aborted || attempt.chatGPTReadFailed
          ? 'interrupted'
          : (attempt.failure?.kind ??
            (attempt.chatGPTResponse
              ? 'protocol'
              : text
                ? 'interrupted'
                : 'invalid'))
      throw new ModelFailure(kind, attempt.failure?.retryAt, {
        tokens: attempt.nativeUsage
          ? nativeTokens(attempt.nativeUsage)
          : tokens,
        charge: attempt.charge,
        rates,
        subscription,
      })
    } finally {
      stop.abort()
      attempts.delete(sessionID)
      if (!finished)
        await host.sessions.interrupt({ sessionID }).catch(() => {})
      await host.sessions.remove({ sessionID }).catch(() => {})
    }
  }
  return { options, send }
}
