import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import {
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
import { connections } from '../../src/server/runtime/opencode/connections'
import {
  connectionKey,
  privateDirectory,
} from '../../src/server/runtime/opencode/hosts'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import { disposeWorkers, isolated, module } from './agent-worker-fixture'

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
  const open = (idleMs?: number, settled?: (info: ConnectionInfo) => void) =>
    connections(home, settings, idleMs, settled)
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
    let api = f.open(undefined, (info) => settled.push(info))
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
      api = f.open()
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
        discover(info) {
          const pending = sessions.discover(info)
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
        status: 'unauthenticated',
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
      // Let both requests read settings before the isolated SDK worker responds.
      await Bun.sleep(0)
      delete f.configs.a
      f.configs.b = { provider: 'anthropic' }
      await expect(pending[0]).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(pending[1]).rejects.toMatchObject({ code: 'CONFLICT' })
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
