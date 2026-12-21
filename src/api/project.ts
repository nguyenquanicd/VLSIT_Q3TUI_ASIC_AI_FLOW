import type {
  ClientId,
  ExecutionId,
  ProjectId,
  SessionId,
  Timestamp,
} from './common'

export interface ProjectInfo {
  id: ProjectId
  name: string
  path: string
}

export interface ProjectSession {
  id: SessionId
  startedAt: Timestamp
}

export type ClientAccess = 'manager' | 'read_only'

export interface ClientInfo {
  id: ClientId
  access: ClientAccess
}

export interface EndSessionRequest {
  sessionId: SessionId
  /** Include only after the manager confirms Pause and Exit for this execution. */
  pauseExecutionId?: ExecutionId
}

export interface SessionEndedEvent {
  type: 'session.ended'
  sessionId: SessionId
}

export interface ProjectApi {
  readonly info: ProjectInfo
  readonly session: ProjectSession
  /** Resolves only after any confirmed pause and session closure succeed. */
  endSession(request: EndSessionRequest): Promise<void>
}
