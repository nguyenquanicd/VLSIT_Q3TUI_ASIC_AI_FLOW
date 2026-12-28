import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import type { ChildProcess, fork } from 'node:child_process'
import * as processes from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ConnectionConfig,
  ConnectionInfo,
  SettingsApi,
} from '../../src/api/settings'
import { claudeConfigDir } from '../../src/server/runtime/opencode/claude-profile'
import { connections } from '../../src/server/runtime/opencode/connections'
import {
  connectionKey,
  privateDirectory,
} from '../../src/server/runtime/opencode/hosts'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import {
  disposeWorkers,
  eventually,
  isolated,
  module,
} from './agent-worker-fixture'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'q3-connections-'))
  const configs: Record<string, ConnectionConfig> = {
    a: { provider: 'openai' },
    b: { provider: 'openai' },
    sub: { provider: 'chatgpt' },
    claude: { provider: 'claude-agent', base_url: 'https://example.invalid' },
    gateway: {
      provider: 'openai-compatible',
      base_url: 'https://example.invalid',
      models: { 'vendor/model': {} },
    },
  }
  const settings: SettingsApi = {
    async get() {
      return { revision: '1', layer: 'user', fields: [], connections: configs }
    },
    async apply() {
      throw Error('Unexpected write')
    },
    async validate() {
      throw Error('Unexpected validation')
    },
  }
  let reads = 0
  let beforeRead: (() => Promise<void>) | undefined
  const get = settings.get
  settings.get = async (...args) => {
    reads++
    if (beforeRead) await beforeRead()
    return get(...args)
  }
  const open = (
    idleMs?: number,
    settled?: (info: ConnectionInfo) => void,
    cache?: Parameters<typeof connections>[4],
  ) => connections(home, settings, idleMs, settled, cache)
  return {
    home,
    configs,
    open,
    reads: () => reads,
    beforeRead: (hook: typeof beforeRead) => {
      beforeRead = hook
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

class FakeSubscription extends EventEmitter {
  connected = true
  messages: unknown[] = []

  send(value: unknown, done?: (error: null) => void) {
    this.messages.push(value)
    done?.(null)
    if (value === 'cancel') this.kill()
    return true
  }

  kill() {
    if (this.connected) {
      this.connected = false
      this.emit('close')
    }
    return true
  }
}

function controlledAccounts(f: ReturnType<typeof fixture>) {
  const workers: { child: FakeSubscription; cwd: string }[] = []
  const spawn = spyOn(processes, 'fork').mockImplementation(((
    _path: string,
    _args: string[],
    options: { cwd: string },
  ) => {
    const child = new FakeSubscription()
    Object.assign(child, { disconnect: () => child.kill() })
    workers.push({ child, cwd: options.cwd })
    return child as unknown as ChildProcess
  }) as typeof fork)
  const api = f.open(1000)
  function worker(index: number) {
    const found = workers[index]
    if (!found) throw Error('Expected a synthetic account child')
    return found
  }
  function reply(index: number, model: string) {
    worker(index).child.emit('message', {
      stored: true,
      models: [model],
      reasoning: [[model, []]],
    })
  }
  async function close() {
    spawn.mockRestore()
    for (const { child } of workers) child.kill()
    await api.close()
    f.cleanup()
  }
  return { api, workers, worker, reply, close }
}

test('a stalled uncached API-key refresh cannot delay another account', async () => {
  const f = fixture()
  const { api, workers, worker, reply, close } = controlledAccounts(f)
  try {
    let aDone = false
    const a = api.listModels('a').finally(() => {
      aDone = true
    })
    void a.catch(() => {})
    await eventually(() => workers[0]?.child.messages.length === 1)
    expect(worker(0).child.messages[0]).toMatchObject({ id: 'a' })
    const b = api.listModels('b')
    void b.catch(() => {})
    await eventually(() => workers[1]?.child.messages.length === 1)
    expect(worker(1).child.messages[0]).toMatchObject({ id: 'b' })
    reply(1, 'second')
    expect(await b).toEqual(['b/second'])
    expect(aDone).toBe(false)
    reply(0, 'first')
    expect(await a).toEqual(['a/first'])
  } finally {
    await close()
  }
  expect(workers.every(({ cwd }) => !existsSync(cwd))).toBe(true)
})

test('an account timeout cannot kill its sibling or strand its queued successor', async () => {
  const f = fixture()
  const { api, workers, worker, reply, close } = controlledAccounts(f)
  const deadlines: (() => void)[] = []
  const timer = globalThis.setTimeout
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === 60000) deadlines.push(callback)
    return timer(callback, delay, ...args)
  }) as typeof setTimeout)
  try {
    const failed = api.listModels('a').catch((error: unknown) => error)
    await eventually(() => deadlines.length === 1)
    const fresh = api.listModels('a')
    void fresh.catch(() => {})
    const sibling = api.listModels('b')
    void sibling.catch(() => {})
    await eventually(() => deadlines.length === 2)
    deadlines[0]?.()
    expect(await failed).toMatchObject({ code: 'UNAVAILABLE' })
    expect(worker(0).child.connected).toBe(false)
    expect(worker(1).child.connected).toBe(true)
    await eventually(() => deadlines.length === 3)
    expect(worker(2).child.messages[0]).toMatchObject({ id: 'a' })
    expect(existsSync(worker(0).cwd)).toBe(false)
    expect(workers).toHaveLength(3)
    reply(2, 'fresh')
    reply(1, 'sibling')
    expect(await fresh).toEqual(['a/fresh'])
    expect(await sibling).toEqual(['b/sibling'])
    // Let normal idle retirement disconnect healthy children and clean up.
    await eventually(() => workers.every(({ cwd }) => !existsSync(cwd)))
  } finally {
    timeout.mockRestore()
    await close()
  }
})

