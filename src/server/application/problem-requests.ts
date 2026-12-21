import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ProblemApi } from '../../api/problems'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid Problems request.')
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

function flowKey(value: unknown): FlowKey {
  const flow = fields(value, 'id', 'source', 'kind')
  if (flow.kind !== undefined && flow.kind !== 'flow') invalid()
  const { kind, siteId } = fields(flow.source, 'kind', 'siteId')
  if (kind === 'site')
    return { id: id(flow.id), source: { kind, siteId: id(siteId) } }
  if ((kind === 'user' || kind === 'project') && siteId === undefined)
    return { id: id(flow.id), source: { kind } }
  return invalid()
}

export async function problemRequest(
  route: string,
  input: unknown,
  api: ProblemApi,
): Promise<unknown> {
  if (route === 'GET /problems/get') return api.get(id(input))
  if (route !== 'GET /problems/list')
    throw new ApiError('NOT_FOUND', 'Unknown Problems operation.')
  if (input === undefined) return api.list()
  const { flow, executionId, severity, cursor, limit } = fields(
    input,
    'flow',
    'executionId',
    'severity',
    'cursor',
    'limit',
  )
  const filter: NonNullable<Parameters<ProblemApi['list']>[0]> = {}
  if (flow !== undefined) filter.flow = flowKey(flow)
  if (executionId !== undefined) filter.executionId = id(executionId)
  if (severity !== undefined) {
    if (severity !== 'error' && severity !== 'warning' && severity !== 'info')
      invalid()
    filter.severity = severity
  }
  if (cursor !== undefined) filter.cursor = id(cursor)
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500
    )
      invalid()
    filter.limit = limit
  }
  return api.list(filter)
}
