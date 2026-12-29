import { isDeepStrictEqual } from 'node:util'
import type { DetailRef } from '../../api/common'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type {
  Answer,
  Message,
  Participant,
  Question,
  SubmitAnswerRequest,
  Ticket,
  TicketContext,
  TicketResolution,
} from '../../api/tickets'
import { isTicketIntervention } from '../../api/tickets'
import { readBlob } from '../artifacts/evidence'
import { acceptBranchAnswer, isBranchTicket } from '../engine/branch-ticket'
import { authorizeLoop } from '../engine/loop-limit'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import {
  type DiscussionJob,
  queueDiscussion,
  repairQuestion,
  type Thread,
} from '../persistence/ticket-store'
import { validateMergeAnswer } from './merge'

export type QuestionInput = Pick<
  Question,
  'asker' | 'recipient' | 'content' | 'blocking' | 'options' | 'defaultOption'
> & {
  context?: TicketContext
  evidence?: DetailRef[]
}

const user: Participant = { type: 'user' }
const now = () => new Date().toISOString()
const text = (s: unknown): s is string =>
  typeof s === 'string' && s.trim().length > 0

function invalid(): never {
  throw new ApiError(
    'VALIDATION_ERROR',
    'Invalid question, answer or evidence.',
  )
}
function stale(): never {
  throw new ApiError(
    'CONFLICT',
    'Question or work context changed. Refresh the selection.',
  )
}
function checkEvidence(refs: DetailRef[]) {
  if (
    !Array.isArray(refs) ||
    refs.some(
      (ref) =>
        !text(ref?.kind) ||
        !text(ref.id) ||
        (ref.revision !== undefined && !text(ref.revision)),
    )
  )
    invalid()
}

export function save(state: ProjectState, thread: Thread) {
  const open = thread.questions.filter((q) => q.status === 'open')
  thread.ticket.openQuestions = open.map((q) => q.id)
  thread.ticket.needsUserReply = open.some((q) => q.recipient.type === 'user')
  const { ticket } = thread
  if (ticket.feedback && !ticket.blocking && ticket.status !== 'done') {
    const result = ticket.evidence.find(
      (e) => e.kind === 'result' && e.id === ticket.context.stepRunId,
    )
    if (result?.revision) {
      const ref = { stepRunId: result.id, revision: result.revision }
      const current = state.results.get(ref.stepRunId, ref.revision).result
      const blocked = open.some((q) => q.blocking)
      if (
        !current.approval &&
        current.blockingTickets.includes(ticket.id) !== blocked
      )
        state.results.link(ref, ticket.id, blocked)
    }
  }
  thread.ticket.updatedAt = now()
  state.tickets.put(thread)
}

function post(
  thread: Thread,
  input: QuestionInput,
  reply?: Pick<Message, 'replyTo' | 'mentions'>,
): Question {
  const { ticket } = thread
  if (ticket.status === 'done') stale()
  const context = input.context ?? ticket.context
  const evidence = input.evidence ?? ticket.evidence
  checkEvidence(evidence)
  if (
    !text(input.content) ||
    typeof input.blocking !== 'boolean' ||
    !text(context.revision) ||
    !text(context.workId) ||
    !text(context.stepRunId)
  )
    invalid()
  if (
    input.options !== undefined &&
    (!Array.isArray(input.options) ||
      !input.options.length ||
      !input.options.every(text) ||
      new Set(input.options).size !== input.options.length)
  )
    invalid()
  if (
    input.defaultOption !== undefined &&
    !input.options?.includes(input.defaultOption)
  )
    invalid()
  const question: Question = {
    ...input,
    context,
    evidence,
    id: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    ticketId: ticket.id,
    status: 'open',
  }
  thread.questions.push(question)
  thread.messages.push({
    id: question.messageId,
    ticketId: ticket.id,
    sender: input.asker,
    recipients: [input.recipient],
    content: input.content,
    createdAt: now(),
    mentions: reply?.mentions ?? [],
    replyTo: reply?.replyTo,
    answers: [],
    questionId: question.id,
    context,
  })
  const message = thread.messages.at(-1)
  if (message) queueDiscussion(thread, message)
  return question
}

// A dependent waits for its prerequisite. Each open blocking question adds
// another wait edge, including questions in other threads of this execution.
function validateRoute(
  state: ProjectState,
  ticket: Ticket,
  input: QuestionInput,
) {
  const { asker, recipient } = input
  const record = state.executions.get(ticket.executionId)
  for (const participant of [asker, recipient]) {
    if (participant?.type === 'user' || participant?.type === 'assistant')
      continue
    if (
      participant?.type !== 'step' ||
      !Object.hasOwn(record.state.steps, participant.stepId) ||
      record.state.steps[participant.stepId]?.status === 'skipped'
    )
      throw new ApiError('BLOCKED', 'Question participant is unavailable.')
  }
  if (asker.type !== 'step' && asker.type === recipient.type) invalid()
  if (asker.type === 'user' || recipient.type === 'user') return
  const key = (p: Exclude<Participant, { type: 'user' }>) =>
    p.type === 'assistant' ? 'Assistant' : p.stepId
  const pending: string[] = [key(recipient)]
  const seen = new Set<string>()
  const threads = state.tickets
    .all(ticket.flow)
    .filter((t) => t.ticket.executionId === ticket.executionId)
  while (pending.length) {
    const step = pending.pop()
    if (!step || seen.has(step)) continue
    if (step === key(asker))
      throw new ApiError('BLOCKED', 'Question would create a wait cycle.')
    seen.add(step)
    if (!input.blocking) continue
    for (const edge of record.flow.dependencies)
      if (edge.to === step) pending.push(edge.from)
    for (const thread of threads)
      for (const q of thread.questions) {
        if (
          q.status === 'open' &&
          q.blocking &&
          q.asker.type !== 'user' &&
          key(q.asker) === step &&
          q.recipient.type !== 'user'
        )
          pending.push(key(q.recipient))
      }
  }
}

