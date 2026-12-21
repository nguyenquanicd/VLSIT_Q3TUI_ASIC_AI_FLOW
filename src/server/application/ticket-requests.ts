import type { DetailRef, FlowKey, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ReviewApi } from '../../api/review'
import type {
  AnswerTarget,
  CreateFeedbackRequest,
  FeedbackTarget,
  Mention,
  Participant,
  TicketApi,
  TicketContext,
  TicketStatus,
} from '../../api/tickets'
import { isTicketIntervention } from '../../api/tickets'

interface TicketService {
  tickets: TicketApi
  review: Pick<ReviewApi, 'previewRepair' | 'confirmRepair'>
}

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid ticket or repair request.')
}

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid()
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    invalid()
  return value
}

function optional<T>(value: unknown, parse: (value: unknown) => T) {
  return value === undefined ? undefined : parse(value)
}

function flag(value: unknown) {
  if (typeof value !== 'boolean') invalid()
  return value
}

function array<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) invalid()
  return value.map(parse)
}

function page({ cursor, limit }: Record<string, unknown>): PageRequest {
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500)
  )
    invalid()
  return { cursor: optional(cursor, text), limit }
}

function flowKey(value: unknown): FlowKey {
  const flow = fields(value, 'id', 'source', 'kind')
  if (flow.kind !== undefined && flow.kind !== 'flow') invalid()
  const id = text(flow.id)
  const { kind, siteId } = fields(flow.source, 'kind', 'siteId')
  if (kind === 'site') return { id, source: { kind, siteId: text(siteId) } }
  if ((kind === 'user' || kind === 'project') && siteId === undefined)
    return { id, source: { kind } }
  return invalid()
}

function status(value: unknown): TicketStatus {
  if (
    value === 'open' ||
    value === 'in-progress' ||
    value === 'resolved' ||
    value === 're-open' ||
    value === 'done'
  )
    return value
  return invalid()
}

function context(value: unknown): TicketContext {
  const r = fields(value, 'stepRunId', 'workId', 'revision')
  return {
    stepRunId: text(r.stepRunId),
    workId: text(r.workId),
    revision: text(r.revision),
  }
}

function participant(value: unknown): Participant {
  const { type, stepId } = fields(value, 'type', 'stepId')
  if (
    type === 'step' &&
    typeof stepId === 'string' &&
    /^[^.\s]+\.[^.\s]+$/.test(stepId)
  )
    return { type, stepId: stepId as `${string}.${string}` }
  if ((type === 'user' || type === 'assistant') && stepId === undefined)
    return { type }
  return invalid()
}

function mention(value: unknown): Mention {
  const r = fields(value, 'participant', 'workId')
  const person = participant(r.participant)
  if (person.type !== 'step' && r.workId !== undefined) invalid()
  return { participant: person, workId: optional(r.workId, text) }
}

