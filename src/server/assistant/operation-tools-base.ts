/** Shared parts of the typed Q3 operation tools. */

import Ajv, { type ErrorObject } from 'ajv'
import type { AssistantConfirmationDiff } from '../../api/assistant'
import type { DetailRef } from '../../api/common'
import { ApiError } from '../../api/error'
import type { AgentTool, ConfirmRequest, ToolContext } from './agent'
import { sanitize } from './context'
import type { Call, Decisions } from './types'

export type Schema = Record<string, unknown>
export type Input = Record<string, unknown>

export type Dependencies = {
  call: Call
  decisions: Decisions
  reference: () => string
}

export type Run = Omit<Dependencies, 'reference'> & {
  context: ToolContext
  /** Records that the Assistant acts on the current user request. */
  authorization: DetailRef
  /** Waits for the user. Returns the authorization of their confirmation. */
  confirm(request: ConfirmRequest): Promise<DetailRef>
}

export type Result = {
  value: unknown
  /** Set when the operation did not take effect. */
  failed?: string
  diff?: AssistantConfirmationDiff
}

export type Definition = {
  name: string
  label: string
  description: string
  properties?: Record<string, Schema>
  required?: string[]
  kind?: AgentTool['kind']
  /** Read results are paged with `offset`. */
  paged?: boolean
  run(input: Input, run: Run): Promise<Result>
}

/** Longest result text returned by one call. */
export const resultLimit = 40_000

export const text = (description?: string): Schema => ({
  type: 'string',
  minLength: 1,
  ...(description && { description }),
})
export const flag = (description: string): Schema => ({
  type: 'boolean',
  description,
})
export const choice = (values: string[], description?: string): Schema => ({
  type: 'string',
  enum: values,
  ...(description && { description }),
})
export const object = (
  properties: Record<string, Schema>,
  required: string[] = [],
  description?: string,
): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
  ...(description && { description }),
})
export const array = (items: Schema, description?: string): Schema => ({
  type: 'array',
  items,
  ...(description && { description }),
})

export function source(writable = false): Schema {
  const site = writable
    ? ''
    : ' or {"kind":"site","siteId":"<site ID from q3_list_sites, such as project:tools>"}'
  return object(
    {
      kind: choice(
        writable ? ['project', 'user'] : ['project', 'user', 'site'],
      ),
      ...(!writable && { siteId: text('Required when kind is site.') }),
    },
    ['kind'],
    `An object, never a string: {"kind":"project"}, {"kind":"user"}${site}.`,
  )
}

export const flowKey = object(
  { source: source(), id: text('Flow ID.') },
  ['source', 'id'],
  'A flow, such as {"source":{"kind":"project"},"id":"uart"}.',
)

const kind = choice(['flow', 'stage', 'step'], 'Definition kind.')

export function definitionKey(writable = false): Schema {
  return object(
    { kind, source: source(writable), id: text('Definition ID.') },
    ['kind', 'source', 'id'],
    'A definition, such as {"kind":"step","source":{"kind":"project"},"id":"spec"}.',
  )
}

export const definitionKind = kind

export const paging: Record<string, Schema> = {
  cursor: text('nextCursor of the previous page.'),
  limit: { type: 'integer', minimum: 1, maximum: 200 },
}

/** Text safe to show the user in a confirmation or label. */
export function safe(value: string) {
  return String(sanitize(value.replace(/[\p{Cc}\p{Cf}]/gu, ' '))).trim()
}

export function record(value: unknown): Input {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Input)
    : {}
}

export function changed(): never {
  throw new ApiError(
    'CONFLICT',
    'The target changed. Read it again before retrying.',
  )
}

class Declined extends Error {
  constructor(readonly note?: string) {
    super('User declined this operation. Do not repeat it.')
  }
}

const ajv = new Ajv({ strict: false, verbose: true })

function invalidInput(field: string, problem: string, expected: unknown) {
  const hint = record(expected).description ?? JSON.stringify(expected)
  return new ApiError(
    'VALIDATION_ERROR',
    `${field} ${problem}. Expected: ${hint}`,
  )
}

function schemaError(error: ErrorObject) {
  const field = `input${error.instancePath.replaceAll('/', '.')}`
  const params = error.params as Input
  const problem =
    error.keyword === 'required'
      ? `is missing "${params.missingProperty}"`
      : error.keyword === 'additionalProperties'
        ? `has the unknown field "${params.additionalProperty}"`
        : error.keyword === 'enum'
          ? `must be one of ${(params.allowedValues as string[]).join(', ')}`
          : (error.message ?? 'is invalid')
  return invalidInput(field, problem, error.parentSchema)
}

