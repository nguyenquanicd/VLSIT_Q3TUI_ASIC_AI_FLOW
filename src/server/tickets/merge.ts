import { isDeepStrictEqual } from 'node:util'
import type { DetailRef } from '../../api/common'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { ResultRef } from '../../api/review'
import type { Question } from '../../api/tickets'
import {
  detachedRepair,
  detachedRepairReview,
  type ExecutionRecord,
  handbackEvidence,
} from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { Thread } from '../persistence/ticket-store'
import { targetHead } from '../workspace/acceptance'

const current = 'Merge current'
const wait = 'Wait'
const choice = (run: StepRun) => `Merge ${run.stepId} (${run.id})`

// A design conflict is a repair request, never a choice of merge order.
export function requestMergeRepair(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  ref: ResultRef,
  head: string,
  paths: string[],
) {
  const context = {
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  }
  const now = new Date().toISOString()
  const id = crypto.randomUUID()
  const owner = { type: 'step', stepId: run.stepId } as const
  const description = `Resolve conflicting outputs for ${run.stepId}: ${paths.join(', ')}. Compare base ${run.revision}, target ${record.target.branch} at ${head} and result ${ref.revision}. Confirm the intended behavior before repair. Recheck the result and gate.`
  const thread: Thread = {
    ticket: {
      id,
      context,
      executionId: run.executionId,
      flow: record.flow.key,
      title: `Resolve merge conflict for ${run.stepId}`,
      description,
      evidence: [
        { kind: 'merge_conflict', id: run.id, revision: ref.revision },
        { kind: 'work', id: run.workId, revision: run.revision },
        { kind: 'merge_target', id: record.target.branch, revision: head },
        { kind: 'result', id: run.id, revision: ref.revision },
        ...paths.map((path) => ({ kind: 'file', id: path })),
      ],
      requester: owner,
      recipient: owner,
      status: 'open',
      blocking: true,
      needsUserReply: false,
      createdAt: now,
      updatedAt: now,
      queuedAt: null,
      openQuestions: [],
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
      feedback: { intent: 'request_changes', target: { kind: 'step' } },
    },
    messages: [
      {
        id: crypto.randomUUID(),
        ticketId: id,
        sender: owner,
        recipients: [owner],
        content: description,
        context,
        createdAt: now,
        mentions: [],
        answers: [],
      },
    ],
    questions: [],
    resolutions: [],
  }
  state.tickets.put(thread)
  state.results.link(ref, id, true)
}

function result(state: ProjectState, run: StepRun) {
  try {
    const data = state.results.get(run.id)
    if (
      data.executionId === run.executionId &&
      data.workId === run.workId &&
      data.result.stepId === run.stepId
    )
      return data
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) throw error
  }
}

function active(state: ProjectState, record: ExecutionRecord, run: StepRun) {
  const row = record.state.steps[run.stepId]
  return (
    run.executionId === record.state.execution.id &&
    ((row?.currentRunId === run.id &&
      !row.reused &&
      row.freshness !== 'stale') ||
      detachedRepairReview(state, record, run)) &&
    run.freshness !== 'stale' &&
    !['failed', 'skipped', 'completed'].includes(run.status)
  )
}

function compared(record: ExecutionRecord, question: Question) {
  const ids = new Set(
    question.evidence
      .filter((e) => e.kind === 'merge_competitor')
      .map((e) => e.id),
  )
  return record.runs.filter((r) => ids.has(r.id))
}

// The immutable opening message describes the initial comparison. The current
// question carries the exact evidence visible to both user and Assistant.
export function mergeDetails(thread: Thread) {
  if (thread.ticket.evidence[0]?.kind !== 'merge_decision') return
  const question = thread.questions.at(-1)
  if (question)
    return { description: question.content, evidence: question.evidence }
}

