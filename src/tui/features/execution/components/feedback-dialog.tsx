import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Checkbox } from '@tui/components/ui/checkbox'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { Textarea } from '@tui/components/ui/textarea'
import { useProject } from '@tui/features/project/lib/client'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { CreateFeedbackRequest } from '../../../../api/tickets'
import type { FeedbackDraft } from '../hooks/use-feedback'

export function FeedbackDialog({
  draft,
  onClose,
  onCreated,
}: {
  draft: FeedbackDraft
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const client = useProject()
  const theme = useTheme()
  const [content, setContent] = useState('')
  const [blocking, setBlocking] = useState(draft.intent === 'request_changes')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { selection, target, context, intent, binary, name, itemLabel } = draft
  const [range, setRange] = useState(
    selection?.kind === 'lines' ? `${selection.first}-${selection.last}` : '',
  )
  async function send() {
    if (busy || !content.trim()) return
    let selected: CreateFeedbackRequest['selection'] =
      selection?.kind === 'text' ? selection : undefined
    if (range.trim()) {
      const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim())
      if (
        !match ||
        !Number(match[1]) ||
        Number(match[2] ?? match[1]) < Number(match[1])
      ) {
        setError('Enter a line or range such as 12-18.')
        return
      }
      selected = {
        kind: 'lines',
        first: Number(match[1]),
        last: Number(match[2] ?? match[1]),
      }
    }
    setBusy(true)
    try {
      const t = await client.tickets.createFeedback({
        context,
        target,
        intent,
        selection: selected,
        blocking,
        content: content.trim(),
      })
      onCreated(t.id)
    } catch {
      setBusy(false)
      setError('Unable to create ticket. Check the selection and revision.')
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent width={58} paddingY={1} gap={1}>
        <DialogTitle>
          {draft.intent === 'discuss' ? 'Discuss' : 'Request Changes'}
        </DialogTitle>
        <text>
          {[
            name,
            target.kind === 'output'
              ? target.path
              : target.kind === 'log'
                ? target.invocationId
                : null,
            target.kind === 'output' && target.item
              ? (itemLabel ?? target.item.itemId)
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </text>
        <text>{`Git revision: ${context.revision}`}</text>
        {target.kind === 'log' && target.toolCallId && (
          <text>{`Tool call: ${target.toolCallId}`}</text>
        )}
        {target.kind === 'output' && (
          <text>{`Artifact revision: ${target.artifactRevision}`}</text>
        )}
        {selection?.kind === 'text' ? (
          <text maxHeight={3} fg={theme.mutedForeground}>
            {selection.text}
          </text>
        ) : target.kind === 'output' && !target.item && !binary ? (
          <Input
            label="Lines"
            placeholder="Lines (optional, e.g. 12-18)"
            value={range}
            onValueChange={setRange}
          />
        ) : null}
        <Textarea
          label="Feedback"
          placeholder="Your feedback"
          autoFocus
          height={3}
          value={content}
          onValueChange={setContent}
        />
        <Checkbox
          checked={blocking}
          onCheckedChange={(v) => setBlocking(v === true)}
        >
          Blocking
        </Checkbox>
        {error && <text fg={theme.destructive}>{error}</text>}
        <DialogFooter>
          <DialogClose>Cancel</DialogClose>
          <Button
            disabled={busy || !content.trim()}
            onPress={() => void send()}
          >
            Create ticket
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
