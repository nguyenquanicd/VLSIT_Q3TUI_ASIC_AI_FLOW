import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type { BudgetScope, CallFilter, UsageApi } from '../../api/usage'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid usage request.')
}

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid()
  return value as Record<string, unknown>
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    invalid()
  return value
}

function scope(value: unknown) {
  if (value === 'session' || value === 'project') return value
  return invalid()
}

function flowKey(value: unknown): FlowKey {
  const flow = fields(value, 'id', 'kind', 'source')
  if (flow.kind !== undefined && flow.kind !== 'flow') invalid()
  const { kind, siteId } = fields(flow.source, 'kind', 'siteId')
  if (kind === 'site')
    return { id: id(flow.id), source: { kind, siteId: id(siteId) } }
  if ((kind === 'user' || kind === 'project') && siteId === undefined)
    return { id: id(flow.id), source: { kind } }
  return invalid()
}

function group(value: unknown): NonNullable<CallFilter['group']> {
  const { owner, flow, stepId } = fields(value, 'owner', 'flow', 'stepId')
  if (owner === 'assistant' && flow === undefined && stepId === undefined)
    return { owner }
  if (
    owner !== 'step' ||
    typeof stepId !== 'string' ||
    !/^[^.\s\0]+\.[^.\s\0]+$/.test(stepId)
  )
    invalid()
  return { owner, flow: flowKey(flow), stepId: stepId as `${string}.${string}` }
}

function filter(value: unknown): CallFilter {
  const r = fields(
    value,
    'scope',
    'group',
    'executionId',
    'connectionId',
    'modelId',
    'cursor',
    'limit',
  )
  const result: CallFilter = { scope: scope(r.scope) }
  if (r.group !== undefined) result.group = group(r.group)
  for (const key of [
    'executionId',
    'connectionId',
    'modelId',
    'cursor',
  ] as const) {
    if (r[key] !== undefined) result[key] = id(r[key])
  }
  if (r.limit !== undefined) {
    if (
      typeof r.limit !== 'number' ||
      !Number.isSafeInteger(r.limit) ||
      r.limit < 1 ||
      r.limit > 500
    )
      invalid()
    result.limit = r.limit
  }
  return result
}

function budgetScope(value: unknown): BudgetScope {
  const { owner, executionId } = fields(value, 'owner', 'executionId')
  if (owner === 'assistant' && executionId === undefined) return { owner }
  if (owner === 'execution') return { owner, executionId: id(executionId) }
  return invalid()
}

export async function usageRequest(
  route: string,
  input: unknown,
  api: UsageApi,
): Promise<unknown> {
  switch (route) {
    case 'GET /usage/getSummary':
      if (input !== undefined) invalid()
      return api.getSummary()
    case 'GET /usage/getBreakdown':
      return api.getBreakdown(scope(input))
    case 'GET /usage/listCalls':
      return api.listCalls(filter(input))
    case 'GET /usage/getBudget':
      return api.getBudget(budgetScope(input))
    case 'GET /usage/getQuota':
      return api.getQuota(id(input))
    case 'POST /usage/increaseBudget': {
      const { executionId, ticketId, revision, newLimit } = fields(
        input,
        'executionId',
        'ticketId',
        'revision',
        'newLimit',
      )
      if (
        typeof newLimit !== 'number' ||
        !Number.isFinite(newLimit) ||
        newLimit <= 0
      )
        invalid()
      return api.increaseBudget({
        executionId: id(executionId),
        ticketId: id(ticketId),
        revision: id(revision),
        newLimit,
      })
    }
    default:
      throw new ApiError('NOT_FOUND', 'Unknown usage operation.')
  }
}
