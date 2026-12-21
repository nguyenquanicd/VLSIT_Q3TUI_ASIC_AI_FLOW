import type { ProjectClient } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import type {
  DefinitionUpdate,
  ExecuteRequest,
  ExecutionScope,
  ExecutionState,
  ExecutionSummary,
  StepDelegation,
  StepRun,
} from '../../src/api/execution'
import type { StepInstanceId } from '../../src/api/workflow'

// Compile-only client examples. Preview never implies user confirmation.
export function previewRange(client: ProjectClient, flow: FlowKey) {
  return client.execution.preview({
    flow,
    scope: { type: 'from-to', from: 'rtl.generate', to: 'dv.simulation' },
  })
}

export async function confirmRerun(
  client: ProjectClient,
  update: DefinitionUpdate,
  confirm: (steps: StepDelegation[]) => boolean,
) {
  const preview = await client.execution.resolveDefinitionUpdate({
    action: 'rerun',
    flow: update.flow,
    revision: update.revision,
  })
  if (!preview || preview.blockers.length || !confirm(preview.steps)) return
  const result = await client.execution.execute({ previewId: preview.id })
  if (result.outcome === 'already_running') return result.status
  return client.execution.getState(result.executionId)
}

export function inspectStep(state: ExecutionState, selected: StepInstanceId) {
  const step = state.steps[selected]
  if (state.execution.status === 'stale') {
    const reason: string = state.execution.reason
    return reason
  }
  return step?.status === 'completed' && step.freshness === 'stale'
}

export async function inspectRun(client: ProjectClient, run: StepRun) {
  const flow = await client.execution.getResolvedFlow(run.executionId)
  const step = flow.stages
    .flatMap((stage) => stage.steps)
    .find((item) => item.id === run.stepId)
  if (!step) return
  const page = await client.execution.listInvocations({ stepRunId: run.id })
  return {
    path: step.path,
    description: step.description,
    attempts: page.items.map((item) =>
      item.toolCallIds.map((id) => ({
        id,
        openLog: () => client.tools.readLog(id),
      })),
    ),
    nextCursor: page.nextCursor,
  }
}

export async function invalidCommands(
  client: ProjectClient,
  request: ExecuteRequest,
  summary: ExecutionSummary,
) {
  // @ts-expect-error Execute requires a confirmed preview reference.
  await client.execution.execute(request)
  // @ts-expect-error A stale execution must explain why Resume is unavailable.
  const stale: ExecutionSummary = {
    ...summary,
    status: 'stale',
    reason: undefined,
  }
  return stale
}

// @ts-expect-error A range requires both endpoints.
export const incompleteRange: ExecutionScope = {
  type: 'from-to',
  from: 'rtl.generate',
}

// @ts-expect-error An auto gate cannot delegate answers to questions.
export const invalidGate: StepDelegation = {
  stepId: 'dv.simulation',
  gate: 'auto',
  approval: true,
  questions: true,
}
