import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import { resolveStepWebProposal } from '../models/step-web-policy'
import { ModelFailure, type ModelInput, type ModelReply } from '../models/types'

const readTool = 'q3_read_artifact'
const searchTool = 'q3_web_search'
const fetchTool = 'q3_web_fetch'
type ToolName = typeof readTool | typeof searchTool | typeof fetchTool
type Call =
  | { name: typeof readTool; callId: string; input: { path: string } }
  | { name: typeof searchTool; callId: string; input: { query: string } }
  | { name: typeof fetchTool; callId: string; input: { url: string } }
type Pair = Call & { output: string }
const argumentKeys = {
  [readTool]: 'path',
  [searchTool]: 'query',
  [fetchTool]: 'url',
} as const
const descriptions = {
  [readTool]: 'Read a concrete artifact path authorized for this assignment.',
  [searchTool]: 'Propose a search query for public technical research.',
  [fetchTool]: 'Propose a public HTTPS URL to fetch as untrusted text.',
}
export const stepTools = ([readTool, searchTool, fetchTool] as const).map(
  (name) => {
    const key = argumentKeys[name]
    return {
      name,
      description: descriptions[name],
      parameters: {
        type: 'object',
        properties: { [key]: { type: 'string' } },
        required: [key],
        additionalProperties: false,
      },
    }
  },
)
const maxFeedbackBytes = 256 * 1024
// Allow JSON escapes without lifting the decoded G13 query and URL bounds.
const maxArgumentsBytes = 50 * 1024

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

function assistantTextPart(value: unknown) {
  return (
    record(value) && (value.type === 'output_text' || value.type === 'refusal')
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

// The caller has already parsed JSON successfully. Track keys in each object,
// including escaped spellings of the same key that JSON.parse would overwrite.
function uniqueJsonKeys(raw: string) {
  const objects: Set<string>[] = []
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gs)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const keys = objects.at(-1)
      if (!keys || keys.has(key)) return false
      keys.add(key)
    }
  }
  return true
}

function checkedCall(
  step: Pick<StepWire, 'tools' | 'ids'>,
  name: unknown,
  callId: unknown,
  input: unknown,
): Call | undefined {
  if (
    !step.tools.some((tool) => tool === name) ||
    !validCallId(callId) ||
    step.ids.has(callId) ||
    !record(input)
  )
    return
  if (name === readTool && exact(input, ['path']) && validPath(input.path))
    return { name, callId, input: { path: input.path } }
  try {
    if (name === searchTool && exact(input, ['query'])) {
      const proposal = resolveStepWebProposal({ kind: 'search', ...input })
      if (proposal.kind === 'search')
        return { name, callId, input: { query: proposal.query } }
    }
    if (name === fetchTool && exact(input, ['url'])) {
      const proposal = resolveStepWebProposal({ kind: 'fetch', ...input })
      if (proposal.kind === 'fetch')
        return { name, callId, input: { url: proposal.url } }
    }
  } catch {
    // Don't include provider- or history-controlled values in diagnostics.
  }
}

function parseArguments(name: unknown, raw: unknown): unknown {
  if (
    typeof raw === 'string' &&
    Buffer.byteLength(raw) <= (name === readTool ? 8192 : maxArgumentsBytes)
  ) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (uniqueJsonKeys(raw)) return parsed
    } catch {
      // An invalid argument can never become a proposal.
    }
  }
}

export function typedCall(
  step: StepWire,
  name: unknown,
  id: unknown,
  input: unknown,
  raw: string | undefined,
) {
  if (isDeepStrictEqual(parseArguments(name, raw), input))
    return checkedCall(step, name, id, input)
}

export function callReply(
  call: Call,
): Pick<ModelReply, 'nativeRead' | 'nativeWeb'> {
  const { name, callId, input } = call
  switch (name) {
    case readTool:
      return { nativeRead: { callId, ...input } }
    case searchTool:
      return { nativeWeb: { callId, kind: 'search', ...input } }
    case fetchTool:
      return { nativeWeb: { callId, kind: 'fetch', ...input } }
  }
}

export function isResponsesTerminal(type: unknown) {
  return (
    type === 'response.completed' ||
    type === 'response.incomplete' ||
    type === 'response.failed' ||
    type === 'error'
  )
}

