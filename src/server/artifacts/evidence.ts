import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  ArtifactFile,
  FileContent,
  FileContentRequest,
  FileDiff,
} from '../../api/artifacts'
import type { Page, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ResolvedArtifact } from '../../api/workflow'
import { isOmittedInput } from './selective-inputs'

export interface Evidence {
  revision: string
  files: ArtifactFile[]
  hashes: Record<string, string>
}

const blockSize = 64 * 1024
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

function invalid(): never {
  throw new ApiError(
    'VALIDATION_ERROR',
    'Invalid artifact path or page request.',
  )
}

function unsafe(): never {
  throw new ApiError('PERMISSION_DENIED', 'Unsafe artifact location.')
}

function conflict(): never {
  throw new ApiError(
    'CONFLICT',
    'Artifact content changed or failed verification.',
  )
}

// Keep filesystem paths and underlying decoder errors out of client responses.
function guarded<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof ApiError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ApiError('NOT_FOUND', 'Artifact content is missing.')
    throw new ApiError('UNAVAILABLE', 'Unable to access artifact content.')
  }
}

function storage(root: string, create: boolean) {
  let path = resolve(root)
  if (!lstatSync(path).isDirectory()) unsafe()
  for (const part of ['.q3studio', 'state', 'artifacts', 'blobs']) {
    path = join(path, part)
    if (create && !lstatSync(path, { throwIfNoEntry: false })) {
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if (!lstatSync(path).isDirectory()) unsafe()
  }
  return path
}

function privateName(name: string) {
  return /^(?:\.git|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key))$/i.test(
    name,
  )
}

function selector(value: string) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('/') ||
    /[\\:\0]/.test(value) ||
    value.startsWith('!')
  )
    invalid()
  const parts = value.split('/').filter((part) => part && part !== '.')
  if (!parts.length || parts.includes('..')) invalid()
  const pattern = parts.join('/')
  return { pattern, glob: new Bun.Glob(pattern) }
}

function paths(worktree: string, artifact: ResolvedArtifact) {
  if (isOmittedInput(artifact)) return []
  if (!artifact.paths.length) invalid()
  const includes = artifact.paths.map(selector)
  const excludes = artifact.excludes.map(selector)
  const names = new Set<string>()
  if (!lstatSync(worktree).isDirectory()) unsafe()
  function visit(name: string, glob: Bun.Glob) {
    const path = join(worktree, name)
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return
    if (entry.isDirectory()) {
      for (const child of readdirSync(path)) {
        if (privateName(child)) continue
        const relative = name ? `${name}/${child}` : child
        visit(relative, glob)
      }
    } else if (glob.match(name) && !excludes.some((e) => e.glob.match(name))) {
      if (!entry.isFile() || entry.nlink !== 1) unsafe()
      names.add(name)
    }
  }
  for (const { pattern, glob } of includes) {
    let prefix = ''
    for (const part of pattern.split('/')) {
      if (/[*?[{]/.test(part)) break
      if (privateName(part)) unsafe()
      prefix = prefix ? `${prefix}/${part}` : part
      const entry = lstatSync(join(worktree, prefix), { throwIfNoEntry: false })
      if (!entry) break
      if (entry.isSymbolicLink()) unsafe()
    }
    if (prefix === pattern) {
      const entry = lstatSync(join(worktree, prefix), { throwIfNoEntry: false })
      if (entry?.isDirectory()) invalid()
    }
    visit(prefix, glob)
  }
  return [...names].sort()
}

function identity(fd: number) {
  const stat = fstatSync(fd, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) unsafe()
  const stamp = [
    stat.dev,
    stat.ino,
    stat.mode,
    stat.size,
    stat.ctimeNs,
    stat.mtimeNs,
  ].join(':')
  return {
    dev: stat.dev,
    ino: stat.ino,
    stamp,
    size: Number(stat.size),
    readOnly: (stat.mode & 0o222n) === 0n,
  }
}

function withFile<T>(
  path: string,
  run: (fd: number, size: number, stamp: string, readOnly: boolean) => T,
) {
  const entry = lstatSync(path, { bigint: true })
  if (!entry.isFile() || entry.nlink !== 1n) unsafe()
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const before = identity(fd)
    if (before.ino !== entry.ino || before.dev !== entry.dev) unsafe()
    const result = run(fd, before.size, before.stamp, before.readOnly)
    if (identity(fd).stamp !== before.stamp) conflict()
    return result
  } finally {
    closeSync(fd)
  }
}

// A NUL or malformed UTF-8 anywhere makes every page of this file binary.
function scanFile(
  fd: number,
  size: number,
  consume: (chunk: Buffer, offset: number) => void,
) {
  const hash = createHash('sha256')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let binary = false
  const buffer = Buffer.alloc(blockSize)
  let offset = 0
  while (offset < size) {
    const n = readSync(
      fd,
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset,
    )
    if (!n) conflict()
    const bytes = buffer.subarray(0, n)
    hash.update(bytes)
    if (!binary) {
      try {
        binary = bytes.includes(0)
        decoder.decode(bytes, { stream: true })
      } catch {
        binary = true
      }
    }
    consume(bytes, offset)
    offset += n
  }
  if (!binary) {
    try {
      decoder.decode()
    } catch {
      binary = true
    }
  }
  return { hash: hash.digest('hex'), binary, size: offset }
}

function scan(path: string, consume: (chunk: Buffer, offset: number) => void) {
  return withFile(path, (fd, size) => scanFile(fd, size, consume))
}

function blobPath(root: string, hash: string) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) invalid()
  return join(storage(root, false), hash)
}

