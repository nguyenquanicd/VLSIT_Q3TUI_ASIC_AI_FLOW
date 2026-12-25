import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  AgentFailure,
  type AgentHost,
  type AgentTurn,
} from '../../src/server/assistant/agent'
import { permissionPolicy } from '../../src/server/assistant/policy'
import {
  agentRuntime,
  shellEnvironment,
} from '../../src/server/runtime/opencode/agent'
import {
  isParentMessage,
  isWorkerMessage,
} from '../../src/server/runtime/opencode/agent-protocol'
import {
  connectionKey,
  integrationId,
  privateDirectory,
  removeSessions,
  removeWorkerDirectory,
  shareRefreshLocks,
} from '../../src/server/runtime/opencode/hosts'
import { modelSender } from '../../src/server/runtime/opencode/model'
import { initializeProject } from '../../src/server/workspace/project'
import type { settings } from '../../src/server/workspace/settings'
import { checkAssistantServer } from '../fixtures/assistant-server'

const linux = test.skipIf(process.platform !== 'linux')
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('IPC messages outside the protocol are refused', () => {
  expect(isWorkerMessage({ type: 'done', id: 'a' })).toBe(true)
  expect(isParentMessage({ type: 'abort', id: 'a' })).toBe(true)
  for (const message of [
    null,
    { type: 'done' },
    { type: 'done', id: 'a', extra: 1 },
    { type: 'call', id: 'a', seq: 1, method: 'approve', data: {} },
    { type: 'event', id: 'a', name: 'text', data: 5 },
    { type: 'turn', id: 'a', turn: {} },
  ]) {
    expect(isWorkerMessage(message)).toBe(false)
    expect(isParentMessage(message)).toBe(false)
  }
})

test('shell commands get the user environment without credentials', () => {
  const env = shellEnvironment(
    {
      HOME: '/home/user',
      PATH: '/usr/bin',
      TEAM_KEY: 'secret',
      CLAUDE_CONFIG_DIR: '/private',
      Q3_AGENT_DATABASE: '/private/agent.db',
    },
    { team: { provider: 'openai', credential_env: 'TEAM_KEY' } },
  )
  expect(env).toEqual({ HOME: '/home/user', PATH: '/usr/bin' })
})

type Call = { name: string; arguments: unknown; promptTokens?: number }
/** A reply whose stream stays open until released. */
type Held = { text: string; until: Promise<void> }

const offered = (body = '{}'): string[] =>
  (JSON.parse(body).tools ?? []).map(
    (tool: { function: { name: string } }) => tool.function.name,
  )

/** An OpenAI-compatible gateway that answers each request from a script. */
function gateway(script: (Call | Held | string | number)[]) {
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

function harness(url: string, entry?: string) {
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

linux(
  'the worker runs working and Q3 tools under server permissions and resumes its session',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'one' } },
      {
        name: 'shell',
        arguments: {
          command:
            'printf "%s|%s|%s" "$HOME" "$TEST_AGENT_KEY" "$CLAUDE_CONFIG_DIR" > env.txt',
          description: 'Record environment',
        },
      },
      'Finished.',
      'Again.',
    ])
    const t = harness(model.url)
    const claudeDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = '/private/claude'
    cleanup.push(() => {
      if (claudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = claudeDir
    })
    await t.agent.start(t.turn('Do it'), t.host).done
    expect(t.log.text).toBe('Finished.')
    expect(t.log.calls).toBe(3)
    expect(t.log.usage).toHaveLength(3)
    expect(t.log.usage[0]).toMatchObject({ input: 7, output: 3 })
    expect(t.log.starts.map((c) => c.name)).toEqual(['q3_probe', 'shell'])
    expect(t.log.ends.map((c) => c.status)).toEqual(['completed', 'completed'])
    expect(t.log.ends[0]?.output).toContain('q3_probe')
    expect(t.log.asks).toMatchObject([{ action: 'shell' }])
    // The user's HOME reaches the shell, not the worker's private one, and
    // neither the configured credential nor CLAUDE_CONFIG_DIR does.
    expect(readFileSync(join(t.root, 'env.txt'), 'utf8')).toBe(
      `${process.env.HOME}||`,
    )
    const [first] = model.requests
    expect(first?.authorization).toBe('Bearer fixture-key')
    expect(first?.body).toContain('ASSISTANT-INSTRUCTIONS')
    expect(first?.body).toContain('SEEDED-HISTORY')
    expect(offered(first?.body).sort()).toEqual(
      expect.arrayContaining(['edit', 'q3_probe', 'read', 'shell', 'write']),
    )
    for (const name of ['subagent', 'execute', 'skill', 'websearch'])
      expect(offered(first?.body)).not.toContain(name)
    expect(first?.body).not.toContain('## Code Mode tools')
    expect(first?.body).not.toContain('available_skills')
  },
  90000,
)

linux(
  'a reopened worker resumes the SDK session with earlier tool results',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'remember-this' } },
      'First.',
      'Second.',
    ])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    await t.agent.close()
    const config = {
      async get() {
        return {
          layer: 'user',
          connections: {
            team: {
              provider: 'openai-compatible',
              base_url: model.url,
              credential_env: 'TEST_AGENT_KEY',
            },
          },
        }
      },
    } as unknown as ReturnType<typeof settings>
    const reopened = agentRuntime(join(t.dir, 'user'), t.root, config)
    cleanup.push(() => reopened.close())
    await reopened.start(t.turn('Two', session), t.host).done
    expect(t.log.sessions).toEqual([session, session])
    const last = model.requests.at(-1)?.body ?? ''
    expect(last).toContain('remember-this')
    expect(last).not.toContain('SEEDED-HISTORY\\n\\nTwo')
  },
  90000,
)

linux(
  'a different account never resumes the earlier SDK session',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'first-account-output' } },
      'First.',
      'Second.',
    ])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    // The same connection now presents another account's key.
    process.env.TEST_AGENT_KEY = 'second-account-key'
    await t.agent.start(t.turn('Two', session), t.host).done
    expect(t.log.sessions[1]).not.toBe(session)
    const last = model.requests.at(-1)
    expect(last?.authorization).toBe('Bearer second-account-key')
    expect(last?.body).toContain('SEEDED-HISTORY')
    expect(last?.body).not.toContain('first-account-output')
  },
  90000,
)

linux(
  'a stored API key stays in the connection store and a replaced one applies next',
  async () => {
    const model = gateway(['First.', 'Second.', 'Unused.'])
    const t = harness(model.url)
    const config = {
      provider: 'openai-compatible' as const,
      base_url: model.url,
      stream_usage: true,
    }
    t.connections.team = config
    const directory = await privateDirectory(
      join(t.dir, 'user'),
      connectionKey('team', config),
    )
    const seed = join(t.dir, 'seed.ts')
    writeFileSync(
      seed,
      `import { OpenCode } from ${JSON.stringify(Bun.resolveSync('@opencode/sdk', import.meta.dir))}
const host = await OpenCode.create({
  database: { path: process.argv[2] },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
})
const old = await host.credential.list()
const added = await host.credential.create({ integrationID: process.argv[3], value: { type: 'key', key: process.argv[4] }, activate: true })
for (const entry of old) if (entry.id !== added.id) await host.credential.remove({ credentialID: entry.id })
await host.close()
process.exit(0)
`,
    )
    const store = async (key: string) => {
      const home = join(t.dir, 'seed-home')
      const child = Bun.spawn(
        [
          process.execPath,
          seed,
          join(directory, 'accounts.db'),
          integrationId(config),
          key,
        ],
        {
          cwd: t.dir,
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
        },
      )
      expect(await child.exited).toBe(0)
    }
    await store('STORED-FIRST')
    await t.agent.start(t.turn('One'), t.host).done
    await store('STORED-SECOND')
    await t.agent.start(t.turn('Two', t.log.sessions[0]), t.host).done
    expect(model.requests.map((r) => r.authorization)).toEqual([
      'Bearer STORED-FIRST',
      'Bearer STORED-SECOND',
    ])
    // A new key is a new account.
    expect(t.log.sessions[1]).not.toBe(t.log.sessions[0])
    const state = join(t.root, '.q3studio', 'state', 'assistant')
    for (const name of readdirSync(state))
      expect(readFileSync(join(state, name)).includes('STORED-')).toBe(false)
  },
  90000,
)

