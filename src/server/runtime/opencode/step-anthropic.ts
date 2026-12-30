import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import type { ModelInput, ModelReply } from '../models/types'
import {
  checkedCall,
  maxArgumentsBytes,
  parseArguments,
  record,
  type StepCall,
  selectStepTools,
  stepContext,
  stepTools,
  uniqueJsonKeys,
} from './step-tools'

declare const hook: Plugin.Context['session']['hook']
type Context = Parameters<Parameters<typeof hook<'context'>>[1]>[0]
type Http = Parameters<Parameters<typeof hook<'http.request'>>[1]>[0]

export function anthropicStep(
  input: Pick<ModelInput, 'prompt' | 'promptKind' | 'nativeRead' | 'nativeWeb'>,
  model: string,
  variant?: Record<string, unknown>,
) {
  // Expand this list only with an offline proof of the installed SDK's wire.
  if (model !== 'claude-sonnet-4-6') return
  const step = selectStepTools(input.prompt, input)
  if (step)
    return {
      ...step,
      model,
      route: 'anthropic' as const,
      thinking: variant?.thinking,
      effort: variant?.effort,
    }
}

export type AnthropicStep = NonNullable<ReturnType<typeof anthropicStep>>

export function anthropicContext(event: Context, step: AnthropicStep) {
  stepContext(event, step)
  // Messages treats only the hook's system parts as top-level instructions.
  // Do not allow the SDK to wrap trusted instructions into user content.
  event.messages.shift()
  if (step.system) event.system = [{ type: 'text', text: step.system }]
  event.options = {
    maxTokens: event.options.maxTokens,
    ...(step.thinking !== undefined && { thinking: step.thinking }),
    ...(step.effort !== undefined && { effort: step.effort }),
  }
  return event.options.maxTokens
}

// SDK Messages auto-cache breaks are limited to the last tool, system and tail.
const cache = { cache_control: { type: 'ephemeral' } }

export function anthropicRequest(
  event: Http,
  body: unknown,
  step: AnthropicStep,
  maxTokens: number | undefined,
) {
  const { request } = event
  if (
    request.method !== 'POST' ||
    request.url !== 'https://api.anthropic.com/v1/messages?beta=true' ||
    event.model.providerID !== 'anthropic' ||
    request.headers.get('anthropic-version') !== '2023-06-01' ||
    request.headers.get('anthropic-beta') !==
      'interleaved-thinking-2025-05-14' ||
    !record(body)
  )
    return
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: step.user, ...(!step.pairs.length && cache) },
      ],
    },
    ...step.pairs.flatMap(({ callId, name, input, output }, index) => [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: callId, name, input }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: callId,
            content: output,
            ...(index === step.pairs.length - 1 && cache),
          },
        ],
      },
    ]),
  ]
  const auto = { type: 'auto' }
  const expected = {
    model: step.model,
    stream: true,
    max_tokens: maxTokens ?? 32_000,
    ...(step.system && {
      system: [{ type: 'text', text: step.system, ...cache }],
    }),
    messages,
    tools: stepTools
      .filter(({ name }) => step.tools.includes(name))
      .map(({ name, description, parameters }, index) => ({
        name,
        description,
        input_schema: parameters,
        ...(index === step.tools.length - 1 && cache),
      })),
    ...(body.tool_choice === undefined ? {} : { tool_choice: auto }),
    ...(step.thinking !== undefined && { thinking: step.thinking }),
    ...(step.effort !== undefined && {
      output_config: { effort: step.effort },
    }),
  }
  if (!isDeepStrictEqual(body, expected)) return
  // Q3 consumes one proposal and does not let the SDK run a continuation.
  return {
    ...expected,
    tool_choice: { ...auto, disable_parallel_tool_use: true },
  }
}

export function isAnthropicTerminal(frame: unknown) {
  return (
    record(frame) &&
    (frame.type === 'message_stop' ||
      frame.type === 'error' ||
      (frame.type === 'message_delta' &&
        record(frame.delta) &&
        typeof frame.delta.stop_reason === 'string'))
  )
}

export function anthropicUsage(frame: unknown) {
  if (!record(frame)) return
  if (frame.type === 'message_start' && record(frame.message))
    return frame.message.usage
  if (frame.type === 'message_delta') return frame.usage
}

export function observeAnthropicCounts(
  tokens: ModelReply['tokens'],
  usage: unknown,
) {
  if (!record(usage)) return
  const reported = {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    reasoning: record(usage.output_tokens_details)
      ? usage.output_tokens_details.thinking_tokens
      : undefined,
  }
  for (const key of Object.keys(reported) as (keyof typeof reported)[]) {
    const value = reported[key]
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      tokens[key] = value
  }
}

export function anthropicTokens(
  counts: ModelReply['tokens'],
): ModelReply['tokens'] {
  const { output, reasoning, ...input } = counts
  const tokens: ModelReply['tokens'] = input
  // Messages excludes cache from input, but includes thinking in output.
  if (tokens.input !== undefined) tokens.inputIncludesCache = false
  if (
    reasoning !== undefined &&
    (output === undefined || reasoning <= output)
  ) {
    tokens.reasoning = reasoning
    if (output !== undefined) tokens.output = output - reasoning
  } else if (output !== undefined) {
    tokens.output = output
  }
  return tokens
}

function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => keys.includes(key))
}

