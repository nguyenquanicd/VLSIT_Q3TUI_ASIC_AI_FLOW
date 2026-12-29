import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type { Plugin } from '@opencode/plugin'
import type { OpenCode } from '@opencode/sdk'
import { gatewayModel, gatewayProvider, observeUsage } from './inference'

const agent = 'q3-step'
const tool = 'q3_read_artifact'
const gateway = 'https://step-gateway.example.invalid/v1'
const endpoint = `${gateway}/chat/completions`
const model = { providerID: 'openai', id: gatewayModel }
const description =
  'Read a concrete artifact path authorized for this assignment.'
const parameters = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
  additionalProperties: false,
} as const
const wireTool = {
  type: 'function',
  function: { name: tool, description, parameters, strict: false },
}
const maxArtifactBytes = 16_384
const maxWireBytes = 65_536
const maxTimeMs = 15_000

type Assignment = {
  instructions: string
  assignment: string
  signal: AbortSignal
  // In production this boundary would be owned by the parent invocation.
  // `read` has TaskPlugin.read semantics: no standalone filesystem authority.
  active: () => boolean
  read: (path: string) => string
}

type Receipt = { id: string; path: string; content: string }
type Observation = Parameters<typeof observeUsage>[1]
type Usage = Observation & {
  tokens?: { input?: number; output?: number }
}

function fail(reason: string): never {
  throw new Error(`Native STEP: ${reason}.`)
}

function bytes(text: string) {
  return Buffer.byteLength(text)
}

function pathOf(input: unknown) {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.keys(input).length !== 1 ||
    !('path' in input) ||
    typeof input.path !== 'string' ||
    !input.path ||
    bytes(input.path) > 1024
  )
    fail('invalid read arguments')
  return input.path
}

function exactWire(
  raw: string,
  input: Assignment,
  receipt: Receipt | undefined,
) {
  const messages: unknown[] = [
    { role: 'system', content: input.instructions },
    { role: 'user', content: input.assignment },
  ]
  if (receipt) {
    messages.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: receipt.id,
            type: 'function',
            function: {
              name: tool,
              arguments: JSON.stringify({ path: receipt.path }),
            },
          },
        ],
      },
      { role: 'tool', tool_call_id: receipt.id, content: receipt.content },
    )
  }
  return isDeepStrictEqual(JSON.parse(raw), {
    model: gatewayModel,
    messages,
    tools: receipt ? [] : [wireTool],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 1024,
    store: false,
    ...(receipt ? {} : { parallel_tool_calls: false }),
  })
}

function bounded(response: Response, signal: AbortSignal) {
  let size = 0
  const body = response.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > maxWireBytes) fail('response byte limit')
        controller.enqueue(chunk)
      },
    }),
    { signal },
  )
  return new Response(body, {
    status: response.status,
    headers: response.headers,
  })
}

async function untilAbort<T>(request: Promise<T>, signal: AbortSignal) {
  const { promise, reject } = Promise.withResolvers<never>()
  using _listener = addAbortListener(signal, () => reject(signal.reason))
  return await Promise.race([request, promise])
}