linux(
  'a worker writes no transpiler cache and leaves no temporary directory',
  async () => {
    const model = gateway(['Done.'])
    const t = harness(model.url)
    let temporary = ''
    await t.agent.start(t.turn('One'), {
      ...t.host,
      scratch(directory) {
        temporary = join(directory, '..')
      },
    }).done
    expect([...new Bun.Glob('**/*.pile').scanSync(temporary)]).toEqual([])
    await t.agent.close()
    // Long enough for the SDK's helper process to exit after its worker.
    await Bun.sleep(1000)
    expect(existsSync(temporary)).toBe(false)
  },
  90000,
)

linux(
  'the login reader resolves a stored key of each key provider',
  async () => {
    const t = harness('http://127.0.0.1:1')
    const database = join(t.dir, 'keys.db')
    const source = `import { OpenCode } from ${JSON.stringify(Bun.resolveSync('@opencode/sdk', import.meta.dir))}
import { loginStore } from ${JSON.stringify(Bun.resolveSync('../../src/server/runtime/opencode/agent-login', import.meta.dir))}
const host = await OpenCode.create({
  database: { path: process.argv[2] },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
})
const providers = ['openai', 'anthropic', 'openrouter']
for (const id of providers)
  await host.credential.create({ integrationID: id, value: { type: 'key', key: 'key-' + id }, activate: true })
await host.close()
const logins = loginStore(process.argv[2])
for (const id of providers)
  if ((await logins.resolve(id)).key !== 'key-' + id) process.exit(1)
await logins.close()
process.exit(0)
`
    const script = join(t.dir, 'keys.ts')
    writeFileSync(script, source)
    const home = join(t.dir, 'keys-home')
    const child = Bun.spawn([process.execPath, script, database], {
      cwd: t.dir,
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
    expect(await child.exited).toBe(0)
  },
  90000,
)

/** An SDK host with a fake OAuth login, run as its own process. */
function oauthHost(dir: string) {
  const path = join(dir, 'oauth-host.ts')
  const sdk = JSON.stringify(Bun.resolveSync('@opencode/sdk', import.meta.dir))
  writeFileSync(
    path,
    `import { appendFileSync } from 'node:fs'
import { OpenCode } from ${sdk}
const [database, refreshes] = process.argv.slice(2)
let context
const host = await OpenCode.create({
  database: { path: database },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
  plugins: [{
    id: 'q3fake',
    async setup(ctx) {
      context = ctx
      await ctx.integration.transform((editor) => {
        editor.update('q3fake', (i) => { i.name = 'Fake' })
        editor.method.update({
          integrationID: 'q3fake',
          method: { id: 'fake', type: 'oauth', label: 'Fake' },
          authorize: async () => { throw new Error('unused') },
          refresh: async (credential) => {
            appendFileSync(refreshes, 'refresh\\n')
            await Bun.sleep(1500)
            return { ...credential, access: 'fresh', refresh: 'next', expires: Date.now() + 3600000 }
          },
        })
      })
    },
  }],
})
if (process.argv[4] === 'seed')
  await host.credential.create({
    integrationID: 'q3fake',
    value: { type: 'oauth', methodID: 'fake', access: 'stale', refresh: 'first', expires: 1 },
    activate: true,
  })
else {
  for (let i = 0; !context && i < 100; i++) {
    await host.integration.list()
    await Bun.sleep(50)
  }
  process.send?.('ready')
  await new Promise((done) => process.once('message', done))
  const connection = await context.integration.connection.active('q3fake')
  const value = await context.integration.connection.resolve(connection)
  process.send?.(value.access)
}
await host.close()
process.exit(0)
`,
  )
  return path
}

async function refreshTwice(shared: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'q3-oauth-test-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const script = oauthHost(dir)
  const database = join(dir, 'accounts.db')
  const refreshes = join(dir, 'refreshes')
  writeFileSync(refreshes, '')
  const launch = (name: string, mode: string) => {
    const state = join(dir, name)
    if (shared) shareRefreshLocks(join(dir, 'user'), state)
    const ready = Promise.withResolvers<void>()
    const access = Promise.withResolvers<string>()
    const child = Bun.spawn(
      [process.execPath, script, database, refreshes, mode],
      {
        cwd: dir,
        env: {
          HOME: dir,
          PATH: '/usr/bin:/bin',
          XDG_CONFIG_HOME: join(state, 'config'),
          XDG_DATA_HOME: join(state, 'data'),
          XDG_CACHE_HOME: join(state, 'cache'),
          XDG_STATE_HOME: state,
        },
        stdout: 'ignore',
        stderr: 'inherit',
        ipc(message) {
          if (message === 'ready') ready.resolve()
          else access.resolve(message as string)
        },
      },
    )
    cleanup.push(() => child.kill())
    return { child, ready: ready.promise, access: access.promise }
  }
  expect(await launch('seed', 'seed').child.exited).toBe(0)
  const hosts = ['one', 'two'].map((name) => launch(name, 'use'))
  await Promise.all(hosts.map((h) => h.ready))
  for (const h of hosts) h.child.send('go')
  const access = await Promise.all(hosts.map((h) => h.access))
  expect(access).toEqual(['fresh', 'fresh'])
  return readFileSync(refreshes, 'utf8').trim().split('\n').length
}

linux(
  'hosts with separate state directories refresh an expired login once',
  async () => {
    expect(await refreshTwice(true)).toBe(1)
    // Without the shared lock the same refresh token is spent twice.
    expect(await refreshTwice(false)).toBe(2)
  },
  90000,
)

linux(
  'the lock link replaces a private directory and leaves the target',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-lock-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const home = join(dir, 'user')
    const state = join(dir, 'state')
    const link = join(state, 'opencode', 'locks')
    mkdirSync(link, { recursive: true })
    shareRefreshLocks(home, state)
    shareRefreshLocks(home, state)
    expect(readlinkSync(link)).toBe(join(home, 'credentials', 'locks'))
    writeFileSync(join(link, 'held'), '')
    // Removing a worker's temporary state must not release shared locks.
    rmSync(state, { recursive: true })
    expect(existsSync(join(home, 'credentials', 'locks', 'held'))).toBe(true)
    chmodSync(join(home, 'credentials', 'locks'), 0o755)
    expect(() => shareRefreshLocks(home, state)).toThrow('Private lock')
  },
)

for (const message of ['LEAVE-THAT-FILE', undefined])
  linux(
    `a permission rejected ${message ? 'with' : 'without'} a message reaches the model and the turn continues`,
    async () => {
      const model = gateway([
        {
          name: 'shell',
          arguments: { command: 'rm keep.txt', description: 'Delete' },
        },
        'Kept.',
      ])
      const t = harness(model.url)
      writeFileSync(join(t.root, 'keep.txt'), 'keep')
      await t.agent.start(t.turn('Delete it'), {
        ...t.host,
        async permission() {
          return { reply: 'reject', ...(message && { message }) }
        },
      }).done
      expect(existsSync(join(t.root, 'keep.txt'))).toBe(true)
      expect(model.requests.at(-1)?.body).toContain(
        message ?? 'The user declined this action.',
      )
      expect(t.log.text).toBe('Kept.')
    },
    90000,
  )

async function eventually(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw Error('Condition not reached')
}

for (const effect of ['ask', 'allow'] as const)
  linux(
    `created, overwritten and edited files report their diff when the policy says ${effect}`,
    async () => {
      const model = gateway([
        { name: 'write', arguments: { path: 'new.txt', content: 'first\n' } },
        { name: 'write', arguments: { path: 'new.txt', content: 'second\n' } },
        {
          name: 'edit',
          arguments: {
            path: 'new.txt',
            oldString: 'second',
            newString: 'third',
          },
        },
        'Done.',
      ])
      const t = harness(model.url)
      await t.agent.start(t.turn('Write'), {
        ...t.host,
        async evaluate() {
          return { effect }
        },
      }).done
      expect(t.log.asks).toHaveLength(effect === 'ask' ? 3 : 0)
      expect(t.log.ends.map((c) => c.status)).toEqual([
        'completed',
        'completed',
        'completed',
      ])
      const diffs = t.log.ends.map(
        (c) => c.diff as { path: string; patch: string } | undefined,
      )
      expect(diffs.map((d) => d?.path)).toEqual([
        'new.txt',
        'new.txt',
        'new.txt',
      ])
      expect(diffs[0]?.patch).toContain('+first')
      expect(diffs[1]?.patch).toContain('-first\n+second')
      expect(diffs[2]?.patch).toContain('-second\n+third')
    },
    90000,
  )

linux(
  'a credential variable configured later is hidden from the running worker',
  async () => {
    const print = {
      name: 'shell',
      arguments: {
        command: 'printf "%s" "$TEST_LATE_KEY" >> env.txt',
        description: 'Print',
      },
    }
    const model = gateway([print, 'First.', print, 'Second.'])
    const t = harness(model.url)
    process.env.TEST_LATE_KEY = 'late-secret;'
    cleanup.push(() => delete process.env.TEST_LATE_KEY)
    await t.agent.start(t.turn('One'), t.host).done
    t.connections.other = {
      provider: 'openai',
      credential_env: 'TEST_LATE_KEY',
    }
    await t.agent.start(t.turn('Two', t.log.sessions[0]), t.host).done
    // Visible before it was a credential, hidden from the same worker after.
    expect(readFileSync(join(t.root, 'env.txt'), 'utf8')).toBe('late-secret;')
  },
  90000,
)

linux(
  'changed instructions and tools apply to a worker that is already open',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'kept-result' } },
      'First.',
      { name: 'q3_later', arguments: {} },
      'Second.',
    ])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    await t.agent.start(
      {
        ...t.turn('Two', t.log.sessions[0]),
        instructions: 'REVISED-INSTRUCTIONS',
        tools: [
          {
            name: 'q3_later',
            description: 'Added later',
            input: { type: 'object', properties: {} },
          },
        ],
      },
      t.host,
    ).done
    const last = model.requests.at(-1)?.body
    expect(last).toContain('REVISED-INSTRUCTIONS')
    expect(last).not.toContain('ASSISTANT-INSTRUCTIONS')
    expect(offered(last)).toContain('q3_later')
    expect(offered(last)).not.toContain('q3_probe')
    // The same conversation continues.
    expect(last).toContain('kept-result')
    expect(t.log.ends.at(-1)?.output).toContain('q3_later')
  },
  90000,
)

