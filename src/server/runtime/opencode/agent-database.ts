import { Database } from 'bun:sqlite'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ApiError } from '../../../api/error'

/** One project's SDK sessions with one connection. It holds no secret. */
export function sessionDatabase(root: string, connection: string) {
  return join(
    resolve(root),
    '.q3studio',
    'state',
    'assistant',
    `${connection}.db`,
  )
}

const denied = () =>
  new ApiError('PERMISSION_DENIED', 'Private session database required.')

/** Refuse links and foreign files anywhere the database is kept. */
export async function prepareSessionDatabase(database: string) {
  const directory = dirname(database)
  for (const path of [
    dirname(dirname(directory)),
    dirname(directory),
    directory,
  ]) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid?.()) throw denied()
    if (path === directory && info.mode & 0o077) throw denied()
  }
  for (const suffix of ['', '-wal', '-shm', '-journal', '.lock', '.account']) {
    const info = await lstat(database + suffix).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      },
    )
    if (
      info &&
      (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1)
    )
      throw denied()
  }
}

/**
 * Opening an SDK host resumes every unfinished session of its database, which
 * takes over turns that another process is still running. A worker therefore
 * holds this lock while it opens a database or runs a turn on it. The system
 * releases it when the process ends, however it ends.
 */
export function tryLock(database: string): (() => void) | undefined {
  const lock = new Database(`${database}.lock`, { create: true })
  try {
    chmodSync(`${database}.lock`, 0o600)
    lock.run('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error
    return
  }
  return () => lock.close()
}

/**
 * The lock of one process, shared by everything in it that holds it. It still
 * excludes every other process, until its last holder releases it.
 */
export function sharedLock(database: string) {
  let holders = 0
  let held: (() => void) | undefined
  return async (signal: AbortSignal) => {
    for (;;) {
      signal.throwIfAborted()
      held ??= tryLock(database)
      if (held) break
      await Bun.sleep(100)
    }
    holders++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--holders) return
      held?.()
      held = undefined
    }
  }
}

export function removeDatabase(database: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    rmSync(`${database}${suffix}`, { force: true })
}

/** The SDK would create it with the umask. Its own files copy this mode. */
export function createDatabase(database: string) {
  writeFileSync(database, '', { flag: 'a', mode: 0o600 })
  chmodSync(database, 0o600)
}

export function accountOf(database: string) {
  try {
    return readFileSync(`${database}.account`, 'utf8')
  } catch {
    return undefined
  }
}
