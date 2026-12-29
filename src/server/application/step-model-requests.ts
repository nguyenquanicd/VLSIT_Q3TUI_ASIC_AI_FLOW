import { isAssistantModelRef, isReasoningVariant } from '../../api/assistant'
import { ApiError } from '../../api/error'
import type {
  StepModelSelection,
  StepModelState,
  StepModelTarget,
} from '../../api/execution'
import type { ClientAccess } from '../../api/project'
import type { StepInstanceId } from '../../api/workflow'
import { ownsSlot } from '../engine/scheduler'
import type { ProjectState } from '../persistence/project-state'
import {
  capturedStepModel,
  modelIdentity,
} from '../runtime/models/step-selection'
import type { connections } from '../runtime/opencode/connections'

function invalid(message = 'Invalid STEP model request.'): never {
  throw new ApiError('VALIDATION_ERROR', message)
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
}: Record<string, unknown>): StepModelTarget {
  if (
    typeof executionId !== 'string' ||
    !executionId.trim() ||
    !qualified(stepId)
  )
    return invalid()
  return { executionId, stepId }
}

function selection(value: unknown): StepModelSelection | null {
  if (value === null) return null
  const { model, variant } = fields(value, 2)
  if (
    !isAssistantModelRef(model) ||
    (variant !== null && !isReasoningVariant(variant))
  )
    return invalid()
  return { model, variant }
}

export function stepModelRequests(
  { executions, models }: ProjectState,
  accounts: Pick<
    ReturnType<typeof connections>,
    'listModels' | 'reasoningVariants'
  >,
) {
  function inspect({ executionId, stepId }: StepModelTarget) {
    const record = executions.get(executionId)
    const step = record.flow.stages
      .flatMap(({ steps }) => steps)
      .find(({ id }) => id === stepId)
    if (!step)
      throw new ApiError(
        'NOT_FOUND',
        'STEP not found in the captured execution.',
        {
          target: { kind: 'execution', id: executionId },
        },
      )
    return {
      record,
      step,
      hasModels: step.tasks.some(({ type }) => type === 'llm'),
    }
  }

  function current(executionId: string) {
    const latest = executions.latest()?.state.execution
    return (
      latest?.id === executionId &&
      (ownsSlot(latest.status) || latest.status === 'paused')
    )
  }

  async function variants(
    model: string,
    signal: AbortSignal,
    check: () => void,
    lookupVariants: boolean,
  ) {
    const { connectionId } = modelIdentity(model)
    const catalog = await accounts.listModels(connectionId, { signal })
    check()
    if (!catalog.includes(model))
      return invalid('The selected model is not in the connection catalog.')
    if (!lookupVariants) return []
    const choices = await accounts.reasoningVariants(model, { signal })
    check()
    return [...new Set(choices.filter(isReasoningVariant))]
  }

  return {
    get(input: unknown, access: ClientAccess): StepModelState {
      const ref = target(fields(input, 2))
      const { record, step, hasModels } = inspect(ref)
      const captured = capturedStepModel(record, step)
      return {
        ...ref,
        capturedModel: typeof captured === 'string' ? captured : null,
        selection: models.stepSelection(ref.executionId, ref.stepId),
        editable: access === 'manager' && hasModels && current(ref.executionId),
      }
    },
    async variants(input: unknown, signal: AbortSignal, attached: () => void) {
      const request = fields(input, 3)
      const ref = target(request)
      const { model } = request
      if (!isAssistantModelRef(model)) return invalid()
      const check = () => {
        attached()
        signal.throwIfAborted()
        if (!inspect(ref).hasModels)
          invalid('The captured STEP has no LLM tasks.')
      }
      check()
      return variants(model, signal, check, true)
    },
    async set(input: unknown, signal: AbortSignal, attached: () => void) {
      const request = fields(input, 4)
      const ref = target(request)
      const next = selection(request.selection)
      const expected = selection(request.expected)
      const { executionId, stepId } = ref
      const check = () => {
        attached()
        signal.throwIfAborted()
        const details = {
          target: { kind: 'execution' as const, id: executionId },
        }
        if (!current(executionId))
          throw new ApiError(
            'CONFLICT',
            'Execution is no longer editable.',
            details,
          )
        if (!inspect(ref).hasModels)
          invalid('The captured STEP has no LLM tasks.')
        const saved = models.stepSelection(executionId, stepId)
        if (
          saved?.model !== expected?.model ||
          saved?.variant !== expected?.variant
        )
          throw new ApiError(
            'CONFLICT',
            'STEP model selection changed. Refresh and try again.',
            details,
          )
      }
      check()
      if (next) {
        const choices = await variants(
          next.model,
          signal,
          check,
          next.variant !== null,
        )
        if (next.variant !== null && !choices.includes(next.variant))
          return invalid(
            'The selected model does not support this reasoning variant.',
          )
      }
      // The final authorization, comparison and write share a synchronous
      // SQLite transaction; no catalog await holds the project command queue.
      models.atomic(() => {
        check()
        models.setStepSelection(executionId, stepId, next)
      })
    },
  }
}
