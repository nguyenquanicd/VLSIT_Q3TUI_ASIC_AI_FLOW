import type { ArtifactContext, ArtifactKey } from '../artifacts'
import {
  type AssistantDecision,
  type AssistantOutputRange,
  assistantOutputLimit,
  isAssistantModelRef,
  isReasoningVariant,
} from '../assistant'
import type { ProjectClient as Client } from '../client'
import type { FlowKey, PageRequest, RequestOptions } from '../common'
import { isCompanionContent, isCompanionPath } from '../definition-companion'
import { ApiError, type ApiErrorCode, type ApiErrorDetails } from '../error'
import type {
  ExecuteRequest,
  ExecutionState,
  ExecutionSummary,
  ResolveDefinitionUpdateRequest,
  StepDelegation,
  StepExecutionPlan,
  StepExecutionState,
  StepRun,
} from '../execution'
import type {
  ClientInfo,
  EndSessionRequest,
  ProjectInfo,
  ProjectSession,
} from '../project'
import type { ResultRef } from '../review'
import { isAuthenticationAttempt } from '../settings'
import type {
  ClientEvent,
  ConnectionState,
  ProjectSnapshot,
  ProjectUpdate,
} from '../sync'
import { isTicketIntervention } from '../tickets'
import { isToolDiagnostic, type LogRead, type ToolCall } from '../tools'
import type { BudgetScope, CallFilter } from '../usage'
import type { CompanionRef } from '../workflow'

type Routes = {
  [K in keyof Client['problems'] as `problems/${K}`]: Client['problems'][K]
} & {
  [K in keyof Client['assistant'] as `assistant/${K}`]: Client['assistant'][K]
} & {
  [K in keyof Client['usage'] as `usage/${K}`]: Client['usage'][K]
} & {
  [K in keyof Client['tickets'] as `tickets/${K}`]: Client['tickets'][K]
} & {
  [K in keyof Client['artifacts'] as `artifacts/${K}`]: Client['artifacts'][K]
} & {
  [K in keyof Client['review'] as `review/${K}`]: Client['review'][K]
} & {
  [K in keyof Client['tools'] as `tools/${K}`]: Client['tools'][K]
} & {
  [K in keyof Client['workspace'] as `workspace/${K}`]: Client['workspace'][K]
} & {
  [K in keyof Client['execution'] as `execution/${K}`]: Client['execution'][K]
} & {
  [K in keyof Client['workflow'] as `workflow/${K}`]: Client['workflow'][K]
} & {
  [K in keyof Client['settings'] as `settings/${K}`]: Client['settings'][K]
} & {
  [K in keyof Client['connections'] as `connections/${K}`]: Client['connections'][K]
}

// Most routes serialize the first argument. Options stay local to the client.
type WireInput<Path extends keyof Routes> = Path extends
  | 'assistant/getSession'
  | 'assistant/getDraft'
  | 'assistant/listPermissionRules'
  | 'usage/getSummary'
  | 'workflow/listFlows'
  | 'workflow/listSites'
  | 'connections/list'
  | 'tools/listCalls'
  ? undefined
  : Path extends 'tools/check' | 'assistant/newSession'
    ? null
    : Path extends 'assistant/saveDraft'
      ? string | { text: string; sessionId: string }
      : Path extends 'assistant/listMessages'
        ? { sessionId: string; page?: PageRequest }
        : Path extends 'assistant/confirm'
          ? {
              confirmationId: string
              decision: AssistantDecision
              message?: string
            }
          : Path extends 'assistant/getOperationOutput'
            ? { operationId: string } & AssistantOutputRange
            : Path extends 'tools/readLog'
              ? { id: string; read?: LogRead }
              : Path extends `workspace/${string}`
                ? { source: string; revision: string }
                : Path extends
                      | 'connections/reconnect'
                      | 'connections/cancelAuthentication'
                  ? string | { connectionId: string; attemptId: string }
                  : Parameters<Routes[Path]>[0]

interface Hello {
  info: ClientInfo
  project: ProjectInfo
  session: ProjectSession
  token: string
}

function unavailable() {
  return new ApiError('UNAVAILABLE', 'Project server unavailable.')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Check = (value: unknown) => boolean
const string = (value: unknown) => typeof value === 'string'
const nonempty = (value: unknown) => string(value) && value.trim().length > 0
const boolean = (value: unknown) => typeof value === 'boolean'
const oneOf =
  (...choices: string[]): Check =>
  (value) =>
    string(value) && choices.includes(value)
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value)
const list =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check)
const strings = list(string)

function shape(fields: Record<string, Check>): Check {
  const entries = Object.entries(fields)
  return (value) =>
    record(value) && entries.every(([key, check]) => check(value[key]))
}

const location = shape({
  path: string,
  line: optional(Number.isInteger),
  column: optional(Number.isInteger),
})
const settingDiagnostic = shape({
  path: strings,
  severity: oneOf('error', 'warning'),
  message: string,
})
// A malformed optional diagnostic must not hide a valid revision conflict.
function errorDetails(value: unknown): ApiErrorDetails {
  const details: ApiErrorDetails = {}
  if (!record(value)) return details
  const {
    target,
    currentRevision,
    location: source,
    settingsDiagnostics,
  } = value
  if (
    record(target) &&
    string(target.kind) &&
    string(target.id) &&
    detailRef(target)
  ) {
    details.target = { kind: target.kind, id: target.id }
    if (string(target.revision)) details.target.revision = target.revision
  }
  if (string(currentRevision) && nonempty(currentRevision))
    details.currentRevision = currentRevision
  if (record(source) && string(source.path) && location(source)) {
    details.location = { path: source.path }
    if (typeof source.line === 'number') details.location.line = source.line
    if (typeof source.column === 'number')
      details.location.column = source.column
  }
  if (
    Array.isArray(settingsDiagnostics) &&
    settingsDiagnostics.every(settingDiagnostic)
  )
    details.settingsDiagnostics = settingsDiagnostics.map(
      ({ path, severity, message }) => ({ path, severity, message }),
    )
  return details
}
const source: Check = (value) =>
  record(value) &&
  (value.kind === 'project' ||
    value.kind === 'user' ||
    (value.kind === 'site' && nonempty(value.siteId)))
const key = (kind: Check) => shape({ id: string, source, kind })
const definitionKey = shape({
  id: nonempty,
  source,
  kind: oneOf('flow', 'stage', 'step'),
})
const diagnostics = list(
  shape({
    code: string,
    message: string,
    severity: oneOf('error', 'warning', 'info'),
    location: optional(location),
    origin: optional(shape({ key: definitionKey, revision: nonempty })),
  }),
)

function stepId(value: unknown): value is string {
  return (
    string(value) &&
    /^[^.]+\.[^.]+$/.test(value) &&
    value.split('.').every((part) => part.trim().length > 0)
  )
}

const branchFields = {
  target: (value: unknown) =>
    value === '$end' || value === '$fail' || stepId(value),
  when: optional(nonempty),
  reason: optional(nonempty),
  returning: optional(boolean),
}
const stepBranch = shape(branchFields)
const finiteScalar: Check = (value) =>
  value === null || string(value) || boolean(value) || Number.isFinite(value)
const positiveSafeInteger: Check = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const feedbackIds = list(nonempty)
const branchDecision = shape({
  ...branchFields,
  actual: (value) => record(value) && Object.values(value).every(finiteScalar),
  loop: optional(
    shape({
      count: (value) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0,
      limit: positiveSafeInteger,
    }),
  ),
  feedback: optional(feedbackIds),
})

function delegation(value: unknown): value is StepDelegation {
  if (
    !record(value) ||
    !stepId(value.stepId) ||
    !boolean(value.approval) ||
    !boolean(value.questions)
  )
    return false

  // Prerequisites outside the selected scope can retain a manual gate.
  switch (value.gate) {
    case 'manual':
      return !value.approval && !value.questions
    case 'auto':
      return !value.questions
    case 'unattended':
      return true
    default:
      return false
  }
}

function plannedStep(value: unknown): value is StepExecutionPlan {
  return (
    record(value) &&
    (value.action === 'run' || value.action === 'reuse') &&
    (value.reason === undefined || string(value.reason)) &&
    delegation(value)
  )
}

const timestamp = (value: unknown) =>
  string(value) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
  Number.isFinite(Date.parse(value))
const times = {
  startedAt: timestamp,
  finishedAt: (value: unknown) => value === null || timestamp(value),
}
const activeStatus = oneOf('running', 'waiting', 'blocked')
const selectedIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every(stepId) &&
  new Set(value).size === value.length
const executeResult: Check = (value) =>
  record(value) &&
  nonempty(value.executionId) &&
  (value.outcome === 'started' ||
    (value.outcome === 'already_running' && activeStatus(value.status)))

function plannedScope(value: unknown) {
  if (!record(value)) return false
  switch (value.type) {
    case 'all':
      return Object.keys(value).length === 1
    case 'from':
      return Object.keys(value).length === 2 && stepId(value.from)
    case 'to':
      return Object.keys(value).length === 2 && stepId(value.to)
    case 'from-to':
      return (
        Object.keys(value).length === 3 &&
        stepId(value.from) &&
        stepId(value.to)
      )
    case 'selected':
      return Object.keys(value).length === 2 && selectedIds(value.stepIds)
    case 'update':
      return nonempty(value.revision) && list(stepId)(value.affectedSteps)
    default:
      return false
  }
}

const stepStatuses = [
  'pending',
  'running',
  'waiting',
  'blocked',
  'paused',
  'completed',
  'failed',
  'skipped',
] as const
const stepStatus = oneOf(...stepStatuses)
const freshness = oneOf('fresh', 'stale', 'missing')

function progress(value: unknown) {
  if (!record(value) || !Number.isSafeInteger(value.total)) return false
  let total = 0
  for (const status of stepStatuses) {
    const count = value[status]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      return false
    total += count
  }
  return total === value.total
}

const executionStatus = oneOf(
  'running',
  'waiting',
  'blocked',
  'paused',
  'stale',
  'completed',
  'failed',
  'superseded',
)
const summaryShape = shape({
  id: nonempty,
  flow: shape({ id: nonempty, source }),
  scope: plannedScope,
  mode: oneOf('default', 'manual', 'auto', 'unattended'),
  status: executionStatus,
  reason: optional(string),
  progress,
  ...times,
})

function executionSummary(value: unknown): value is ExecutionSummary {
  return (
    record(value) &&
    summaryShape(value) &&
    (value.status !== 'stale' || nonempty(value.reason))
  )
}

const stepStateShape = shape({
  status: stepStatus,
  freshness,
  reason: optional(string),
  reused: boolean,
  currentRunId: (value) => value === null || nonempty(value),
})

