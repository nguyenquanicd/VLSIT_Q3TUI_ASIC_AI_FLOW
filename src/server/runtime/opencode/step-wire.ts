import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import { ModelFailure, type ModelReply } from '../models/types'

export const readTool = 'q3_read_artifact'
export const readDescription =
  'Read a concrete artifact path authorized for this assignment.'
export const readParameters = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
  additionalProperties: false,
} as const

type Read = NonNullable<ModelReply['nativeRead']>
type Pair = Read & { output: string }
declare const hook: Plugin.Context['session']['hook']
type Context = Parameters<Parameters<typeof hook<'context'>>[1]>[0]
type Http = Parameters<Parameters<typeof hook<'http.request'>>[1]>[0]

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exact(value: Record<string, unknown>, keys: string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.trim() !== '' &&
    !Array.from(path).some((char) => {
      const code = char.charCodeAt(0)
      return code < 32 || code === 127
    }) &&
    Buffer.byteLength(path) <= 1024
  )
}

export function readPath(input: unknown, raw: string | undefined) {
  // JSON.parse silently accepts repeated names. Require a single JSON string
  // property in the completed SDK input as well as a valid typed argument.
  if (
    !raw ||
    Buffer.byteLength(raw) > 8192 ||
    !/^\s*\{\s*"path"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/.test(raw)
  )
    return undefined
  try {
    if (!isDeepStrictEqual(JSON.parse(raw), input)) return undefined
  } catch {
    return undefined
  }
  return record(input) && exact(input, ['path']) && validPath(input.path)
    ? input.path
    : undefined
}

// The SDK's typed event is the source of the call. This independent check can
// only reject it: the decoder may ignore unknown or terminal-only items.
export function responsesEnvelope() {
  let valid = true
  let complete = false
  let terminal: Read | undefined
  const positions = new Set<number>()
  function item(value: unknown) {
    if (!record(value)) return false
    if (value.type === 'message' || value.type === 'reasoning') return true
    return (
      value.type === 'function_call' &&
      value.name === readTool &&
      validCallId(value.call_id) &&
      value.namespace === undefined
    )
  }
  return {
    observe(frame: unknown) {
      if (!record(frame)) return
      if (
        frame.type === 'response.output_item.added' ||
        frame.type === 'response.output_item.done'
      ) {
        if (!item(frame.item)) valid = false
        if (record(frame.item) && frame.item.type === 'function_call') {
          if (typeof frame.output_index !== 'number') valid = false
          else positions.add(frame.output_index)
        }
        if (positions.size > 1) valid = false
      }
      if (frame.type !== 'response.completed') return
      const response = frame.response
      if (
        complete ||
        !record(response) ||
        response.status !== 'completed' ||
        !Array.isArray(response.output)
      ) {
        valid = false
        return
      }
      complete = true
      let terminalMessage = false
      for (const output of response.output) {
        if (!item(output)) valid = false
        if (!record(output)) continue
        if (output.type === 'message') terminalMessage = true
        if (output.type !== 'function_call') continue
        if (
          terminal ||
          output.status !== 'completed' ||
          !validCallId(output.call_id) ||
          typeof output.arguments !== 'string' ||
          Buffer.byteLength(output.arguments) > 8192
        ) {
          valid = false
          continue
        }
        try {
          const path = readPath(JSON.parse(output.arguments), output.arguments)
          if (path) terminal = { callId: output.call_id, path }
          else valid = false
        } catch {
          valid = false
        }
      }
      // Streamed preamble is provisional. A completed response must choose
      // between a message and a native read, not commit both outputs.
      if (terminalMessage && terminal) valid = false
    },
    accepts(read: Read | undefined) {
      return (
        valid &&
        complete &&
        (positions.size === 0 || read !== undefined) &&
        isDeepStrictEqual(terminal, read)
      )
    },
  }
}

export function invocationJson(prompt: string) {
  let context: unknown
  try {
    context = JSON.parse(prompt)
  } catch {
    throw new ModelFailure('invalid')
  }
  if (!record(context) || context.kind !== 'invocation')
    throw new ModelFailure('invalid')
  return context
}

export function splitInvocation(context: Record<string, unknown>) {
  const assignment = context.assignment
  if (
    !record(assignment) ||
    !Object.hasOwn(assignment, 'system_prompt') ||
    typeof assignment.system_prompt !== 'string'
  )
    throw new ModelFailure('invalid')
  const { system_prompt: system, ...task } = assignment
  const user: Record<string, unknown> = { ...context, assignment: task }
  return { system, user }
}

export function stepWire(
  prompt: string,
  model: string,
  variant?: Record<string, unknown>,
) {
  const context = invocationJson(prompt)
  const access = context.access
  if (
    !record(access) ||
    !Array.isArray(access.read) ||
    !access.read.length ||
    !access.read.every((grant) => typeof grant === 'string' && grant.trim())
  )
    return undefined
  const { system, user } = splitInvocation(context)
  const pairs: Pair[] = []
  const ids = new Set<string>()
  if (Object.hasOwn(context, 'history')) {
    if (!Array.isArray(context.history)) throw new ModelFailure('invalid')
    user.history = context.history.filter((entry: unknown) => {
      if (!record(entry) || !Object.hasOwn(entry, 'nativeRead')) return true
      const { nativeRead, feedback } = entry
      if (
        !exact(entry, ['nativeRead', 'feedback']) ||
        !record(nativeRead) ||
        !exact(nativeRead, ['callId', 'path']) ||
        !validCallId(nativeRead.callId) ||
        !validPath(nativeRead.path) ||
        ids.has(nativeRead.callId) ||
        !record(feedback)
      )
        throw new ModelFailure('invalid')
      const output =
        exact(feedback, ['result']) && typeof feedback.result === 'string'
          ? feedback.result
          : exact(feedback, ['error']) && typeof feedback.error === 'string'
            ? JSON.stringify(feedback)
            : undefined
      if (output === undefined) throw new ModelFailure('invalid')
      ids.add(nativeRead.callId)
      pairs.push({ callId: nativeRead.callId, path: nativeRead.path, output })
      return false
    })
  }
  const id = model.toLowerCase()
  const gpt5Reasoning =
    id.includes('gpt-5') &&
    !id.includes('gpt-5-chat') &&
    !id.includes('gpt-5-pro')
  // Validate the SDK's encoding of the selected catalog variant, not the
  // variant ID as an effort value. Leave all other wire checks in force.
  const effort =
    variant?.reasoningEffort ?? (gpt5Reasoning ? 'medium' : undefined)
  const summary =
    variant?.reasoningSummary ?? (gpt5Reasoning ? 'auto' : undefined)
  const reasoning =
    effort !== undefined || summary !== undefined
      ? {
          ...(effort !== undefined && { effort }),
          ...(summary !== undefined && { summary }),
        }
      : undefined
  return { system, user: JSON.stringify(user), pairs, ids, model, reasoning }
}

export type StepWire = NonNullable<ReturnType<typeof stepWire>>

export function stepContext(event: Context, step: StepWire) {
  const tool = event.tools[readTool]
  if (!tool) throw new ModelFailure('invalid')
  event.system = []
  event.messages = [
    { role: 'system', content: [{ type: 'text', text: step.system }] },
    { role: 'user', content: [{ type: 'text', text: step.user }] },
    ...step.pairs.flatMap<Context['messages'][number]>((pair) => [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            id: pair.callId,
            name: readTool,
            input: { path: pair.path },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: pair.callId,
            name: readTool,
            result: { type: 'text', value: pair.output },
          },
        ],
      },
    ]),
  ]
  event.tools = { [readTool]: tool }
  event.options = {
    maxTokens: event.options.maxTokens,
    parallelToolCalls: false,
    store: false,
    include: [],
  }
  return event.options.maxTokens
}

