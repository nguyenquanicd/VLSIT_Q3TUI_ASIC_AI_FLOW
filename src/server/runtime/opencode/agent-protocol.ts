import Ajv from 'ajv'
import type { ConnectionConfig } from '../../../api/settings'
import type {
  AgentTurn,
  CallKind,
  CallUsage,
  PermissionAsk,
  PermissionRequest,
  ToolEnd,
  ToolStart,
} from '../../assistant/agent'
import type { ModelFailure } from '../models/types'

export type TurnSetup = Omit<AgentTurn, 'signal'> & {
  config: ConnectionConfig
  /** Value of a configured environment credential. */
  key?: string
  root: string
  /** The user's environment for shell commands, without credentials. */
  shellEnv: Record<string, string>
}

export type ParentMessage =
  | { type: 'turn'; id: string; turn: TurnSetup }
  | { type: 'steer'; id: string; seq: number; text: string }
  | { type: 'abort'; id: string }
  | { type: 'result'; id: string; seq: number; value?: unknown; error?: string }

export type WorkerEvent =
  | { name: 'session'; data: string }
  | { name: 'delivered'; data: null }
  | { name: 'reasoningReset'; data: null }
  | { name: 'text'; data: string }
  | { name: 'usage'; data: { kind: CallKind; usage: CallUsage } }
  | { name: 'toolStart'; data: ToolStart }
  | { name: 'toolEnd'; data: ToolEnd }

export type WorkerCall =
  | { method: 'beforeCall'; data: CallKind }
  | {
      method: 'evaluate'
      data: {
        request: Omit<PermissionRequest, 'sessionId'>
        callId?: string
      }
    }
  | { method: 'permission'; data: PermissionAsk }
  | {
      method: 'execute'
      data: { name: string; callId: string; input: unknown }
    }

export type WorkerMessage =
  | ({ type: 'event'; id: string } & WorkerEvent)
  | ({ type: 'call'; id: string; seq: number } & WorkerCall)
  | { type: 'steered'; id: string; seq: number; ok: boolean }
  | { type: 'done'; id: string }
  | {
      type: 'failed'
      id: string
      kind: ModelFailure['kind']
      retryAt?: string
      reason?: string
    }

const string = { type: 'string' }
const id = { type: 'string', minLength: 1 }
const seq = { type: 'integer', minimum: 0 }
const strings = { type: 'array', items: string }
const callKind = { enum: ['primary', 'compaction'] }
const object = (
  properties: Record<string, unknown>,
  optional: string[] = [],
) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  additionalProperties: false,
})
const message = (
  type: string,
  properties: Record<string, unknown> = {},
  optional: string[] = [],
) => object({ type: { const: type }, id, ...properties }, optional)
const event = (name: string, data: unknown) =>
  message('event', { name: { const: name }, data })
const call = (method: string, data: unknown) =>
  message('call', { seq, method: { const: method }, data })

const diff = object({ path: string, patch: string })
const count = { type: 'number', minimum: 0 }
const usage = {
  type: 'object',
  properties: {
    tokens: {
      type: 'object',
      properties: {
        input: count,
        output: count,
        reasoning: count,
        cacheRead: count,
        cacheWrite: count,
        inputIncludesCache: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    charge: object({ amount: count, currency: string }),
    rates: { type: 'object' },
    subscription: { type: 'boolean' },
  },
  required: ['tokens'],
  additionalProperties: false,
}

const turn = object(
  {
    connectionId: id,
    modelId: id,
    variant: string,
    agentSessionId: id,
    prompt: string,
    history: string,
    missed: string,
    instructions: string,
    tools: {
      type: 'array',
      items: object({
        name: id,
        description: string,
        input: { type: 'object' },
      }),
    },
    config: {
      type: 'object',
      properties: { provider: id },
      required: ['provider'],
    },
    key: string,
    root: id,
    shellEnv: { type: 'object', additionalProperties: string },
  },
  ['agentSessionId', 'key', 'variant'],
)

const ajv = new Ajv({ strict: false })
const fromParent = ajv.compile({
  anyOf: [
    message('turn', { turn }),
    message('steer', { seq, text: string }),
    message('abort'),
    message('result', { seq, value: {}, error: string }, ['value', 'error']),
  ],
})
const fromWorker = ajv.compile({
  anyOf: [
    event('session', id),
    event('delivered', { type: 'null' }),
    event('reasoningReset', { type: 'null' }),
    event('text', string),
    event('usage', object({ kind: callKind, usage })),
    event('toolStart', object({ id, name: string, input: {} })),
    event(
      'toolEnd',
      object(
        {
          id,
          status: { enum: ['completed', 'failed'] },
          output: string,
          reason: string,
          diff,
        },
        ['output', 'reason', 'diff'],
      ),
    ),
    call('beforeCall', callKind),
    call(
      'evaluate',
      object(
        {
          request: object(
            { action: string, resources: strings, command: string },
            ['command'],
          ),
          callId: string,
        },
        ['callId'],
      ),
    ),
    call(
      'permission',
      object(
        {
          requestId: id,
          callId: string,
          action: string,
          resources: strings,
          diff,
        },
        ['callId', 'diff'],
      ),
    ),
    call('execute', object({ name: id, callId: string, input: {} })),
    message('steered', { seq, ok: { type: 'boolean' } }),
    message('done'),
    message(
      'failed',
      {
        kind: {
          enum: ['retry', 'quota', 'auth', 'invalid', 'interrupted'],
        },
        retryAt: string,
        reason: string,
      },
      ['retryAt', 'reason'],
    ),
  ],
})

export const isParentMessage = (value: unknown): value is ParentMessage =>
  fromParent(value)
export const isWorkerMessage = (value: unknown): value is WorkerMessage =>
  fromWorker(value)
