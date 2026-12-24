import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import type { LogChunk, LogRead, ToolCallDetails } from '../../../api/tools'

const maxBytes = 64 * 1024
const maxLines = 200
const filename = 'output.log'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid tool log position.')
}

function directory(
  root: string,
  executionId: string,
  callId: string,
  create: boolean,
) {
  for (const id of [executionId, callId]) {
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$/.test(id) ||
      id.endsWith('.')
    )
      throw new ApiError('VALIDATION_ERROR', 'Invalid tool log identifier.')
  }
  let path = resolve(root)
  const parts = [
    '.q3studio',
    'state',
    'executions',
    executionId,
    'tools',
    callId,
  ]
  if (create) parts.push('work')
  for (const part of parts) {
    path = join(path, part)
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) throw new ApiError('NOT_FOUND', 'Tool log not found.')
    if (!entry.isDirectory())
      throw new ApiError('PERMISSION_DENIED', 'Unsafe tool log directory.')
  }
  return create ? resolve(path, '..') : path
}

export function callDirectory(
  root: string,
  executionId: string,
  callId: string,
): string {
  return directory(root, executionId, callId, true)
}

/** Never use callDirectory here: recovery must not recreate a missing call. */
export function removeToolWork(
  root: string,
  call: Pick<ToolCallDetails, 'executionId' | 'id' | 'endedAt'>,
) {
  const end = Date.parse(call.endedAt ?? '')
  if (!Number.isFinite(end))
    throw new ApiError('CONFLICT', 'Tool call is not finished.')
  let parent: string
  try {
    parent = directory(root, call.executionId, call.id, false)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') return
    throw error
  }
  const path = join(parent, 'work')
  const work = lstatSync(path, { throwIfNoEntry: false })
  if (!work) return
  if (!work.isDirectory())
    throw new ApiError('CONFLICT', 'Unsafe tool working directory.')
  // Tool output is disposable, but changes after the call ended may be manual.
  function check(file: string) {
    const item = lstatSync(file)
    if (item.dev !== work?.dev || Math.floor(item.mtimeMs) > end)
      throw new ApiError(
        'CONFLICT',
        'Tool working directory changed after execution.',
      )
    if (item.isDirectory())
      for (const name of readdirSync(file)) check(join(file, name))
  }
  check(path)
  rmSync(path, { recursive: true })
}

export function openLog(root: string, executionId: string, callId: string) {
  const path = join(callDirectory(root, executionId, callId), filename)
  const fd = openSync(path, 'wx', 0o600)
  let closed = false
  return {
    write(bytes: Uint8Array) {
      if (closed) throw new Error('Tool log is closed.')
      let offset = 0
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset)
        if (!written)
          throw new ApiError('UNAVAILABLE', 'Unable to write tool log.')
        offset += written
      }
    },
    close() {
      if (closed) return
      closed = true
      try {
        return logIdentity(fd)
      } finally {
        closeSync(fd)
      }
    },
  }
}

function continuation(byte: number | undefined) {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

// Leave an unfinished code point for the next read, including at live EOF.
function completeEnd(bytes: Buffer) {
  let i = bytes.length - 1
  while (i >= 0 && i >= bytes.length - 4 && continuation(bytes[i])) i--
  const lead = bytes[i] ?? 0
  if (lead < 0xc2 || lead > 0xf4) return bytes.length
  const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
  return i + width > bytes.length ? i : bytes.length
}

function chunk(
  fd: number,
  size: number,
  scope: string,
  read: LogRead,
): LogChunk {
  const cursor = (offset: number) => scope + offset
  if (!read || typeof read !== 'object' || Object.keys(read).length !== 1)
    invalid()
  let position = size
  let lines = maxLines
  const forward = 'after' in read
  if ('tail' in read) {
    if (
      typeof read.tail !== 'number' ||
      !Number.isSafeInteger(read.tail) ||
      read.tail < 1
    )
      invalid()
    lines = Math.min(read.tail, maxLines)
  } else {
    const value = forward ? read.after : read.before
    if (typeof value !== 'string') invalid()
    position = Number(value.slice(scope.length))
    if (
      !Number.isSafeInteger(position) ||
      position < 0 ||
      position > size ||
      value !== cursor(position)
    )
      invalid()
  }
  const boundary = forward ? position : Math.max(0, position - maxBytes)
  // Inspect up to three preceding bytes to distinguish a split character
  // from malformed output that starts with a stray continuation byte.
  const base = Math.max(0, boundary - 3)
  const limit = forward ? Math.min(size, position + maxBytes) : position
  const bytes = Buffer.alloc(limit - base)
  let filled = 0
  while (filled < bytes.length) {
    const n = readSync(fd, bytes, filled, bytes.length - filled, base + filled)
    if (!n) throw new ApiError('CONFLICT', 'Tool log changed during read.')
    filled += n
  }
  let start = boundary - base
  const lead = completeEnd(bytes.subarray(0, start))
  if (lead < start && continuation(bytes[start])) {
    if (forward) invalid()
    const first = bytes[lead] ?? 0
    const width = first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4
    while (start < lead + width && continuation(bytes[start])) start++
  }
  let end = start + completeEnd(bytes.subarray(start))
  if (forward) {
    for (let i = start; i < end; i++) {
      if (bytes[i] === 10 && --lines === 0) {
        end = i + 1
        break
      }
    }
  } else {
    if ('before' in read && end !== bytes.length) invalid()
    // A trailing newline terminates the last line.
    for (let i = end - 2; i >= start; i--) {
      if (bytes[i] === 10 && --lines === 0) {
        start = i + 1
        break
      }
    }
  }
  return {
    text: bytes.toString('utf8', start, end),
    previous: base + start ? cursor(base + start) : null,
    next: cursor(base + end),
  }
}

export function checkedLog(root: string, executionId: string, callId: string) {
  const path = join(directory(root, executionId, callId, false), filename)
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) throw new ApiError('NOT_FOUND', 'Tool log not found.')
  if (!entry.isFile() || entry.nlink !== 1)
    throw new ApiError('PERMISSION_DENIED', 'Unsafe tool log.')
  return { path, entry }
}

function logIdentity(fd: number) {
  const stat = fstatSync(fd, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) return
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function openRead(
  root: string,
  executionId: string,
  callId: string,
  read: LogRead = { tail: maxLines },
  identity?: string,
) {
  const { path, entry } = checkedLog(root, executionId, callId)
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== entry.dev ||
      stat.ino !== entry.ino
    )
      throw new ApiError('CONFLICT', 'Tool log changed during open.')
    const verify = () => {
      if (identity !== undefined && logIdentity(fd) !== identity)
        throw new ApiError('CONFLICT', 'Tool log changed after completion.')
    }
    verify()
    const scope = `${executionId}:${callId}:`
    const result = chunk(fd, stat.size, scope, read)
    verify()
    return { result, more: result.next !== scope + stat.size }
  } finally {
    closeSync(fd)
  }
}

export async function readLog(
  root: string,
  executionId: string,
  callId: string,
  read?: LogRead,
): Promise<LogChunk> {
  return openRead(root, executionId, callId, read).result
}

export function readClosedLog(
  root: string,
  executionId: string,
  callId: string,
  identity: string,
  read: LogRead,
) {
  const { result, more } = openRead(root, executionId, callId, read, identity)
  return {
    text: result.text,
    ...(more && result.text ? { next_cursor: result.next } : {}),
  }
}
