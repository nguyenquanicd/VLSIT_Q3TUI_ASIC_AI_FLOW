import {
  type AssistantApi,
  type AssistantEvent,
  type AssistantOperation,
  type AssistantState,
  type AssistantSubmission,
  type AssistantTurn,
  assistantMessageLimit,
  assistantOutputLimit,
  isAssistantModelRef,
} from '../../api/assistant'
import type { PageRequest, RequestOptions } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ProjectState } from '../persistence/project-state'
import { type AgentBrain, agentTurns, type TurnJob } from './agent-turn'
import { context, sanitize } from './context'
import { Hold } from './model'
import { assistantReasoning, type ReasoningCatalog } from './reasoning'
import type { Call } from './types'

type Job = TurnJob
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
  brain: AgentBrain,
  emit: (event: AssistantEvent) => void,
  models: {
    inherited: () => string | null | undefined
    variants: ReasoningCatalog
    cachedModels?: (id: string, options?: RequestOptions) => Promise<string[]>
    reasoningChanged?: () => void
  },
) {
  const store = state.assistant
  store.interrupt()
  const queues = new Map<string, Job[]>()
  const running = new Set<Promise<void>>()
  let closed = false
  const reasoning = assistantReasoning(
    store,
    models.inherited,
    models.variants,
    () => closed,
  )
  const turns = agentTurns(brain, {
    store,
    selection: reasoning.snapshot,
    resetReasoning: (sessionId, selection) => {
      if (reasoning.reset(sessionId, selection)) models.reasoningChanged?.()
    },
    transition: (job, next) => void transition(job, next),
    publish,
    flush,
    finish,
  })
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
  /** Ends every operation still active, however many there are. */
  function settle(job: Job, status: 'failed' | 'cancelled', reason?: string) {
    const operations = job.reply.operations ?? []
    for (const [index, current] of operations.entries()) {
      if (current.status !== 'running' && current.status !== 'confirmation')
        continue
      const operation: AssistantOperation = { ...current, status }
      delete operation.reason
      if (reason !== undefined) operation.reason = String(sanitize(reason))
      operations[index] = operation
      publish(job, operation)
    }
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
    const index = queue?.indexOf(job) ?? -1
    if (!queue || index < 0) return
    queue.splice(index, 1)
    transition(job, next)
    if (!queue.length) queues.delete(job.user.sessionId)
    else if (index === 0 && !closed && queue[0]) start(queue[0])
  }
  function failed(job: Job, error: unknown) {
    if (job.controller.signal.aborted) return
    if (error instanceof Hold) {
      job.requestId = error.request.requestId
      job.retries = error.retries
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
    settle(job, 'failed', reason)
    finish(job, { status: rejected ? 'rejected' : 'failed', reason })
  }
  function start(job: Job) {
    if (closed || job.controller.signal.aborted) return
    transition(job, { status: 'running' })
    const task = turns
      .execute(job)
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
    // A turn waiting for permission still has its next model call ahead.
    const steer =
      input.delivery !== 'queue' &&
      ['running', 'confirmation'].includes(active?.user.state.status ?? '')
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
    }
    if (steer) job.user.state = steer.user.state
    store.atomic(() => {
      store.put(job.user)
      if (store.draft(sessionId) === message) store.saveDraft('', sessionId)
    })
    if (steer) {
      steer.steers.push({ message: job.user, binding })
      turns.steer(steer)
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
    settle(job, 'cancelled')
    finish(job, { status: 'stopped' })
  }
  function waiting(id: string) {
    const job = all().find(
      (j) =>
        j.user.state.status === 'confirmation' &&
        j.user.state.confirmationId === id,
    )
    if (
      closed ||
      !job ||
      job.controller.signal.aborted ||
      job.user.sessionId !== store.session().id
    )
      conflict()
    return job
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
    newSession: async () => reasoning.create(),
    async switchSession(sessionId) {
      const previous = store.session().id
      const session = store.switchSession(sessionId)
      if (previous !== sessionId) reasoning.changedSession()
      return session
    },
    async setModel(model) {
      if (model !== null && !isAssistantModelRef(model))
        throw new ApiError('VALIDATION_ERROR', 'Invalid model reference.')
      const session = reasoning.setModel(model)
      const current = queues.get(session.id)?.[0]
      if (
        current?.user.state.status === 'held' &&
        current.user.state.request.action === 'select_model'
      ) {
        delete current.requestId
        delete current.selection
        delete current.retries
        start(current)
      }
      return session
    },
    getReasoning: reasoning.get,
    setReasoning: reasoning.set,
    async cachedModels(id, options) {
      options?.signal?.throwIfAborted()
      const refs = (await models.cachedModels?.(id, options)) ?? []
      options?.signal?.throwIfAborted()
      return [
        ...new Set(
          refs.filter(
            (ref) => isAssistantModelRef(ref) && ref.startsWith(`${id}/`),
          ),
        ),
      ]
    },
    send: submit,
    async stop(id) {
      const job = all().find((j) => j.user.turnId === id)
      if (!job) conflict()
      stop(job)
    },
    async getConfirmationDiff(id, options) {
      options?.signal?.throwIfAborted()
      const source = turns.pending(waiting(id))
      if (!source?.diff) conflict()
      const diff = await source.diff()
      options?.signal?.throwIfAborted()
      waiting(id)
      return diff
    },
    async confirm(id, decision, message) {
      const job = waiting(id)
      if (
        !['once', 'always', 'reject'].includes(decision) ||
        turns.pending(job)?.id !== id
      )
        throw new ApiError('VALIDATION_ERROR', 'Invalid decision.')
      if (
        message !== undefined &&
        (decision !== 'reject' ||
          !message.trim() ||
          message.length > assistantMessageLimit)
      )
        throw new ApiError('VALIDATION_ERROR', 'Invalid rejection message.')
      await turns.decide(job, decision, message)
    },
    async getOperationOutput(operationId, range, options) {
      options?.signal?.throwIfAborted()
      const offset = range?.offset ?? 0
      const limit = range?.limit ?? assistantOutputLimit
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 2 ||
        limit > assistantOutputLimit
      )
        throw new ApiError('VALIDATION_ERROR', 'Invalid output range.')
      const output = store.output(operationId)
      if (!output)
        throw new ApiError('NOT_FOUND', 'Operation output not found.')
      let end = Math.min(output.text.length, offset + limit)
      // Keep a surrogate pair in one page.
      const last = output.text.charCodeAt(end - 1)
      if (end < output.text.length && last >= 0xd800 && last <= 0xdbff) end--
      return {
        text: output.text.slice(offset, end),
        ...(end < output.text.length && { nextOffset: end }),
        truncated: output.truncated,
      }
    },
    async getOperationDiff(operationId) {
      return store.diff(operationId)
    },
    async listPermissionRules() {
      return store.rules()
    },
    async removePermissionRule(id) {
      store.removeRule(id)
    },
  }
  return {
    api,
    setReasoning: reasoning.set,
    settingsChanged: reasoning.settingsChanged,
    // A turn waiting for the user does not keep the server busy.
    background: () =>
      [...queues.values()].some(([job]) => {
        const state = job?.user.state
        return (
          state?.status === 'running' ||
          (state?.status === 'held' && !!state.request.retryAt)
        )
      }),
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
      // Keep the text preceding recorded operations so their offsets stay valid.
      turns.rewind(job)
      start(job)
      return true
    },
    resumeBudget() {
      for (const q of queues.values()) {
        const job = q[0]
        if (
          job?.user.state.status === 'held' &&
          job.user.state.request.action === 'wait' &&
          !job.user.state.request.retryAt &&
          !turns.resume(job)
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
