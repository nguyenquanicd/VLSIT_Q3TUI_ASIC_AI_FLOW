import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentHost, AgentTurn } from '../../src/server/assistant/agent'
import { agentRuntime } from '../../src/server/runtime/opencode/agent'
import type { settings } from '../../src/server/workspace/settings'

export const cleanup: (() => unknown)[] = []

export type Call = { name: string; arguments: unknown; promptTokens?: number }
/** A reply whose stream stays open until released. */
type Held = { text: string; until: Promise<void> }

export const offered = (body = '{}'): string[] =>
  (JSON.parse(body).tools ?? []).map(
    (tool: { function: { name: string } }) => tool.function.name,
  )

/** An OpenAI-compatible gateway that answers each request from a script. */
export function gateway(script: (Call | Held | string | number)[]) {
  const requests: { authorization: string | null; body: string }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push({
        authorization: request.headers.get('authorization'),
        body: await request.text(),
      })
      const next = script.shift() ?? 'Done.'
      if (typeof next === 'number')
        return new Response('{"error":{"message":"refused"}}', { status: next })
      const held =
        typeof next === 'object' && 'until' in next ? next : undefined
      const call = typeof next === 'object' && 'name' in next ? next : undefined
      const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
        `data: ${JSON.stringify({
          id: 'c',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`
      const body = call
        ? chunk(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${requests.length}`,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                },
              ],
            },
            null,
          ) +
          chunk({}, 'tool_calls', {
            prompt_tokens: call.promptTokens ?? 7,
            completion_tokens: 3,
          })
        : chunk({ role: 'assistant', content: held?.text ?? next }, null) +
          chunk({}, 'stop', { prompt_tokens: 7, completion_tokens: 3 })
      const stream =
        held &&
        new ReadableStream({
          async start(controller) {
            const end = body.indexOf('\n\n') + 2
            controller.enqueue(new TextEncoder().encode(body.slice(0, end)))
            await held.until
            controller.enqueue(
              new TextEncoder().encode(`${body.slice(end)}data: [DONE]\n\n`),
            )
            controller.close()
          },
        })
      return new Response(stream || `${body}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  cleanup.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}/v1`, requests }
}

export function harness(url: string, entry?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'q3-agent-test-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'project')
  mkdirSync(root)
  process.env.TEST_AGENT_KEY = 'fixture-key'
  cleanup.push(() => delete process.env.TEST_AGENT_KEY)
  const connections: Record<string, unknown> = {
    team: {
      provider: 'openai-compatible',
      base_url: url,
      credential_env: 'TEST_AGENT_KEY',
      stream_usage: true,
    },
  }
  const config = {
    async get() {
      return { layer: 'user', connections }
    },
  } as unknown as ReturnType<typeof settings>
  const agent = agentRuntime(join(dir, 'user'), root, config, entry)
  cleanup.push(() => agent.close())
  const log = {
    text: '',
    sessions: [] as string[],
    calls: 0,
    usage: [] as unknown[],
    starts: [] as { name: string; input: unknown }[],
    ends: [] as {
      id: string
      status: string
      output?: string
      diff?: unknown
    }[],
    asks: [] as unknown[],
  }
  const host: AgentHost = {
    session: (id) => void log.sessions.push(id),
    scratch() {},
    delivered() {},
    async beforeCall() {
      log.calls++
    },
    usage: (_, usage) => void log.usage.push(usage.tokens),
    text(delta) {
      log.text += delta
    },
    toolStart: (call) => void log.starts.push(call),
    toolEnd: (call) => void log.ends.push(call),
    async evaluate({ action }) {
      return { effect: action === 'read' ? 'allow' : 'ask' }
    },
    async permission(ask) {
      log.asks.push(ask)
      return { reply: 'once' }
    },
    async execute(name, _, input) {
      return { content: `${name} ${JSON.stringify(input)}` }
    },
  }
  const turn = (prompt: string, agentSessionId?: string): AgentTurn => ({
    connectionId: 'team',
    modelId: 'fixture',
    ...(agentSessionId && { agentSessionId }),
    prompt,
    history: 'SEEDED-HISTORY',
    missed: '',
    instructions: 'ASSISTANT-INSTRUCTIONS',
    tools: [
      {
        name: 'q3_probe',
        description: 'Probe',
        input: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
      },
    ],
    signal: AbortSignal.timeout(60000),
  })
  return { agent, root, host, log, turn, dir, connections }
}

export async function eventually(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw Error('Condition not reached')
}

/** Run a script of this test as its own process with a private home. */
export function isolated(
  dir: string,
  name: string,
  source: string,
  args: string[],
) {
  const path = join(dir, `${name}.ts`)
  writeFileSync(path, source)
  const home = join(dir, `${name}-home`)
  const child = Bun.spawn([process.execPath, path, ...args], {
    cwd: dir,
    env: {
      HOME: home,
      PATH: '/usr/bin:/bin',
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_STATE_HOME: join(home, 'state'),
    },
    stdout: 'ignore',
    stderr: 'inherit',
  })
  cleanup.push(() => child.kill())
  return child.exited
}

export const module = (path: string) =>
  JSON.stringify(Bun.resolveSync(path, import.meta.dir))

/** An SDK-shaped test double: record model refs without running inference. */
export function catalogWorker(dir: string) {
  const entry = join(dir, 'catalog-worker.ts')
  const log = join(dir, 'catalog-worker.jsonl')
  writeFileSync(
    entry,
    `import { appendFileSync } from 'node:fs'
import { runAgentWorker } from ${module('../../src/server/runtime/opencode/agent-worker')}
const record = (method, model) => appendFileSync(
  ${JSON.stringify(log)}, JSON.stringify({ method, model }) + '\\n'
)
let session
let credentials = []
const model = (providerID, id, variants) => ({
  providerID, id, variants, type: 'chat', enabled: true, cost: []
})
const variant = (id, reasoningEffort = id) => ({ id, settings: { reasoningEffort } })
runAgentWorker(async () => ({
  credential: {
    async list() { return credentials },
    async create({ integrationID, value }) {
      credentials = [{ active: true, integrationID, value }]
    },
  },
  model: {
    async list() {
      return { data: [
        model('anthropic', 'fixture', [variant('stale')]),
        model('openai', 'other', [variant('stale')]),
        model('openai', 'fixture', [
          variant('low'), variant('high'), { id: 'old-tier' },
        ]),
      ] }
    },
  },
  sessions: {
    async get() { return session },
    async interrupt() {},
    async create({ location, model }) {
      record('create', model)
      session = { id: 'fixture-session', location }
      return session
    },
    async switchModel({ model }) { record('switchModel', model) },
    async prompt() { record('prompt') },
  },
  events: {
    async *subscribe() {
      yield { type: 'server.connected' }
      yield { type: 'session.inbox.delivered', data: { sessionID: session.id } }
      yield { type: 'session.execution.succeeded', data: { sessionID: session.id } }
    },
  },
  async close() {},
}))
`,
  )
  return { entry, log }
}

export const sessionFiles = (root: string) => {
  const directory = join(root, '.q3studio', 'state', 'assistant')
  return readdirSync(directory).map((name) => join(directory, name))
}

export async function disposeWorkers() {
  for (const close of cleanup.splice(0).reverse()) await close()
}
