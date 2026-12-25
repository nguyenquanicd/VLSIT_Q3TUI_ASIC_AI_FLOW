import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConnectionConfig, SettingsApi } from '../../src/api/settings'
import { connections } from '../../src/server/runtime/opencode/connections'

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
  const open = (idleMs?: number) => connections(home, settings, idleMs)
  return {
    home,
    configs,
    open,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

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
