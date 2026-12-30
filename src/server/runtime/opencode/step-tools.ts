import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import { resolveStepWebProposal } from '../models/step-web-policy'
import { ModelFailure, type ModelInput, type ModelReply } from '../models/types'

const readTool = 'q3_read_artifact'
const searchTool = 'q3_web_search'
const fetchTool = 'q3_web_fetch'
export type StepToolName =
  typeof readTool | typeof searchTool | typeof fetchTool
export type StepCall =
  | { name: typeof readTool; callId: string; input: { path: string } }
  | { name: typeof searchTool; callId: string; input: { query: string } }
  | { name: typeof fetchTool; callId: string; input: { url: string } }
type Pair = StepCall & { output: string }
type CallScope = {
  tools: readonly StepToolName[]
  ids: ReadonlySet<string>
}
export type WireCall = { name: string; callId: string; raw: string }
type WireResult = WireCall | 'text' | undefined
export type StepEnvelope = {
  // A false result also excludes the frame from metering.
  observe(frame: unknown, raw: string, event?: string): false | undefined
  evidence(): WireResult
}
export type SdkStepCall = {
  name: string | undefined
  callId: string
  input: unknown
  raw: string | undefined
}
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
export const maxArgumentsBytes = 50 * 1024

declare const hook: Plugin.Context['session']['hook']
type Context = Parameters<Parameters<typeof hook<'context'>>[1]>[0]
type ToolEditor = Parameters<
  Parameters<Plugin.Context['tool']['transform']>[0]
>[0]

export function record(value: unknown): value is Record<string, unknown> {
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

function allowsStepCall(
  step: CallScope,
  name: unknown,
  id: unknown,
): id is string {
  return (
    step.tools.some((tool) => tool === name) &&
    validCallId(id) &&
    !step.ids.has(id)
  )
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
export function uniqueJsonKeys(raw: string) {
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
  step: CallScope,
  name: unknown,
  callId: unknown,
  input: unknown,
): StepCall | undefined {
  if (!allowsStepCall(step, name, callId) || !record(input)) return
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
  step: CallScope,
  name: unknown,
  id: unknown,
  input: unknown,
  raw: string | undefined,
) {
  if (isDeepStrictEqual(parseArguments(name, raw), input))
    return checkedCall(step, name, id, input)
}

// Wire observers only veto: the only candidate comes from session.tool.called.
// Compare exact evidence before decoding the SDK's raw arguments once.
export function acceptStepResponse(
  step: CallScope,
  wire: WireResult,
  sdk: SdkStepCall | undefined,
): StepCall | 'text' | undefined {
  if (!sdk) return wire === 'text' ? 'text' : undefined
  if (
    wire &&
    wire !== 'text' &&
    sdk.name === wire.name &&
    sdk.callId === wire.callId &&
    sdk.raw === wire.raw
  )
    return typedCall(step, sdk.name, sdk.callId, sdk.input, sdk.raw)
}

export function callReply(
  call: StepCall,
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
  step: CallScope & { ids: Set<string>; web: boolean },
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

type StepOptions = Pick<ModelInput, 'promptKind' | 'nativeRead' | 'nativeWeb'>

export function hasStepToolOptIn(input: StepOptions) {
  return (
    (input.promptKind === 'ordinary-step' &&
      (input.nativeRead === true || input.nativeWeb === true)) ||
    ((input.promptKind === 'repair-step' ||
      input.promptKind === 'ticket-step') &&
      input.nativeWeb === true)
  )
}

// Transport eligibility and effect authorization belong to the caller. These
// flags only select proposal definitions for a recognized internal prompt kind.
export function selectStepTools(prompt: string, options: StepOptions) {
  if (!hasStepToolOptIn(options)) return undefined
  const repair = options.promptKind === 'repair-step'
  const ticket = options.promptKind === 'ticket-step'
  const web = options.nativeWeb === true
  if ((repair || ticket) && options.nativeRead === true)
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
  const tools: StepToolName[] = []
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
  return {
    system,
    user: JSON.stringify(user),
    pairs,
    ids,
    tools,
    web,
  }
}

type StepToolContext = NonNullable<ReturnType<typeof selectStepTools>>

export function registerStepTools(
  editor: Pick<ToolEditor, 'list' | 'remove' | 'add'>,
  enabled: boolean,
) {
  for (const tool of editor.list()) editor.remove(tool.id)
  if (!enabled) return
  for (const { name, description, parameters } of stepTools)
    editor.add({
      name,
      description,
      input: parameters,
      options: { codemode: false },
      async execute() {
        // Registration supplies definitions, never effects or feedback.
        throw new ModelFailure('invalid')
      },
    })
}

export function stepContext(
  event: Pick<Context, 'system' | 'messages' | 'tools'>,
  step: StepToolContext,
) {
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
}
