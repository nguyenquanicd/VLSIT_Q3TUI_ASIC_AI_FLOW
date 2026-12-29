import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type { HeldModelRequest } from '../../api/settings'
import type {
  Answer,
  Message,
  Participant,
  Question,
  Ticket,
  TicketContext,
  TicketResolution,
} from '../../api/tickets'
import type { StepWebBinding } from './step-web-store'

export type AnswerApplication = {
  answerId: string
  questionId: string
  artifactId: string
  path: string
} & ({ expectedText: string } | { delete: true })

export interface StepQueueEntry {
  id: string
  stepId: string
  workId: string
  actor: string | null
  status: DiscussionJob['status'] | null
}

export interface InspectionCheckpoint {
  invocation: string
  scope: string
  requestId: string
  resumeId: string
  result?: string
}

export type DiscussionWebPhase = 'reply' | 'parent' | 'resumed-parent'

export interface DiscussionWebExchange {
  nativeWeb:
    | { kind: 'search'; callId: string; query: string }
    | { kind: 'fetch'; callId: string; url: string }
  binding: StepWebBinding
}

export interface DiscussionWebCheckpoint {
  phase: DiscussionWebPhase
  invocationId: string
  scopeDigest: string
  requestId: string
  history: DiscussionWebExchange[]
  proposal?: DiscussionWebExchange
}

export interface DiscussionJob {
  answerId?: string
  messageId: string
  actor: Exclude<Participant, { type: 'user' }>
  context?: TicketContext
  status: 'pending' | 'running' | 'budget' | 'unavailable'
  held?: HeldModelRequest
  inspection?: InspectionCheckpoint
  web?: DiscussionWebCheckpoint
}

export type Thread = {
  allowance?: { discussion: number; repair: number }
  suspended?: DiscussionJob[]
  guidanceId?: string
  applications?: AnswerApplication[]
  discussion?: DiscussionJob[]
  ticket: Ticket
  messages: Message[]
  questions: Question[]
  resolutions: TicketResolution[]
}

// The initial report is immutable. Each failed verification adds a new
// investigation with the current reporter invocation and input revisions.
export function repairQuestion(thread: Thread) {
  return (
    thread.questions.findLast(
      (q) =>
        q.evidence[0]?.kind === 'step_ticket' &&
        q.asker.type === 'step' &&
        thread.ticket.requester.type === 'step' &&
        q.asker.stepId === thread.ticket.requester.stepId &&
        q.recipient.type === 'step',
    ) ?? thread.questions[0]
  )
}

export function repairTicket(thread: Thread) {
  const issue = repairQuestion(thread)
  if (!issue || issue === thread.questions[0]) return thread.ticket
  return { ...thread.ticket, context: issue.context, evidence: issue.evidence }
}

// Enqueue only at publication. Reading or migrating history must never spend tokens.
export function queueDiscussion(
  thread: Thread,
  message: Message,
  selected?: Map<string, TicketContext>,
) {
  const targets = [...message.mentions]
  const question = thread.questions.find((q) => q.id === message.questionId)
  if (question) targets.push({ participant: question.recipient })
  const seen = new Set<string>()
  for (const { participant, workId } of targets) {
    if (participant.type === 'user') continue
    const key = participant.type === 'step' ? participant.stepId : 'Assistant'
    if (seen.has(key)) continue
    seen.add(key)
    thread.discussion ??= []
    thread.discussion.push({
      messageId: message.id,
      actor: participant,
      context: workId
        ? (selected?.get(key) ?? thread.ticket.context)
        : message.context,
      status: 'pending',
    })
  }
}

type Row = { record: string }

function flowKey({ source, id }: FlowKey) {
  return JSON.stringify([
    source.kind,
    source.kind === 'site' ? source.siteId : null,
    id,
  ])
}

function conflict(): never {
  throw new ApiError('CONFLICT', 'Ticket history changed.')
}

function preserveAnswer(old: Answer, next?: Answer) {
  if (
    !next ||
    !isDeepStrictEqual({ ...old, targets: next.targets }, next) ||
    old.targets.length !== next.targets.length
  )
    conflict()
  for (const [index, target] of old.targets.entries()) {
    const updated = next.targets[index]
    if (
      !updated ||
      !isDeepStrictEqual(
        { ...target, application: updated.application },
        updated,
      ) ||
      (target.application !== updated.application &&
        !(
          target.application === 'pending' &&
          (updated.application === 'applied' ||
            updated.application === 'not_required')
        ))
    )
      conflict()
  }
}