// The SDK's typed event is the source of the call. This independent check can
// only reject it: the decoder may ignore unknown or terminal-only items.
export function responsesEnvelope(step: StepWire) {
  let valid = true
  let complete = false
  let terminal: Call | undefined
  let terminalRaw: string | undefined
  let streamed:
    | { id: string; callId: string; name: ToolName; index: number }
    | undefined
  let itemDone: string | undefined
  let argumentsDone: string | undefined
  let deltas: string | undefined
  let completedMessage = false
  let streamedText = false
  function item(value: unknown, index: unknown) {
    if (!record(value)) return
    const name = step.tools.find((tool) => tool === value.name)
    if (
      value.type === 'function_call' &&
      name &&
      validCallId(value.call_id) &&
      !step.ids.has(value.call_id) &&
      validCallId(value.id) &&
      typeof index === 'number' &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      !Object.hasOwn(value, 'namespace')
    )
      return { id: value.id, callId: value.call_id, name, index }
  }
  return {
    observe(frame: unknown, raw: string) {
      if (!record(frame) || !uniqueJsonKeys(raw)) valid = false
      if (!record(frame)) return
      const { type } = frame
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
        terminalRaw = output.arguments
        terminal = checkedCall(
          step,
          identity.name,
          identity.callId,
          parseArguments(identity.name, terminalRaw),
        )
        if (!terminal) valid = false
      }
    },
    accepts(call: Call | undefined, raw?: string) {
      return (
        valid &&
        complete &&
        // Preserve read-only provisional preambles, but never a completed
        // message. On the web-enabled wire, any text conflicts with a call.
        (!terminal || (!completedMessage && (!step.web || !streamedText))) &&
        (!streamed || call !== undefined) &&
        terminalRaw === raw &&
        isDeepStrictEqual(terminal, call)
      )
    },
  }
}

function promptJson(prompt: string) {
  let context: unknown
  try {
    context = JSON.parse(prompt)
  } catch {
    throw new ModelFailure('invalid')
  }
  if (!record(context)) throw new ModelFailure('invalid')
  return context
}

export function invocationJson(prompt: string) {
  const context = promptJson(prompt)
  if (context.kind !== 'invocation') throw new ModelFailure('invalid')
  return context
}