test('queued and active account reads abort without interrupting same-key replacement or siblings', async () => {
  const f = fixture()
  const { api, workers, worker, reply, close } = controlledAccounts(f)
  try {
    const write = api.authenticate({
      connectionId: 'a',
      method: 'api_key',
      apiKey: crypto.randomUUID(),
    })
    void write.catch(() => {})
    await eventually(() => workers[0]?.child.messages.length === 1)
    const queued = new AbortController()
    const cancelled = api.listModels('a', { signal: queued.signal })
    void cancelled.catch(() => {})
    const active = new AbortController()
    const read = api.listModels('a', { signal: active.signal })
    void read.catch(() => {})
    const other = api.listModels('b')
    void other.catch(() => {})
    await eventually(() => workers[1]?.child.messages.length === 1)
    queued.abort(new Error('queued fixture cancellation'))
    await expect(cancelled).rejects.toThrow('queued fixture cancellation')
    expect(worker(0).child.connected).toBe(true)
    expect(worker(0).child.messages).toHaveLength(1)
    reply(0, 'replacement')
    expect(await write).toMatchObject({ status: 'connected' })
    await eventually(() => worker(0).child.messages.length === 2)
    expect(worker(0).child.messages[1]).toMatchObject({ id: 'a' })
    active.abort(new Error('active fixture cancellation'))
    await expect(read).rejects.toThrow('active fixture cancellation')
    expect(worker(0).child.connected).toBe(false)
    expect(worker(1).child.connected).toBe(true)
    const fresh = api.listModels('a')
    void fresh.catch(() => {})
    await eventually(() => workers[2]?.child.messages.length === 1)
    reply(0, 'late')
    reply(1, 'other')
    reply(2, 'fresh')
    expect(await other).toEqual(['b/other'])
    expect(await fresh).toEqual(['a/fresh'])
    await api.close()
    expect(workers.every(({ cwd }) => !existsSync(cwd))).toBe(true)
    await expect(api.listModels('a')).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    })
  } finally {
    await close()
  }
})

test('account shutdown drains accepted same-key writes in order after a failed worker', async () => {
  const f = fixture()
  const { api, workers, worker, reply, close } = controlledAccounts(f)
  try {
    const failed = api.listModels('a').catch((error: unknown) => error)
    await eventually(() => workers[0]?.child.messages.length === 1)
    const keys = [crypto.randomUUID(), crypto.randomUUID()]
    const writes = keys.map((apiKey) =>
      api.authenticate({ connectionId: 'a', method: 'api_key', apiKey }),
    )
    for (const write of writes) void write.catch(() => {})
    worker(0).child.emit('message', null)
    expect(await failed).toMatchObject({ code: 'UNAVAILABLE' })
    await eventually(() => workers[1]?.child.messages.length === 1)
    expect(worker(0).child.connected).toBe(false)
    expect(worker(1).child.messages[0]).toMatchObject({ id: 'a', key: keys[0] })
    const stopped = api.close()
    expect(worker(1).child.connected).toBe(true)
    reply(1, 'one')
    await eventually(() => worker(1).child.messages.length === 2)
    expect(worker(1).child.messages[1]).toMatchObject({ id: 'a', key: keys[1] })
    reply(1, 'two')
    // The writes crossed IPC; after close their status can no longer be read.
    const results = await Promise.allSettled(writes)
    expect(results.map(({ status }) => status)).toEqual([
      'rejected',
      'rejected',
    ])
    await stopped
    expect(workers.every(({ cwd }) => !existsSync(cwd))).toBe(true)
    expect(workers).toHaveLength(2)
  } finally {
    await close()
  }
})

function controlled(
  f: ReturnType<typeof fixture>,
  report?: (info: ConnectionInfo) => void,
  cache?: Parameters<typeof connections>[4],
) {
  const workers: { child: FakeSubscription; env?: NodeJS.ProcessEnv }[] = []
  const spawn = ((
    _path: string,
    _args: string[],
    options: { env?: NodeJS.ProcessEnv },
  ) => {
    const child = new FakeSubscription()
    workers.push({ child, env: options.env })
    return child as unknown as ChildProcess
  }) as typeof fork
  const sessions = subscriptions.subscriptionSessions
  const watch = spyOn(subscriptions, 'subscriptionSessions').mockImplementation(
    (home, settled) => sessions(home, settled, spawn),
  )
  try {
    const api = f.open(undefined, report, cache)
    function worker(index: number) {
      const found = workers[index]
      if (!found) throw Error('Expected a synthetic worker')
      return found
    }
    return { api, workers, worker }
  } finally {
    watch.mockRestore()
  }
}