export function discussionQuestion(
  state: ProjectState,
  thread: Thread,
  input: QuestionInput,
  reply?: Pick<Message, 'replyTo' | 'mentions'>,
) {
  if (isBranchTicket(thread.ticket)) invalid()
  validateRoute(state, thread.ticket, input)
  validateContext(
    state,
    thread.ticket,
    input.context ?? thread.ticket.context,
    input.evidence ?? thread.ticket.evidence,
    !!reply,
  )
  return post(thread, input, reply)
}

export type TaskQuestionInput = Omit<
  QuestionInput,
  'asker' | 'context' | 'evidence'
>

// A model may only continue its own discussion or its assigned repair.
export function askDuringTask(
  state: ProjectState,
  run: StepRun,
  invocationId: string,
  input: TaskQuestionInput,
  ticketId?: string,
) {
  return state.tickets.atomic(() => {
    const record = state.executions.get(run.executionId)
    const current = record.state.steps[run.stepId]
    if (current?.currentRunId !== run.id || current.status !== 'running')
      stale()
    const context = {
      stepRunId: run.id,
      workId: run.workId,
      revision: run.revision,
    }
    const asker = { type: 'step', stepId: run.stepId } as const
    const evidence = [
      { kind: 'model_question', id: invocationId, revision: run.revision },
    ]
    const repair = record.repairs?.[run.id]?.ticketId
    if (repair && ticketId && ticketId !== repair) stale()
    const id = repair ?? ticketId
    const createdAt = now()
    const thread: Thread = id
      ? state.tickets.get(id)
      : {
          ticket: {
            id: crypto.randomUUID(),
            executionId: run.executionId,
            flow: record.state.execution.flow,
            context,
            evidence,
            requester: asker,
            recipient: input.recipient,
            title:
              input.content.trim().split('\n')[0]?.slice(0, 100) || run.stepId,
            description: input.content,
            status: 'open',
            blocking: input.blocking,
            needsUserReply: false,
            createdAt,
            updatedAt: createdAt,
            queuedAt: null,
            openQuestions: [],
            discussionTurns: 0,
            repairRounds: 0,
            escalation: null,
          },
          questions: [],
          messages: [],
          resolutions: [],
        }
    if (
      !repair &&
      id &&
      (!thread.ticket.evidence.some(
        (e) => e.kind === 'model_question' && e.id === invocationId,
      ) ||
        thread.ticket.context.stepRunId !== run.id)
    )
      stale()
    if (thread.ticket.escalation || thread.ticket.status === 'resolved') stale()
    const question = discussionQuestion(state, thread, {
      ...input,
      asker,
      context,
      evidence,
    })
    if (!repair && input.blocking) thread.ticket.blocking = true
    save(state, thread)
    return question
  })
}

// Keep the thread open for follow-ups until the asking task has finished.
export function settleTaskThread(
  state: ProjectState,
  thread: Thread,
  completedId?: string,
) {
  const { ticket } = thread
  const ref = ticket.evidence[0]
  if (ref?.kind !== 'model_question' || ticket.escalation) return
  const open = thread.questions.filter((q) => q.status === 'open')
  ticket.blocking = open.some((q) => q.blocking)
  if (open.length) return
  if (
    completedId === ref.id ||
    ref.id === `$runner:${ticket.context.stepRunId}` ||
    state.tools
      .invocations(ticket.context.stepRunId)
      .some((i) => i.id === ref.id && i.status === 'completed')
  )
    ticket.status = 'done'
}

export function askQuestion(
  state: ProjectState,
  ticketId: string,
  input: QuestionInput,
): Question {
  return state.tickets.atomic(() => {
    const thread = state.tickets.get(ticketId)
    if (input.evidence?.some((e) => e.kind === 'repair_acceptance')) invalid()
    const question = discussionQuestion(state, thread, input)
    save(state, thread)
    return question
  })
}

