import type { HeldModelRequest, SettingsApi } from '../../api/settings'
import type { UsageApi, UsageCall } from '../../api/usage'
import type { ProjectState } from '../persistence/project-state'
import { modelHold, waitUntil } from '../runtime/models/requests'
import { ModelFailure, type ModelSend } from '../runtime/models/types'
import { beforeCall, price } from '../runtime/usage'

export class Hold extends Error {
  constructor(
    readonly request: HeldModelRequest,
    readonly retries = 0,
  ) {
    super(request.reason)
  }
}

export class BudgetHold extends Hold {}

type Attribution =
  | { owner: 'assistant'; executionId?: string }
  | Pick<
      Extract<UsageCall, { owner: 'step' }>,
      | 'owner'
      | 'executionId'
      | 'flow'
      | 'stepId'
      | 'stepRunId'
      | 'taskInvocationId'
    >

export function assistantModel(
  state: ProjectState,
  settings: SettingsApi,
  usage: UsageApi,
  send: ModelSend,
  notify: () => void,
) {
  const dispatch = modelDispatch(state, usage, send, notify)
  return async (
    prompt: string,
    executionId: string | undefined,
    signal: AbortSignal,
    sessionId = state.assistant.session().id,
    onText: (s: string) => void = () => {},
    requestId: string = crypto.randomUUID(),
    continuation?: { model: string; retries: number },
    onRetryWait?: (request: HeldModelRequest | null) => void,
  ) => {
    const override =
      continuation?.model ?? state.assistant.session(sessionId).modelOverride
    const ref =
      override ??
      (await settings.get('user', { signal })).fields.find(
        (x) => x.path[0] === 'llm' && x.path[1] === 'model',
      )?.effective?.value
    return dispatch(
      { owner: 'assistant', executionId },
      ref,
      prompt,
      signal,
      requestId,
      onText,
      continuation?.retries,
      // Delegated decisions have an execution and their own JSON protocol.
      executionId === undefined,
      onRetryWait,
    )
  }
}

export function modelDispatch(
  state: ProjectState,
  usage: UsageApi,
  send: ModelSend,
  notify: () => void,
) {
  return async (
    attribution: Attribution,
    ref: unknown,
    prompt: string,
    signal: AbortSignal,
    requestId: string,
    onText: (s: string) => void = () => {},
    retries = 0,
    assistantActions = false,
    onRetryWait?: (request: HeldModelRequest | null) => void,
  ) => {
    const model = typeof ref === 'string' ? ref : ''
    const slash = model.indexOf('/')
    const connectionId = slash > 0 ? model.slice(0, slash) : ''
    const modelId = model.slice(slash + 1)
    const identity = { requestId, connectionId, model }
    if (!connectionId || !modelId)
      throw new Hold({
        ...identity,
        action: 'select_model',
        reason:
          attribution.owner === 'assistant'
            ? 'Select an Assistant model.'
            : 'Select a step model.',
      })
    const attempt = {
      connectionId,
      modelId,
      requestId,
      retries,
    }
    let resuming = false
    for (;;) {
      signal.throwIfAborted()
      const held =
        attribution.owner === 'step'
          ? !beforeCall(state, attribution.executionId, attribution.stepRunId)
          : (await usage.getBudget({ owner: 'assistant' }, { signal }))?.held
      signal.throwIfAborted()
      if (held) {
        if (attribution.owner === 'step') notify()
        throw new BudgetHold(
          {
            ...identity,
            action: 'wait',
            reason:
              attribution.owner === 'assistant'
                ? 'Assistant budget reached.'
                : 'Execution budget reached.',
          },
          attempt.retries,
        )
      }
      if (resuming) {
        onRetryWait?.(null)
        signal.throwIfAborted()
        resuming = false
      }
      const call: UsageCall = {
        ...attribution,
        id: crypto.randomUUID(),
        sessionId: state.session.id,
        requestId,
        connectionId,
        modelId,
        dispatchedAt: new Date().toISOString(),
        tokens: {},
        cost: { kind: 'unknown' },
      }
      state.usage.put(call)
      let streamed = false
      let retryAt: string
      try {
        const reply = await send({
          assistantActions,
          connectionId,
          modelId,
          prompt,
          signal,
          onText: (text) => {
            if (!signal.aborted) {
              streamed = true
              onText(text)
            }
          },
        })
        state.usage.put({ ...call, tokens: reply.tokens, cost: price(reply) })
        state.usage.quota(connectionId, { status: 'available' })
        signal.throwIfAborted()
        return reply.text
      } catch (error) {
        if (!(error instanceof ModelFailure)) throw error
        if (error.usage)
          state.usage.put({
            ...call,
            tokens: error.usage.tokens ?? {},
            cost: price(error.usage),
          })
        signal.throwIfAborted()
        const request = modelHold(attempt, error)
        if (error.kind === 'quota')
          state.usage.quota(connectionId, {
            status: 'exhausted',
            resetAt: request.quotaResetAt,
          })
        if (error.kind === 'retry')
          state.usage.quota(connectionId, {
            status: 'rate_limited',
            retryAt: request.retryAt,
          })
        if (streamed || !request.retryAt || request.action !== 'wait')
          throw new Hold(
            streamed ? { ...request, action: 'retry' } : request,
            attempt.retries,
          )
        retryAt = request.retryAt
        resuming = !!onRetryWait && Date.parse(retryAt) > Date.now()
        if (resuming) onRetryWait?.(request)
      } finally {
        notify()
      }
      await waitUntil(retryAt, signal)
    }
  }
}
export type AssistantModel = ReturnType<typeof assistantModel>
