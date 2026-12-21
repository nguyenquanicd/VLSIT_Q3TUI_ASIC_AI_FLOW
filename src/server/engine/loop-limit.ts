import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { Question } from '../../api/tickets'
import type { ProjectState } from '../persistence/project-state'
import type { Thread } from '../persistence/ticket-store'

const approval = 'Authorize one more return'

// Only the original question can grant a return. Follow-ups can inherit evidence.
function loopNumber(thread: Thread, question: Question) {
  const { ticket } = thread
  const marker = ticket.evidence[0]
  const ref = question.evidence[0]
  if (
    question.id !== thread.questions[0]?.id ||
    question.ticketId !== ticket.id ||
    question.recipient.type !== 'user' ||
    question.options?.[0] !== approval ||
    marker?.kind !== 'step_loop' ||
    marker.id !== ticket.context.stepRunId ||
    ref?.kind !== marker.kind ||
    ref.id !== marker.id ||
    ref.revision !== marker.revision
  )
    return undefined
  return marker.revision
}

export function authorizeLoop(
  thread: Thread,
  question: Question,
  content: string,
): boolean {
  if (!loopNumber(thread, question)) return false
  if (question.status !== 'open' || thread.ticket.status === 'done')
    throw new ApiError('CONFLICT', 'This return has already been decided.')
  if (content.trim() !== approval)
    throw new ApiError('VALIDATION_ERROR', `Enter “${approval}” to continue.`)
  thread.ticket.status = 'done'
  thread.ticket.blocking = false
  thread.ticket.queuedAt = null
  return true
}

export function allowLoop(
  state: ProjectState,
  run: StepRun,
  loops: number,
  limit: number,
): boolean {
  if (loops <= limit) return true
  return state.tickets.atomic(() => {
    const { flow } = state.executions.get(run.executionId).state.execution
    const ordinal = String(loops)
    for (const thread of state.tickets.all(flow)) {
      const { ticket, questions } = thread
      const question = questions[0]
      if (
        ticket.executionId !== run.executionId ||
        ticket.context.stepRunId !== run.id ||
        ticket.context.workId !== run.workId ||
        ticket.context.revision !== run.revision ||
        !question ||
        loopNumber(thread, question) !== ordinal
      )
        continue
      return (
        ticket.status === 'done' &&
        question.status === 'answered' &&
        question.answer?.author.type === 'user' &&
        question.answer.content === approval
      )
    }

    const ticketId = crypto.randomUUID()
    const now = new Date().toISOString()
    const context = {
      stepRunId: run.id,
      workId: run.workId,
      revision: run.revision,
    }
    const evidence = [{ kind: 'step_loop', id: run.id, revision: ordinal }]
    const requester = { type: 'step', stepId: run.stepId } as const
    const recipient = { type: 'user' } as const
    const content = `Return ${loops} exceeds the loop limit of ${limit} for ${run.stepId}. Authorize this return only? Enter “${approval}” to continue from the saved position.`
    const question: Question = {
      id: crypto.randomUUID(),
      ticketId,
      messageId: crypto.randomUUID(),
      context,
      evidence,
      asker: requester,
      recipient,
      content,
      blocking: true,
      status: 'open',
      options: [approval],
    }
    state.tickets.put({
      ticket: {
        id: ticketId,
        executionId: run.executionId,
        flow,
        context,
        evidence,
        title: `Step loop limit reached for ${run.stepId}`,
        description: content,
        requester,
        recipient,
        status: 'open',
        blocking: true,
        needsUserReply: true,
        createdAt: now,
        updatedAt: now,
        queuedAt: null,
        openQuestions: [question.id],
        discussionTurns: 0,
        repairRounds: 0,
        escalation: null,
      },
      questions: [question],
      messages: [
        {
          id: question.messageId,
          ticketId,
          questionId: question.id,
          context,
          sender: requester,
          recipients: [recipient],
          content,
          createdAt: now,
          answers: [],
          mentions: [],
        },
      ],
      resolutions: [],
    })
    return false
  })
}