// The installed decoder tolerates some unknown events and implicitly closes
// open blocks at the message stop. Independently validate the delivered wire;
// this observer can reject an SDK proposal, never manufacture one.
export function anthropicEnvelope(step: AnthropicStep) {
  let valid = true
  let phase: 'start' | 'blocks' | 'delta' | 'stop' | 'done' = 'start'
  let index = 0
  let block: 'text' | 'thinking' | 'redacted_thinking' | 'tool_use' | undefined
  let signed = false
  let text = false
  let tool: { id: string; name: string; raw: string } | undefined
  let proposal: StepCall | undefined
  const reasoning = record(step.thinking) && step.thinking.type === 'adaptive'

  function check(frame: unknown, raw: string, event?: string): boolean {
    if (!record(frame) || !uniqueJsonKeys(raw) || event !== frame.type)
      return false
    const { type } = frame
    const usage = anthropicUsage(frame)
    if (
      record(usage) &&
      ((record(usage.server_tool_use) &&
        Object.values(usage.server_tool_use).some((n) => n !== 0)) ||
        (Array.isArray(usage.iterations) && usage.iterations.length > 0))
    )
      return false
    if (type === 'ping') return onlyKeys(frame, ['type'])
    if (phase === 'start' && type === 'message_start') {
      const { message } = frame
      phase = 'blocks'
      return (
        onlyKeys(frame, ['type', 'message']) &&
        record(message) &&
        message.type === 'message' &&
        message.role === 'assistant' &&
        message.model === step.model &&
        Array.isArray(message.content) &&
        message.content.length === 0 &&
        message.stop_reason === null &&
        message.stop_sequence === null
      )
    }
    if (phase === 'stop' && type === 'message_stop') {
      phase = 'done'
      return onlyKeys(frame, ['type'])
    }
    if (type === 'message_delta' && (phase === 'blocks' || phase === 'delta')) {
      const { delta } = frame
      if (
        block ||
        !onlyKeys(frame, ['type', 'delta', 'usage']) ||
        !record(delta) ||
        !onlyKeys(delta, ['stop_reason', 'stop_sequence', 'stop_details']) ||
        delta.stop_sequence != null
      )
        return false
      if (delta.stop_reason == null) {
        phase = 'delta'
        return true
      }
      phase = 'stop'
      return delta.stop_reason === 'end_turn'
        ? tool === undefined
        : delta.stop_reason === 'tool_use' && !!proposal && !text
    }
    if (phase !== 'blocks') return false
    if (frame.index !== index) return false
    if (type === 'content_block_start' && !block) {
      const part = frame.content_block
      if (!onlyKeys(frame, ['type', 'index', 'content_block']) || !record(part))
        return false
      switch (part.type) {
        case 'text':
          block = part.type
          text = true
          return (
            onlyKeys(part, ['type', 'text']) && typeof part.text === 'string'
          )
        case 'thinking':
        case 'redacted_thinking':
          block = part.type
          signed = false
          return (
            reasoning &&
            !text &&
            !tool &&
            (part.type === 'thinking'
              ? onlyKeys(part, ['type', 'thinking', 'signature']) &&
                typeof part.thinking === 'string' &&
                (part.signature === undefined || part.signature === '')
              : onlyKeys(part, ['type', 'data']) &&
                typeof part.data === 'string')
          )
        case 'tool_use': {
          const name = step.tools.find((name) => name === part.name)
          if (
            tool ||
            !name ||
            typeof part.id !== 'string' ||
            !onlyKeys(part, ['type', 'id', 'name', 'input']) ||
            !isDeepStrictEqual(part.input, {})
          )
            return false
          block = part.type
          tool = { id: part.id, name, raw: '' }
          return true
        }
        default:
          return false
      }
    }
    if (type === 'content_block_delta' && block) {
      const { delta } = frame
      if (!onlyKeys(frame, ['type', 'index', 'delta']) || !record(delta))
        return false
      if (block === 'text')
        return (
          delta.type === 'text_delta' &&
          typeof delta.text === 'string' &&
          onlyKeys(delta, ['type', 'text'])
        )
      if (block === 'thinking') {
        if (delta.type === 'signature_delta') {
          signed = true
          return (
            typeof delta.signature === 'string' &&
            !!delta.signature &&
            onlyKeys(delta, ['type', 'signature'])
          )
        }
        return (
          !signed &&
          delta.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          onlyKeys(delta, ['type', 'thinking'])
        )
      }
      if (
        block !== 'tool_use' ||
        !tool ||
        delta.type !== 'input_json_delta' ||
        typeof delta.partial_json !== 'string' ||
        !onlyKeys(delta, ['type', 'partial_json'])
      )
        return false
      const next = tool.raw + delta.partial_json
      if (Buffer.byteLength(next) > maxArgumentsBytes) return false
      tool.raw = next
      return true
    }
    if (type === 'content_block_stop' && block) {
      if (block === 'tool_use' && tool)
        proposal = checkedCall(
          step,
          tool.name,
          tool.id,
          parseArguments(tool.name, tool.raw),
        )
      if (block === 'thinking' && !signed) return false
      block = undefined
      index += 1
      return onlyKeys(frame, ['type', 'index'])
    }
    return false
  }

  return {
    observe(frame: unknown, raw: string, event?: string) {
      if (valid) valid = check(frame, raw, event)
    },
    accepts(call: StepCall | undefined, raw?: string) {
      return (
        valid &&
        phase === 'done' &&
        tool?.raw === raw &&
        isDeepStrictEqual(proposal, call)
      )
    },
  }
}
