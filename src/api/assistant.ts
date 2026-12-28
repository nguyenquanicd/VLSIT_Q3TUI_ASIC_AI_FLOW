import type {
  DetailRef,
  ExecutionId,
  FlowKey,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  StepRunId,
  TicketId,
  Timestamp,
  ToolCallId,
} from './common'
import type { HeldModelRequest } from './settings'
import type { MessageId, QuestionId } from './tickets'
import type { DefinitionDraft, DefinitionKey, Site } from './workflow'

export type AssistantSessionId = string

export interface AssistantReasoning {
  sessionId: string
  model: string | null
  variants: string[]
  /** A saved choice may no longer be offered by the active catalog. */
  variant: string | null
  /** Explains a confirmed dispatch-time fallback to Default. */
  notice?: string
}

export function isReasoningVariant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    value.isWellFormed() &&
    value.toLowerCase() !== 'default' &&
    !/[\s\p{Cc}\p{Cf}]/u.test(value)
  )
}

export function isAssistantModelRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !/[\s\p{Cc}\p{Cf}]/u.test(value) &&
    /^[^/\\]+\/.+$/u.test(value)
  )
}

export interface AssistantSession {
  id: AssistantSessionId
  createdAt: Timestamp
  /** Null uses the configured default. */
  modelOverride: string | null
}

export interface AssistantSessionSummary extends AssistantSession {
  title: string
  updatedAt: Timestamp
  status: 'idle' | 'running' | 'confirmation' | 'held'
}

/** The connected project supplies the project identity. */
export type AssistantContext =
  | { workbench: 'home'; flow?: FlowKey }
  | {
      workbench: 'settings'
      layer: 'user' | 'project' | 'session'
      setting?: string
    }
  | {
      workbench: 'flow_manager'
      site?: Pick<Site, 'scope' | 'id' | 'commit'>
      definition?: DefinitionKey
      nodeId?: string
      draft?: DefinitionDraft
    }
  | {
      workbench: 'execution'
      executionId: ExecutionId
      stepRunId?: StepRunId
      revision?: Revision
    }
  | {
      workbench: 'group_chat'
      ticketId?: TicketId
      questionId?: QuestionId
      messageId?: MessageId
    }
  | { workbench: 'task_manager'; toolCallId?: ToolCallId }

export interface AssistantSubmission {
  sessionId: AssistantSessionId
  message: string
  context: AssistantContext
  /** Defaults to steer. */
  delivery?: 'steer' | 'queue'
}

export type AssistantOperationKind =
  'read' | 'search' | 'edit' | 'shell' | 'web' | 'question' | 'operation'

/** One tool call or application operation. Several can be active at once. */
export interface AssistantOperation {
  id: string
  label: string
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'confirmation'
  reason?: string
  kind: AssistantOperationKind
  /** Sanitized command, path, URL or target. */
  detail?: string
  /** Position in the reply text where it occurred, in UTF-16 code units. */
  textOffset: number
  hasOutput: boolean
  /** The diff of an applied change is available from getOperationDiff. */
  hasDiff: boolean
}

export interface AssistantConfirmationDiff {
  path: string
  /** Unified diff bound to the proposed change and its original revision. */
  patch: string
}

/** Largest output page and its default, in UTF-16 code units. */
export const assistantOutputLimit = 65_536

export interface AssistantOutputRange {
  /** Defaults to 0. */
  offset?: number
  /** From 2 to assistantOutputLimit, which is the default. */
  limit?: number
}

export interface AssistantOperationOutput {
  /** Sanitized text starting at the requested offset. */
  text: string
  /** Pass as the next offset. Omitted at the end of the recorded output. */
  nextOffset?: number
  /** The recorded output was cut. The omitted text cannot be retrieved. */
  truncated: boolean
}

/** Longest rejection message, in UTF-16 code units. */
export const assistantMessageLimit = 4_000

export type AssistantDecision = 'once' | 'always' | 'reject'

/** A saved Always allow rule of this project. */
export interface AssistantPermissionRule {
  id: string
  action: string
  pattern: string
  createdAt: Timestamp
}

export type AssistantState =
  | { status: 'queued' | 'running' | 'completed' | 'stopped' }
  | { status: 'held'; request: HeldModelRequest }
  | { status: 'clarification'; question: string }
  | {
      /** A permission request waiting for the user. */
      status: 'confirmation'
      confirmationId: string
      operationId: string
      title: string
      reason: string
      /** Exact command or target. */
      detail: string
      destructive: boolean
      hasDiff: boolean
      /** What Always allow saves. Absent when it can only be allowed once. */
      rule?: string
    }
  | { status: 'rejected' | 'failed'; reason: string }

export interface AssistantTurn {
  sessionId: AssistantSessionId
  turnId: string
  state: AssistantState
}

export type AssistantMessage = AssistantTurn & {
  id: string
  createdAt: Timestamp
  text: string
} & (
    | { role: 'user'; context: AssistantContext; delivery: 'steer' | 'queue' }
    | { role: 'assistant'; operations?: AssistantOperation[] }
  )

export type AssistantEvent =
  | {
      type: 'assistant.operation'
      sessionId: AssistantSessionId
      turnId: string
      messageId: string
      operation: AssistantOperation
    }
  | {
      type: 'assistant.delta'
      sessionId: AssistantSessionId
      turnId: string
      messageId: string
      /** Start in the complete message, measured in UTF-16 code units. */
      offset: number
      text: string
    }
  | { type: 'assistant.updated'; turn: AssistantTurn }
  | {
      type: 'assistant.decision'
      actor: 'assistant'
      target: DetailRef
      decision: 'approve' | 'answer'
      executionId: ExecutionId
    }

export interface AssistantApi {
  getSession(options?: RequestOptions): Promise<AssistantSession>
  listSessions(
    page?: PageRequest,
    options?: RequestOptions,
  ): Promise<Page<AssistantSessionSummary>>
  listMessages(
    sessionId: AssistantSessionId,
    page?: PageRequest,
    options?: RequestOptions,
  ): Promise<Page<AssistantMessage>>
  newSession(): Promise<AssistantSession>
  switchSession(sessionId: AssistantSessionId): Promise<AssistantSession>
  setModel(model: string | null): Promise<AssistantSession>
  getReasoning(
    sessionId: string,
    options?: RequestOptions,
  ): Promise<AssistantReasoning>
  setReasoning(input: {
    sessionId: string
    model: string
    variant: string | null
  }): Promise<void>
  cachedModels(
    connectionId: string,
    options?: RequestOptions,
  ): Promise<string[]>
  getDraft(options?: RequestOptions): Promise<string>
  saveDraft(text: string, sessionId?: AssistantSessionId): Promise<void>
  send(request: AssistantSubmission): Promise<AssistantTurn>
  stop(turnId: string): Promise<void>
  getConfirmationDiff(
    confirmationId: string,
    options?: RequestOptions,
  ): Promise<AssistantConfirmationDiff>
  /** A message is accepted only with reject. Always requires a rule. */
  confirm(
    confirmationId: string,
    decision: AssistantDecision,
    message?: string,
  ): Promise<void>
  getOperationOutput(
    operationId: string,
    range?: AssistantOutputRange,
    options?: RequestOptions,
  ): Promise<AssistantOperationOutput>
  getOperationDiff(
    operationId: string,
    options?: RequestOptions,
  ): Promise<AssistantConfirmationDiff>
  listPermissionRules(
    options?: RequestOptions,
  ): Promise<AssistantPermissionRule[]>
  removePermissionRule(id: string): Promise<void>
}
