import { useEffect, useMemo, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { Activity, StepRun } from '../../../../api/execution'
import {
  groupSteps,
  latestExecution,
  type TreeData,
  type TreeStep,
} from '../utils/flow-tree'

export type InspectTarget = {
  request: number
  runId: string
  callId?: string
  invocationId?: string
}
export function useFlowTree() {
  const client = useProject()
  const [data, setData] = useState<TreeData>()
  const [message, setMessage] = useState('Loading flow…')
  const [groupByWorktree, setByWorktree] = useState(false)
  const [selection, setSelection] = useState<TreeStep>()
  const [inspectTarget, setInspectTarget] = useState<InspectTarget>()
  const navigation = useRef(0)
  function select(item: TreeStep) {
    navigation.current++
    setSelection(item)
    setInspectTarget(undefined)
  }
  const [collapsed, setCollapsed] = useState(new Set<string>())
  useEffect(() => {
    let generation = 0
    let artifactVersion = 0
    let executionId: string | undefined
    let reused = new Map<string, StepRun>()
    async function refresh() {
      const request = ++generation
      try {
        const snapshot = await client.getSnapshot()
        const { execution, selectedFlow } = snapshot
        const latest = await latestExecution(client, snapshot)
        const state = !latest
          ? null
          : latest.id === execution?.execution.id
            ? execution
            : await client.execution.getState(latest.id)
        if (request !== generation) return
        const id = state?.execution.id
        const flow = id
          ? await client.execution.getResolvedFlow(id)
          : selectedFlow
            ? await client.workflow.resolveFlow(selectedFlow.flow.key)
            : null
        const runs: StepRun[] = []
        if (id) {
          let cursor: string | undefined
          do {
            const page = await client.execution.listStepRuns({
              executionId: id,
              cursor,
            })
            runs.push(...page.items)
            cursor = page.nextCursor
          } while (cursor && request === generation)
        }
        if (request !== generation) return
        if (executionId !== id) {
          executionId = id
          navigation.current++
          setInspectTarget(undefined)
          setByWorktree(false)
        }
        // A reused result belongs to a prior execution and is absent from this page set.
        const previous = new Map<string, StepRun>()
        if (state) {
          const listed = new Set(runs.map((run) => run.id))
          for (const step of Object.values(state.steps)) {
            const ref = step.currentRunId
            if (!step.reused || !ref || listed.has(ref)) continue
            const run =
              reused.get(ref) ?? (await client.execution.getStepRun(ref))
            if (request !== generation) return
            previous.set(ref, run)
            runs.push(run)
          }
        }
        reused = previous
        setData(flow ? { flow, state, runs, artifactVersion } : undefined)
        setMessage(flow ? '' : 'No flow selected.')
      } catch {
        if (request !== generation) return
        setData(undefined)
        setMessage('Unable to load flow.')
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'project.changed' &&
          event.areas.some((area) =>
            ['workflow', 'artifacts', 'project'].includes(area),
          ))
      ) {
        artifactVersion++
        void refresh()
      } else if (
        event.type === 'project.changed' &&
        event.areas.includes('execution')
      )
        void refresh()
    })
    void refresh()
    return () => {
      generation++
      unsubscribe()
    }
  }, [client])
  const canGroup = !!data?.runs.length
  const byWorktree = canGroup && groupByWorktree
  const groups = useMemo(
    () => (data ? groupSteps(data, byWorktree) : []),
    [data, byWorktree],
  )
  const matches = groups
    .flatMap((group) => group.steps)
    .filter((item) => item.step.id === selection?.step.id)
  const selected =
    matches.find((item) => item.run?.worktree === selection?.run?.worktree) ??
    matches.find(
      (item) => item.run?.id === data?.state?.steps[item.step.id]?.currentRunId,
    ) ??
    matches[0]
  async function inspectActivity(activity: Activity) {
    if (
      !data ||
      (!activity.stepRunId && !activity.toolCallId && !activity.stepId)
    )
      return
    const request = ++navigation.current
    const call = activity.toolCallId
      ? await client.tools.getCall(activity.toolCallId)
      : undefined
    const stepId = call?.stepId ?? activity.stepId
    let run = data.runs.find((r) => r.id === activity.stepRunId)
    if (call && !activity.stepRunId) {
      for (const candidate of data.runs) {
        if (candidate.stepId !== call.stepId) continue
        let cursor: string | undefined
        do {
          const page = await client.execution.listInvocations({
            stepRunId: candidate.id,
            cursor,
          })
          if (page.items.some((t) => t.id === call.taskInvocationId))
            run = candidate
          cursor = page.nextCursor
        } while (!run && cursor)
        if (run) break
      }
    }
    if (navigation.current !== request) return
    if (
      (activity.stepRunId || call) &&
      (!run ||
        run.executionId !== activity.executionId ||
        (call &&
          (call.executionId !== activity.executionId ||
            call.stepId !== run.stepId)))
    )
      throw Error('Run unavailable')
    const candidates = groups
      .flatMap((g) => g.steps)
      .filter((item) => item.step.id === (run?.stepId ?? stepId))
    const item =
      candidates.find((item) => item.run?.worktree === run?.worktree) ??
      candidates[0]
    if (!item) throw Error('Step unavailable')
    setSelection(item)
    const runId = run?.id ?? item.run?.id
    setInspectTarget(
      runId
        ? {
            request,
            runId,
            callId: call?.id,
            invocationId: call?.taskInvocationId,
          }
        : undefined,
    )
  }
  function toggle(key: string) {
    const next = new Set(collapsed)
    if (!next.delete(key)) next.add(key)
    setCollapsed(next)
  }
  return {
    data,
    groups,
    canGroup,
    message,
    selected,
    select,
    inspectActivity,
    inspectTarget,
    byWorktree,
    collapsed,
    toggle,
    switchGroup: () => setByWorktree(!byWorktree),
  }
}