// A question is scoped to its own checkout. A branch moving elsewhere is
// unrelated, but a replacement result on this run invalidates its evidence.
export function validateContext(
  state: ProjectState,
  ticket: Ticket,
  context: TicketContext,
  evidence: DetailRef[],
  discussion = false,
) {
  const original = context.stepRunId === ticket.context.stepRunId
  const run = state.executions.run(context.stepRunId)
  if (
    !original &&
    context.stepRunId !== ticket.feedback?.repairRunId &&
    context.stepRunId !== ticket.proposal?.runId
  ) {
    if (
      !discussion ||
      run.executionId !== ticket.executionId ||
      run.revision !== context.revision ||
      run.workId !== context.workId
    )
      stale()
    return
  }
  if (
    run.workId !== context.workId ||
    (original &&
      (run.executionId !== ticket.executionId ||
        context.workId !== ticket.context.workId ||
        context.revision !== ticket.context.revision))
  )
    stale()
  const ref = evidence.find((e) => e.kind === 'result' && e.id === run.id)
  if (ref || context.revision !== run.revision) {
    const data = state.results.get(run.id)
    if (
      data.workId !== run.workId ||
      data.executionId !== run.executionId ||
      (ref && ref.revision !== data.result.ref.revision) ||
      (context.revision !== run.revision &&
        context.revision !== data.result.ref.revision)
    )
      stale()
  }
}

export function escalateThread(
  thread: Thread,
  reason: string,
  evidence: DetailRef[],
  context: TicketContext,
  mode?: 'guidance-only',
) {
  const { ticket } = thread
  if (!text(reason)) invalid()
  const existing = thread.questions.find(
    (q) => q.id === ticket.escalation?.questionId && q.status === 'open',
  )
  if (existing) return existing
  const asker =
    ticket.recipient.type === 'step' ? ticket.recipient : ticket.requester
  const question = post(thread, {
    asker,
    recipient: user,
    blocking: true,
    context,
    evidence,
    content: `${ticket.title} at revision ${context.revision}: ${reason} ${
      mode === 'guidance-only'
        ? 'What direction should be recorded? This answer will not retry the discussion or authorize further work.'
        : 'What direction or further attempts do you authorize?'
    }`,
  })
  const failed = thread.resolutions.at(-1)
  const canVerify =
    mode !== 'guidance-only' &&
    ticket.evidence[0]?.kind === 'step_ticket' &&
    failed?.repair?.handback &&
    failed.verification?.outcome === 'failed' &&
    ticket.requester.type === 'step' &&
    failed.verification.context.stepRunId ===
      repairQuestion(thread)?.context.stepRunId
  ticket.escalation = {
    reason,
    questionId: question.id,
    evidence,
    ...(canVerify ? { actions: ['verify' as const] } : {}),
  }
  return question
}

function originalResult(stepRunId: string, evidence: DetailRef[]) {
  const refs = evidence.filter(
    (ref) => ref.kind === 'result' && ref.id === stepRunId,
  )
  return refs.length === 1 && refs[0]?.revision ? refs[0] : undefined
}

function ticketOriginResult(
  state: ProjectState,
  ticket: Ticket,
  revision?: string,
) {
  const { executionId, flow, context } = ticket
  try {
    const record = state.executions.get(executionId)
    const run = record.runs.find(({ id }) => id === context.stepRunId)
    if (
      !run ||
      run.executionId !== executionId ||
      run.workId !== context.workId ||
      !isDeepStrictEqual(record.flow.key, flow) ||
      !isDeepStrictEqual(record.state.execution.flow, flow)
    )
      return
    const data = state.results.get(run.id, revision)
    if (
      data.executionId === executionId &&
      data.workId === run.workId &&
      isDeepStrictEqual(data.flow, flow) &&
      data.result.stepId === run.stepId &&
      data.result.ref.stepRunId === run.id &&
      text(data.result.ref.revision) &&
      (revision === undefined || data.result.ref.revision === revision)
    )
      return {
        resultRevision: data.result.ref.revision,
        checkoutRevision: run.revision,
      }
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) throw error
  }
}

/** A discussion may override its route, but not the ticket's cited result. */
function validateDiscussionOrigin(state: ProjectState, ticket: Ticket) {
  const { context } = ticket
  const cited = ticket.evidence.find(
    (ref) => ref.kind === 'result' && ref.id === context.stepRunId,
  )
  if (!cited) return
  const current = ticketOriginResult(state, ticket)
  if (
    !current ||
    current.resultRevision !== cited.revision ||
    (context.revision !== current.resultRevision &&
      context.revision !== current.checkoutRevision)
  )
    stale()
}

/** Validate the captured route without moving either the job or the ticket. */
export function validateDiscussionRoute(
  state: ProjectState,
  ticket: Ticket,
  job: DiscussionJob,
  trigger: Message,
  context: TicketContext,
) {
  validateDiscussionOrigin(state, ticket)
  validateContext(state, ticket, context, ticket.evidence, true)
  const { actor } = job
  if (actor.type !== 'step' || job.answerId !== undefined) return
  const alternate = trigger.mentions.find(
    ({ participant, workId }) =>
      participant.type === 'step' &&
      participant.stepId === actor.stepId &&
      workId !== undefined &&
      workId !== ticket.context.workId,
  )?.workId
  if (alternate === undefined) return

  // Match the explicit Work selection used to enqueue this mention. The
  // stored run, not merely the worktree or Git HEAD, must still be current.
  const selected = state.executions
    .get(ticket.executionId)
    .runs.findLast(
      (run) => run.stepId === actor.stepId && run.workId === alternate,
    )
  if (
    !selected ||
    selected.executionId !== ticket.executionId ||
    selected.id !== context.stepRunId ||
    selected.workId !== context.workId ||
    selected.revision !== context.revision
  )
    stale()
}