function snapshot(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  ref: ResultRef,
  head: string,
  others: StepRun[],
  followUp: boolean,
) {
  const branch = record.target.branch
  const evidence: DetailRef[] = [
    { kind: 'merge_decision', id: run.id, revision: ref.revision },
    { kind: 'merge_target', id: branch, revision: head },
    { kind: 'result', id: run.id, revision: ref.revision },
    { kind: 'work', id: run.workId, revision: run.revision },
  ]
  const lines = [
    `Target ${branch} at ${head}.`,
    `Current result ${run.stepId} (${run.id}) in ${run.workId} at ${ref.revision}.`,
  ]
  const options = [current]
  let pending = false
  for (const other of [...others].sort((a, b) => a.id.localeCompare(b.id))) {
    const data = result(state, other)
    const reported = handbackEvidence(state, record, other) === 'reported'
    const stopped =
      (!active(state, record, other) &&
        !(reported && detachedRepair(state, record, other))) ||
      data?.mergeState === 'withdrawn' ||
      !!data?.commit
    const revision = data?.result.ref.revision
    const available =
      !stopped && !reported && data?.approvable && !data.result.repairStarted
    const status = stopped
      ? 'stopped'
      : available
        ? 'available'
        : revision && !reported
          ? 'not eligible'
          : 'in progress'
    evidence.push(
      { kind: 'merge_competitor', id: other.id, revision: other.revision },
      { kind: 'work', id: other.workId, revision: other.revision },
      { kind: 'merge_status', id: other.id, revision: status },
    )
    if (revision) evidence.push({ kind: 'result', id: other.id, revision })
    lines.push(
      `Competing work ${other.stepId} (${other.id}) in ${other.workId} at ${other.revision} is ${status}.${revision ? ` Result ${revision}.` : ''}`,
    )
    if (available && followUp) options.push(choice(other))
    if (!stopped && (!revision || reported)) pending = true
  }
  if (!followUp || pending) options.push(wait)
  lines.push(
    options.includes(wait)
      ? 'Merge now to unblock dependent work, or wait to compare results. All checks and gates still apply.'
      : 'Choose which result to merge first. All checks and gates still apply.',
  )
  return { evidence, options, content: lines.join('\n') }
}

function delegated(
  record: ExecutionRecord,
  run: StepRun,
  authorization: DetailRef,
) {
  return (
    authorization.kind === 'delegation' &&
    authorization.id === run.executionId &&
    authorization.revision === record.preview.id &&
    record.state.delegation.some(
      (g) => g.stepId === run.stepId && g.gate === 'unattended' && g.questions,
    )
  )
}

export function validateMergeQuestion(
  state: ProjectState,
  thread: Thread,
  q: Question,
  authorization?: DetailRef,
) {
  const { ticket } = thread
  const record = state.executions.get(ticket.executionId)
  const run = record.runs.find((r) => r.id === ticket.context.stepRunId)
  if (
    !run ||
    !['running', 'waiting', 'blocked', 'paused'].includes(
      record.state.execution.status,
    ) ||
    !active(state, record, run) ||
    q !== thread.questions.at(-1) ||
    q.asker.type !== 'step' ||
    q.asker.stepId !== run.stepId ||
    !isDeepStrictEqual(q.context, ticket.context) ||
    q.context.workId !== run.workId
  )
    throw new ApiError('CONFLICT', 'Merge assignment changed.')
  if (authorization && !delegated(record, run, authorization))
    throw new ApiError(
      'PERMISSION_DENIED',
      'This merge question requires the recorded delegation.',
    )
  const data = result(state, run)
  if (
    !data?.approvable ||
    data.commit ||
    data.mergeState === 'withdrawn' ||
    data.result.repairStarted ||
    data.result.ref.revision !== q.context.revision ||
    !isDeepStrictEqual(
      q.evidence,
      snapshot(
        state,
        record,
        run,
        data.result.ref,
        targetHead(state.root, record.target.branch),
        compared(record, q),
        true,
      ).evidence,
    )
  )
    throw new ApiError(
      'CONFLICT',
      'Merge evidence changed. Refresh the comparison.',
    )
}

export function validateMergeAnswer(
  state: ProjectState,
  thread: Thread,
  q: Question,
  content: string,
  authorization?: DetailRef,
) {
  validateMergeQuestion(state, thread, q, authorization)
  if (!q.options?.includes(content))
    throw new ApiError(
      'VALIDATION_ERROR',
      'Choose one of the listed merge options.',
    )
  thread.ticket.status = content === wait ? 'in-progress' : 'done'
  thread.ticket.blocking = content === wait
}

