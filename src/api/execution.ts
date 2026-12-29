import type {
  ExecutionId,
  FlowKey,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  StepRunId,
  TaskInvocationId,
  Timestamp,
  ToolCallId,
  WorkId,
} from './common'
import type { HeldModelRequest } from './settings'
import type {
  ArtifactId,
  Diagnostic,
  Gate,
  ResolvedFlow,
  StepBranch,
  StepInstanceId,
} from './workflow'

export type ExecutionStatus =
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'paused'
  | 'stale'
  | 'completed'
  | 'failed'
  | 'superseded'

export type StepStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'skipped'

export type ResultFreshness = 'fresh' | 'stale' | 'missing'
export type TaskStatus = StepStatus | 'interrupted'
export type ActivityId = string
export type PreviewId = string

export type ExecutionScope =
  | { type: 'all' }
  | { type: 'from'; from: StepInstanceId }
  | { type: 'to'; to: StepInstanceId }
  | { type: 'from-to'; from: StepInstanceId; to: StepInstanceId }
  | { type: 'selected'; stepIds: StepInstanceId[] }

export type ExecutionMode = 'default' | Gate

export interface ExecuteRequest {
  /** Omitted or default preserves each step's resolved gate. */
  mode?: ExecutionMode
  flow: FlowKey
  scope?: ExecutionScope
  force?: boolean
}

export interface DefinitionUpdate {
  flow: FlowKey
  revision: Revision
  affectedSteps: StepInstanceId[]
}

export type ResolveDefinitionUpdateRequest = Pick<
  DefinitionUpdate,
  'flow' | 'revision'
> & {
  action: 'rerun' | 'later'
}

/** A definition update can affect disjoint steps outside a single range. */
export type PlannedScope =
  | ExecutionScope
  | {
      type: 'update'
      revision: Revision
      affectedSteps: StepInstanceId[]
    }

export type StepDelegation = { stepId: StepInstanceId } & (
  | { gate: 'manual'; approval: false; questions: false }
  | { gate: 'auto'; approval: boolean; questions: false }
  | { gate: 'unattended'; approval: boolean; questions: boolean }
)

export type StepExecutionPlan = StepDelegation & {
  action: 'run' | 'reuse'
  reason?: string
}

export interface ExecutionSelection {
  flow: FlowKey
  stepIds: StepInstanceId[]
}

export type SelectiveArtifactStatus =
  'available' | 'pending' | 'stale' | 'missing'

export interface SelectiveArtifactPlan {
  artifactId: ArtifactId
  direction: 'input' | 'output'
  status: SelectiveArtifactStatus
  required: boolean
  producer?: StepInstanceId
  reason?: string
}

export interface SelectiveStepPlan {
  stepId: StepInstanceId
  action: 'run' | 'reuse' | 'skipped' | 'blocked'
  artifacts: SelectiveArtifactPlan[]
  reason?: string
}

export interface ExecutionPreview {
  mode: ExecutionMode
  id: PreviewId
  flow: FlowKey
  scope: PlannedScope
  force: boolean
  steps: StepExecutionPlan[]
  blockers: Diagnostic[]
  /** All active steps in flow order for a selected scope. */
  selection?: SelectiveStepPlan[]
}

export interface ConfirmExecutionRequest {
  /** Identifies the exact plan and delegation displayed to the manager. */
  previewId: PreviewId
}

export type ExecuteResult =
  | { outcome: 'started'; executionId: ExecutionId }
  | {
      outcome: 'already_running'
      executionId: ExecutionId
      status: 'running' | 'waiting' | 'blocked'
    }

export interface ExecutionProgress {
  total: number
  completed: number
  running: number
  waiting: number
  blocked: number
  failed: number
  pending: number
  paused: number
  skipped: number
}

export type ExecutionSummary = {
  mode: ExecutionMode
  id: ExecutionId
  flow: FlowKey
  scope: PlannedScope
  startedAt: Timestamp
  finishedAt: Timestamp | null
  progress: ExecutionProgress
} & (
  | { status: 'stale'; reason: string }
  | { status: Exclude<ExecutionStatus, 'stale'>; reason?: string }
)

export interface StepExecutionState {
  status: StepStatus
  freshness: ResultFreshness
  reason?: string
  currentRunId: StepRunId | null
  reused: boolean
}

export interface ExecutionState {
  execution: ExecutionSummary
  steps: Record<StepInstanceId, StepExecutionState>
  delegation: StepDelegation[]
}

export interface BranchDecision extends StepBranch {
  /** Evaluated operands, limited to scalar evidence used by the conditions. */
  actual: Record<string, string | number | boolean | null>
  loop?: { count: number; limit: number }
  feedback?: ArtifactId[]
}

