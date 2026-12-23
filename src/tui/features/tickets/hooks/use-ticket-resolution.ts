import { isDeepStrictEqual } from 'node:util'
import { useLayoutEffect, useRef, useState } from 'react'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import type { StepRun } from '../../../../api/execution'
import type {
  ConfirmRepairRequest,
  RepairPreview,
} from '../../../../api/review'
import type { FeedbackDecision, Ticket } from '../../../../api/tickets'
import { resolutionAction } from '../utils/ticket'
import type { useGroupChat } from './use-group-chat'

type Dialog = {
  ticket: Ticket
  kind: 'resolve' | 'repair'
  read: () => Ticket | undefined
  before?: Ticket
}

function matches(open: Ticket, fresh?: Ticket) {
  return (
    !!fresh &&
    open.id === fresh.id &&
    open.executionId === fresh.executionId &&
    sameFlow(open.flow, fresh.flow) &&
    open.status === fresh.status &&
    resolutionAction(open) === resolutionAction(fresh) &&
    isDeepStrictEqual(open.context, fresh.context) &&
    isDeepStrictEqual(open.feedback, fresh.feedback) &&
    isDeepStrictEqual(open.proposal, fresh.proposal) &&
    isDeepStrictEqual(open.evidence, fresh.evidence) &&
    isDeepStrictEqual(open.openQuestions, fresh.openQuestions) &&
    isDeepStrictEqual(open.recipient, fresh.recipient) &&
    isDeepStrictEqual(open.requester, fresh.requester)
  )
}

function sourceMatches(expected: StepRun, current: StepRun) {
  return (
    expected.id === current.id &&
    expected.stepId === current.stepId &&
    expected.executionId === current.executionId &&
    expected.workId === current.workId &&
    expected.worktree === current.worktree &&
    expected.revision === current.revision
  )
}

