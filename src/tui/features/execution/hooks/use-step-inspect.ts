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
      online: client.connectionState === 'connected',
      currentResult: undefined as StepResult | undefined,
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
  const [offlineScope, setOfflineScope] = useState<typeof reviewScope>()
  const review = reviewState?.scope === reviewScope ? reviewState : undefined
  const result = review?.result
  const reviewPending = pendingScope === reviewScope
  const isReviewPending = useCallback(() => reviewScope.pending, [reviewScope])
  const reviewOnline = offlineScope !== reviewScope
  const isReviewCurrent = useCallback(
    () => reviewScope.active && reviewScope.online,
    [reviewScope],
  )
  const isResultCurrent = useCallback(
    (result: StepResult) =>
      isReviewCurrent() &&
      !reviewScope.pending &&
      reviewScope.currentResult === result &&
      client.connectionState === 'connected',
    [client, isReviewCurrent, reviewScope],
  )
  useLayoutEffect(() => {
    reviewScope.active = true
    const stop = client.subscribe((event) => {
      if (
        event.type !== 'connection.changed' &&
        (event.type !== 'session.ended' ||
          event.sessionId !== client.project.session.id)
      )
        return
      reviewScope.online =
        event.type === 'connection.changed' && event.state === 'connected'
      reviewScope.read++
      reviewScope.currentResult = undefined
      reviewScope.pending = true
      setPendingScope(reviewScope)
      setOfflineScope(reviewScope.online ? undefined : reviewScope)
      // Flow Tree refreshes the selected run after connection restoration.
    })
    return () => {
      stop()
      reviewScope.active = false
      reviewScope.read++
      reviewScope.pending = false
    }
  }, [client, reviewScope])
  const readResult = useCallback(
    async (fallback?: ReviewFallback) => {
      const scope = reviewScope
      if (!scope.active || !scope.online || !scope.runId || !scope.reviewable)
        return
      const id = ++scope.read
      scope.pending = true
      setPendingScope(scope)
      try {
        const result = await scope.client.review.getResult({
          stepRunId: scope.runId,
        })
        if (id === scope.read) {
          scope.currentResult = result
          setReviewState({ scope, result })
        }
      } catch (error) {
        if (id !== scope.read) return
        scope.currentResult = undefined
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
  const [checkView, setChecks] = useState<{
    source: string
    items: CheckResult[]
  }>()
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
  // Keep manual viewers mounted until replacement groups are ready so an
  // existing selection stays bound to the evidence the user selected.
  const outputSource =
    source && result
      ? result.gate === 'manual'
        ? source
        : JSON.stringify([
            source,
            result.gate,
            result.ref.revision,
            result.outputs,
            !!result.approval,
          ])
      : undefined
  const checkSource =
    source && result ? JSON.stringify([source, result.ref.revision]) : undefined
  const groups = loaded.source === outputSource ? loaded.groups : []
  const checks =
    checkView && checkView.source === checkSource ? checkView.items : []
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
    setChecks(undefined)
    if (
      !run ||
      !result ||
      !outputSource ||
      !checkSource ||
      !metadataKey ||
      tab === 'Log' ||
      refresh === undefined
    )
      return
    async function load(
      current: StepRun,
      result: StepResult,
      outputSource: string,
      checkSource: string,
    ) {
      if (tab === 'Overview') {
        const results = await client.review.getChecks(result.ref)
        if (!active) return
        setChecks({ source: checkSource, items: results })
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
        source: outputSource,
        groups: outputs.map((output) => {
          const existing =
            previous.source === outputSource &&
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
    void load(run, result, outputSource, checkSource).catch(() => {
      if (active) {
        setLoaded({ groups: [] })
        setError('Unable to load step details.')
      }
    })
    return () => {
      active = false
    }
  }, [client, tab, source, refresh, metadataKey, outputSource, checkSource])
  return {
    result,
    readResult,
    reviewPending,
    reviewOnline,
    isReviewPending,
    isReviewCurrent,
    isResultCurrent,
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
