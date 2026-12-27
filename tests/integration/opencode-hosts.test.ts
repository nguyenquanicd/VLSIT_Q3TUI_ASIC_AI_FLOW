import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConnectionHosts,
  connectionKey,
  connectionProblem,
  removeSessions,
} from '../../src/server/runtime/opencode/hosts'

test('connection identity includes destination and credential source but excludes pricing', () => {
  const config = {
    provider: 'openai-compatible',
    base_url: 'https://gateway.example.invalid/v1',
  } as const
  const id = connectionKey('team', config)
  expect(connectionKey('team', { ...config, models: { other: {} } })).toBe(id)
  expect(
    connectionKey('team', { ...config, credential_env: 'TEAM_KEY' }),
  ).not.toBe(id)
  expect(
    connectionKey('team', {
      ...config,
      base_url: 'https://other.example.invalid/v1',
    }),
  ).not.toBe(id)
  expect(connectionKey('other', config)).not.toBe(id)
  for (const base_url of [
    'http://gateway.example.invalid',
    'https://user@example.invalid',
    'https://example.invalid?key=value',
    'https://example.invalid/#fragment',
  ])
    expect(connectionProblem({ ...config, base_url })).toBeTruthy()
  expect(
    connectionProblem({ ...config, base_url: 'http://127.0.0.1:4000/v1' }),
  ).toBeUndefined()
})

test('local Claude changes the namespace without migrating old isolated connections', () => {
  const config = { provider: 'claude-agent' } as const
  const old = createHash('sha256')
    .update(JSON.stringify(['work', config.provider, null, null]))
    .digest('hex')
  expect(connectionKey('work', config)).toBe(old)
  expect(connectionKey('work', { ...config, claude_profile: 'isolated' })).toBe(
    old,
  )
  const local = { ...config, claude_profile: 'local' } as const
  const key = connectionKey('work', local)
  expect(key).not.toBe(old)
  expect(connectionKey('other', local)).not.toBe(key)
  expect(connectionKey('work', { ...local, models: { opus: {} } })).toBe(key)
})

test.skipIf(process.platform !== 'linux')(
  'connection hosts start on demand and share only the same connection and endpoint',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'q3-hosts-'))
    const paths: string[] = []
    const closed: string[] = []
    const hosts = new ConnectionHosts(
      home,
      async (path) => {
        paths.push(path)
        return {
          path,
          async close() {
            closed.push(path)
          },
        }
      },
      20,
    )
    const config = { provider: 'openai' as const }
    const get = (id: string, base_url?: string) =>
      hosts.use(id, { ...config, base_url }, async (h) => h.path)
    try {
      expect(paths).toHaveLength(0)
      const [a, a2, b, other] = await Promise.all([
        get('a'),
        get('a'),
        get('b'),
        get('a', 'https://gateway.example.invalid'),
      ])
      expect(a2).toBe(a)
      expect(new Set([a, b, other]).size).toBe(3)
      expect(paths).toHaveLength(3)
      await hosts.use('a', config, async () => {
        await Bun.sleep(70)
        expect(closed).not.toContain(a)
        expect(closed).toContain(b)
      })
      expect(await get('b')).toBe(b)
      expect(paths).toHaveLength(4)
    } finally {
      await hosts.close()
      await rm(home, { recursive: true, force: true })
    }
    expect(closed.sort()).toEqual(paths.sort())
    await expect(get('a')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  },
)

test.skipIf(process.platform !== 'linux')(
  'a discarded host closes after its last request, and only while current',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'q3-hosts-discard-'))
    const closed: number[] = []
    let opened = 0
    const hosts = new ConnectionHosts(home, async () => {
      const id = ++opened
      return {
        id,
        async close() {
          closed.push(id)
        },
      }
    })
    const config = { provider: 'openai' as const }
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<{ id: number; close(): unknown }>()
    try {
      const held = hosts.use('a', config, async (host) => {
        started.resolve(host as never)
        await release.promise
      })
      const first = (await started.promise) as never
      await hosts.use('a', config, async () => {
        hosts.discard('a', config, first)
      })
      await hosts.use('a', config, async (host) => expect(host.id).toBe(2))
      expect(closed).toEqual([])
      // A late report of the old host leaves its replacement in place.
      hosts.discard('a', config, first)
      await hosts.use('a', config, async (host) => expect(host.id).toBe(2))
      release.resolve()
      await held
      await Bun.sleep(0)
      expect(closed).toEqual([1])
    } finally {
      release.resolve()
      await hosts.close()
      await rm(home, { recursive: true, force: true })
    }
    expect(closed).toEqual([1, 2])
  },
)

test('leftover sessions are removed where there is no event table', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'q3-leftover-'))
  try {
    const path = join(dir, 'accounts.db')
    const db = new Database(path)
    db.run('CREATE TABLE session_v2 (id TEXT PRIMARY KEY)')
    db.run("INSERT INTO session_v2 VALUES ('s')")
    db.close()
    removeSessions(path)
    const after = new Database(path)
    expect(after.query('SELECT count(*) AS n FROM session_v2').get()).toEqual({
      n: 0,
    })
    after.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')(
  'rejects linked credential directories and databases before opening a host',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'q3-host-links-'))
    const create = async (path: string) => ({ path, async close() {} })
    const open = async () => {
      const hosts = new ConnectionHosts(home, create)
      try {
        return await hosts.use(
          'personal',
          { provider: 'openai' },
          async (h) => h.path,
        )
      } finally {
        await hosts.close()
      }
    }
    try {
      const dir = join(home, 'credentials')
      await symlink(home, dir)
      await expect(open()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await unlink(dir)
      const path = await open()
      await symlink(join(home, 'target'), path)
      await expect(open()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)
