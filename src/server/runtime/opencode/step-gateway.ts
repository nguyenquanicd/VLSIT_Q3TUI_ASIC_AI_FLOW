import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import { ModelFailure } from '../models/types'
import {
  allowsStepCall,
  maxArgumentsBytes,
  record,
  type StepCall,
  selectStepTools,
  stepTools,
  typedCall,
  uniqueJsonKeys,
} from './step-tools'

const unsupportedToolCodes = new Set<unknown>([
  'unsupported_tool',
  'unsupported_tools',
  'tool_not_supported',
  'tools_not_supported',
  'tool_calling_not_supported',
  'unsupported_tool_calling',
  'function_calling_not_supported',
  'unsupported_function_calling',
])

export async function gatewayErrorDetails(
  response: Response,
  signal: AbortSignal,
) {
  const reader = response.body
    ?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
    .getReader()
  if (!reader) return
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let raw = ''
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 16 * 1024) return
      raw += decoder.decode(value, { stream: true })
    }
    raw += decoder.decode()
    const frame: unknown = JSON.parse(raw)
    if (!record(frame) || !uniqueJsonKeys(raw)) return
    return {
      unsupportedTools:
        (response.status === 400 || response.status === 422) &&
        explicitlyUnsupported(frame.error),
      usage: record(frame.usage) ? frame.usage : undefined,
    }
  } catch {
    // Don't classify or meter an unreadable or incomplete rejection.
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function explicitlyUnsupported(error: unknown) {
  if (!record(error)) return false
  const { code, param, message } = error
  return (
    unsupportedToolCodes.has(code) ||
    ((param === 'tools' || param === 'tool_choice') &&
      (code === 'unsupported_parameter' || code === 'not_supported')) ||
    (typeof message === 'string' &&
      /^(?:the )?(?:selected )?model(?: [\w./:-]+)? does not support (?:tools|tool calling|function calling)[.!]?$/i.test(
        message.trim(),
      ))
  )
}

export function boundGatewayResponse(response: Response, signal: AbortSignal) {
  let bytes = 0
  const body = response.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > 8 * 1024 * 1024) throw new ModelFailure('invalid')
        controller.enqueue(chunk)
      },
    }),
    { signal },
  )
  return new Response(body, {
    headers: response.headers,
    status: response.status,
  })
}

export function gatewayStep(...args: Parameters<typeof selectStepTools>) {
  const scope = selectStepTools(...args)
  return scope && { ...scope, route: 'gateway' as const }
}

export type GatewayStep = NonNullable<ReturnType<typeof gatewayStep>>

declare const hook: Plugin.Context['session']['hook']
type Http = Parameters<Parameters<typeof hook<'http.request'>>[1]>[0]
type Context = Parameters<Parameters<typeof hook<'context'>>[1]>[0]

export function gatewayOptions(event: Context, step: GatewayStep) {
  // Chat Completions lowers a system message in history as a user update.
  event.messages.shift()
  event.system = [{ type: 'text', text: step.system }]
  const { maxTokens } = event.options
  event.options = { maxTokens, store: false, parallelToolCalls: false }
  return maxTokens
}

export function gatewayRequest(
  event: Http,
  body: unknown,
  step: GatewayStep,
  model: string,
  base: string,
  maxTokens: number | undefined,
) {
  if (
    event.model.providerID !== 'openai' ||
    event.model.id !== model ||
    event.request.method !== 'POST' ||
    event.request.url !==
      new URL(`${base.replace(/\/+$/, '')}/chat/completions`).href ||
    !record(body)
  )
    return
  const expected = {
    model,
    messages: [
      { role: 'system', content: step.system },
      { role: 'user', content: step.user },
      ...step.pairs.flatMap(({ callId, name, input, output }) => [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: callId,
              type: 'function',
              function: { name, arguments: JSON.stringify(input) },
            },
          ],
        },
        { role: 'tool', tool_call_id: callId, content: output },
      ]),
    ],
    tools: stepTools
      .filter(({ name }) => step.tools.includes(name))
      .map((tool) => ({
        type: 'function',
        function: { ...tool, strict: false },
      })),
    stream: true,
    stream_options: { include_usage: true },
    ...(maxTokens === undefined
      ? {}
      : body.max_tokens === undefined
        ? { max_completion_tokens: maxTokens }
        : { max_tokens: maxTokens }),
    ...(body.store === undefined ? {} : { store: false }),
    parallel_tool_calls: false,
    ...(body.tool_choice === undefined ? {} : { tool_choice: 'auto' }),
  }
  if (
    isDeepStrictEqual(body, expected) ||
    isDeepStrictEqual(body, {
      ...expected,
      // The installed adapter omits `strict` on some compatible hosts.
      tools: expected.tools.map(
        ({ type, function: { strict: _, ...tool } }) => ({
          type,
          function: tool,
        }),
      ),
    })
  )
    return body
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key))
}