// Keep the original discussion and decisions as handling and verification progress.
function preserveHistory(old: Thread, next: Thread) {
  if (
    !isDeepStrictEqual(
      old.applications ?? [],
      (next.applications ?? []).slice(0, old.applications?.length ?? 0),
    )
  )
    conflict()
  const before = old.ticket
  const after = next.ticket
  if (
    flowKey(before.flow) !== flowKey(after.flow) ||
    before.executionId !== after.executionId ||
    before.createdAt !== after.createdAt ||
    !isDeepStrictEqual(
      before.evidence,
      after.evidence.slice(0, before.evidence.length),
    ) ||
    !isDeepStrictEqual(before.context, after.context) ||
    !isDeepStrictEqual(before.requester, after.requester) ||
    before.discussionTurns > after.discussionTurns ||
    before.repairRounds > after.repairRounds ||
    (before.status === 'done' && after.status !== 'done')
  )
    conflict()
  if (before.feedback) {
    const { decision, repairRunId, ...initial } = before.feedback
    const {
      decision: updated,
      repairRunId: run,
      ...current
    } = after.feedback ?? {}
    if (
      !isDeepStrictEqual(initial, current) ||
      (decision && !isDeepStrictEqual(decision, updated))
    )
      conflict()
    if (repairRunId && repairRunId !== run) {
      const recorded = old.resolutions.some(
        (pass) =>
          pass.repair?.context.stepRunId === repairRunId ||
          pass.verification?.context.stepRunId === repairRunId,
      )
      if (before.status !== 're-open' || !recorded) conflict()
    }
  }
  for (const [index, message] of old.messages.entries()) {
    const current = next.messages[index]
    if (
      !current ||
      !isDeepStrictEqual({ ...message, answers: current.answers }, current)
    )
      conflict()
    for (const [i, answer] of message.answers.entries())
      preserveAnswer(answer, current.answers[i])
  }
  for (const [index, question] of old.questions.entries()) {
    const current = next.questions[index]
    if (!current) conflict()
    const { status, answer, ...initial } = question
    const { status: updated, answer: response, ...rest } = current
    if (
      !isDeepStrictEqual(initial, rest) ||
      (status === 'closed' && updated !== 'closed') ||
      (status === 'answered' && updated === 'open')
    )
      conflict()
    if (answer) preserveAnswer(answer, response)
  }
  for (const [index, resolution] of old.resolutions.entries()) {
    const current = next.resolutions[index]
    if (!current) conflict()
    if (isDeepStrictEqual(resolution, current)) continue
    if (index !== old.resolutions.length - 1) conflict()
    const { verification, reopenReason, ...initial } = resolution
    const { verification: updated, reopenReason: reason, ...rest } = current
    if (
      !isDeepStrictEqual(initial, rest) ||
      (reopenReason !== undefined && reopenReason !== reason) ||
      (verification &&
        (!updated ||
          (verification.outcome !== 'pending' &&
            !isDeepStrictEqual(verification, updated))))
    )
      conflict()
  }
}

export class TicketStore {
  private onDone?: (workId: string) => void

  constructor(private readonly db: Database) {}

  watchDone(listener: (workId: string) => void) {
    this.onDone = listener
    return () => {
      if (this.onDone === listener) this.onDone = undefined
    }
  }

  atomic<T>(fn: () => T): T {
    return this.db
      .transaction(() => {
        const value = fn()
        if (value instanceof Promise)
          throw new TypeError('Ticket writes must be synchronous.')
        return value
      })
      .immediate()
  }

  private find(id: string): Thread | null {
    const row = this.db
      .query<Row, [string]>('SELECT record FROM ticket_threads WHERE id=?')
      .get(id)
    return row ? JSON.parse(row.record) : null
  }

  get(id: string): Thread {
    const thread = this.find(id)
    if (!thread) throw new ApiError('NOT_FOUND', 'Ticket not found.')
    return thread
  }

  /** Compare the running head, not the caller's copy of the thread. */
  withDiscussionWeb<T>(
    id: string,
    expected: Pick<
      DiscussionJob,
      'actor' | 'messageId' | 'context' | 'inspection' | 'web'
    >,
    check: (thread: Thread) => {
      value: T
      checkpoint?: DiscussionWebCheckpoint
    },
  ): T {
    return this.atomic(() => {
      const thread = this.get(id)
      const head = thread.discussion?.[0]
      if (
        !head ||
        thread.ticket.id !== id ||
        thread.ticket.status === 'done' ||
        thread.ticket.status === 'resolved' ||
        thread.ticket.escalation ||
        thread.ticket.action ||
        head.status !== 'running' ||
        head.actor.type !== 'step' ||
        head.answerId !== undefined ||
        head.messageId !== expected.messageId ||
        !isDeepStrictEqual(head.actor, expected.actor) ||
        !isDeepStrictEqual(head.context, expected.context) ||
        !isDeepStrictEqual(head.inspection, expected.inspection) ||
        !isDeepStrictEqual(head.web, expected.web)
      )
        conflict()
      const { value, checkpoint } = check(structuredClone(thread))
      // A trusted predicate is read-only. Do not overwrite reentrant changes.
      if (!isDeepStrictEqual(thread, this.get(id))) conflict()
      if (checkpoint) {
        head.web = checkpoint
        this.put(thread)
      }
      return value
    })
  }

