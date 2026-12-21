import { useRenderer } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import type { StepRun } from '../../../../api/execution'
import type {
  CreateFeedbackRequest,
  FeedbackTarget,
} from '../../../../api/tickets'
import type { ViewerReview } from './use-output-review'
import type { OutputGroup } from './use-step-inspect'

export function useFeedback(
  run: StepRun | undefined,
  tab: string,
  group: OutputGroup | undefined,
  file: OutputGroup['files'][number] | undefined,
  viewer: ViewerReview,
  initialInvocation?: string,
  toolCallId?: string,
) {
  const renderer = useRenderer()
  const [draft, setDraft] = useState<Omit<CreateFeedbackRequest, 'content'>>()
  const [created, setCreated] = useState<{ id: string; scope: string }>()
  const [log, setLog] = useState(initialInvocation)
  const selection = useRef<CreateFeedbackRequest['selection']>(undefined)
  const activeFile = file?.key
  const item = viewer.selected
  const itemId = item?.id
  const scope = JSON.stringify([
    run?.id,
    run?.revision,
    tab,
    activeFile,
    itemId,
    log,
    tab === 'Log' ? toolCallId : undefined,
  ])
  useEffect(() => {
    selection.current = undefined
    if (!activeFile) return
    function capture() {
      const selected = renderer.getSelection()
      const node = selected?.selectedRenderables[0]
      if (!node || !selected) return
      if (node.id.startsWith('source-lines-')) {
        const offset =
          Number(node.id.slice('source-lines-'.length)) - node.y + 1
        selection.current = {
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
        node.id === `section-${itemId}`
      ) {
        const text = selected.getSelectedText()
        if (text.trim()) selection.current = { kind: 'text', text }
      }
    }
    renderer.on('selection', capture)
    return () => {
      renderer.off('selection', capture)
    }
  }, [renderer, activeFile, itemId])
  function feedback(intent: CreateFeedbackRequest['intent']) {
    if (!run) return
    let target: FeedbackTarget = { kind: 'step' }
    if (file && group)
      target = {
        kind: 'output',
        artifactId: group.ref.artifactId,
        artifactRevision: group.ref.revision,
        path: file.path,
        item:
          item && group.kind !== 'document'
            ? {
                itemId: item.id,
                itemRevision: item.revision,
              }
            : undefined,
      }
    if (tab === 'Log' && log)
      target = { kind: 'log', invocationId: log, toolCallId }
    setDraft({
      intent,
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      target,
      selection: selection.current,
    })
  }

  function close() {
    setDraft(undefined)
  }
  function createdTicket(id: string) {
    setCreated({ id, scope })
    close()
    selection.current = undefined
  }
  return {
    draft,
    created: created?.scope === scope ? created.id : undefined,
    log,
    setLog,
    feedback,
    close,
    createdTicket,
  }
}
