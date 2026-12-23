import { useLayoutEffect, useMemo, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { FlowKey } from '../../../../api/common'
import type { Activity, StepRun } from '../../../../api/execution'
import {
  groupSteps,
  latestExecution,
  sameFlow,
  type TreeData,
  type TreeStep,
} from '../utils/flow-tree'

export type InspectTarget = {
  request: number
  runId: string
  callId?: string
  invocationId?: string
}
const flowMessages = {
  pending: 'Loading flow…',
  empty: 'No flow selected.',
  error: 'Unable to load flow.',
  ready: '',
}
type ViewStatus = keyof typeof flowMessages

export function useFlowTree() {
  const client = useProject()
  // Async handlers keep their original owner and scope; a reset invalidates them
  // immediately, even before React replaces the visible rows.
  const owner = useMemo(
    () => ({
      client,
      active: false,
      flow: undefined as FlowKey | undefined,
      executionId: undefined as string | undefined,
      navigation: 0,
      scope: 0,
    }),
    [client],
  )
  const [view, setView] = useState<{
    owner: typeof owner
    scope: number
    data?: TreeData
    status: ViewStatus
  }>()
  const data = view?.owner === owner ? view.data : undefined
  const status = view?.owner === owner ? view.status : 'pending'
  function isCurrentScope() {
    return owner.active && view?.owner === owner && view.scope === owner.scope
  }
  const [groupByWorktree, setByWorktree] = useState(false)
  const [selection, setSelection] = useState<TreeStep>()
  const [inspectTarget, setInspectTarget] = useState<InspectTarget>()
  const [activityUnavailable, setActivityUnavailable] = useState(false)
  function select(item: TreeStep) {
    if (!data || !isCurrentScope()) return
    owner.navigation++
    setSelection(item)
    setInspectTarget(undefined)
    setActivityUnavailable(false)
  }
  const [collapsed, setCollapsed] = useState(new Set<string>())
  useLayoutEffect(() => {
    const { client } = owner
    owner.active = true
    function reset(status: Exclude<ViewStatus, 'ready'>) {
      const scope = ++owner.scope
      setView({ owner, scope, status })
      setSelection(undefined)
      setInspectTarget(undefined)
      setActivityUnavailable(false)
      setByWorktree(false)
      setCollapsed(new Set())
    }
    reset('pending')
    let generation = 0
    let artifactVersion = 0
    let loaded = false
    let awaitingRestore = false
    let reused = new Map<string, StepRun>()
    async function refresh() {
      const request = ++generation
      try {
        const snapshot = await client.getSnapshot()
        if (request !== generation) return
        const { execution, selectedFlow } = snapshot
        const key = selectedFlow?.flow.key
        if ((owner.flow || key) && !sameFlow(owner.flow, key)) {
          owner.flow = key
          owner.executionId = undefined
          reused.clear()
          loaded = false
          reset(key ? 'pending' : 'empty')
        }
        const latest = await latestExecution(client, snapshot)
        if (request !== generation) return
        const id = latest?.id
        if (latest && !sameFlow(latest.flow, key))
          throw Error('Execution does not belong to the selected flow')
        if (owner.executionId !== id) {
          owner.executionId = id
          reused.clear()
          loaded = false
          reset('pending')
        }
        const state = !latest
          ? null
          : latest.id === execution?.execution.id
            ? execution
            : await client.execution.getState(latest.id)
        if (request !== generation) return
        const flow = id
          ? await client.execution.getResolvedFlow(id)
          : selectedFlow
            ? await client.workflow.resolveFlow(selectedFlow.flow.key)
            : null
        if (request !== generation) return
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
        loaded = !!flow
        setView({
          owner,
          scope: owner.scope,
          data: flow ? { flow, state, runs, artifactVersion } : undefined,
          status: flow ? 'ready' : 'empty',
        })
      } catch {
        if (
          request !== generation ||
          (loaded && client.connectionState !== 'connected')
        )
          return
        loaded = false
        reset('error')
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'connection.changed') {
        awaitingRestore = event.state !== 'connected'
        if (awaitingRestore) {
          // The restored notification follows the fresh connection snapshot.
          // Until then, discard old reads without dropping the displayed scope.
          generation++
        } else {
          artifactVersion++
          void refresh()
        }
        return
      }
      if (awaitingRestore || event.type !== 'project.changed') return
      if (
        event.areas.some((area) =>
          ['workflow', 'artifacts', 'project'].includes(area),
        )
      ) {
        artifactVersion++
        void refresh()
      } else if (event.areas.includes('execution')) void refresh()
    })
    void refresh()
    return () => {
      generation++
      owner.active = false
      owner.navigation++
      unsubscribe()
    }
  }, [owner])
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
  async function inspectActivity(activity: Activity, signal: AbortSignal) {
    if (
      !data ||
      !isCurrentScope() ||
      data.state?.execution.id !== activity.executionId ||
      (!activity.stepRunId && !activity.toolCallId && !activity.stepId)
    )
      return
    const request = ++owner.navigation
    const current = () =>
      !signal.aborted && isCurrentScope() && request === owner.navigation
    setActivityUnavailable(false)
    const { client } = owner
    try {
      const call = activity.toolCallId
        ? await client.tools.getCall(activity.toolCallId)
        : undefined
      if (!current()) return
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
            if (!current()) return
            if (page.items.some((t) => t.id === call.taskInvocationId))
              run = candidate
            cursor = page.nextCursor
          } while (!run && cursor)
          if (run) break
        }
      }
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
    } catch {
      if (current()) setActivityUnavailable(true)
    }
  }
  function toggle(key: string) {
    const next = new Set(collapsed)
    if (!next.delete(key)) next.add(key)
    setCollapsed(next)
  }
  return {
    data,
    scope: view?.scope,
    groups,
    canGroup,
    status,
    message: flowMessages[status],
    selected,
    select,
    inspectActivity,
    activityUnavailable,
    inspectTarget,
    byWorktree,
    collapsed,
    toggle,
    switchGroup: () => setByWorktree(!byWorktree),
  }
}
