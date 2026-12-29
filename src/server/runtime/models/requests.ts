import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ApiError } from '../../../api/error'
import type { HeldModelRequest } from '../../../api/settings'
import type { UsageCall } from '../../../api/usage'
import type { ModelCheckpoint } from '../../persistence/model-store'
import { beforeCall, price } from '../usage'
import {
  type ModelContext,
  ModelFailure,
  type ModelReply,
  type ModelSend,
} from './types'

const maxRetries = 3
const maxCompletedTurns = 32
const maxInvalidBranches = 3
const now = () => new Date().toISOString()
function selection(ctx: ModelContext) {
  const value =
    ctx.step.model ??
    ctx.record.settings?.find(
      ([, field]) => field.path[0] === 'llm' && field.path[1] === 'model',
    )?.[1].value
  if (typeof value !== 'string') return { connectionId: '', modelId: '' }
  const slash = value.indexOf('/')
  return slash < 1
    ? { connectionId: '', modelId: '' }
    : { connectionId: value.slice(0, slash), modelId: value.slice(slash + 1) }
}

function held(
  checkpoint: Pick<ModelCheckpoint, 'connectionId' | 'modelId' | 'requestId'>,
  action: HeldModelRequest['action'],
  reason: string,
): HeldModelRequest {
  const { requestId, connectionId, modelId } = checkpoint
  return {
    requestId,
    connectionId,
    model: connectionId ? `${connectionId}/${modelId}` : '',
    action,
    reason,
  }
}

export function holdAtTurnLimit(ctx: ModelContext) {
  const { state, invocation, run } = ctx
  const checkpoint = state.models.get(invocation.id)
  const window = checkpoint?.turnWindow
  if (!window || checkpoint.text !== undefined) return
  const limit =
    window.invalidBranches >= maxInvalidBranches
      ? 'invalid_branches'
      : window.completed >= maxCompletedTurns
        ? 'completed_turns'
        : undefined
  if (!limit) return
  if (checkpoint.stepRunId !== run.id || invocation.stepRunId !== run.id)
    throw new ApiError('CONFLICT', 'Model invocation changed.')
  const request = held(
    checkpoint,
    'retry',
    limit === 'invalid_branches'
      ? `STEP model returned ${maxInvalidBranches} invalid branch choices in a row. Retry to continue from the checkpoint.`
      : `STEP model reached the ${maxCompletedTurns}-turn limit. Retry to continue from the checkpoint.`,
  )
  state.models.atomic(() => {
    checkpoint.turnLimit = limit
    checkpoint.held = request
    state.models.put(checkpoint)
    invocation.status = 'waiting'
    invocation.heldRequest = request
    state.tools.putInvocation(invocation)
  })
  return request
}

export function modelHold(
  checkpoint: Pick<
    ModelCheckpoint,
    'connectionId' | 'modelId' | 'requestId' | 'retries'
  >,
  error: ModelFailure,
) {
  const { connectionId } = checkpoint
  if (error.kind === 'auth')
    return held(
      checkpoint,
      'reconnect',
      `Reconnect ${connectionId} to continue.`,
    )
  if (error.kind === 'invalid')
    return held(
      checkpoint,
      'select_model',
      `Select a usable model for ${connectionId}.`,
    )
  const quota = error.kind === 'quota'
  const reason = quota
    ? 'Subscription quota exhausted.'
    : error.kind === 'retry'
      ? 'Model request rate limited.'
      : 'Model response interrupted.'
  const reported = error.retryAt ? Date.parse(error.retryAt) : NaN
  const reset = Number.isFinite(reported)
    ? new Date(reported).toISOString()
    : undefined
  const result = held(checkpoint, 'retry', reason)
  if (quota) result.quotaResetAt = reset
  if (checkpoint.retries >= maxRetries || (quota && !(reported > Date.now())))
    return result
  result.action = 'wait'
  result.retryAt =
    reset ?? new Date(Date.now() + 250 * 2 ** checkpoint.retries).toISOString()
  checkpoint.retries++
  return result
}

function active(ctx: ModelContext) {
  ctx.signal.throwIfAborted()
  const record = ctx.state.executions.get(ctx.run.executionId)
  const step = record.state.steps[ctx.run.stepId]
  if (
    record.state.execution.status !== 'running' ||
    step?.currentRunId !== ctx.run.id ||
    step.status !== 'running'
  )
    throw new ApiError('BLOCKED', 'The model invocation is not active.')
}

function schedule(
  ctx: ModelContext,
  checkpoint: ModelCheckpoint,
  request: HeldModelRequest,
) {
  const { state, invocation, run } = ctx
  const record = state.executions.get(run.executionId)
  record.activities.unshift({
    id: randomUUID(),
    timestamp: now(),
    level: 'info',
    executionId: run.executionId,
    stepId: run.stepId,
    stepRunId: run.id,
    message: `${request.reason} ${request.model}, invocation ${invocation.id}, retry ${checkpoint.retries} of ${maxRetries} at ${request.retryAt}`,
  })
  state.executions.save(record)
  invocation.heldRequest = request
  invocation.status = 'waiting'
  state.tools.putInvocation(invocation)
}