function stepState(value: unknown): value is StepExecutionState {
  return stepStateShape(value)
}

function executionState(value: unknown): value is ExecutionState {
  if (
    !record(value) ||
    !executionSummary(value.execution) ||
    !record(value.steps) ||
    !Array.isArray(value.delegation)
  )
    return false
  const remaining = { ...value.execution.progress }
  for (const [id, step] of Object.entries(value.steps)) {
    if (!stepId(id) || !stepState(step) || remaining[step.status] === 0)
      return false
    remaining[step.status]--
    remaining.total--
  }
  if (remaining.total !== 0) return false
  const seen = new Set<string>()
  for (const row of value.delegation) {
    if (
      !delegation(row) ||
      seen.has(row.stepId) ||
      !Object.hasOwn(value.steps, row.stepId)
    )
      return false
    seen.add(row.stepId)
  }
  return true
}

const runShape = shape({
  id: nonempty,
  executionId: nonempty,
  workId: nonempty,
  worktree: nonempty,
  freshness,
  stepId,
  status: stepStatus,
  branch: optional(branchDecision),
  feedback: optional(feedbackIds),
  revision: nonempty,
  ...times,
})
function stepRun(value: unknown): value is StepRun {
  return runShape(value)
}
const activity = shape({
  id: nonempty,
  executionId: nonempty,
  timestamp,
  level: oneOf('info', 'warning', 'error'),
  message: string,
  stepId: optional(stepId),
  stepRunId: optional(nonempty),
  toolCallId: optional(nonempty),
})
const page = (item: Check) =>
  shape({ items: list(item), nextCursor: optional(nonempty) })

const heldRequestShape = shape({
  requestId: nonempty,
  connectionId: string,
  model: string,
  reason: nonempty,
  action: oneOf('retry', 'reconnect', 'select_model', 'wait'),
  retryAt: optional(timestamp),
  quotaResetAt: optional(timestamp),
})
function heldRequest(value: unknown) {
  // A missing model selection has no connection or model yet.
  return (
    record(value) &&
    heldRequestShape(value) &&
    (value.action === 'select_model' ||
      (nonempty(value.connectionId) && nonempty(value.model)))
  )
}
const taskInvocation = shape({
  id: nonempty,
  stepRunId: nonempty,
  taskId: nonempty,
  declarationId: (value) => value === null || nonempty(value),
  type: oneOf('tool', 'llm'),
  status: oneOf(...stepStatuses, 'interrupted'),
  toolCallIds: list(nonempty),
  waitingQuestion: optional(
    shape({ questionId: nonempty, ticketId: nonempty }),
  ),
  heldRequest: optional(heldRequest),
  ...times,
})

const toolCheckShape = shape({ tool: nonempty, stepIds: list(stepId) })
function toolCheck(value: unknown) {
  if (!record(value) || !toolCheckShape(value)) return false
  switch (value.status) {
    case 'ready':
    case 'pending_worktree':
      return true
    case 'blocked':
      return nonempty(value.reason)
    case 'untrusted':
      return nonempty(value.source) && nonempty(value.revision)
    default:
      return false
  }
}

const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value)
const measurement = nullable(
  (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
)
const count = nullable(
  (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
)
const toolCallShape = shape({
  id: nonempty,
  retryOf: nullable(nonempty),
  executionId: nonempty,
  taskInvocationId: nonempty,
  stepId,
  tool: nonempty,
  worktree: nonempty,
  cpuCores: measurement,
  ramBytes: count,
  readBytesPerSecond: measurement,
  writeBytesPerSecond: measurement,
  status: nonempty,
  statusAt: timestamp,
  lastLogAt: nullable(timestamp),
  progress: nullable(string),
  waitReason: nullable(string),
  actions: list(oneOf('interrupt', 'retry')),
})
function toolCall(value: unknown): value is ToolCall {
  return record(value) && toolCallShape(value) && value.id !== value.retryOf
}
const snapshotTool = shape({ flow: shape({ id: nonempty, source }) })
const snapshotTools = list((value) => toolCall(value) && snapshotTool(value))
const outcome = shape({
  startedAt: timestamp,
  endedAt: nullable(timestamp),
  exitCode: nullable(Number.isSafeInteger),
  errors: count,
  warnings: count,
  diagnostics: optional(nullable(list(isToolDiagnostic))),
  parseError: optional(nonempty),
  inputRevisions: optional(
    (v) => record(v) && Object.values(v).every(nonempty),
  ),
})
const callDetails =
  (id: string): Check =>
  (value) =>
    toolCall(value) && value.id === id && outcome(value)
const logChunk = shape({
  text: string,
  previous: nullable(nonempty),
  next: nonempty,
})

function matchesFlow({ id, source: origin }: FlowKey): Check {
  const kind = origin.kind
  const siteId = origin.kind === 'site' ? origin.siteId : undefined
  return (value) =>
    record(value) &&
    nonempty(value.id) &&
    value.id === id &&
    record(value.source) &&
    source(value.source) &&
    value.source.kind === kind &&
    value.source.siteId === siteId
}

function companionPaths(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (path, i) => isCompanionPath(path) && (i === 0 || value[i - 1] < path),
    )
  )
}

function companionDocument(ref: CompanionRef, content?: string): Check {
  const sameFlow = matchesFlow(ref.key)
  return (value) =>
    record(value) &&
    Object.keys(value).length === 5 &&
    record(value.key) &&
    Object.keys(value.key).length === 3 &&
    record(value.key.source) &&
    Object.keys(value.key.source).length ===
      (ref.key.source.kind === 'site' ? 2 : 1) &&
    sameFlow(value.key) &&
    value.key.kind === ref.key.kind &&
    isCompanionPath(value.path) &&
    value.path === ref.path &&
    isCompanionContent(value.content) &&
    nonempty(value.revision) &&
    boolean(value.readOnly) &&
    (ref.key.source.kind !== 'site' || value.readOnly === true) &&
    (content === undefined ||
      (value.content === content && value.readOnly === false))
}

const natural: Check = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const flowKey = shape({ id: nonempty, source })

const amount: Check = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const currency: Check = (value) => string(value) && /^[A-Z]{3}$/.test(value)
const money = shape({ amount, currency })
const currencyTotals = shape({
  amount,
  currency,
  estimated: boolean,
  includesSubscriptionEstimate: boolean,
})
const usageTotals = shape({
  byCurrency: list(
    (value) =>
      record(value) &&
      currencyTotals(value) &&
      (!value.includesSubscriptionEstimate || value.estimated === true),
  ),
  unknownCalls: natural,
})
const usageSummary = shape({ session: usageTotals, project: usageTotals })
const modelIdentity = { connectionId: nonempty, modelId: nonempty }
const stepOwner = shape({ flow: flowKey, stepId })
const modelTotals = list(shape({ ...modelIdentity, totals: usageTotals }))
const breakdown = list(
  (value) =>
    record(value) &&
    usageTotals(value.totals) &&
    (value.owner === 'assistant' ||
      (value.owner === 'step' && stepOwner(value))) &&
    modelTotals(value.models),
)
const rates = shape({
  currency,
  input: amount,
  output: amount,
  cache_read: optional(amount),
  cache_write: optional(amount),
  reasoning: optional(amount),
})
const estimate = shape({
  amount,
  basis: oneOf('connection', 'subscription_api'),
  source: nonempty,
  rates,
})
function callCost(value: unknown) {
  if (!record(value)) return false
  switch (value.kind) {
    case 'unknown':
      return true
    case 'reported':
      return money(value.charge)
    case 'estimated':
      return estimate(value)
    default:
      return false
  }
}
const tokens = shape({
  input: optional(natural),
  output: optional(natural),
  cacheRead: optional(natural),
  cacheWrite: optional(natural),
  reasoning: optional(natural),
  inputIncludesCache: optional(boolean),
})
const usageCall = shape({
  id: nonempty,
  requestId: nonempty,
  sessionId: nonempty,
  dispatchedAt: timestamp,
  ...modelIdentity,
  tokens,
  cost: callCost,
})
const stepCall = shape({
  executionId: nonempty,
  stepRunId: nonempty,
  taskInvocationId: nonempty,
})
function usagePage(
  { scope, group, executionId, connectionId, modelId }: CallFilter,
  sessionId: string,
): Check {
  const sameFlow = group?.owner === 'step' ? matchesFlow(group.flow) : undefined
  return page((value) => {
    if (
      !record(value) ||
      !usageCall(value) ||
      (scope === 'session' && value.sessionId !== sessionId) ||
      (executionId !== undefined && value.executionId !== executionId) ||
      (connectionId !== undefined && value.connectionId !== connectionId) ||
      (modelId !== undefined && value.modelId !== modelId) ||
      (group && value.owner !== group.owner)
    )
      return false
    if (value.owner === 'assistant')
      return value.executionId === undefined || nonempty(value.executionId)
    return (
      value.owner === 'step' &&
      stepOwner(value) &&
      stepCall(value) &&
      (group?.owner !== 'step' ||
        (value.stepId === group.stepId && sameFlow?.(value.flow) === true))
    )
  })
}
const budgetFields = shape({
  revision: nonempty,
  limit: money,
  spent: amount,
  incomplete: boolean,
  held: boolean,
})
function budgetFor(scope: BudgetScope, sessionId: string): Check {
  const { owner } = scope
  const id = scope.owner === 'assistant' ? sessionId : scope.executionId
  return (value) => {
    if (!record(value) || value.owner !== owner || !budgetFields(value))
      return false
    if (owner === 'assistant') return value.sessionId === id
    return (
      value.executionId === id &&
      (value.held ? nonempty(value.ticketId) : value.ticketId === undefined)
    )
  }
}
function quota(value: unknown) {
  if (!record(value)) return false
  switch (value.status) {
    case 'unknown':
      return value.resetAt === undefined && value.retryAt === undefined
    case 'available':
    case 'exhausted':
      return value.retryAt === undefined && optional(timestamp)(value.resetAt)
    case 'rate_limited':
      return value.resetAt === undefined && optional(timestamp)(value.retryAt)
    default:
      return false
  }
}

