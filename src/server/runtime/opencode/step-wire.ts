import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import type { ModelInput } from '../models/types'
import {
  maxArgumentsBytes,
  record,
  type StepEnvelope,
  selectStepTools,
  stepTools,
  uniqueJsonKeys,
  validCallId,
  type WireCall,
} from './step-tools'

declare const hook: Plugin.Context['session']['hook']
type Context = Parameters<Parameters<typeof hook<'context'>>[1]>[0]
type Http = Parameters<Parameters<typeof hook<'http.request'>>[1]>[0]

function assistantTextPart(value: unknown) {
  return (
    record(value) && (value.type === 'output_text' || value.type === 'refusal')
  )
}

export function isResponsesTerminal(type: unknown) {
  return (
    type === 'response.completed' ||
    type === 'response.incomplete' ||
    type === 'response.failed' ||
    type === 'error'
  )
}

// Do not treat frames the SDK decoder may ignore (e.g. hosted search progress)
// as part of a proven OAuth exchange.
const oauthMetadataEvent = 'response.metadata'
export const maxEventSize = 1048576
const oauthResponsesEvents = new Set<unknown>([
  'response.created',
  'response.queued',
  'response.in_progress',
  'response.completed',
  'response.incomplete',
  'response.failed',
  'error',
  'response.output_item.added',
  'response.output_item.done',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_text.delta',
  'response.output_text.done',
  'response.output_text.annotation.added',
  'response.refusal.delta',
  'response.refusal.done',
  'response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.delta',
  'response.reasoning_summary_text.done',
  'response.reasoning_text.delta',
  'response.reasoning_text.done',
  oauthMetadataEvent,
])

// The SDK's typed event is the source of the call. This independent check can
// only reject it: the decoder may ignore unknown or terminal-only items.
export function responsesEnvelope(step: StepWire): StepEnvelope {
  let valid = true
  let complete = false
  let terminal: WireCall | undefined
  let streamed:
    | { id: string; callId: string; name: string; index: number }
    | undefined
  let itemDone: string | undefined
  let argumentsDone: string | undefined
  let deltas: string | undefined
  let completedMessage = false
  let streamedText = false
  function item(value: unknown, index: unknown) {
    if (!record(value)) return
    if (
      value.type === 'function_call' &&
      typeof value.name === 'string' &&
      typeof value.call_id === 'string' &&
      validCallId(value.id) &&
      typeof index === 'number' &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      !Object.hasOwn(value, 'namespace')
    )
      return { id: value.id, callId: value.call_id, name: value.name, index }
  }
  return {
    observe(frame: unknown, raw: string) {
      const oauth = step.route !== 'api-key'
      if (!record(frame) || !uniqueJsonKeys(raw)) {
        valid = false
        // Ambiguous OAuth frames must not meter, even if JSON.parse selected
        // a terminal or usage field over a duplicate.
        if (oauth) return false
        if (!record(frame)) return
      }
      const { type } = frame
      if (oauth && type === oauthMetadataEvent) {
        const sequence = frame.sequence_number
        if (
          complete ||
          typeof sequence !== 'number' ||
          !Number.isSafeInteger(sequence) ||
          sequence < 0 ||
          Buffer.byteLength(raw) > maxEventSize
        )
          valid = false
        // Do not inspect the opaque payload or let it meter or fix usage.
        return false
      }
      if (oauth && !oauthResponsesEvents.has(type)) valid = false
      // An unsuccessful terminal cannot be followed or overridden by a
      // successful one. The raw check also sees trailing errors the SDK may
      // ignore after accepting the first completion in this chunk.
      if (
        (isResponsesTerminal(type) && type !== 'response.completed') ||
        (complete && typeof type === 'string' && type.startsWith('response.'))
      ) {
        valid = false
        return
      }
      const contentPart =
        type === 'response.content_part.added' ||
        type === 'response.content_part.done'
      const outputItem =
        type === 'response.output_item.added' ||
        type === 'response.output_item.done'
      const textEvent =
        type === 'response.output_text.delta' ||
        type === 'response.output_text.done' ||
        type === 'response.output_text.annotation.added' ||
        type === 'response.refusal.delta' ||
        type === 'response.refusal.done'
      if (textEvent || (contentPart && assistantTextPart(frame.part)))
        streamedText = true
      if (outputItem) {
        const value = frame.item
        if (!record(value)) valid = false
        else if (value.type === 'message') {
          if (type === 'response.output_item.done') completedMessage = true
          else if (
            Array.isArray(value.content) &&
            value.content.some(assistantTextPart)
          )
            streamedText = true
        } else if (value.type !== 'reasoning') {
          const identity = item(value, frame.output_index)
          if (!identity) valid = false
          else if (type === 'response.output_item.added') {
            if (streamed) valid = false
            else {
              streamed = identity
              if (typeof value.arguments !== 'string' || value.arguments !== '')
                valid = false
            }
          } else if (
            !isDeepStrictEqual(streamed, identity) ||
            itemDone !== undefined ||
            value.status !== 'completed' ||
            typeof value.arguments !== 'string' ||
            Buffer.byteLength(value.arguments) > maxArgumentsBytes
          ) {
            valid = false
          } else itemDone = value.arguments
        }
      } else if (
        frame.type === 'response.function_call_arguments.delta' ||
        frame.type === 'response.function_call_arguments.done'
      ) {
        if (
          !streamed ||
          frame.item_id !== streamed.id ||
          frame.output_index !== streamed.index ||
          Object.hasOwn(frame, 'namespace') ||
          (Object.hasOwn(frame, 'name') && frame.name !== streamed.name) ||
          (Object.hasOwn(frame, 'call_id') &&
            frame.call_id !== streamed.callId) ||
          argumentsDone !== undefined ||
          itemDone !== undefined
        )
          valid = false
        else if (frame.type === 'response.function_call_arguments.delta') {
          if (typeof frame.delta !== 'string') valid = false
          else {
            const combined = (deltas ?? '') + frame.delta
            if (Buffer.byteLength(combined) > maxArgumentsBytes) valid = false
            else deltas = combined
          }
        } else if (
          typeof frame.arguments !== 'string' ||
          Buffer.byteLength(frame.arguments) > maxArgumentsBytes
        )
          valid = false
        else argumentsDone = frame.arguments
      }
      if (frame.type !== 'response.completed') return
      const response = frame.response
      if (
        !record(response) ||
        response.status !== 'completed' ||
        !Array.isArray(response.output)
      ) {
        valid = false
        return
      }
      complete = true
      const ids = new Set<unknown>()
      for (const [index, output] of response.output.entries()) {
        if (!record(output) || ids.has(output.id)) {
          valid = false
          continue
        }
        ids.add(output.id)
        if (output.type === 'message') completedMessage = true
        if (output.type === 'message' || output.type === 'reasoning') continue
        const identity = item(output, index)
        if (
          terminal ||
          !identity ||
          !isDeepStrictEqual(streamed, identity) ||
          output.status !== 'completed' ||
          typeof output.arguments !== 'string' ||
          [deltas, argumentsDone, itemDone].some(
            (raw) => raw !== undefined && raw !== output.arguments,
          )
        ) {
          valid = false
          continue
        }
        terminal = {
          name: identity.name,
          callId: identity.callId,
          raw: output.arguments,
        }
      }
    },
    evidence() {
      if (
        !valid ||
        !complete ||
        // Preserve read-only provisional preambles, but never a completed
        // message. On the web-enabled wire, any text conflicts with a call.
        (terminal && (completedMessage || (step.web && streamedText))) ||
        (streamed && !terminal)
      )
        return
      return terminal ?? 'text'
    },
  }
}