for (const [accounts, key] of [
  ['one account', 'fixture-key'],
  ['different accounts', 'other-account-key'],
] as const)
  linux(
    `two projects with ${accounts} stream on one connection without interrupting each other`,
    async () => {
      const release = Promise.withResolvers<void>()
      const model = gateway([
        {
          name: 'q3_probe',
          arguments: { value: 'first' },
        },
        { text: 'First project.', until: release.promise },
        { text: 'Second project.', until: release.promise },
        'Again.',
      ])
      const t = harness(model.url)
      const root = join(t.dir, 'second')
      mkdirSync(root)
      const config = {
        async get() {
          return { layer: 'user', connections: t.connections }
        },
      } as unknown as ReturnType<typeof settings>
      const other = agentRuntime(join(t.dir, 'user'), root, config)
      cleanup.push(() => other.close())
      cleanup.push(() => release.resolve())
      let second = ''
      const outcomes: unknown[] = []
      const settle = (done: Promise<void>) =>
        done.then(
          () => outcomes.push('done'),
          (error) => outcomes.push(error),
        )
      const one = settle(t.agent.start(t.turn('One'), t.host).done)
      await eventually(() => t.log.text !== '')
      // Another server's worker must leave the running turn and its session alone.
      process.env.TEST_AGENT_KEY = key
      const two = settle(
        other.start(t.turn('Two'), {
          ...t.host,
          session() {},
          text(delta) {
            second += delta
          },
        }).done,
      )
      await eventually(() => second !== '')
      expect(outcomes).toEqual([])
      release.resolve()
      await Promise.all([one, two])
      expect(outcomes).toEqual(['done', 'done'])
      expect(t.log.text).toBe('First project.')
      expect(second).toBe('Second project.')
      expect(model.requests).toHaveLength(3)
      // The first project's session survived the second.
      process.env.TEST_AGENT_KEY = 'fixture-key'
      const [session] = t.log.sessions
      if (!session) throw Error('No session')
      // It also survives that project's own restart, so it is really on disk.
      await t.agent.close()
      const reopened = agentRuntime(join(t.dir, 'user'), t.root, config)
      cleanup.push(() => reopened.close())
      await reopened.start(t.turn('Three', session), t.host).done
      expect(t.log.sessions).toEqual([session, session])
    },
    90000,
  )

