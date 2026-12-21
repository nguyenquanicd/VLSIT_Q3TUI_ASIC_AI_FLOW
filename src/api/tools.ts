import type { Diagnostic } from '@q3studio/sdk'
import type {
  ExecutionId,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  TaskInvocationId,
  Timestamp,
  ToolCallId,
} from './common'
import type { StepInstanceId } from './workflow'

/** The connected project scopes each decision. */
export interface WorkspaceApi {
  trustExternalSource(source: string, revision: Revision): Promise<void>
  denyExternalSource(source: string, revision: Revision): Promise<void>
}

export type ToolCheck = {
  tool: string
  stepIds: StepInstanceId[]
} & (
  | { status: 'ready' | 'pending_worktree' }
  | { status: 'blocked'; reason: string }
  | { status: 'untrusted'; source: string; revision: Revision }
)

export interface ToolCall {
  id: ToolCallId
  retryOf: ToolCallId | null
  executionId: ExecutionId
  taskInvocationId: TaskInvocationId
  stepId: StepInstanceId
  tool: string
  worktree: string
  /** Process tree measurements. Null means unavailable. */
  cpuCores: number | null
  ramBytes: number | null
  readBytesPerSecond: number | null
  writeBytesPerSecond: number | null
  status: string
  statusAt: Timestamp
  lastLogAt: Timestamp | null
  progress: string | null
  waitReason: string | null
  actions: ('interrupt' | 'retry')[]
}

export interface ToolCallDetails extends ToolCall {
  startedAt: Timestamp
  endedAt: Timestamp | null
  exitCode: number | null
  errors: number | null
  warnings: number | null
  diagnostics?: Diagnostic[] | null
  parseError?: string
  inputRevisions?: Record<string, Revision>
}

export function isToolDiagnostic(value: unknown): value is Diagnostic {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const d = value as Partial<Diagnostic>
  return (
    Object.keys(value).every((key) =>
      ['severity', 'message', 'file', 'line'].includes(key),
    ) &&
    (d.severity === 'error' ||
      d.severity === 'warning' ||
      d.severity === 'info') &&
    typeof d.message === 'string' &&
    d.message.length <= 65536 &&
    !!d.message.trim() &&
    (d.file === undefined ||
      (typeof d.file === 'string' &&
        d.file.length <= 65536 &&
        !!d.file.trim())) &&
    (d.line === undefined || (Number.isSafeInteger(d.line) && d.line > 0))
  )
}

export type LogRead =
  | { tail: number; before?: never; after?: never }
  | { before: string; after?: never; tail?: never }
  | { after: string; before?: never; tail?: never }

export interface LogChunk {
  text: string
  /** Position for reading older output, absent at the beginning. */
  previous: string | null
  /** Resume after this chunk, even when the chunk is empty. */
  next: string
}

export interface ToolApi {
  check(): Promise<ToolCheck[]>
  listCalls(options?: RequestOptions): Promise<ToolCall[]>
  listHistory(
    page?: PageRequest,
    options?: RequestOptions,
  ): Promise<Page<ToolCall>>
  getCall(id: ToolCallId, options?: RequestOptions): Promise<ToolCallDetails>
  readLog(
    id: ToolCallId,
    read?: LogRead,
    options?: RequestOptions,
  ): Promise<LogChunk>
  interrupt(id: ToolCallId): Promise<ToolCallDetails>
  retry(id: ToolCallId): Promise<ToolCall>
}
