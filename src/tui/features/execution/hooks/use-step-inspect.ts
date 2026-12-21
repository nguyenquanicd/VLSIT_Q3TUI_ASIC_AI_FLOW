import { isDeepStrictEqual } from 'node:util'
import { useEffect, useEffectEvent, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ArtifactRef, OutputView } from '../../../../api/artifacts'
import { ApiError } from '../../../../api/error'
import type { StepRun, TaskInvocation } from '../../../../api/execution'
import type { CheckResult, StepResult } from '../../../../api/review'
import type {
  ArtifactView,
  ResolvedFlow,
  ResolvedStep,
} from '../../../../api/workflow'

export type OutputGroup = {
  ref: ArtifactRef
  label: string
  view?: ArtifactView
  kind: OutputView['kind']
  files: { key: string; path: string; binary: boolean }[]
}

export function useStepInspect(
  run: StepRun | undefined,
  tab: string,
  step: ResolvedStep,
  flow: ResolvedFlow,
  artifactVersion: number,
  taskRunId = run?.id,
) {
  const [result, setResult] = useState<StepResult>()
  const [checks, setChecks] = useState<CheckResult[]>([])
  const [loaded, setLoaded] = useState<{
    source?: string
    groups: OutputGroup[]
  }>({ groups: [] })
  const [choice, choose] = useState<string>()
  const source =
    (tab === 'Outputs' || tab === 'Overview') && run
      ? JSON.stringify([
          run.executionId,
          run.id,
          run.workId,
          run.worktree,
          run.revision,
          run.status,
        ])
      : undefined
  const groups = loaded.source === source ? loaded.groups : []
  const group =
    tab === 'Outputs'
      ? (groups.find((g) => g.files.some((f) => f.key === choice)) ?? groups[0])
      : undefined
  const file = group?.files.find((f) => f.key === choice) ?? group?.files[0]

  const client = useProject()
  const [content, setContent] = useState('')
  const [invocations, setInvocations] = useState<{
    runId: string
    tasks: TaskInvocation[]
  }>()
  const [error, setError] = useState('')
  // A new snapshot clones every run. Only revalidate output metadata when
  // the selected run changes or an artifact-related event arrives.
  const refresh = tab === 'Outputs' && source ? artifactVersion : run
  const snapshot = useEffectEvent(() => ({ step, flow, run }))
  useEffect(() => {
    const { step, flow, run } = snapshot()
    let active = true
    setContent('')
    setError('')
    if (!source) setLoaded({ groups: [] })
    setChecks([])
    if (refresh === undefined || !run) return
    async function load(current: StepRun) {
      if (tab === 'Overview' || tab === 'Log') {
        const items: TaskInvocation[] = []
        let cursor: string | undefined
        do {
          const page = await client.execution.listInvocations({
            stepRunId: taskRunId ?? current.id,
            cursor,
          })
          items.push(...page.items)
          cursor = page.nextCursor
        } while (active && cursor)
        if (!active) return
        setInvocations({ runId: taskRunId ?? current.id, tasks: items })
      }
      if (
        !['waiting', 'completed', 'failed', 'blocked'].includes(current.status)
      ) {
        setResult(undefined)
        setContent('No result available yet.')
        return
      }
      // The run revision identifies the Git checkout. Review has its own revision.
      let result: StepResult
      try {
        result = await client.review.getResult({ stepRunId: current.id })
      } catch (error) {
        if (!active) return
        if (!(error instanceof ApiError) || error.code !== 'NOT_FOUND')
          throw error
        setResult(undefined)
        setLoaded({ groups: [] })
        setContent('No result available yet.')
        return
      }
      if (!active) return
      setResult(result)
      if (tab === 'Log') return
      if (tab === 'Overview') {
        const results = await client.review.getChecks(result.ref)
        if (!active) return
        setChecks(results)
      }
      const outputs: OutputGroup[] = []
      for (const id of new Set([...step.outputs, ...step.modifies])) {
        const view = flow.artifacts.find((a) => a.id === id)?.view
        const ref = result.outputs.find((o) => o.artifactId === id)
        if (!ref) continue
        const revision = await client.artifacts.getRevision({
          ...ref,
          // Approved evidence is available after the original worktree is removed.
          context: result.approval
            ? { kind: 'target' }
            : { kind: 'worktree', workId: current.workId },
        })
        if (!active) return
        if (revision.files.length)
          outputs.push({
            ref,
            view,
            kind: view?.kind ?? 'files',
            label: view?.title || id,
            files: revision.files.map(({ path, binary }) => ({
              key: JSON.stringify([id, path]),
              path,
              binary,
            })),
          })
      }
      setLoaded((previous) => ({
        source,
        groups: outputs.map((output) => {
          const existing =
            previous.source === source &&
            previous.groups.find(
              (g) => g.ref.artifactId === output.ref.artifactId,
            )
          return existing && isDeepStrictEqual(existing, output)
            ? existing
            : output
        }),
      }))
      if (!outputs.length) setContent('No output files available.')
    }
    void load(run).catch(() => {
      if (active) {
        setLoaded({ groups: [] })
        setError('Unable to load step details.')
      }
    })
    return () => {
      active = false
    }
  }, [client, tab, source, refresh, taskRunId])
  return {
    result: result?.ref.stepRunId === run?.id ? result : undefined,
    setResult,
    content,
    group,
    tasks: invocations?.runId === taskRunId ? (invocations?.tasks ?? []) : [],
    loadingTasks: !!taskRunId && invocations?.runId !== taskRunId && !error,
    checks,
    error,
    groups,
    file,
    choose,
  }
}
