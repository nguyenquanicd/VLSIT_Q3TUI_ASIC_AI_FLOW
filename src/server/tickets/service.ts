import { randomUUID } from 'node:crypto'
import type { DetailRef, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { StepRun, TaskInvocation } from '../../api/execution'
import type {
  CreateFeedbackRequest,
  MentionCandidate,
  Message,
  Participant,
  Ticket,
  TicketApi,
  TicketContext,
  TicketSummary,
} from '../../api/tickets'
import type {
  ResolvedArtifact,
  ResolvedStep,
  StepInstanceId,
} from '../../api/workflow'
import { readBlob } from '../artifacts/evidence'
import { buildView } from '../artifacts/views'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { queueDiscussion, type Thread } from '../persistence/ticket-store'
import { mergeDetails } from './merge'
import { discussionQuestion, save, submitAnswer } from './questions'

function invalid(reason: string): never {
  throw new ApiError('VALIDATION_ERROR', reason)
}
function conflict(reason: string): never {
  throw new ApiError('CONFLICT', reason)
}

function page<T extends { id: string }>(
  items: T[],
  { cursor, limit = 50 }: PageRequest,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    invalid('Invalid page size.')
  const start =
    cursor === undefined ? 0 : items.findIndex((row) => row.id === cursor) + 1
  if (cursor !== undefined && !start) invalid('Invalid cursor.')
  const rows = items.slice(start, start + limit)
  return {
    items: rows,
    nextCursor: start + limit < items.length ? rows.at(-1)?.id : undefined,
  }
}

function activity({
  ticket,
  discussion,
}: Thread): TicketSummary['agentActivity'] {
  const head = discussion?.[0]
  if (
    !head ||
    !discussion ||
    ticket.escalation ||
    ticket.action ||
    ticket.status === 'done' ||
    ticket.status === 'resolved'
  )
    return
  return {
    actor: head.actor,
    status: head.status,
    queued: discussion.length - 1,
  }
}

function summary({
  id,
  title,
  status,
  requester,
  recipient,
  blocking,
  needsUserReply,
  createdAt,
  updatedAt,
}: Ticket): TicketSummary {
  return {
    id,
    title,
    status,
    requester,
    recipient,
    blocking,
    needsUserReply,
    createdAt,
    updatedAt,
  }
}

function post(
  thread: Thread,
  content: string,
  recipients: Participant[],
  mentions: Message['mentions'] = [],
  replyTo?: string,
  authorization?: DetailRef,
) {
  const createdAt = new Date().toISOString()
  const { ticket } = thread
  const message: Message = {
    id: randomUUID(),
    ticketId: ticket.id,
    sender: authorization ? { type: 'assistant' } : { type: 'user' },
    content,
    recipients,
    mentions,
    replyTo,
    context: ticket.context,
    createdAt,
    answers: [],
  }
  if (authorization)
    ticket.evidence.push(authorization, {
      kind: 'message',
      id: message.id,
      revision: authorization.id,
    })
  thread.messages.push(message)
  ticket.updatedAt = createdAt
  return message
}

function checkTarget(
  root: string,
  state: ProjectState,
  { target, context, selection }: CreateFeedbackRequest,
  data?: StoredResult,
) {
  if (selection?.kind === 'lines') {
    if (
      !Number.isSafeInteger(selection.first) ||
      !Number.isSafeInteger(selection.last) ||
      selection.first < 1 ||
      selection.first > selection.last
    )
      invalid('Invalid line range.')
  } else if (selection && (selection.kind !== 'text' || !selection.text.trim()))
    invalid('Invalid selection.')
  if (target.kind === 'step') return
  if (target.kind === 'log') {
    const invocation = state.tools.invocation(target.invocationId)
    if (invocation.stepRunId !== context.stepRunId)
      conflict('Invocation belongs to a different run.')
    if (target.toolCallId !== undefined) {
      if (!invocation.toolCallIds.includes(target.toolCallId))
        conflict('Tool call does not belong to this invocation.')
      const call = state.tools.call(target.toolCallId)
      const run = state.executions.run(invocation.stepRunId)
      if (
        call.taskInvocationId !== invocation.id ||
        call.executionId !== run.executionId ||
        call.stepId !== run.stepId
      )
        conflict('Tool call does not belong to this run.')
    }
    return
  }
  if (target.kind !== 'output') invalid('Invalid feedback target.')
  if (!data) conflict('Missing output result.')
  const index = data.result.outputs.findIndex(
    (o) =>
      o.artifactId === target.artifactId &&
      o.revision === target.artifactRevision,
  )
  const evidence = data.evidence[index]
  const file = evidence?.files.find((f) => f.path === target.path)
  if (!evidence || evidence.revision !== target.artifactRevision || !file)
    conflict('Output revision or path changed.')
  const read = (path: string) => {
    const hash = evidence.hashes[path]
    if (!hash) conflict('Missing file evidence.')
    return readBlob(root, hash)
  }
  if (selection && file.binary) invalid('Cannot select text in a binary file.')
  if (selection?.kind === 'lines') {
    const text = read(file.path).toString()
    if (!text || selection.last > text.replace(/\r?\n$/, '').split('\n').length)
      invalid('Selection outside file.')
  }
  const { item, artifactId } = target
  if (!item) return
  const reviewed = data.items.find(
    (row) => row.artifactId === artifactId && row.itemId === item.itemId,
  )
  if (reviewed) {
    if (
      reviewed.path !== target.path ||
      reviewed.itemRevision !== item.itemRevision
    )
      conflict('Review item changed.')
    return { artifactId, itemId: item.itemId }
  }
  // A row or section may be displayed even when item review is disabled.
  const artifact = state.executions
    .get(data.executionId)
    .flow.artifacts.find((a) => a.id === artifactId)
  if (!artifact) conflict('Unknown artifact.')
  const { view } = buildView(artifact, [file], read)
  const rows =
    view.kind === 'table'
      ? view.rows.items
      : view.kind === 'sections'
        ? view.sections.items
        : []
  if (
    !rows.some(
      (row) => row.id === item.itemId && row.revision === item.itemRevision,
    )
  )
    conflict('Output item changed.')
}

export interface StepReport {
  recipient: StepInstanceId
  title: string
  content: string
  blocking: boolean
  artifacts: string[]
}

// A runner can report a recorded step input before it dispatches any task.
export function reportInputs(step: ResolvedStep, invocation: TaskInvocation) {
  if (
    step.taskFlow.runner === 'extension' &&
    invocation.taskId === '$runner' &&
    invocation.declarationId === null &&
    invocation.id.startsWith('$runner:')
  )
    return [...step.inputs.map((i) => i.id), ...step.modifies]
  const task = step.tasks.find((t) => t.id === invocation.taskId)
  return task?.type === invocation.type ? task.read : undefined
}

// A STEP read grant does not authorize a task, a write, or a repair.
export function canReadTicketArtifact(
  step: ResolvedStep,
  artifact: ResolvedArtifact,
) {
  const { id, source } = artifact
  return (
    step.inputs.some((input) => input.id === id) ||
    (step.outputs.includes(id) &&
      (source.kind === 'supplied' || source.stepId === step.id)) ||
    (step.modifies.includes(id) && artifact.modifiers.includes(step.id))
  )
}

// The reporting invocation supplies the issue, never the checkout or revisions.
export function createStepTicket(
  state: ProjectState,
  run: StepRun,
  invocationId: string,
  report: StepReport,
) {
  return state.tickets.atomic(() => {
    const record = state.executions.get(run.executionId)
    const current = record.state.steps[run.stepId]
    const invocation = state.tools
      .invocations(run.id)
      .find((i) => i.id === invocationId)
    const steps = record.flow.stages.flatMap((s) => s.steps)
    const reporter = steps.find((s) => s.id === run.stepId)
    const read = reporter && invocation && reportInputs(reporter, invocation)
    if (
      current?.currentRunId !== run.id ||
      current.status !== 'running' ||
      invocation?.status !== 'running' ||
      !reporter ||
      !read
    )
      conflict('Reporting invocation is not active.')
    const receiver = steps.find((s) => s.id === report.recipient)
    if (!receiver || report.recipient === run.stepId)
      invalid('Choose another active step.')
    const context = {
      stepRunId: run.id,
      workId: run.workId,
      revision: run.revision,
    }
    const evidence: DetailRef[] = [
      { kind: 'step_ticket', id: invocationId, revision: run.revision },
    ]
    for (const id of report.artifacts) {
      const artifact = record.flow.artifacts.find((item) => item.id === id)
      const revision = record.inputs?.[run.id]?.[id]
      if (
        !artifact ||
        !read.includes(id) ||
        typeof revision !== 'string' ||
        !canReadTicketArtifact(reporter, artifact) ||
        !canReadTicketArtifact(receiver, artifact)
      )
        invalid(
          'Evidence must be a recorded input shared with the receiving step.',
        )
      evidence.push({ kind: 'artifact', id, revision })
    }
    const requester = { type: 'step', stepId: run.stepId } as const
    const recipient = { type: 'step', stepId: report.recipient } as const
    const now = new Date().toISOString()
    const thread: Thread = {
      ticket: {
        id: randomUUID(),
        executionId: run.executionId,
        flow: record.state.execution.flow,
        context,
        evidence,
        requester,
        recipient,
        title: report.title,
        description: report.content,
        status: 'open',
        blocking: report.blocking,
        needsUserReply: false,
        createdAt: now,
        updatedAt: now,
        queuedAt: now,
        openQuestions: [],
        discussionTurns: 0,
        repairRounds: 0,
        escalation: null,
      },
      questions: [],
      messages: [],
      resolutions: [],
    }
    const question = discussionQuestion(state, thread, {
      asker: requester,
      recipient,
      content: report.content,
      blocking: report.blocking,
      evidence: [
        { kind: 'model_question', id: invocationId, revision: run.revision },
        ...evidence,
      ],
    })
    // A step report must enter the queue with its original assignment.
    if (thread.discussion?.[0]?.messageId !== question.messageId)
      conflict('Missing ticket assignment.')
    save(state, thread)
    return question
  })
}

export function participants(
  state: ProjectState,
  ticket: Ticket,
): MentionCandidate[] {
  const record = state.executions.get(ticket.executionId)
  const ids = (Object.keys(record.state.steps) as StepInstanceId[]).filter(
    (id) => record.state.steps[id]?.status !== 'skipped',
  )
  const assigned = record.runs.find(
    (run) =>
      run.id === ticket.context.stepRunId &&
      run.workId === ticket.context.workId,
  )
  const result: MentionCandidate[] = [
    { participant: { type: 'user' }, worktrees: [] },
    { participant: { type: 'assistant' }, worktrees: [] },
  ]
  for (const stepId of ids) {
    const worktrees = new Map<string, MentionCandidate['worktrees'][number]>()
    if (assigned)
      worktrees.set(assigned.workId, {
        workId: assigned.workId,
        path: assigned.worktree,
        revision: ticket.context.revision,
      })
    for (const run of record.runs) {
      if (run.stepId === stepId && run.workId !== assigned?.workId)
        worktrees.set(run.workId, {
          workId: run.workId,
          path: run.worktree,
          revision: run.revision,
        })
    }
    result.push({
      participant: { type: 'step', stepId },
      worktrees: [...worktrees.values()],
    })
  }
  return result
}

export function tickets(
  root: string,
  state: ProjectState,
  authorization?: DetailRef,
): TicketApi {
  const store = state.tickets
  function locate(context: TicketContext) {
    const run = state.executions.run(context.stepRunId)
    if (run.workId !== context.workId || run.revision !== context.revision)
      conflict('Feedback context changed.')
    return run
  }
  return {
    async createFeedback(request) {
      return store.atomic(() => {
        const { context, target, selection, intent, content, blocking } =
          request
        if (!content.trim() || !['discuss', 'request_changes'].includes(intent))
          invalid('Invalid feedback.')
        const run = locate(context)
        const flow = state.executions.get(run.executionId).state.execution.flow
        let data: StoredResult | undefined
        try {
          data = state.results.get(run.id)
        } catch (error) {
          if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
            throw error
        }
        if (
          data &&
          (data.executionId !== run.executionId ||
            data.workId !== run.workId ||
            data.result.stepId !== run.stepId)
        )
          conflict('Result context changed.')
        const item = checkTarget(root, state, request, data)
        const createdAt = new Date().toISOString()
        const ticket: Ticket = {
          id: randomUUID(),
          title: content.trim().split('\n')[0]?.slice(0, 80) ?? run.stepId,
          status: 'open',
          requester: { type: 'user' },
          recipient: { type: 'step', stepId: run.stepId },
          blocking: blocking ?? intent === 'request_changes',
          needsUserReply: false,
          createdAt,
          updatedAt: createdAt,
          flow,
          executionId: run.executionId,
          context,
          description: content,
          evidence: data
            ? [
                {
                  kind: 'result',
                  id: run.id,
                  revision: data.result.ref.revision,
                },
              ]
            : [],
          openQuestions: [],
          queuedAt: null,
          discussionTurns: 0,
          repairRounds: 0,
          escalation: null,
          feedback: { intent, target, selection },
        }
        const thread: Thread = {
          ticket,
          messages: [],
          questions: [],
          resolutions: [],
        }
        post(thread, content, [ticket.recipient], [], undefined, authorization)
        store.put(thread)
        if (data)
          state.results.link(data.result.ref, ticket.id, ticket.blocking, item)
        return ticket
      })
    },
    async decideFeedback(decision) {
      return store.atomic(() => {
        const { ticketId, context, outcome, reason } = decision
        if (!reason.trim() || !['no_change', 'repair'].includes(outcome))
          invalid('Invalid decision.')
        const thread = store.get(ticketId)
        const { ticket } = thread
        const { feedback } = ticket
        if (
          !feedback ||
          ticket.status === 'done' ||
          feedback.decision ||
          ticket.context.stepRunId !== context.stepRunId ||
          ticket.context.workId !== context.workId ||
          ticket.context.revision !== context.revision
        )
          conflict('Feedback changed.')
        locate(context)
        feedback.decision = decision
        ticket.status = outcome === 'repair' ? 'in-progress' : 'done'
        if (outcome === 'no_change') {
          if (ticket.openQuestions.length)
            conflict('Unanswered questions remain.')
          const ref = ticket.evidence.find(
            (e) => e.kind === 'result' && e.id === context.stepRunId,
          )
          if (ref?.revision)
            state.results.link(
              { stepRunId: ref.id, revision: ref.revision },
              ticket.id,
              false,
            )
          thread.resolutions.push({
            ticketId,
            answerIds: [],
            summary: reason,
            evidence: ticket.evidence,
            repair: null,
            verification: null,
          })
        }
        post(thread, reason, [ticket.recipient])
        store.put(thread)
        return ticket
      })
    },
    async listTickets(request, options) {
      options?.signal?.throwIfAborted()
      return page(
        store
          .all(request.flow)
          .map((thread) => ({
            ...summary(thread.ticket),
            agentActivity: activity(thread),
          }))
          .filter(
            (t) =>
              (!request.status || request.status === t.status) &&
              (request.needsUserReply === undefined ||
                request.needsUserReply === t.needsUserReply),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        request,
      )
    },
    async getTicket(id, options) {
      options?.signal?.throwIfAborted()
      const thread = store.get(id)
      return {
        ...thread.ticket,
        ...mergeDetails(thread),
        agentActivity: activity(thread),
      }
    },
    async listMessages(request, options) {
      options?.signal?.throwIfAborted()
      if ((request.flow === undefined) === (request.ticketId === undefined))
        invalid('Select one thread or flow.')
      const messages = request.flow
        ? store
            .all(request.flow)
            .reverse()
            .flatMap((t) => t.messages)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        : store.get(request.ticketId).messages
      return page(messages, request)
    },
    async sendMessage(request) {
      return store.atomic(() => {
        const { ticketId, content, replyTo } = request
        if (!content.trim()) invalid('Empty message.')
        const thread = store.get(ticketId)
        if (
          replyTo !== undefined &&
          !thread.messages.some((m) => m.id === replyTo)
        )
          invalid('Reply must belong to this thread.')
        const { ticket } = thread
        const candidates = participants(state, ticket)
        function eligible(p: Participant) {
          const candidate = candidates.find(
            ({ participant }) =>
              participant.type === p.type &&
              (p.type !== 'step' ||
                (participant.type === 'step' &&
                  participant.stepId === p.stepId)),
          )
          if (!candidate) conflict('Participant unavailable.')
          return candidate.worktrees
        }
        const recipients = request.recipients ?? [
          ticket.requester.type === 'user'
            ? ticket.recipient
            : ticket.requester,
        ]
        for (const recipient of recipients) eligible(recipient)
        const contexts = new Map<string, TicketContext>()
        const mentions = (request.mentions ?? []).map(
          ({ participant, workId }) => {
            const trees = eligible(participant)
            if (participant.type !== 'step') {
              if (workId !== undefined)
                invalid('Only step mentions have worktrees.')
              return { participant }
            }
            const selected =
              workId ??
              (trees.some((t) => t.workId === ticket.context.workId)
                ? ticket.context.workId
                : trees.length === 1
                  ? trees[0]?.workId
                  : undefined)
            if (!selected || !trees.some((t) => t.workId === selected))
              conflict('Select an available worktree.')
            if (selected !== ticket.context.workId) {
              const run = state.executions
                .get(ticket.executionId)
                .runs.findLast(
                  (r) =>
                    r.stepId === participant.stepId && r.workId === selected,
                )
              if (!run) conflict('Selected worktree changed.')
              contexts.set(participant.stepId, {
                stepRunId: run.id,
                workId: selected,
                revision: run.revision,
              })
            }
            return { participant, workId: selected }
          },
        )
        const message = post(
          thread,
          content,
          recipients,
          mentions,
          replyTo,
          authorization,
        )
        queueDiscussion(thread, message, contexts)
        store.put(thread)
        return message
      })
    },
    async listParticipants(id, options) {
      options?.signal?.throwIfAborted()
      return participants(state, store.get(id).ticket)
    },
    async getQuestion(id, options) {
      options?.signal?.throwIfAborted()
      const question = store.question(id).questions.find((q) => q.id === id)
      if (!question) throw new ApiError('NOT_FOUND', 'Question not found.')
      return question
    },
    async submitAnswer(request) {
      return submitAnswer(state, request, authorization)
    },
    async getResolution(id, options) {
      options?.signal?.throwIfAborted()
      return store.get(id).resolutions.at(-1) ?? null
    },
  }
}