function verifiedReplacement(state: ProjectState, ticket: Ticket) {
  if (ticket.proposal || ticket.action) return
  const previous = originalResult(ticket.context.stepRunId, ticket.evidence)
  if (!previous?.revision) return
  const old = ticketOriginResult(state, ticket, previous.revision)
  const current = old && ticketOriginResult(state, ticket)
  if (
    current &&
    current.resultRevision !== previous.revision &&
    (ticket.context.revision === previous.revision ||
      ticket.context.revision === current.checkoutRevision)
  )
    return {
      previous,
      replacement: { ...previous, revision: current.resultRevision },
    }
}

/** Record direction on the replacement result without moving the underlying ticket. */
export function escalateDiscussion(
  state: ProjectState,
  thread: Thread,
  route: TicketContext | undefined,
  reason: string,
) {
  const { ticket } = thread
  if (
    !ticket.evidence.some(({ kind }) =>
      ['merge_decision', 'repair_acceptance', 'step_loop'].includes(kind),
    )
  ) {
    const changed = verifiedReplacement(state, ticket)
    if (changed) {
      const { previous, replacement } = changed
      const assignedWork =
        route && route.workId !== ticket.context.workId
          ? ' The separately selected Work for this reply was not retargeted.'
          : ''
      return escalateThread(
        thread,
        `Result revision ${previous.revision} was superseded by ${replacement.revision}. ${reason}${assignedWork}`,
        [...ticket.evidence, replacement],
        { ...ticket.context, revision: replacement.revision },
        'guidance-only',
      )
    }
  }
  return escalateThread(thread, reason, ticket.evidence, ticket.context)
}

// The guidance-only shape retains the whole original evidence projection and
// appends exactly the checked replacement result on the original run and work.
function supersededDiscussionGuidance(ticket: Ticket, q: Question) {
  const historical = q.evidence.slice(0, -1)
  const old = originalResult(ticket.context.stepRunId, historical)
  const ref = q.evidence.at(-1)
  return (
    !!old?.revision &&
    q.context.stepRunId === ticket.context.stepRunId &&
    q.context.workId === ticket.context.workId &&
    ref?.kind === 'result' &&
    ref.id === old.id &&
    ref.revision === q.context.revision &&
    ref.revision !== old.revision &&
    isDeepStrictEqual(historical, ticket.evidence.slice(0, historical.length))
  )
}

export function escalate(
  state: ProjectState,
  ticketId: string,
  reason: string,
  evidence?: DetailRef[],
): Question {
  return state.tickets.atomic(() => {
    const thread = state.tickets.get(ticketId)
    const question = escalateThread(
      thread,
      reason,
      evidence ?? thread.ticket.evidence,
      thread.ticket.context,
    )
    save(state, thread)
    return question
  })
}

function exhaustedLimits(state: ProjectState, thread: Thread) {
  const { ticket } = thread
  const settings = state.executions.get(ticket.executionId).settings
  function limit(key: string, fallback: number) {
    const value = settings?.find(
      ([, field]) => field.path[0] === 'tickets' && field.path[1] === key,
    )?.[1].value
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value
      : fallback
  }
  const repairs =
    ticket.repairRounds >=
    limit('max_repair_rounds', 5) + (thread.allowance?.repair ?? 0)
  const turns =
    ticket.discussionTurns >=
    limit('max_discussion_turns', 6) + (thread.allowance?.discussion ?? 0)
  return { repairs, turns }
}

export function checkLimits(
  state: ProjectState,
  thread: Thread,
  context: TicketContext,
) {
  const { ticket } = thread
  const { repairs, turns } = exhaustedLimits(state, thread)
  if (repairs)
    escalateThread(
      thread,
      'Repair limit reached. The issue remains unresolved.',
      ticket.evidence,
      context,
    )
  else if (turns)
    escalateThread(
      thread,
      'Automated discussion limit reached.',
      ticket.evidence,
      context,
    )
  if ((turns || repairs) && ticket.escalation) {
    ticket.escalation.actions ??= []
    const actions = ticket.escalation.actions
    if (!actions.includes('extend')) actions.unshift('extend')
    if (thread.discussion?.length) {
      thread.suspended = thread.discussion
      delete thread.discussion
    }
  }
}

export function recordDiscussionTurn(
  state: ProjectState,
  ticketId: string,
): void {
  state.tickets.atomic(() => {
    const thread = state.tickets.get(ticketId)
    const { ticket } = thread
    if (
      ticket.status === 'done' ||
      ticket.status === 'resolved' ||
      ticket.escalation
    )
      stale()
    ticket.discussionTurns++
    checkLimits(state, thread, ticket.context)
    save(state, thread)
  })
}

function reopen(thread: Thread, resolution: TicketResolution, reason: string) {
  const { ticket } = thread
  resolution.reopenReason = reason
  ticket.status = 're-open'
  ticket.queuedAt = now()
}