linux(
  'the resources the SDK sends give the intended permission decisions',
  async () => {
    const script: (Call | string)[] = []
    const model = gateway(script)
    const t = harness(model.url)
    const project = t.root
    const outside = join(t.dir, 'outside')
    for (const path of [outside, join(project, 'sub')]) mkdirSync(path)
    mkdirSync(join(project, '.q3studio', 'state'), { recursive: true })
    writeFileSync(join(project, 'inside.txt'), 'in\n')
    writeFileSync(join(outside, 'read.txt'), 'out\n')
    const write = (path: string) => ({
      name: 'write',
      arguments: { path, content: 'x\n' },
    })
    script.push(
      write('hello.txt'),
      {
        name: 'edit',
        arguments: {
          path: join(project, 'inside.txt'),
          oldString: 'in',
          newString: 'edited',
        },
      },
      write(join(outside, 'absolute.txt')),
      write('../outside/relative.txt'),
      write('.q3studio/state/relative'),
      write(join(project, '.q3studio', 'state', 'absolute')),
      { name: 'read', arguments: { path: 'inside.txt' } },
      { name: 'read', arguments: { path: join(outside, 'read.txt') } },
      ...[
        ['pwd', 'sub'],
        ['touch made.txt', outside],
        ['touch made.txt', '.q3studio/state'],
      ].map(([command, workdir]) => ({
        name: 'shell',
        arguments: { command, workdir, description: 'Run' },
      })),
      'Done.',
    )
    const policy = permissionPolicy({
      mode: async () => 'ask',
      rules: () => [],
      paths: () => ({
        projectRoot: project,
        projectState: join(project, '.q3studio', 'state'),
        credentialStores: [join(t.dir, 'user', 'credentials')],
        stepWorktrees: [],
        settingsFiles: [join(project, '.q3studio', 'config.yaml')],
      }),
    })
    const inputs = new Map<string, unknown>()
    const seen: unknown[] = []
    await t.agent.start(t.turn('Go'), {
      ...t.host,
      toolStart: (call) => void inputs.set(call.id, call.input),
      async evaluate(request, callId) {
        const input = inputs.get(callId ?? '')
        const decision = await policy({ ...request, sessionId: 's', input })
        seen.push([
          callId,
          request.action,
          request.resources,
          decision.effect,
          (input as { workdir?: string } | undefined)?.workdir,
        ])
        return { effect: decision.effect }
      },
    }).done
    const beyond = ['external_directory', [`${outside}/*`], 'allow', undefined]
    const state = '.q3studio/state'
    expect(seen).toEqual([
      // Inside the project: relative, even when the tool was given a full path.
      ['call_1', 'edit', ['hello.txt'], 'allow', undefined],
      ['call_2', 'edit', ['inside.txt'], 'allow', undefined],
      // Outside: absolute, whether the tool was given `..` or a full path.
      ['call_3', ...beyond],
      ['call_3', 'edit', [`${outside}/absolute.txt`], 'ask', undefined],
      ['call_4', ...beyond],
      ['call_4', 'edit', [`${outside}/relative.txt`], 'ask', undefined],
      ['call_5', 'edit', [`${state}/relative`], 'deny', undefined],
      ['call_6', 'edit', [`${state}/absolute`], 'deny', undefined],
      ['call_7', 'read', ['inside.txt'], 'allow', undefined],
      ['call_8', ...beyond],
      ['call_8', 'read', [`${outside}/read.txt`], 'allow', undefined],
      // Shell sends the command alone. Its cwd is only in the tool input.
      ['call_9', 'shell', ['pwd'], 'allow', 'sub'],
      ['call_10', ...beyond.slice(0, 3), outside],
      ['call_10', 'shell', ['touch made.txt'], 'ask', outside],
      ['call_11', 'shell', ['touch made.txt'], 'deny', state],
    ])
    // A relative workdir is under the project root, as the policy assumes.
    expect(t.log.ends.find((c) => c.id === 'call_9')?.output).toContain(
      `${project}/sub`,
    )
    expect(existsSync(join(outside, 'made.txt'))).toBe(true)
    for (const name of ['relative', 'absolute', 'made.txt'])
      expect(existsSync(join(project, state, name))).toBe(false)
  },
  90000,
)

linux(
  'writes are allowed in the reported scratch directory and nowhere else around it',
  async () => {
    const script: (Call | string)[] = []
    const model = gateway(script)
    const t = harness(model.url)
    const policy = permissionPolicy({
      mode: async () => 'ask',
      rules: () => [],
      paths: () => ({
        projectRoot: t.root,
        projectState: join(t.root, '.q3studio', 'state'),
        credentialStores: [join(t.dir, 'user', 'credentials')],
        stepWorktrees: [],
        settingsFiles: [],
      }),
    })
    let scratch = ''
    const contents: string[] = []
    const edits: string[] = []
    const shell: string[] = []
    await t.agent.start(t.turn('Go'), {
      ...t.host,
      scratch(directory) {
        scratch = directory
        expect(statSync(directory).mode & 0o777).toBe(0o700)
        // What the runtime itself put there, before the model writes.
        contents.push(
          ...readdirSync(directory, { recursive: true }).map(String),
        )
        for (const path of [
          join(directory, 'claude-1000', 'scratchpad', 'note'),
          join(directory, '..', 'state', 'note'),
          join(directory, '..', 'note'),
        ])
          script.push({ name: 'write', arguments: { path, content: 'x' } })
        const notes = join(directory, 'claude-1000', 'scratchpad')
        script.push(
          {
            name: 'shell',
            arguments: {
              command: `cat ${notes}/note && echo from-shell > ${notes}/reply`,
              description: 'Read and answer',
            },
          },
          { name: 'read', arguments: { path: join(notes, 'reply') } },
          'Done.',
        )
      },
      async evaluate(request) {
        const { effect } = await policy({
          ...request,
          sessionId: 's',
          scratch,
        })
        if (request.action === 'edit') edits.push(effect)
        if (request.action === 'shell') shell.push(effect)
        return { effect }
      },
    }).done
    expect(edits).toEqual(['allow', 'ask', 'ask'])
    // Shell and file tools see the same files at the reported path.
    expect(shell.length).toBeGreaterThan(0)
    expect(new Set(shell)).toEqual(new Set(['allow']))
    const outputs = t.log.ends.map((c) => c.output)
    expect(outputs.at(-2)).toBe('x')
    expect(outputs.at(-1)).toContain('from-shell')
    expect(basename(scratch)).toBe('scratch')
    expect(existsSync(join(scratch, 'claude-1000', 'scratchpad', 'note'))).toBe(
      true,
    )
    // Allowing writes here exposes nothing that the runtime itself placed.
    expect(contents).toEqual([])
    // The SDK adds only its own empty temporary directory.
    expect(readdirSync(scratch).sort()).toEqual(['claude-1000', 'opencode'])
    expect(readdirSync(join(scratch, 'opencode'))).toEqual([])
    await t.agent.close()
    expect(existsSync(scratch)).toBe(false)
  },
  90000,
)

for (const where of ['another project', 'the same project'] as const)
  linux(
    `a worker for ${where} leaves a running tool alone and both turns finish`,
    async () => {
      const sleep = {
        name: 'shell',
        arguments: {
          command: 'printf x > started.txt; sleep 6; echo alpha',
          description: 'Wait',
        },
      }
      // Another project streams during the tool. A restarted server waits.
      const same = where === 'the same project'
      const model = gateway(
        same ? [sleep, 'First.', 'Second.'] : [sleep, 'Second.', 'First.'],
      )
      const t = harness(model.url)
      const root = same ? t.root : join(t.dir, 'second')
      if (!same) mkdirSync(root)
      const config = {
        async get() {
          return { layer: 'user', connections: t.connections }
        },
      } as unknown as ReturnType<typeof settings>
      const other = agentRuntime(join(t.dir, 'user'), root, config)
      cleanup.push(() => other.close())
      const order: string[] = []
      let second = ''
      const one = t.agent
        .start(t.turn('One'), t.host)
        .done.then(() => order.push('first'))
      await eventually(() => existsSync(join(t.root, 'started.txt')))
      const two = other
        .start(t.turn('Two'), {
          ...t.host,
          session() {},
          text(delta) {
            second += delta
          },
          toolEnd() {},
        })
        .done.then(() => order.push('second'))
      await Promise.all([one, two])
      expect(order).toEqual(same ? ['first', 'second'] : ['second', 'first'])
      expect(t.log.ends).toMatchObject([{ status: 'completed' }])
      expect(t.log.ends[0]?.output).toContain('alpha')
      expect(t.log.text).toBe('First.')
      expect(second).toBe('Second.')
    },
    90000,
  )

