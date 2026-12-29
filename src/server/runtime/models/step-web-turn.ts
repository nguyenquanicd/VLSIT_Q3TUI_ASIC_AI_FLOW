import { createHash } from 'node:crypto'
import { isDeepStrictEqual, types } from 'node:util'
import { ApiError } from '../../../api/error'
import type { ModelCheckpoint } from '../../persistence/model-store'
import type { StepWebBinding } from '../../persistence/step-web-store'
import { stepWebBinding } from './step-web-effects'
import { resolveStepWebProposal } from './step-web-policy'
import type { ModelContext } from './types'

export class NativeReplayUnavailable extends ApiError {
  constructor() {
    super('PERMISSION_DENIED', 'Invalid or unauthorized tool request.')
  }
}

export function nativeWebCall(value: unknown) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return
  const proto = Object.getPrototypeOf(value)
  if (
    (proto !== Object.prototype && proto !== null) ||
    Reflect.ownKeys(value).length !== 3
  )
    return
  const record = value
  function field(key: string): unknown {
    const entry = Object.getOwnPropertyDescriptor(record, key)
    return entry?.enumerable && Object.hasOwn(entry, 'value')
      ? entry.value
      : undefined
  }
  const callId = field('callId')
  if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(callId))
    return
  const kind = field('kind')
  try {
    const operation = resolveStepWebProposal(
      kind === 'search'
        ? { kind, query: field('query') }
        : { kind, url: field('url') },
    )
    return { callId, ...operation }
  } catch {
    return
  }
}

export function nativeWebBinding(
  ctx: ModelContext,
  requestId: string,
  prompt: string,
  { callId, ...operation }: NonNullable<ReturnType<typeof nativeWebCall>>,
  repairScope?: string,
) {
  const { run, invocation } = ctx
  if (!!ctx.record.repairs?.[run.id] !== (repairScope !== undefined))
    throw new NativeReplayUnavailable()
  return stepWebBinding(
    {
      invocationId: invocation.id,
      requestId,
      stepRunId: run.id,
      callId,
      scopeDigest: createHash('sha256')
        .update(
          JSON.stringify([
            repairScope === undefined
              ? 'step-web-turn-v2'
              : 'repair-web-turn-v1',
            invocation.startedAt,
            run.worktree,
            run.workId,
            run.revision,
            prompt,
            ...(repairScope === undefined ? [] : [repairScope]),
          ]),
        )
        .digest('hex'),
    },
    operation,
  )
}

export function hasWebHistory(checkpoint: ModelCheckpoint | undefined) {
  return !!checkpoint?.history?.some(
    ({ nativeWeb, webBinding }) =>
      nativeWeb !== undefined || webBinding !== undefined,
  )
}

/** Detect omitted exchanges as well as mismatched journal bindings. */
export function requireWebJournal(
  ctx: ModelContext,
  checkpoint?: ModelCheckpoint,
) {
  const saved = (checkpoint?.history ?? []).flatMap(({ webBinding }) =>
    webBinding ? [webBinding.requestId] : [],
  )
  const ids = new Set(ctx.state.stepWeb.requestIds(ctx.invocation.id))
  if (saved.some((id) => !ids.delete(id))) throw new NativeReplayUnavailable()
  if (checkpoint?.nativeWeb !== undefined) ids.delete(checkpoint.requestId)
  if (ids.size) throw new NativeReplayUnavailable()
}

export function terminalWebFeedback(
  ctx: ModelContext,
  binding: StepWebBinding,
) {
  try {
    const feedback = ctx.state.stepWeb.terminalFeedback(binding)
    if (feedback?.kind === 'result') return { result: feedback.text }
    if (feedback?.kind === 'error') return { error: feedback.code }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
  }
  throw new NativeReplayUnavailable()
}

export function matchingWebBinding(
  ctx: ModelContext,
  binding: StepWebBinding | undefined,
  prompt: string,
  call: NonNullable<ReturnType<typeof nativeWebCall>>,
  repairScope?: string,
) {
  return (
    binding &&
    isDeepStrictEqual(
      binding,
      nativeWebBinding(ctx, binding.requestId, prompt, call, repairScope),
    )
  )
}