const artifactRef = shape({
  flow: flowKey,
  artifactId: nonempty,
  revision: nonempty,
})
const artifactFile = shape({
  path: nonempty,
  size: natural,
  binary: boolean,
  editorPath: optional(nonempty),
})
const revisionShape = shape({
  createdAt: timestamp,
  files: list(artifactFile),
  freshness,
  usable: boolean,
  workId: optional(nonempty),
  origin: oneOf('supplied', 'manual', 'step', 'failed_attempt'),
})
function artifactRevision({
  flow,
  artifactId,
  context,
  revision,
}: ArtifactKey & { context: ArtifactContext; revision?: string }): Check {
  const sameFlow = matchesFlow(flow)
  const kind = context.kind
  const workId = context.kind === 'worktree' ? context.workId : undefined
  return (value) => {
    if (
      !record(value) ||
      !revisionShape(value) ||
      !sameFlow(value.flow) ||
      value.artifactId !== artifactId ||
      !nonempty(value.revision) ||
      (revision !== undefined && value.revision !== revision) ||
      !record(value.context) ||
      value.context.kind !== kind ||
      value.context.workId !== workId
    )
      return false
    if (value.origin === 'failed_attempt' && value.usable !== false)
      return false
    return (
      value.origin === 'supplied' ||
      value.origin === 'manual' ||
      (nonempty(value.workId) && nonempty(value.stepRunId))
    )
  }
}
const fileContent = shape({
  encoding: oneOf('utf8', 'base64'),
  content: string,
  nextCursor: optional(nonempty),
})
const fileDiff = shape({
  path: nonempty,
  change: oneOf('added', 'modified', 'deleted'),
  patch: nullable(string),
})
const manualEditPage = page(
  shape({
    id: nonempty,
    revision: nonempty,
    source: (value) =>
      record(value) &&
      ((value.kind === 'target' && value.workId === undefined) ||
        (value.kind === 'worktree' && nonempty(value.workId))),
    artifacts: list(shape({ flow: flowKey, artifactId: nonempty })),
    changes: list(
      (value) =>
        record(value) &&
        fileDiff(value) &&
        string(value.path) &&
        !/[\\:\0\r\n]/.test(value.path) &&
        value.path
          .split('/')
          .every((part) => part && part !== '.' && part !== '..'),
    ),
    affectedSteps: list(stepId),
  }),
)
const sections = page(
  shape({
    id: nonempty,
    title: string,
    revision: nonempty,
    content: string,
    level: (level) => typeof level === 'number' && natural(level) && level <= 6,
  }),
)
const rows = page(shape({ id: nonempty, revision: nonempty, values: record }))
function outputView(value: unknown) {
  if (!record(value) || !string(value.title)) return false
  switch (value.kind) {
    case 'document':
      return artifactFile(value.file)
    case 'files':
      return page(artifactFile)(value.files)
    case 'sections':
      return sections(value.sections)
    case 'table':
      return strings(value.columns) && rows(value.rows)
    default:
      return false
  }
}

const detailRef = shape({
  kind: nonempty,
  id: nonempty,
  revision: optional(nonempty),
})
const resultRef = shape({ stepRunId: nonempty, revision: nonempty })