export function stepRequest(
  event: Http,
  body: unknown,
  step: StepWire,
  maxTokens: number | undefined,
) {
  const { request } = event
  if (
    request.method !== 'POST' ||
    request.url !== 'https://api.openai.com/v1/responses' ||
    event.model.providerID !== 'openai' ||
    !record(body)
  )
    return false
  const sdkInput = [
    { type: 'message', role: 'developer', content: step.system },
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: step.user }],
    },
    ...step.pairs.flatMap(({ callId, path, output }) => [
      {
        type: 'function_call',
        call_id: callId,
        name: readTool,
        arguments: JSON.stringify({ path }),
        status: 'completed',
      },
      { type: 'function_call_output', call_id: callId, output },
    ]),
  ]
  const cacheKey = event.sessionID
    .replace(/^ses_(?=[0-9a-f]{64}$)/, '')
    .slice(0, 64)
  return isDeepStrictEqual(body, {
    model: step.model,
    input: sdkInput,
    stream: true,
    ...(maxTokens === undefined ? {} : { max_output_tokens: maxTokens }),
    store: false,
    parallel_tool_calls: false,
    ...(body.prompt_cache_key === undefined
      ? {}
      : { prompt_cache_key: cacheKey }),
    ...(step.reasoning && { reasoning: step.reasoning }),
    tools: [
      {
        type: 'function',
        name: readTool,
        description: readDescription,
        parameters: readParameters,
        strict: false,
      },
    ],
    ...(body.tool_choice === undefined ? {} : { tool_choice: 'auto' }),
  })
}