export interface StepRun {
  id: StepRunId
  executionId: ExecutionId
  workId: WorkId
  worktree: string
  freshness: ResultFreshness
  stepId: StepInstanceId
  status: StepStatus
  branch?: BranchDecision
  /** Feedback bound at dispatch, never amended during this run. */
  feedback?: ArtifactId[]
  revision: Revision
  startedAt: Timestamp
  finishedAt: Timestamp | null
}

export interface TaskInvocation {
  id: TaskInvocationId
  /** Dispatch order, including retries. Empty until a tool is called. */
  toolCallIds: ToolCallId[]
  stepRunId: StepRunId
  taskId: string
  /** Extension runners may call tasks without a declared run entry. */
  declarationId: string | null
  type: 'tool' | 'llm'
  status: TaskStatus
  waitingQuestion?: { questionId: string; ticketId: string }
  heldRequest?: HeldModelRequest
  startedAt: Timestamp
  finishedAt: Timestamp | null
}

export interface Activity {
  id: ActivityId
  executionId: ExecutionId
  timestamp: Timestamp
  level: 'info' | 'warning' | 'error'
  message: string
  stepId?: StepInstanceId
  stepRunId?: StepRunId
  toolCallId?: ToolCallId
}

export interface ListExecutionsRequest extends PageRequest {
  flow: FlowKey
}

export interface ListStepRunsRequest extends PageRequest {
  executionId: ExecutionId
  /** Omit to list all runs in this execution, newest first. */
  stepId?: StepInstanceId
}

export interface ListInvocationsRequest extends PageRequest {
  stepRunId: StepRunId
}

export interface ListActivitiesRequest extends PageRequest {
  executionId: ExecutionId
}

export interface StepModelTarget {
  executionId: ExecutionId
  stepId: StepInstanceId
}

export interface StepModelSelection {
  model: string
  variant: string | null
}

export interface StepModelState extends StepModelTarget {
  capturedModel: string | null
  selection: StepModelSelection | null
  editable: boolean
}

export interface SetStepModelRequest extends StepModelTarget {
  /** Null restores the captured model and default reasoning. */
  selection: StepModelSelection | null
  /** The selection displayed to the manager, before this edit. */
  expected: StepModelSelection | null
}

export interface StepWebAccessTarget {
  executionId: ExecutionId
  stepId: StepInstanceId
}

export interface StepWebAccessState extends StepWebAccessTarget {
  status: 'offline' | 'confirmation-required' | 'allowed'
  editable: boolean
}

export interface DecideStepWebAccessRequest extends StepWebAccessTarget {
  decision: 'allow' | 'offline'
}

export interface ExecutionApi {
  getStepWebAccess(
    target: StepWebAccessTarget,
    options?: RequestOptions,
  ): Promise<StepWebAccessState>
  decideStepWebAccess(request: DecideStepWebAccessRequest): Promise<void>
  getStepModel(
    target: StepModelTarget,
    options?: RequestOptions,
  ): Promise<StepModelState>
  getStepModelVariants(
    request: StepModelTarget & { model: string },
    options?: RequestOptions,
  ): Promise<string[]>
  setStepModel(request: SetStepModelRequest): Promise<void>
  /** Null means no saved preference; an empty selection is intentional. */
  getSelection(
    flow: FlowKey,
    options?: RequestOptions,
  ): Promise<ExecutionSelection | null>
  saveSelection(selection: ExecutionSelection): Promise<void>
  preview(
    request: ExecuteRequest,
    options?: RequestOptions,
  ): Promise<ExecutionPreview>
  execute(request: ConfirmExecutionRequest): Promise<ExecuteResult>
  pause(id: ExecutionId): Promise<void>
  resume(id: ExecutionId): Promise<void>
  getState(id: ExecutionId, options?: RequestOptions): Promise<ExecutionState>
  /** Use the definitions recorded for this execution, including historical runs. */
  getResolvedFlow(
    id: ExecutionId,
    options?: RequestOptions,
  ): Promise<ResolvedFlow>
  listExecutions(
    request: ListExecutionsRequest,
    options?: RequestOptions,
  ): Promise<Page<ExecutionSummary>>
  listStepRuns(
    request: ListStepRunsRequest,
    options?: RequestOptions,
  ): Promise<Page<StepRun>>
  getStepRun(id: StepRunId, options?: RequestOptions): Promise<StepRun>
  listInvocations(
    request: ListInvocationsRequest,
    options?: RequestOptions,
  ): Promise<Page<TaskInvocation>>
  listActivities(
    request: ListActivitiesRequest,
    options?: RequestOptions,
  ): Promise<Page<Activity>>
  getDefinitionUpdate(
    flow: FlowKey,
    options?: RequestOptions,
  ): Promise<DefinitionUpdate | null>
  resolveDefinitionUpdate(
    request: ResolveDefinitionUpdateRequest,
  ): Promise<ExecutionPreview | null>
}
