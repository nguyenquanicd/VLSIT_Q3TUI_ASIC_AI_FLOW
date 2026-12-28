import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { Plugin } from '@opencode/plugin'
import type { OpenCode } from '@opencode/sdk'
import type { AssistantConfirmationDiff } from '../../../api/assistant'
import {
  AgentFailure,
  type CallKind,
  type CallUsage,
} from '../../assistant/agent'
import { ModelFailure } from '../models/types'
import { type CredentialSource, credentialSource } from './agent-credentials'
import {
  accountOf,
  createDatabase,
  removeDatabase,
  sharedLock,
} from './agent-database'
import { loginStore } from './agent-login'
import {
  isParentMessage,
  type ParentMessage,
  type TurnSetup,
  type WorkerCall,
  type WorkerEvent,
  type WorkerMessage,
} from './agent-protocol'
import { verifyClaudeProfile } from './claude-profile'
import { integrationId } from './hosts'
import {
  gatewayModel,
  gatewayProvider,
  observeUsage,
  providerRequest,
  rejection,
} from './inference'
import { allowsReasoning, chatModels, reasoningIds } from './reasoning'
import { subscriptionModels } from './subscriptions'

const agentName = 'q3-assistant'
const declined =
  'The user declined this action. Do not attempt it by another means.'
/** Tools whose calls stay inside this session's metering and permissions. */
const builtin = new Set([
  'read',
  'grep',
  'glob',
  'edit',
  'write',
  'patch',
  'shell',
  'webfetch',
  'websearch',
  'todowrite',
])

type Active = {
  id: string
  setup: TurnSetup
  sessionID: string
  controller: AbortController
  calls: Map<number, { resolve(v: unknown): void; reject(e: Error): void }>
  seq: number
  /** Prompts admitted but not yet delivered to the model. */
  queued: number
  closing: boolean
  /** Model calls whose usage has not been reported yet. */
  unsettled: number
  commands: Map<string, string>
  /** Patches proposed to the permission check, by call ID. */
  diffs: Map<string, AssistantConfirmationDiff>
  announced: Set<string>
  /** Calls reported to the server and not yet known to have failed. */
  unfailed: Map<string, { ended: boolean; output?: string }>
  waiters: Set<() => void>
  reported: { input: boolean; output: boolean }
  charge?: CallUsage['charge']
  rates?: CallUsage['rates']
  failure?: ModelFailure
  credentials?: CredentialSource
}

function send(message: WorkerMessage) {
  if (process.connected) process.send?.(message)
}
const emit = (turn: Active, event: WorkerEvent) =>
  send({ type: 'event', id: turn.id, ...event })

function ask<T>(turn: Active, call: WorkerCall): Promise<T> {
  turn.controller.signal.throwIfAborted()
  const seq = ++turn.seq
  return new Promise<T>((resolve, reject) => {
    turn.calls.set(seq, { resolve: resolve as (v: unknown) => void, reject })
    send({ type: 'call', id: turn.id, seq, ...call })
  })
}

/** Hooks can run ahead of the event stream. Wait for it to catch up. */
async function caughtUp(turn: Active, ready: () => boolean) {
  const deadline = Date.now() + 5000
  while (!ready() && !turn.controller.signal.aborted && Date.now() < deadline)
    await new Promise<void>((done) => {
      const timer = setTimeout(finish, 100)
      function finish() {
        clearTimeout(timer)
        turn.waiters.delete(finish)
        done()
      }
      turn.waiters.add(finish)
    })
}

const usesKey = (provider: string) =>
  provider !== 'claude-agent' && provider !== 'chatgpt'

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      part && typeof part === 'object' && 'text' in part
        ? String(part.text)
        : '',
    )
    .join('')
}

function diffOf(metadata: unknown): AssistantConfirmationDiff | undefined {
  const files = (metadata as { files?: unknown } | undefined)?.files
  if (!Array.isArray(files)) return
  const changed = files.filter(
    (f): f is { file: string; patch: string } =>
      typeof f?.file === 'string' && typeof f.patch === 'string',
  )
  if (!changed.length) return
  return {
    path: changed.map((f) => f.file).join(', '),
    patch: changed.map((f) => f.patch).join('\n'),
  }
}