export function stepWire(
  prompt: string,
  model: string,
  options: Pick<ModelInput, 'promptKind' | 'nativeRead' | 'nativeWeb'>,
  variant?: Record<string, unknown>,
  route: ResponsesRoute = 'api-key',
) {
  const step = selectStepTools(prompt, options)
  if (!step) return undefined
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
  return { ...step, model, reasoning, route }
}

export type ResponsesRoute = 'api-key' | 'token-sharing' | 'codex'

const responsesURL = {
  'api-key': 'https://api.openai.com/v1/responses',
  'token-sharing': 'https://api.openai.com/v1/responses',
  codex: 'https://chatgpt.com/backend-api/codex/responses',
} as const

export type StepWire = NonNullable<ReturnType<typeof stepWire>>

export function responsesOptions(event: Context, step: StepWire) {
  event.options = {
    ...(step.route === 'api-key' && { maxTokens: event.options.maxTokens }),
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
    request.url !== responsesURL[step.route] ||
    event.model.providerID !== 'openai' ||
    !record(body)
  )
    return undefined
  const sdkInput = [
    { type: 'message', role: 'developer', content: step.system },
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: step.user }],
    },
    ...step.pairs.flatMap(({ callId, name, input, output }) => [
      {
        type: 'function_call',
        call_id: callId,
        name,
        arguments: JSON.stringify(input),
        status: 'completed',
      },
      { type: 'function_call_output', call_id: callId, output },
    ]),
  ]
  const cacheKey = event.sessionID
    .replace(/^ses_(?=[0-9a-f]{64}$)/, '')
    .slice(0, 64)
  const expected = {
    model: step.model,
    input: sdkInput,
    stream: true,
    ...(step.route !== 'api-key' || maxTokens === undefined
      ? {}
      : { max_output_tokens: maxTokens }),
    store: false,
    parallel_tool_calls: false,
    ...(body.prompt_cache_key === undefined
      ? {}
      : { prompt_cache_key: cacheKey }),
    ...(step.reasoning && { reasoning: step.reasoning }),
    tools: stepTools
      .filter(({ name }) => step.tools.includes(name))
      .map((tool) => ({
        type: 'function',
        ...tool,
        strict: false,
      })),
    ...(body.tool_choice === undefined ? {} : { tool_choice: 'auto' }),
  }
  if (!isDeepStrictEqual(body, expected)) return undefined
  // Codex expects top-level instructions. Move only the exact developer
  // message checked above; never forward SDK-supplied instructions.
  return step.route === 'codex'
    ? { ...expected, instructions: step.system, input: sdkInput.slice(1) }
    : body
}