for (const instructions of ['the same', 'changed'] as const)
  linux(
    `two conversations share one worker with ${instructions} instructions`,
    async () => {
      const call = {
        name: 'shell',
        arguments: { command: 'echo alpha', description: 'Echo' },
      }
      const same = instructions === 'the same'
      const model = gateway(
        same ? [call, 'Second.', 'First.'] : [call, 'First.', 'Second.'],
      )
      const t = harness(model.url)
      const asked = Promise.withResolvers<void>()
      const decided = Promise.withResolvers<void>()
      const order: string[] = []
      const one = t.agent
        .start(t.turn('One'), {
          ...t.host,
          async permission() {
            asked.resolve()
            await decided.promise
            return { reply: 'once' }
          },
        })
        .done.then(() => order.push('first'))
      await asked.promise
      let second = ''
      const two = t.agent
        .start(
          {
            ...t.turn('Two'),
            ...(!same && { instructions: 'OTHER-INSTRUCTIONS' }),
          },
          {
            ...t.host,
            session() {},
            text(delta) {
              second += delta
            },
          },
        )
        .done.then(() => order.push('second'))
      // The same host serves both at once. A changed one waits for the first.
      if (same) await two
      else await Bun.sleep(3000)
      expect(order).toEqual(same ? ['second'] : [])
      expect(model.requests).toHaveLength(same ? 2 : 1)
      decided.resolve()
      await Promise.all([one, two])
      expect(order).toEqual(same ? ['second', 'first'] : ['first', 'second'])
      expect(t.log.ends).toMatchObject([{ status: 'completed' }])
      expect(t.log.ends[0]?.output).toContain('alpha')
      expect(second).toBe('Second.')
    },
    90000,
  )

linux(
  'a failing conversation leaves the command and worker of another alone',
  async () => {
    const model = gateway([
      {
        name: 'shell',
        arguments: {
          command: 'printf x > started.txt; sleep 6; echo alpha',
          description: 'Wait',
        },
      },
      401,
      'First.',
    ])
    const t = harness(model.url)
    const one = t.agent.start(t.turn('One'), t.host).done
    await eventually(() => existsSync(join(t.root, 'started.txt')))
    await expect(
      t.agent.start(t.turn('Two'), { ...t.host, session() {} }).done,
    ).rejects.toMatchObject({ kind: 'auth' })
    await one
    expect(t.log.ends).toMatchObject([{ status: 'completed' }])
    expect(t.log.ends[0]?.output).toContain('alpha')
    expect(t.log.text).toBe('First.')
  },
  90000,
)

linux(
  'a worker that ignores Stop is killed with all it started, and turns retry',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-deaf-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const pids = join(dir, 'pids')
    const entry = join(dir, 'worker.ts')
    // One child stays in the worker's tree; the other leaves its group.
    writeFileSync(
      entry,
      `import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
process.on('message', (message) => {
  if (message.type !== 'turn') return
  if (message.turn.prompt === 'Again')
    return process.send({ type: 'done', id: message.id })
  const near = spawn('sleep', ['60'], { stdio: 'ignore' })
  const apart = spawn('sleep', ['60'], { stdio: 'ignore', detached: true, env: {} })
  appendFileSync(${JSON.stringify(pids)}, [process.pid, near.pid, apart.pid].join('\\n') + '\\n')
})
process.on('disconnect', () => process.exit(0))
`,
    )
    const t = harness('http://127.0.0.1:1', entry)
    const started = () =>
      existsSync(pids)
        ? readFileSync(pids, 'utf8').trim().split('\n').map(Number)
        : []
    const stop = new AbortController()
    const one = t.agent
      .start({ ...t.turn('One'), signal: stop.signal }, t.host)
      .done.catch((error) => error)
    const two = t.agent
      .start(t.turn('Two'), t.host)
      .done.catch((error) => error)
    await eventually(() => started().length === 6)
    stop.abort(Error('STOPPED'))
    expect((await one).message).toBe('STOPPED')
    const other = await two
    expect(other).toBeInstanceOf(AgentFailure)
    expect(other.options.reason).toContain('stopped unexpectedly')
    await eventually(() =>
      started().every((pid) => {
        try {
          return readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
        } catch {
          return true
        }
      }),
    )
    await t.agent.start(t.turn('Again'), t.host).done
  },
  90000,
)

for (const decision of ['rejected', 'full', 'saved rule'] as const)
  linux(
    `a patch that deletes a file: ${decision}`,
    async () => {
      const t = await chatgpt('chatgpt-headless', Date.now() + 3600000)
      const file = join(t.root, 'keep.txt')
      writeFileSync(file, 'keep\n')
      const policy = permissionPolicy({
        mode: async () => (decision === 'full' ? 'full' : 'ask'),
        rules: () =>
          decision === 'saved rule'
            ? [
                { action: 'edit', pattern: 'keep.txt' },
                { action: 'edit', pattern: '*' },
              ]
            : [],
        paths: () => ({
          projectRoot: t.root,
          projectState: join(t.root, '.q3studio', 'state'),
          credentialStores: [join(t.dir, 'user', 'credentials')],
          stepWorktrees: [],
          settingsFiles: [],
        }),
      })
      const inputs = new Map<string, unknown>()
      await t.runtime(t.root).start(t.turn('REMOVE-IT'), {
        ...t.host,
        toolStart(call) {
          t.log.starts.push(call)
          inputs.set(call.id, call.input)
        },
        async evaluate(request, callId) {
          const { effect } = await policy({
            ...request,
            sessionId: 's',
            input: inputs.get(callId ?? ''),
          })
          return { effect }
        },
        async permission(ask) {
          t.log.asks.push(ask)
          return { reply: 'reject' }
        },
      }).done
      expect(t.log.starts.map((c) => c.name)).toEqual(['patch'])
      expect(t.log.asks).toHaveLength(decision === 'full' ? 0 : 1)
      expect(existsSync(file)).toBe(decision !== 'full')
    },
    90000,
  )