function acceptRepair(
  state: ProjectState,
  thread: Thread,
  q: Question,
  choice: string,
) {
  const { ticket } = thread
  const last = thread.resolutions.at(-1)
  const verify = last?.verification
  if (
    !last ||
    !verify ||
    verify.outcome !== 'passed' ||
    ticket.status !== 'resolved' ||
    ticket.requester.type !== 'user' ||
    verify.context.stepRunId !== q.context.stepRunId ||
    verify.context.revision !== q.context.revision ||
    verify.context.workId !== q.context.workId
  )
    stale()
  const current = state.results.get(q.context.stepRunId)
  if (
    current.result.ref.revision !== q.context.revision ||
    current.workId !== q.context.workId ||
    current.result.repairStarted
  )
    stale()
  if (choice === 'Accept') {
    state.results.link(current.result.ref, ticket.id, false)
    ticket.status = 'done'
    ticket.queuedAt = null
    ticket.blocking = false
    for (const open of thread.questions)
      if (open.status === 'open' && open.id !== q.id) open.status = 'closed'
  } else if (choice === 'Reopen') {
    reopen(thread, last, 'Requester declined the verified repair.')
    checkLimits(state, thread, q.context)
  } else invalid()
}

// If an agent needed clarification to answer a direct question, resume that
// question only. A normal mention has no outstanding answer to resume.
export function resumeQuestion(thread: Thread, clarification: Message) {
  if (!clarification.replyTo) return
  const parent = thread.questions.find(
    (q) => q.messageId === clarification.replyTo,
  )
  if (parent?.status !== 'open' || parent.recipient.type === 'user') return
  const actor = parent.recipient
  const addressed = (p: Participant) =>
    p.type === actor.type &&
    (p.type !== 'step' || (actor.type === 'step' && p.stepId === actor.stepId))
  if (
    !addressed(clarification.sender) ||
    thread.discussion?.some(
      (job) => job.messageId === parent.messageId && addressed(job.actor),
    )
  )
    return
  thread.discussion ??= []
  thread.discussion.push({
    messageId: parent.messageId,
    actor,
    context: parent.context,
    status: 'pending',
  })
}

