import { useEffect, useMemo, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ReviewItem, StepResult } from '../../../../api/review'
import type { OutputGroup } from './use-step-inspect'

export type ItemSelection = { id: string; revision: string }
export type ViewerReview = {
  items: Map<string, ReviewItem>
  selected?: ItemSelection
  pendingOnly: boolean
  select: (item: ItemSelection) => void
}

export function useOutputReview(
  result: StepResult | undefined,
  setResult: (r: StepResult) => void,
  group: OutputGroup | undefined,
  file: string | undefined,
  choose: (key: string) => void,
) {
  const client = useProject()
  const [items, setItems] = useState<ReviewItem[]>([])
  const [choice, setChoice] = useState<{ file: string; item: ItemSelection }>()
  const [pendingOnly, filter] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const ref = result?.ref
  const total = group ? result?.review.total : 0
  useEffect(() => {
    if (!ref) return
    let generation = 0
    async function load(refresh: boolean) {
      if (!ref) return
      const id = ++generation
      try {
        if (refresh) {
          const updated = await client.review.getResult({
            stepRunId: ref.stepRunId,
          })
          if (id === generation) setResult(updated)
          return
        }
        if (!total) return
        const all: ReviewItem[] = []
        let cursor: string | undefined
        do {
          const page = await client.review.getReviewItems({
            result: ref,
            cursor,
          })
          if (id !== generation) return
          all.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        if (id !== generation) return
        setItems(all)
        if (!all.some((i) => !i.confirmedAt)) filter(false)
      } catch {
        if (id === generation) setError('Unable to load review.')
      }
    }
    const stop = client.subscribe((e) => {
      if (
        e.type === 'project.changed' &&
        e.areas.includes('review') &&
        !lock.current
      )
        void load(true)
    })
    void load(false)
    return () => {
      generation++
      stop()
    }
  }, [client, ref, total, setResult])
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
  async function approve(kind: 'item' | 'all' | 'step' | 'reload') {
    if (
      !ref ||
      lock.current ||
      (kind !== 'reload' && client.info.access === 'read_only')
    )
      return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      if (kind === 'item' && current) {
        const { artifactId, itemId, itemRevision } = current
        await client.review.confirmItem({
          result: ref,
          artifactId,
          itemId,
          itemRevision,
        })
        jump(1, true, current)
      }
      if (kind === 'step') await client.review.approve(ref)
      const next =
        kind === 'all'
          ? await client.review.confirmAll(ref)
          : await client.review.getResult({ stepRunId: ref.stepRunId })
      if (!next.review.remaining) filter(false)
      setResult(next)
    } catch {
      setError('Review changed or unavailable.')
    } finally {
      lock.current = false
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
    error,
    filter,
    clear: () => setChoice(undefined),
  }
}
