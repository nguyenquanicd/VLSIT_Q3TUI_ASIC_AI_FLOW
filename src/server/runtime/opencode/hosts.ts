import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import { ApiError } from '../../../api/error'
import type { ConnectionConfig } from '../../../api/settings'

type Entry<T> = {
  host: Promise<T>
  users: number
  timer?: ReturnType<typeof setTimeout>
}
type Factory<T> = (path: string, config: ConnectionConfig) => Promise<T>

export { connectionProblem } from '../../../api/settings'

export function environmentKey(config: ConnectionConfig) {
  if (!('credential_env' in config) || !config.credential_env) return
  const key = process.env[config.credential_env]
  return key?.trim() && !/[\r\n]/.test(key) ? key.trim() : undefined
}

export function integrationId(config: ConnectionConfig) {
  return config.provider === 'chatgpt' ||
    config.provider === 'openai-compatible'
    ? 'openai'
    : config.provider
}

export function connectionKey(connection: string, config: ConnectionConfig) {
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        connection,
        config.provider,
        'base_url' in config ? config.base_url : null,
        'credential_env' in config ? config.credential_env : null,
      ]),
    )
    .digest('hex')
  return id
}
export function hasAccountStore(
  home: string,
  id: string,
  config: ConnectionConfig,
) {
  return existsSync(
    join(
      home,
      'credentials',
      'opencode',
      connectionKey(id, config),
      'accounts.db',
    ),
  )
}

export async function privateDirectory(home: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id))
    throw new ApiError('VALIDATION_ERROR', 'Invalid connection key.')
  await mkdir(home, { recursive: true, mode: 0o700 })
  let dir = home
  for (const segment of ['credentials', 'opencode', id]) {
    dir = join(dir, segment)
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(dir)
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    )
      throw new ApiError(
        'PERMISSION_DENIED',
        'Private connection directory required.',
      )
  }
  return dir
}

// Credentials are active across all sessions of an SDK host. Keep both the
// host and its credential database scoped to one connection and destination.
export class ConnectionHosts<
  T extends { close(): Promise<void> } = OpenCode.Interface,
> {
  private readonly entries = new Map<string, Entry<T>>()
  private readonly closing = new Map<string, Promise<void>>()
  private stopped = false
  constructor(
    private readonly home: string,
    private readonly create: Factory<T>,
    private readonly idleMs = 60000,
  ) {}
  private async open(id: string, config: ConnectionConfig) {
    await this.closing.get(id)
    const dir = await privateDirectory(this.home, id)
    const db = join(dir, 'accounts.db')
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const info = await lstat(db + suffix).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        },
      )
      if (
        info &&
        (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1)
      )
        throw new ApiError(
          'PERMISSION_DENIED',
          'Private connection database required.',
        )
    }
    return this.create(db, config)
  }
  private retire(key: string, entry: Entry<T>) {
    if (this.entries.get(key) !== entry) return
    clearTimeout(entry.timer)
    this.entries.delete(key)
    const done = entry.host
      .then(
        (host) => host.close(),
        () => {},
      )
      .finally(() => this.closing.delete(key))
    this.closing.set(key, done)
    return done
  }
  async use<R>(
    id: string,
    config: ConnectionConfig,
    run: (host: T) => Promise<R>,
  ): Promise<R> {
    if (this.stopped)
      throw new ApiError('UNAVAILABLE', 'Connection hosts closed.')
    const key = connectionKey(id, config)
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { host: this.open(key, config), users: 0 }
      this.entries.set(key, entry)
    }
    clearTimeout(entry.timer)
    entry.users++
    try {
      const host = await entry.host.catch((error) => {
        if (this.entries.get(key) === entry) this.entries.delete(key)
        throw error
      })
      return await run(host)
    } finally {
      entry.users--
      if (!entry.users && this.entries.get(key) === entry) {
        const idle = entry
        entry.timer = setTimeout(() => {
          void this.retire(key, idle)?.catch(() => {})
        }, this.idleMs)
        entry.timer.unref()
      }
    }
  }
  async close() {
    this.stopped = true
    for (const [key, entry] of this.entries) this.retire(key, entry)
    await Promise.all(this.closing.values())
  }
}
export function embeddedHosts(
  home: string,
  options: OpenCode.CreateOptions = {},
) {
  return new ConnectionHosts(home, async (path) => {
    const { OpenCode } = await import('@opencode/sdk')
    return OpenCode.create({ ...options, database: { path } })
  })
}
