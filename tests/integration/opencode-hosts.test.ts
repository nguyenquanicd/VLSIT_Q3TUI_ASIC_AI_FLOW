import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConnectionHosts,
  connectionKey,
  connectionProblem,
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