function blob(
  root: string,
  hash: string,
  consume: (bytes: Buffer, offset: number) => void,
) {
  const result = scan(blobPath(root, hash), consume)
  if (result.hash !== hash) conflict()
  return result
}

function save(store: string, path: string) {
  const temporary = join(store, randomUUID())
  const fd = openSync(temporary, 'wx', 0o400)
  try {
    const result = scan(path, (bytes) => {
      let written = 0
      while (written < bytes.length) {
        const n = writeSync(fd, bytes, written, bytes.length - written)
        if (!n) conflict()
        written += n
      }
    })
    fsyncSync(fd)
    const destination = join(store, result.hash)
    // Publish only complete bytes. Never replace an existing immutable object.
    try {
      linkSync(temporary, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (scan(destination, () => {}).hash !== result.hash) conflict()
    }
    return result
  } finally {
    closeSync(fd)
    unlinkSync(temporary)
  }
}

export function matchingPaths(worktree: string, artifact: ResolvedArtifact) {
  return guarded(() => paths(resolve(worktree), artifact))
}

// A freshness probe never publishes blobs or writes to the project.
export function fingerprint(worktree: string, artifact: ResolvedArtifact) {
  return inspectEvidence(worktree, artifact).revision
}

/** Compute the same live metadata as capture, without publishing blobs. */
export function inspectEvidence(
  worktree: string,
  artifact: ResolvedArtifact,
): Evidence {
  return guarded(() => {
    const base = resolve(worktree)
    const selected = paths(base, artifact)
    const hashes: Record<string, string> = Object.create(null)
    const files = selected.map((path) => {
      const { hash, size, binary } = scan(join(base, path), () => {})
      hashes[path] = hash
      return { path, size, binary }
    })
    return {
      files,
      hashes,
      revision: digest(selected.map((path) => [path, hashes[path]])),
    }
  })
}

export function capture(
  root: string,
  worktree: string,
  artifact: ResolvedArtifact,
): Evidence {
  return guarded(() => {
    const base = resolve(worktree)
    const selected = paths(base, artifact)
    const store = storage(root, true)
    const hashes: Record<string, string> = Object.create(null)
    const files = selected.map((path) => {
      const { hash, size, binary } = save(store, join(base, path))
      hashes[path] = hash
      return { path, size, binary }
    })
    return {
      files,
      hashes,
      revision: digest(selected.map((path) => [path, hashes[path]])),
    }
  })
}

export function readBlob(root: string, hash: string): Buffer {
  return guarded(() => {
    const parts: Buffer[] = []
    blob(root, hash, (bytes) => parts.push(Buffer.from(bytes)))
    return Buffer.concat(parts)
  })
}

function page(request: PageRequest, scope: unknown, cap: number) {
  const limit = request.limit ?? cap
  if (!Number.isSafeInteger(limit) || limit < 1) invalid()
  const prefix = `${digest(scope)}:`
  const cursor = (index: number) => prefix + index
  const offset =
    request.cursor === undefined
      ? 0
      : Number(
          typeof request.cursor === 'string'
            ? request.cursor.slice(prefix.length)
            : NaN,
        )
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (request.cursor !== undefined && cursor(offset) !== request.cursor)
  )
    invalid()
  return { offset, limit: Math.min(limit, cap), cursor }
}

// Only retain verified metadata. Never cache content, open handles or failed scans.
const verified = new Map<string, { stamp: string; binary: boolean }>()
const maxVerified = 64

