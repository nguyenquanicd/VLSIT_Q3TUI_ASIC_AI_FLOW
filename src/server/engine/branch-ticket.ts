import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { Question, Ticket, TicketContext } from '../../api/tickets'
import type { ProjectState } from '../persistence/project-state'
import type { Thread } from '../persistence/ticket-store'

const decisions = {
  limit: {
    marker: 'branch_return_limit',
    title: 'Flow return limit reached',
    options: ['allow', 'stop'],
  },
  policy: {
    marker: 'branch_return_policy',
    title: 'Flow return policy required',
    options: ['stop', 'wait', 'keep_running'],
  },
}

type Kind = keyof typeof decisions

export function isBranchTicket(ticket: Ticket) {
  const kind = ticket.evidence[0]?.kind
  return kind === decisions.limit.marker || kind === decisions.policy.marker
}

function matches(
  ticket: Ticket,
  executionId: string,
  context: TicketContext,
  kind: Kind,
) {
  return (
    ticket.executionId === executionId &&
    ticket.context.stepRunId === context.stepRunId &&
    ticket.context.workId === context.workId &&
    ticket.context.revision === context.revision &&
    ticket.evidence[0]?.kind === decisions[kind].marker
  )
}

// An outstanding policy decision must not disappear if the impacted work
// settles while the user is considering the ticket.
export function hasBranchTicket(
  project: ProjectState,
  run: StepRun,
  kind: Kind,
) {
  const { flow } = project.executions.get(run.executionId).state.execution
  const { revision } = project.results.get(run.id).result.ref
  const context = { stepRunId: run.id, workId: run.workId, revision }
  return project.tickets
    .all(flow)
    .some(({ ticket }) => matches(ticket, run.executionId, context, kind))
}

function changed(): never {
  throw new ApiError('CONFLICT', 'The proposed flow return has changed.')
}

export function acceptBranchAnswer(
  project: ProjectState,
  thread: Thread,
  question: Question,
  content: string,
) {
  const { ticket } = thread
  const marker = ticket.evidence[0]
  const kind = marker?.kind === decisions.limit.marker ? 'limit' : 'policy'
  const execution = project.executions.get(ticket.executionId)
  const { context } = question
  const run = execution.runs.find((r) => r.id === context.stepRunId)
  if (
    question.id !== thread.questions[0]?.id ||
    ticket.status !== 'open' ||
    !run ||
    run.status !== 'completed' ||
    run.workId !== context.workId ||
    execution.state.steps[run.stepId]?.currentRunId !== run.id ||
    !['running', 'waiting', 'blocked', 'paused'].includes(
      execution.state.execution.status,
    ) ||
    marker?.id !== run.id ||
    marker.revision !== context.revision
  )
    changed()
  const { result, executionId, workId } = project.results.get(run.id)
  if (
    executionId !== run.executionId ||
    workId !== run.workId ||
    result.ref.revision !== context.revision ||
    !result.branch?.returning
  )
    changed()
  const { options } = decisions[kind]
  if (!options.includes(content))
    throw new ApiError(
      'VALIDATION_ERROR',
      `Choose one of: ${options.join(', ')}.`,
    )
  ticket.status = 'done'
  ticket.blocking = false
  ticket.queuedAt = null
}

// A repeated scheduler evaluation (including after restart) reads the original
// decision. The scheduler applies it once to this source run's return.
export function branchAnswer(
  project: ProjectState,
  run: StepRun,
  kind: Kind,
  message: string,
): string | undefined {
  return project.tickets.atomic(() => {
    const execution = project.executions.get(run.executionId)
    const { flow } = execution.state.execution
    const { revision } = project.results.get(run.id).result.ref
    const { marker, title, options } = decisions[kind]
    const context = { stepRunId: run.id, workId: run.workId, revision }
    for (const { ticket, questions } of project.tickets.all(flow)) {
      if (!matches(ticket, run.executionId, context, kind)) continue
      const question = questions[0]
      const answer = question?.answer
      return ticket.status === 'done' &&
        question?.status === 'answered' &&
        answer?.kind === 'decision' &&
        answer.author.type === 'user' &&
        answer.authorization === null &&
        options.includes(answer.content)
        ? answer.content
        : undefined
    }

    const id = crypto.randomUUID()
    const createdAt = new Date().toISOString()
    const evidence = [
      { kind: marker, id: run.id, revision },
      { kind: 'result', id: run.id, revision },
    ]
    const requester = { type: 'step', stepId: run.stepId } as const
    const recipient = { type: 'user' } as const
    const question: Question = {
      id: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      ticketId: id,
      context,
      evidence,
      asker: requester,
      recipient,
      content: message,
      blocking: true,
      status: 'open',
      options,
    }
    project.tickets.put({
      ticket: {
        id,
        executionId: run.executionId,
        flow,
        context,
        evidence,
        title: `${title} for ${run.stepId}`,
        description: message,
        requester,
        recipient,
        status: 'open',
        blocking: true,
        needsUserReply: true,
        createdAt,
        updatedAt: createdAt,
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
          ticketId: id,
          questionId: question.id,
          context,
          sender: requester,
          recipients: [recipient],
          content: message,
          createdAt,
          answers: [],
          mentions: [],
        },
      ],
      resolutions: [],
    })
    return undefined
  })
}
