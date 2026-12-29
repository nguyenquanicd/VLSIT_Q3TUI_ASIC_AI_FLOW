import { isAssistantModelRef } from '../../api/assistant'
import type {
  HeldModelRequest,
  SettingField,
  SettingsApi,
} from '../../api/settings'
import type { UsageApi, UsageCall } from '../../api/usage'
import type { ProjectState } from '../persistence/project-state'
import { modelHold, waitUntil } from '../runtime/models/requests'
import { modelIdentity } from '../runtime/models/step-selection'
import { ModelFailure, type ModelSend } from '../runtime/models/types'
import { beforeCall, price } from '../runtime/usage'
import type { CallUsage } from './agent'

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
    onRetryWait?: (request: HeldModelRequest | null) => void,
  ) => {
    let resuming = false
    for (;;) {
      signal.throwIfAborted()
      const selection =
        attribution.owner === 'step'
          ? state.models.stepSelection(
              attribution.executionId,
              attribution.stepId,
            )
          : null
      const { model, connectionId, modelId } = modelIdentity(
        selection?.model ?? ref,
      )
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
          retries,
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
          connectionId,
          modelId,
          ...(selection?.variant && { variant: selection.variant }),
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
        const attempt = { connectionId, modelId, requestId, retries }
        const request = modelHold(attempt, error)
        retries = attempt.retries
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
            retries,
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

export function configuredAssistantModel(
  fields: SettingField[],
): string | null {
  const value = fields.find((x) => x.path[0] === 'llm' && x.path[1] === 'model')
    ?.effective?.value
  return isAssistantModelRef(value) ? value : null
}

/** Accounting of an agent turn: one record and budget check per model call. */
export function agentMeter(
  state: ProjectState,
  usage: UsageApi,
  notify: () => void,
) {
  return {
    async held(signal: AbortSignal) {
      return !!(await usage.getBudget({ owner: 'assistant' }, { signal }))?.held
    },
    /** Record the dispatch. The returned function adds what was reported. */
    dispatch(connectionId: string, modelId: string, requestId: string) {
      const call: UsageCall = {
        owner: 'assistant',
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
      notify()
      return (reply: CallUsage) => {
        state.usage.put({ ...call, tokens: reply.tokens, cost: price(reply) })
        state.usage.quota(connectionId, { status: 'available' })
        notify()
      }
    },
    /** The same retry and quota rules as other model requests. */
    failed(
      attempt: Parameters<typeof modelHold>[0],
      error: ModelFailure,
    ): HeldModelRequest {
      const request = modelHold(attempt, error)
      if (error.kind === 'quota')
        state.usage.quota(attempt.connectionId, {
          status: 'exhausted',
          resetAt: request.quotaResetAt,
        })
      if (error.kind === 'retry')
        state.usage.quota(attempt.connectionId, {
          status: 'rate_limited',
          retryAt: request.retryAt,
        })
      notify()
      return request
    },
  }
}
export type AgentMeter = ReturnType<typeof agentMeter>