const createSDK: typeof OpenCode.create = async (options) =>
  (await import('@opencode/sdk')).OpenCode.create(options)

function runtime(create: typeof OpenCode.create) {
  const turns = new Map<string, Active>()
  const bySession = new Map<string, Active>()
  let host: Promise<OpenCode.Interface> | undefined
  let provider = ''

  const quiet = {
    models: { fetch: false, snapshot: true },
    log: { emit: () => {} },
  } as const

  const logins = loginStore(process.env.Q3_AGENT_ACCOUNTS as string)

  function plugin(first: TurnSetup): Plugin.Plugin {
    const { config } = first
    const gateway =
      config.provider === 'openai-compatible' ? config.base_url : undefined
    const search =
      config.provider === 'claude-agent'
        ? 'claude-agent'
        : config.provider === 'chatgpt'
          ? 'openai'
          : undefined
    return {
      id: 'q3studio',
      async setup(ctx) {
        await ctx.agent.transform((editor) => {
          editor.update(agentName, (agent) => {
            agent.mode = 'primary'
            agent.description = 'Q3 Studio Assistant'
            agent.system = first.instructions
          })
          editor.default(agentName)
        })
        await ctx.provider.transform((editor) => {
          // HTTP, so that every request passes the fetch that authorizes it.
          editor.update('openai', (p) => {
            p.settings = { ...p.settings, transport: 'http', encoding: 'none' }
          })
          if (gateway) gatewayProvider(editor, gateway, true)
        })
        await ctx.websearch.transform((editor) => {
          editor.default.set(search ?? false)
        })
        await ctx.tool.transform((editor) => {
          // Registration, not the request filter, also covers compaction and
          // keeps the SDK from building Code Mode from its other tools.
          for (const tool of editor.list())
            if (!builtin.has(tool.id)) editor.remove(tool.id)
          for (const spec of first.tools)
            editor.add({
              name: spec.name,
              description: spec.description,
              options: { codemode: false },
              input: spec.input,
              execute: async (input, context) => {
                const turn = bySession.get(context.sessionID)
                if (!turn) throw new Error('No active turn.')
                const result = await ask<{ content: string }>(turn, {
                  method: 'execute',
                  data: { name: spec.name, callId: context.id, input },
                })
                return { content: result.content }
              },
            })
        })
        await ctx.session.hook('title', (event) => {
          event.result = 'Q3'
        })
        // The server owns retries and holds.
        await ctx.session.hook('retry', (event) => {
          event.decision = { retry: false }
        })
        async function gate(sessionID: string, kind: CallKind) {
          const turn = bySession.get(sessionID)
          if (!turn) throw new ModelFailure('invalid')
          await caughtUp(turn, () => turn.unsettled === 0)
          await ask(turn, { method: 'beforeCall', data: kind })
          turn.controller.signal.throwIfAborted()
          if (config.provider === 'claude-agent')
            try {
              await verifyClaudeProfile(turn.controller.signal)
            } catch (error) {
              if (error instanceof ModelFailure) turn.failure = error
              throw error
            }
          turn.unsettled++
          turn.reported = { input: false, output: false }
          turn.charge = undefined
        }
        const names = new Set(first.tools.map((t) => t.name))
        // Summary requests carry tools as well, including an `execute` stub.
        async function offer(tools: Record<string, unknown>) {
          const searching = search
            ? await ctx.websearch.providers().then(
                (value) =>
                  (Array.isArray(value) ? value : value.data).some(
                    (p) => p.id === search,
                  ),
                () => false,
              )
            : false
          for (const name of Object.keys(tools))
            if (
              !(builtin.has(name) || names.has(name)) ||
              (name === 'websearch' && !searching)
            )
              delete tools[name]
        }
        // After a crash the SDK asks the model to carry on with the failed
        // turn. Q3 ended that turn, so the request never reaches the model.
        const resumption = (part: unknown) =>
          textOf([part]).startsWith(
            'The server restarted while you were working.',
          )
        function withoutResumption<M extends { content: unknown }>(
          messages: M[],
        ): M[] {
          return messages.flatMap((message) => {
            const { content } = message
            if (!Array.isArray(content) || !content.some(resumption))
              return [message]
            const kept = content.filter((part) => !resumption(part))
            return kept.length ? [{ ...message, content: kept }] : []
          })
        }
        await ctx.session.hook('context', async (event) => {
          event.messages = withoutResumption(event.messages)
          await offer(event.tools)
          await gate(event.sessionID, 'primary')
        })
        await ctx.session.hook('compaction', async (event) => {
          event.messages = withoutResumption(event.messages)
          await offer(event.tools)
          await gate(event.sessionID, 'compaction')
        })
        // Replace the isolated worker environment with the user's.
        await ctx.shell.hook('create.before', (event) => {
          for (const name of [
            ...Object.keys(process.env),
            ...Object.keys(event.env),
          ])
            event.env[name] = undefined
          Object.assign(event.env, shellEnv)
        })
        await ctx.tool.hook('execute.before', async (event) => {
          const turn = bySession.get(event.sessionID)
          if (!turn) throw new Error('No active turn.')
          const input =
            event.input && typeof event.input === 'object'
              ? (event.input as Record<string, unknown>)
              : {}
          if (event.tool === 'shell') {
            // Background processes would outlive Stop and the turn.
            delete input.background
            if (typeof input.command === 'string')
              turn.commands.set(event.id, input.command)
          }
          // Text preceding the call arrives on the event stream first.
          await caughtUp(turn, () => turn.announced.has(event.id))
          turn.unfailed.set(event.id, { ended: false })
          emit(turn, {
            name: 'toolStart',
            data: { id: event.id, name: event.tool, input: event.input },
          })
        })
        await ctx.tool.hook('execute.after', (event) => {
          const turn = bySession.get(event.sessionID)
          if (!turn) return
          if (event.status === 'error') {
            turn.unfailed.delete(event.id)
            emit(turn, {
              name: 'toolEnd',
              data: {
                id: event.id,
                status: 'failed',
                reason: event.error.message,
              },
            })
            return
          }
          // `write` results carry no patch; its permission check does.
          const diff = diffOf(event.result.metadata) ?? turn.diffs.get(event.id)
          const output = textOf(event.result.content)
          turn.unfailed.set(event.id, { ended: true, output })
          emit(turn, {
            name: 'toolEnd',
            data: {
              id: event.id,
              status: 'completed',
              output,
              ...(diff && { diff }),
            },
          })
        })
        await ctx.permission.hook('evaluate', async (event) => {
          const turn = bySession.get(event.sessionID)
          event.effect = 'deny'
          if (!turn) return
          const callId = event.source?.id
          const proposed = diffOf(event.metadata)
          if (callId && proposed) turn.diffs.set(callId, proposed)
          const command = callId ? turn.commands.get(callId) : undefined
          const decision = await ask<{
            effect: 'allow' | 'deny' | 'ask'
            message?: string
          }>(turn, {
            method: 'evaluate',
            data: {
              request: {
                action: event.action,
                resources: [...event.resources],
                ...(command !== undefined && { command }),
              },
              ...(callId !== undefined && { callId }),
            },
          })
          event.effect = decision.effect
          if (decision.message !== undefined) event.message = decision.message
        })
        // Claude Code sends its own requests.
        if (config.provider === 'claude-agent') return
        await ctx.session.hook('http.request', async (event) => {
          const turn = bySession.get(event.sessionID)
          event.response = new Response(null, { status: 400 })
          if (!turn || turn.controller.signal.aborted) return
          const current = turn.setup
          try {
            const body = await event.request.clone().json()
            const response = await fetch(
              providerRequest(
                event.request,
                body,
                current.config,
                {
                  modelId: current.modelId,
                  signal: turn.controller.signal,
                },
                await turn.credentials?.current(),
              ),
            )
            if (!response.ok)
              turn.failure = await rejection(
                response,
                !usesKey(config.provider),
              )
            event.response = response.ok
              ? observeUsage(response, turn)
              : response
          } catch (error) {
            turn.failure =
              error instanceof ModelFailure
                ? error
                : new ModelFailure('interrupted')
          }
        })
      },
    }
  }

  /**
   * The shell hook names no session, so it takes the latest turn's environment,
   * which hides the credential variables configured by now.
   */
  let shellEnv: TurnSetup['shellEnv'] = {}
  /** Instructions and tools are registered once, when the host opens. */
  let registered: string | undefined
  /** The account the open host's sessions belong to. */
  let opened: string | undefined
  const lock = sharedLock(process.env.Q3_AGENT_DATABASE as string)
  /** Turns running on the open host. It is closed only when there are none. */
  let running = 0
  /** One turn at a time prepares the host. */
  let preparing = false

  async function closeHost() {
    await (await host?.catch(() => undefined))?.close()
    host = undefined
  }

  async function until(ready: () => boolean, signal: AbortSignal) {
    while (!ready()) {
      signal.throwIfAborted()
      await Bun.sleep(100)
    }
  }

  /**
   * Join the open host, or open one once the turns on the old one have ended.
   * Never open one account's SDK sessions for another.
   */
  async function joinHost(turn: Active) {
    const { setup } = turn
    const signal = turn.controller.signal
    const database = process.env.Q3_AGENT_DATABASE as string
    const offered = createHash('sha256')
      .update(JSON.stringify([setup.instructions, setup.tools]))
      .digest('hex')
    const source = credentialSource(setup, logins)
    turn.credentials = source
    await until(() => !preparing, signal)
    preparing = true
    try {
      const account = await source.account(signal)
      if (
        registered !== offered ||
        opened !== account ||
        accountOf(database) !== account
      ) {
        await until(() => running === 0, signal)
        await closeHost()
        registered = offered
        opened = account
        if (accountOf(database) !== account) {
          removeDatabase(database)
          writeFileSync(`${database}.account`, account, { mode: 0o600 })
        }
      }
      // Closing a file drops this process's locks on it, so not while open.
      if (!host) {
        createDatabase(database)
        host = open(setup, source).catch((error) => {
          host = undefined
          throw error
        })
      }
      const sdk = await host
      await source.register(sdk, signal)
      running++
      return sdk
    } finally {
      preparing = false
    }
  }

  async function open(setup: TurnSetup, source: CredentialSource) {
    provider = setup.config.provider
    const sdk = await create({
      ...quiet,
      database: { path: process.env.Q3_AGENT_DATABASE },
      config: {
        project: false,
        claude: false,
        content: JSON.stringify({
          // Background summaries would be unmetered until used.
          compaction: { background: false },
          // The SDK's desktop browser and its own skills are not Q3 tools.
          plugins: ['-opencode.browser'],
          policies: [{ action: 'skill.use', resource: '*', effect: 'deny' }],
        }),
      },
      plugins: [plugin(setup)],
      ...(source.fetch && { fetch: source.fetch }),
    })
    return sdk
  }

  async function model(sdk: OpenCode.Interface, turn: Active) {
    const { config, modelId, variant } = turn.setup
    const signal = turn.controller.signal
    if (provider === 'claude-agent' || provider === 'chatgpt') {
      const account = await subscriptionModels(sdk, provider, signal)
      if (!account.stored) throw new ModelFailure('auth')
      if (!account.models.includes(modelId)) throw new ModelFailure('invalid')
    }
    const providerID = integrationId(config)
    const selectedId =
      config.provider === 'openai-compatible' ? gatewayModel : modelId
    const find = async () =>
      chatModels(
        (await sdk.model.list(undefined, { signal })).data,
        providerID,
      ).find((m) => m.id === selectedId)
    let selected = await find()
    for (let i = 0; !selected && i < 60; i++) {
      await Bun.sleep(100)
      selected = await find()
    }
    if (!selected) throw new ModelFailure('invalid')
    const supported =
      variant !== undefined &&
      allowsReasoning(config) &&
      reasoningIds(selected).includes(variant)
    const price = selected.cost.find((c) => !c.tier)
    turn.rates =
      config.models?.[modelId]?.pricing ??
      (config.provider !== 'openai-compatible' &&
      price &&
      (price.input || price.output)
        ? {
            currency: 'USD',
            input: price.input,
            output: price.output,
            reasoning: price.output,
            cache_read: price.cache.read,
            cache_write: price.cache.write,
          }
        : undefined)
    return {
      providerID,
      id: selectedId,
      ...(supported && { variant }),
    }
  }

  async function session(
    sdk: OpenCode.Interface,
    turn: Active,
    ref: { providerID: string; id: string; variant?: string },
  ) {
    const { agentSessionId, root } = turn.setup
    if (agentSessionId) {
      const found = await sdk.sessions
        .get({ sessionID: agentSessionId })
        .catch(() => undefined)
      // A moved or copied project is seeded again, not left acting on the old one.
      if (found && found.location.directory === root) {
        // A turn cut off by a crash has already failed. Stop the SDK from
        // continuing it ahead of the next message.
        await sdk.sessions.interrupt({ sessionID: agentSessionId })
        await sdk.sessions.switchModel({
          sessionID: agentSessionId,
          model: ref,
        })
        return { id: agentSessionId, resumed: true }
      }
    }
    const created = await sdk.sessions.create({
      title: 'Q3',
      agent: agentName,
      model: ref,
      location: { directory: root },
      permissions: [{ action: '*', resource: '*', effect: 'ask' }],
    })
    return { id: created.id as string, resumed: false }
  }

  function usage(
    turn: Active,
    tokens:
      | {
          input: number
          output: number
          reasoning: number
          cache: { read: number; write: number }
        }
      | undefined,
  ): CallUsage {
    // SDK counters turn a missing provider value into zero.
    const known = (flag: boolean, value: number) =>
      flag || (!usesKey(provider) && value > 0)
    return {
      tokens: {
        ...(tokens && known(turn.reported.input, tokens.input)
          ? {
              input: tokens.input,
              cacheRead: tokens.cache.read,
              cacheWrite: tokens.cache.write,
              inputIncludesCache: false,
            }
          : {}),
        ...(tokens && known(turn.reported.output, tokens.output)
          ? { output: tokens.output, reasoning: tokens.reasoning }
          : {}),
      },
      ...(turn.charge && { charge: turn.charge }),
      ...(turn.rates && { rates: turn.rates }),
      subscription: !usesKey(provider),
    }
  }

  /**
   * The SDK can record a call as interrupted although its process here
   * finished, or end it without telling this worker. Its record is what the
   * model saw, so it decides.
   */
  async function reportInterrupted(sdk: OpenCode.Interface, turn: Active) {
    if (!turn.unfailed.size) return
    const errors = new Map<string, string | undefined>()
    const page = await sdk.message
      .list({ sessionID: turn.sessionID, order: 'desc', limit: 200 })
      .catch(() => undefined)
    for (const message of page?.data ?? [])
      if (message.type === 'assistant')
        // Providers may reuse call IDs, so only the newest one counts.
        for (const part of message.content)
          if (part.type === 'tool' && !errors.has(part.id))
            errors.set(
              part.id,
              part.state.status === 'error'
                ? part.state.error.message
                : undefined,
            )
    for (const [id, call] of turn.unfailed) {
      const error = errors.get(id)
      if (call.ended && error === undefined) continue
      emit(turn, {
        name: 'toolEnd',
        data: {
          id,
          status: 'failed',
          reason: error ?? 'Ended without returning a result.',
          ...(call.output !== undefined && { output: call.output }),
        },
      })
    }
  }

  async function run(turn: Active) {
    shellEnv = turn.setup.shellEnv
    const sdk = await joinHost(turn)
    try {
      await converse(sdk, turn)
    } finally {
      running--
    }
  }

  async function converse(sdk: OpenCode.Interface, turn: Active) {
    const { setup } = turn
    const signal = turn.controller.signal
    const ref = await model(sdk, turn)
    const { id: sessionID, resumed } = await session(sdk, turn, ref)
    turn.sessionID = sessionID
    bySession.set(sessionID, turn)
    emit(turn, { name: 'session', data: sessionID })
    const stop = new AbortController()
    const events = sdk.events.subscribe({
      signal: AbortSignal.any([signal, stop.signal]),
      types: [
        'session.text.delta',
        'session.tool.input.started',
        'session.step.ended',
        'session.step.failed',
        'session.compaction.ended',
        'session.compaction.failed',
        'session.inbox.delivered',
        'session.execution.succeeded',
        'session.execution.failed',
        'session.execution.interrupted',
        'permission.asked',
      ],
    })
    let started = false
    let finished = false
    const settle = (kind: CallKind, tokens: Parameters<typeof usage>[1]) => {
      if (turn.unsettled) turn.unsettled--
      emit(turn, {
        name: 'usage',
        data: { kind, usage: usage(turn, tokens) },
      })
    }
    try {
      for await (const event of events) {
        if (event.type === 'server.connected') {
          if (started) break
          started = true
          const context = resumed ? setup.missed : setup.history
          if (setup.variant !== undefined && ref.variant === undefined)
            emit(turn, { name: 'reasoningReset', data: null })
          turn.queued++
          await sdk.sessions.prompt(
            {
              sessionID,
              text: context ? `${context}\n\n${setup.prompt}` : setup.prompt,
            },
            { signal },
          )
          emit(turn, { name: 'delivered', data: null })
          continue
        }
        if (event.data.sessionID !== sessionID) continue
        if (event.type === 'session.text.delta')
          emit(turn, { name: 'text', data: event.data.delta })
        else if (event.type === 'session.tool.input.started')
          turn.announced.add(event.data.id)
        else if (event.type === 'session.step.ended')
          settle('primary', event.data.tokens)
        else if (event.type === 'session.step.failed')
          settle('primary', event.data.tokens)
        else if (event.type === 'session.compaction.ended')
          settle('compaction', event.data.tokens)
        else if (event.type === 'session.compaction.failed')
          settle('compaction', event.data.tokens)
        else if (event.type === 'session.inbox.delivered') {
          if (turn.queued) turn.queued--
        } else if (event.type === 'permission.asked') {
          const request = event.data
          const metadata = request.metadata as
            | { diff?: unknown; files?: unknown }
            | undefined
          const diff = diffOf(metadata)
          // Answered outside the loop so later events keep flowing.
          void ask<{ reply: 'once' | 'reject'; message?: string }>(turn, {
            method: 'permission',
            data: {
              requestId: request.id,
              action: request.action,
              resources: [...request.resources],
              ...(request.source && { callId: request.source.id }),
              ...(diff && { diff }),
            },
          })
            .then((answer) =>
              sdk.permission.reply({
                sessionID,
                requestID: request.id,
                decision: answer.reply,
                // Without a message the SDK ends the turn on a rejection.
                ...(answer.reply === 'reject' && {
                  message: answer.message ?? declined,
                }),
              }),
            )
            .catch(() => {})
        } else if (event.type === 'session.execution.succeeded') {
          if (turn.queued) continue
          finished = true
          turn.closing = true
          return
        } else {
          if (event.type === 'session.execution.failed' && !turn.failure) {
            const error = event.data.error
            if (
              error.status === 401 ||
              error.status === 403 ||
              /auth/i.test(error.type)
            )
              turn.failure = new ModelFailure('auth')
            else if (
              error.retryAfterMs !== undefined &&
              error.retryAfterMs >= 0 &&
              error.retryAfterMs < 8e15
            )
              turn.failure = new ModelFailure(
                'retry',
                new Date(Date.now() + error.retryAfterMs).toISOString(),
              )
          }
          break
        }
        for (const wake of [...turn.waiters]) wake()
      }
      throw turn.failure ?? new ModelFailure('interrupted')
    } finally {
      turn.closing = true
      stop.abort()
      if (!finished) {
        await sdk.sessions.interrupt({ sessionID }).catch(() => {})
        await sdk.shell
          .list({ location: { directory: setup.root } })
          .then((shells) =>
            Promise.all(
              shells.data
                // Another conversation's commands run here too.
                .filter((s) => s.metadata.sessionID === sessionID)
                .map((s) =>
                  sdk.shell.remove({
                    id: s.id,
                    location: { directory: setup.root },
                  }),
                ),
            ),
          )
          .catch(() => {})
      }
      // After Stop the server settles the calls itself.
      if (!signal.aborted) await reportInterrupted(sdk, turn)
      bySession.delete(sessionID)
    }
  }

  async function begin(id: string, setup: TurnSetup) {
    const turn: Active = {
      id,
      setup,
      sessionID: '',
      controller: new AbortController(),
      calls: new Map(),
      seq: 0,
      queued: 0,
      closing: false,
      unsettled: 0,
      commands: new Map(),
      diffs: new Map(),
      announced: new Set(),
      unfailed: new Map(),
      waiters: new Set(),
      reported: { input: false, output: false },
    }
    turns.set(id, turn)
    let release: (() => void) | undefined
    try {
      release = await lock(turn.controller.signal)
      await run(turn)
      release?.()
      send({ type: 'done', id })
    } catch (error) {
      const aborted = turn.controller.signal.aborted
      const failure =
        error instanceof ModelFailure || error instanceof AgentFailure
          ? error
          : turn.failure
      release?.()
      send({
        type: 'failed',
        id,
        kind: aborted ? 'interrupted' : (failure?.kind ?? 'invalid'),
        ...(failure instanceof ModelFailure &&
          failure.retryAt && { retryAt: failure.retryAt }),
        ...(failure instanceof AgentFailure &&
          failure.options.reason && { reason: failure.options.reason }),
      })
    } finally {
      turns.delete(id)
    }
  }

  return {
    async message(message: ParentMessage) {
      if (message.type === 'turn') return begin(message.id, message.turn)
      const turn = turns.get(message.id)
      if (message.type === 'steer') {
        let ok = false
        if (turn && !turn.closing && turn.sessionID && host) {
          turn.queued++
          ok = await (await host).sessions
            .prompt({
              sessionID: turn.sessionID,
              text: message.text,
              delivery: 'steer',
            })
            .then(
              () => true,
              () => {
                turn.queued--
                return false
              },
            )
        }
        send({ type: 'steered', id: message.id, seq: message.seq, ok })
        return
      }
      if (!turn) return
      if (message.type === 'result') {
        const call = turn.calls.get(message.seq)
        turn.calls.delete(message.seq)
        if (message.error !== undefined) call?.reject(new Error(message.error))
        else call?.resolve(message.value)
        return
      }
      turn.controller.abort()
      for (const call of turn.calls.values())
        call.reject(new Error('Turn stopped.'))
      turn.calls.clear()
    },
    async close() {
      for (const turn of turns.values()) turn.controller.abort()
      await (await host?.catch(() => undefined))?.close()
      await logins.close()
    },
  }
}

export function runAgentWorker(create = createSDK) {
  if (!process.send || !process.env.Q3_AGENT_DATABASE)
    throw new ModelFailure('invalid')
  const worker = runtime(create)
  process.on('message', (message: unknown) => {
    // Ignore anything that is not part of the protocol.
    if (isParentMessage(message)) void worker.message(message)
  })
  process.on('disconnect', async () => {
    try {
      await worker.close()
    } finally {
      process.exit(0)
    }
  })
}

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (
  !compiled &&
  import.meta.main &&
  process.send &&
  process.env.Q3_AGENT_DATABASE
)
  runAgentWorker()