export async function waitUntil(at: string, signal: AbortSignal) {
  // Node timers clamp delays beyond a signed 32-bit interval to a millisecond.
  for (;;) {
    signal.throwIfAborted()
    const remaining = Date.parse(at) - Date.now()
    if (!(remaining > 0)) return
    await delay(Math.min(remaining, 2147483647), undefined, { signal })
  }
}

function attempt(ctx: ModelContext, checkpoint: ModelCheckpoint): UsageCall {
  const { state, run, invocation, record } = ctx
  return {
    owner: 'step',
    id: randomUUID(),
    requestId: checkpoint.requestId,
    sessionId: state.session.id,
    dispatchedAt: now(),
    connectionId: checkpoint.connectionId,
    modelId: checkpoint.modelId,
    flow: record.state.execution.flow,
    stepId: run.stepId,
    executionId: run.executionId,
    stepRunId: run.id,
    taskInvocationId: invocation.id,
    tokens: {},
    cost: { kind: 'unknown' },
  }
}

export async function requestModel(
  ctx: ModelContext,
  prompt: string,
  send: ModelSend,
  notify: () => void,
  deferRetry = false,
): Promise<{ text: string } | { held: HeldModelRequest }> {
  const { state, invocation, run, signal } = ctx
  const store = state.models
  const checkpoint: ModelCheckpoint = store.get(invocation.id) ?? {
    invocationId: invocation.id,
    stepRunId: run.id,
    requestId: randomUUID(),
    retries: 0,
    ...selection(ctx),
  }
  if (checkpoint.stepRunId !== run.id || invocation.stepRunId !== run.id)
    throw new ApiError('CONFLICT', 'Model invocation changed.')
  signal.throwIfAborted()
  if (checkpoint.text !== undefined) return { text: checkpoint.text }
  if (!checkpoint.connectionId) Object.assign(checkpoint, selection(ctx))
  const { connectionId, modelId } = checkpoint
  if (!connectionId.trim() || !modelId.trim()) {
    checkpoint.held = held(
      checkpoint,
      'select_model',
      `Select a model for ${run.stepId}.`,
    )
    store.put(checkpoint)
    return { held: checkpoint.held }
  }
  for (;;) {
    const waiting = checkpoint.held
    if (waiting && waiting.action !== 'wait') return { held: waiting }
    if (waiting?.retryAt) {
      active(ctx)
      // Dispatch clears the visible hold when resuming a paused invocation.
      if (invocation.heldRequest?.retryAt !== waiting.retryAt) {
        invocation.status = 'waiting'
        invocation.heldRequest = waiting
        state.tools.putInvocation(invocation)
        notify()
      }
      if (deferRetry && Date.parse(waiting.retryAt) > Date.now())
        return { held: waiting }
      await waitUntil(waiting.retryAt, signal)
    }
    active(ctx)
    if (!beforeCall(state, run.executionId, run.id)) {
      checkpoint.held = held(checkpoint, 'wait', 'Execution budget reached.')
      store.put(checkpoint)
      return { held: checkpoint.held }
    }
    signal.throwIfAborted()
    const call = attempt(ctx, checkpoint)
    store.atomic(() => {
      // A crash during dispatch leaves one attributed attempt with unknown usage.
      state.usage.put(call)
      delete checkpoint.held
      store.put(checkpoint)
      invocation.status = 'running'
      delete invocation.heldRequest
      state.tools.putInvocation(invocation)
    })
    let reply: ModelReply | undefined
    let failure: ModelFailure | undefined
    try {
      reply = await send({
        connectionId,
        modelId,
        prompt,
        ...(ctx.record.repairs?.[run.id]
          ? {}
          : { promptKind: 'ordinary-step' }),
        signal,
        onText: () => notify(),
      })
    } catch (error) {
      if (!(error instanceof ModelFailure)) {
        signal.throwIfAborted()
        throw new ApiError('UNAVAILABLE', 'The model transport failed.')
      }
      failure = error
    }
    const usage = reply ?? failure?.usage ?? {}
    store.atomic(() => {
      state.usage.put({
        ...call,
        tokens: usage.tokens ?? {},
        cost: price(usage),
      })
      if (reply) {
        checkpoint.prompt = prompt
        checkpoint.text = reply.text
        state.usage.quota(connectionId, { status: 'available' })
      } else if (failure) {
        if (failure.kind === 'quota' || failure.kind === 'retry') {
          const at =
            failure.retryAt && Number.isFinite(Date.parse(failure.retryAt))
              ? failure.retryAt
              : undefined
          state.usage.quota(
            connectionId,
            failure.kind === 'quota'
              ? { status: 'exhausted', resetAt: at }
              : { status: 'rate_limited', retryAt: at },
          )
        }
        if (!signal.aborted || failure.kind !== 'interrupted') {
          checkpoint.held = modelHold(checkpoint, failure)
          if (checkpoint.held.retryAt)
            schedule(ctx, checkpoint, checkpoint.held)
        }
      }
      store.put(checkpoint)
    })
    notify()
    signal.throwIfAborted()
    if (reply) return { text: reply.text }
  }
}