export function submitAnswer(
  state: ProjectState,
  request: SubmitAnswerRequest,
  authorization?: DetailRef,
  verify?: (thread: Thread) => void,
): Answer {
  if (authorization !== undefined) checkEvidence([authorization])
  if (
    !text(request?.content) ||
    !Array.isArray(request.questions) ||
    !request.questions.length
  )
    invalid()
  return state.tickets.atomic(() => {
    const threads = new Map<string, Thread>()
    const seen = new Set<string>()
    const selected = request.questions.map((target) => {
      if (
        !text(target?.questionId) ||
        !text(target.workId) ||
        !text(target.revision) ||
        seen.has(target.questionId)
      )
        invalid()
      seen.add(target.questionId)
      if (target.evidence !== undefined) checkEvidence(target.evidence)
      const found = state.tickets.question(target.questionId)
      const thread = threads.get(found.ticket.id) ?? found
      threads.set(thread.ticket.id, thread)
      const q = thread.questions.find((q) => q.id === target.questionId)
      if (
        q?.status !== 'open' ||
        thread.ticket.status === 'done' ||
        !thread.ticket.openQuestions.includes(q.id) ||
        q.context.workId !== target.workId ||
        q.context.revision !== target.revision
      )
        stale()
      if (q.recipient.type !== 'user')
        throw new ApiError(
          'PERMISSION_DENIED',
          'Question is assigned to another recipient.',
        )
      const branch = isBranchTicket(thread.ticket)
      if (
        authorization &&
        (branch ||
          q.asker.type === 'assistant' ||
          thread.ticket.escalation?.questionId === q.id)
      )
        throw new ApiError(
          'PERMISSION_DENIED',
          'This question requires a user decision.',
        )
      if (
        authorization &&
        (thread.ticket.action === 'increase_budget' ||
          thread.ticket.evidence.some((e) => e.kind === 'step_loop') ||
          q.evidence.some((e) => e.kind === 'step_loop'))
      )
        throw new ApiError(
          'PERMISSION_DENIED',
          'Only the user can authorize a budget increase or an extra loop.',
        )
      const message = thread.messages.find((m) => m.id === q.messageId)
      if (!message) stale()
      if (branch && (request.questions.length !== 1 || request.intervention))
        invalid()
      const merge = thread.ticket.evidence[0]?.kind === 'merge_decision'
      if (merge) {
        if (request.questions.length !== 1 || request.intervention) invalid()
        validateMergeAnswer(
          state,
          thread,
          q,
          request.content.trim(),
          authorization,
        )
      }
      const acceptance = q.evidence.some(
        (e) =>
          e.kind === 'repair_acceptance' &&
          e.id === q.context.stepRunId &&
          e.revision === q.context.revision,
      )
      const escalation = thread.ticket.escalation?.questionId === q.id
      const guidance =
        escalation && supersededDiscussionGuidance(thread.ticket, q)
      const action = request.intervention
      if (action !== undefined) {
        if (
          !isTicketIntervention(action) ||
          authorization ||
          request.questions.length !== 1 ||
          !escalation ||
          guidance ||
          !thread.ticket.escalation?.actions?.includes(action.kind)
        )
          invalid()
        if (action.kind === 'verify' && !verify) invalid()
      }
      if (!acceptance && !escalation)
        validateContext(
          state,
          thread.ticket,
          q.context,
          q.evidence,
          !!message.replyTo,
        )
      if (guidance) {
        const current = verifiedReplacement(state, thread.ticket)
        if (current?.replacement.revision !== q.context.revision) stale()
      } else if (
        escalation &&
        q.evidence.some(
          (e) =>
            e.kind === 'result' &&
            e.id === q.context.stepRunId &&
            e.revision === q.context.revision,
        )
      ) {
        const current = state.results.get(q.context.stepRunId)
        if (
          current.workId !== q.context.workId ||
          current.result.ref.revision !== q.context.revision
        )
          stale()
      }
      return {
        thread,
        q,
        message,
        acceptance,
        escalation,
        merge,
        branch,
        guidance,
      }
    })
    const answer: Answer = {
      id: crypto.randomUUID(),
      content: request.content.trim(),
      ...(request.intervention ? { intervention: request.intervention } : {}),
      author: authorization ? { type: 'assistant' } : user,
      authorization: authorization ?? null,
      kind: 'decision',
      createdAt: now(),
      targets: selected.map(
        ({ q, acceptance, escalation, merge, branch, guidance }, i) => ({
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
          evidence:
            merge || guidance ? q.evidence : request.questions[i]?.evidence,
          application:
            branch ||
            merge ||
            acceptance ||
            escalation ||
            q.asker.type !== 'step' ||
            q.evidence.some((e) => e.kind === 'model_question')
              ? 'not_required'
              : 'pending',
        }),
      ),
    }
    for (const {
      thread,
      q,
      message,
      acceptance,
      escalation,
      branch,
      guidance,
    } of selected) {
      if (guidance) {
        // Direction here is a historical answer only, not a decision that
        // requeues the old assignment or starts repair/verification.
        thread.ticket.escalation = null
        q.status = 'answered'
        q.answer = answer
        message.answers.push(answer)
        continue
      }
      if (branch) acceptBranchAnswer(state, thread, q, answer.content)
      if (authorizeLoop(thread, q, answer.content)) {
        const target = answer.targets.find((t) => t.questionId === q.id)
        if (target) target.application = 'not_required'
      }
      if (acceptance) acceptRepair(state, thread, q, answer.content)
      if (escalation) {
        const action = request.intervention
        thread.ticket.escalation = null
        if (action?.kind !== 'verify') thread.guidanceId = q.id
        // The run and its evidence remain in history. Never redispatch its grant.
        if (
          action?.kind !== 'verify' &&
          thread.ticket.proposal?.runId &&
          thread.resolutions.at(-1)?.verification?.outcome === 'failed'
        )
          delete thread.ticket.proposal
        if (action?.kind === 'extend') {
          thread.allowance ??= { discussion: 0, repair: 0 }
          const allowance = thread.allowance
          const { repairs, turns } = exhaustedLimits(state, thread)
          if (repairs) allowance.repair += action.attempts
          if (turns) allowance.discussion += action.attempts
        }
        if (thread.suspended && action?.kind !== 'verify')
          thread.discussion = [
            ...thread.suspended,
            ...(thread.discussion ?? []),
          ]
        delete thread.suspended
        const issue = repairQuestion(thread)
        if (
          action?.kind !== 'verify' &&
          thread.ticket.evidence[0]?.kind === 'step_ticket' &&
          issue?.status === 'open' &&
          issue.recipient.type === 'step' &&
          !thread.discussion?.length
        )
          thread.discussion = [
            {
              messageId: issue.messageId,
              actor: issue.recipient,
              context: issue.context,
              status: 'pending',
            },
          ]
      }
      q.status = 'answered'
      q.answer = answer
      message.answers.push(answer)
      if (
        q.asker.type === 'step' &&
        answer.targets.some(
          (t) => t.questionId === q.id && t.application === 'pending',
        )
      ) {
        thread.discussion ??= []
        thread.discussion.push({
          messageId: q.messageId,
          answerId: answer.id,
          actor: q.asker,
          context: q.context,
          status: 'pending',
        })
      }
      resumeQuestion(thread, message)
      settleTaskThread(state, thread)
    }
    for (const thread of threads.values()) {
      save(state, thread)
      if (request.intervention?.kind === 'verify') verify?.(thread)
    }
    return answer
  })
}

// Each persisted thread has its own copy of a shared answer. Update all copies
// atomically, but only mark the requested worktree's target as applied.
export function markApplied(
  state: ProjectState,
  questionId: string,
  evidence: DetailRef[],
): void {
  checkEvidence(evidence)
  if (!evidence.length) invalid()
  for (const ref of evidence) {
    if (ref.kind !== 'result' || !ref.revision) invalid()
    const data = state.results.get(ref.id)
    if (data.result.ref.revision !== ref.revision || !data.approvable) stale()
  }
  finishApplication(state, questionId, evidence)
}

