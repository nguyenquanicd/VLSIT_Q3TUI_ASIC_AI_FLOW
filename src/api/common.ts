export type ProjectId = string
export type SessionId = string
export type ClientId = string
export type FlowId = string
export type SiteId = string
export type ExecutionId = string
export type WorkId = string
export type StepRunId = string
export type TaskInvocationId = string
export type ToolCallId = string
export type ModelRequestId = string
export type TicketId = string
export type Revision = string

/** ISO 8601 in UTC, for example 2026-12-13T08:30:00.000Z. */
export type Timestamp = string

export type DefinitionSource =
  { kind: 'project' } | { kind: 'user' } | { kind: 'site'; siteId: SiteId }

export interface FlowKey {
  source: DefinitionSource
  id: FlowId
}

export interface DetailRef {
  kind: string
  id: string
  revision?: Revision
}

export interface SourceLocation {
  path: string
  /** One-based when known. */
  line?: number
  /** One-based when known. */
  column?: number
}

export interface PageRequest {
  cursor?: string
  limit?: number
}

export interface Page<T> {
  items: T[]
  nextCursor?: string
}

export interface RequestOptions {
  signal?: AbortSignal
}

/** Registry IDs are scope-qualified. Plain IDs refer to legacy links. */
export function siteLabel(siteId: SiteId) {
  return siteId.replace(/^project:/, 'Project / ').replace(/^user:/, 'User / ')
}
