import { useEffect, useMemo, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ResultRef, ReviewItem, StepResult } from '../../../../api/review'
import type { useStepInspect } from './use-step-inspect'

export type ItemSelection = { id: string; revision: string }
export type ViewerReview = {
  items: Map<string, ReviewItem>
  selected?: ItemSelection
  pendingOnly: boolean
  select: (item: ItemSelection) => void
}

export type BulkReviewScope = Readonly<{
  ref: Readonly<ResultRef>
  remaining: number
}>

export function matchesBulkReview(scope: BulkReviewScope, result?: StepResult) {
  return (
    !!result &&
    result.ref.stepRunId === scope.ref.stepRunId &&
    result.ref.revision === scope.ref.revision &&
    result.review.remaining === scope.remaining
  )
}

export function useOutputReview(
  {
    result,
    readResult,
    isReviewPending,
    isReviewCurrent,
    reviewPending,
    reviewReadError,
    group,
    choose,
  }: ReturnType<typeof useStepInspect>,
  file: string | undefined,
) {
  const client = useProject()
  const [items, setItems] = useState<ReviewItem[]>([])
  const [choice, setChoice] = useState<{ file: string; item: ItemSelection }>()
  const [pendingOnly, filter] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef<'all' | 'other' | undefined>(undefined)
  const ref = result?.ref
  const total = group ? result?.review.total : 0
  useEffect(
    () =>
      client.subscribe((event) => {
        if (
          event.type === 'project.changed' &&
          event.areas.includes('review') &&
          lock.current !== 'other'
        )
          void readResult()
      }),
    [client, readResult],
  )
  useEffect(() => {
    if (result?.review.remaining === 0) filter(false)
    if (!result || !total) return
    let active = true
    async function loadItems(result: ResultRef) {
      try {
        const all: ReviewItem[] = []
        let cursor: string | undefined
        do {
          const page = await client.review.getReviewItems({ result, cursor })
          if (!active) return
          all.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        setItems(all)
        if (!all.some((i) => !i.confirmedAt)) filter(false)
      } catch {
        if (active) setError('Unable to load review.')
      }
    }
    // An explicit Reload also retries the item read when the result ref is unchanged.
    void loadItems(result.ref)
    return () => {
      active = false
    }
  }, [client, result, total])
  const selected = choice?.file === file ? choice?.item : undefined
  const current = items.find(
    (i) =>
      i.artifactId === group?.ref.artifactId &&
      i.itemId === selected?.id &&
      i.itemRevision === selected.revision,
  )
  const pending = pendingOnly && !!result?.review.remaining
  const visible = useMemo(
    () => (pending ? items.filter((i) => !i.confirmedAt) : items),
    [items, pending],
  )
  const position = current ? visible.indexOf(current) + 1 : 0
  function jump(direction: 1 | -1, onlyPending = pending, skip?: ReviewItem) {
    const index = current ? items.indexOf(current) : direction === 1 ? -1 : 0
    for (let n = 1; n <= items.length; n++) {
      const item = items[(index + direction * n + items.length) % items.length]
      if (!item || (onlyPending && item.confirmedAt) || item === skip) continue
      const key = JSON.stringify([item.artifactId, item.path])
      choose(key)
      setChoice({
        file: key,
        item: { id: item.itemId, revision: item.itemRevision },
      })
      return
    }
  }
  async function approve(
    ...[kind, scope]: ['item' | 'step' | 'reload'] | ['all', BulkReviewScope]
  ) {
    if (
      !isReviewCurrent() ||
      lock.current ||
      (kind !== 'reload' &&
        (!ref || isReviewPending() || client.info.access === 'read_only')) ||
      (kind === 'all' &&
        (error || reviewReadError || !matchesBulkReview(scope, result)))
    )
      return
    lock.current = kind === 'all' ? 'all' : 'other'
    setBusy(true)
    setError('')
    try {
      if (kind === 'all' && result) {
        const confirmed = await client.review.confirmAll(scope.ref)
        // Read after the ACK so a pre-confirmation snapshot cannot win.
        await readResult({ before: result, confirmed })
        return
      }
      if (kind === 'item' && current && ref) {
        const { artifactId, itemId, itemRevision } = current
        await client.review.confirmItem({
          result: ref,
          artifactId,
          itemId,
          itemRevision,
        })
        if (!isReviewCurrent()) return
        jump(1, true, current)
      }
      if (kind === 'step' && ref) await client.review.approve(ref)
      await readResult()
    } catch {
      if (isReviewCurrent()) setError('Review changed or unavailable.')
    } finally {
      lock.current = undefined
      setBusy(false)
    }
  }
  const artifactId = group?.ref.artifactId
  const byId = useMemo(
    () =>
      new Map(
        items
          .filter((i) => i.artifactId === artifactId)
          .map((i) => [i.itemId, i]),
      ),
    [items, artifactId],
  )
  const viewer = useMemo<ViewerReview>(
    () => ({
      selected,
      pendingOnly: pending,
      items: byId,
      select: (item) => {
        if (file)
          setChoice({ file, item: { id: item.id, revision: item.revision } })
      },
    }),
    [file, selected, pending, byId],
  )
  return {
    viewer,
    position,
    total: (pending ? result?.review.remaining : result?.review.total) ?? 0,
    current,
    approve,
    jump,
    busy,
    error: error || reviewReadError,
    refreshing: reviewPending,
    filter,
    clear: () => setChoice(undefined),
  }
}
