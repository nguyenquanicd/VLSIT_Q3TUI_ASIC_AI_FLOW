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
  hasWebHistory,
  NativeReplayUnavailable,
  nativeWebBinding,
  nativeWebCall,
  requireWebJournal,
} from './step-web-turn'
import {
  nativeContext,
  ownsModelInvocation,
  rebuildWebPrompt,
  requireModelInvocation,
  turnPrompt,
  validNativeRead,
  verifiedNativeContext,
  webContext,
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

type CompletedReply =
  | { text: string }
  | { nativeRead: NonNullable<ModelReply['nativeRead']>; requestId: string }
  | { nativeWeb: NonNullable<ModelReply['nativeWeb']>; requestId: string }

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
    requireModelInvocation(ctx)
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
  if (error.kind === 'unsupported_tools')
    return held(
      checkpoint,
      'select_model',
      `Select a model that supports tool calling for ${connectionId}.`,
    )
  if (error.kind === 'invalid')
    return held(
      checkpoint,
      'select_model',
      `Select a usable model for ${connectionId}.`,
    )
  if (error.kind === 'protocol')
    return held(
      checkpoint,
      'retry',
      'The ChatGPT response did not match the expected format. Retry to continue.',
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
): Promise<CompletedReply | { held: HeldModelRequest }> {
  const { state, invocation, run, signal } = ctx
  const store = state.models
  const ordinary = !ctx.record.repairs?.[run.id]
  let saved = store.get(invocation.id)
  const projected = ordinary
    ? undefined
    : initialPrompt === undefined
      ? saved?.repairFindingsDigest
      : findingsDigest(JSON.parse(initialPrompt).historical_findings)
  const checkpoint: ModelCheckpoint = saved
    ? { ...saved }
    : {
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
  function requireAttempt() {
    requireModelInvocation(ctx)
    if (!isDeepStrictEqual(store.get(invocation.id), saved))
      throw new NativeReplayUnavailable()
  }
  function saveCheckpoint() {
    store.put(checkpoint)
    saved = store.get(invocation.id)
  }
  function verifyRepairFindings() {
    if (projected === undefined) return
    // A retry is another disclosure. Recheck the bound E1 sources after
    // waiting rather than trusting bytes held in the original prompt.
    const sessionId = stepSession(state, ctx.record, run.stepId)
    if (findingsDigest(invocationFindings(ctx, sessionId)) !== projected)
      throw new ApiError('CONFLICT', 'Historical repair findings changed.')
  }
  const nativeCandidate = ordinary && ctx.task.read.length > 0
  const webHistory = hasWebHistory(checkpoint)
  const readHistory = checkpoint.history?.some(
    ({ nativeRead }) => nativeRead !== undefined,
  )
  const nativeHistory = webHistory || readHistory
  requireWebJournal(ctx, checkpoint)
  async function replayPrompt() {
    const verified = await verifiedNativeContext(ctx)
    if (!verified) throw new NativeReplayUnavailable()
    const base = await buildPrompt(verified)
    const fresh = nativeContext(verified)
    if (!fresh) throw new NativeReplayUnavailable()
    return turnPrompt(fresh, base, true)
  }
  function requireReplayAuthority() {
    requireAttempt()
    if (
      !(webHistory || checkpoint.nativeWeb !== undefined
        ? webContext(ctx)
        : nativeContext(ctx))
    )
      throw new NativeReplayUnavailable()
  }
  function invalidReply() {
    return new ApiError('VALIDATION_ERROR', 'Invalid model response.')
  }
  function completed(
    text: string | undefined,
    nativeRead: unknown,
    proposedWeb: unknown,
    nativeEnabled: boolean,
    webEnabled: boolean,
    streamedText = false,
  ): CompletedReply {
    const duplicate = (callId: string) =>
      checkpoint.history?.some(
        ({ nativeRead, nativeWeb }) =>
          nativeRead?.callId === callId || nativeWeb?.callId === callId,
      )
    if (proposedWeb !== undefined) {
      const nativeWeb = nativeWebCall(proposedWeb)
      if (
        !webEnabled ||
        nativeRead !== undefined ||
        text !== '' ||
        streamedText ||
        !nativeWeb ||
        duplicate(nativeWeb.callId)
      )
        throw invalidReply()
      return { nativeWeb, requestId: checkpoint.requestId }
    }
    if (nativeRead === undefined) {
      if (typeof text !== 'string') throw invalidReply()
      return { text }
    }
    if (
      !nativeEnabled ||
      text !== '' ||
      !validNativeRead(nativeRead) ||
      (webEnabled && streamedText) ||
      duplicate(nativeRead.callId)
    )
      throw invalidReply()
    return { nativeRead, requestId: checkpoint.requestId }
  }
  signal.throwIfAborted()
  requireAttempt()
  verifyRepairFindings()
  if (
    checkpoint.text !== undefined ||
    checkpoint.nativeRead !== undefined ||
    checkpoint.nativeWeb !== undefined ||
    checkpoint.webBinding !== undefined
  ) {
    if (
      (checkpoint.nativeWeb !== undefined) !==
      (checkpoint.webBinding !== undefined)
    )
      throw new NativeReplayUnavailable()
    const savedWeb = checkpoint.nativeWeb !== undefined
    if (savedWeb && !webContext(ctx)) throw new NativeReplayUnavailable()
    const result = completed(
      checkpoint.text,
      checkpoint.nativeRead,
      checkpoint.nativeWeb,
      nativeCandidate,
      savedWeb,
    )
    if (savedWeb || webHistory) {
      if (!(await rebuildWebPrompt(ctx))) throw new NativeReplayUnavailable()
      requireReplayAuthority()
    } else if (readHistory) {
      await replayPrompt()
      requireReplayAuthority()
    }
    return result
  }
  for (;;) {
    requireAttempt()
    const waiting = checkpoint.held
    if (waiting && waiting.action !== 'wait') return { held: waiting }
    if (waiting?.retryAt) {
      active(ctx)
      if (deferRetry && Date.parse(waiting.retryAt) > Date.now())
        return { held: waiting }
      await waitUntil(waiting.retryAt, signal)
      store.atomic(() => {
        requireAttempt()
        if (invocation.status === 'running' && !invocation.heldRequest) return
        if (
          invocation.status !== 'waiting' ||
          invocation.waitingQuestion ||
          !isDeepStrictEqual(invocation.heldRequest, waiting)
        )
          throw new NativeReplayUnavailable()
        // Claim only the exact due hold before rebuilding authorized history.
        invocation.status = 'running'
        delete invocation.heldRequest
        state.tools.putInvocation(invocation)
      })
    }
    active(ctx)
    // A provider retry is another disclosure. Rebuild native history from
    // current grants and checkout evidence before every physical attempt.
    const repairScope =
      !ordinary && ctx.stepWeb ? webContext(ctx)?.repairScope : undefined
    const webPrompt =
      ctx.stepWeb && (ordinary || repairScope !== undefined)
        ? await rebuildWebPrompt(ctx)
        : undefined
    if (webHistory && webPrompt === undefined)
      throw new NativeReplayUnavailable()
    const prompt =
      webPrompt ?? (readHistory ? await replayPrompt() : initialPrompt)
    requireAttempt()
    if (nativeHistory) requireReplayAuthority()
    if (webPrompt) {
      const current = webContext(ctx)
      if (!current || current.repairScope !== repairScope)
        throw new NativeReplayUnavailable()
      if (
        repairScope !== undefined &&
        findingsDigest(JSON.parse(webPrompt).historical_findings) !== projected
      )
        throw new NativeReplayUnavailable()
    }
    requireWebJournal(ctx, checkpoint)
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
      saveCheckpoint()
      return { held: checkpoint.held }
    }
    if (!beforeCall(state, run.executionId, run.id)) {
      checkpoint.held = held(checkpoint, 'wait', 'Execution budget reached.')
      saveCheckpoint()
      return { held: checkpoint.held }
    }
    signal.throwIfAborted()
    const call = attempt(ctx, checkpoint)
    store.atomic(() => {
      requireAttempt()
      // A crash during dispatch leaves one attributed attempt with unknown usage.
      state.usage.put(call)
      delete checkpoint.held
      saveCheckpoint()
      invocation.status = 'running'
      delete invocation.heldRequest
      state.tools.putInvocation(invocation)
    })
    let reply: ModelReply | undefined
    let failure: ModelFailure | undefined
    const nativeEnabled = nativeCandidate && !!nativeContext(ctx)
    const webEnabled = webPrompt !== undefined
    let streamedText = false
    try {
      reply = await send({
        connectionId,
        modelId,
        ...(variant !== undefined && { variant }),
        prompt,
        ...(ordinary && { promptKind: 'ordinary-step' as const }),
        ...(!ordinary && webEnabled && { promptKind: 'repair-step' as const }),
        ...(nativeEnabled && { nativeRead: true }),
        ...(webEnabled && { nativeWeb: true }),
        signal,
        onText: (text) => {
          streamedText ||= text.length > 0
          notify()
        },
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
        result = completed(
          reply.text,
          reply.nativeRead,
          reply.nativeWeb,
          nativeEnabled,
          webEnabled,
          streamedText,
        )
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
      const checkWeb = webHistory || (webEnabled && repairScope !== undefined)
      const currentWeb =
        checkWeb && !signal.aborted ? webContext(ctx) : undefined
      if (
        !ownsModelInvocation(ctx) ||
        !isDeepStrictEqual(store.get(invocation.id), saved) ||
        ((nativeHistory || checkWeb) &&
          !signal.aborted &&
          (checkWeb
            ? !currentWeb || currentWeb.repairScope !== repairScope
            : !nativeContext(ctx)))
      ) {
        rejected = new NativeReplayUnavailable()
        return
      }
      if (reply && result) {
        checkpoint.prompt = prompt
        checkpoint.text = reply.text
        if ('nativeRead' in result) checkpoint.nativeRead = result.nativeRead
        if ('nativeWeb' in result) {
          checkpoint.nativeWeb = result.nativeWeb
          checkpoint.webBinding = nativeWebBinding(
            ctx,
            checkpoint.requestId,
            prompt,
            result.nativeWeb,
            repairScope,
          )
        }
        if (ordinary && !('nativeRead' in result) && !('nativeWeb' in result))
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
      saveCheckpoint()
    })
    notify()
    signal.throwIfAborted()
    if (rejected) throw rejected
    if (result) return result
  }
}
