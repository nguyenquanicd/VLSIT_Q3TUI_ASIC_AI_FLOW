import type {
  DetailRef,
  ExecutionId,
  FlowKey,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  StepRunId,
  TaskInvocationId,
  TicketId,
  Timestamp,
  ToolCallId,
  WorkId,
} from './common'
import type { ArtifactId, Gate, StepInstanceId } from './workflow'

export type MessageId = string
export type QuestionId = string
export type AnswerId = string
export type TicketStatus =
  'open' | 'in-progress' | 'resolved' | 're-open' | 'done'

export type Participant =
  | { type: 'user' }
  | { type: 'assistant' }
  | { type: 'step'; stepId: StepInstanceId }

export interface TicketContext {
  stepRunId: StepRunId
  workId: WorkId
  revision: Revision
}

export type FeedbackTarget =
  | { kind: 'step' }
  | { kind: 'log'; invocationId: TaskInvocationId; toolCallId?: ToolCallId }
  | {
      kind: 'output'
      artifactId: ArtifactId
      artifactRevision: Revision
      path: string
      item?: { itemId: string; itemRevision: Revision }
    }

export interface CreateFeedbackRequest {
  context: TicketContext
  target: FeedbackTarget
  selection?:
    | { kind: 'text'; text: string }
    | { kind: 'lines'; first: number; last: number }
  intent: 'discuss' | 'request_changes'
  blocking?: boolean
  content: string
}

export interface FeedbackDecision {
  ticketId: TicketId
  context: TicketContext
  outcome: 'no_change' | 'repair'
  reason: string
}

export interface AgentActivity {
  actor: Exclude<Participant, { type: 'user' }>
  status: 'pending' | 'running' | 'budget' | 'unavailable'
  /** Additional requests waiting behind the current one. */
  queued: number
}

export interface TicketSummary {
  agentActivity?: AgentActivity
  id: TicketId
  title: string
  status: TicketStatus
  requester: Participant
  recipient: Participant
  blocking: boolean
  needsUserReply: boolean
  createdAt: Timestamp
  updatedAt: Timestamp
}

export interface Ticket extends TicketSummary {
  proposal?: {
    artifactId: string
    recipient: StepInstanceId
    reason: string
    change: string
    mode: Gate
    revision: string
    runId?: string
  }
  feedback?: Pick<CreateFeedbackRequest, 'intent' | 'target' | 'selection'> & {
    decision?: FeedbackDecision
    repairRunId?: StepRunId
  }
  /** Present while the user can increase this execution's budget. */
  action?: 'increase_budget'
  flow: FlowKey
  executionId: ExecutionId
  context: TicketContext
  description: string
  evidence: DetailRef[]
  openQuestions: QuestionId[]
  queuedAt: Timestamp | null
  discussionTurns: number
  repairRounds: number
  escalation: {
    actions?: TicketIntervention['kind'][]
    questionId: QuestionId
    reason: string
    evidence: DetailRef[]
  } | null
}

export interface ListTicketsRequest extends PageRequest {
  flow: FlowKey
  status?: TicketStatus
  needsUserReply?: boolean
}

export type ListMessagesRequest = PageRequest &
  ({ flow: FlowKey; ticketId?: never } | { ticketId: TicketId; flow?: never })

export interface Mention {
  participant: Participant
  workId?: WorkId
}

export interface MentionCandidate {
  participant: Participant
  worktrees: { workId: WorkId; path: string; revision: Revision }[]
}

export interface SendMessageRequest {
  ticketId: TicketId
  content: string
  replyTo?: MessageId
  recipients?: Participant[]
  mentions?: Mention[]
}

export interface Message {
  id: MessageId
  ticketId: TicketId
  sender: Participant
  content: string
  recipients: Participant[]
  mentions: Mention[]
  replyTo?: MessageId
  createdAt: Timestamp
  context?: TicketContext
  questionId?: QuestionId
  answers: Answer[]
}

export interface Question {
  id: QuestionId
  ticketId: TicketId
  messageId: MessageId
  context: TicketContext
  asker: Participant
  recipient: Participant
  content: string
  blocking: boolean
  options?: string[]
  defaultOption?: string
  evidence: DetailRef[]
  status: 'open' | 'answered' | 'closed'
  answer?: Answer
}

export interface AnswerTarget {
  questionId: QuestionId
  workId: WorkId
  revision: Revision
  evidence?: DetailRef[]
}

export type TicketIntervention =
  { kind: 'extend'; attempts: number } | { kind: 'verify'; commit?: string }

export function isTicketIntervention(
  value: unknown,
): value is TicketIntervention {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('kind' in value)
  )
    return false
  if (value.kind === 'extend')
    return (
      Object.keys(value).every((key) => key === 'kind' || key === 'attempts') &&
      'attempts' in value &&
      typeof value.attempts === 'number' &&
      Number.isInteger(value.attempts) &&
      value.attempts >= 1 &&
      value.attempts <= 100
    )
  return (
    value.kind === 'verify' &&
    Object.keys(value).every((key) => key === 'kind' || key === 'commit') &&
    (!('commit' in value) ||
      value.commit === undefined ||
      (typeof value.commit === 'string' &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.commit)))
  )
}

export interface SubmitAnswerRequest {
  intervention?: TicketIntervention
  questions: [AnswerTarget, ...AnswerTarget[]]
  content: string
}

export interface Answer {
  intervention?: TicketIntervention
  id: AnswerId
  author: Participant
  authorization: DetailRef | null
  kind: 'information' | 'decision'
  content: string
  createdAt: Timestamp
  targets: (AnswerTarget & {
    application: 'not_required' | 'pending' | 'applied'
  })[]
}

export interface TicketResolution {
  ticketId: TicketId
  answerIds: AnswerId[]
  summary: string
  evidence: DetailRef[]
  repair: {
    artifactId: ArtifactId
    assignedTo: StepInstanceId
    context: TicketContext
    handback: boolean
  } | null
  verification: {
    context: TicketContext
    outcome: 'pending' | 'passed' | 'failed'
    evidence: DetailRef[]
  } | null
  reopenReason?: string
}

export interface TicketApi {
  createFeedback(request: CreateFeedbackRequest): Promise<Ticket>
  decideFeedback(request: FeedbackDecision): Promise<Ticket>
  listTickets(
    request: ListTicketsRequest,
    options?: RequestOptions,
  ): Promise<Page<TicketSummary>>
  getTicket(id: TicketId, options?: RequestOptions): Promise<Ticket>
  listMessages(
    request: ListMessagesRequest,
    options?: RequestOptions,
  ): Promise<Page<Message>>
  sendMessage(request: SendMessageRequest): Promise<Message>
  listParticipants(
    ticketId: TicketId,
    options?: RequestOptions,
  ): Promise<MentionCandidate[]>
  getQuestion(id: QuestionId, options?: RequestOptions): Promise<Question>
  submitAnswer(request: SubmitAnswerRequest): Promise<Answer>
  /** Latest handling pass, or null before the first resolution. */
  getResolution(
    ticketId: TicketId,
    options?: RequestOptions,
  ): Promise<TicketResolution | null>
}