  all(flow?: FlowKey): Thread[] {
    const rows = flow
      ? this.db
          .query<Row, [string]>(
            'SELECT record FROM ticket_threads WHERE flow_key=? ORDER BY created_at DESC, sequence DESC',
          )
          .all(flowKey(flow))
      : this.db
          .query<Row, []>(
            'SELECT record FROM ticket_threads ORDER BY created_at DESC, sequence DESC',
          )
          .all()
    return rows.map((row) => JSON.parse(row.record))
  }

  retainsWork(workId: string): boolean {
    return !!this.db
      .query<{ found: number }, [string]>(
        `SELECT 1 AS found FROM ticket_threads
         WHERE json_extract(record,'$.ticket.context.workId')=?
           AND json_extract(record,'$.ticket.status') IS NOT 'done'
         LIMIT 1`,
      )
      .get(workId)
  }

  // Queue order is independent of the Group Chat feed's last update time.
  stepQueue(executionId: string) {
    return this.db
      .query<StepQueueEntry, [string]>(`
      SELECT id, json_extract(record,'$.ticket.recipient.stepId') AS stepId,
             json_extract(record,'$.ticket.context.workId') AS workId,
             json_extract(record,'$.discussion[0].actor.stepId') AS actor,
             CASE WHEN json_type(record,'$.ticket.escalation')='object' THEN NULL
               ELSE json_extract(record,'$.discussion[0].status') END AS status
      FROM ticket_threads
      WHERE json_extract(record,'$.ticket.executionId')=?
        AND json_extract(record,'$.ticket.evidence[0].kind')='step_ticket'
        AND json_extract(record,'$.ticket.recipient.type')='step'
        AND json_extract(record,'$.ticket.status') IN ('open','in-progress','re-open')
      ORDER BY coalesce(json_extract(record,'$.ticket.queuedAt'),created_at),sequence
    `)
      .all(executionId)
  }

  pendingDiscussions() {
    return this.db
      .query<{ id: string }, []>(
        "SELECT id FROM ticket_threads WHERE json_array_length(record, '$.discussion') > 0",
      )
      .all()
      .map((row) => row.id)
  }

  question(id: string): Thread {
    const row = this.db
      .query<Row, [string]>(
        `SELECT record FROM ticket_threads JOIN ticket_entries ON ticket_id=ticket_threads.id
       WHERE kind='question' AND ticket_entries.id=?`,
      )
      .get(id)
    if (!row) throw new ApiError('NOT_FOUND', 'Question not found.')
    return JSON.parse(row.record)
  }

  put(thread: Thread): void {
    const done = this.atomic(() => {
      const record = JSON.stringify(thread)
      const next: Thread = JSON.parse(record)
      const { id, flow, createdAt } = next.ticket
      const previous = this.find(id)
      if (previous) preserveHistory(previous, next)
      if (next.resolutions.some((row) => row.ticketId !== id)) conflict()
      this.db.run(
        `INSERT INTO ticket_threads(id,flow_key,created_at,record) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET record=excluded.record`,
        [id, flowKey(flow), createdAt, record],
      )
      for (const kind of ['messages', 'questions'] as const) {
        const entries = next[kind].slice(previous?.[kind].length ?? 0)
        for (const entry of entries) {
          if (entry.ticketId !== id) conflict()
          const inserted = this.db.run(
            'INSERT INTO ticket_entries(kind,id,ticket_id) VALUES (?,?,?) ON CONFLICT(kind,id) DO NOTHING',
            [kind === 'messages' ? 'message' : 'question', entry.id, id],
          )
          if (!inserted.changes) conflict()
        }
      }
      return previous &&
        previous.ticket.status !== 'done' &&
        next.ticket.status === 'done'
        ? { id, workId: next.ticket.context.workId }
        : undefined
    })
    const listener = this.onDone
    if (done && listener)
      queueMicrotask(() => {
        // put can run in a savepoint inside another transaction. Re-read
        // after the synchronous outer transaction has committed or rolled back.
        if (
          this.onDone === listener &&
          this.find(done.id)?.ticket.status === 'done'
        )
          listener(done.workId)
      })
  }
}