// Use a dedicated SDK host configured with these options, a disposable
// database and a neutral private location. This does not route production
// STEP inference. The SDK alone owns continuation after a native tool call.
export function stepNative(
  directory: string,
  transport: (request: Request) => Promise<Response>,
) {
  let current:
    | {
        id: string
        input: Assignment
        signal: AbortSignal
        receipt?: Receipt
        called: boolean
        usage: Usage[]
      }
    | undefined

  function bound(id: string, selected: string) {
    const turn = current
    if (!turn || turn.id !== id || selected !== agent) fail('unbound session')
    turn.signal.throwIfAborted()
    if (!turn.input.active()) fail('stale assignment')
    return turn
  }

  const plugin: Plugin.Plugin = {
    id: agent,
    async setup(ctx) {
      await ctx.agent.transform((editor) => {
        editor.update(agent, (item) => {
          item.mode = 'primary'
        })
        editor.default(agent)
      })
      await ctx.websearch.transform((editor) => editor.default.set(false))
      await ctx.provider.transform((editor) => {
        editor.update('openai', (provider) => {
          provider.settings = {
            ...provider.settings,
            transport: 'http',
            encoding: 'none',
          }
        })
        gatewayProvider(editor, gateway, true)
      })
      await ctx.tool.transform((editor) => {
        for (const entry of editor.list()) editor.remove(entry.id)
        editor.add({
          name: tool,
          description,
          options: { codemode: false },
          input: parameters,
          async execute(input, context) {
            const turn = bound(context.sessionID, context.agent)
            if (turn.called || turn.usage.length !== 1) fail('tool call limit')
            turn.called = true
            const path = pathOf(input)
            context.signal.throwIfAborted()
            let content: string
            try {
              content = turn.input.read(path)
            } catch {
              fail('artifact read denied')
            }
            bound(context.sessionID, context.agent)
            context.signal.throwIfAborted()
            if (bytes(content) > maxArtifactBytes) fail('artifact byte limit')
            turn.receipt = { id: context.id, path, content }
            return { content }
          },
        })
      })
      await ctx.tool.hook('execute.before', (event) => {
        bound(event.sessionID, event.agent)
        if (event.tool !== tool || event.codemode) fail('tool denied')
      })
      await ctx.session.hook('title', (event) => {
        event.result = 'Q3 STEP'
      })
      await ctx.session.hook('retry', (event) => {
        event.decision = { retry: false }
      })
      await ctx.session.hook('context', (event) => {
        const { input, receipt, usage } = bound(event.sessionID, event.agent)
        const history = event.messages
        event.system = [{ type: 'text', text: input.instructions }]
        event.messages = [
          { role: 'user', content: [{ type: 'text', text: input.assignment }] },
        ]
        for (const name of Object.keys(event.tools))
          if (name !== tool || usage.length !== 0) delete event.tools[name]
        event.options = { maxTokens: 1024, parallelToolCalls: false }
        if (!usage.length) return
        if (usage.length !== 1 || !receipt) fail('continuation denied')
        let replayed = 0
        for (const message of history) {
          if (message.role !== 'assistant' && message.role !== 'tool') continue
          const parts = message.content.filter((part) => {
            if (part.type !== 'tool-call' && part.type !== 'tool-result')
              return false
            if (part.id !== receipt.id || part.name !== tool)
              fail('unexpected tool history')
            return true
          })
          if (parts.length) {
            replayed += parts.length
            // Preserve the SDK's native call/result, never pre-tool prose.
            if (message.role === 'assistant')
              event.messages.push({
                role: 'assistant',
                content: message.content.filter((p) => p.type === 'tool-call'),
              })
            else event.messages.push({ role: 'tool', content: message.content })
          }
        }
        if (replayed !== 2) fail('missing native tool history')
      })
      await ctx.session.hook('http.request', async (event) => {
        event.response = new Response(null, { status: 403 })
        if (
          event.kind !== 'primary' ||
          event.model.providerID !== model.providerID ||
          event.model.id !== model.id ||
          event.request.method !== 'POST' ||
          event.request.url !== endpoint
        )
          return
        try {
          bound(event.sessionID, event.agent)
          const raw = await event.request.text()
          const turn = bound(event.sessionID, event.agent)
          if (turn.usage.length >= 2 || (turn.usage.length && !turn.receipt))
            return
          if (
            bytes(raw) > maxWireBytes ||
            !exactWire(raw, turn.input, turn.receipt)
          )
            return
          bound(event.sessionID, event.agent)
          const attempt = { reported: { input: false, output: false } }
          turn.usage.push(attempt)
          const response = await untilAbort(
            transport(
              new Request(endpoint, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: raw,
                signal: turn.signal,
                redirect: 'error',
              }),
            ),
            turn.signal,
          )
          bound(event.sessionID, event.agent)
          if (response.ok)
            event.response = observeUsage(
              bounded(response, turn.signal),
              attempt,
            )
        } catch {
          // Hook errors and foreign responses never fall back to SDK fetch.
        }
      })
    },
  }
  const options: OpenCode.CreateOptions = {
    models: { fetch: false, snapshot: true },
    config: {
      directory,
      project: false,
      claude: false,
      content: JSON.stringify({
        compaction: { background: false },
        plugins: ['-opencode.browser'],
        policies: [{ action: 'skill.use', resource: '*', effect: 'deny' }],
      }),
    },
    instructions: { claude: false },
    log: { emit: () => {} },
    plugins: [plugin],
    fetch: async () => new Response(null, { status: 403 }),
  }

  let running = false
  async function run(host: OpenCode.Interface, input: Assignment) {
    if (running) fail('session already running')
    if (!input.instructions || !input.assignment) fail('missing context')
    if (bytes(input.instructions) + bytes(input.assignment) > maxArtifactBytes)
      fail('context byte limit')
    if (!input.active()) fail('stale assignment')
    input.signal.throwIfAborted()
    const stop = new AbortController()
    const signal = AbortSignal.any([
      input.signal,
      stop.signal,
      AbortSignal.timeout(maxTimeMs),
    ])
    running = true
    let sessionID: string | undefined
    try {
      const session = await host.sessions.create(
        {
          title: 'Q3 STEP',
          agent,
          model,
          location: { directory },
          permissions: [
            { action: '*', resource: '*', effect: 'deny' },
            { action: tool, resource: '*', effect: 'allow' },
          ],
        },
        { signal },
      )
      sessionID = session.id
      const turn = {
        id: sessionID,
        signal,
        input,
        called: false,
        usage: [] as Usage[],
      }
      current = turn
      let text = ''
      let finished = false
      let offered = false
      let toolInputs = 0
      const events = host.events.subscribe({
        signal,
        types: [
          'session.text.delta',
          'session.step.ended',
          'session.tool.input.started',
          'session.execution.failed',
          'session.execution.interrupted',
          'session.execution.succeeded',
          'session.retry.scheduled',
        ],
      })
      for await (const event of events) {
        if (event.type === 'server.connected') {
          if (offered) break
          offered = true
          await host.sessions.prompt(
            { sessionID, text: input.assignment },
            { signal },
          )
          continue
        }
        if (event.data.sessionID !== sessionID) continue
        bound(sessionID, agent)
        if (event.type === 'session.tool.input.started') {
          if (++toolInputs > 1) fail('tool call limit')
        } else if (event.type === 'session.text.delta') {
          text += event.data.delta
          if (bytes(text) > maxArtifactBytes) fail('text byte limit')
        } else if (event.type === 'session.step.ended') {
          const observation = turn.usage.find((item) => !item.tokens)
          if (!observation) fail('unmetered step')
          const { tokens, finish } = event.data
          observation.tokens = {
            ...(observation.reported.input && { input: tokens.input }),
            ...(observation.reported.output && { output: tokens.output }),
          }
          finished = finish === 'stop'
          if (!finished) text = ''
        } else if (event.type === 'session.execution.succeeded') {
          if (
            !finished ||
            !turn.usage.length ||
            (toolInputs > 0 && turn.usage.length !== 2)
          )
            fail('incomplete execution')
          return {
            text,
            usage: turn.usage.map(({ tokens, charge }) => ({ tokens, charge })),
          }
        } else {
          break
        }
      }
      signal.throwIfAborted()
      fail('execution failed')
    } finally {
      current = undefined
      stop.abort()
      if (sessionID) {
        await host.sessions
          .interrupt({ sessionID }, { signal: AbortSignal.timeout(1000) })
          .catch(() => {})
        await host.sessions
          .remove({ sessionID }, { signal: AbortSignal.timeout(1000) })
          .catch(() => {})
      }
      running = false
    }
  }
  return { options, run }
}