function readWindow(
  root: string,
  hash: string,
  offset: number,
  window: Buffer,
) {
  const path = blobPath(root, hash)
  const cached = verified.get(path)
  verified.delete(path)
  const result = withFile(path, (fd, size, stamp, readOnly) => {
    if (offset > size) invalid()
    if (readOnly && cached?.stamp === stamp) {
      const length = Math.min(window.length, size - offset)
      let filled = 0
      while (filled < length) {
        const n = readSync(fd, window, filled, length - filled, offset + filled)
        if (!n) conflict()
        filled += n
      }
      return { size, stamp, binary: cached.binary, readOnly }
    }
    const info = scanFile(fd, size, (bytes, start) => {
      const first = Math.max(offset - start, 0)
      const dest = Math.max(start - offset, 0)
      if (first < bytes.length && dest < window.length)
        bytes.copy(window, dest, first)
    })
    if (info.hash !== hash) conflict()
    return { size, stamp, binary: info.binary, readOnly }
  })
  // Writable files can change twice within a single filesystem clock tick.
  // Single-block blobs are already bounded and need no cache entry.
  if (result.readOnly && result.size > blockSize) verified.set(path, result)
  if (verified.size > maxVerified) {
    const oldest = verified.keys().next()
    if (!oldest.done) verified.delete(oldest.value)
  }
  return result
}

export function readPage(
  root: string,
  hash: string,
  request: FileContentRequest,
): FileContent {
  return guarded(() => {
    const { offset, limit, cursor } = page(
      request,
      [request.flow, request.artifactId, request.revision, request.path, hash],
      blockSize,
    )
    const window = Buffer.alloc(limit + 4)
    const { size, binary } = readWindow(root, hash, offset, window)
    let length = Math.min(limit, size - offset)
    if (!binary) {
      const continuation = (i: number) => ((window[i] ?? 0) & 0xc0) === 0x80
      if (continuation(0)) invalid()
      while (length && continuation(length)) length--
      // Even a one-byte request must advance past the first complete character.
      if (length === 0 && offset < size) {
        length = 1
        while (continuation(length)) length++
      }
    }
    const encoding = binary ? 'base64' : 'utf8'
    return {
      encoding,
      content: window.toString(encoding, 0, length),
      ...(offset + length < size
        ? { nextCursor: cursor(offset + length) }
        : {}),
    }
  })
}

const patchLimit = 16 * 1024

function patch(
  root: string,
  path: string,
  oldHash: string | undefined,
  newHash: string | undefined,
) {
  let binary = false
  let large = false
  function lines(hash: string | undefined) {
    if (!hash) return []
    const content = Buffer.alloc(patchLimit)
    const info = blob(root, hash, (bytes, start) => {
      if (start < content.length) bytes.copy(content, start)
    })
    binary ||= info.binary
    large ||= info.size > patchLimit
    return (
      content
        .toString('utf8', 0, Math.min(info.size, content.length))
        .match(/[^\n]*\n|[^\n]+$/g) ?? []
    )
  }
  const before = lines(oldHash)
  const after = lines(newHash)
  if (binary) return null
  const header = `--- ${oldHash ? `a/${path}` : '/dev/null'}\n+++ ${newHash ? `b/${path}` : '/dev/null'}\n`
  const omitted = `${header}[Patch exceeds preview limit]\n`
  if (large) return omitted
  let first = 0
  while (first < before.length && before[first] === after[first]) first++
  let a = before.length
  let b = after.length
  while (a > first && b > first && before[a - 1] === after[b - 1]) {
    a--
    b--
  }
  if (first === a && first === b) return header
  const range = (end: number) =>
    `${end === first ? first : first + 1},${end - first}`
  let result = `${header}@@ -${range(a)} +${range(b)} @@\n`
  for (const [prefix, lines, end] of [
    ['-', before, a],
    ['+', after, b],
  ] as const) {
    for (const line of lines.slice(first, end)) {
      result += prefix + line
      if (!line.endsWith('\n')) result += '\n\\ No newline at end of file\n'
      if (result.length > patchLimit) return omitted
    }
  }
  return Buffer.byteLength(result) > patchLimit ? omitted : result
}

export function diff(
  root: string,
  from: Evidence,
  to: Evidence,
  request: PageRequest = {},
): Page<FileDiff> {
  return guarded(() => {
    const { offset, limit, cursor } = page(
      request,
      [from.revision, to.revision],
      16,
    )
    const paths = [
      ...new Set([...Object.keys(from.hashes), ...Object.keys(to.hashes)]),
    ].sort()
    const items: FileDiff[] = []
    if (offset > paths.length) invalid()
    for (let i = offset; i < paths.length; i++) {
      const path = paths[i]
      if (path === undefined) invalid()
      const oldHash = Object.hasOwn(from.hashes, path)
        ? from.hashes[path]
        : undefined
      const newHash = Object.hasOwn(to.hashes, path)
        ? to.hashes[path]
        : undefined
      if (oldHash === newHash) continue
      if (items.length === limit) return { items, nextCursor: cursor(i) }
      items.push({
        path,
        change: !oldHash ? 'added' : !newHash ? 'deleted' : 'modified',
        patch: patch(root, path, oldHash, newHash),
      })
    }
    return { items }
  })
}