/** Run a script of this test as its own process with a private home. */
function isolated(dir: string, name: string, source: string, args: string[]) {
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

const module = (path: string) =>
  JSON.stringify(Bun.resolveSync(path, import.meta.dir))

const sessionFiles = (root: string) => {
  const directory = join(root, '.q3studio', 'state', 'assistant')
  return readdirSync(directory).map((name) => join(directory, name))
}

linux(
  'an SDK host opened on a running turn interrupts its tool, recorded as failed',
  async () => {
    const model = gateway([
      {
        name: 'shell',
        arguments: {
          command: 'printf x > started.txt; sleep 8; echo alpha',
          description: 'Wait',
        },
      },
      'Carried on.',
      'Spare.',
    ])
    const t = harness(model.url)
    let failure: unknown
    const done = t.agent.start(t.turn('One'), t.host).done.catch((error) => {
      failure = error
    })
    await eventually(() => existsSync(join(t.root, 'started.txt')))
    const database = sessionFiles(t.root).find((p) => p.endsWith('.db'))
    if (!database) throw Error('No database')
    // It ignores the lock, so it resumes the session as the SDK does.
    const source = `import { OpenCode } from ${module('@opencode/sdk')}
const host = await OpenCode.create({
  database: { path: process.argv[2] },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
})
await Bun.sleep(3000)
await host.close()
process.exit(0)
`
    expect(await isolated(t.dir, 'opener', source, [database])).toBe(0)
    await done
    expect(failure).toBeUndefined()
    // The model was told the call was interrupted, though the command ran.
    expect(model.requests.at(-1)?.body).toContain('Tool execution interrupted')
    expect(t.log.ends.at(-1)).toMatchObject({
      id: 'call_1',
      status: 'failed',
      reason: 'Tool execution interrupted: shell',
      output: 'alpha\n',
    })
  },
  90000,
)

linux(
  'sessions are private files of the project without any key, and links are refused',
  async () => {
    const model = gateway(['Done.', 'Unused.'])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    const directory = join(t.root, '.q3studio', 'state', 'assistant')
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    const check = () => {
      const files = sessionFiles(t.root)
      expect(files.some((p) => p.endsWith('.db'))).toBe(true)
      for (const path of files) {
        expect(statSync(path).mode & 0o077).toBe(0)
        expect(readFileSync(path).includes('fixture-key')).toBe(false)
      }
    }
    // While the worker is open, so with its journal, and after it closed.
    check()
    expect(sessionFiles(t.root).some((p) => p.endsWith('-wal'))).toBe(true)
    await t.agent.close()
    check()
    expect(
      [...new Bun.Glob('**/*.db').scanSync(join(t.dir, 'user'))].filter(
        (p) => !p.endsWith('accounts.db'),
      ),
    ).toEqual([])

    const elsewhere = join(t.dir, 'elsewhere')
    renameSync(directory, elsewhere)
    symlinkSync(elsewhere, directory)
    const again = agentRuntime(join(t.dir, 'user'), t.root, {
      async get() {
        return { layer: 'user', connections: t.connections }
      },
    } as unknown as ReturnType<typeof settings>)
    cleanup.push(() => again.close())
    await expect(again.start(t.turn('Two'), t.host).done).rejects.toThrow(
      'Private session database required.',
    )
    expect(model.requests).toHaveLength(1)
  },
  90000,
)

linux(
  'a moved project starts a new SDK session in its new place',
  async () => {
    const write = (path: string) => ({
      name: 'write',
      arguments: { path, content: 'x' },
    })
    const model = gateway([write('one.txt'), 'One.', write('two.txt'), 'Two.'])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    await t.agent.close()
    const moved = join(t.dir, 'moved')
    renameSync(t.root, moved)
    const agent = agentRuntime(join(t.dir, 'user'), moved, {
      async get() {
        return { layer: 'user', connections: t.connections }
      },
    } as unknown as ReturnType<typeof settings>)
    cleanup.push(() => agent.close())
    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    await agent.start(t.turn('Two', session), t.host).done
    expect(t.log.sessions[1]).not.toBe(session)
    expect(model.requests.at(-1)?.body).toContain('SEEDED-HISTORY')
    expect(existsSync(join(moved, 'two.txt'))).toBe(true)
    expect(existsSync(t.root)).toBe(false)
  },
  90000,
)

/** The two kinds of ChatGPT sign-in and where each sends its requests. */
const signIns = {
  'chatgpt-headless': {
    token: 'https://auth.openai.com/oauth/token',
    model: 'https://chatgpt.com/backend-api/codex/responses',
    metadata: { accountID: 'account-one' },
    account: 'account-one',
  },
  'chatgpt-token-sharing': {
    token: 'https://auth.openai.com/api/accounts/oauth/token',
    model: 'https://api.openai.com/v1/responses',
    metadata: {
      clientID: 'client-one',
      scopes: ['chatgpt.tokens.use.direct'],
      email: 'SECRET-PERSON@example.invalid',
    },
    account: null,
  },
} as const

/** The real workers, with OpenAI's token and model endpoints answered here. */
async function chatgpt(
  method: keyof typeof signIns,
  expires: number,
  leftover = false,
) {
  const t = harness('http://127.0.0.1:1')
  t.connections.sub = { provider: 'chatgpt' }
  const home = join(t.dir, 'user')
  const directory = await privateDirectory(
    home,
    connectionKey('sub', { provider: 'chatgpt' }),
  )
  const accounts = join(directory, 'accounts.db')
  // A session as an earlier version could leave it: to be resumed on open.
  const source = `import { Database } from 'bun:sqlite'
import { OpenCode } from ${module('@opencode/sdk')}
const host = await OpenCode.create({
  database: { path: process.argv[2] },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
})
await host.credential.create({
  integrationID: 'openai',
  value: { type: 'oauth', methodID: '${method}', access: 'SECRET-ACCESS', refresh: 'SECRET-REFRESH', expires: ${expires}, metadata: ${JSON.stringify(signIns[method].metadata)} },
  activate: true,
})
if (${leftover})
  await host.sessions.create({ title: 'LEFTOVER', model: { providerID: 'openai', id: 'gpt-6-sol' }, location: { directory: process.cwd() } })
await host.close()
if (${leftover}) {
  const db = new Database(process.argv[2])
  db.run('UPDATE session_v2 SET time_suspended = 1')
  db.close()
}
process.exit(0)
`
  expect(await isolated(t.dir, 'seed', source, [accounts])).toBe(0)
  const log = join(t.dir, 'requests.jsonl')
  writeFileSync(log, '')
  const entry = (name: 'Agent' | 'Model', path: string) => {
    const file = join(t.dir, `${name}-entry.ts`)
    writeFileSync(
      file,
      `import { appendFileSync } from 'node:fs'
import { run${name}Worker } from ${module(path)}
const sse = (frames) => new Response(frames.map((f) => 'event: ' + f.type + '\\ndata: ' + JSON.stringify(f) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
function reply(item) {
  const response = { id: 'resp', model: 'm' }
  const call = item.type === 'function_call'
  const custom = item.type === 'custom_tool_call'
  return sse([
    { type: 'response.created', response: { ...response, output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: call ? { ...item, arguments: '' } : custom ? { ...item, input: '' } : { ...item, content: [] } },
    ...(call
      ? [
          { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments },
          { type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: item.arguments },
        ]
      : custom ? [] : [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 7, output_tokens: 3 } } },
  ])
}
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  const body = await request.text()
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: url.href, authorization: request.headers.get('authorization'), account: request.headers.get('chatgpt-account-id'), body }) + '\\n')
  if (url.href === '${signIns[method].token}')
    return Response.json({ access_token: 'SECRET-FRESH', refresh_token: 'SECRET-NEXT', id_token: 'none', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' })
  if (url.href !== '${signIns[method].model}') return new Response('', { status: 404 })
  if (body.includes('REVOKED')) return new Response('', { status: 401 })
  if (body.includes('REMOVE-IT') && !body.includes('custom_tool_call_output'))
    return reply({ type: 'custom_tool_call', id: 'ctc', call_id: 'call', name: 'patch', status: 'completed', input: '*** Begin Patch\\n*** Delete File: keep.txt\\n*** End Patch' })
  if (body.includes('SLOW') && !body.includes('function_call_output'))
    return reply({ type: 'function_call', id: 'fc', call_id: 'call', name: 'shell', status: 'completed', arguments: JSON.stringify({ command: 'printf x > started.txt; sleep 6; echo alpha', description: 'Wait' }) })
  if (body.includes('SEARCH') && !body.includes('function_call_output'))
    return reply({ type: 'function_call', id: 'fc', call_id: 'call', name: 'websearch', status: 'completed', arguments: JSON.stringify({ query: 'timing closure' }) })
  return reply({ type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] })
}
run${name}Worker()
`,
    )
    return file
  }
  const config = {
    async get() {
      return { layer: 'user', connections: t.connections }
    },
  } as unknown as ReturnType<typeof settings>
  const agentEntry = entry(
    'Agent',
    '../../src/server/runtime/opencode/agent-worker',
  )
  const runtime = (root: string) => {
    const agent = agentRuntime(home, root, config, agentEntry)
    cleanup.push(() => agent.close())
    return agent
  }
  const modelEntry = entry('Model', '../../src/server/runtime/opencode/model')
  // Each project's server has its own model workers.
  const project = () => {
    const sender = modelSender(home, config, modelEntry)
    cleanup.push(() => sender.close())
    return (prompt: string) =>
      sender({
        connectionId: 'sub',
        modelId: 'gpt-6-sol',
        prompt,
        signal: AbortSignal.timeout(60000),
        onText() {},
      })
  }
  const step = project()
  const turn = (prompt: string, session?: string): AgentTurn => ({
    ...t.turn(prompt, session),
    connectionId: 'sub',
    modelId: 'gpt-6-sol',
    tools: [],
  })
  const loginRows = (table: 'session_v2' | 'event') => {
    const db = new Database(accounts)
    const query = db.prepare(`SELECT count(*) AS n FROM ${table}`)
    const { n } = query.get() as { n: number }
    query.finalize()
    db.close()
    return n
  }
  const requests = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            url: string
            authorization: string | null
            account: string | null
            body: string
          },
      )
  const sent = () => requests().filter((r) => r.url === signIns[method].model)
  return { ...t, runtime, turn, step, project, requests, sent, loginRows }
}