export function splitAssignment(context: Record<string, unknown>) {
  const assignment = context.assignment
  if (
    !record(assignment) ||
    !Object.hasOwn(assignment, 'system_prompt') ||
    typeof assignment.system_prompt !== 'string'
  )
    throw new ModelFailure('invalid')
  const { system_prompt: system, ...task } = assignment
  const user: Record<string, unknown> & { assignment: typeof task } = {
    ...context,
    assignment: task,
  }
  return { system, user }
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// These are the discussion dispatcher shapes, not WorkContext assignments
// for an invocation. Only the internal discriminator selects this split.
function splitTicket(context: Record<string, unknown>) {
  const { instructions, web_history: _webHistory, ...user } = context
  const { discussion, assignment, inspection } = user
  if (
    !nonempty(instructions) ||
    !nonempty(user.step_session_id) ||
    !record(discussion) ||
    !nonempty(discussion.actor) ||
    discussion.actor === 'Assistant' ||
    discussion.actor === 'User' ||
    !nonempty(discussion.replyTo) ||
    Object.hasOwn(discussion, 'application') ||
    (Object.hasOwn(user, 'history') && !Array.isArray(user.history))
  )
    throw new ModelFailure('invalid')

  if (user.kind === 'ticket') {
    if (
      user.step !== discussion.actor ||
      !record(discussion.investigation) ||
      Object.hasOwn(discussion, 'ticket') ||
      !record(assignment) ||
      assignment.recipient !== discussion.actor ||
      !nonempty(assignment.ticket_id) ||
      ['invocation_id', 'task_id', 'run_entry', 'system_prompt'].some((key) =>
        Object.hasOwn(assignment, key),
      ) ||
      (Object.hasOwn(user, 'inspection') &&
        (!record(inspection) ||
          !exact(inspection, ['invocation', 'result']) ||
          !nonempty(inspection.invocation) ||
          typeof inspection.result !== 'string'))
    )
      throw new ModelFailure('invalid')
  } else if (
    Object.hasOwn(user, 'kind') ||
    Object.hasOwn(user, 'assignment') ||
    Object.hasOwn(user, 'inspection') ||
    Object.hasOwn(discussion, 'investigation') ||
    !record(discussion.ticket) ||
    !nonempty(discussion.ticket.id)
  )
    throw new ModelFailure('invalid')
  return { system: instructions, user }
}

function historyPair(
  step: Pick<StepWire, 'tools' | 'ids'> & { web: boolean },
  entry: Record<string, unknown>,
  key: 'nativeRead' | 'nativeWeb',
): Pair {
  const { feedback, [key]: prior } = entry
  if (!exact(entry, [key, 'feedback']) || !record(prior) || !record(feedback))
    throw new ModelFailure('invalid')
  const name =
    key === 'nativeRead' && exact(prior, ['callId', 'path'])
      ? readTool
      : key === 'nativeWeb' &&
          prior.kind === 'search' &&
          exact(prior, ['callId', 'kind', 'query'])
        ? searchTool
        : key === 'nativeWeb' &&
            prior.kind === 'fetch' &&
            exact(prior, ['callId', 'kind', 'url'])
          ? fetchTool
          : undefined
  if (!name) throw new ModelFailure('invalid')
  const arg = argumentKeys[name]
  const call = checkedCall(step, name, prior.callId, { [arg]: prior[arg] })
  const output =
    exact(feedback, ['result']) && typeof feedback.result === 'string'
      ? feedback.result
      : exact(feedback, ['error']) && typeof feedback.error === 'string'
        ? JSON.stringify(feedback)
        : undefined
  if (
    !call ||
    output === undefined ||
    (step.web && Buffer.byteLength(output) > maxFeedbackBytes)
  )
    throw new ModelFailure('invalid')
  step.ids.add(call.callId)
  return { ...call, output }
}

export function stepWire(
  prompt: string,
  model: string,
  options: Pick<ModelInput, 'promptKind' | 'nativeRead' | 'nativeWeb'>,
  variant?: Record<string, unknown>,
) {
  const repair = options.promptKind === 'repair-step'
  const ticket = options.promptKind === 'ticket-step'
  const web = options.nativeWeb === true
  if ((repair || ticket) && (!web || options.nativeRead === true))
    throw new ModelFailure('invalid')
  const context = repair || ticket ? promptJson(prompt) : invocationJson(prompt)
  const access = context.access
  const canRead =
    !repair &&
    !ticket &&
    options.nativeRead === true &&
    record(access) &&
    Array.isArray(access.read) &&
    access.read.length > 0 &&
    access.read.every((grant) => typeof grant === 'string' && grant.trim())
  const tools: ToolName[] = []
  if (canRead) tools.push(readTool)
  if (web) tools.push(searchTool, fetchTool)
  if (!tools.length) return undefined
  if (web && !uniqueJsonKeys(prompt)) throw new ModelFailure('invalid')
  const pairs: Pair[] = []
  const ids = new Set<string>()
  const historyScope = { tools, ids, web }
  const { system, user } = ticket
    ? splitTicket(context)
    : splitAssignment(context)
  if (ticket) {
    if (Object.hasOwn(context, 'web_history')) {
      if (!Array.isArray(context.web_history)) throw new ModelFailure('invalid')
      for (const entry of context.web_history) {
        if (!record(entry)) throw new ModelFailure('invalid')
        pairs.push(historyPair(historyScope, entry, 'nativeWeb'))
      }
    }
  } else {
    const { assignment } = user
    if (
      !record(assignment) ||
      (context.kind === 'invocation'
        ? Object.hasOwn(assignment, 'ticket_id')
        : !repair ||
          context.kind !== 'ticket' ||
          !nonempty(assignment.ticket_id))
    )
      throw new ModelFailure('invalid')
    if (Object.hasOwn(context, 'history')) {
      if (!Array.isArray(context.history)) throw new ModelFailure('invalid')
      user.history = context.history.filter((entry: unknown) => {
        if (!record(entry)) return true
        const key = Object.hasOwn(entry, 'nativeRead')
          ? 'nativeRead'
          : Object.hasOwn(entry, 'nativeWeb')
            ? 'nativeWeb'
            : undefined
        if (!key) return true
        pairs.push(historyPair(historyScope, entry, key))
        return false
      })
    }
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
  return {
    system,
    user: JSON.stringify(user),
    pairs,
    ids,
    model,
    reasoning,
    tools,
    web,
  }
}

export type StepWire = NonNullable<ReturnType<typeof stepWire>>

export function stepContext(event: Context, step: StepWire) {
  const tools: Context['tools'] = {}
  for (const name of step.tools) {
    const tool = event.tools[name]
    if (!tool) throw new ModelFailure('invalid')
    tools[name] = tool
  }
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
            name: pair.name,
            input: pair.input,
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: pair.callId,
            name: pair.name,
            result: { type: 'text', value: pair.output },
          },
        ],
      },
    ]),
  ]
  event.tools = tools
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
    tools: stepTools
      .filter(({ name }) => step.tools.includes(name))
      .map((tool) => ({
        type: 'function',
        ...tool,
        strict: false,
      })),
    ...(body.tool_choice === undefined ? {} : { tool_choice: 'auto' }),
  })
}