export function markInformational(state: ProjectState, questionId: string) {
  finishApplication(state, questionId, [])
}
function finishApplication(
  state: ProjectState,
  questionId: string,
  evidence: DetailRef[],
) {
  state.tickets.atomic(() => {
    const answer = state.tickets
      .question(questionId)
      .questions.find((q) => q.id === questionId)?.answer
    const target = answer?.targets.find((t) => t.questionId === questionId)
    if (!answer || !target || target.application !== 'pending') stale()
    target.application = evidence.length ? 'applied' : 'not_required'

    const saved = new Set<string>()
    for (const item of answer.targets) {
      const thread = state.tickets.question(item.questionId)
      if (saved.has(thread.ticket.id)) continue
      saved.add(thread.ticket.id)
      if (thread.questions.some((q) => q.id === questionId))
        thread.ticket.evidence.push(
          ...evidence.filter(
            (e) =>
              !thread.ticket.evidence.some(
                (old) =>
                  old.kind === e.kind &&
                  old.id === e.id &&
                  old.revision === e.revision,
              ),
          ),
        )
      for (const q of thread.questions)
        if (q.answer?.id === answer.id) q.answer = answer
      for (const m of thread.messages)
        m.answers = m.answers.map((a) => (a.id === answer.id ? answer : a))
      save(state, thread)
    }
  })
}

function retryInvestigation(
  state: ProjectState,
  thread: Thread,
  run: StepRun,
  result: StoredResult,
  reason: string,
) {
  const { ticket } = thread
  const previous = repairQuestion(thread)
  const origin = state.tools
    .invocations(ticket.context.stepRunId)
    .find((i) => i.id === ticket.evidence[0]?.id)
  const invocation = state.tools
    .invocations(run.id)
    .findLast(
      (i) =>
        i.declarationId === origin?.declarationId &&
        i.taskId === origin?.taskId,
    )
  if (!previous || !invocation) {
    escalateThread(
      thread,
      'Cannot identify the reporting task for another repair.',
      ticket.evidence,
      ticket.context,
    )
    return
  }
  const evidence: DetailRef[] = [
    { kind: 'step_ticket', id: invocation.id, revision: run.revision },
  ]
  for (const ref of previous.evidence) {
    if (ref.kind !== 'artifact') continue
    const revision = result.inputs[ref.id]
    if (!revision) {
      escalateThread(
        thread,
        'The reporter no longer has the cited input.',
        ticket.evidence,
        ticket.context,
      )
      return
    }
    evidence.push({ ...ref, revision })
  }
  delete ticket.proposal
  post(
    thread,
    {
      asker: ticket.requester,
      recipient: ticket.recipient,
      blocking: ticket.blocking,
      content: reason,
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      evidence,
    },
    { replyTo: previous.messageId, mentions: [] },
  )
}

