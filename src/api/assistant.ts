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

export interface AssistantOperation {
  id: string
  label: string
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'confirmation'
  reason?: string
}

export interface AssistantConfirmationDiff {
  path: string
  /** Unified diff bound to the proposed change and its original revision. */
  patch: string
}

export type AssistantState =
  | { status: 'queued' | 'running' | 'completed' | 'stopped' }
  | { status: 'held'; request: HeldModelRequest }
  | { status: 'clarification'; question: string }
  | {
      status: 'confirmation'
      confirmationId: string
      target: DetailRef
      prompt: string
      title: string
      description: string
      confirmLabel: string
      destructive: boolean
      hasDiff: boolean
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
  getDraft(options?: RequestOptions): Promise<string>
  saveDraft(text: string, sessionId?: AssistantSessionId): Promise<void>
  send(request: AssistantSubmission): Promise<AssistantTurn>
  stop(turnId: string): Promise<void>
  getConfirmationDiff(
    confirmationId: string,
    options?: RequestOptions,
  ): Promise<AssistantConfirmationDiff>
  confirm(confirmationId: string, decision: 'confirm' | 'cancel'): Promise<void>
}
