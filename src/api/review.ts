import type { ArtifactRef } from './artifacts'
import type {
  DetailRef,
  ExecutionId,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  StepRunId,
  TicketId,
  Timestamp,
} from './common'
import type {
  BranchDecision,
  ExecutionStatus,
  StepDelegation,
} from './execution'
import type { ArtifactId, Gate, PassCheck, StepInstanceId } from './workflow'

export interface ResultRef {
  stepRunId: StepRunId
  /** Covers the result and applicable approval evidence. */
  revision: Revision
}

export interface ReviewItemRef {
  result: ResultRef
  artifactId: ArtifactId
  itemId: string
  itemRevision: Revision
}

export interface ReviewItem extends ReviewItemRef {
  path: string
  label: string
  confirmedAt: Timestamp | null
  tickets: TicketId[]
}

export type Approval = {
  result: ResultRef
  approvedAt: Timestamp
  evidence: DetailRef[]
} & (
  | { actor: 'user'; authorization: DetailRef | null }
  | { actor: 'assistant'; authorization: DetailRef }
)

export interface StepResult {
  ref: ResultRef
  branch?: BranchDecision
  stepId: StepInstanceId
  gate: Gate
  outputs: ArtifactRef[]
  blockingTickets: TicketId[]
  review: {
    total: number
    remaining: number
    byArtifact: { artifactId: ArtifactId; total: number; remaining: number }[]
  }
  approval: Approval | null
  canApprove: boolean
  repairStarted: boolean
  originalResult?: ResultRef
  /** The current eligible result was deferred to the user by the Assistant. */
  delegatedReview?: { reason: string }
}

export interface CheckResult {
  check: PassCheck
  status: 'pending' | 'passed' | 'failed' | 'warning'
  reason?: string
  evidence: DetailRef[]
}

export interface RepairPreview {
  ticketId: TicketId
  /** For an invocation, result identifies the checkout instead of a stored result. */
  source?: 'invocation'
  result: ResultRef
  id: string
  affectedRuns: { stepId: StepInstanceId; stepRunId: StepRunId }[]
  repair:
    | { kind: 'active'; executionId: ExecutionId }
    | { kind: 'new'; delegation: StepDelegation[] }
    | { kind: 'blocked'; executionId: ExecutionId; status: ExecutionStatus }
}

export interface ConfirmRepairRequest {
  previewId: string
  /** Required when the preview identifies affected running steps. */
  affectedRuns?: 'stop' | 'keep_running'
}

export interface Repair {
  ticketId: TicketId
  /** For an invocation, original identifies the checkout instead of a stored result. */
  source?: 'invocation'
  original: ResultRef
  executionId: ExecutionId
  stepRunId: StepRunId
}

export interface ReviewApi {
  getResult(
    request: { stepRunId: StepRunId; revision?: Revision },
    options?: RequestOptions,
  ): Promise<StepResult>
  getChecks(result: ResultRef, options?: RequestOptions): Promise<CheckResult[]>
  getReviewItems(
    request: PageRequest & {
      result: ResultRef
      artifactId?: ArtifactId
      pendingOnly?: boolean
    },
    options?: RequestOptions,
  ): Promise<Page<ReviewItem>>
  confirmItem(item: ReviewItemRef): Promise<ReviewItem>
  /** All pending items of this revision, independent of pagination and filters. */
  confirmAll(result: ResultRef): Promise<StepResult>
  approve(result: ResultRef): Promise<Approval>
  previewRepair(
    ticketId: TicketId,
    options?: RequestOptions,
  ): Promise<RepairPreview>
  confirmRepair(request: ConfirmRepairRequest): Promise<Repair>
}
