import type { ProjectClient } from '../../../../api/client'
import type { FlowKey } from '../../../../api/common'
import type {
  ExecutionState,
  StepExecutionState,
  StepRun,
} from '../../../../api/execution'
import type { ProjectSnapshot } from '../../../../api/sync'
import type { ResolvedFlow, ResolvedStep } from '../../../../api/workflow'
export type TreeData = {
  flow: ResolvedFlow
  state: ExecutionState | null
  runs: StepRun[]
  artifactVersion: number
}
export type TreeStep = Pick<
  StepExecutionState,
  'status' | 'reason' | 'freshness'
> & {
  gate: ResolvedStep['gate']
  step: ResolvedStep
  run?: StepRun
  stage: string
}
export type TreeGroup = { key: string; name: string; steps: TreeStep[] }

export function groupSteps(
  { flow, state, runs }: TreeData,
  byWorktree: boolean,
) {
  const gates = new Map(
    state?.delegation.map(({ stepId, gate }) => [stepId, gate]),
  )
  const groups = new Map<string, TreeGroup>()
  const current = new Map(runs.map((run) => [run.id, run]))
  const byStep = new Map<string, Map<string, StepRun>>()
  if (byWorktree)
    for (const run of runs) {
      const works = byStep.get(run.stepId) ?? new Map<string, StepRun>()
      // Runs are newest first. Older attempts remain available in Step Inspect.
      if (!works.has(run.worktree)) works.set(run.worktree, run)
      byStep.set(run.stepId, works)
    }
  for (const stage of flow.stages) {
    const group: TreeGroup = {
      key: `stage:${stage.id}`,
      name: stage.displayName,
      steps: [],
    }
    if (!byWorktree) groups.set(group.key, group)
    for (const step of stage.steps) {
      const entry = state?.steps[step.id]
      const active = entry?.currentRunId
        ? current.get(entry.currentRunId)
        : undefined
      const base = {
        stage: stage.displayName,
        step,
        gate: gates.get(step.id) ?? step.gate,
      }
      if (!byWorktree) {
        group.steps.push({
          ...base,
          run: active,
          status: entry?.status ?? 'pending',
          freshness: entry?.freshness ?? 'missing',
          reason: entry?.reason,
        })
        continue
      }
      for (const run of byStep.get(step.id)?.values() ?? []) {
        const key = `work:${run.worktree}`
        const work = groups.get(key) ?? {
          key,
          name: run.worktree.split(/[\\/]/).pop() || run.worktree,
          steps: [] as TreeStep[],
        }
        const latest = run.id === active?.id
        work.steps.push({
          ...base,
          run,
          status: latest && entry ? entry.status : run.status,
          freshness: run.freshness,
          reason: latest ? entry?.reason : undefined,
        })
        groups.set(key, work)
      }
    }
  }
  return [...groups.values()]
}

export function sameFlow(a: FlowKey | undefined, b: FlowKey | undefined) {
  return (
    !!a &&
    !!b &&
    a.id === b.id &&
    a.source.kind === b.source.kind &&
    (a.source.kind !== 'site' ||
      (b.source.kind === 'site' && a.source.siteId === b.source.siteId))
  )
}

export async function latestExecution(
  client: ProjectClient,
  snapshot: ProjectSnapshot,
) {
  const flow = snapshot.selectedFlow?.flow.key
  if (!flow) return null
  const current = snapshot.execution?.execution
  if (current && sameFlow(flow, current.flow)) return current
  if (!snapshot.hasExecutionHistory) return null
  const page = await client.execution.listExecutions({ flow, limit: 1 })
  return page.items[0] ?? null
}
