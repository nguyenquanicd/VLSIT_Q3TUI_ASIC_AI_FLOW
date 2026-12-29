import { ApiError } from '../../api/error'
import type {
  StepWebAccessState,
  StepWebAccessTarget,
} from '../../api/execution'
import type { ClientAccess } from '../../api/project'
import type { StepInstanceId } from '../../api/workflow'
import { ownsSlot } from '../engine/scheduler'
import type { ProjectState } from '../persistence/project-state'
import {
  decideStepWebAccess,
  stepWebAccess,
} from '../runtime/models/step-web-consent'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid STEP web access request.')
}

function fields(value: unknown, count: number): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== count
  )
    return invalid()
  return value as Record<string, unknown>
}

function qualified(value: unknown): value is StepInstanceId {
  if (typeof value !== 'string') return false
  const parts = value.split('.')
  return parts.length === 2 && parts.every((part) => !!part.trim())
}

function target({
  executionId,
  stepId,
}: Record<string, unknown>): StepWebAccessTarget {
  if (
    typeof executionId !== 'string' ||
    !executionId.trim() ||
    !qualified(stepId)
  )
    return invalid()
  return { executionId, stepId }
}

export function stepWebRequests(state: ProjectState) {
  function inspect({ executionId, stepId }: StepWebAccessTarget) {
    const record = state.executions.get(executionId)
    const captured = record.flow.stages.some(({ steps }) =>
      steps.some(({ id }) => id === stepId),
    )
    if (!captured)
      throw new ApiError(
        'NOT_FOUND',
        'STEP not found in the captured execution.',
        { target: { kind: 'execution', id: executionId } },
      )
    return record
  }

  return {
    get(input: unknown, access: ClientAccess): StepWebAccessState {
      const ref = target(fields(input, 2))
      const record = inspect(ref)
      const status = stepWebAccess(state, record, ref.stepId)
      const current = state.executions.latest()?.state.execution
      return {
        ...ref,
        status,
        editable:
          access === 'manager' &&
          status === 'confirmation-required' &&
          current?.id === ref.executionId &&
          (ownsSlot(current.status) || current.status === 'paused'),
      }
    },
    decide(input: unknown, signal: AbortSignal, attached: () => void): void {
      const request = fields(input, 3)
      const ref = target(request)
      const { decision } = request
      if (decision !== 'allow' && decision !== 'offline') invalid()
      const record = inspect(ref)
      attached()
      signal.throwIfAborted()
      try {
        // The G8 gate rechecks the current capture and pending consent in the
        // same synchronous transaction that stores the decision.
        decideStepWebAccess(state, record, ref.stepId, decision)
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'CONFLICT'))
          throw error
        throw new ApiError(error.code, error.message, {
          target: { kind: 'execution', id: ref.executionId },
        })
      }
    },
  }
}