const assistantSession = shape({
  id: nonempty,
  createdAt: timestamp,
  modelOverride: nullable(
    (value) => string(value) && /^[^/\\\s]+\/\S+$/.test(value),
  ),
})
const assistantSummary = shape({
  title: nonempty,
  updatedAt: timestamp,
  status: oneOf('idle', 'running', 'confirmation', 'held'),
})
const assistantContexts = {
  home: shape({ flow: optional(flowKey) }),
  settings: shape({
    layer: oneOf('user', 'project', 'session'),
    setting: optional(nonempty),
  }),
  flow_manager: shape({
    site: optional(
      shape({
        scope: oneOf('project', 'user'),
        id: nonempty,
        commit: nonempty,
      }),
    ),
    definition: optional(definitionKey),
    nodeId: optional(nonempty),
    draft: optional(shape({ key: definitionKey, content: string })),
  }),
  execution: shape({
    executionId: nonempty,
    stepRunId: optional(nonempty),
    revision: optional(nonempty),
  }),
  group_chat: shape({
    ticketId: optional(nonempty),
    questionId: optional(nonempty),
    messageId: optional(nonempty),
  }),
  task_manager: shape({ toolCallId: optional(nonempty) }),
}
function assistantContext(value: unknown) {
  if (
    !record(value) ||
    !string(value.workbench) ||
    !Object.hasOwn(assistantContexts, value.workbench)
  )
    return false
  return assistantContexts[value.workbench as keyof typeof assistantContexts](
    value,
  )
}
function assistantState(value: unknown) {
  if (!record(value)) return false
  switch (value.status) {
    case 'queued':
    case 'running':
    case 'completed':
    case 'stopped':
      return true
    case 'held':
      return heldRequest(value.request)
    case 'clarification':
      return nonempty(value.question)
    case 'confirmation':
      return (
        nonempty(value.confirmationId) &&
        nonempty(value.operationId) &&
        nonempty(value.title) &&
        nonempty(value.reason) &&
        nonempty(value.detail) &&
        boolean(value.destructive) &&
        boolean(value.hasDiff) &&
        optional(nonempty)(value.rule)
      )
    case 'rejected':
    case 'failed':
      return nonempty(value.reason)
    default:
      return false
  }
}
const assistantTurn = shape({
  sessionId: nonempty,
  turnId: nonempty,
  state: assistantState,
})
const messageFields = shape({
  id: nonempty,
  createdAt: timestamp,
  text: string,
})
const assistantUser = shape({
  context: assistantContext,
  delivery: oneOf('steer', 'queue'),
})
const assistantOperation = shape({
  id: nonempty,
  label: nonempty,
  status: oneOf('running', 'completed', 'failed', 'cancelled', 'confirmation'),
  reason: optional(nonempty),
  kind: oneOf(
    'read',
    'search',
    'edit',
    'shell',
    'web',
    'question',
    'operation',
  ),
  detail: optional(nonempty),
  textOffset: (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  hasOutput: boolean,
  hasDiff: boolean,
})
const assistantOperations = optional(list(assistantOperation))
const assistantConfirmationDiff = shape({ path: nonempty, patch: string })
const assistantPermissionRules = list(
  shape({
    id: nonempty,
    action: nonempty,
    pattern: nonempty,
    createdAt: timestamp,
  }),
)
function assistantOutput({
  offset = 0,
  limit = assistantOutputLimit,
}: AssistantOutputRange = {}): Check {
  return (value) =>
    record(value) &&
    typeof value.text === 'string' &&
    value.text.length <= limit &&
    boolean(value.truncated) &&
    (value.nextOffset === undefined ||
      (typeof value.nextOffset === 'number' &&
        Number.isSafeInteger(value.nextOffset) &&
        value.nextOffset > offset))
}
function assistantMessage(value: unknown) {
  return (
    record(value) &&
    assistantTurn(value) &&
    messageFields(value) &&
    ((value.role === 'assistant' && assistantOperations(value.operations)) ||
      (value.role === 'user' &&
        value.operations === undefined &&
        assistantUser(value)))
  )
}

const participant: Check = (value) =>
  record(value) &&
  (value.type === 'step'
    ? stepId(value.stepId)
    : (value.type === 'user' || value.type === 'assistant') &&
      value.stepId === undefined)
const ticketContext = shape({
  stepRunId: nonempty,
  workId: nonempty,
  revision: nonempty,
})
const itemIdentity = shape({ itemId: nonempty, itemRevision: nonempty })
const feedbackTarget: Check = (value) => {
  if (!record(value)) return false
  switch (value.kind) {
    case 'step':
      return true
    case 'log':
      return (
        nonempty(value.invocationId) && optional(nonempty)(value.toolCallId)
      )
    case 'output':
      return (
        nonempty(value.artifactId) &&
        nonempty(value.artifactRevision) &&
        nonempty(value.path) &&
        optional(itemIdentity)(value.item)
      )
    default:
      return false
  }
}
const feedbackSelection: Check = (value) =>
  record(value) &&
  (value.kind === 'text'
    ? nonempty(value.text)
    : value.kind === 'lines' &&
      typeof value.first === 'number' &&
      typeof value.last === 'number' &&
      natural(value.first) &&
      natural(value.last) &&
      value.first > 0 &&
      value.last >= value.first)
const feedback = shape({
  intent: oneOf('discuss', 'request_changes'),
  target: feedbackTarget,
  selection: optional(feedbackSelection),
  decision: optional(
    shape({
      ticketId: nonempty,
      context: ticketContext,
      outcome: oneOf('no_change', 'repair'),
      reason: nonempty,
    }),
  ),
  repairRunId: optional(nonempty),
})
const ticketFields = {
  id: nonempty,
  title: nonempty,
  status: oneOf('open', 'in-progress', 'resolved', 're-open', 'done'),
  blocking: boolean,
  needsUserReply: boolean,
}
const ticketOrigin = { flow: flowKey, executionId: nonempty }
const pendingTicket = shape({ ...ticketFields, ...ticketOrigin })
const pendingTickets = list(
  (value) =>
    record(value) &&
    pendingTicket(value) &&
    value.status !== 'done' &&
    (value.blocking === true || value.needsUserReply === true),
)
const ticketSummaryFields = {
  agentActivity: optional(
    shape({
      actor: (value) =>
        record(value) && participant(value) && value.type !== 'user',
      status: oneOf('pending', 'running', 'budget', 'unavailable'),
      queued: natural,
    }),
  ),
  ...ticketFields,
  requester: participant,
  recipient: participant,
  createdAt: timestamp,
  updatedAt: timestamp,
}
const ticketSummary = shape(ticketSummaryFields)
const gate = oneOf('manual', 'auto', 'unattended')
const ticket = shape({
  ...ticketSummaryFields,
  ...ticketOrigin,
  context: ticketContext,
  description: string,
  evidence: list(detailRef),
  openQuestions: list(nonempty),
  queuedAt: nullable(timestamp),
  discussionTurns: natural,
  repairRounds: natural,
  escalation: nullable(
    shape({
      actions: optional(list(oneOf('extend', 'verify'))),
      questionId: nonempty,
      reason: nonempty,
      evidence: list(detailRef),
    }),
  ),
  action: optional(oneOf('increase_budget')),
  proposal: optional(
    shape({
      artifactId: nonempty,
      recipient: stepId,
      reason: nonempty,
      change: nonempty,
      mode: gate,
      revision: nonempty,
      runId: optional(nonempty),
    }),
  ),
  feedback: optional(feedback),
})
const answerTarget = shape({
  questionId: nonempty,
  workId: nonempty,
  revision: nonempty,
  evidence: optional(list(detailRef)),
  application: oneOf('not_required', 'pending', 'applied'),
})
const answerFields = shape({
  intervention: optional(isTicketIntervention),
  id: nonempty,
  author: participant,
  authorization: nullable(detailRef),
  kind: oneOf('information', 'decision'),
  content: nonempty,
  createdAt: timestamp,
  targets: (value) =>
    Array.isArray(value) && value.length > 0 && value.every(answerTarget),
})
const answer: Check = (value) =>
  record(value) &&
  answerFields(value) &&
  (value.intervention === undefined ||
    (record(value.author) &&
      value.author.type === 'user' &&
      value.authorization === null &&
      Array.isArray(value.targets) &&
      value.targets.length === 1))
const message = shape({
  id: nonempty,
  ticketId: nonempty,
  sender: participant,
  content: string,
  recipients: list(participant),
  mentions: list(shape({ participant, workId: optional(nonempty) })),
  replyTo: optional(nonempty),
  createdAt: timestamp,
  context: optional(ticketContext),
  questionId: optional(nonempty),
  answers: list(answer),
})
const participants = list(
  shape({
    participant,
    worktrees: list(
      shape({ workId: nonempty, path: nonempty, revision: nonempty }),
    ),
  }),
)
const question = shape({
  id: nonempty,
  ticketId: nonempty,
  messageId: nonempty,
  context: ticketContext,
  asker: participant,
  recipient: participant,
  content: nonempty,
  blocking: boolean,
  options: optional(strings),
  defaultOption: optional(string),
  evidence: list(detailRef),
  status: oneOf('open', 'answered', 'closed'),
  answer: optional(answer),
})
const resolution = shape({
  ticketId: nonempty,
  answerIds: list(nonempty),
  summary: string,
  evidence: list(detailRef),
  reopenReason: optional(string),
  repair: nullable(
    shape({
      artifactId: nonempty,
      assignedTo: stepId,
      context: ticketContext,
      handback: boolean,
    }),
  ),
  verification: nullable(
    shape({
      context: ticketContext,
      outcome: oneOf('pending', 'passed', 'failed'),
      evidence: list(detailRef),
    }),
  ),
})
const repairPreview = shape({
  ticketId: nonempty,
  source: optional(oneOf('invocation')),
  result: resultRef,
  id: nonempty,
  affectedRuns: list(shape({ stepId, stepRunId: nonempty })),
  repair: (value) =>
    record(value) &&
    (value.kind === 'new'
      ? list(delegation)(value.delegation)
      : nonempty(value.executionId) &&
        (value.kind === 'active' ||
          (value.kind === 'blocked' && executionStatus(value.status)))),
})
const repair = shape({
  ticketId: nonempty,
  source: optional(oneOf('invocation')),
  original: resultRef,
  executionId: nonempty,
  stepRunId: nonempty,
})

function matching(check: Check, key: 'id' | 'ticketId', id: string): Check {
  return (value) => record(value) && value[key] === id && check(value)
}
const pendingApprovals = list(
  shape({ ref: resultRef, stepId, gate, canApprove: boolean, flow: flowKey }),
)
function matchesResult({
  stepRunId,
  revision,
}: {
  stepRunId: string
  revision?: string
}): Check {
  return (value) =>
    record(value) &&
    resultRef(value) &&
    value.stepRunId === stepRunId &&
    (revision === undefined || value.revision === revision)
}
const approvalShape = shape({
  result: resultRef,
  approvedAt: timestamp,
  evidence: list(detailRef),
})
function approval(value: unknown) {
  return (
    record(value) &&
    approvalShape(value) &&
    ((value.actor === 'user' && value.authorization === null) ||
      ((value.actor === 'user' || value.actor === 'assistant') &&
        detailRef(value.authorization)))
  )
}
const reviewCounts: Check = (value) =>
  record(value) &&
  typeof value.total === 'number' &&
  typeof value.remaining === 'number' &&
  natural(value.total) &&
  natural(value.remaining) &&
  value.remaining <= value.total
const reviewSummary = shape({
  byArtifact: list(
    (value) =>
      record(value) && nonempty(value.artifactId) && reviewCounts(value),
  ),
})
const resultShape = shape({
  ref: resultRef,
  branch: optional(branchDecision),
  stepId,
  gate,
  outputs: list(artifactRef),
  blockingTickets: list(nonempty),
  review: (value) => reviewCounts(value) && reviewSummary(value),
  approval: nullable(approval),
  canApprove: boolean,
  repairStarted: boolean,
  originalResult: optional(resultRef),
  delegatedReview: optional(shape({ reason: nonempty })),
})
function stepResult(input: { stepRunId: string; revision?: string }): Check {
  const same = matchesResult(input)
  return (value) =>
    record(value) &&
    same(value.ref) &&
    resultShape(value) &&
    (value.approval === null ||
      (record(value.approval) && same(value.approval.result)))
}
const reviewItem = shape({
  result: resultRef,
  artifactId: nonempty,
  itemId: nonempty,
  itemRevision: nonempty,
  path: nonempty,
  label: string,
  confirmedAt: nullable(timestamp),
  tickets: list(nonempty),
})
const comparison = shape({
  select: string,
  measure: oneOf('value', 'length'),
  operator: oneOf('eq', 'ne', 'lt', 'le', 'gt', 'ge'),
})
function passCheck(value: unknown) {
  if (!record(value) || (value.onFail !== 'fail' && value.onFail !== 'warn'))
    return false
  switch (value.kind) {
    case 'exists':
      return nonempty(value.artifact)
    case 'extension':
      return nonempty(value.check)
    case 'json':
    case 'tool':
      return (
        nonempty(value.kind === 'json' ? value.artifact : value.call) &&
        comparison(value) &&
        Object.hasOwn(value, 'value')
      )
    default:
      return false
  }
}
const checks = list(
  shape({
    check: passCheck,
    status: oneOf('pending', 'passed', 'failed', 'warning'),
    reason: optional(string),
    evidence: list(detailRef),
  }),
)

function reference({ stepRunId, revision }: ResultRef): ResultRef {
  return { stepRunId, revision }
}

function executionPreview(
  input: ExecuteRequest | ResolveDefinitionUpdateRequest,
): Check {
  const update = 'action' in input ? input : undefined
  const {
    mode = 'default',
    force = false,
    scope = { type: 'all' },
  } = 'action' in input ? {} : input
  const sameFlow = matchesFlow(input.flow)
  const type = scope.type
  const from = 'from' in scope ? scope.from : undefined
  const to = 'to' in scope ? scope.to : undefined
  const selected =
    scope.type === 'selected' ? new Set<string>(scope.stepIds) : undefined

  return (value) => {
    if (
      !record(value) ||
      !string(value.id) ||
      !value.id.trim() ||
      value.mode !== mode ||
      value.force !== force ||
      !diagnostics(value.blockers) ||
      !Array.isArray(value.steps) ||
      (!selected && value.steps.length === 0)
    )
      return false
    if (!sameFlow(value.flow)) return false
    const range = value.scope
    if (
      !record(range) ||
      !plannedScope(range) ||
      range.type !== (update ? 'update' : type) ||
      (update &&
        (range.revision !== update.revision ||
          !affectedSteps(range.affectedSteps))) ||
      range.from !== from ||
      range.to !== to
    )
      return false

    const seen = new Set<string>()
    for (const step of value.steps) {
      if (!plannedStep(step) || seen.has(step.stepId)) return false
      seen.add(step.stepId)
    }
    if (selected) {
      if (
        !selectedIds(range.stepIds) ||
        range.stepIds.length !== selected.size ||
        !range.stepIds.every((id) => selected.has(id)) ||
        !Array.isArray(value.selection)
      )
        return false
      const selection = new Set<string>()
      const plans = new Map<string, string>(
        value.steps.map((row: StepExecutionPlan) => [row.stepId, row.action]),
      )
      for (const row of value.selection) {
        if (
          !record(row) ||
          !stepId(row.stepId) ||
          selection.has(row.stepId) ||
          !oneOf('run', 'reuse', 'skipped', 'blocked')(row.action) ||
          (row.action === 'skipped') === selected.has(row.stepId) ||
          (row.action === 'run' || row.action === 'reuse'
            ? plans.get(row.stepId) !== row.action
            : plans.has(row.stepId)) ||
          !optional(string)(row.reason) ||
          !list(
            shape({
              artifactId: nonempty,
              direction: oneOf('input', 'output'),
              status: oneOf('available', 'pending', 'stale', 'missing'),
              required: boolean,
              producer: optional(stepId),
              reason: optional(string),
            }),
          )(row.artifacts)
        )
          return false
        selection.add(row.stepId)
      }
      return (
        [...selected].every((id) => selection.has(id)) &&
        [...seen].every((id) => selection.has(id))
      )
    }
    return (
      value.selection === undefined &&
      (from === undefined || seen.has(from)) &&
      (to === undefined || seen.has(to))
    )
  }
}

const summary = {
  key: key(oneOf('flow', 'stage', 'step')),
  displayName: string,
  description: optional(string),
  version: optional(string),
  readOnly: boolean,
}
const summaries = list(shape(summary))
const sites = list(
  shape({
    scope: oneOf('project', 'user'),
    id: nonempty,
    source: nonempty,
    version: nonempty,
    commit: nonempty,
    status: oneOf('installed', 'missing', 'invalid'),
    reason: optional(string),
    links: list(
      shape({
        kind: oneOf('flow', 'stage', 'step'),
        name: nonempty,
        alias: nonempty,
      }),
    ),
  }),
)
const flowSummary = shape({
  ...summary,
  key: shape({ id: nonempty, source, kind: oneOf('flow') }),
})
const flows = list(flowSummary)
const selectedFlow = nullable(
  shape({
    flow: flowSummary,
    validation: shape({ valid: boolean, diagnostics }),
  }),
)
const affectedSteps: Check = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(stepId) &&
  new Set(value).size === value.length

function fieldPath(value: unknown) {
  if (!Array.isArray(value) || !value.every(nonempty)) return false
  const [group, field, item] = value
  if (
    field === 'llm_budget' &&
    (group === 'execution' || group === 'assistant')
  )
    return value.length === 3 && (item === 'amount' || item === 'currency')
  switch (group) {
    case 'assistant':
      return value.length === 2 && field === 'permissions'
    case 'execution':
      return (
        value.length === 2 &&
        oneOf(
          'max_parallel_worktrees',
          'max_step_loops',
          'max_flow_loops',
          'branch_return_policy',
        )(field)
      )
    case 'tickets':
      return (
        value.length === 2 &&
        (field === 'max_discussion_turns' || field === 'max_repair_rounds')
      )
    case 'llm':
      return (
        (value.length === 2 && field === 'model') ||
        (value.length === 3 && field === 'connections')
      )
    case 'tools':
      return (
        (value.length === 4 && item === 'env') ||
        (value.length === 3 &&
          ['cmd', 'cwd', 'ok_returncodes', 'setup_script', 'parse'].includes(
            item,
          ))
      )
    default:
      return false
  }
}

function problemTarget(value: unknown) {
  if (!record(value)) return false
  switch (value.kind) {
    case 'definition':
      return definitionKey(value.definition)
    case 'setting':
      return (
        oneOf('user', 'project', 'session')(value.layer) &&
        fieldPath(value.path)
      )
    case 'tool':
      return nonempty(value.tool)
    case 'source':
      return (
        nonempty(value.source) &&
        nonempty(value.revision) &&
        list(stepId)(value.stepIds)
      )
    case 'connection':
      return nonempty(value.connectionId)
    default:
      return false
  }
}

const positivePosition: Check = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const problemCounts = shape({ errors: natural, warnings: natural })
const problem = shape({
  id: nonempty,
  code: nonempty,
  message: nonempty,
  severity: oneOf('error', 'warning', 'info'),
  location: optional(
    shape({
      path: nonempty,
      line: optional(positivePosition),
      column: optional(positivePosition),
    }),
  ),
  scope: shape({
    flow: optional(flowKey),
    executionId: optional(nonempty),
    stepIds: optional(list(stepId)),
  }),
  affected: nonempty,
  target: problemTarget,
  detail: optional(detailRef),
})
const remedies = list(
  oneOf(
    'open_definition',
    'open_settings',
    'check_tools',
    'trust',
    'deny',
    'reconnect',
    'select_model',
  ),
)
const document = shape({
  ...summary,
  path: string,
  revision: string,
  content: string,
})

const task = shape({
  id: string,
  read: strings,
  write: list(shape({ artifactId: string, from: oneOf('direct', 'response') })),
  arguments: record,
  type: oneOf('tool', 'llm'),
})
const invocation = shape({
  id: string,
  taskId: string,
  arguments: record,
  next: (value) => value === null || string(value) || strings(value),
})
const step = {
  tasks: list(
    (value) =>
      task(value) &&
      record(value) &&
      (value.type === 'tool'
        ? string(value.tool)
        : strings(value.assets) &&
          strings(value.skills) &&
          oneOf('text', 'markdown', 'json')(value.outputFormat)),
  ),
  taskFlow: (value: unknown) =>
    record(value) &&
    (value.runner === 'extension' ||
      (value.runner === 'builtin' && list(invocation)(value.invocations))),
}
const stepBranches: Check = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (branch, index) =>
      record(branch) &&
      stepBranch(branch) &&
      (branch.when === undefined) === (index === value.length - 1),
  )
