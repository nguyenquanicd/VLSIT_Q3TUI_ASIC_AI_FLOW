import type {
  AssistantConfirmationDiff,
  AssistantDecision,
  AssistantMessage,
  AssistantOperation,
  AssistantState,
} from '../../api/assistant'
import { ApiError } from '../../api/error'
import type { AssistantStore } from '../persistence/assistant-store'
import { waitUntil } from '../runtime/models/requests'
import { ModelFailure } from '../runtime/models/types'
import {
  type Agent,
  AgentFailure,
  type AgentHandle,
  type AgentHost,
  type AgentTool,
  type CallKind,
  type CallUsage,
  type Confirmation,
  type PermissionDecision,
  type PermissionPolicy,
  type PermissionReply,
  type ToolContext,
  type ToolOutcome,
} from './agent'
import {
  bounded,
  continuation,
  describeCall,
  failureReason,
  historyText,
  permissionTitle,
  text,
  userPrompt,
} from './agent-format'
import { type AgentMeter, Hold } from './model'
import type { ReasoningSnapshot } from './reasoning'

export type AgentBrain = {
  agent: Agent
  meter: AgentMeter
  policy: PermissionPolicy
  tools: AgentTool[]
  instructions: string
  /** With `full`, confirmations of operations resolve without asking. */
  mode(): Promise<'ask' | 'full'>
}

type Reply = Extract<AssistantMessage, { role: 'assistant' }>
/** The parts of a queued turn that running the agent needs. */
export type TurnJob = {
  user: AssistantMessage
  reply: Reply
  binding: unknown
  steers: { message: AssistantMessage; binding: unknown }[]
  controller: AbortController
  requestId?: string
  selection?: ReasoningSnapshot
  retries?: number
  run?: Run
}

type Pending = {
  id: string
  operationId: string
  title: string
  reason: string
  detail: string
  destructive: boolean
  rule?: { action: string; pattern: string }
  diff?: () => Promise<AssistantConfirmationDiff>
  /** Recheck saved rules; a new one can cover a waiting request. */
  covered?: () => Promise<boolean>
  decide(decision: AssistantDecision, message?: string): void
}

/** State that survives holds and retries within one turn. */
export type Run = {
  handle?: AgentHandle
  /** Steers already part of the SDK session. */
  sent: number
  sending: Promise<void>
  delivered: boolean
  /** The running attempt has its prompt and can be steered. */
  started?: boolean
  /** Reply length when the current model call started. */
  mark: number
  newCall: boolean
  asks: Pending[]
  operations: Map<string, string>
  outcomes: Map<string, ToolOutcome>
  /** Tool input by call ID. */
  inputs: Map<string, unknown>
  /** Requests to ask the user, by call ID and action. */
  decisions: Map<string, Extract<PermissionDecision, { effect: 'ask' }>[]>
  /** One command is asked once, however often the SDK evaluates it. */
  answers: Map<string, Promise<PermissionReply>>
  declined: Set<string>
  /** The runtime's private temporary directory. */
  scratch?: string
  usage: Partial<Record<CallKind, (usage: CallUsage) => void>>
  clarify?: string
  resume?: () => void
  hold?: Hold
}

