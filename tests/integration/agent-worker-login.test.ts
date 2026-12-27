import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTurn } from '../../src/server/assistant/agent'
import { permissionPolicy } from '../../src/server/assistant/policy'
import { agentRuntime } from '../../src/server/runtime/opencode/agent'
import {
  connectionKey,
  privateDirectory,
  removeSessions,
} from '../../src/server/runtime/opencode/hosts'
import { modelSender } from '../../src/server/runtime/opencode/model'
import type { settings } from '../../src/server/workspace/settings'
import {
  cleanup,
  disposeWorkers,
  harness,
  isolated,
  module,
  sessionFiles,
} from './agent-worker-fixture'

const linux = test.skipIf(process.platform !== 'linux')
afterEach(disposeWorkers)

linux(
  'STEP and Assistant select the same Claude profile with private SDK homes',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-claude-routing-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'bin'))
    const code = `
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentRuntime, workerEnvironment, shellEnvironment } from ${module('../../src/server/runtime/opencode/agent')}
import { connectionKey, privateDirectory } from ${module('../../src/server/runtime/opencode/hosts')}
import { modelSender, modelWorkerEnvironment } from ${module('../../src/server/runtime/opencode/model')}
const [dir] = process.argv.slice(2)
const userHome = process.env.HOME
const privateHome = join(dir, 'connection')
const accounts = join(privateHome, 'accounts.db')
const temp = join(dir, 'temp')
const cli = join(dir, 'bin', 'claude')
process.env.CLAUDE_CONFIG_DIR = join(dir, 'untrusted')
process.env.ANTHROPIC_API_KEY = 'synthetic'
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'synthetic'
for (const profile of [undefined, 'isolated', 'local']) {
  const config = { provider: 'claude-agent', ...(profile && { claude_profile: profile }) }
  const model = modelWorkerEnvironment(accounts, config, temp, cli)
  const agent = workerEnvironment(accounts, config, temp, cli, dir)
  for (const env of [model, agent]) {
    assert.equal(env.HOME, privateHome)
    assert.equal(env.CLAUDE_CONFIG_DIR, join(profile === 'local' ? userHome : privateHome, '.claude'))
    assert.equal(env.XDG_STATE_HOME, join(temp, 'state'))
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  }
}
assert.deepEqual(
  shellEnvironment({ HOME: userHome, CLAUDE_CODE_OAUTH_TOKEN: 'synthetic',
    ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_BASE_URL: 'synthetic' }, {}),
  { HOME: userHome },
)
mkdirSync(join(userHome, '.claude'), { recursive: true })
const log = join(dir, 'probe.log')
writeFileSync(cli, [
  '#!/bin/sh',
  'test "$*" = "auth status --json" || exit 11',
  'test -z "$ANTHROPIC_API_KEY$CLAUDE_CODE_OAUTH_TOKEN" || exit 12',
  'echo "$CLAUDE_CONFIG_DIR" >> ' + JSON.stringify(log),
  'echo \\'{"loggedIn":true,"authMethod":"apiKey","apiProvider":"firstParty"}\\'',
].join('\\n'), { mode: 0o700 })
assert.equal(Bun.which('claude'), cli)
const root = join(dir, 'project')
mkdirSync(root)
const q3Home = join(dir, 'q3')
const connections = {}
const settings = { get: async () => ({ layer: 'user', connections }) }
const model = modelSender(q3Home, settings)
const agent = agentRuntime(q3Home, root, settings)
const input = {
  connectionId: 'work', modelId: 'fixture', prompt: 'not dispatched',
  signal: AbortSignal.timeout(8000), onText() { throw Error('unexpected text') },
}
const auth = (error) => error.kind === 'auth'
try {
  for (const profile of ['isolated', 'local']) {
    const config = { provider: 'claude-agent', claude_profile: profile }
    connections.work = config
    const profileHome = await privateDirectory(q3Home, connectionKey('work', config))
    if (profile === 'isolated') mkdirSync(join(profileHome, '.claude'))
    await assert.rejects(model(input), auth)
    await assert.rejects(agent.start(
      { ...input, history: '', missed: '', instructions: '', tools: [] },
      { scratch() {}, session() { throw Error('unexpected SDK session') } },
    ).done, auth)
    const routed = join(profile === 'local' ? userHome : profileHome, '.claude')
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\\n').slice(-2), [routed, routed])
  }
  assert.equal(readFileSync(log, 'utf8').trim().split('\\n').length, 4)
  assert.ok(readdirSync(join(root, '.q3studio', 'state', 'assistant')).every(
    (name) => !name.endsWith('.db') && !name.endsWith('.account'),
  ))
} finally {
  await Promise.all([agent.close(), model.close()])
}
`
    const script = join(dir, 'claude-routing.ts')
    writeFileSync(script, code)
    const child = Bun.spawn([process.execPath, script, dir], {
      cwd: dir,
      env: { HOME: join(dir, 'user'), PATH: join(dir, 'bin') },
      stdout: 'ignore',
      stderr: 'inherit',
    })
    expect(await child.exited).toBe(0)
  },
  15_000,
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
