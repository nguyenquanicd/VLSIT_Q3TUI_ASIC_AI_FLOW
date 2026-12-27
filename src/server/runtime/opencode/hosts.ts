import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import { ApiError } from '../../../api/error'
import type { ConnectionConfig } from '../../../api/settings'

type Entry<T> = {
  host: Promise<T>
  /** The resolved host. */
  value?: T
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
        ...(config.provider === 'claude-agent' &&
        config.claude_profile === 'local'
          ? ['claude-local']
          : []),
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

/**
 * The SDK locks OAuth refresh under `<state>/opencode/locks`. Every worker keeps
 * its own state directory and links only the locks to one private directory, so
 * a refresh token is never spent twice. It is outside the connection stores.
 */
export function shareRefreshLocks(home: string, state: string) {
  const shared = join(resolve(home), 'credentials', 'locks')
  mkdirSync(resolve(home), { recursive: true, mode: 0o700 })
  for (const dir of [dirname(shared), shared]) {
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const info = lstatSync(dir)
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    )
      throw new ApiError(
        'PERMISSION_DENIED',
        'Private lock directory required.',
      )
  }
  const link = join(state, 'opencode', 'locks')
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 })
  const linked = () => {
    try {
      return readlinkSync(link) === shared
    } catch {
      return false
    }
  }
  if (linked()) return
  // Sign-in keeps its state between runs and may hold an unshared directory.
  rmSync(link, { recursive: true, force: true })
  try {
    symlinkSync(shared, link, 'junction')
  } catch (error) {
    if (!linked()) throw error
  }
}

/**
 * Remove a worker's temporary directory. The SDK's helper process exits just
 * after its worker, and until then a network file system reports its open files
 * as busy. Retry briefly, then leave the directory rather than fail.
 */
export async function removeWorkerDirectory(directory: string) {
  for (let delay = 50; delay <= 800; delay *= 2) {
    try {
      rmSync(directory, { recursive: true, force: true })
      return
    } catch {
      await Bun.sleep(delay)
    }
  }
}

function hasSessions(database: string) {
  const db = new Database(database)
  try {
    db.run('PRAGMA busy_timeout = 5000')
    const count = (sql: string) => {
      const query = db.prepare(sql)
      const { n } = query.get() as { n: number }
      query.finalize()
      return n
    }
    return (
      count(
        "SELECT count(*) AS n FROM sqlite_master WHERE name = 'session_v2'",
      ) > 0 && count('SELECT count(*) AS n FROM session_v2') > 0
    )
  } finally {
    db.close()
  }
}

/**
 * A login database holds no session: a host resumes unfinished ones as it
 * opens. Earlier versions ran model requests there, so remove what they left
 * before a host sees it. Their parts, messages and inbox cascade.
 *
 * An older process may still be running one. It holds the database open, so
 * delete only under an exclusive lock, which that prevents. Otherwise leave
 * everything for a later open.
 */
export function removeSessions(database: string) {
  if (!existsSync(database) || !hasSessions(database)) return
  const db = new Database(database)
  try {
    db.run('PRAGMA locking_mode = EXCLUSIVE')
    db.run('PRAGMA foreign_keys = ON')
    db.transaction(() => {
      // Their events, which hold the prompts too, where the schema has them.
      const events = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_sequence'",
      )
      const stored = events.get()
      events.finalize()
      if (stored)
        db.run(
          'DELETE FROM event_sequence WHERE aggregate_id IN (SELECT id FROM session_v2)',
        )
      db.run('DELETE FROM session_v2')
    }).exclusive()
  } catch (error) {
    if (!(error as { code?: string }).code?.startsWith('SQLITE_BUSY'))
      throw error
  } finally {
    db.close()
  }
}

// Credentials are active across all sessions of an SDK host. Keep both the
// host and its credential database scoped to one connection and destination.
export class ConnectionHosts<
  T extends { close(): Promise<void> } = OpenCode.Interface,
> {
  private readonly entries = new Map<string, Entry<T>>()
  private readonly closing = new Map<string, Promise<void>>()
  /** Discarded hosts that other requests are still using. */
  private readonly retiring = new Set<Entry<T>>()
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
    removeSessions(db)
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
      entry.value = host
      return await run(host)
    } finally {
      entry.users--
      if (!entry.users && this.retiring.delete(entry))
        void this.shut(entry).catch(() => {})
      if (!entry.users && this.entries.get(key) === entry) {
        const idle = entry
        entry.timer = setTimeout(() => {
          void this.retire(key, idle)?.catch(() => {})
        }, this.idleMs)
        entry.timer.unref()
      }
    }
  }
  private readonly shutting = new Set<Promise<void>>()
  private shut(entry: Entry<T>) {
    const done = entry.host
      .then(
        (host) => host.close(),
        () => {},
      )
      .finally(() => this.shutting.delete(done))
    this.shutting.add(done)
    return done
  }
  /**
   * Make the next use start a new host. With `host`, only if that one is still
   * current, and it is closed once no request is using it.
   */
  discard(id: string, config: ConnectionConfig, host?: T) {
    const key = connectionKey(id, config)
    const entry = this.entries.get(key)
    if (!entry || (host && entry.value !== host)) return
    if (!host || !entry.users) {
      void this.retire(key, entry)?.catch(() => {})
      return
    }
    this.entries.delete(key)
    this.retiring.add(entry)
  }
  async close() {
    this.stopped = true
    for (const [key, entry] of this.entries) this.retire(key, entry)
    for (const entry of this.retiring) void this.shut(entry).catch(() => {})
    this.retiring.clear()
    await Promise.all([...this.closing.values(), ...this.shutting])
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