const resolvedStep = shape({
  ...step,
  id: string,
  definition: key(oneOf('step')),
  path: string,
  displayName: string,
  parameters: record,
  inputs: list(
    shape({
      id: string,
      required: boolean,
      invalidateOnChange: boolean,
      feedbackFrom: optional(stepId),
    }),
  ),
  next: optional(stepBranches),
  outputs: strings,
  modifies: strings,
  gate: oneOf('manual', 'auto', 'unattended'),
  model: (value) => value === null || string(value),
  checks: list(
    shape({
      kind: oneOf('exists', 'json', 'tool', 'extension'),
      onFail: oneOf('fail', 'warn'),
    }),
  ),
})
const flow = shape({
  key: shape({ id: string, source }),
  displayName: string,
  stages: list(
    shape({
      id: string,
      definition: key(oneOf('stage')),
      displayName: string,
      parameters: record,
      steps: list(resolvedStep),
    }),
  ),
  dependencies: list(
    shape({
      from: string,
      to: string,
      reason: oneOf('artifact', 'stage_order', 'run_after'),
    }),
  ),
  artifacts: list(
    shape({
      id: string,
      paths: strings,
      excludes: strings,
      source: shape({ kind: oneOf('supplied', 'output') }),
      modifiers: strings,
      consumers: strings,
    }),
  ),
})
const authoredTarget: Check = (value) =>
  (string(value) && nonempty(value) && !value.includes('.')) || stepId(value)
const authoredBranch: Check = (value) =>
  authoredTarget(value) ||
  (Array.isArray(value) &&
    value.length > 0 &&
    value.every((choice, index) => {
      if (!record(choice) || !optional(nonempty)(choice.reason)) return false
      if (index === value.length - 1)
        return (
          authoredTarget(choice.otherwise) &&
          Object.keys(choice).every((key) =>
            ['otherwise', 'reason'].includes(key),
          )
        )
      return (
        nonempty(choice.when) &&
        authoredTarget(choice.step) &&
        Object.keys(choice).every((key) =>
          ['when', 'step', 'reason'].includes(key),
        )
      )
    }))
const stage = shape({
  steps: list(
    shape({
      id: string,
      step: string,
      when: optional(string),
      with: optional(record),
      gate: optional(string),
      next: optional(authoredBranch),
    }),
  ),
})
const preview = (check: Check) =>
  shape({ diagnostics, resolved: (value) => value === null || check(value) })

const settingValue: Check = (value) =>
  value === null ||
  string(value) ||
  Number.isFinite(value) ||
  list(Number.isFinite)(value)
const branchReturnPolicy = oneOf('stop', 'keep_running', 'wait', 'ask')
function settingField(value: unknown) {
  if (!record(value) || !Array.isArray(value.path) || !strings(value.path))
    return false
  const [group, key] = value.path
  let check = settingValue
  if (group === 'execution') {
    if (key === 'max_flow_loops') check = positiveSafeInteger
    if (key === 'branch_return_policy') check = branchReturnPolicy
    if (check !== settingValue && value.path.length !== 2) return false
  }
  const resolvedValue = shape({
    source: oneOf('defaults', 'user', 'project', 'session'),
    value: check,
  })
  return (
    optional(check)(value.value) &&
    optional(resolvedValue)(value.inherited) &&
    optional(resolvedValue)(value.effective)
  )
}
const provider = oneOf(
  'openai',
  'anthropic',
  'openai-compatible',
  'chatgpt',
  'claude-agent',
)
const connectionConfig = shape({
  provider,
  claude_profile: optional(oneOf('isolated', 'local')),
  models: optional(record),
  base_url: optional(string),
  credential_env: optional(string),
  stream_usage: optional(boolean),
})

const connectionFields = {
  id: (value: unknown) =>
    string(value) && value.length > 0 && !value.includes('/'),
  provider,
  method: oneOf('api_key', 'chatgpt', 'claude'),
  status: oneOf(
    'unauthenticated',
    'connecting',
    'connected',
    'reconnect_required',
    'unavailable',
  ),
  reason: optional(string),
}
const connectionShape = shape(connectionFields)

function connectionInfo(value: unknown) {
  if (!record(value) || !connectionShape(value)) return false
  // Connection status is public. Reject extra fields such as returned credentials.
  if (
    !Object.keys(value).every((field) => Object.hasOwn(connectionFields, field))
  )
    return false
  if (value.provider === 'chatgpt') return value.method === 'chatgpt'
  if (value.provider === 'claude-agent') return value.method === 'claude'
  return value.method === 'api_key'
}