/** A site source without its ID; schemas offered to models stay simple. */
function missingSite(value: unknown, field: string): string | undefined {
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    const at = `${field}.${key}`
    if (key === 'source') {
      const { kind, siteId } = record(item)
      if (kind === 'site' && !siteId) return at
    }
    const nested = missingSite(item, at)
    if (nested) return nested
  }
}

function target(input: unknown) {
  const data = record(input)
  const key = record(
    data.destination ??
      data.key ??
      data.flow ??
      data.step ??
      data.stage ??
      data,
  )
  const id =
    data.path ??
    data.artifactId ??
    key.id ??
    data.stepRunId ??
    data.executionId ??
    data.ticketId ??
    data.questionId ??
    data.toolCallId ??
    data.connectionId ??
    data.layer
  if (typeof id !== 'string') return
  const name = safe(id)
  if (!name || /[{}[\]]/.test(name)) return
  const origin = record(key.source).kind ?? data.scope
  return `${origin === 'project' || origin === 'user' ? `${origin}/` : ''}${name.slice(0, 120)}`
}

/** A credential never appears in errors returned to the model. */
function failure(error: ApiError, extra?: unknown) {
  const { target, location, currentRevision, settingsDiagnostics } =
    error.details
  const message = safe(error.message) || 'The operation failed.'
  return {
    content: JSON.stringify(
      sanitize({
        error: {
          code: error.code,
          message,
          target,
          location,
          currentRevision,
          diagnostics: extra ?? settingsDiagnostics,
        },
      }),
    ),
    failed: message,
  }
}

/** An ApiError with definition diagnostics that explain it. */
export class Diagnosed extends Error {
  constructor(
    readonly error: ApiError,
    readonly diagnostics: unknown,
  ) {
    super(error.message)
  }
}

function page(value: unknown, offset: number) {
  const clean = sanitize(value) ?? 'Done'
  const full = typeof clean === 'string' ? clean : JSON.stringify(clean)
  const end = offset + resultLimit
  const part = full.slice(offset, end).toWellFormed()
  if (end >= full.length && !offset) return part
  return `${part}\n[Characters ${offset}-${Math.min(end, full.length)} of ${full.length}.${end < full.length ? ` Call again with offset ${end} for more, or request a smaller page.` : ''}]`
}

export function tool(
  dependencies: Dependencies,
  definition: Definition,
): AgentTool {
  const { name, label, description, paged } = definition
  const input = object(
    {
      ...definition.properties,
      ...(paged && {
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Continue a result that was cut at this character.',
        },
      }),
    },
    definition.required,
  )
  const validate = ajv.compile(input)
  return {
    name,
    description,
    input,
    ...(definition.kind && { kind: definition.kind }),
    describe(request) {
      const detail = target(request)
      return detail ? { label: `${label} ${detail}`, detail } : { label }
    },
    async run(request, context) {
      const { signal } = context
      const run: Run = {
        context,
        decisions: dependencies.decisions,
        call(route, data, authorization, revision) {
          signal.throwIfAborted()
          return dependencies.call(route, data, authorization, revision)
        },
        authorization: {
          kind: 'assistant_request',
          id: context.turnId,
          revision: context.sessionId,
        },
        async confirm(details) {
          const decision = await context.confirm({
            ...details,
            detail: safe(details.detail),
          })
          if (!decision.allowed) throw new Declined(decision.message)
          signal.throwIfAborted()
          return decision.authorization
        },
      }
      try {
        const value = request ?? {}
        if (!validate(value)) {
          const [error] = validate.errors ?? []
          if (!error) throw new ApiError('VALIDATION_ERROR', 'Invalid input.')
          throw schemaError(error)
        }
        const unnamed = missingSite(value, 'input')
        if (unnamed)
          throw invalidInput(unnamed, 'is missing "siteId"', source())
        const { offset = 0, ...data } = value as Input
        const result = await definition.run(data, run)
        return {
          content: page(result.value, offset as number),
          ...(result.failed !== undefined && { failed: result.failed }),
          ...(result.diff && { diff: result.diff }),
        }
      } catch (error) {
        if (error instanceof Declined)
          return {
            content: JSON.stringify(
              sanitize({ result: error.message, message: error.note }),
            ),
            cancelled: true,
          }
        if (error instanceof Diagnosed)
          return failure(error.error, error.diagnostics)
        if (error instanceof ApiError) return failure(error)
        throw error
      }
    },
  }
}
