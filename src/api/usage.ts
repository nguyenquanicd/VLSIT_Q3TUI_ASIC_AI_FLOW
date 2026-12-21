import type {
  ExecutionId,
  FlowKey,
  ModelRequestId,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  SessionId,
  StepRunId,
  TaskInvocationId,
  TicketId,
  Timestamp,
} from './common'
import type { ModelOptions } from './settings'
import type { StepInstanceId } from './workflow'

export interface Money {
  amount: number
  currency: string
}

export type CallCost =
  | { kind: 'unknown' }
  | { kind: 'reported'; charge: Money }
  | {
      kind: 'estimated'
      amount: number
      basis: 'connection' | 'subscription_api'
      source: string
      /** Historical rates per million tokens, including the currency. */
      rates: NonNullable<ModelOptions['pricing']>
    }

type Attribution =
  | { owner: 'assistant'; executionId?: ExecutionId }
  | {
      owner: 'step'
      flow: FlowKey
      stepId: StepInstanceId
      executionId: ExecutionId
      stepRunId: StepRunId
      taskInvocationId: TaskInvocationId
    }

/** One dispatch attempt. Missing token categories were not reported. */
export type UsageCall = Attribution & {
  id: string
  requestId: ModelRequestId
  sessionId: SessionId
  dispatchedAt: Timestamp
  connectionId: string
  modelId: string
  tokens: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    reasoning?: number
    inputIncludesCache?: boolean
  }
  cost: CallCost
}

export interface UsageTotals {
  byCurrency: (Money & {
    estimated: boolean
    includesSubscriptionEstimate: boolean
  })[]
  unknownCalls: number
}

export interface UsageSummary {
  session: UsageTotals
  project: UsageTotals
}

type UsageScope = 'session' | 'project'
type UsageGroup =
  | { owner: 'assistant' }
  | { owner: 'step'; flow: FlowKey; stepId: StepInstanceId }

export type UsageBreakdown = UsageGroup & {
  totals: UsageTotals
  models: { connectionId: string; modelId: string; totals: UsageTotals }[]
}

export type CallFilter = PageRequest & {
  scope: UsageScope
  group?: UsageGroup
  executionId?: ExecutionId
  connectionId?: string
  modelId?: string
}

export type BudgetScope =
  { owner: 'assistant' } | { owner: 'execution'; executionId: ExecutionId }

export interface Budget {
  revision: Revision
  limit: Money
  /** Sum in the limit currency. Other currencies and unknown costs make it incomplete. */
  spent: number
  incomplete: boolean
}

export type ExecutionBudget = Budget & {
  owner: 'execution'
  executionId: ExecutionId
} & ({ held: false } | { held: true; ticketId: TicketId })

export type AssistantBudget = Budget & {
  owner: 'assistant'
  sessionId: SessionId
  held: boolean
}

export interface IncreaseBudgetRequest {
  executionId: ExecutionId
  ticketId: TicketId
  revision: Revision
  /** Absolute new limit in the existing currency. */
  newLimit: number
}

export type ProviderQuota =
  | { status: 'unknown' }
  | { status: 'available' | 'exhausted'; resetAt?: Timestamp }
  | { status: 'rate_limited'; retryAt?: Timestamp }

export interface UsageApi {
  getSummary(options?: RequestOptions): Promise<UsageSummary>
  getBreakdown(
    scope: UsageScope,
    options?: RequestOptions,
  ): Promise<UsageBreakdown[]>
  listCalls(
    filter: CallFilter,
    options?: RequestOptions,
  ): Promise<Page<UsageCall>>
  /** Null when no threshold is configured. */
  getBudget(
    scope: BudgetScope,
    options?: RequestOptions,
  ): Promise<ExecutionBudget | AssistantBudget | null>
  increaseBudget(request: IncreaseBudgetRequest): Promise<ExecutionBudget>
  getQuota(
    connectionId: string,
    options?: RequestOptions,
  ): Promise<ProviderQuota>
}