export function useTicketResolution(
  chat: ReturnType<typeof useGroupChat>,
  finished: () => void,
) {
  const client = useProject()
  const [binding, setDialog] = useState<Dialog>()
  const [ready, setPreview] = useState<{
    binding: Dialog
    plan: RepairPreview
    run: StepRun
  }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const invalid = useRef(new WeakSet<Dialog>())
  const expected = useRef<{ binding: Dialog; ticket: Ticket }>(undefined)
  function owns(open: Dialog) {
    if (invalid.current.has(open)) return false
    const latest = open.read()
    return (
      matches(open.ticket, latest) ||
      (!!open.before && matches(open.before, latest)) ||
      (expected.current?.binding === open &&
        matches(expected.current.ticket, latest))
    )
  }
  const dialog = binding && owns(binding) ? binding : undefined
  const preview = ready?.binding === dialog ? ready?.plan : undefined
  const worktree = ready?.binding === dialog ? (ready?.run.worktree ?? '') : ''
  useLayoutEffect(() => {
    if (!binding || dialog) return
    invalid.current.add(binding)
    setDialog(undefined)
    setPreview(undefined)
    setError('')
  }, [binding, dialog])

  function close() {
    if (pending.current) return
    if (dialog) invalid.current.add(dialog)
    setDialog(undefined)
    setPreview(undefined)
    setError('')
  }
  async function run(open: Dialog, action: () => Promise<void>) {
    if (pending.current || !owns(open)) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const [view, current] = await Promise.all([
        client.getSnapshot(),
        client.tickets.getTicket(open.ticket.id),
      ])
      if (!owns(open)) return
      if (view.access !== 'manager')
        throw Error('Another client manages this project.')
      if (
        view.session.id !== client.project.session.id ||
        !sameFlow(view.selectedFlow?.flow.key, open.ticket.flow) ||
        !matches(open.ticket, current)
      )
        throw Error('The ticket or selected flow changed. Reopen the ticket.')
      await action()
    } catch (cause) {
      if (!owns(open)) return
      setError(
        cause instanceof Error ? cause.message : 'Unable to update the ticket.',
      )
      chat.reload()
    } finally {
      expected.current = undefined
      pending.current = false
      setBusy(false)
    }
  }
  async function load(open: Dialog) {
    const { ticket } = open
    setPreview(undefined)
    const plan = await client.review.previewRepair(ticket.id)
    if (!owns(open)) return
    if (
      plan.ticketId !== ticket.id ||
      (!ticket.proposal &&
        plan.result.stepRunId !==
          (ticket.feedback?.repairRunId ?? ticket.context.stepRunId))
    )
      throw Error('Repair preview does not match this ticket.')
    const [run, current] = await Promise.all([
      client.execution.getStepRun(plan.result.stepRunId),
      client.tickets.getTicket(ticket.id),
    ])
    if (!owns(open)) return
    if (
      !matches(ticket, current) ||
      run.id !== plan.result.stepRunId ||
      (plan.source === 'invocation' && run.revision !== plan.result.revision) ||
      (!ticket.proposal &&
        !ticket.feedback?.repairRunId &&
        (run.executionId !== ticket.executionId ||
          run.workId !== ticket.context.workId ||
          run.revision !== ticket.context.revision))
    )
      throw Error('Repair context changed. Refresh the preview.')
    setPreview({ binding: open, plan, run })
  }
  function open(ticket: Ticket) {
    const read = chat.reserveResolution(ticket.id)
    const action = resolutionAction(ticket)
    if (!read || !action || pending.current) return
    const next: Dialog = {
      ticket,
      read,
      kind: action === 'Resolve' ? 'resolve' : 'repair',
    }
    setError('')
    setDialog(next)
    if (next.kind === 'repair') void run(next, () => load(next))
  }
  function decide(outcome: FeedbackDecision['outcome'], reason: string) {
    if (dialog?.kind !== 'resolve' || !reason.trim()) return
    const { ticket } = dialog
    const decision = {
      ticketId: ticket.id,
      context: ticket.context,
      outcome,
      reason: reason.trim(),
    }
    void run(dialog, async () => {
      const accepted: Ticket = {
        ...ticket,
        status: outcome === 'repair' ? 'in-progress' : 'done',
        feedback: ticket.feedback && { ...ticket.feedback, decision },
      }
      expected.current = {
        binding: dialog,
        ticket: accepted,
      }
      const updated = await client.tickets.decideFeedback(decision)
      if (!owns(dialog) || !matches(accepted, updated)) return
      chat.reload()
      if (outcome === 'repair') {
        const next: Dialog = {
          kind: 'repair',
          ticket: updated,
          read: dialog.read,
          before: ticket,
        }
        setDialog(next)
        try {
          await load(next)
        } catch (cause) {
          if (!owns(next)) return
          setError(
            cause instanceof Error ? cause.message : 'Unable to load preview.',
          )
        }
      } else {
        setDialog(undefined)
        finished()
      }
    })
  }
  function confirm(affectedRuns: ConfirmRepairRequest['affectedRuns']) {
    if (
      dialog?.kind !== 'repair' ||
      !preview ||
      !ready ||
      preview.repair.kind === 'blocked' ||
      error ||
      (preview.affectedRuns.length && !affectedRuns)
    )
      return
    void run(dialog, async () => {
      const current = await client.execution.getStepRun(ready.run.id)
      if (!owns(dialog)) return
      if (!sourceMatches(ready.run, current))
        throw Error('Repair context changed. Refresh the preview.')
      await client.review.confirmRepair({ previewId: preview.id, affectedRuns })
      if (!owns(dialog)) return
      setDialog(undefined)
      setPreview(undefined)
      finished()
      chat.reload()
    })
  }
  return {
    dialog,
    preview,
    worktree,
    busy,
    error: dialog ? error : '',
    open,
    close,
    decide,
    confirm,
    retry: () => {
      if (dialog) void run(dialog, () => load(dialog))
    },
  }
}
