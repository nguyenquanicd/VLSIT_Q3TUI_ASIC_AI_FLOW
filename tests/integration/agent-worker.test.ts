import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  shareRefreshLocks,
} from '../../src/server/runtime/opencode/hosts'
import type { settings } from '../../src/server/workspace/settings'
import {
  catalogWorker,
  cleanup,
  disposeWorkers,
  eventually,
  gateway,
  harness,
  isolated,
  module,
  offered,
  sessionFiles,
} from './agent-worker-fixture'

const linux = test.skipIf(process.platform !== 'linux')
afterEach(disposeWorkers)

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

linux(
  'reasoning uses exact SDK variants and resets only for an otherwise available model',
  async () => {
    const t = harness('https://example.invalid')
    const { entry, log } = catalogWorker(t.dir)
    t.connections.team = {
      provider: 'openai',
      credential_env: 'TEST_AGENT_KEY',
    }
    const events: string[] = []
    const withdrawals: string[][] = []
    const agent = agentRuntime(
      join(t.dir, 'user'),
      t.root,
      {
        async get() {
          return { layer: 'user', connections: t.connections }
        },
      } as unknown as ReturnType<typeof settings>,
      entry,
      (key, model, variant) => {
        withdrawals.push([key, model, variant])
        events.push(`withdraw:${variant}`)
        if (variant === 'old-tier') throw Error('Fixture cache write failed')
      },
    )
    cleanup.push(() => agent.close())
    const turn = t.turn('new')
    const host = {
      ...t.host,
      reasoningReset() {
        events.push('reset')
      },
      delivered() {
        events.push('delivered')
      },
    }
    const key = process.env.TEST_AGENT_KEY
    delete process.env.TEST_AGENT_KEY
    try {
      await expect(
        agent.start({ ...turn, variant: 'stale' }, host).done,
      ).rejects.toMatchObject({ kind: 'auth' })
    } finally {
      if (key !== undefined) process.env.TEST_AGENT_KEY = key
    }
    await expect(
      agent.start({ ...turn, modelId: 'missing', variant: 'stale' }, host).done,
    ).rejects.toMatchObject({ kind: 'invalid', options: {} })
    expect(events).toEqual([])
    expect(withdrawals).toEqual([])
    expect(existsSync(log)).toBe(false)
    await agent.start({ ...turn, variant: 'high' }, host).done
    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    const resume = t.turn('resume', session)
    await agent.start({ ...resume, variant: 'stale' }, host).done
    await agent.start({ ...resume, variant: 'low' }, host).done
    await agent.start({ ...turn, variant: 'old-tier' }, host).done
    await agent.start(resume, host).done
    expect(t.log.sessions).toEqual([
      session,
      session,
      session,
      session,
      session,
    ])
    expect(events).toEqual([
      'delivered',
      'withdraw:stale',
      'reset',
      'delivered',
      'delivered',
      'withdraw:old-tier',
      'reset',
      'delivered',
      'delivered',
    ])
    const keyForDispatch = connectionKey('team', {
      provider: 'openai',
      credential_env: 'TEST_AGENT_KEY',
    })
    expect(withdrawals).toEqual([
      [keyForDispatch, 'fixture', 'stale'],
      [keyForDispatch, 'fixture', 'old-tier'],
    ])
    const model = { providerID: 'openai', id: 'fixture' }
    expect(
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { method: 'create', model: { ...model, variant: 'high' } },
      { method: 'prompt' },
      { method: 'switchModel', model },
      { method: 'prompt' },
      { method: 'switchModel', model: { ...model, variant: 'low' } },
      { method: 'prompt' },
      { method: 'create', model },
      { method: 'prompt' },
      { method: 'switchModel', model },
      { method: 'prompt' },
    ])
  },
  90000,
)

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