function target(value: unknown): FeedbackTarget {
  const r = fields(
    value,
    'kind',
    'artifactId',
    'artifactRevision',
    'path',
    'item',
    'invocationId',
    'toolCallId',
  )
  if (r.kind === 'step') {
    fields(r, 'kind')
    return { kind: 'step' }
  }
  if (r.kind === 'log') {
    fields(r, 'kind', 'invocationId', 'toolCallId')
    return {
      kind: 'log',
      invocationId: text(r.invocationId),
      toolCallId: optional(r.toolCallId, text),
    }
  }
  if (r.kind !== 'output') invalid()
  fields(r, 'kind', 'artifactId', 'artifactRevision', 'path', 'item')
  const path = text(r.path)
  if (
    /[\\:\r\n]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    invalid()
  return {
    kind: 'output',
    artifactId: text(r.artifactId),
    artifactRevision: text(r.artifactRevision),
    path,
    item: optional(r.item, (value) => {
      const item = fields(value, 'itemId', 'itemRevision')
      return {
        itemId: text(item.itemId),
        itemRevision: text(item.itemRevision),
      }
    }),
  }
}

function selection(value: unknown): CreateFeedbackRequest['selection'] {
  const r = fields(value, 'kind', 'text', 'first', 'last')
  if (r.kind === 'text') {
    fields(r, 'kind', 'text')
    return { kind: 'text', text: text(r.text) }
  }
  const { first, last } = fields(r, 'kind', 'first', 'last')
  if (
    r.kind !== 'lines' ||
    typeof first !== 'number' ||
    typeof last !== 'number' ||
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 1 ||
    last < first
  )
    invalid()
  return { kind: 'lines', first, last }
}

function evidence(value: unknown): DetailRef {
  const r = fields(value, 'kind', 'id', 'revision')
  return {
    kind: text(r.kind),
    id: text(r.id),
    revision: optional(r.revision, text),
  }
}

function answerTarget(value: unknown): AnswerTarget {
  const r = fields(value, 'questionId', 'workId', 'revision', 'evidence')
  return {
    questionId: text(r.questionId),
    workId: text(r.workId),
    revision: text(r.revision),
    evidence: optional(r.evidence, (items) => array(items, evidence)),
  }
}

// The dispatcher authorizes mutations and repair previews before service access.
export async function ticketRequest(
  route: string,
  input: unknown,
  service: TicketService,
): Promise<unknown> {
  switch (route) {
    case 'GET /tickets/listTickets': {
      const r = fields(
        input,
        'flow',
        'status',
        'needsUserReply',
        'cursor',
        'limit',
      )
      return service.tickets.listTickets({
        ...page(r),
        flow: flowKey(r.flow),
        status: optional(r.status, status),
        needsUserReply: optional(r.needsUserReply, flag),
      })
    }
    case 'GET /tickets/getTicket':
      return service.tickets.getTicket(text(input))
    case 'GET /tickets/listMessages': {
      const r = fields(input, 'flow', 'ticketId', 'cursor', 'limit')
      if ((r.flow === undefined) === (r.ticketId === undefined)) invalid()
      return service.tickets.listMessages(
        r.flow === undefined
          ? { ...page(r), ticketId: text(r.ticketId) }
          : { ...page(r), flow: flowKey(r.flow) },
      )
    }
    case 'GET /tickets/listParticipants':
      return service.tickets.listParticipants(text(input))
    case 'GET /tickets/getQuestion':
      return service.tickets.getQuestion(text(input))
    case 'GET /tickets/getResolution':
      return service.tickets.getResolution(text(input))
    case 'POST /tickets/createFeedback': {
      const r = fields(
        input,
        'context',
        'target',
        'selection',
        'intent',
        'blocking',
        'content',
      )
      if (r.intent !== 'discuss' && r.intent !== 'request_changes') invalid()
      return service.tickets.createFeedback({
        context: context(r.context),
        target: target(r.target),
        selection: optional(r.selection, selection),
        intent: r.intent,
        blocking: optional(r.blocking, flag),
        content: text(r.content),
      })
    }
    case 'POST /tickets/decideFeedback': {
      const r = fields(input, 'ticketId', 'context', 'outcome', 'reason')
      if (r.outcome !== 'no_change' && r.outcome !== 'repair') invalid()
      return service.tickets.decideFeedback({
        ticketId: text(r.ticketId),
        context: context(r.context),
        outcome: r.outcome,
        reason: text(r.reason),
      })
    }
    case 'POST /tickets/sendMessage': {
      const r = fields(
        input,
        'ticketId',
        'content',
        'replyTo',
        'recipients',
        'mentions',
      )
      return service.tickets.sendMessage({
        ticketId: text(r.ticketId),
        content: text(r.content),
        replyTo: optional(r.replyTo, text),
        recipients: optional(r.recipients, (items) =>
          array(items, participant),
        ),
        mentions: optional(r.mentions, (items) => array(items, mention)),
      })
    }
    case 'POST /tickets/submitAnswer': {
      const r = fields(input, 'questions', 'content', 'intervention')
      const { intervention } = r
      const questions = array(r.questions, answerTarget)
      const [first, ...rest] = questions
      if (
        !first ||
        (intervention !== undefined &&
          (rest.length > 0 || !isTicketIntervention(intervention))) ||
        new Set(questions.map((q) => q.questionId)).size !== questions.length
      )
        invalid()
      return service.tickets.submitAnswer({
        questions: [first, ...rest],
        content: text(r.content),
        ...(intervention && { intervention }),
      })
    }
    case 'GET /review/previewRepair':
      return service.review.previewRepair(text(input))
    case 'POST /review/confirmRepair': {
      const { previewId, affectedRuns } = fields(
        input,
        'previewId',
        'affectedRuns',
      )
      if (
        affectedRuns !== undefined &&
        affectedRuns !== 'stop' &&
        affectedRuns !== 'keep_running'
      )
        invalid()
      return service.review.confirmRepair({
        previewId: text(previewId),
        affectedRuns,
      })
    }
    default:
      throw new ApiError('NOT_FOUND', 'Unknown ticket or repair operation.')
  }
}
