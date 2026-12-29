import { ApiError } from '../../../api/error'
import type { StepInstanceId } from '../../../api/workflow'
import type { ExecutionRecord } from '../../persistence/execution-store'
import type { StepWebDecision } from '../../persistence/model-store'
import type { ProjectState } from '../../persistence/project-state'
import { capturedStepWebAccess, sameFlow } from './step-session'

/** Consent state only. This does not activate a web tool or grant dispatch. */
export function stepWebAccess(
  state: ProjectState,
  record: ExecutionRecord,
  stepId: StepInstanceId,
) {
  try {
    const persisted = state.executions.get(record.state.execution.id)
    if (sameFlow(persisted.flow.key, record.flow.key))
      return capturedStepWebAccess(state, persisted, stepId)
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) throw error
  }
  return 'offline'
}

/** The caller must already have authorized the user's decision. */
export function decideStepWebAccess(
  state: ProjectState,
  record: ExecutionRecord,
  stepId: StepInstanceId,
  decision: StepWebDecision,
): void {
  if (decision !== 'allow' && decision !== 'offline')
    throw new ApiError('VALIDATION_ERROR', 'Invalid STEP web decision.')

  state.models.atomic(() => {
    const current = state.executions.latest()
    const pending =
      current &&
      current.state.execution.id === record.state.execution.id &&
      sameFlow(current.flow.key, record.flow.key) &&
      ['running', 'waiting', 'blocked', 'paused'].includes(
        current.state.execution.status,
      ) &&
      capturedStepWebAccess(state, current, stepId) === 'confirmation-required'
        ? state.models.findStepSession(current.flow.key, stepId)
        : undefined
    if (!current || !pending)
      throw new ApiError(
        'CONFLICT',
        'STEP web confirmation is no longer pending.',
      )
    state.models.recordStepWebDecision(
      pending,
      current.state.execution.id,
      decision,
    )
  })
}
