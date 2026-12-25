import { isDeepStrictEqual } from 'node:util'
import type {
  AssistantApi,
  AssistantEvent,
  AssistantMessage,
  AssistantOperation,
  AssistantState,
  AssistantSubmission,
  AssistantTurn,
} from '../../api/assistant'
import type { PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ProjectState } from '../persistence/project-state'
import { action, type Proposal, protocol } from './actions'
import { context, reference, sanitize } from './context'
import { type AssistantModel, Hold } from './model'
import type { Call, Decisions } from './types'

type Job = {
  user: AssistantMessage
  reply: Extract<AssistantMessage, { role: 'assistant' }>
  binding: unknown
  steers: { message: AssistantMessage; binding: unknown }[]
  controller: AbortController
  observations: unknown[]
  proposal?: { value: Proposal; request: unknown }
  declined: unknown[]
  requestId?: string
  continuation?: { model: string; retries: number }
}
const uuid = () => crypto.randomUUID()
function conflict(): never {
  throw new ApiError('CONFLICT', 'Assistant selection or turn has changed.')
}
function page<T extends { id: string }>(
  items: T[],
  { cursor, limit = 50 }: PageRequest = {},
) {
  const start =
    cursor === undefined ? 0 : items.findIndex((i) => i.id === cursor) + 1
  if (cursor !== undefined && !start) conflict()
  const rows = items.slice(start, start + limit)
  return {
    items: rows,
    nextCursor: start + limit < items.length ? rows.at(-1)?.id : undefined,
  }
}
export function assistant(
  state: ProjectState,
  call: Call,
  decisions: Decisions,
  ask: AssistantModel,
  emit: (event: AssistantEvent) => void,
) {
  const store = state.assistant
  store.interrupt()
  const queues = new Map<string, Job[]>()
  const running = new Set<Promise<void>>()
  let closed = false
  function transition(job: Job, next: AssistantState) {
    const { user, reply } = job
    const wasHeld = user.state.status === 'held'
    user.state = reply.state = next
    store.atomic(() => {
      store.put(user)
      for (const steer of job.steers) {
        steer.message.state = next
        store.put(steer.message)
      }
      if (
        wasHeld ||
        reply.text ||
        reply.operations?.length ||
        !['queued', 'running'].includes(next.status)
      )
        store.put(reply)
    })
    const turn: AssistantTurn = {
      sessionId: user.sessionId,
      turnId: user.turnId,
      state: next,
    }
    emit({ type: 'assistant.updated', turn })
    return turn
  }
  function publish(job: Job, operation: AssistantOperation) {
    const { reply } = job
    store.put(reply)
    emit({
      type: 'assistant.operation',
      sessionId: reply.sessionId,
      turnId: reply.turnId,
      messageId: reply.id,
      operation,
    })
  }
  function updateOperation(
    job: Job,
    status: AssistantOperation['status'],
    reason?: string,
  ) {
    const operations = job.reply.operations
    const current = operations?.at(-1)
    if (
      !operations ||
      !current ||
      (current.status !== 'running' && current.status !== 'confirmation')
    )
      return
    const operation: AssistantOperation = {
      id: current.id,
      label: current.label,
      status,
    }
    if (reason !== undefined) operation.reason = String(sanitize(reason))
    operations[operations.length - 1] = operation
    publish(job, operation)
  }
  function flush(job: Job, text: string) {
    if (!text || job.controller.signal.aborted) return
    const message = job.reply
    const offset = message.text.length
    message.text += text
    store.put(message)
    emit({
      type: 'assistant.delta',
      sessionId: message.sessionId,
      turnId: message.turnId,
      messageId: message.id,
      offset,
      text,
    })
  }
  function finish(job: Job, next: AssistantState) {
    const queue = queues.get(job.user.sessionId)
    if (!queue?.includes(job)) return
    const index = queue.indexOf(job)
    queue.splice(index, 1)
    transition(job, next)
    if (!queue.length) queues.delete(job.user.sessionId)
    else if (index === 0 && !closed && queue[0]) start(queue[0])
  }
  function failed(job: Job, error: unknown) {
    if (job.controller.signal.aborted) return
    if (error instanceof Hold) {
      job.requestId = error.request.requestId
      job.continuation = { model: error.request.model, retries: error.retries }
      transition(job, { status: 'held', request: error.request })
      return
    }
    const rejected =
      error instanceof ApiError &&
      [
        'PERMISSION_DENIED',
        'CONFLICT',
        'BLOCKED',
        'VALIDATION_ERROR',
        'NOT_FOUND',
      ].includes(error.code)
    const reason = rejected
      ? 'Operation rejected. Check the target, revision and permissions.'
      : 'Assistant request failed.'
    updateOperation(job, 'failed', reason)
    finish(job, { status: rejected ? 'rejected' : 'failed', reason })
  }
  async function run(job: Job) {
    const { signal } = job.controller
    const { sessionId, turnId } = job.user
    for (;;) {
      signal.throwIfAborted()
      const messages = store
        .messages(sessionId)
        .filter(
          (m) => m.turnId !== turnId && m.state.status !== 'queued' && m.text,
        )
        .map((m) => ({ role: m.role, text: m.text }))
      const guidance = job.steers.map((j) => ({
        message: j.message.text,
        binding: j.binding,
      }))
      const offset = job.reply.text.length
      const prompt = JSON.stringify(
        sanitize({
          ...protocol,
          reference:
            'Use operation reference for schemas, workflow reference and examples.',
          messages,
          binding: job.binding,
          user: job.user.text,
          observations: job.observations,
          guidance,
        }),
      )
      let buffer = ''
      const prefix = 'Q3_ACTION '
      const text = await ask(
        prompt,
        undefined,
        signal,
        sessionId,
        (chunk) => {
          buffer += chunk
          if (!buffer.startsWith(prefix) && !prefix.startsWith(buffer))
            flush(job, buffer.slice(job.reply.text.length - offset))
        },
        job.requestId,
        job.continuation,
        (request) => {
          // The active model loop owns this timer; do not start another job.
          signal.throwIfAborted()
          if (closed || queues.get(sessionId)?.[0] !== job) conflict()
          if (request) {
            job.requestId = request.requestId
            transition(job, { status: 'held', request })
          } else transition(job, { status: 'running' })
        },
      )
      signal.throwIfAborted()
      delete job.requestId
      delete job.continuation
      if (guidance.length !== job.steers.length) {
        job.observations.push({ priorResponse: text, interruptedBySteer: true })
        if (job.reply.text) flush(job, '\n')
        continue
      }
      if (!text.startsWith(prefix)) {
        if (!text.trim()) throw new Error('Empty Assistant reply')
        if (text.startsWith(job.reply.text.slice(offset)))
          flush(job, text.slice(job.reply.text.length - offset))
        finish(job, { status: 'completed' })
        return
      }
      if (
        job.observations.some(
          (o) =>
            typeof o === 'object' && o && 'request' in o && o.request === text,
        )
      )
        throw new ApiError('BLOCKED', 'Repeated operation.')
      const parsed = JSON.parse(text.slice(prefix.length))
      const request = { operation: parsed?.operation, input: parsed?.input }
      if (job.declined.some((prior) => isDeepStrictEqual(prior, request)))
        throw new ApiError('BLOCKED', 'Operation already declined.')
      const outcome = await action(
        text,
        (route, input, authorization, revision) => {
          signal.throwIfAborted()
          if (authorization && job.user.sessionId !== store.session().id)
            conflict()
          return call(route, input, authorization, revision)
        },
        decisions,
        reference,
        (label) => {
          signal.throwIfAborted()
          const operation: AssistantOperation = {
            id: uuid(),
            label: String(sanitize(label)),
            status: 'running',
          }
          job.reply.operations ??= []
          job.reply.operations.push(operation)
          publish(job, operation)
          signal.throwIfAborted()
        },
      )
      signal.throwIfAborted()
      if ('question' in outcome) {
        updateOperation(job, 'completed')
        flush(job, outcome.question)
        finish(job, { status: 'clarification', question: outcome.question })
        return
      }
      if ('proposal' in outcome) {
        const {
          target,
          prompt,
          title,
          description,
          confirmLabel,
          destructive,
          diff,
        } = outcome.proposal
        job.proposal = { value: outcome.proposal, request }
        updateOperation(job, 'confirmation')
        signal.throwIfAborted()
        transition(job, {
          status: 'confirmation',
          confirmationId: uuid(),
          target,
          prompt: String(sanitize(prompt)),
          title: String(sanitize(title)),
          description: String(sanitize(description)),
          confirmLabel,
          destructive,
          hasDiff: !!diff,
        })
        return
      }
      updateOperation(
        job,
        outcome.blocked === undefined ? 'completed' : 'failed',
        outcome.blocked,
      )
      job.observations.push({ request: text, result: outcome.result })
    }
  }
  function start(job: Job) {
    if (closed || job.controller.signal.aborted) return
    transition(job, { status: 'running' })
    const task = run(job)
      .catch((error) => failed(job, error))
      .finally(() => running.delete(task))
    running.add(task)
  }
  function all() {
    return [...queues.values()].flat()
  }
  async function submit(input: AssistantSubmission) {
    const { sessionId, message } = input
    if (!message.trim())
      throw new ApiError('VALIDATION_ERROR', 'Enter a message.')
    if (closed || store.session().id !== sessionId) conflict()
    const binding = await context(state, input.context, call)
    if (closed || store.session().id !== sessionId) conflict()
    const queue = queues.get(sessionId) ?? []
    const active = queue[0]
    const steer =
      input.delivery !== 'queue' && active?.user.state.status === 'running'
        ? active
        : undefined
    const base = {
      turnId: steer?.user.turnId ?? uuid(),
      sessionId,
      createdAt: new Date().toISOString(),
      state: { status: 'queued' as const },
    }
    const job: Job = {
      user: {
        ...base,
        role: 'user',
        context: input.context,
        delivery: input.delivery ?? 'steer',
        text: message,
        id: uuid(),
      },
      reply: { ...base, role: 'assistant', id: uuid(), text: '' },
      binding,
      steers: [],
      controller: new AbortController(),
      observations: [],
      declined: [],
    }
    if (steer) job.user.state = steer.user.state
    store.atomic(() => {
      store.put(job.user)
      if (store.draft(sessionId) === message) store.saveDraft('', sessionId)
    })
    if (steer) {
      steer.steers.push({ message: job.user, binding })
      return { sessionId, turnId: base.turnId, state: job.user.state }
    }
    queue.push(job)
    queues.set(sessionId, queue)
    if (queue.length === 1) start(job)
    else transition(job, { status: 'queued' })
    return { sessionId, turnId: base.turnId, state: job.user.state }
  }
  function stop(job: Job) {
    job.controller.abort()
    updateOperation(job, 'cancelled')
    finish(job, { status: 'stopped' })
  }
  function pending(id: string) {
    const job = all().find(
      (j) =>
        j.user.state.status === 'confirmation' &&
        j.user.state.confirmationId === id,
    )
    if (
      closed ||
      !job?.proposal ||
      job.controller.signal.aborted ||
      job.user.sessionId !== store.session().id
    )
      conflict()
    return { job, proposal: job.proposal.value, request: job.proposal.request }
  }
  const api: AssistantApi = {
    async getSession() {
      return store.session()
    },
    async listSessions(options) {
      return page(store.summaries(), options)
    },
    async listMessages(id, options) {
      store.session(id)
      return page(store.messages(id), options)
    },
    async getDraft() {
      return store.draft()
    },
    async saveDraft(value, sessionId) {
      store.saveDraft(value, sessionId)
    },
    async newSession() {
      return store.create()
    },
    async switchSession(sessionId) {
      return store.switchSession(sessionId)
    },
    async setModel(model) {
      if (model !== null && !/^[^/\\\s]+\/\S+$/.test(model))
        throw new ApiError('VALIDATION_ERROR', 'Invalid model reference.')
      const session = store.model(model)
      const current = queues.get(session.id)?.[0]
      if (
        current?.user.state.status === 'held' &&
        current.user.state.request.action === 'select_model'
      ) {
        delete current.requestId
        delete current.continuation
        start(current)
      }
      return session
    },
    send: submit,
    async stop(id) {
      const job = all().find((j) => j.user.turnId === id)
      if (!job) conflict()
      stop(job)
    },
    async getConfirmationDiff(id, options) {
      options?.signal?.throwIfAborted()
      const { proposal } = pending(id)
      if (!proposal.diff) conflict()
      const diff = await proposal.diff()
      options?.signal?.throwIfAborted()
      pending(id)
      return diff
    },
    async confirm(id, decision) {
      const { job, proposal, request } = pending(id)
      if (decision !== 'confirm' && decision !== 'cancel') conflict()
      delete job.proposal
      if (decision === 'cancel') {
        job.declined.push(request)
        job.observations.push({
          cancelled: proposal.target,
          result: 'User declined this operation. Do not repeat it.',
        })
        updateOperation(job, 'cancelled')
        start(job)
        return
      }
      transition(job, { status: 'running' })
      try {
        job.controller.signal.throwIfAborted()
        updateOperation(job, 'running')
        job.controller.signal.throwIfAborted()
        if (job.user.sessionId !== store.session().id) conflict()
        const value = await proposal.perform({
          kind: 'assistant_confirmation',
          id,
          revision: job.user.id,
        })
        if (job.controller.signal.aborted) return
        updateOperation(job, 'completed')
        job.observations.push({
          confirmed: proposal.target,
          result: value ?? 'Applied',
        })
        start(job)
      } catch (error) {
        failed(job, error)
        throw error
      }
    },
  }
  return {
    api,
    background: () => running.size > 0,
    reconnected(connectionId: string) {
      let resumed = false
      for (const queue of queues.values()) {
        const job = queue[0]
        if (
          job?.user.state.status !== 'held' ||
          job.user.state.request.action !== 'reconnect' ||
          job.user.state.request.connectionId !== connectionId
        )
          continue
        start(job)
        resumed = true
      }
      return resumed
    },
    retry(id: string) {
      const job = all().find(
        (j) => j.user.state.status === 'held' && j.requestId === id,
      )
      if (!job) return false
      if (
        job.user.state.status !== 'held' ||
        job.user.state.request.action !== 'retry'
      )
        conflict()
      job.reply.text = ''
      start(job)
      return true
    },
    resumeBudget() {
      for (const q of queues.values()) {
        const job = q[0]
        if (
          job?.user.state.status === 'held' &&
          job.user.state.request.action === 'wait' &&
          !job.user.state.request.retryAt
        )
          start(job)
      }
    },
    async close() {
      closed = true
      for (const job of all()) stop(job)
      await Promise.allSettled(running)
    },
  }
}
