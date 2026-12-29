import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../../../api/error'
import type { HeldModelRequest } from '../../../api/settings'
import type { UsageCall } from '../../../api/usage'
import {
  findingsDigest,
  type ModelCheckpoint,
  responseBinding,
} from '../../persistence/model-store'
import { beforeCall, price } from '../usage'
import { buildPrompt } from './context'
import { capturedStepModel, modelIdentity } from './step-selection'
import { invocationFindings, stepSession } from './step-session'
import {
  nativeContext,
  turnPrompt,
  validNativeRead,
  verifiedNativeContext,
} from './turn'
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

export class NativeReplayUnavailable extends ApiError {
  constructor() {
    super('PERMISSION_DENIED', 'Invalid or unauthorized tool request.')
  }
}

function selection(ctx: ModelContext) {
  const { connectionId, modelId } = modelIdentity(
    capturedStepModel(ctx.record, ctx.step),
  )
  return { connectionId, modelId }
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
  initialPrompt: string | undefined,
  send: ModelSend,
  notify: () => void,
  deferRetry = false,
): Promise<
  | { text: string }
  | { nativeRead: NonNullable<ModelReply['nativeRead']>; requestId: string }
  | { held: HeldModelRequest }
> {
  const { state, invocation, run, signal } = ctx
  const store = state.models
  const ordinary = !ctx.record.repairs?.[run.id]
  const projected = ordinary
    ? undefined
    : findingsDigest(JSON.parse(initialPrompt ?? '{}')?.historical_findings)
  const checkpoint: ModelCheckpoint = store.get(invocation.id) ?? {
    invocationId: invocation.id,
    stepRunId: run.id,
    requestId: randomUUID(),
    retries: 0,
    ...(projected !== undefined && { repairFindingsDigest: projected }),
    ...selection(ctx),
  }
  if (checkpoint.stepRunId !== run.id || invocation.stepRunId !== run.id)
    throw new ApiError('CONFLICT', 'Model invocation changed.')
  if (!ordinary && checkpoint.repairFindingsDigest !== projected)
    throw new ApiError('CONFLICT', 'Historical repair findings changed.')
  function verifyRepairFindings() {
    if (projected === undefined) return
    // A retry is another disclosure. Recheck the bound E1 sources after
    // waiting rather than trusting bytes held in the original prompt.
    const sessionId = stepSession(state, ctx.record, run.stepId)
    if (findingsDigest(invocationFindings(ctx, sessionId)) !== projected)
      throw new ApiError('CONFLICT', 'Historical repair findings changed.')
  }
  const nativeCandidate = ordinary && ctx.task.read.length > 0
  const nativeHistory = checkpoint.history?.some(
    ({ nativeRead }) => nativeRead !== undefined,
  )
  async function replayPrompt() {
    const verified = await verifiedNativeContext(ctx)
    if (!verified) throw new NativeReplayUnavailable()
    const base = await buildPrompt(verified)
    const fresh = nativeContext(verified)
    if (!fresh) throw new NativeReplayUnavailable()
    return turnPrompt(fresh, base, true)
  }
  function requireReplayAuthority() {
    if (
      !nativeContext(ctx) ||
      !isDeepStrictEqual(store.get(invocation.id), checkpoint)
    )
      throw new NativeReplayUnavailable()
  }
  function resumeNativeRetry(waiting: HeldModelRequest) {
    const current = state.tools.invocation(invocation.id)
    if (current.status === 'running' && !current.heldRequest) return
    if (
      current.status !== 'waiting' ||
      current.stepRunId !== invocation.stepRunId ||
      current.type !== 'llm' ||
      current.taskId !== invocation.taskId ||
      current.declarationId !== invocation.declarationId ||
      current.waitingQuestion ||
      !isDeepStrictEqual(current.heldRequest, waiting)
    )
      throw new NativeReplayUnavailable()
    // Clear only the exact due dispatch hold. The checkpoint remains pinned
    // until authorization, replay and budget checks pass.
    current.status = 'running'
    delete current.heldRequest
    state.tools.putInvocation(current)
  }
  function invalidReply() {
    return new ApiError('VALIDATION_ERROR', 'Invalid model response.')
  }
  function completed(
    text: string | undefined,
    nativeRead: unknown,
    nativeEnabled: boolean,
  ) {
    if (nativeRead === undefined) {
      if (typeof text !== 'string') throw invalidReply()
      return { text }
    }
    if (
      !nativeEnabled ||
      text !== '' ||
      !validNativeRead(nativeRead) ||
      checkpoint.history?.some(
        ({ nativeRead: prior }) => prior?.callId === nativeRead.callId,
      )
    )
      throw invalidReply()
    return { nativeRead, requestId: checkpoint.requestId }
  }
  signal.throwIfAborted()
  verifyRepairFindings()
  if (checkpoint.text !== undefined || checkpoint.nativeRead !== undefined) {
    const result = completed(
      checkpoint.text,
      checkpoint.nativeRead,
      nativeCandidate,
    )
    if (nativeHistory) {
      await replayPrompt()
      requireReplayAuthority()
    }
    return result
  }
  for (;;) {
    const waiting = checkpoint.held
    if (waiting && waiting.action !== 'wait') return { held: waiting }
    if (waiting?.retryAt) {
      active(ctx)
      // Dispatch clears the visible hold when resuming a paused invocation.
      if (
        !nativeHistory &&
        invocation.heldRequest?.retryAt !== waiting.retryAt
      ) {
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
    if (nativeHistory && waiting?.retryAt) resumeNativeRetry(waiting)
    // A provider retry is another disclosure. Rebuild native history from
    // current grants and checkout evidence before every physical attempt.
    const prompt = nativeHistory ? await replayPrompt() : initialPrompt
    if (nativeHistory) requireReplayAuthority()
    if (prompt === undefined) throw new NativeReplayUnavailable()
    if (waiting?.retryAt) verifyRepairFindings()
    // Read the separate override after waits and replay checks. Never consult
    // it when returning a saved reply or handling an in-flight attempt.
    const override = store.stepSelection(run.executionId, run.stepId)
    const fallback =
      checkpoint.defaultSelection ??
      (checkpoint.connectionId
        ? { connectionId: checkpoint.connectionId, modelId: checkpoint.modelId }
        : selection(ctx))
    const { connectionId, modelId } = override
      ? modelIdentity(override.model)
      : fallback
    checkpoint.connectionId = connectionId
    checkpoint.modelId = modelId
    if (override) checkpoint.defaultSelection ??= selection(ctx)
    if (override?.variant) checkpoint.variant = override.variant
    else delete checkpoint.variant
    const variant = checkpoint.variant
    if (!connectionId.trim() || !modelId.trim()) {
      checkpoint.held = held(
        checkpoint,
        'select_model',
        `Select a model for ${run.stepId}.`,
      )
      store.put(checkpoint)
      return { held: checkpoint.held }
    }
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
    const nativeEnabled = nativeCandidate && !!nativeContext(ctx)
    try {
      reply = await send({
        connectionId,
        modelId,
        ...(variant !== undefined && { variant }),
        prompt,
        ...(ordinary && { promptKind: 'ordinary-step' as const }),
        ...(nativeEnabled && { nativeRead: true }),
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
    // Meter the returned attempt even when its envelope is malformed. Do not
    // make a mixed, unsolicited or duplicate call executable on restart.
    let result: ReturnType<typeof completed> | undefined
    let rejected: unknown
    if (reply) {
      try {
        result = completed(reply.text, reply.nativeRead, nativeEnabled)
      } catch (error) {
        rejected = error
      }
    }
    const usage = reply ?? failure?.usage ?? {}
    store.atomic(() => {
      state.usage.put({
        ...call,
        tokens: usage.tokens ?? {},
        cost: price(usage),
      })
      if (rejected) return
      if (
        nativeHistory &&
        !signal.aborted &&
        (!nativeContext(ctx) ||
          !isDeepStrictEqual(store.get(invocation.id), checkpoint))
      ) {
        rejected = new NativeReplayUnavailable()
        return
      }
      if (
        result &&
        'nativeRead' in result &&
        !isDeepStrictEqual(store.get(invocation.id), checkpoint)
      ) {
        rejected = invalidReply()
        return
      }
      if (reply && result) {
        checkpoint.prompt = prompt
        checkpoint.text = reply.text
        if ('nativeRead' in result) checkpoint.nativeRead = result.nativeRead
        if (ordinary && !('nativeRead' in result))
          checkpoint.responseBinding = responseBinding(checkpoint)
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
    if (rejected) throw rejected
    if (result) return result
  }
}