for (const method of Object.keys(signIns) as (keyof typeof signIns)[]) {
  linux(
    `${method}: sessions stay in the project while requests carry the current login`,
    async () => {
      // Already expired, so it has to be refreshed first.
      const t = await chatgpt(method, 1)
      const agent = t.runtime(t.root)
      await agent.start(t.turn('One'), t.host).done
      await agent.start(t.turn('SEARCH', t.log.sessions[0]), t.host).done
      expect(t.log.sessions[1]).toBe(t.log.sessions[0])
      expect((await t.step('Three')).text).toBe('Done.')
      expect(t.sent().length).toBeGreaterThanOrEqual(4)
      for (const request of t.sent()) {
        expect(request.authorization).toBe('Bearer SECRET-FRESH')
        expect(request.account).toBe(signIns[method].account)
      }
      const requests = t.requests()
      expect(
        requests.filter((r) => r.url === signIns[method].token),
      ).toHaveLength(1)
      expect(JSON.stringify(requests)).not.toContain('q3-runtime-placeholder')
      // Real tokens go to the sign-in's own hosts only.
      for (const request of requests)
        if (request.authorization?.includes('SECRET-'))
          expect(new URL(request.url).hostname).toBe(
            new URL(signIns[method].model).hostname,
          )
      for (const close of [false, true]) {
        if (close) await agent.close()
        for (const path of sessionFiles(t.root))
          expect(readFileSync(path).includes('SECRET-')).toBe(false)
      }
      expect(t.loginRows('session_v2')).toBe(0)
    },
    90000,
  )

  linux(
    `${method}: STEP and two projects finish on one expired login, refreshed once`,
    async () => {
      const t = await chatgpt(method, 1)
      const second = join(t.dir, 'second')
      mkdirSync(second)
      const order: string[] = []
      const one = t
        .runtime(t.root)
        .start(t.turn('SLOW'), t.host)
        .done.then(() => order.push('slow'))
      const two = t
        .runtime(second)
        .start(t.turn('Fast'), { ...t.host, session() {}, toolEnd() {} })
        .done.then(() => order.push('project'))
      const three = t.step('Step').then(() => order.push('step'))
      const four = t
        .project()('Other step')
        .then(() => order.push('other step'))
      await Promise.all([one, two, three, four])
      expect(order).toHaveLength(4)
      expect(JSON.stringify(t.requests())).not.toContain(
        'q3-runtime-placeholder',
      )
      expect(order.at(-1)).toBe('slow')
      expect(t.log.ends).toMatchObject([{ status: 'completed' }])
      expect(t.log.ends[0]?.output).toContain('alpha')
      expect(
        t.requests().filter((r) => r.url === signIns[method].token),
      ).toHaveLength(1)
      for (const request of t.sent())
        expect(request.authorization).toBe('Bearer SECRET-FRESH')
      expect(t.loginRows('session_v2')).toBe(0)
    },
    90000,
  )

  linux(
    `${method}: a rejected login reports auth`,
    async () => {
      const t = await chatgpt(method, Date.now() + 3600000)
      await expect(
        t.runtime(t.root).start(t.turn('REVOKED'), t.host).done,
      ).rejects.toMatchObject({ kind: 'auth' })
      await expect(t.step('REVOKED')).rejects.toMatchObject({ kind: 'auth' })
      expect(t.loginRows('session_v2')).toBe(0)
    },
    90000,
  )
}

linux(
  'sessions in a login database another process has open are kept for later',
  async () => {
    const t = harness('http://127.0.0.1:1')
    const database = join(t.dir, 'accounts.db')
    // An older version, still running a request there.
    const script = join(t.dir, 'older.ts')
    writeFileSync(
      script,
      `import { OpenCode } from ${module('@opencode/sdk')}
const host = await OpenCode.create({
  database: { path: process.argv[2] },
  models: { fetch: false, snapshot: true },
  config: { project: false, claude: false },
  log: { emit: () => {} },
})
await host.sessions.create({ title: 'Q3', location: { directory: process.cwd() } })
process.send('open')
await new Promise((done) => process.once('message', done))
await host.close()
process.exit(0)
`,
    )
    const home = join(t.dir, 'older-home')
    const open = Promise.withResolvers<void>()
    const child = Bun.spawn([process.execPath, script, database], {
      cwd: t.dir,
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
      ipc: () => open.resolve(),
    })
    cleanup.push(() => child.kill())
    await open.promise
    const sessions = () => {
      const db = new Database(database)
      const query = db.prepare('SELECT count(*) AS n FROM session_v2')
      const { n } = query.get() as { n: number }
      query.finalize()
      db.close()
      return n
    }
    removeSessions(database)
    expect(sessions()).toBe(1)
    child.send('close')
    expect(await child.exited).toBe(0)
    removeSessions(database)
    expect(sessions()).toBe(0)
  },
  90000,
)

linux(
  'sessions an earlier version left in the login database never resume',
  async () => {
    const t = await chatgpt('chatgpt-headless', Date.now() + 3600000, true)
    expect(t.loginRows('session_v2')).toBe(1)
    await t.step('Step')
    await t.runtime(t.root).start(t.turn('One'), t.host).done
    expect(t.sent()).toHaveLength(2)
    expect(JSON.stringify(t.requests())).not.toContain('server restarted')
    expect(t.loginRows('session_v2')).toBe(0)
    expect(t.loginRows('event')).toBe(0)
  },
  90000,
)

/** Processes other than this one that still use something under a directory. */
function holders(dir: string, pids = false) {
  return readdirSync('/proc')
    .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid)
    .flatMap((pid) => {
      const attempt = <T>(read: () => T, otherwise: T) => {
        try {
          return read()
        } catch {
          return otherwise
        }
      }
      const proc = `/proc/${pid}`
      const used = [
        attempt(() => readlinkSync(`${proc}/cwd`), ''),
        attempt(() => readFileSync(`${proc}/environ`, 'utf8'), ''),
        attempt(() => readFileSync(`${proc}/maps`, 'utf8'), ''),
        ...attempt(() => readdirSync(`${proc}/fd`), [] as string[]).map((fd) =>
          attempt(() => readlinkSync(`${proc}/fd/${fd}`), ''),
        ),
      ].some((value) => value.includes(dir))
      const command = attempt(() => readFileSync(`${proc}/cmdline`, 'utf8'), '')
      return used ? [pids ? `${pid}\0${command}` : command] : []
    })
}

