import type { Renderable } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { StepRun } from '../../../../api/execution'
import type {
  CreateFeedbackRequest,
  FeedbackTarget,
} from '../../../../api/tickets'
import type { ItemSelection, ViewerReview } from './use-output-review'
import type { OutputGroup } from './use-step-inspect'

type FeedbackContext = {
  scope: string
  context: CreateFeedbackRequest['context']
  target: FeedbackTarget
  selection?: CreateFeedbackRequest['selection']
  name: string
  binary: boolean
  itemLabel?: string
}

export type FeedbackDraft = FeedbackContext & {
  intent: CreateFeedbackRequest['intent']
}

export type RenderedSection = {
  target: Extract<FeedbackTarget, { kind: 'output' }>
  label: string
}

export function useFeedback(
  run: StepRun | undefined,
  tab: string,
  group: OutputGroup | undefined,
  file: OutputGroup['files'][number] | undefined,
  viewer: ViewerReview,
  name: string,
  initialInvocation?: string,
  toolCallId?: string,
) {
  const renderer = useRenderer()
  const [draft, setDraft] = useState<FeedbackDraft>()
  const [created, setCreated] = useState<{ id: string; scope: string }>()
  const [log, setLog] = useState(initialInvocation)
  const selection = useRef<FeedbackContext | undefined>(undefined)
  const current = useRef<FeedbackContext | undefined>(undefined)
  const previousChoice = useRef<ItemSelection | undefined>(undefined)
  const pinnedItem = useRef<FeedbackContext | undefined>(undefined)
  const sectionNodes = useRef(new WeakMap<Renderable, RenderedSection>())
  const logPages = useRef(new WeakMap<Renderable, string>())
  const bindSection = useCallback(
    (node: Renderable, section: RenderedSection) => {
      sectionNodes.current.set(node, section)
    },
    [],
  )
  const activeFile = tab === 'Outputs' ? file?.key : undefined
  const item = tab === 'Outputs' ? viewer.selected : undefined
  const itemId = item?.id
  const scope = JSON.stringify([
    run?.id,
    run?.revision,
    run?.workId,
    tab,
    activeFile,
    itemId,
    tab === 'Log' ? log : undefined,
    tab === 'Log' ? toolCallId : undefined,
  ])
  const bindLogPage = useCallback(
    (node: Renderable, callId: string) => {
      if (tab !== 'Log' || !log || callId !== toolCallId) return
      const pages = logPages.current
      pages.set(node, scope)
      return () => {
        pages.delete(node)
      }
    },
    [log, scope, tab, toolCallId],
  )
  useLayoutEffect(() => {
    const sameChoice = previousChoice.current === item
    previousChoice.current = item
    // Explicitly choosing the same item ID again is still a new choice.
    if (selection.current?.scope !== scope || !sameChoice)
      selection.current = undefined
    if (pinnedItem.current?.scope !== scope || !sameChoice)
      pinnedItem.current = undefined
    if (!run) {
      current.current = undefined
      return
    }
    let target: FeedbackTarget = { kind: 'step' }
    let itemLabel: string | undefined
    if (file && group) {
      const pinned = pinnedItem.current?.target
      // Keep the original item target for feedback, but never use it with a
      // fresh drag on a different artifact revision.
      const boundItem = pinned
        ? pinned.kind === 'output' &&
          pinned.artifactRevision === group.ref.revision
          ? pinned.item
          : undefined
        : item && group.kind !== 'document'
          ? { itemId: item.id, itemRevision: item.revision }
          : undefined
      const row = boundItem && viewer.items.get(boundItem.itemId)
      if (
        boundItem &&
        row?.itemRevision === boundItem.itemRevision &&
        row.path === file.path
      )
        itemLabel = row.label
      target = {
        kind: 'output',
        artifactId: group.ref.artifactId,
        artifactRevision: group.ref.revision,
        path: file.path,
        ...(boundItem ? { item: boundItem } : {}),
      }
    }
    if (tab === 'Log' && log)
      target = { kind: 'log', invocationId: log, toolCallId }
    current.current = {
      scope,
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      target,
      name,
      binary: !!file?.binary,
      itemLabel,
    }
    if (item && target.kind === 'output' && target.item) {
      const existing = pinnedItem.current
      if (!existing) pinnedItem.current = current.current
      else if (!existing.itemLabel && itemLabel)
        pinnedItem.current = { ...existing, itemLabel }
    }
  }, [scope, run, tab, group, file, item, log, toolCallId, name, viewer.items])
  useEffect(() => {
    function capture() {
      const context = current.current
      const selected = renderer.getSelection()
      const node = selected?.selectedRenderables[0]
      if (!context || !node || node.isDestroyed || !selected) return
      if (context.target.kind === 'log' && context.target.toolCallId) {
        const pages = logPages.current
        if (!selected.selectedRenderables.some((page) => pages.has(page)))
          return
        const valid = selected.selectedRenderables.every(
          (page) => !page.isDestroyed && pages.get(page) === context.scope,
        )
        const text = valid ? selected.getSelectedText() : ''
        selection.current = text.trim()
          ? { ...context, selection: { kind: 'text', text } }
          : undefined
        return
      }
      if (context.target.kind !== 'output' || context.binary) return
      let origin = context
      let range: CreateFeedbackRequest['selection']
      if (node.id.startsWith('source-lines-')) {
        const offset =
          Number(node.id.slice('source-lines-'.length)) - node.y + 1
        range = {
          kind: 'lines',
          first: Math.max(
            1,
            offset + Math.min(selected.anchor.y, selected.focus.y),
          ),
          last: offset + Math.max(selected.anchor.y, selected.focus.y),
        }
      } else if (
        node.id.startsWith('markdown-block-') ||
        node.id === 'output-document' ||
        node.id.startsWith('section-')
      ) {
        const text = selected.getSelectedText()
        if (text.trim()) range = { kind: 'text', text }
        for (
          let parent: Renderable | null = node;
          parent;
          parent = parent.parent
        ) {
          const section = sectionNodes.current.get(parent)
          if (!section) continue
          const { target } = section
          if (
            target.artifactId !== context.target.artifactId ||
            target.artifactRevision !== context.target.artifactRevision ||
            target.path !== context.target.path
          )
            return
          origin = { ...context, target, itemLabel: section.label }
          if (range) pinnedItem.current = origin
          break
        }
      } else return
      selection.current = range ? { ...origin, selection: range } : undefined
    }
    renderer.on('selection', capture)
    return () => {
      renderer.off('selection', capture)
    }
  }, [renderer])
  function feedback(intent: CreateFeedbackRequest['intent']) {
    const context = selection.current ?? pinnedItem.current ?? current.current
    if (context) setDraft({ ...context, intent })
  }

  function close() {
    setDraft(undefined)
  }
  function createdTicket(id: string) {
    if (draft) setCreated({ id, scope: draft.scope })
    close()
    selection.current = undefined
  }
  return {
    draft,
    created: created?.scope === scope ? created.id : undefined,
    bindSection,
    bindLogPage,
    log,
    setLog,
    feedback,
    close,
    createdTicket,
  }
}