const uuid = () => crypto.randomUUID()
/** Reordered object keys do not make a different request. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort())
      : v,
  )
const commandless = 'This action needs your permission.'
const commandOf = (action: string, input: unknown) => {
  const command = (input as { command?: unknown } | undefined)?.command
  return action === 'shell' && typeof command === 'string' ? command : undefined
}

export function agentTurns(
  brain: AgentBrain,
  io: {
    store: AssistantStore
    selection(sessionId: string): ReasoningSnapshot
    resetReasoning(sessionId: string, selection: ReasoningSnapshot): void
    transition(job: TurnJob, next: AssistantState): void
    publish(job: TurnJob, operation: AssistantOperation): void
    flush(job: TurnJob, text: string): void
    finish(job: TurnJob, next: AssistantState): void
  },
) {
  const { store } = io
  const { agent, meter, policy, tools, instructions } = brain

  function create(): Run {
    return {
      sent: 0,
      sending: Promise.resolve(),
      delivered: false,
      mark: 0,
      newCall: false,
      asks: [],
      operations: new Map(),
      outcomes: new Map(),
      inputs: new Map(),
      decisions: new Map(),
      answers: new Map(),
      declined: new Set(),
      usage: {},
    }
  }

  function update(
    job: TurnJob,
    id: string | undefined,
    change: Partial<AssistantOperation>,
  ) {
    const operations = job.reply.operations
    const index = operations?.findIndex((op) => op.id === id) ?? -1
    const current = operations?.[index]
    if (
      !operations ||
      !current ||
      (current.status !== 'running' && current.status !== 'confirmation')
    )
      return
    const next = { ...current, ...change }
    if (next.reason === undefined) delete next.reason
    operations[index] = next
    io.publish(job, next)
  }
  function add(
    job: TurnJob,
    described: Pick<AssistantOperation, 'kind' | 'label' | 'detail'>,
  ) {
    const operation: AssistantOperation = {
      id: uuid(),
      status: 'running',
      ...described,
      textOffset: job.reply.text.length,
      hasOutput: false,
      hasDiff: false,
    }
    job.reply.operations ??= []
    job.reply.operations.push(operation)
    io.publish(job, operation)
    return operation.id
  }
  /** Keep bounded output and a diff that passes the credential check. */
  function record(
    id: string,
    output: string | undefined,
    diff: AssistantConfirmationDiff | undefined,
  ) {
    const saved = output ? bounded(output) : undefined
    if (saved) store.saveOutput(id, saved.text, saved.truncated)
    const safe = diff && text(diff.patch) === diff.patch.toWellFormed()
    if (safe) store.saveDiff(id, diff)
    return {
      ...(saved && { hasOutput: true }),
      ...(safe && { hasDiff: true }),
    }
  }

  function present(job: TurnJob) {
    const ask = job.run?.asks[0]
    if (!ask) return io.transition(job, { status: 'running' })
    update(job, ask.operationId, { status: 'confirmation' })
    io.transition(job, {
      status: 'confirmation',
      confirmationId: ask.id,
      operationId: ask.operationId,
      title: text(ask.title),
      reason: text(ask.reason),
      detail: text(ask.detail),
      destructive: ask.destructive,
      hasDiff: !!ask.diff,
      ...(ask.rule && { rule: ask.rule.pattern }),
    })
  }
  /** One request is shown at a time; the others wait in order. */
  function enqueue(job: TurnJob, run: Run, ask: Pending) {
    run.asks.push(ask)
    if (run.asks.length === 1) present(job)
  }

  function confirm(
    job: TurnJob,
    signal: AbortSignal,
    ask: Omit<Pending, 'decide' | 'id'>,
    id = uuid(),
  ) {
    const run = job.run as Run
    return new Promise<{ decision: AssistantDecision; message?: string }>(
      (resolve, reject) => {
        signal.throwIfAborted()
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        enqueue(job, run, {
          ...ask,
          id,
          decide(decision, message) {
            signal.removeEventListener('abort', abort)
            resolve({ decision, message })
          },
        })
      },
    )
  }

  async function decide(
    job: TurnJob,
    decision: AssistantDecision,
    message?: string,
  ) {
    const run = job.run as Run
    const ask = run.asks[0] as Pending
    if (decision === 'always') {
      if (!ask.rule) throw new ApiError('VALIDATION_ERROR', 'Invalid decision.')
      store.addRule(ask.rule.action, ask.rule.pattern)
    }
    run.asks.shift()
    if (decision === 'reject')
      update(job, ask.operationId, { status: 'cancelled' })
    else update(job, ask.operationId, { status: 'running' })
    ask.decide(decision, message)
    if (decision === 'always')
      for (const waiting of [...run.asks]) {
        if (!(await waiting.covered?.()) || !run.asks.includes(waiting))
          continue
        run.asks.splice(run.asks.indexOf(waiting), 1)
        update(job, waiting.operationId, { status: 'running' })
        waiting.decide('once')
      }
    if (!job.controller.signal.aborted) present(job)
  }

  const key = (action: string, call?: string) => JSON.stringify([call, action])

  function host(
    job: TurnJob,
    run: Run,
    connectionId: string,
    modelId: string,
  ): Omit<AgentHost, 'delivered'> {
    const { signal } = job.controller
    const { sessionId, turnId } = job.user
    const live = () => signal.throwIfAborted()
    const operationFor = (callId: string | undefined, label: string) => {
      const known =
        callId === undefined ? undefined : run.operations.get(callId)
      if (known) return known
      const id = add(job, { kind: 'operation', label })
      if (callId !== undefined) run.operations.set(callId, id)
      return id
    }
    async function budget() {
      let held = false
      while (await meter.held(signal)) {
        live()
        held = true
        io.transition(job, {
          status: 'held',
          request: {
            requestId: job.requestId as string,
            connectionId,
            model: `${connectionId}/${modelId}`,
            action: 'wait',
            reason: 'Assistant budget reached.',
          },
        })
        const gate = Promise.withResolvers<void>()
        const abort = () => gate.reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        run.resume = gate.resolve
        try {
          await gate.promise
        } finally {
          run.resume = undefined
          signal.removeEventListener('abort', abort)
        }
      }
      live()
      if (held) io.transition(job, { status: 'running' })
    }
    return {
      reasoningReset() {
        const selection = job.selection
        if (signal.aborted || selection?.variant === undefined) return
        // Only a confirmed dispatch-time fallback can replace this turn's pin.
        job.selection = { model: selection.model }
        io.resetReasoning(sessionId, selection)
      },
      session(id) {
        store.saveAgentSession(sessionId, connectionId, id)
      },
      scratch(directory) {
        run.scratch = directory
      },
      async beforeCall(kind) {
        await budget()
        if (kind === 'primary') {
          run.mark = job.reply.text.length
          run.newCall = true
        }
        run.usage[kind] = meter.dispatch(
          connectionId,
          modelId,
          job.requestId as string,
        )
      },
      usage(kind, usage) {
        run.usage[kind]?.(usage)
        delete run.usage[kind]
      },
      text(delta) {
        const separate =
          run.newCall && job.reply.text && !job.reply.text.endsWith('\n')
        run.newCall = false
        io.flush(job, separate ? `\n\n${delta}` : delta)
      },
      toolStart({ id, name, input }) {
        live()
        const tool = tools.find((t) => t.name === name)
        const described = tool
          ? {
              kind: tool.kind ?? ('operation' as const),
              ...(tool.describe?.(input) ?? { label: name }),
            }
          : describeCall(name, input)
        run.inputs.set(id, input)
        run.operations.set(id, add(job, described))
      },
      toolEnd({ id, status, output, reason, diff }) {
        const operationId = run.operations.get(id)
        if (!operationId) return
        const outcome = run.outcomes.get(id)
        const failed = outcome?.failed ?? reason
        const recorded = record(
          operationId,
          output ?? outcome?.content ?? reason,
          status === 'completed' && !outcome?.failed && !outcome?.cancelled
            ? (outcome?.diff ?? diff)
            : undefined,
        )
        const next = outcome?.cancelled
          ? 'cancelled'
          : failed !== undefined || status === 'failed'
            ? 'failed'
            : 'completed'
        update(job, operationId, {
          status: next,
          reason:
            next === 'failed'
              ? text(failed ?? 'Failed.').slice(0, 2000)
              : undefined,
          ...recorded,
        })
      },
      async evaluate(request, callId) {
        live()
        const { action, resources } = request
        const input = callId === undefined ? undefined : run.inputs.get(callId)
        const command = commandOf(action, input) ?? request.command
        const identity = JSON.stringify([
          action,
          command ?? resources.join('\n'),
        ])
        if (run.declined.has(identity))
          return { effect: 'deny', message: 'The user rejected this action.' }
        const decision = await policy({
          ...request,
          sessionId,
          ...(input !== undefined && { input }),
          ...(run.scratch !== undefined && { scratch: run.scratch }),
        })
        if (decision.effect === 'ask') {
          const asks = run.decisions.get(key(action, callId)) ?? []
          run.decisions.set(key(action, callId), [...asks, decision])
        }
        return {
          effect: decision.effect,
          ...(decision.effect !== 'allow' && { message: decision.reason }),
        }
      },
      async permission(ask): Promise<PermissionReply> {
        live()
        const { action, resources, callId } = ask
        const input = callId === undefined ? undefined : run.inputs.get(callId)
        const command = commandOf(action, input)
        const identity = JSON.stringify([
          action,
          command ?? resources.join('\n'),
        ])
        const once = command === undefined ? undefined : key(identity, callId)
        const known = once === undefined ? undefined : run.answers.get(once)
        if (known) return known
        const asks = run.decisions.get(key(action, callId)) ?? []
        // One saved rule must cover everything that is asked together.
        const rules = new Set(asks.map((a) => a.rule))
        const [rule] = rules
        const operationId = operationFor(callId, permissionTitle(action))
        const { diff } = ask
        const reply = confirm(job, signal, {
          operationId,
          title: permissionTitle(action),
          reason: asks[0]?.reason ?? commandless,
          detail: command ?? (resources.join('\n') || action),
          destructive: asks.some((a) => a.destructive),
          ...(rules.size === 1 &&
            rule !== undefined && { rule: { action, pattern: rule } }),
          ...(diff &&
            text(diff.patch) === diff.patch.toWellFormed() && {
              diff: async () => diff,
            }),
          covered: async () =>
            (
              await policy({
                action,
                resources,
                sessionId,
                ...(command !== undefined && { command }),
                ...(input !== undefined && { input }),
                ...(run.scratch !== undefined && { scratch: run.scratch }),
              })
            ).effect === 'allow',
        }).then((answer): PermissionReply => {
          if (answer.decision !== 'reject') return { reply: 'once' }
          run.declined.add(identity)
          return {
            reply: 'reject',
            ...(answer.message !== undefined && { message: answer.message }),
          }
        })
        if (once !== undefined) run.answers.set(once, reply)
        return reply
      },
      async execute(name, callId, input, stop) {
        live()
        const tool = tools.find((t) => t.name === name)
        if (!tool) return { content: 'Unknown tool.', failed: 'Unknown tool.' }
        const operationId = operationFor(callId, name)
        const identity = canonical(['tool', name, input])
        const context: ToolContext = {
          signal: AbortSignal.any([signal, stop]),
          sessionId,
          turnId,
          clarify(question) {
            run.clarify = text(question)
          },
          async confirm(request): Promise<Confirmation> {
            const id = uuid()
            const { diff, ...rest } = request
            const full = (await brain.mode()) === 'full'
            context.signal.throwIfAborted()
            const answer: { decision: AssistantDecision; message?: string } =
              full
                ? { decision: 'once' }
                : await confirm(
                    job,
                    context.signal,
                    { ...rest, operationId, ...(diff && { diff }) },
                    id,
                  )
            if (answer.decision === 'reject')
              return {
                allowed: false,
                ...(answer.message !== undefined && {
                  message: answer.message,
                }),
              }
            // Only the user's own decision is tied to the shown conversation.
            if (!full && sessionId !== store.session().id)
              throw new ApiError(
                'CONFLICT',
                'Assistant selection or turn has changed.',
              )
            return {
              allowed: true,
              authorization: {
                kind: 'assistant_confirmation',
                id,
                revision: job.user.id,
              },
            }
          },
        }
        let outcome: ToolOutcome
        if (run.declined.has(identity)) {
          const reason = 'The user rejected this operation.'
          outcome = { content: reason, failed: reason }
        } else
          try {
            outcome = await tool.run(input, context)
          } catch (error) {
            context.signal.throwIfAborted()
            const reason = failureReason(error)
            outcome = { content: reason, failed: reason }
          }
        context.signal.throwIfAborted()
        if (outcome.cancelled) run.declined.add(identity)
        outcome = { ...outcome, content: bounded(outcome.content).text }
        run.outcomes.set(callId, outcome)
        return {
          content: outcome.content,
          ...(outcome.failed !== undefined && { failed: outcome.failed }),
        }
      },
    }
  }

  /** Deliver steered messages in order to the running SDK session. */
  function steer(job: TurnJob) {
    const run = job.run
    if (!run) return
    run.sending = run.sending.then(async () => {
      for (;;) {
        const next = job.steers[run.sent]
        // Until then the message may still be part of the starting prompt.
        if (!next || !run.handle || !run.started) return
        const accepted = await run.handle.steer(
          userPrompt(next.message.text, next.binding),
        )
        if (!accepted) return
        run.sent++
      }
    })
  }

  async function execute(job: TurnJob) {
    const { signal } = job.controller
    const { sessionId, turnId } = job.user
    job.run ??= create()
    const run = job.run
    for (;;) {
      signal.throwIfAborted()
      job.selection ??= io.selection(sessionId)
      const { model: ref, variant } = job.selection
      job.requestId ??= uuid()
      const requestId = job.requestId
      const slash = ref.indexOf('/')
      const connectionId = slash > 0 ? ref.slice(0, slash) : ''
      const modelId = ref.slice(slash + 1)
      const retries = job.retries ?? 0
      const identity = { requestId, connectionId, model: ref }
      if (!connectionId || !modelId)
        throw new Hold({
          ...identity,
          action: 'select_model',
          reason: 'Select an Assistant model.',
        })
      if (await meter.held(signal))
        throw new Hold(
          { ...identity, action: 'wait', reason: 'Assistant budget reached.' },
          retries,
        )
      signal.throwIfAborted()
      const saved = store.agentSession(sessionId, connectionId)
      const messages = store.messages(sessionId)
      const earlier = messages.filter(
        (m) => m.turnId !== turnId && m.state.status !== 'queued' && m.text,
      )
      const seen = saved?.seen
        ? messages.findIndex((m) => m.id === saved.seen)
        : -1
      const unseen = new Set(messages.slice(seen + 1).map((m) => m.id))
      const output = (id: string) => store.output(id)?.text
      // Everything not yet in the session, in submission order.
      const waiting = job.steers.slice(run.sent)
      const fresh = [
        ...(run.delivered ? [] : [{ message: job.user, binding: job.binding }]),
        ...waiting,
      ]
      const prompt = fresh.length
        ? fresh.map((f) => userPrompt(f.message.text, f.binding)).join('\n\n')
        : continuation
      const steered = job.steers.length
      run.started = false
      // A replacement session also needs what this turn already did.
      const current = run.delivered
        ? messages.filter((m) => m.turnId === turnId)
        : []
      run.handle = agent.start(
        {
          connectionId,
          modelId,
          ...(variant !== undefined && { variant }),
          ...(saved && { agentSessionId: saved.id }),
          prompt,
          history: historyText([...earlier, ...current], output),
          missed: saved
            ? historyText(
                earlier.filter((m) => unseen.has(m.id)),
                output,
              )
            : '',
          instructions,
          tools: tools.map(({ name, description, input }) => ({
            name,
            description,
            input,
          })),
          signal,
        },
        {
          ...host(job, run, connectionId, modelId),
          delivered() {
            run.delivered = true
            run.started = true
            run.sent = Math.max(run.sent, steered)
            store.seenByAgent(sessionId, connectionId, job.reply.id)
            steer(job)
          },
        },
      )
      try {
        await run.handle.done
      } catch (error) {
        run.handle = undefined
        signal.throwIfAborted()
        if (!(error instanceof AgentFailure)) throw error
        for (const op of job.reply.operations ?? [])
          update(job, op.id, {
            status: 'failed',
            reason: 'The model request did not finish.',
          })
        run.asks.length = 0
        if (error.options.reason) {
          io.finish(job, { status: 'failed', reason: error.options.reason })
          return
        }
        const streamed = job.reply.text.length > run.mark
        const attempt = { connectionId, modelId, requestId, retries }
        const request = meter.failed(
          attempt,
          new ModelFailure(error.kind, error.options.retryAt),
        )
        job.retries = attempt.retries
        if (streamed || !request.retryAt || request.action !== 'wait')
          throw new Hold(
            streamed ? { ...request, action: 'retry' } : request,
            attempt.retries,
          )
        // A time already reached is retried without announcing a hold.
        if (Date.parse(request.retryAt) > Date.now()) {
          io.transition(job, { status: 'held', request })
          await waitUntil(request.retryAt, signal)
          io.transition(job, { status: 'running' })
        }
        continue
      }
      await run.sending
      run.handle = undefined
      signal.throwIfAborted()
      // A message can arrive after the SDK session already finished.
      if (job.steers.length > run.sent) continue
      delete job.requestId
      for (const op of job.reply.operations ?? [])
        update(job, op.id, {
          status: 'failed',
          reason: 'The tool did not report a result.',
        })
      if (run.clarify) {
        if (!job.reply.text.includes(run.clarify))
          io.flush(job, `${job.reply.text ? '\n\n' : ''}${run.clarify}`)
        io.finish(job, { status: 'clarification', question: run.clarify })
      } else if (!job.reply.text.trim() && !job.reply.operations?.length)
        io.finish(job, { status: 'failed', reason: 'Empty Assistant reply.' })
      else io.finish(job, { status: 'completed' })
      return
    }
  }

  return {
    execute,
    steer,
    pending(job: TurnJob) {
      return job.run?.asks[0]
    },
    decide,
    /** Retry drops the partial text of the failed model call. */
    rewind(job: TurnJob) {
      if (job.run) job.reply.text = job.reply.text.slice(0, job.run.mark)
    },
    /** A budget change can release a turn held between model calls. */
    resume(job: TurnJob) {
      const resume = job.run?.resume
      resume?.()
      return !!resume
    },
  }
}