for (const end of ['close', 'kill'] as const)
  linux(
    `no process keeps using the worker directory after ${end}`,
    async () => {
      const model = gateway([
        {
          name: 'shell',
          arguments: {
            command:
              'sleep 20 >/dev/null 2>&1 & setsid sleep 21 >/dev/null 2>&1 & echo ok',
            description: 'Leave processes behind',
          },
        },
        'Done.',
      ])
      const t = harness(model.url)
      let directory = ''
      await t.agent.start(t.turn('Go'), {
        ...t.host,
        scratch(scratch) {
          directory = dirname(scratch)
        },
      }).done
      // The SDK's helper keeps its files in the worker's state directory.
      expect(holders(directory).join()).toContain('opencode-pty')
      const worker = holders(directory, true).find((h) =>
        h.includes('agent-worker'),
      )
      if (end === 'close') await t.agent.close()
      else process.kill(Number(worker?.split('\0')[0]), 'SIGKILL')
      await eventually(
        () => !holders(directory).length && !existsSync(directory),
      )
    },
    90000,
  )

linux('a busy worker directory is retried and never throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'q3-busy-test-'))
  cleanup.push(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })
  const target = join(dir, 'worker')
  mkdirSync(target)
  // Removal fails while the parent is read-only, as it does for a busy file.
  chmodSync(dir, 0o500)
  setTimeout(() => chmodSync(dir, 0o700), 100)
  await removeWorkerDirectory(target)
  expect(existsSync(target)).toBe(false)
  mkdirSync(target)
  chmodSync(dir, 0o500)
  await removeWorkerDirectory(target)
  expect(existsSync(target)).toBe(true)
})

linux(
  'a project server runs and stops shell commands and leaves nothing after SIGTERM',
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'q3-serve-test-')))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const root = join(dir, 'project')
    mkdirSync(root)
    await initializeProject(root)
    await checkAssistantServer({
      command: [
        process.execPath,
        '--no-install',
        Bun.resolveSync('../../src/server/main', import.meta.dir),
      ],
      root,
      dir,
      env: {
        HOME: dir,
        TMPDIR: dir,
        PATH: '/usr/bin:/bin',
        Q3STUDIO_HOME: join(dir, 'home'),
        XDG_CONFIG_HOME: join(dir, 'config'),
        XDG_DATA_HOME: join(dir, 'data'),
        XDG_CACHE_HOME: join(dir, 'cache'),
      },
    })
  },
  180000,
)

linux(
  'a steered message joins the running SDK turn',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'one' } },
      'Adjusted.',
    ])
    const t = harness(model.url)
    const running = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const handle = t.agent.start(t.turn('Start'), {
      ...t.host,
      async execute() {
        running.resolve()
        await release.promise
        return { content: 'probed' }
      },
    })
    await running.promise
    expect(await handle.steer('STEERED-MESSAGE')).toBe(true)
    release.resolve()
    await handle.done
    expect(model.requests[0]?.body).not.toContain('STEERED-MESSAGE')
    expect(model.requests.at(-1)?.body).toContain('STEERED-MESSAGE')
  },
  90000,
)

linux(
  'an overflowing context is compacted and the summary call is metered',
  async () => {
    const model = gateway([
      {
        name: 'q3_probe',
        arguments: { value: 'one' },
        promptTokens: 5_000_000,
      },
      '## Objective\n- SUMMARY-OF-EARLIER-WORK\n\n## Next Move\n1. Continue',
      'Continued.',
    ])
    const t = harness(model.url)
    const kinds: string[] = []
    const settled: string[] = []
    await t.agent.start(t.turn('Long work'), {
      ...t.host,
      async beforeCall(kind) {
        kinds.push(kind)
      },
      usage: (kind) => void settled.push(kind),
    }).done
    expect(kinds).toContain('compaction')
    expect(settled).toEqual(kinds)
    expect(model.requests).toHaveLength(kinds.length)
    // The summary is internal to the session, not part of the reply.
    expect(t.log.text).toBe('Continued.')
    expect(model.requests.at(-1)?.body).toContain('SUMMARY-OF-EARLIER-WORK')
    // Summaries offer no tool that the primary calls do not.
    for (const request of model.requests) {
      expect(offered(request.body)).not.toContain('execute')
      expect(request.body).not.toContain('## Code Mode tools')
    }
  },
  90000,
)

linux(
  'Stop ends the shell process tree',
  async () => {
    const model = gateway([
      {
        name: 'shell',
        arguments: {
          command: 'sleep 60 & echo $! > child.pid; wait',
          description: 'Wait',
        },
      },
    ])
    const t = harness(model.url)
    const stop = new AbortController()
    const done = t.agent
      .start({ ...t.turn('Wait'), signal: stop.signal }, t.host)
      .done.catch(() => {})
    const file = join(t.root, 'child.pid')
    await eventually(
      () => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'),
    )
    const pid = Number(readFileSync(file, 'utf8'))
    stop.abort()
    await done
    await eventually(() => {
      try {
        // A zombie awaiting its parent has already ended.
        return readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
      } catch {
        return true
      }
    })
  },
  90000,
)

linux(
  'after a worker crash the next turn resumes the SDK session in a new worker',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'before-crash' } },
      { name: 'q3_probe', arguments: { value: 'during-crash' } },
      'Recovered.',
    ])
    const dir = mkdtempSync(join(tmpdir(), 'q3-crash-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const pids = join(dir, 'pids')
    const entry = join(dir, 'worker.ts')
    const worker = JSON.stringify(
      join(
        import.meta.dir,
        '../../src/server/runtime/opencode/agent-worker.ts',
      ),
    )
    writeFileSync(
      entry,
      `import { appendFileSync } from 'node:fs'
import { runAgentWorker } from ${worker}
appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')
runAgentWorker()
`,
    )
    const t = harness(model.url, entry)
    const started = () => readFileSync(pids, 'utf8').trim().split('\n')
    let calls = 0
    const failure = await t.agent
      .start(t.turn('One'), {
        ...t.host,
        async execute() {
          if (++calls === 2) process.kill(Number(started()[0]), 'SIGKILL')
          return { content: 'probed' }
        },
      })
      .done.catch((error) => error)
    expect(failure).toBeInstanceOf(AgentFailure)
    expect(failure.options.reason).toContain('stopped unexpectedly')

    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    await t.agent.start(t.turn('Two', session), t.host).done
    expect(started()).toHaveLength(2)
    expect(t.log.sessions).toEqual([session, session])
    // The failed turn is not continued ahead of the new message.
    expect(model.requests).toHaveLength(3)
    expect(t.log.text).toBe('Recovered.')
    expect(model.requests.at(-1)?.body).toContain('before-crash')
    expect(model.requests.at(-1)?.body).not.toContain('server restarted')
  },
  90000,
)

linux(
  'provider refusals and worker crashes fail the turn with their cause',
  async () => {
    const model = gateway([401])
    const t = harness(model.url)
    await expect(
      t.agent.start(t.turn('One'), t.host).done,
    ).rejects.toMatchObject({ kind: 'auth' })

    const crash = join(t.dir, 'crash.ts')
    writeFileSync(crash, "process.on('message', () => process.exit(3))\n")
    const broken = harness(model.url, crash)
    const failure = await broken.agent
      .start(broken.turn('One'), broken.host)
      .done.catch((error) => error)
    expect(failure).toBeInstanceOf(AgentFailure)
    expect(failure.options.reason).toContain('stopped unexpectedly')

    const invalid = join(t.dir, 'invalid.ts')
    writeFileSync(
      invalid,
      "process.on('message', () => process.send?.({ type: 'approve' }))\nsetInterval(() => {}, 1000)\n",
    )
    const noisy = harness(model.url, invalid)
    await expect(
      noisy.agent.start(noisy.turn('One'), noisy.host).done,
    ).rejects.toMatchObject({ kind: 'interrupted' })
  },
  90000,
)