// Use the result revision, not the Git base revision stored on the step run.
export function verifyRepair(
  state: ProjectState,
  ticketId: string,
  run: StepRun,
  passed: boolean,
  reason?: string,
): void {
  state.tickets.atomic(() => {
    const thread = state.tickets.get(ticketId)
    const { ticket } = thread
    if (
      ticket.status === 'done' ||
      ticket.escalation ||
      ticket.feedback?.decision?.outcome === 'no_change'
    )
      stale()
    const latest = thread.resolutions.at(-1)
    const pending =
      latest?.verification?.outcome === 'pending' ||
      (latest?.repair && !latest.verification)
        ? latest
        : undefined
    if (ticket.status === 'resolved' && !pending) stale()
    const record = state.executions.get(run.executionId)
    const current = record.runs.find((r) => r.id === run.id)
    if (
      !current ||
      current.workId !== run.workId ||
      current.stepId !== run.stepId ||
      current.revision !== run.revision
    )
      stale()
    const original = state.executions.run(ticket.context.stepRunId)
    const reporter =
      ticket.requester.type === 'step'
        ? ticket.requester.stepId
        : original.stepId
    const owner = Object.entries(record.repairs ?? {}).find(
      ([id, entry]) => id === run.id || entry.verifier === run.id,
    )
    if (owner && owner[1].ticketId !== ticket.id) stale()
    if (
      !owner &&
      (run.executionId !== ticket.executionId ||
        run.workId !== ticket.context.workId)
    )
      stale()
    const repairId = owner?.[0] ?? ticket.feedback?.repairRunId
    if (
      ticket.feedback?.repairRunId &&
      ticket.feedback.repairRunId !== repairId
    )
      stale()
    const repairRun = repairId
      ? record.runs.find((r) => r.id === repairId)
      : undefined
    const assigned =
      pending?.repair?.assignedTo ?? repairRun?.stepId ?? run.stepId
    const handback = assigned !== reporter
    const target = ticket.feedback?.target
    if (
      ticket.requester.type === 'step' &&
      run.workId !== ticket.context.workId
    )
      stale()
    if (passed && handback && run.stepId !== reporter)
      throw new ApiError(
        'BLOCKED',
        'The reporting step must verify the handback.',
      )
    if (
      repairId &&
      repairId !== run.id &&
      (!repairRun ||
        repairRun.workId !== run.workId ||
        run.stepId !== reporter ||
        !handback)
    )
      stale()
    if (pending?.repair && pending.repair.context.workId !== run.workId) stale()
    if (repairRun && repairRun.stepId !== assigned) stale()
    if (run.stepId !== assigned && run.stepId !== reporter) stale()
    let stored: StoredResult | undefined
    try {
      stored = state.results.get(run.id)
    } catch (error) {
      if (passed || !(error instanceof ApiError) || error.code !== 'NOT_FOUND')
        throw error
    }
    if (
      stored &&
      (stored.executionId !== run.executionId ||
        stored.workId !== run.workId ||
        stored.result.stepId !== run.stepId ||
        stored.result.repairStarted)
    )
      stale()
    if (
      passed &&
      stored &&
      (!stored.approvable ||
        stored.checks.some(
          (check) => check.status !== 'passed' && check.status !== 'warning',
        ))
    )
      throw new ApiError('BLOCKED', 'Repair checks have not passed.')
    const context: TicketContext = {
      stepRunId: run.id,
      workId: run.workId,
      revision: stored?.result.ref.revision ?? run.revision,
    }
    if (
      thread.resolutions.some(
        (r) =>
          r.verification &&
          r.verification.outcome !== 'pending' &&
          r.verification.context.stepRunId === run.id &&
          r.verification.context.revision === context.revision,
      )
    )
      stale()
    const marker = {
      kind: stored ? 'result' : 'step_run',
      id: run.id,
      revision: context.revision,
    }
    const repairContext =
      repairRun && repairRun.id !== run.id
        ? {
            stepRunId: repairRun.id,
            workId: repairRun.workId,
            revision: state.results.get(repairRun.id).result.ref.revision,
          }
        : context
    const summary = passed
      ? 'Repair verification passed.'
      : reason?.trim() || 'Repair verification failed.'
    const artifactId =
      target?.kind === 'output'
        ? target.artifactId
        : (stored?.result.outputs[0]?.artifactId ??
          ticket.evidence.find((e) => e.kind === 'artifact')?.id)
    const resolution: TicketResolution = pending ?? {
      ticketId,
      summary,
      answerIds: [
        ...new Set(owner?.[1].applications?.map((a) => a.answerId) ?? []),
      ],
      evidence: [...ticket.evidence, marker],
      repair: artifactId
        ? { artifactId, assignedTo: assigned, context: repairContext, handback }
        : null,
      verification: null,
    }
    resolution.verification = {
      context,
      outcome: passed ? 'passed' : 'failed',
      evidence: [...(pending?.verification?.evidence ?? []), marker],
    }
    if (!pending) thread.resolutions.push(resolution)
    ticket.evidence.push(marker)
    ticket.repairRounds++
    ticket.queuedAt = null
    thread.messages.push({
      id: crypto.randomUUID(),
      ticketId,
      sender: { type: 'step', stepId: run.stepId },
      recipients: [ticket.requester],
      mentions: [],
      answers: [],
      content: summary,
      context,
      createdAt: now(),
    })
    if (stored)
      state.results.link(
        stored.result.ref,
        ticket.id,
        ticket.blocking && (!passed || ticket.requester.type === 'user'),
      )
    if (!passed) {
      reopen(thread, resolution, summary)
      if (stored && owner?.[1].proposal && owner[1].verifier === run.id)
        retryInvestigation(state, thread, run, stored, summary)
      checkLimits(state, thread, context)
    } else if (ticket.requester.type === 'user') {
      ticket.status = 'resolved'
      post(thread, {
        asker: { type: 'step', stepId: run.stepId },
        recipient: user,
        blocking: ticket.blocking,
        context,
        content: `Verification passed for revision ${context.revision}. Accept the repair or reopen the ticket?`,
        options: ['Accept', 'Reopen'],
        evidence: [{ ...marker, kind: 'repair_acceptance' }],
      })
    } else {
      ticket.status = 'done'
      ticket.blocking = false
      for (const q of thread.questions)
        if (q.status === 'open') q.status = 'closed'
    }
    save(state, thread)
    const applications = owner?.[1].applications
    if (!passed || !repairRun || !owner || !applications?.length) return
    const ref = owner[1].original
    const before = state.results.get(ref.stepRunId, ref.revision)
    const after = state.results.get(repairRun.id)
    if (after.workId !== repairRun.workId) return
    for (const a of applications) {
      const previous =
        before.evidence[
          before.result.outputs.findIndex((o) => o.artifactId === a.artifactId)
        ]
      const next =
        after.evidence[
          after.result.outputs.findIndex((o) => o.artifactId === a.artifactId)
        ]
      if (!previous || !next || !Object.hasOwn(previous.hashes, a.path))
        continue
      const oldHash = previous.hashes[a.path]
      const newHash = Object.hasOwn(next.hashes, a.path)
        ? next.hashes[a.path]
        : undefined
      if (!oldHash || oldHash === newHash) continue
      const verified =
        'delete' in a
          ? !newHash && after.deleted?.includes(a.path)
          : newHash &&
            readBlob(state.root, newHash).includes(a.expectedText) &&
            !readBlob(state.root, oldHash).includes(a.expectedText)
      if (verified) markApplied(state, a.questionId, [marker])
    }
  })
}
