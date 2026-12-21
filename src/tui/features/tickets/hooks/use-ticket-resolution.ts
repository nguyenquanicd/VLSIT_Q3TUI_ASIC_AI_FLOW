import { useRef, useState } from 'react'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import type {
  ConfirmRepairRequest,
  RepairPreview,
} from '../../../../api/review'
import type { FeedbackDecision, Ticket } from '../../../../api/tickets'
import { resolutionAction } from '../utils/ticket'

export function useTicketResolution(reload: () => void, finished: () => void) {
  const client = useProject()
  const [dialog, setDialog] = useState<{
    ticket: Ticket
    kind: 'resolve' | 'repair'
  }>()
  const [worktree, setWorktree] = useState('')
  const [preview, setPreview] = useState<RepairPreview>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  function close() {
    if (pending.current) return
    setDialog(undefined)
    setPreview(undefined)
    setError('')
  }
  async function run(ticket: Ticket, action: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const view = await client.getSnapshot()
      if (view.access === 'read_only')
        throw Error('Another client manages this project.')
      if (!sameFlow(view.selectedFlow?.flow.key, ticket.flow))
        throw Error('The selected flow changed. Reopen the ticket.')
      await action()
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Unable to update the ticket.',
      )
      reload()
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  async function load(ticket: Ticket) {
    setPreview(undefined)
    setWorktree('')
    const current = ticket.proposal
      ? await client.tickets.getTicket(ticket.id)
      : ticket
    if (
      ticket.proposal &&
      (!current.proposal || resolutionAction(current) !== 'Preview repair')
    )
      throw Error('Repair proposal changed. Reopen the ticket.')
    setDialog({ ticket: current, kind: 'repair' })
    const plan = await client.review.previewRepair(ticket.id)
    const run = await client.execution.getStepRun(plan.result.stepRunId)
    setWorktree(run.worktree)
    setPreview(plan)
  }
  function open(ticket: Ticket) {
    setError('')
    const action = resolutionAction(ticket)
    if (action === 'Resolve') setDialog({ ticket, kind: 'resolve' })
    if (action === 'Preview repair') {
      setDialog({ ticket, kind: 'repair' })
      void run(ticket, () => load(ticket))
    }
  }
  function decide(outcome: FeedbackDecision['outcome'], reason: string) {
    if (dialog?.kind !== 'resolve' || !reason.trim()) return
    const { ticket } = dialog
    void run(ticket, async () => {
      const updated = await client.tickets.decideFeedback({
        ticketId: ticket.id,
        context: ticket.context,
        outcome,
        reason: reason.trim(),
      })
      reload()
      if (outcome === 'repair') await load(updated)
      else {
        setDialog(undefined)
        finished()
      }
    })
  }
  function confirm(affectedRuns: ConfirmRepairRequest['affectedRuns']) {
    if (
      dialog?.kind !== 'repair' ||
      !preview ||
      preview.repair.kind === 'blocked' ||
      error ||
      (preview.affectedRuns.length && !affectedRuns)
    )
      return
    void run(dialog.ticket, async () => {
      await client.review.confirmRepair({ previewId: preview.id, affectedRuns })
      setDialog(undefined)
      setPreview(undefined)
      finished()
      reload()
    })
  }
  return {
    dialog,
    preview,
    worktree,
    busy,
    error,
    open,
    close,
    decide,
    confirm,
    retry: () => {
      if (dialog) void run(dialog.ticket, () => load(dialog.ticket))
    },
  }
}
