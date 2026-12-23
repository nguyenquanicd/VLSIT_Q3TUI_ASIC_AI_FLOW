import { isDeepStrictEqual } from 'node:util'
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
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

type ReviewFallback = { before: StepResult; confirmed: StepResult }

export function useStepInspect(
  run: StepRun | undefined,
  tab: string,
  step: ResolvedStep,
  flow: ResolvedFlow,
  artifactVersion: number,
  taskRunId = run?.id,
) {
  const client = useProject()
  const runId = run?.id
  const reviewable =
    !!run && ['waiting', 'completed', 'failed', 'blocked'].includes(run.status)
  // Inspection, review events and action acknowledgements share one read order.
  const reviewScope = useMemo(
    () => ({
      client,
      runId,
      reviewable,
      active: false,
      read: 0,
      pending: false,
    }),
    [client, runId, reviewable],
  )
  const [reviewState, setReviewState] = useState<{
    scope: typeof reviewScope
    result?: StepResult
    error?: string
    missing?: boolean
  }>()
  const [pendingScope, setPendingScope] = useState<typeof reviewScope>()
  const review = reviewState?.scope === reviewScope ? reviewState : undefined
  const result = review?.result
  const reviewPending = pendingScope === reviewScope
  const isReviewPending = useCallback(() => reviewScope.pending, [reviewScope])
  const isReviewCurrent = useCallback(() => reviewScope.active, [reviewScope])
  useLayoutEffect(() => {
    reviewScope.active = true
    return () => {
      reviewScope.active = false
      reviewScope.read++
      reviewScope.pending = false
    }
  }, [reviewScope])
  const readResult = useCallback(
    async (fallback?: ReviewFallback) => {
      const scope = reviewScope
      if (!scope.active || !scope.runId || !scope.reviewable) return
      const id = ++scope.read
      scope.pending = true
      setPendingScope(scope)
      try {
        const result = await scope.client.review.getResult({
          stepRunId: scope.runId,
        })
        if (id === scope.read) setReviewState({ scope, result })
      } catch (error) {
        if (id !== scope.read) return
        if (error instanceof ApiError && error.code === 'NOT_FOUND') {
          setReviewState({ scope, missing: true })
          return
        }
        setReviewState((previous) => {
          const current =
            previous?.scope === scope ? previous.result : undefined
          return {
            scope,
            result:
              fallback && current === fallback.before
                ? fallback.confirmed
                : current,
            error: 'Unable to load review.',
          }
        })
      } finally {
        if (id === scope.read) {
          scope.pending = false
          setPendingScope(undefined)
        }
      }
    },
    [reviewScope],
  )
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

  const [content, setContent] = useState('')
  const [invocations, setInvocations] = useState<{
    runId: string
    tasks: TaskInvocation[]
  }>()
  const [error, setError] = useState('')
  const [invocationError, setInvocationError] = useState('')
  // A new snapshot clones every run. Only revalidate output metadata when
  // the selected run changes or an artifact-related event arrives.
  const refresh = tab === 'Outputs' && source ? artifactVersion : run
  const readBasis = useMemo(
    () => ({ refresh, source, tab }),
    [refresh, source, tab],
  )
  useLayoutEffect(() => {
    if (readBasis.refresh !== undefined) void readResult()
  }, [readResult, readBasis])
  const snapshot = useEffectEvent(() => ({ step, flow, run, result }))
  const metadataKey = result
    ? JSON.stringify([result.ref.revision, result.outputs, !!result.approval])
    : undefined
  useEffect(() => {
    if (!taskRunId || tab === 'Outputs' || refresh === undefined) return
    let active = true
    setInvocationError('')
    async function load(id: string) {
      const items: TaskInvocation[] = []
      let cursor: string | undefined
      do {
        const page = await client.execution.listInvocations({
          stepRunId: id,
          cursor,
        })
        if (!active) return
        items.push(...page.items)
        cursor = page.nextCursor
      } while (cursor)
      setInvocations({ runId: id, tasks: items })
    }
    void load(taskRunId).catch(() => {
      if (active) setInvocationError('Unable to load step details.')
    })
    return () => {
      active = false
    }
  }, [client, tab, taskRunId, refresh])
  useEffect(() => {
    const { step, flow, run, result } = snapshot()
    let active = true
    setContent('')
    setError('')
    if (!source || !result) setLoaded({ groups: [] })
    setChecks([])
    if (
      !run ||
      !result ||
      !metadataKey ||
      tab === 'Log' ||
      refresh === undefined
    )
      return
    async function load(current: StepRun, result: StepResult) {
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
    void load(run, result).catch(() => {
      if (active) {
        setLoaded({ groups: [] })
        setError('Unable to load step details.')
      }
    })
    return () => {
      active = false
    }
  }, [client, tab, source, refresh, metadataKey])
  return {
    result,
    readResult,
    reviewPending,
    isReviewPending,
    isReviewCurrent,
    reviewReadError: review?.error,
    content:
      run && (!reviewable || review?.missing)
        ? 'No result available yet.'
        : content,
    group,
    tasks: invocations?.runId === taskRunId ? (invocations?.tasks ?? []) : [],
    loadingTasks:
      !!taskRunId && invocations?.runId !== taskRunId && !invocationError,
    checks,
    error: error || invocationError || review?.error,
    groups,
    file,
    choose,
  }
}