test('exact polling is private, non-starting and fenced against replacement or late completion', async () => {
  const f = fixture()
  const settlement = Promise.withResolvers<ConnectionInfo>()
  const updates: ConnectionInfo[] = []
  const { api, workers, worker } = controlled(f, (info) => {
    updates.push(info)
    settlement.resolve(info)
  })
  try {
    await expect(
      api.reconnect('sub', crypto.randomUUID()),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(workers).toHaveLength(0)
    const first = await api.authenticate({
      connectionId: 'sub',
      method: 'chatgpt',
      variant: 'chatgpt-token-sharing',
    })
    expect(first.attemptId).toMatch(/^[0-9a-f-]{36}$/)
    if (!first.attemptId) throw Error('Expected private attempt')
    expect(worker(0).child.messages[0]).toMatchObject({
      variant: 'chatgpt-token-sharing',
      login: true,
    })
    expect(
      await api.authenticate({
        connectionId: 'sub',
        method: 'chatgpt',
        variant: 'chatgpt-token-sharing',
      }),
    ).toEqual(first)
    const variant = 'chatgpt-headless'
    const next = await api.authenticate({
      connectionId: 'sub',
      method: 'chatgpt',
      variant,
    })
    if (!next.attemptId) throw Error('Expected replacement attempt')
    expect(next.attemptId).not.toBe(first.attemptId)
    expect(worker(0).child.messages.at(-1)).toBe('cancel')
    expect(worker(1).child.messages[0]).toMatchObject({ variant, login: true })
    await expect(api.reconnect('sub', first.attemptId)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(
      api.cancelAuthentication('sub', first.attemptId),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    worker(0).child.emit('message', { stored: true, models: ['stale'] })
    const prompt = {
      url: 'https://auth.openai.com/codex/device',
      instructions: 'Enter code: AB12-CD34',
    }
    worker(1).child.emit('message', { prompt })
    expect(await api.reconnect('sub', next.attemptId)).toEqual({
      ...next,
      signIn: prompt,
    })
    const { attemptId: _privateId, ...legacy } = next
    expect(await api.reconnect('sub')).toEqual({ ...legacy, signIn: prompt })
    expect(JSON.stringify(await api.list())).not.toContain(next.attemptId)
    expect(JSON.stringify(await api.list())).not.toContain(prompt.instructions)
    expect(updates).toEqual([])
    worker(1).child.emit('message', { stored: true, models: ['current'] })
    worker(1).child.emit('message', { stored: true, models: ['duplicate'] })
    const connected = await settlement.promise
    expect(connected).toEqual({
      id: 'sub',
      provider: 'chatgpt',
      method: 'chatgpt',
      status: 'connected',
    })
    expect(updates).toHaveLength(1)
    const completed = { ...connected, attemptId: next.attemptId }
    expect(await api.reconnect('sub', next.attemptId)).toEqual(completed)
    expect(await api.reconnect('sub', next.attemptId)).toEqual(completed)
    expect(await api.listModels('sub')).toEqual(['sub/current'])
    expect(workers).toHaveLength(2)
    await expect(
      api.cancelAuthentication('sub', next.attemptId),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  } finally {
    await api.close()
    f.cleanup()
  }
})

test('Claude profile mismatch cannot start or settle an obsolete worker; cancellation is exact', async () => {
  const f = fixture()
  const updates: ConnectionInfo[] = []
  const { api, workers, worker } = controlled(f, (info) => updates.push(info))
  const which = spyOn(Bun, 'which').mockReturnValue(join(f.home, 'fake-claude'))
  try {
    f.configs.claude = { provider: 'claude-agent', claude_profile: 'local' }
    await expect(
      api.authenticate({ connectionId: 'claude', method: 'claude' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(workers).toHaveLength(0)
    const local = await api.authenticate({
      connectionId: 'claude',
      method: 'claude',
      variant: 'local',
    })
    if (!local.attemptId) throw Error('Expected a Claude attempt')
    const localHome = worker(0).env?.HOME ?? ''
    expect(worker(0).env?.CLAUDE_CONFIG_DIR).toBe(
      claudeConfigDir('local', localHome),
    )
    expect(worker(0).child.messages[0]).toMatchObject({
      config: { provider: 'claude-agent', claude_profile: 'local' },
    })
    f.configs.claude = { provider: 'claude-agent' }
    worker(0).child.emit('message', { stored: true, models: ['stale'] })
    await expect(
      api.reconnect('claude', local.attemptId),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(updates).toEqual([])
    expect(await api.listModels('claude')).toEqual([])
    const next = await api.authenticate({
      connectionId: 'claude',
      method: 'claude',
      variant: 'isolated',
    })
    if (!next.attemptId) throw Error('Expected an isolated attempt')
    const isolatedHome = worker(1).env?.HOME ?? ''
    expect(isolatedHome).not.toBe(localHome)
    expect(worker(1).env?.CLAUDE_CONFIG_DIR).toBe(join(isolatedHome, '.claude'))
    await expect(
      api.cancelAuthentication('claude', local.attemptId),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await api.cancelAuthentication('claude', next.attemptId)
    expect(worker(1).child.messages.at(-1)).toBe('cancel')
    worker(1).child.emit('message', { stored: true, models: ['late'] })
    expect(updates).toEqual([])
    await expect(api.reconnect('claude', next.attemptId)).rejects.toMatchObject(
      { code: 'CONFLICT' },
    )
  } finally {
    which.mockRestore()
    await api.close()
    f.cleanup()
  }
})

test('reasoning reads use only an existing exact subscription snapshot', async () => {
  const f = fixture()
  const { api, workers, worker } = controlled(f)
  const which = spyOn(Bun, 'which').mockReturnValue(join(f.home, 'fake-claude'))
  try {
    f.configs.claude = { provider: 'claude-agent', claude_profile: 'local' }
    f.configs.other = { provider: 'chatgpt' }
    for (const model of [
      'sub/vendor/model',
      'claude/vendor/model',
      'gateway/vendor/model',
      'missing/vendor/model',
      'vendor',
      'sub/',
    ])
      expect(await api.reasoningVariants(model)).toEqual([])
    expect(which).not.toHaveBeenCalled()
    expect(workers).toHaveLength(0)

    for (const [index, id, variant] of [
      [0, 'sub', 'low'],
      [1, 'claude', 'high'],
    ] as const) {
      await api.reconnect(id)
      expect(await api.reasoningVariants(`${id}/vendor/model`)).toEqual([])
      worker(index).child.emit('message', {
        stored: true,
        models: ['vendor/model'],
        reasoning: [['vendor/model', [variant]]],
      })
      const result = await api.reasoningVariants(`${id}/vendor/model`)
      expect(result).toEqual([variant])
      result.push('not cached')
      expect(await api.reasoningVariants(`${id}/vendor/model`)).toEqual([
        variant,
      ])
      expect(await api.reasoningVariants(`${id}/model`)).toEqual([])
      expect(await api.reasoningVariants('other/vendor/model')).toEqual([])
    }
    f.configs.claude = { provider: 'claude-agent' }
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual([])
    await api.cancelAuthentication('sub')
    expect(await api.reasoningVariants('sub/vendor/model')).toEqual([])
    expect(workers).toHaveLength(2)
    const signal = AbortSignal.abort(new Error('cancelled fixture read'))
    await expect(
      api.reasoningVariants('sub/vendor/model', { signal }),
    ).rejects.toThrow('cancelled fixture read')
  } finally {
    which.mockRestore()
    await api.close()
    f.cleanup()
  }
})

test('Claude restores a project catalog without a profile probe and withdraws only confirmed levels across reopen', async () => {
  const f = fixture()
  const records = new Map<string, [string, string[]][]>()
  const cache = {
    read: (key: string) => records.get(key),
    write: (key: string, entries: [string, string[]][]) => {
      records.set(key, entries)
    },
  }
  const config = { provider: 'claude-agent', claude_profile: 'local' } as const
  f.configs.claude = config
  f.configs.other = config
  const key = connectionKey('claude', config)
  const ready = Promise.withResolvers<ConnectionInfo>()
  const saved = controlled(f, ready.resolve, cache)
  const which = spyOn(Bun, 'which').mockReturnValue(join(f.home, 'fake-claude'))
  let reopened: ReturnType<typeof controlled> | undefined
  try {
    await saved.api.reconnect('claude')
    saved.worker(0).child.emit('message', {
      stored: true,
      models: ['vendor/model', 'other-chat', 'simple'],
      reasoning: [
        ['vendor/model', ['low', 'high']],
        ['other-chat', ['high']],
        ['simple', []],
      ],
    })
    expect((await ready.promise).status).toBe('connected')
    expect([...records]).toEqual([
      [
        key,
        [
          ['vendor/model', ['low', 'high']],
          ['other-chat', ['high']],
          ['simple', []],
        ],
      ],
    ])
    saved.api.withdrawReasoning(key, 'vendor/model', 'high')
    expect(await saved.api.reasoningVariants('claude/vendor/model')).toEqual([
      'low',
    ])
    expect(await saved.api.reasoningVariants('claude/other-chat')).toEqual([
      'high',
    ])
    await saved.api.close()
    which.mockClear()
    let settlement = Promise.withResolvers<ConnectionInfo>()
    reopened = controlled(f, (info) => settlement.resolve(info), cache)
    const api = reopened.api
    expect(await api.cachedModels('claude')).toEqual([
      'claude/vendor/model',
      'claude/other-chat',
      'claude/simple',
    ])
    expect(await api.listModels('claude')).toEqual([
      'claude/vendor/model',
      'claude/other-chat',
      'claude/simple',
    ])
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual(['low'])
    expect(await api.reasoningVariants('claude/simple')).toEqual([])
    expect(await api.cachedModels('other')).toEqual([])
    expect(await api.reasoningVariants('other/vendor/model')).toEqual([])
    const sibling = connectionKey('other', config)
    records.set(sibling, [['vendor/model', ['low']]])
    api.withdrawReasoning(key, 'vendor/model', 'low')
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual([])
    expect(records.get(key)?.[0]).toEqual(['vendor/model', []])
    expect(await api.reasoningVariants('other/vendor/model')).toEqual(['low'])
    expect((await api.list()).find(({ id }) => id === 'claude')?.status).toBe(
      'unauthenticated',
    )
    expect(reopened.workers).toHaveLength(0)
    expect(which).not.toHaveBeenCalled()

    await api.reconnect('claude')
    reopened.worker(0).child.kill()
    expect((await settlement.promise).status).toBe('reconnect_required')
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual([])
    await api.reconnect('claude') // deliver the settled status
    settlement = Promise.withResolvers<ConnectionInfo>()
    await api.reconnect('claude') // start a new probe
    reopened.worker(1).child.emit('message', {
      stored: true,
      models: ['vendor/model'],
      reasoning: [['vendor/model', ['low']]],
    })
    expect((await settlement.promise).status).toBe('connected')
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual(['low'])
    expect(await api.cachedModels('claude')).toEqual(['claude/vendor/model'])
    await api.reconnect('claude') // deliver the settled status
    await api.reconnect('claude') // start another probe
    f.configs.claude = { provider: 'claude-agent' }
    reopened.worker(2).child.emit('message', {
      stored: true,
      models: ['obsolete'],
      reasoning: [['obsolete', []]],
    })
    expect(await api.cachedModels('claude')).toEqual([])
    expect(await api.reasoningVariants('claude/vendor/model')).toEqual([])
    expect(records.size).toBe(2)
    expect(records.get(key)).toEqual([['vendor/model', ['low']]])
  } finally {
    which.mockRestore()
    await reopened?.api.close()
    await saved.api.close()
    f.cleanup()
  }
})

test('omitted variants preserve the legacy start shape before and after explicit reuse', async () => {
  const f = fixture()
  const { api, workers, worker } = controlled(f)
  const which = spyOn(Bun, 'which').mockReturnValue(join(f.home, 'fake-claude'))
  try {
    f.configs.claude = { provider: 'claude-agent' }
    const requests = [
      {
        connectionId: 'sub',
        method: 'chatgpt',
        variant: 'chatgpt-token-sharing',
      },
      { connectionId: 'claude', method: 'claude', variant: 'isolated' },
    ] as const
    for (const [index, request] of requests.entries()) {
      const { connectionId, method } = request
      const legacyRequest = { connectionId, method }
      const legacy = {
        id: connectionId,
        provider: method === 'chatgpt' ? 'chatgpt' : 'claude-agent',
        method,
        status: 'connecting',
      } as const
      expect(await api.authenticate(legacyRequest)).toEqual(legacy)
      expect(worker(index).child.messages[0]).toMatchObject({
        login: true,
        ...(method === 'chatgpt' ? { variant: request.variant } : {}),
      })
      const signIn =
        method === 'chatgpt'
          ? {
              url: 'https://auth.openai.com/example?state=fixture',
              instructions: 'Use your browser.',
            }
          : undefined
      if (signIn) worker(index).child.emit('message', { prompt: signIn })
      const pending = signIn ? { ...legacy, signIn } : legacy
      const explicit = await api.authenticate(request)
      expect(explicit).toMatchObject(pending)
      if (!explicit.attemptId) throw Error('Expected private UUID')
      expect(explicit.attemptId).toMatch(/^[0-9a-f-]{36}$/)
      expect(await api.authenticate(legacyRequest)).toEqual(pending)
      expect(await api.reconnect(connectionId, explicit.attemptId)).toEqual(
        explicit,
      )
      expect(await api.authenticate(request)).toEqual(explicit)
      expect(workers).toHaveLength(index + 1)
    }
  } finally {
    which.mockRestore()
    await api.close()
    f.cleanup()
  }
})

async function seedSubscriptions(home: string, accounts: [string, boolean][]) {
  const secret = crypto.randomUUID()
  const files = await Promise.all(
    accounts.map(async ([id, oauth]) => {
      const dir = await privateDirectory(
        home,
        connectionKey(id, { provider: 'chatgpt' }),
      )
      return { file: join(dir, 'accounts.db'), oauth }
    }),
  )
  try {
    expect(
      await isolated(
        home,
        'seed-subscriptions',
        `import { OpenCode } from ${module('@opencode/sdk')}
const { files, secret } = JSON.parse(process.argv[2])
for (const { file, oauth } of files) {
  const host = await OpenCode.create({
    database: { path: file },
    models: { fetch: false, snapshot: true },
    config: { project: false, claude: false },
    fetch: async () => new Response(null, { status: 403 }),
    log: { emit: () => {} },
  })
  await host.credential.create({
    integrationID: 'openai',
    value: oauth
      ? { type: 'oauth', methodID: 'chatgpt-headless', access: secret, refresh: secret,
          expires: Date.now() + 3600000, metadata: { accountID: 'synthetic-account' } }
      : { type: 'key', key: secret },
    activate: true,
  })
  await host.close()
}
process.exit(0)
`,
        [JSON.stringify({ files, secret })],
      ),
    ).toBe(0)
  } finally {
    await disposeWorkers()
  }
  return { files, secret }
}

test.skipIf(process.platform !== 'linux')(
  'cold ChatGPT model discovery restores a local SDK catalog once and survives reopen',
  async () => {
    const f = fixture()
    const settled: ConnectionInfo[] = []
    const snapshots = new Map<string, [string, string[]][]>()
    const cache = {
      read: (key: string) => snapshots.get(key),
      write: (key: string, entries: [string, string[]][]) => {
        snapshots.set(key, entries)
      },
    }
    let api = f.open(undefined, (info) => settled.push(info), cache)
    try {
      f.configs.invalid = { provider: 'chatgpt' }
      f.configs.empty = { provider: 'chatgpt' }
      f.configs.unreadable = { provider: 'chatgpt' }
      const { files, secret } = await seedSubscriptions(f.home, [
        ['sub', true],
        ['invalid', false],
      ])
      const empty = await privateDirectory(
        f.home,
        connectionKey('empty', { provider: 'chatgpt' }),
      )
      const db = new Database(join(empty, 'accounts.db'))
      db.close()
      const unreadable = await privateDirectory(
        f.home,
        connectionKey('unreadable', { provider: 'chatgpt' }),
      )
      writeFileSync(join(unreadable, 'accounts.db'), 'not SQLite')
      const snapshot = () => api.list()
      const before = await snapshot()
      expect(before.find(({ id }) => id === 'sub')?.status).toBe(
        'unauthenticated',
      )
      expect(await api.reasoningVariants('sub/gpt-5.4')).toEqual([])
      const start = f.reads()
      const [models, same] = await Promise.all([
        api.listModels('sub'),
        api.listModels('sub'),
      ])
      // Two initial reads, one shared completion check, two resumed reads.
      expect(f.reads() - start).toBe(5)
      expect(models.length).toBeGreaterThan(0)
      expect(models.every((model) => model.startsWith('sub/'))).toBe(true)
      expect(same).toEqual(models)
      expect(await api.cachedModels('sub')).toEqual(models)
      const after = await snapshot()
      expect(after.find(({ id }) => id === 'sub')).toEqual({
        id: 'sub',
        provider: 'chatgpt',
        method: 'chatgpt',
        status: 'connected',
      })
      expect(JSON.stringify([models, after]).includes(secret)).toBe(false)
      expect(await api.listModels('invalid')).toEqual([])
      expect(await api.listModels('empty')).toEqual([])
      expect(await api.listModels('unreadable')).toEqual([])
      for (const info of await snapshot()) {
        if (info.id === 'invalid' || info.id === 'empty')
          expect(info.status).toBe('unauthenticated')
        if (info.id === 'unreadable')
          expect(info.status).toBe('reconnect_required')
      }
      expect(settled).toEqual([])
      expect([...snapshots.keys()]).toEqual([
        connectionKey('sub', { provider: 'chatgpt' }),
      ])
      for (const { file } of files) {
        const saved = new Database(file, { readonly: true })
        try {
          expect(
            saved.query('SELECT count(*) AS n FROM session_v2').get(),
          ).toEqual({ n: 0 })
        } finally {
          saved.close()
        }
      }
      await api.close()
      api = f.open(undefined, undefined, cache)
      expect(await api.cachedModels('sub')).toEqual(models)
      expect((await snapshot()).find(({ id }) => id === 'sub')?.status).toBe(
        'unauthenticated',
      )
      expect(await api.listModels('sub')).toEqual(models)
      expect((await snapshot()).find(({ id }) => id === 'sub')?.status).toBe(
        'connected',
      )
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  60000,
)

test.skipIf(process.platform !== 'linux')(
  'cold ChatGPT discovery does not publish after reconfiguration, manual reconnect or close',
  async () => {
    const f = fixture()
    let api = f.open()
    try {
      f.configs.closing = { provider: 'chatgpt' }
      await seedSubscriptions(f.home, [
        ['sub', true],
        ['closing', true],
      ])
      const stale = api.listModels('sub')
      await Bun.sleep(0)
      f.configs.sub = { provider: 'anthropic' }
      await expect(stale).rejects.toMatchObject({ code: 'CONFLICT' })
      expect((await api.list()).find(({ id }) => id === 'sub')).toMatchObject({
        provider: 'anthropic',
        status: 'unauthenticated',
      })
      f.configs.sub = { provider: 'chatgpt' }
      const overlap = api.listModels('sub')
      expect(await api.reconnect('sub')).toMatchObject({ status: 'connecting' })
      expect(await overlap).toEqual([])
      expect(
        (await api.list()).find(({ id }) => id === 'sub')?.status,
      ).not.toBe('connected')
      await api.close()
      api = f.open()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const checkRead = f.reads() + 2
      f.beforeRead(async () => {
        if (f.reads() !== checkRead) return
        entered.resolve()
        await resume.promise
      })
      const pending = api.listModels('closing').then(
        (models) => ({ models }),
        (error: unknown) => ({ error }),
      )
      try {
        expect(
          await Promise.race([
            entered.promise.then(() => 'checking'),
            pending.then(() => 'returned before checking'),
          ]),
        ).toBe('checking')
        await api.close()
      } finally {
        resume.resolve()
      }
      expect(await pending).toMatchObject({ error: { code: 'UNAVAILABLE' } })
      await expect(api.list()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  60000,
)

test.skipIf(process.platform !== 'linux')(
  'overlapping ChatGPT model option changes preserve the first lookup for the new options',
  async () => {
    const f = fixture()
    const baseline = f.open()
    const entered = Promise.withResolvers<void>()
    const create = subscriptions.subscriptionSessions
    const watch = spyOn(
      subscriptions,
      'subscriptionSessions',
    ).mockImplementation((...args) => {
      const sessions = create(...args)
      return {
        ...sessions,
        discover(...input) {
          const pending = sessions.discover(...input)
          // Signal after entering the real worker queue, before its IPC result.
          entered.resolve()
          return pending
        },
      }
    })
    const api = f.open()
    watch.mockRestore()
    try {
      await seedSubscriptions(f.home, [['sub', true]])
      const saved = await baseline.listModels('sub')
      expect(saved.length).toBeGreaterThan(0)
      await baseline.close()
      const old = api.listModels('sub').then(
        (models) => ({ models }),
        (error: unknown) => ({ error }),
      )
      expect(
        await Promise.race([
          entered.promise.then(() => 'queued'),
          old.then(() => 'returned before queuing'),
        ]),
      ).toBe('queued')
      f.configs.sub = { provider: 'chatgpt', models: { 'new-option': {} } }
      const [models, stale] = await Promise.all([api.listModels('sub'), old])
      expect(stale).toMatchObject({ error: { code: 'CONFLICT' } })
      expect(models).toEqual(['sub/new-option', ...saved])
      expect((await api.list()).find(({ id }) => id === 'sub')?.status).toBe(
        'connected',
      )
    } finally {
      await baseline.close()
      await api.close()
      f.cleanup()
    }
  },
  60000,
)

test.skipIf(process.platform !== 'linux')(
  'cold ChatGPT discovery replaces a settled Claude worker on a reused ID',
  async () => {
    const f = fixture()
    const settled = Promise.withResolvers<ConnectionInfo>()
    const updates: ConnectionInfo[] = []
    const api = f.open(undefined, (info) => {
      updates.push(info)
      settled.resolve(info)
    })
    const bin = join(f.home, 'bin')
    const cli = join(bin, 'claude')
    mkdirSync(bin)
    writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    const baseWhich = Bun.which.bind(Bun)
    const which = spyOn(Bun, 'which').mockImplementation((name, options) =>
      name === 'claude' ? cli : baseWhich(name, options),
    )
    try {
      await seedSubscriptions(f.home, [['sub', true]])
      f.configs.sub = { provider: 'claude-agent' }
      expect(await api.reconnect('sub')).toMatchObject({
        provider: 'claude-agent',
        status: 'connecting',
      })
      expect(await settled.promise).toMatchObject({
        id: 'sub',
        provider: 'claude-agent',
        status: 'reconnect_required',
      })
      expect(await api.listModels('sub')).toEqual([])
      f.configs.sub = { provider: 'chatgpt' }
      expect((await api.list()).find(({ id }) => id === 'sub')).toMatchObject({
        provider: 'chatgpt',
        status: 'unauthenticated',
      })
      const models = await api.listModels('sub')
      expect(models.length).toBeGreaterThan(0)
      expect(models.every((model) => model.startsWith('sub/'))).toBe(true)
      expect((await api.list()).find(({ id }) => id === 'sub')).toEqual({
        id: 'sub',
        provider: 'chatgpt',
        method: 'chatgpt',
        status: 'connected',
      })
      expect(updates.map(({ provider }) => provider)).toEqual(['claude-agent'])
    } finally {
      which.mockRestore()
      await api.close()
      f.cleanup()
    }
  },
  60000,
)

test('environment gateways recheck credentials and never expose or store the value', async () => {
  const f = fixture()
  const name = `Q3_TEST_${crypto.randomUUID().replaceAll('-', '')}`
  const secret = crypto.randomUUID()
  f.configs.gateway = {
    provider: 'openai-compatible',
    base_url: 'https://gateway.example.invalid/v1',
    credential_env: name,
    models: { 'vendor/model': {} },
  }
  const api = f.open()
  try {
    expect((await api.reconnect('gateway')).status).toBe('reconnect_required')
    process.env[name] = secret
    const result = await api.reconnect('gateway')
    expect(result.status).toBe('connected')
    expect(JSON.stringify([result, await api.list()])).not.toContain(secret)
    await expect(
      api.authenticate({
        connectionId: 'gateway',
        method: 'api_key',
        apiKey: secret,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    delete process.env[name]
    expect((await api.reconnect('gateway')).status).toBe('reconnect_required')
    expect(readdirSync(f.home)).toEqual([])
  } finally {
    delete process.env[name]
    await api.close()
    f.cleanup()
  }
})

test('identical nested model IDs retain distinct connection references', async () => {
  const f = fixture()
  const gateway = f.configs.gateway
  if (!gateway) throw Error('Missing gateway fixture')
  f.configs.backup = { ...gateway }
  const api = f.open()
  try {
    const refs = await Promise.all([
      api.listModels('gateway'),
      api.listModels('backup'),
    ])
    expect(refs.flat()).toEqual(['gateway/vendor/model', 'backup/vendor/model'])
  } finally {
    await api.close()
    f.cleanup()
  }
})

test('listing and unsupported authentication do not create hosts or claim success', async () => {
  const f = fixture()
  const api = f.open()
  try {
    expect((await api.list()).map((c) => c.method)).toEqual([
      'api_key',
      'api_key',
      'chatgpt',
      'claude',
      'api_key',
    ])
    expect(await api.listModels('gateway')).toEqual(['gateway/vendor/model'])
    expect((await api.list()).find((c) => c.id === 'sub')?.status).toBe(
      'unauthenticated',
    )
    expect(await api.listModels('sub')).toEqual([])
    expect((await api.reconnect('claude')).status).toBe('unavailable')
    await expect(api.reconnect('constructor')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(
      api.authenticate({ connectionId: 'a', method: 'chatgpt' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      api.authenticate({ connectionId: 'a', method: 'api_key', apiKey: ' ' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(readdirSync(f.home)).toEqual([])
  } finally {
    await api.close()
    f.cleanup()
  }
})

test.skipIf(process.platform !== 'linux')(
  'embedded credentials survive reopen and stay scoped to the saved connection',
  async () => {
    const f = fixture()
    let api = f.open()
    const key = crypto.randomUUID()
    try {
      const result = await api.authenticate({
        connectionId: 'a',
        method: 'api_key',
        apiKey: key,
      })
      expect(result.status).toBe('connected')
      const models = await api.listModels('a')
      expect(models.length).toBeGreaterThan(0)
      expect(models.every((m) => m.startsWith('a/'))).toBe(true)
      expect(await api.listModels('b')).toEqual([])
      const ref = 'a/gpt-5.4'
      expect(models).toContain(ref)
      const levels = await api.reasoningVariants(ref)
      expect(levels).toContain('high')
      expect(await api.reasoningVariants('a/unknown')).toEqual([])
      expect(await api.reasoningVariants('b/gpt-5.4')).toEqual([])
      const env = 'Q3_CONNECTIONS_REASONING_TEST'
      process.env[env] = crypto.randomUUID()
      try {
        f.configs.env = { provider: 'openai', credential_env: env }
        expect(await api.reasoningVariants('env/gpt-5.4')).toEqual(levels)
        f.configs.env = { provider: 'anthropic', credential_env: env }
        expect(await api.reasoningVariants('env/gpt-5.4')).toEqual([])
        f.configs.env = {
          provider: 'openai',
          credential_env: env,
          base_url: 'https://example.invalid',
        }
        expect(await api.reasoningVariants('env/gpt-5.4')).toEqual([])
      } finally {
        delete process.env[env]
      }
      expect(
        JSON.stringify([result, models, await api.list(), f.configs]),
      ).not.toContain(key)
      expect((await api.list()).find((c) => c.id === 'a')?.status).toBe(
        'connected',
      )
      await api.close()
      // Storing a login and listing models create no session beside it.
      const stores = [
        ...new Bun.Glob('credentials/opencode/*/accounts.db').scanSync({
          cwd: f.home,
          absolute: true,
        }),
      ]
      expect(stores.length).toBeGreaterThan(0)
      expect(stores).toEqual(
        expect.arrayContaining(
          ['a', 'b'].map((id) =>
            join(
              f.home,
              'credentials',
              'opencode',
              connectionKey(id, { provider: 'openai' }),
              'accounts.db',
            ),
          ),
        ),
      )
      expect(stores).toHaveLength(2)
      for (const store of stores) {
        const db = new Database(store)
        const query = db.prepare('SELECT count(*) AS n FROM session_v2')
        expect(query.get()).toEqual({ n: 0 })
        query.finalize()
        db.close()
      }
      api = f.open(20)
      expect((await api.reconnect('a')).status).toBe('connected')
      await Bun.sleep(100)
      expect((await api.reconnect('a')).status).toBe('connected')
      expect((await api.reconnect('b')).status).toBe('unauthenticated')
      f.configs.a = { provider: 'anthropic' }
      expect((await api.reconnect('a')).status).toBe('unauthenticated')
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  120000,
)

test.skipIf(process.platform !== 'linux')(
  'late SDK results cannot report success for a removed or replaced connection',
  async () => {
    const f = fixture()
    const api = f.open()
    try {
      const pending = ['a', 'b'].map((connectionId) =>
        api.authenticate({
          connectionId,
          method: 'api_key',
          apiKey: crypto.randomUUID(),
        }),
      )
      const results = Promise.allSettled(pending)
      // Let both requests read settings before the isolated SDK worker responds.
      await Bun.sleep(0)
      delete f.configs.a
      f.configs.b = { provider: 'anthropic' }
      // Neither connection has to finish before the other.
      expect(await results).toMatchObject([
        { status: 'rejected', reason: { code: 'NOT_FOUND' } },
        { status: 'rejected', reason: { code: 'CONFLICT' } },
      ])
      expect((await api.list()).find((c) => c.id === 'b')?.status).toBe(
        'unauthenticated',
      )
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  60000,
)

test.skipIf(process.platform !== 'linux')(
  'storage failures are sanitized',
  async () => {
    const f = fixture()
    const api = f.open()
    const key = crypto.randomUUID()
    try {
      writeFileSync(join(f.home, 'credentials'), 'blocked')
      await expect(
        api.authenticate({ connectionId: 'a', method: 'api_key', apiKey: key }),
      ).rejects.toMatchObject({
        code: 'UNAVAILABLE',
        message: 'Connection storage is unavailable.',
      })
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'opening the gateway catalog restores a saved SDK key for the same endpoint only',
  async () => {
    const f = fixture()
    let api = f.open()
    try {
      const auth = await api.authenticate({
        connectionId: 'gateway',
        method: 'api_key',
        apiKey: crypto.randomUUID(),
      })
      expect(auth.status).toBe('connected')
      await api.close()
      api = f.open()
      expect(await api.listModels('gateway')).toEqual(['gateway/vendor/model'])
      const state = async () =>
        (await api.list()).find((c) => c.id === 'gateway')?.status
      expect(await state()).toBe('connected')
      f.configs.gateway = {
        provider: 'openai-compatible',
        base_url: 'https://different.example.invalid/v1',
      }
      await api.listModels('gateway')
      expect(await state()).toBe('unauthenticated')
    } finally {
      await api.close()
      f.cleanup()
    }
  },
  60000,
)
