import type { ResolvedStep } from '../../../api/workflow'
import type { ExecutionRecord } from '../../persistence/execution-store'

export function capturedStepModel(
  record: ExecutionRecord,
  step: Pick<ResolvedStep, 'model'>,
) {
  return (
    step.model ??
    record.settings?.find(
      ([, field]) => field.path[0] === 'llm' && field.path[1] === 'model',
    )?.[1].value
  )
}

export function modelIdentity(ref: unknown) {
  const model = typeof ref === 'string' ? ref : ''
  const slash = model.indexOf('/')
  return {
    model,
    connectionId: slash > 0 ? model.slice(0, slash) : '',
    modelId: slash > 0 ? model.slice(slash + 1) : '',
  }
}
