import type { AssistantEvent, AssistantSessionId } from './assistant'
import type { FlowKey, ToolCallId } from './common'
import type { ExecutionState } from './execution'
import type { ProblemCounts, ProblemEvent } from './problems'
import type {
  ClientAccess,
  ProjectInfo,
  ProjectSession,
  SessionEndedEvent,
} from './project'
import type { StepResult } from './review'
import type { Ticket } from './tickets'
import type { ToolCall } from './tools'
import type { UsageSummary } from './usage'
import type { FlowSummary, ValidationResult } from './workflow'

/** Monotonic stream position within one project session. */
export type ProjectRevision = number
export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected'

export interface ProjectSnapshot {
  revision: ProjectRevision
  project: ProjectInfo
  session: ProjectSession
  access: ClientAccess
  selectedFlow: { flow: FlowSummary; validation: ValidationResult } | null
  hasExecutionHistory: boolean
  execution: ExecutionState | null
  pendingTickets: Pick<
    Ticket,
    | 'id'
    | 'title'
    | 'flow'
    | 'executionId'
    | 'status'
    | 'blocking'
    | 'needsUserReply'
  >[]
  pendingApprovals: (Pick<
    StepResult,
    'ref' | 'stepId' | 'gate' | 'canApprove'
  > & { flow: FlowKey })[]
  tools: (ToolCall & { flow: FlowKey })[]
  assistantSessionId: AssistantSessionId
  usage: UsageSummary
  problems: ProblemCounts
}

/** Refresh the snapshot and any open views in the affected areas. */
export type ChangedArea =
  | 'project'
  | 'workflow'
  | 'execution'
  | 'tickets'
  | 'review'
  | 'artifacts'
  | 'tools'
  | 'settings'
  | 'connections'
  | 'usage'
  | 'assistant'
  | 'assistant_selection'

export type ProjectUpdate = { revision: ProjectRevision } & (
  | { type: 'project.changed'; areas: ChangedArea[] }
  | { type: 'tools.log_available'; toolCallId: ToolCallId }
  | AssistantEvent
  | ProblemEvent
  | SessionEndedEvent
)

/** Local transport state has no server revision. */
export type ClientEvent =
  ProjectUpdate | { type: 'connection.changed'; state: ConnectionState }