function ask(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  ref: ResultRef,
  head: string,
  others: StepRun[],
  previous?: Thread,
) {
  const now = new Date().toISOString()
  const context = {
    stepRunId: run.id,
    workId: run.workId,
    revision: ref.revision,
  }
  const requester = { type: 'step', stepId: run.stepId } as const
  const recipient = { type: 'user' } as const
  const comparison = snapshot(state, record, run, ref, head, others, !!previous)
  const thread: Thread = previous ?? {
    ticket: {
      id: crypto.randomUUID(),
      executionId: run.executionId,
      flow: record.flow.key,
      title: `Merge ${run.stepId} into ${record.target.branch}?`,
      description: comparison.content,
      evidence: comparison.evidence,
      context,
      requester,
      recipient,
      status: 'open',
      blocking: true,
      needsUserReply: true,
      createdAt: now,
      updatedAt: now,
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
  const prior = thread.questions.at(-1)
  if (prior?.status === 'open') prior.status = 'closed'
  const question: Question = {
    ...comparison,
    id: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    ticketId: thread.ticket.id,
    context,
    asker: requester,
    recipient,
    blocking: true,
    status: 'open',
  }
  thread.questions.push(question)
  thread.messages.push({
    id: question.messageId,
    questionId: question.id,
    ticketId: thread.ticket.id,
    replyTo: prior?.messageId,
    sender: requester,
    recipients: [recipient],
    content: question.content,
    context,
    createdAt: now,
    mentions: [],
    answers: [],
  })
  thread.ticket.openQuestions = [question.id]
  thread.ticket.needsUserReply = true
  thread.ticket.updatedAt = now
  state.tickets.put(thread)
}

function close(state: ProjectState, thread: Thread) {
  if (thread.ticket.status === 'done') return
  for (const q of thread.questions) if (q.status === 'open') q.status = 'closed'
  Object.assign(thread.ticket, {
    status: 'done',
    blocking: false,
    needsUserReply: false,
    openQuestions: [],
    updatedAt: new Date().toISOString(),
  })
  state.tickets.put(thread)
}

export function mergeDecision(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  ref: ResultRef,
  head: string,
  competitors: StepRun[],
): 'hold' | 'merge' {
  return state.tickets.atomic(() => {
    const prepared = result(state, run)
    if (
      !prepared?.approvable ||
      prepared.result.repairStarted ||
      ref.stepRunId !== run.id ||
      ref.revision !== prepared.result.ref.revision ||
      prepared.commit ||
      prepared.mergeState === 'withdrawn' ||
      !active(state, record, run)
    )
      return 'hold'
    const seen = new Set<string>()
    for (const thread of state.tickets.all(record.flow.key)) {
      const { ticket } = thread
      if (
        ticket.executionId !== run.executionId ||
        ticket.evidence[0]?.kind !== 'merge_decision'
      )
        continue
      // A superseded authorization cannot become valid again if a branch or
      // result later returns to an earlier revision.
      if (seen.has(ticket.context.stepRunId)) continue
      seen.add(ticket.context.stepRunId)
      const q = thread.questions.at(-1)
      if (!q) continue
      const owner = record.runs.find((r) => r.id === ticket.context.stepRunId)
      const others = compared(record, q)
      if (owner?.id !== run.id && !others.some((other) => other.id === run.id))
        continue
      const data = owner && result(state, owner)
      if (
        !owner ||
        !active(state, record, owner) ||
        !data ||
        data.commit ||
        data.mergeState === 'withdrawn' ||
        data.result.ref.revision !== ticket.context.revision
      ) {
        close(state, thread)
        continue
      }
      const sides = new Map(others.map((other) => [other.id, other]))
      if (owner.id === run.id)
        for (const other of competitors) sides.set(other.id, other)
      const comparing = [...sides.values()]
      const answer = q.answer
      const selected =
        answer?.content === current
          ? owner
          : others.find((other) => choice(other) === answer?.content)
      if (selected && result(state, selected)?.commit) continue
      const same = isDeepStrictEqual(
        q.evidence,
        snapshot(state, record, owner, data.result.ref, head, comparing, true)
          .evidence,
      )
      if (ticket.status === 'done') {
        if (!same) {
          if (owner.id !== run.id) {
            ask(state, record, owner, data.result.ref, head, comparing)
            return 'hold'
          }
          continue
        }
        if (
          !answer ||
          !selected ||
          selected.id !== run.id ||
          q.status !== 'answered' ||
          !q.options?.includes(answer.content) ||
          !answer.targets.some(
            (t) =>
              t.questionId === q.id &&
              t.workId === q.context.workId &&
              t.revision === q.context.revision &&
              isDeepStrictEqual(t.evidence, q.evidence),
          ) ||
          !(
            (answer.author.type === 'user' && !answer.authorization) ||
            (answer.author.type === 'assistant' &&
              answer.authorization &&
              delegated(record, owner, answer.authorization))
          )
        )
          return 'hold'
        if (
          competitors.some(
            (other) => other.id !== owner.id && !sides.has(other.id),
          )
        )
          continue
        return 'merge'
      }
      if (
        !same ||
        (answer?.content === wait &&
          q === thread.questions[0] &&
          q.evidence.some(
            (e) => e.kind === 'merge_status' && e.revision !== 'in progress',
          ))
      ) {
        ask(state, record, owner, data.result.ref, head, comparing, thread)
      }
      return 'hold'
    }
    if (!competitors.length) return 'merge'
    ask(state, record, run, ref, head, competitors)
    return 'hold'
  })
}
