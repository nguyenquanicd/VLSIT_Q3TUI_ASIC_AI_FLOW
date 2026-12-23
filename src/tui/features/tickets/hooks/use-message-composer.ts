import { useRef, useState } from 'react'
import type { TextareaHandle } from '@tui/components/ui/textarea'
import { useProject } from '@tui/features/project/lib/client'
import { useProjectSwitchGuard } from '@tui/features/project/lib/project-switch'
import type {
  AnswerTarget,
  Message,
  Question,
  TicketIntervention,
} from '../../../../api/tickets'
import { canAnswer, mentioned } from '../utils/ticket'
import type { useGroupChat } from './use-group-chat'

interface Draft {
  text: string
  reply?: Message
  questions: Question[]
  choices: Record<string, string>
  error?: string
  busy?: boolean
}

const empty: Draft = { text: '', questions: [], choices: {} }

export function useMessageComposer(chat: ReturnType<typeof useGroupChat>) {
  const client = useProject()
  const input = useRef<TextareaHandle>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const sending = useRef(new Set<string>())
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
  const answering = targets.length > 0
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
      if (
        question &&
        !chat.observer &&
        ticket?.escalation?.questionId === question.id &&
        ticket.escalation.actions?.includes(action)
      )
        setDialog({
          question,
          kind: action,
          current: () => chat.ownsTicket(id),
        })
      return
    }
    update({
      reply: question ? undefined : message,
      questions: question ? [question] : [],
      text: option ?? draft.text,
    })
    input.current?.focus()
  }
  function cancel() {
    update({ reply: undefined, questions: [] })
    input.current?.focus()
  }
  function remove(question: Question) {
    update({ questions: targets.filter((t) => t.id !== question.id) })
  }
  async function intervene(intervention: TicketIntervention) {
    if (
      !dialog?.current() ||
      dialog.kind !== intervention.kind ||
      dialog.question.ticketId !== id ||
      chat.observer ||
      !chat.ownsTicket(id) ||
      sending.current.has(id)
    )
      return
    const { question } = dialog
    sending.current.add(id)
    update({ busy: true })
    try {
      const [view, current, q] = await Promise.all([
        client.getSnapshot(),
        client.tickets.getTicket(id),
        client.tickets.getQuestion(question.id),
      ])
      if (!chat.ownsTicket(id)) return
      if (view.access !== 'manager')
        throw Error('Another client manages this project.')
      if (
        current.status === 'done' ||
        current.escalation?.questionId !== question.id ||
        !current.escalation.actions?.includes(intervention.kind) ||
        !canAnswer(q) ||
        q.ticketId !== id ||
        q.id !== question.id ||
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
      setDialog((open) => (open === dialog ? undefined : open))
      if (targets.some((t) => t.id === q.id))
        write({ questions: targets.filter((t) => t.id !== q.id) })
    } catch (cause) {
      if (!chat.ownsTicket(id)) return
      setDialog({
        ...dialog,
        error:
          cause instanceof Error
            ? cause.message
            : 'Unable to submit intervention.',
      })
    } finally {
      finish()
      if (chat.ownsTicket(id)) chat.reload()
    }
  }
  async function send() {
    const content = draft.text.trim()
    if (
      !ticket ||
      !content ||
      sending.current.has(id) ||
      chat.observer ||
      !chat.ownsTicket(id) ||
      unresolved
    )
      return
    sending.current.add(id)
    update({ busy: true })
    let dispatched = false
    try {
      if (answering) {
        const current = await Promise.all(
          targets.map((q) => client.tickets.getQuestion(q.id)),
        )
        if (!chat.ownsTicket(id)) return
        const valid = current.filter(
          (q, i) =>
            canAnswer(q) &&
            q.ticketId === targets[i]?.ticketId &&
            q.context.workId === targets[i]?.context.workId &&
            q.context.revision === targets[i]?.context.revision,
        )
        if (valid.length !== targets.length) {
          update({
            busy: false,
            questions: valid.length ? valid : targets,
            error: !valid.length
              ? 'Question changed. Cancel this answer or select a new question.'
              : 'A question changed. Review the remaining questions before sending.',
          })
          chat.reload()
          return
        }
        const toTarget = (q: Question): AnswerTarget => ({
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
        })
        const [first, ...other] = valid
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
