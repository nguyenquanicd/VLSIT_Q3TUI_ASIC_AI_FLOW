import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import type { OpenCode } from '@opencode/sdk'
import type { ConnectionConfig } from '../../../api/settings'
import { ModelFailure, type ModelInput, type ModelReply } from '../models/types'
import type { Credential } from './agent-credentials'
import { verifyClaudeProfile } from './claude-profile'
import { connectionProblem, integrationId } from './hosts'
import { allowsReasoning, reasoningIds } from './reasoning'
import {
  invocationJson,
  readDescription,
  readParameters,
  readPath,
  readTool,
  responsesEnvelope,
  type StepWire,
  splitInvocation,
  stepContext,
  stepRequest,
  stepWire,
  validCallId,
} from './step-wire'
import { subscriptionModels } from './subscriptions'

type Attempt = {
  input: ModelInput
  user: string
  system?: string
  step?: StepWire
  envelope?: ReturnType<typeof responsesEnvelope>
  maxTokens?: number
  sent: boolean
  failure?: ModelFailure
  subscription: boolean
  config: ConnectionConfig
  credential?: () => Promise<Credential | undefined>
  charge?: ModelReply['charge']
  reported: { input: boolean; output: boolean }
}
type Transport = (request: Request) => Promise<Response>

function splitPrompt(
  input: ModelInput,
  config: ConnectionConfig,
): Pick<Attempt, 'user' | 'system'> {
  if (
    input.promptKind !== 'ordinary-step' ||
    config.provider !== 'openai-compatible'
  )
    return { user: input.prompt }
  const { system, user } = splitInvocation(invocationJson(input.prompt))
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
export function observeUsage(
  response: Response,
  attempt: Pick<Attempt, 'charge' | 'reported'>,
  observeFrame?: (frame: unknown) => void,
) {
  if (!response.body) return response
  const decoder = new TextDecoder()
  let pending = ''
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk)
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(
          '\n',
        )
        pending = (lines.pop() ?? '').slice(-1048576)
        for (const line of lines) {
          if (
            !line.startsWith('data:') ||
            (!observeFrame && !line.includes('"usage"'))
          )
            continue
          try {
            const frame = JSON.parse(line.slice(5))
            observeFrame?.(frame)
            const usage =
              frame.response?.usage ?? frame.message?.usage ?? frame.usage
            if (!usage) continue
            const amount =
              usage.cost?.amount ?? usage.cost ?? usage.charge?.amount
            const currency =
              usage.cost?.currency ?? usage.currency ?? usage.charge?.currency
            if (
              typeof amount === 'number' &&
              Number.isFinite(amount) &&
              amount >= 0 &&
              typeof currency === 'string' &&
              /^[A-Z]{3}$/.test(currency)
            )
              attempt.charge = { amount, currency }
            const input = usage.input_tokens ?? usage.prompt_tokens
            const output = usage.output_tokens ?? usage.completion_tokens
            if (Number.isSafeInteger(input) && input >= 0)
              attempt.reported.input = true
            if (Number.isSafeInteger(output) && output >= 0)
              attempt.reported.output = true
          } catch {
            // The SDK parses and validates the SSE stream.
          }
        }
      },
    }),
  )
  return new Response(stream, {
    headers: response.headers,
    status: response.status,
  })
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
        if (gateway) gatewayProvider(editor, gateway, false)
      })
      await ctx.tool.transform((editor) => {
        for (const tool of editor.list()) editor.remove(tool.id)
        if (!gateway)
          editor.add({
            name: readTool,
            description: readDescription,
            input: readParameters,
            options: { codemode: false },
            async execute(_input, context) {
              // The SDK needs a registered function definition. This stub has
              // no implementation; only Q3 can act on the typed call event.
              if (!attempts.get(context.sessionID)?.step)
                throw new ModelFailure('invalid')
              return { content: 'Q3 handles this call in a separate request.' }
            },
          })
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
          attempt.maxTokens = stepContext(event, attempt.step)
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
        const body = await request.clone().json()
        if (
          attempt.sent ||
          attempt.input.signal.aborted ||
          !(attempt.step
            ? event.model.id === attempt.input.modelId &&
              stepRequest(event, body, attempt.step, attempt.maxTokens)
            : allowedRequest(body, attempt))
        )
          return
        attempt.sent = true
        try {
          const response = await transport(
            providerRequest(
              request,
              body,
              attempt.config,
              attempt.input,
              await attempt.credential?.(),
            ),
          )
          if (!response.ok)
            attempt.failure = await rejection(response, attempt.subscription)
          event.response = response.ok
            ? observeUsage(response, attempt, attempt.envelope?.observe)
            : response
        } catch {
          attempt.failure = new ModelFailure('interrupted')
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
    const step =
      input.promptKind === 'ordinary-step' &&
      input.nativeRead === true &&
      config.provider === 'openai' &&
      config.base_url === undefined &&
      selected.capabilities.tools === true
        ? stepWire(
            prompt,
            selected.modelID,
            selected.variants?.find(({ id }) => id === variant)?.settings,
          )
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
          ...(step
            ? [{ action: readTool, resource: '*', effect: 'allow' as const }]
            : []),
        ],
      },
      { signal },
    )
    const sessionID = session.id
    const attempt: Attempt = {
      input,
      ...wirePrompt,
      step,
      envelope: step ? responsesEnvelope() : undefined,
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
    let rawInput: string | undefined
    let nativeRead: ModelReply['nativeRead']
    let invalidCall = false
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
          if (
            callId !== undefined ||
            name !== readTool ||
            !validCallId(id) ||
            step.ids.has(id)
          )
            invalidCall = true
          callId = id
        } else if (event.type === 'session.tool.input.ended') {
          if (!step || rawInput !== undefined || event.data.id !== callId)
            invalidCall = true
          rawInput = event.data.text
        } else if (event.type === 'session.tool.called') {
          const { id, input, executed } = event.data
          const path = readPath(input, rawInput)
          if (!step || id !== callId || executed || !path || nativeRead)
            invalidCall = true
          else nativeRead = { callId: id, path }
        } else if (
          event.type === 'session.step.ended' ||
          event.type === 'session.step.failed'
        ) {
          if (event.type === 'session.step.failed' && !step) continue
          const t = event.data.tokens
          if (t)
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
            if (callId !== undefined && !attempt.failure)
              attempt.failure = new ModelFailure('invalid')
            break
          }
          if (
            step &&
            (callId !== undefined || event.data.finish === 'tool-calls')
          ) {
            if (
              !invalidCall &&
              attempt.sent &&
              nativeRead &&
              attempt.envelope?.accepts(nativeRead) &&
              event.data.finish === 'tool-calls'
            ) {
              signal.throwIfAborted()
              return {
                text: '',
                nativeRead,
                tokens,
                rates,
                subscription,
                charge: attempt.charge,
              }
            }
            attempt.failure = new ModelFailure('invalid')
            break
          }
          if (step && !attempt.envelope?.accepts(undefined)) {
            attempt.failure = new ModelFailure('invalid')
            break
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
          if (event.type === 'session.execution.failed' && !attempt.failure) {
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
      const kind = signal.aborted
        ? 'interrupted'
        : (attempt.failure?.kind ?? (text ? 'interrupted' : 'invalid'))
      throw new ModelFailure(kind, attempt.failure?.retryAt, {
        tokens,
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