function trustedSignInUrl(value: unknown) {
  if (
    !string(value) ||
    !/^https:\/\/auth\.openai\.com(?::443)?(?:[/?#]|$)/i.test(value)
  )
    return false
  if (/[\s\\]/u.test(value) || /\p{Cc}/u.test(value)) return false
  const url = URL.parse(value)
  return (
    url?.origin === 'https://auth.openai.com' && !url.username && !url.password
  )
}

function authenticationResult(value: unknown) {
  if (!record(value)) return false
  const { attemptId, signIn, ...info } = value
  if (
    attemptId !== undefined &&
    (!isAuthenticationAttempt(attemptId) || info.method === 'api_key')
  )
    return false
  if (!Object.hasOwn(value, 'signIn')) return connectionInfo(info)
  return (
    connectionInfo(info) &&
    info.provider === 'chatgpt' &&
    info.status === 'connecting' &&
    record(signIn) &&
    Object.keys(signIn).every(
      (field) => field === 'url' || field === 'instructions',
    ) &&
    trustedSignInUrl(signIn.url) &&
    (signIn.instructions === undefined ||
      (string(signIn.instructions) &&
        !/\p{Cc}/u.test(signIn.instructions.replace(/[\r\n\t]/g, ''))))
  )
}

function settingsView(layer: string): Check {
  return (value) =>
    record(value) &&
    value.layer === layer &&
    string(value.revision) &&
    list(settingField)(value.fields) &&
    (layer !== 'user' ||
      (record(value.connections) &&
        Object.values(value.connections).every(connectionConfig)))
}
const settingsValidation = {
  diagnostics: list(settingDiagnostic),
  staleExecutions: list(shape({ executionId: string, changed: list(strings) })),
}

function access(value: unknown) {
  return value === 'manager' || value === 'read_only'
}

const projectInfo = shape({ id: nonempty, name: nonempty, path: nonempty })
const projectSession = shape({ id: nonempty, startedAt: timestamp })
const helloFields = shape({
  info: shape({ id: nonempty, access }),
  project: projectInfo,
  session: projectSession,
  token: nonempty,
})
function isHello(value: unknown): value is Hello {
  return helloFields(value)
}

function isSnapshot(value: unknown, hello: Hello): value is ProjectSnapshot {
  return (
    record(value) &&
    natural(value.revision) &&
    record(value.project) &&
    projectInfo(value.project) &&
    value.project.id === hello.project.id &&
    value.project.path === hello.project.path &&
    record(value.session) &&
    projectSession(value.session) &&
    value.session.id === hello.session.id &&
    value.session.startedAt === hello.session.startedAt &&
    access(value.access) &&
    selectedFlow(value.selectedFlow) &&
    boolean(value.hasExecutionHistory) &&
    (value.execution === null ||
      (value.hasExecutionHistory === true &&
        executionState(value.execution))) &&
    pendingTickets(value.pendingTickets) &&
    pendingApprovals(value.pendingApprovals) &&
    snapshotTools(value.tools) &&
    usageSummary(value.usage) &&
    nonempty(value.assistantSessionId) &&
    problemCounts(value.problems)
  )
}

const codes = new Set<ApiErrorCode>([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'CONFLICT',
  'BLOCKED',
  'UNAVAILABLE',
  'INTERNAL_ERROR',
])

class SessionMismatch extends ApiError {}
class ClientDetached extends ApiError {}

async function request(socket: string, path: string, init: RequestInit) {
  const response = await Bun.fetch(`http://localhost/${path}`, {
    ...init,
    unix: socket,
    redirect: 'error',
    timeout: path !== 'events',
  }).catch(() => {
    init.signal?.throwIfAborted()
    throw unavailable()
  })
  if (response.ok) return response
  const error: unknown = await response.json().catch(() => null)
  init.signal?.throwIfAborted()
  const details = errorDetails(record(error) ? error.details : undefined)
  if (
    path === 'close' &&
    init.method === 'POST' &&
    response.status === 401 &&
    record(error) &&
    error.code === 'PERMISSION_DENIED' &&
    error.message === 'Client disconnected'
  )
    throw new ClientDetached('PERMISSION_DENIED', error.message, details)
  if (path === 'events' && response.status === 409) {
    throw new SessionMismatch(
      'CONFLICT',
      record(error) && typeof error.message === 'string'
        ? error.message
        : 'Project session ended.',
      details,
    )
  }
  if (
    record(error) &&
    codes.has(error.code as ApiErrorCode) &&
    typeof error.message === 'string'
  ) {
    throw new ApiError(error.code as ApiErrorCode, error.message, details)
  }
  throw unavailable()
}

async function* messages(response: Response): AsyncGenerator<unknown> {
  if (!response.body) throw unavailable()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let data: string[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      const lines = (pending + decoder.decode(value, { stream: true })).split(
        '\n',
      )
      pending = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (line.startsWith('data:')) data.push(line.slice(5))
        if (!line && data.length) {
          yield JSON.parse(data.join('\n'))
          data = []
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function open(socket: string, signal: AbortSignal, sessionId?: string) {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 5000)
  try {
    return await handshake(
      socket,
      AbortSignal.any([signal, timeout.signal]),
      sessionId,
    )
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw unavailable()
  } finally {
    clearTimeout(timer)
  }
}

async function handshake(
  socket: string,
  signal: AbortSignal,
  sessionId?: string,
) {
  const response = await request(socket, 'events', {
    signal,
    headers: sessionId === undefined ? {} : { 'x-q3-session': sessionId },
  })
  if (
    response.status !== 200 ||
    response.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase() !== 'text/event-stream'
  ) {
    await response.body?.cancel()
    throw unavailable()
  }
  const stream = messages(response)
  const { value } = await stream.next()
  if (!isHello(value)) {
    await stream.return(undefined)
    throw unavailable()
  }
  return { hello: value, stream, pending: new AbortController() }
}

function isUpdate(value: unknown): value is ProjectUpdate {
  if (!record(value) || !natural(value.revision)) return false
  switch (value.type) {
    case 'session.ended':
      return nonempty(value.sessionId)
    case 'project.changed':
      return (
        Array.isArray(value.areas) &&
        value.areas.every(
          oneOf(
            'project',
            'workflow',
            'execution',
            'tickets',
            'review',
            'artifacts',
            'tools',
            'settings',
            'connections',
            'usage',
            'assistant',
            'assistant_selection',
          ),
        )
      )
    case 'tools.log_available':
      return nonempty(value.toolCallId)
    case 'problems.updated':
      return problem(value.problem) && problemCounts(value.counts)
    case 'problems.cleared':
      return nonempty(value.id) && problemCounts(value.counts)
    case 'assistant.updated':
      return assistantTurn(value.turn)
    case 'assistant.decision':
      return (
        detailRef(value.target) &&
        value.actor === 'assistant' &&
        nonempty(value.executionId) &&
        (value.decision === 'approve' || value.decision === 'answer')
      )
    case 'assistant.operation':
    case 'assistant.delta':
      return (
        nonempty(value.sessionId) &&
        nonempty(value.turnId) &&
        nonempty(value.messageId) &&
        (value.type === 'assistant.operation'
          ? assistantOperation(value.operation)
          : natural(value.offset) && string(value.text))
      )
    default:
      return false
  }
}

export async function connectProject(socket: string): Promise<Client> {
  const lifetime = new AbortController()
  let connection = await open(socket, lifetime.signal)
  const { project, session } = connection.hello
  let state: ConnectionState = 'connected'
  let explicitlyClosed = false
  let revision = 0
  let summaryRevision = 0
  let refresh: Promise<ProjectSnapshot> | undefined
  const listeners = new Set<(event: ClientEvent) => void>()
  const buffered: ClientEvent[] = []

  // Invoke listeners in order without waiting for asynchronous subscribers.
  // Subscriber failures must never enter the stream recovery path.
  async function deliver(
    listener: (event: ClientEvent) => void,
    event: ClientEvent,
  ) {
    // A listener can close the client during either live or buffered replay.
    if (explicitlyClosed) return
    try {
      await listener(event)
    } catch {
      // Keep the subscription active for subsequent events.
    }
  }

  function emit(event: ClientEvent) {
    if (explicitlyClosed) return
    if (!listeners.size) buffered.push(event)
    for (const listener of listeners) void deliver(listener, event)
  }

  function change(next: ConnectionState) {
    state = next
    emit({ type: 'connection.changed', state })
  }

  function ended(position = revision + 1) {
    if (explicitlyClosed || lifetime.signal.aborted) return
    connection.pending.abort(unavailable())
    lifetime.abort()
    emit({ type: 'session.ended', sessionId: session.id, revision: position })
    change('disconnected')
  }

  async function monitor() {
    while (!lifetime.signal.aborted) {
      let streamRevision = -1
      try {
        for await (const event of connection.stream) {
          if (lifetime.signal.aborted) return
          // Explicit close disables commands immediately, but must not cancel
          // the SSE reader before POST /close can reach the attached peer.
          if (explicitlyClosed) continue
          if (!isUpdate(event)) throw unavailable()
          if (event.type === 'session.ended') {
            if (event.sessionId === session.id) return ended(event.revision)
            continue
          }
          // A snapshot covers summaries, never detail updates on this stream.
          if (event.revision <= streamRevision) continue
          streamRevision = event.revision
          revision = Math.max(revision, event.revision)
          if (
            event.type === 'project.changed' ||
            event.type === 'problems.updated' ||
            event.type === 'problems.cleared'
          )
            summaryRevision = Math.max(summaryRevision, event.revision)
          emit(event)
        }
      } catch {
        // An interrupted or malformed stream requires a fresh handshake.
      }
      if (state === 'disconnected' || lifetime.signal.aborted) return
      connection.pending.abort(unavailable())
      refresh = undefined
      change('reconnecting')
      let delay = 100
      while (!lifetime.signal.aborted) {
        await Bun.sleep(delay)
        if (lifetime.signal.aborted) return
        try {
          const next = await open(socket, lifetime.signal, session.id)
          if (lifetime.signal.aborted) return
          if (
            next.hello.session.id !== session.id ||
            next.hello.project.id !== project.id ||
            next.hello.project.path !== project.path ||
            next.hello.session.startedAt !== session.startedAt
          )
            return ended()
          connection = next
          // Re-establish the summary floor before announcing recovered access.
          // The new stream buffers detail events while this request is in flight.
          try {
            await readSnapshot(
              next,
              AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]),
            )
          } catch (error) {
            await next.stream.return(undefined)
            throw error
          }
          if (lifetime.signal.aborted) return
          change('connected')
          break
        } catch (error) {
          if (error instanceof SessionMismatch) return ended()
          delay = Math.min(2000, delay * 2)
        }
      }
    }
  }

  function headers() {
    if (state !== 'connected' || lifetime.signal.aborted) throw unavailable()
    return { authorization: `Bearer ${connection.hello.token}` }
  }

  async function readSnapshot(
    current: typeof connection,
    signal: AbortSignal,
  ): Promise<ProjectSnapshot> {
    // Coalesce changes during a read. A second event is not required to wake us.
    for (;;) {
      signal.throwIfAborted()
      const required = summaryRevision
      const response = await request(socket, 'snapshot', {
        headers: { authorization: `Bearer ${current.hello.token}` },
        signal,
      })
      const value: unknown = await response.json().catch(() => {
        signal.throwIfAborted()
        throw unavailable()
      })
      signal.throwIfAborted()
      if (
        current !== connection ||
        response.status !== 200 ||
        !isSnapshot(value, current.hello) ||
        value.revision < required
      )
        throw unavailable()
      if (value.revision < summaryRevision) continue
      current.hello.info.access = value.access
      summaryRevision = value.revision
      revision = Math.max(revision, value.revision)
      return value
    }
  }

  async function getSnapshot(options?: RequestOptions) {
    options?.signal?.throwIfAborted()
    if (state !== 'connected' || lifetime.signal.aborted) throw unavailable()
    const current = connection
    const signal = current.pending.signal
    if (options?.signal)
      return readSnapshot(current, AbortSignal.any([signal, options.signal]))
    refresh ??= readSnapshot(current, signal).finally(() => {
      if (current === connection) refresh = undefined
    })
    return refresh
  }

  async function post(path: string, body?: EndSessionRequest) {
    const response = await request(socket, path, {
      method: 'POST',
      headers: { ...headers(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status !== 204) throw unavailable()
  }

  async function call<Path extends keyof Routes>(
    path: Path,
    method: 'GET' | 'POST',
    input: WireInput<Path>,
    check: Check | null,
    options?: RequestOptions,
  ): Promise<Awaited<ReturnType<Routes[Path]>>> {
    const current = connection
    const signal = options?.signal
      ? AbortSignal.any([current.pending.signal, options.signal])
      : current.pending.signal
    signal?.throwIfAborted()
    const json = JSON.stringify(input)
    const response = await (method === 'GET'
      ? request(
          socket,
          json === undefined
            ? path
            : `${path}?input=${encodeURIComponent(json)}`,
          { headers: headers(), signal },
        )
      : request(socket, path, {
          method,
          headers: { ...headers(), 'content-type': 'application/json' },
          body: json,
          signal,
        }))
    let value: unknown
    if (check) {
      if (response.status !== 200) throw unavailable()
      value = await response.json().catch(() => {
        signal?.throwIfAborted()
        throw unavailable()
      })
      if (!check(value)) throw unavailable()
    } else if (response.status !== 204) throw unavailable()
    signal?.throwIfAborted()
    if (current !== connection || state !== 'connected') throw unavailable()
    return value as Awaited<ReturnType<Routes[Path]>>
  }

  void monitor()
  return {
    problems: {
      list(input, options) {
        const { flow, executionId, severity } = input ?? {}
        const sameFlow = flow && matchesFlow(flow)
        return call(
          'problems/list',
          'GET',
          input,
          page(
            (value) =>
              record(value) &&
              problem(value) &&
              record(value.scope) &&
              (!sameFlow || sameFlow(value.scope.flow)) &&
              (executionId === undefined ||
                value.scope.executionId === executionId) &&
              (severity === undefined || value.severity === severity),
          ),
          options,
        )
      },
      get: (id, options) =>
        call(
          'problems/get',
          'GET',
          id,
          (value) =>
            record(value) &&
            value.id === id &&
            problem(value) &&
            remedies(value.actions),
          options,
        ),
    },
    assistant: {
      getSession: (options) =>
        call(
          'assistant/getSession',
          'GET',
          undefined,
          assistantSession,
          options,
        ),
      listSessions: (input, options) =>
        call(
          'assistant/listSessions',
          'GET',
          input,
          page((value) => assistantSession(value) && assistantSummary(value)),
          options,
        ),
      listMessages: (sessionId, input, options) =>
        call(
          'assistant/listMessages',
          'GET',
          { sessionId, page: input },
          page(
            (value) =>
              record(value) &&
              value.sessionId === sessionId &&
              assistantMessage(value),
          ),
          options,
        ),
      newSession: () =>
        call('assistant/newSession', 'POST', null, assistantSession),
      switchSession: (sessionId) =>
        call(
          'assistant/switchSession',
          'POST',
          sessionId,
          (value) =>
            record(value) && value.id === sessionId && assistantSession(value),
        ),
      setModel: (model) =>
        call(
          'assistant/setModel',
          'POST',
          model,
          (value) =>
            record(value) &&
            assistantSession(value) &&
            value.modelOverride === model,
        ),
      getReasoning: (sessionId, options) =>
        call(
          'assistant/getReasoning',
          'GET',
          sessionId,
          (value) => {
            if (!record(value) || value.sessionId !== sessionId) return false
            const { model, variants, variant, notice } = value
            return (
              Array.isArray(variants) &&
              variants.every(isReasoningVariant) &&
              variants.length === new Set(variants).size &&
              (notice === undefined ||
                (model !== null && variant === null && nonempty(notice))) &&
              (model === null
                ? variants.length === 0 && variant === null
                : isAssistantModelRef(model) &&
                  (variant === null || isReasoningVariant(variant)))
            )
          },
          options,
        ),
      setReasoning: (input) =>
        call('assistant/setReasoning', 'POST', input, null),
      cachedModels: (id, options) =>
        call(
          'assistant/cachedModels',
          'GET',
          id,
          (value) =>
            Array.isArray(value) &&
            new Set(value).size === value.length &&
            value.every(
              (ref) => isAssistantModelRef(ref) && ref.startsWith(`${id}/`),
            ),
          options,
        ),
      getDraft: (options) =>
        call('assistant/getDraft', 'GET', undefined, string, options),
      saveDraft: (text, sessionId) =>
        call(
          'assistant/saveDraft',
          'POST',
          sessionId === undefined ? text : { text, sessionId },
          null,
        ),
      send: (request) =>
        call(
          'assistant/send',
          'POST',
          request,
          (value) =>
            record(value) &&
            assistantTurn(value) &&
            value.sessionId === request.sessionId,
        ),
      stop: (turnId) => call('assistant/stop', 'POST', turnId, null),
      getConfirmationDiff: (confirmationId, options) =>
        call(
          'assistant/getConfirmationDiff',
          'GET',
          confirmationId,
          assistantConfirmationDiff,
          options,
        ),
      confirm: (confirmationId, decision, message) =>
        call(
          'assistant/confirm',
          'POST',
          { confirmationId, decision, message },
          null,
        ),
      getOperationOutput: (operationId, range, options) =>
        call(
          'assistant/getOperationOutput',
          'GET',
          { operationId, ...range },
          assistantOutput(range),
          options,
        ),
      getOperationDiff: (operationId, options) =>
        call(
          'assistant/getOperationDiff',
          'GET',
          operationId,
          assistantConfirmationDiff,
          options,
        ),
      listPermissionRules: (options) =>
        call(
          'assistant/listPermissionRules',
          'GET',
          undefined,
          assistantPermissionRules,
          options,
        ),
      removePermissionRule: (id) =>
        call('assistant/removePermissionRule', 'POST', id, null),
    },
    usage: {
      getSummary: (options) =>
        call('usage/getSummary', 'GET', undefined, usageSummary, options),
      getBreakdown: (scope, options) =>
        call('usage/getBreakdown', 'GET', scope, breakdown, options),
      listCalls: (filter, options) =>
        call(
          'usage/listCalls',
          'GET',
          filter,
          usagePage(filter, session.id),
          options,
        ),
      getBudget: (scope, options) =>
        call(
          'usage/getBudget',
          'GET',
          scope,
          nullable(budgetFor(scope, session.id)),
          options,
        ),
      increaseBudget({ executionId, ticketId, revision, newLimit }) {
        const matches = budgetFor(
          { owner: 'execution', executionId },
          session.id,
        )
        return call(
          'usage/increaseBudget',
          'POST',
          { executionId, ticketId, revision, newLimit },
          (value) =>
            record(value) &&
            matches(value) &&
            record(value.limit) &&
            value.limit.amount === newLimit &&
            (!value.held || value.ticketId === ticketId),
        )
      },
      getQuota: (id, options) =>
        call('usage/getQuota', 'GET', id, quota, options),
    },
    artifacts: {
      listManualEdits: (input, options) =>
        call(
          'artifacts/listManualEdits',
          'GET',
          input === undefined
            ? undefined
            : { cursor: input.cursor, limit: input.limit },
          manualEditPage,
          options,
        ),
      confirmManualEdit(input) {
        const { id, revision, action } = input
        const decision =
          action === 'commit' || action === 'import' || action === 'move'
            ? { id, revision, action, paths: input.paths }
            : { id, revision, action }
        return call(
          'artifacts/confirmManualEdit',
          'POST',
          decision,
          list(artifactRef),
        )
      },
      getRevision: (input, options) =>
        call(
          'artifacts/getRevision',
          'GET',
          input,
          artifactRevision(input),
          options,
        ),
      listRevisions: (input, options) =>
        call(
          'artifacts/listRevisions',
          'GET',
          input,
          page(artifactRevision(input)),
          options,
        ),
      getFileContent: (input, options) =>
        call('artifacts/getFileContent', 'GET', input, fileContent, options),
      getDiff: (input, options) =>
        call('artifacts/getDiff', 'GET', input, page(fileDiff), options),
      getOutputView: (input, options) =>
        call('artifacts/getOutputView', 'GET', input, outputView, options),
    },
    tickets: {
      createFeedback: (input) =>
        call('tickets/createFeedback', 'POST', input, ticket),
      decideFeedback: (input) =>
        call(
          'tickets/decideFeedback',
          'POST',
          input,
          matching(ticket, 'id', input.ticketId),
        ),
      listTickets(input, options) {
        const { status, needsUserReply } = input
        return call(
          'tickets/listTickets',
          'GET',
          input,
          page(
            (value) =>
              record(value) &&
              ticketSummary(value) &&
              (status === undefined || value.status === status) &&
              (needsUserReply === undefined ||
                value.needsUserReply === needsUserReply),
          ),
          options,
        )
      },
      getTicket: (id, options) =>
        call(
          'tickets/getTicket',
          'GET',
          id,
          matching(ticket, 'id', id),
          options,
        ),
      listMessages: (input, options) =>
        call(
          'tickets/listMessages',
          'GET',
          input,
          page(
            input.ticketId === undefined
              ? message
              : matching(message, 'ticketId', input.ticketId),
          ),
          options,
        ),
      sendMessage: (input) =>
        call(
          'tickets/sendMessage',
          'POST',
          input,
          matching(message, 'ticketId', input.ticketId),
        ),
      listParticipants: (id, options) =>
        call('tickets/listParticipants', 'GET', id, participants, options),
      getQuestion: (id, options) =>
        call(
          'tickets/getQuestion',
          'GET',
          id,
          matching(question, 'id', id),
          options,
        ),
      submitAnswer(input) {
        const expected = new Map(
          input.questions.map(
            ({ questionId, workId, revision }) =>
              [questionId, { workId, revision }] as const,
          ),
        )
        return call('tickets/submitAnswer', 'POST', input, (value) => {
          if (!record(value) || !answer(value) || !Array.isArray(value.targets))
            return false
          const requested = input.intervention
          const received = value.intervention
          if (received !== undefined) {
            if (!isTicketIntervention(received)) return false
            if (received.kind === 'extend') {
              if (
                requested?.kind !== 'extend' ||
                received.attempts !== requested.attempts
              )
                return false
            } else if (
              requested?.kind !== 'verify' ||
              received.commit !== requested.commit
            )
              return false
          } else if (requested !== undefined) return false
          for (const target of value.targets) {
            const context = expected.get(target.questionId)
            if (
              !context ||
              context.workId !== target.workId ||
              context.revision !== target.revision
            )
              return false
            expected.delete(target.questionId)
          }
          return expected.size === 0
        })
      },
      getResolution: (id, options) =>
        call(
          'tickets/getResolution',
          'GET',
          id,
          nullable(matching(resolution, 'ticketId', id)),
          options,
        ),
    },
    review: {
      previewRepair: (id, options) =>
        call(
          'review/previewRepair',
          'GET',
          id,
          matching(repairPreview, 'ticketId', id),
          options,
        ),
      confirmRepair: ({ previewId, affectedRuns }) =>
        call(
          'review/confirmRepair',
          'POST',
          { previewId, affectedRuns },
          repair,
        ),
      getResult: (input, options) =>
        call('review/getResult', 'GET', input, stepResult(input), options),
      getChecks: (input, options) =>
        call('review/getChecks', 'GET', reference(input), checks, options),
      getReviewItems(input, options) {
        const { result, artifactId, pendingOnly } = input
        const same = matchesResult(result)
        return call(
          'review/getReviewItems',
          'GET',
          { ...input, result: reference(result) },
          page(
            (value) =>
              record(value) &&
              reviewItem(value) &&
              same(value.result) &&
              (artifactId === undefined || value.artifactId === artifactId) &&
              (!pendingOnly || value.confirmedAt === null),
          ),
          options,
        )
      },
      confirmItem({ result, artifactId, itemId, itemRevision }) {
        const same = matchesResult(result)
        return call(
          'review/confirmItem',
          'POST',
          { result: reference(result), artifactId, itemId, itemRevision },
          (value) =>
            record(value) &&
            reviewItem(value) &&
            same(value.result) &&
            value.artifactId === artifactId &&
            value.itemId === itemId &&
            value.itemRevision === itemRevision &&
            value.confirmedAt !== null,
        )
      },
      confirmAll: (input) =>
        call('review/confirmAll', 'POST', reference(input), stepResult(input)),
      approve(input) {
        const same = matchesResult(input)
        return call(
          'review/approve',
          'POST',
          reference(input),
          (value) => record(value) && approval(value) && same(value.result),
        )
      },
    },
    tools: {
      check: () => call('tools/check', 'POST', null, list(toolCheck)),
      listCalls: (options) =>
        call('tools/listCalls', 'GET', undefined, list(toolCall), options),
      listHistory: (input, options) =>
        call('tools/listHistory', 'GET', input, page(toolCall), options),
      getCall: (id, options) =>
        call('tools/getCall', 'GET', id, callDetails(id), options),
      readLog: (id, read, options) =>
        call('tools/readLog', 'GET', { id, read }, logChunk, options),
      interrupt: (id) => call('tools/interrupt', 'POST', id, callDetails(id)),
      retry: (id) =>
        call(
          'tools/retry',
          'POST',
          id,
          (value) => toolCall(value) && value.retryOf === id,
        ),
    },
    workspace: {
      trustExternalSource: (source, revision) =>
        call(
          'workspace/trustExternalSource',
          'POST',
          { source, revision },
          null,
        ),
      denyExternalSource: (source, revision) =>
        call(
          'workspace/denyExternalSource',
          'POST',
          { source, revision },
          null,
        ),
    },
    execution: {
      getStepWebAccess: (input, options) =>
        call(
          'execution/getStepWebAccess',
          'GET',
          input,
          (value) =>
            record(value) &&
            Object.keys(value).length === 4 &&
            nonempty(value.executionId) &&
            value.executionId === input.executionId &&
            stepId(value.stepId) &&
            value.stepId === input.stepId &&
            oneOf(
              'offline',
              'confirmation-required',
              'allowed',
            )(value.status) &&
            boolean(value.editable) &&
            (!value.editable || value.status === 'confirmation-required'),
          options,
        ),
      decideStepWebAccess: (input) =>
        call('execution/decideStepWebAccess', 'POST', input, null),
      getStepModel: (input, options) =>
        call(
          'execution/getStepModel',
          'GET',
          input,
          (value) =>
            record(value) &&
            Object.keys(value).length === 5 &&
            value.executionId === input.executionId &&
            stepId(value.stepId) &&
            value.stepId === input.stepId &&
            (value.capturedModel === null || string(value.capturedModel)) &&
            (value.selection === null ||
              (record(value.selection) &&
                Object.keys(value.selection).length === 2 &&
                isAssistantModelRef(value.selection.model) &&
                (value.selection.variant === null ||
                  isReasoningVariant(value.selection.variant)))) &&
            boolean(value.editable),
          options,
        ),
      getStepModelVariants: (input, options) =>
        call(
          'execution/getStepModelVariants',
          'GET',
          input,
          (value) =>
            Array.isArray(value) &&
            value.every(isReasoningVariant) &&
            new Set(value).size === value.length,
          options,
        ),
      setStepModel: (input) =>
        call('execution/setStepModel', 'POST', input, null),
      getSelection: (input, options) =>
        call(
          'execution/getSelection',
          'GET',
          input,
          (value) =>
            value === null ||
            (record(value) &&
              matchesFlow(input)(value.flow) &&
              selectedIds(value.stepIds)),
          options,
        ),
      saveSelection: (input) =>
        call('execution/saveSelection', 'POST', input, null),
      getDefinitionUpdate: (input, options) =>
        call(
          'execution/getDefinitionUpdate',
          'GET',
          input,
          nullable(
            shape({
              flow: matchesFlow(input),
              revision: nonempty,
              affectedSteps,
            }),
          ),
          options,
        ),
      resolveDefinitionUpdate: (input) =>
        call(
          'execution/resolveDefinitionUpdate',
          'POST',
          input,
          input.action === 'later'
            ? (value) => value === null
            : executionPreview(input),
        ),
      preview: (input, options) =>
        call(
          'execution/preview',
          'POST',
          input,
          executionPreview(input),
          options,
        ),
      execute: (input) =>
        call('execution/execute', 'POST', input, executeResult),
      pause: (id) => call('execution/pause', 'POST', id, null),
      resume: (id) => call('execution/resume', 'POST', id, null),
      getState: (id, options) =>
        call(
          'execution/getState',
          'GET',
          id,
          (value) => executionState(value) && value.execution.id === id,
          options,
        ),
      getResolvedFlow: (id, options) =>
        call('execution/getResolvedFlow', 'GET', id, flow, options),
      getStepRun: (id, options) =>
        call(
          'execution/getStepRun',
          'GET',
          id,
          (value) => stepRun(value) && value.id === id,
          options,
        ),
      listExecutions(input, options) {
        const sameFlow = matchesFlow(input.flow)
        return call(
          'execution/listExecutions',
          'GET',
          input,
          page((value) => executionSummary(value) && sameFlow(value.flow)),
          options,
        )
      },
      listStepRuns(input, options) {
        const { executionId, stepId } = input
        return call(
          'execution/listStepRuns',
          'GET',
          input,
          page(
            (value) =>
              stepRun(value) &&
              value.executionId === executionId &&
              (stepId === undefined || value.stepId === stepId),
          ),
          options,
        )
      },
      listInvocations(input, options) {
        const { stepRunId } = input
        return call(
          'execution/listInvocations',
          'GET',
          input,
          page(
            (value) =>
              record(value) &&
              value.stepRunId === stepRunId &&
              taskInvocation(value),
          ),
          options,
        )
      },
      listActivities(input, options) {
        const { executionId } = input
        return call(
          'execution/listActivities',
          'GET',
          input,
          page(
            (value) =>
              record(value) &&
              value.executionId === executionId &&
              activity(value),
          ),
          options,
        )
      },
    },
    workflow: {
      listSites: (options) =>
        call('workflow/listSites', 'GET', undefined, sites, options),
      changeSite: (change) => call('workflow/changeSite', 'POST', change, null),
      listFlows: (options) =>
        call('workflow/listFlows', 'GET', undefined, flows, options),
      listDefinitions: (kind, options) =>
        call('workflow/listDefinitions', 'GET', kind, summaries, options),
      selectFlow: (key) => call('workflow/selectFlow', 'POST', key, null),
      resolveFlow: (key, options) =>
        call('workflow/resolveFlow', 'GET', key, flow, options),
      getDefinitionTemplate: (kind, options) =>
        call('workflow/getDefinitionTemplate', 'GET', kind, string, options),
      getDefinition: (key, options) =>
        call('workflow/getDefinition', 'GET', key, document, options),
      listCompanions: (key, options) =>
        call('workflow/listCompanions', 'GET', key, companionPaths, options),
      getCompanion: (ref, options) =>
        call(
          'workflow/getCompanion',
          'GET',
          ref,
          companionDocument(ref),
          options,
        ),
      saveCompanion: (input) =>
        call(
          'workflow/saveCompanion',
          'POST',
          input,
          companionDocument(input, input.content),
        ),
      deleteCompanion: (input) =>
        call('workflow/deleteCompanion', 'POST', input, null),
      createDefinition: (input) =>
        call('workflow/createDefinition', 'POST', input, document),
      saveDefinition: (input) =>
        call('workflow/saveDefinition', 'POST', input, document),
      duplicateDefinition: (input) =>
        call('workflow/duplicateDefinition', 'POST', input, document),
      deleteDefinition: (key) =>
        call('workflow/deleteDefinition', 'POST', key, null),
      validateDefinition: (draft, options) =>
        call(
          'workflow/validateDefinition',
          'POST',
          draft,
          shape({ valid: boolean, diagnostics }),
          options,
        ),
      previewStage: (input, options) =>
        call('workflow/previewStage', 'POST', input, preview(stage), options),
      previewStep: (input, options) =>
        call(
          'workflow/previewStep',
          'POST',
          input,
          preview(shape(step)),
          options,
        ),
      previewFlow: (input, options) =>
        call('workflow/previewFlow', 'POST', input, preview(flow), options),
      getDefinitionDependents: (key, options) =>
        call(
          'workflow/getDefinitionDependents',
          'GET',
          key,
          summaries,
          options,
        ),
    },
    connections: {
      retryRequest: (requestId) =>
        call('connections/retryRequest', 'POST', requestId, null),
      list: (options) =>
        call(
          'connections/list',
          'GET',
          undefined,
          list(connectionInfo),
          options,
        ),
      listModels(connectionId, options) {
        const prefix = `${connectionId}/`
        return call(
          'connections/listModels',
          'GET',
          connectionId,
          list(
            (model) =>
              string(model) &&
              model.startsWith(prefix) &&
              model.length > prefix.length,
          ),
          options,
        )
      },
      async authenticate(input) {
        const { connectionId, method } = input
        const body =
          input.method === 'api_key'
            ? { connectionId, method: input.method, apiKey: input.apiKey }
            : ({
                connectionId,
                method: input.method,
                variant: input.variant,
              } as typeof input)
        try {
          const result = await call(
            'connections/authenticate',
            'POST',
            body,
            authenticationResult,
          )
          if (
            result.id !== connectionId ||
            result.method !== method ||
            (method !== 'api_key' &&
              input.variant &&
              result.status === 'connecting' &&
              !result.attemptId) ||
            (input.method === 'api_key' &&
              input.apiKey &&
              (result.reason?.includes(input.apiKey) ||
                result.id.includes(input.apiKey)))
          )
            throw unavailable()
          return result
        } catch (error) {
          if (method === 'api_key' && error instanceof ApiError) {
            throw new ApiError(error.code, 'Connection authentication failed.')
          }
          throw error
        }
      },
      reconnect: (connectionId, attemptId) =>
        call(
          'connections/reconnect',
          'POST',
          attemptId === undefined ? connectionId : { connectionId, attemptId },
          (value) =>
            authenticationResult(value) &&
            record(value) &&
            (attemptId === undefined || value.attemptId === attemptId) &&
            value.id === connectionId,
        ),
      cancelAuthentication: (connectionId, attemptId) =>
        call(
          'connections/cancelAuthentication',
          'POST',
          attemptId === undefined ? connectionId : { connectionId, attemptId },
          null,
        ),
    },
    settings: {
      get: (layer, options) =>
        call('settings/get', 'GET', layer, settingsView(layer), options),
      validate: (input, options) =>
        call(
          'settings/validate',
          'POST',
          input,
          shape(settingsValidation),
          options,
        ),
      apply: (input) =>
        call(
          'settings/apply',
          'POST',
          input,
          shape({ ...settingsValidation, settings: settingsView(input.layer) }),
        ),
    },
    get info() {
      return connection.hello.info
    },
    get connectionState() {
      return state
    },
    project: {
      info: project,
      session,
      async endSession(input) {
        await post('end-session', input)
        ended()
      },
    },
    getSnapshot,
    subscribe(listener) {
      if (explicitlyClosed) return () => {}
      listeners.add(listener)
      for (const event of buffered.splice(0)) void deliver(listener, event)
      return () => listeners.delete(listener)
    },
    async close() {
      if (lifetime.signal.aborted || state === 'disconnected') return
      explicitlyClosed = true
      const closing = state === 'connected' ? post('close') : undefined
      state = 'disconnected'
      listeners.clear()
      buffered.length = 0
      connection.pending.abort(unavailable())
      try {
        if (closing) await closing
      } catch (error) {
        if (!(error instanceof ClientDetached)) throw error
      } finally {
        lifetime.abort()
      }
    },
  }
}