export function gatewayEnvelope(step: GatewayStep) {
  let valid = true
  let done = false
  let finish: unknown
  let hasText = false
  let sawUsageTail = false
  let streamed: { id: string; name: unknown; arguments: string } | undefined

  function observe(frame: unknown, raw: string, event?: string) {
    if (done || event !== undefined) return false
    if (raw === '[DONE]') {
      done = true
      return finish === 'stop' || finish === 'tool_calls'
    }
    if (
      !record(frame) ||
      !uniqueJsonKeys(raw) ||
      !keys(frame, [
        'id',
        'object',
        'created',
        'model',
        'system_fingerprint',
        'service_tier',
        'choices',
        'usage',
      ]) ||
      !Array.isArray(frame.choices)
    )
      return false
    if (frame.choices.length === 0) {
      if (finish === undefined || sawUsageTail || !record(frame.usage))
        return false
      sawUsageTail = true
      return true
    }
    const [choice] = frame.choices
    if (
      finish !== undefined ||
      frame.choices.length !== 1 ||
      !record(choice) ||
      !keys(choice, ['index', 'delta', 'finish_reason', 'logprobs']) ||
      choice.logprobs != null ||
      choice.index !== 0 ||
      !record(choice.delta)
    )
      return false
    if (choice.finish_reason !== null) {
      finish = choice.finish_reason
      sawUsageTail = record(frame.usage)
    }
    const { delta } = choice
    if (
      !keys(delta, ['role', 'content', 'refusal', 'tool_calls']) ||
      (delta.role !== undefined && delta.role !== 'assistant') ||
      (delta.content != null && typeof delta.content !== 'string') ||
      delta.refusal != null
    )
      return false
    if (delta.content) hasText = true
    if (delta.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length !== 1)
        return false
      const [piece] = delta.tool_calls
      if (
        !record(piece) ||
        !keys(piece, ['index', 'id', 'type', 'function']) ||
        piece.index !== 0 ||
        !record(piece.function) ||
        !keys(piece.function, ['name', 'arguments']) ||
        typeof piece.function.arguments !== 'string'
      )
        return false
      const { name, arguments: fragment } = piece.function
      if (!streamed) {
        // The installed Chat adapter truncates OpenAI-shaped replay IDs to
        // 40 characters. Reject an ID we cannot send back unchanged.
        if (
          piece.type !== 'function' ||
          !allowsStepCall(step, name, piece.id) ||
          piece.id.length > 40
        )
          return false
        streamed = { id: piece.id, name, arguments: '' }
      } else if (
        (piece.type != null && piece.type !== 'function') ||
        (piece.id != null && piece.id !== streamed.id) ||
        (name != null && name !== streamed.name)
      )
        return false
      const combined = streamed.arguments + fragment
      if (Buffer.byteLength(combined) > maxArgumentsBytes) return false
      streamed.arguments = combined
    }
    return (
      choice.finish_reason === null ||
      finish === 'stop' ||
      finish === 'tool_calls'
    )
  }

  return {
    observe(frame: unknown, raw: string, event?: string) {
      if (!observe(frame, raw, event)) valid = false
    },
    accepts(call: StepCall | undefined, raw?: string) {
      if (!valid || !done) return false
      if (!call) return !streamed && finish === 'stop'
      return (
        !hasText &&
        finish === 'tool_calls' &&
        streamed !== undefined &&
        raw === streamed.arguments &&
        isDeepStrictEqual(
          typedCall(step, streamed.name, streamed.id, call.input, raw),
          call,
        )
      )
    },
  }
}
