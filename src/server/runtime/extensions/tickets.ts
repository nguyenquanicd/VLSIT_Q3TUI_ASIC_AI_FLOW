import { ApiError } from '../../../api/error'
import type { StepRun, TaskInvocation } from '../../../api/execution'
import type { Participant, Question } from '../../../api/tickets'
import type { ResolvedStep } from '../../../api/workflow'
import type { TicketReply } from '../../../sdk'
import { sanitize } from '../../assistant/context'
import type { ExecutionRecord } from '../../persistence/execution-store'
import type { ProjectState } from '../../persistence/project-state'
import { askDuringTask } from '../../tickets/questions'
import { proposeAssignedRepair } from '../../tickets/repair'
import { createStepTicket } from '../../tickets/service'

function deny(): never {
  throw new ApiError(
    'PERMISSION_DENIED',
    'Operation outside the active runner assignment.',
  )
}
function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid runner ticket request.')
}
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || sanitize(value) !== value)
    invalid()
  return value
}

function link(q: Question): TicketReply {
  return {
    ticketId: q.ticketId,
    questionId: q.id,
    ...(q.answer && { answer: q.answer.content }),
  }
}

// The caller saves the checkpoint in the same SQLite transaction as this operation.
export function ticketOperation(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  step: ResolvedStep,
  method: string,
  args: unknown[],
  pending?: { ticketId: string; questionId: string },
): TicketReply | undefined {
  const value = args[0]
  if (
    args.length !== 1 ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    invalid()
  const input = value as Record<string, unknown>
  const create = method === 'ticket.create'
  const propose = method === 'ticket.proposeRepair'
  if (!create && !propose && method !== 'ticket.ask') deny()
  const keys = propose
    ? ['recipient', 'artifact', 'reason', 'change']
    : [
        'recipient',
        'content',
        'blocking',
        ...(create ? ['title', 'artifacts'] : []),
      ]
  if (Object.keys(input).some((k) => !keys.includes(k))) invalid()
  const recipient = text(input.recipient)
  return state.tickets.atomic(() => {
    const current = state.executions.get(run.executionId)
    const saved = current.runs.find((r) => r.id === run.id)
    const owner = current.state.steps[step.id]
    const steps = current.flow.stages.flatMap((s) => s.steps)
    const repair = current.repairs?.[run.id]
    const operation = current.extensions?.[run.id]?.operations.at(-1)
    const waiting = operation?.pending
    if (
      record.state.execution.id !== run.executionId ||
      current.state.execution.status !== 'running' ||
      (waiting &&
        (operation?.method !== method ||
          waiting.ticketId !== pending?.ticketId ||
          waiting.questionId !== pending.questionId)) ||
      step.id !== run.stepId ||
      step.taskFlow.runner !== 'extension' ||
      steps.find((s) => s.id === step.id)?.taskFlow.runner !== 'extension' ||
      owner?.currentRunId !== run.id ||
      owner.status !== 'running' ||
      saved?.status !== 'running' ||
      saved.executionId !== run.executionId ||
      saved.stepId !== step.id ||
      saved.revision !== run.revision ||
      saved.workId !== run.workId ||
      saved.worktree !== run.worktree ||
      record.repairs?.[run.id]?.ticketId !== repair?.ticketId ||
      record.extensions?.[run.id]?.revision !==
        current.extensions?.[run.id]?.revision
    )
      deny()
    if (repair) {
      const { ticket } = state.tickets.get(repair.ticketId)
      if (
        create ||
        (ticket.executionId !== run.executionId && !ticket.feedback) ||
        ticket.status !== 'in-progress' ||
        ticket.escalation ||
        ticket.recipient.type !== 'step' ||
        ticket.recipient.stepId !== step.id ||
        (repair.proposal
          ? ticket.proposal?.runId !== run.id ||
            repair.proposal.runId !== run.id ||
            ticket.context.workId !== run.workId
          : ticket.feedback?.repairRunId !== run.id)
      )
        deny()
    }
    if (propose) {
      if (!repair || pending) deny()
      proposeAssignedRepair(state, current, run, {
        recipient,
        artifact: text(input.artifact),
        reason: text(input.reason),
        change: text(input.change),
      })
      return
    }
    const content = text(input.content)
    const blocking = input.blocking === undefined ? true : input.blocking
    if (typeof blocking !== 'boolean') invalid()
    const target = steps.find((s) => s.id === recipient)
    const actor: Participant =
      recipient === 'User'
        ? { type: 'user' }
        : recipient === 'Assistant'
          ? { type: 'assistant' }
          : target
            ? { type: 'step', stepId: target.id }
            : invalid()
    const runnerId = `$runner:${run.id}`
    if (pending) {
      if (repair && pending.ticketId !== repair.ticketId) deny()
      const thread = state.tickets.get(pending.ticketId)
      const q = thread.questions.find((q) => q.id === pending.questionId)
      if (
        !q ||
        thread.ticket.executionId !== run.executionId ||
        q.ticketId !== pending.ticketId ||
        q.context.stepRunId !== run.id ||
        q.context.revision !== run.revision ||
        q.context.workId !== run.workId ||
        q.asker.type !== 'step' ||
        q.asker.stepId !== step.id ||
        q.content !== content ||
        q.blocking !== blocking ||
        q.recipient.type !== actor.type ||
        (q.recipient.type === 'step' && q.recipient.stepId !== recipient) ||
        q.evidence[0]?.kind !== 'model_question' ||
        q.evidence[0].revision !== run.revision ||
        (q.answer &&
          !q.answer.targets.some(
            (t) =>
              t.questionId === q.id &&
              t.workId === run.workId &&
              t.revision === run.revision,
          ))
      )
        deny()
      if (create) {
        const invocation = state.tools.invocation(q.evidence[0].id)
        if (
          invocation.stepRunId !== run.id ||
          invocation.taskId !== '$runner' ||
          invocation.status !== 'waiting' ||
          invocation.waitingQuestion?.questionId !== q.id ||
          invocation.waitingQuestion.ticketId !== q.ticketId
        )
          deny()
        if (q.status !== 'open') {
          delete invocation.waitingQuestion
          invocation.status = 'completed'
          invocation.finishedAt = new Date().toISOString()
          state.tools.putInvocation(invocation)
        }
      } else if (q.evidence[0].id !== runnerId) deny()
      return link(q)
    }
    if (!create)
      return link(
        askDuringTask(state, run, runnerId, {
          content,
          blocking,
          recipient: actor,
        }),
      )
    const title = text(input.title)
    const refs = input.artifacts === undefined ? [] : input.artifacts
    if (
      !target ||
      /[\r\n]/.test(title) ||
      !Array.isArray(refs) ||
      new Set(refs).size !== refs.length
    )
      invalid()
    const artifacts = refs.map(text)
    // A report has its own identity even when the runner has not dispatched a task.
    const invocation: TaskInvocation = {
      id: `$runner:${crypto.randomUUID()}`,
      stepRunId: run.id,
      taskId: '$runner',
      declarationId: null,
      type: 'tool',
      toolCallIds: [],
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    state.tools.putInvocation(invocation)
    const q = createStepTicket(state, run, invocation.id, {
      recipient: target.id,
      title,
      content,
      blocking,
      artifacts,
    })
    invocation.status = blocking ? 'waiting' : 'completed'
    if (blocking)
      invocation.waitingQuestion = { ticketId: q.ticketId, questionId: q.id }
    else invocation.finishedAt = new Date().toISOString()
    state.tools.putInvocation(invocation)
    return link(q)
  })
}
