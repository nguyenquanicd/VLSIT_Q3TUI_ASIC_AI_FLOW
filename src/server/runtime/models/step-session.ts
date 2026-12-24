import type { FlowKey } from '../../../api/common'
import { ApiError } from '../../../api/error'
import type { ResolvedStep } from '../../../api/workflow'
import type { ExecutionRecord } from '../../persistence/execution-store'
import type { ProjectState } from '../../persistence/project-state'

export function sameFlow(a: FlowKey, b: FlowKey) {
  return (
    a.id === b.id &&
    a.source.kind === b.source.kind &&
    (a.source.kind !== 'site' ||
      (b.source.kind === 'site' && a.source.siteId === b.source.siteId))
  )
}

export function stepSession(
  state: ProjectState,
  record: ExecutionRecord,
  actor: ResolvedStep['id'],
) {
  if (
    !record.flow.stages.some(({ steps }) =>
      steps.some(({ id }) => id === actor),
    )
  )
    throw new ApiError('CONFLICT', 'The session step is no longer assigned.')
  return state.models.stepSession(record.flow.key, actor)
}

type PriorOutput = {
  kind: 'approved_output'
  artifact_id: string
  input_fingerprint: string
  flow_execution_id: string
  step_run_id: string
  worktree_id: string
  origin_head_revision: string
  result_revision: string
  revision: string
  merge_status: 'merged'
}

// Rebuild a fact from approved artifact evidence, not from an earlier model
// reply. Ticket-owned results require explicitly authorized ticket context
// and are not a source for this general cross-work projection.
export function priorOutputs(
  state: ProjectState,
  record: ExecutionRecord,
  actor: ResolvedStep['id'],
  workId: string,
  inputs: Record<string, string>,
) {
  const pending = new Set(Object.keys(inputs))
  const evidence: PriorOutput[] = []
  if (!pending.size) return evidence
  for (const data of state.results.all(record.flow.key)) {
    if (!pending.size) break
    const { ref, approval, outputs } = data.result
    if (
      !data.commit ||
      !approval ||
      approval.result.stepRunId !== ref.stepRunId ||
      approval.result.revision !== ref.revision ||
      data.result.stepId !== actor ||
      data.workId === workId ||
      data.manual ||
      data.result.repairStarted ||
      data.result.blockingTickets.length
    )
      continue
    let source: ExecutionRecord
    try {
      source = state.executions.get(data.executionId)
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
        throw error
      continue
    }
    const run = source.runs.find(({ id }) => id === ref.stepRunId)
    if (
      !run ||
      !sameFlow(source.flow.key, record.flow.key) ||
      run.stepId !== actor ||
      run.executionId !== data.executionId ||
      run.workId !== data.workId ||
      run.status !== 'completed' ||
      source.repairs?.[run.id]
    )
      continue
    for (const [index, output] of outputs.entries()) {
      const id = output.artifactId
      if (!pending.has(id) || inputs[id] !== output.revision) continue
      const now = record.flow.artifacts.find((item) => item.id === id)
      const before = source.flow.artifacts.find((item) => item.id === id)
      if (
        !now ||
        !before ||
        JSON.stringify([now.paths, now.excludes]) !==
          JSON.stringify([before.paths, before.excludes]) ||
        data.evidence[index]?.revision !== output.revision
      )
        continue
      pending.delete(id)
      evidence.push({
        kind: 'approved_output',
        artifact_id: id,
        input_fingerprint: output.revision,
        flow_execution_id: run.executionId,
        step_run_id: run.id,
        worktree_id: run.workId,
        origin_head_revision: run.revision,
        result_revision: ref.revision,
        revision: data.commit,
        merge_status: 'merged',
      })
    }
  }
  return evidence
}
