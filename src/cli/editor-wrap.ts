import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { ApiError } from '../api/error'

const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | noFollow
const byteLimit = 'false\n'.length

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code
}

function unsafe(): never {
  throw new ApiError(
    'PERMISSION_DENIED',
    'Unsafe editor wrap preference storage.',
  )
}

function invalid(): never {
  throw new ApiError(
    'VALIDATION_ERROR',
    'Expected a boolean editor wrap preference.',
  )
}

async function optional<T>(operation: Promise<T>) {
  try {
    return await operation
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error
  }
}

function child(directory: FileHandle, name: string) {
  // Linux/WSL: bind operations to the checked directory, not its lexical path.
  return `/proc/self/fd/${directory.fd}/${name}`
}

async function withState<T>(
  create: boolean,
  use: (path: string, uid: number, directory: FileHandle) => Promise<T>,
) {
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || uid === undefined)
    throw new ApiError(
      'UNAVAILABLE',
      'Editor wrap storage requires Linux or WSL 2.',
    )
  const home = process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio')
  if (!isAbsolute(home)) unsafe()
  const parts = resolve(home).split('/').filter(Boolean)
  if (parts.length === 0) unsafe()
  const homeIndex = parts.length - 1
  parts.push('state')
  let directory = await open('/', directoryFlags)
  try {
    for (const [index, part] of parts.entries()) {
      const path = child(directory, part)
      if (create)
        await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
          if (errno(error) !== 'EEXIST') throw error
        })
      const candidate = open(path, directoryFlags)
      const next = await (create ? candidate : optional(candidate))
      if (!next) return undefined
      const parent = directory
      directory = next
      await parent.close()
      const info = await directory.stat()
      // A standard sticky system directory (e.g. /tmp) is safe to traverse,
      // but home and state themselves must be controlled by the current user.
      const ancestor = index < homeIndex
      if (
        (info.uid !== uid && !(ancestor && info.uid === 0)) ||
        ((info.mode & 0o022) !== 0 &&
          !(ancestor && (info.mode & 0o1000) !== 0)) ||
        (index > homeIndex && (info.mode & 0o077) !== 0)
      )
        unsafe()
    }
    return await use(child(directory, 'editor-wrap'), uid, directory)
  } finally {
    await directory.close()
  }
}

async function checkFile(entry: Promise<Stats>, uid: number) {
  const info = await entry
  if (
    !info.isFile() ||
    info.uid !== uid ||
    info.nlink !== 1 ||
    (info.mode & 0o077) !== 0
  )
    unsafe()
  return info
}

async function read(path: string, uid: number) {
  if (!(await optional(checkFile(lstat(path), uid)))) return false
  const file = await open(path, constants.O_RDONLY | noFollow)
  try {
    const info = await checkFile(file.stat(), uid)
    if (info.size > byteLimit) invalid()
    const bytes = Buffer.alloc(byteLimit + 1)
    let count = 0
    while (count < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        count,
        bytes.length - count,
        count,
      )
      if (!bytesRead) break
      count += bytesRead
    }
    const content = bytes.toString('utf8', 0, count)
    if (content === 'true' || content === 'true\n') return true
    if (content === 'false' || content === 'false\n') return false
    return invalid()
  } finally {
    await file.close()
  }
}

async function write(
  path: string,
  uid: number,
  directory: FileHandle,
  enabled: boolean,
) {
  await optional(checkFile(lstat(path), uid))
  const temp = child(directory, `.editor-wrap-${randomUUID()}`)
  const file = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
    0o600,
  )
  let installed = false
  try {
    try {
      await file.writeFile(`${enabled}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    await optional(checkFile(lstat(path), uid))
    await rename(temp, path)
    installed = true
  } finally {
    if (!installed) await optional(unlink(temp))
  }
}

function storageError(error: unknown, action: 'read' | 'save'): never {
  if (error instanceof ApiError) throw error
  switch (errno(error)) {
    case 'ELOOP':
    case 'ENOTDIR':
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return unsafe()
    default:
      throw new ApiError(
        'UNAVAILABLE',
        `Unable to ${action} the editor wrap preference.`,
      )
  }
}

export const editorWrap = {
  async get(): Promise<boolean> {
    try {
      return (await withState(false, read)) ?? false
    } catch (error) {
      return storageError(error, 'read')
    }
  },
  async set(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') invalid()
    try {
      await withState(true, (path, uid, directory) =>
        write(path, uid, directory, enabled),
      )
    } catch (error) {
      storageError(error, 'save')
    }
  },
}
