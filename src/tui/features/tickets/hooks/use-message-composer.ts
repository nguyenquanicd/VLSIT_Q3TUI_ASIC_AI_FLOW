import { useRef, useState } from 'react'
import type { TextareaHandle } from '@tui/components/ui/textarea'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import { useProjectSwitchGuard } from '@tui/features/project/lib/project-switch'
import { ApiError } from '../../../../api/error'
import type {
  AnswerTarget,
  Message,
  Question,
  Ticket,
  TicketIntervention,
} from '../../../../api/tickets'
import { canAnswer, mentioned } from '../utils/ticket'
import type { useGroupChat } from './use-group-chat'

interface Draft {
  text: string
  reply?: Message
  questions: Question[]
  excluded?: ExcludedQuestion[]
  choices: Record<string, string>
  error?: string
  busy?: boolean
}

interface ExcludedQuestion {
  question: Question
  reason: string
}

const empty: Draft = { text: '', questions: [], choices: {} }

export function useMessageComposer(chat: ReturnType<typeof useGroupChat>) {
  const client = useProject()
  const input = useRef<TextareaHandle>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const sending = useRef(new Set<string>())
  const submitted = useRef(new WeakSet<() => boolean>())
  useProjectSwitchGuard(() => {
    if (sending.current.size)
      throw Error(
        'Wait for Group Chat to finish sending before switching projects.',
      )
    if (
      Object.values(drafts).some(
        ({ text, reply, questions }) => text || reply || questions.length,
      )
    )
      throw Error(
        'Send or clear unsent Group Chat drafts before switching projects.',
      )
  })
  const [dialog, setDialog] = useState<{
    question: Question
    kind: TicketIntervention['kind']
    error?: string
    current: () => boolean
    sameConnection: () => boolean
  }>()
  const { ticket, participants, questions } = chat
  const id = ticket?.id ?? ''
  const draft = drafts[id] ?? empty
  function write(change: Partial<Draft>) {
    setDrafts((old) => ({
      ...old,
      [id]: { ...(old[id] ?? empty), error: undefined, ...change },
    }))
  }
  function update(change: Partial<Draft>) {
    if (chat.ownsTicket(id)) write(change)
  }
  function finish() {
    sending.current.delete(id)
    setDrafts((old) =>
      old[id]?.busy ? { ...old, [id]: { ...old[id], busy: false } } : old,
    )
  }
  const targets = draft.questions
  const answering = targets.length > 0 || !!draft.excluded
  const mentions = answering
    ? []
    : mentioned(
        draft.text,
        participants,
        draft.choices,
        ticket?.context.workId ?? '',
      )
  const unresolved = mentions.some(
    (m) => m.participant.type === 'step' && !m.workId,
  )
  function reply(
    message: Message,
    option?: string,
    action?: TicketIntervention['kind'],
  ) {
    if (!chat.ownsTicket(id)) return
    const question = questions.find(
      (q) => q.id === message.questionId && canAnswer(q),
    )
    if (action) {
      const lease = chat.reserveIntervention(id)
      if (
        lease &&
        question &&
        question.messageId === message.id &&
        ticket?.escalation?.questionId === question.id &&
        ticket.escalation.actions?.includes(action) &&
        !sending.current.has(id)
      )
        setDialog({
          question,
          kind: action,
          ...lease,
        })
      return
    }
    update({
      reply: question ? undefined : message,
      questions: question ? [question] : [],
      excluded: undefined,
      text: option ?? draft.text,
    })
    input.current?.focus()
  }
  function cancel() {
    update({ reply: undefined, questions: [], excluded: undefined })
    input.current?.focus()
  }
  function remove(question: Question) {
    update({ questions: targets.filter((t) => t.id !== question.id) })
  }
  async function intervene(intervention: TicketIntervention) {
    if (
      !dialog?.current() ||
      !ticket ||
      dialog.kind !== intervention.kind ||
      dialog.question.ticketId !== id ||
      chat.observer ||
      !chat.ownsTicket(id) ||
      sending.current.has(id)
    )
      return
    const { question, current: ownsIntervention } = dialog
    sending.current.add(id)
    update({ busy: true })
    try {
      const [view, current, q] = await Promise.all([
        client.getSnapshot(),
        client.tickets.getTicket(id),
        client.tickets.getQuestion(question.id),
      ])
      if (!ownsIntervention()) return
      if (view.access !== 'manager')
        throw Error('Another client manages this project.')
      if (
        current.id !== id ||
        view.session.id !== client.project.session.id ||
        !sameFlow(chat.flow, view.selectedFlow?.flow.key) ||
        !sameFlow(chat.flow, current.flow) ||
        current.context.stepRunId !== ticket.context.stepRunId ||
        current.context.workId !== ticket.context.workId ||
        current.context.revision !== ticket.context.revision ||
        current.status === 'done' ||
        current.escalation?.questionId !== question.id ||
        !current.escalation.actions?.includes(intervention.kind) ||
        !current.openQuestions.includes(question.id) ||
        !canAnswer(q) ||
        q.ticketId !== id ||
        q.id !== question.id ||
        q.messageId !== question.messageId ||
        q.context.stepRunId !== question.context.stepRunId ||
        q.context.workId !== question.context.workId ||
        q.context.revision !== question.context.revision
      )
        throw Error('Escalation changed. Reopen the ticket.')
      const content =
        intervention.kind === 'extend'
          ? `Authorize ${intervention.attempts} more ${intervention.attempts === 1 ? 'attempt' : 'attempts'}.`
          : intervention.commit
            ? `Verify commit ${intervention.commit}.`
            : 'Verify the manually edited worktree.'
      submitted.current.add(ownsIntervention)
      await client.tickets.submitAnswer({
        questions: [
          {
            questionId: q.id,
            workId: q.context.workId,
            revision: q.context.revision,
          },
        ],
        content,
        intervention,
      })
      if (!ownsIntervention()) return
      setDialog((open) => (open === dialog ? undefined : open))
      if (targets.some((t) => t.id === q.id))
        setDrafts((old) => {
          const latest = old[id]
          if (
            !ownsIntervention() ||
            latest?.questions !== targets ||
            latest.text !== draft.text ||
            latest.reply !== draft.reply
          )
            return old
          return {
            ...old,
            [id]: {
              ...latest,
              questions: targets.filter((t) => t.id !== q.id),
            },
          }
        })
    } catch (cause) {
      if (!ownsIntervention()) return
      submitted.current.delete(ownsIntervention)
      const error =
        cause instanceof Error
          ? cause.message
          : 'Unable to submit intervention.'
      setDialog((open) => (open === dialog ? { ...open, error } : open))
    } finally {
      finish()
      if (ownsIntervention()) chat.reload()
    }
  }
  async function checkTargets() {
    const tickets = new Map<string, Promise<Ticket>>()
    const checked = await Promise.all(
      targets.map(async (question) => {
        const { ticketId } = question
        const omit = (reason: string): ExcludedQuestion => ({
          question,
          reason,
        })
        try {
          let thread = tickets.get(ticketId)
          if (!thread) {
            thread = client.tickets.getTicket(ticketId)
            tickets.set(ticketId, thread)
          }
          const [q, ticket] = await Promise.all([
            client.tickets.getQuestion(question.id),
            thread,
          ])
          if (q.status === 'answered') return omit('Already answered')
          if (q.status === 'closed') return omit('Question closed')
          if (ticket.id !== ticketId || ticket.status === 'done')
            return omit('Ticket no longer open')
          if (!canAnswer(q) || !ticket.openQuestions.includes(q.id))
            return omit('No longer an open question for User')
          if (
            q.id !== question.id ||
            q.ticketId !== ticketId ||
            q.messageId !== question.messageId ||
            q.context.stepRunId !== question.context.stepRunId ||
            q.context.workId !== question.context.workId ||
            q.context.revision !== question.context.revision
          )
            return omit('Question or work context changed')
          return { question, reason: undefined }
        } catch (cause) {
          if (cause instanceof ApiError && cause.code === 'NOT_FOUND')
            return omit('Question unavailable')
          throw cause
        }
      }),
    )
    const valid: Question[] = []
    const excluded: ExcludedQuestion[] = []
    for (const result of checked) {
      if (result.reason !== undefined)
        excluded.push({ question: result.question, reason: result.reason })
      else valid.push(result.question)
    }
    return { valid, excluded }
  }
  function review({
    valid,
    excluded,
  }: Awaited<ReturnType<typeof checkTargets>>) {
    if (!excluded.length || !chat.ownsTicket(id)) return false
    const removed = new Map(
      [...(draft.excluded ?? []), ...excluded].map((entry) => [
        entry.question.id,
        entry,
      ]),
    )
    for (const q of valid) removed.delete(q.id)
    update({
      questions: valid,
      excluded: [...removed.values()],
    })
    chat.reload()
    return true
  }
  async function send(confirm = false) {
    const content = draft.text.trim()
    if (
      !ticket ||
      !content ||
      sending.current.has(id) ||
      chat.observer ||
      !chat.ownsTicket(id) ||
      (draft.excluded && !confirm) ||
      (answering && !targets.length) ||
      unresolved
    )
      return
    sending.current.add(id)
    update({ busy: true })
    let dispatched = false
    try {
      if (answering) {
        const selection = await checkTargets()
        if (!chat.ownsTicket(id)) return
        if (review(selection)) return
        const toTarget = (q: Question): AnswerTarget => ({
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
        })
        const [first, ...other] = selection.valid
        if (!first) return
        dispatched = true
        await client.tickets.submitAnswer({
          content,
          questions: [toTarget(first), ...other.map(toTarget)],
        })
      } else {
        const sender = draft.reply?.sender
        dispatched = true
        await client.tickets.sendMessage({
          ticketId: id,
          content,
          replyTo: draft.reply?.id,
          recipients: sender && sender.type !== 'user' ? [sender] : undefined,
          mentions: mentions.map(({ participant, workId }) => ({
            participant,
            workId,
          })),
        })
      }
      setDrafts((old) => {
        const next = { ...old }
        delete next[id]
        return next
      })
      if (chat.ownsTicket(id)) chat.reload()
    } catch (cause) {
      if (!dispatched && !chat.ownsTicket(id)) return
      if (
        answering &&
        dispatched &&
        chat.ownsTicket(id) &&
        cause instanceof ApiError &&
        cause.code === 'CONFLICT'
      ) {
        // The atomic request did not record anything. Only revise the selection
        // if fresh reads prove what changed, and never retry automatically.
        const fresh = await checkTargets().catch(() => undefined)
        if (!chat.ownsTicket(id)) return
        if (fresh && review(fresh)) return
      }
      write({
        busy: false,
        error:
          cause instanceof Error
            ? cause.message
            : 'Could not send. Review the ticket and try again.',
      })
      if (chat.ownsTicket(id)) chat.reload()
    } finally {
      finish()
    }
  }
  return {
    dialog:
      dialog?.question.ticketId === id && dialog.current() ? dialog : undefined,
    withdrawnIntervention:
      dialog &&
      !dialog.current() &&
      dialog.sameConnection() &&
      !submitted.current.has(dialog.current)
        ? dialog
        : undefined,
    dismiss: () => {
      if (!sending.current.has(id)) setDialog(undefined)
    },
    intervene,
    guidance:
      !!ticket?.escalation &&
      targets.some((q) => q.id === ticket.escalation?.questionId),
    draft,
    input,
    update,
    answering,
    reply,
    cancel,
    remove,
    send,
    mentions,
    unresolved,
    participants: participants.filter((c) => c.participant.type !== 'user'),
    tickets: chat.tickets,
    questions,
  }
}
