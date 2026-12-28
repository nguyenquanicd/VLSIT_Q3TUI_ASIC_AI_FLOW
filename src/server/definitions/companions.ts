import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import {
  companionByteLimit,
  companionInternalPrefix as internal,
  isCompanionContent,
  isCompanionPath,
  companionMaxDepth as maxDepth,
} from '../../api/definition-companion'
import { ApiError } from '../../api/error'
import type {
  CompanionDocument,
  CompanionRef,
  DefinitionKey,
} from '../../api/workflow'
import { registeredSites } from './sites'

const maxEntries = 4096
const maxScanBytes = 64 * companionByteLimit
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK

function invalid(message: string): never {
  throw new ApiError('VALIDATION_ERROR', message)
}
function unsafe(): never {
  throw new ApiError('PERMISSION_DENIED', 'Unsafe or read-only companion path.')
}
function missing(): never {
  throw new ApiError('NOT_FOUND', 'Companion or saved definition not found.')
}
function changed(currentRevision?: string): never {
  throw new ApiError('CONFLICT', 'The companion changed or already exists.', {
    currentRevision,
  })
}
function scanLimit(): never {
  throw new ApiError('UNAVAILABLE', 'Companion scan limit exceeded.')
}
function pathParts(path: unknown) {
  if (!isCompanionPath(path)) invalid('Invalid or protected companion path.')
  const parts = path.split('/')
  // Safe paths always have a final segment.
  return { parents: parts.slice(0, -1), name: parts.at(-1) ?? '' }
}
function input(content: unknown) {
  if (!isCompanionContent(content))
    invalid('Companions must be UTF-8 text of at most 1 MiB without NUL bytes.')
  return content
}
function checkRevision(revision: unknown) {
  if (typeof revision !== 'string' || !revision.trim())
    invalid('Expected a companion revision.')
}

type Entry = NonNullable<ReturnType<typeof entry>>
function entry(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}
function sameNode(a: Entry, b: Entry) {
  return a.dev === b.dev && a.ino === b.ino
}
function sameFile(a: Entry, b: Entry) {
  return (
    sameNode(a, b) &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}
function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code
}

interface Directory {
  binding: string
  anchor: string
  stat: Entry
  parent?: Directory
}
function child(dir: Directory, name: string) {
  return `${dir.anchor}/${name}`
}
// Linux/WSL directory descriptors keep ancestor substitution from redirecting
// reads, mkdir, rename or unlink. A lexical check followed by an absolute-path
// operation would still follow a symlink raced into any parent.
function openDirectory<T>(
  binding: string,
  parent: Directory | undefined,
  operation: (dir: Directory) => T,
  create = false,
): T {
  if (create && !entry(binding)) {
    try {
      mkdirSync(binding)
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error
    }
  }
  let fd: number
  try {
    fd = openSync(
      binding,
      constants.O_RDONLY | constants.O_DIRECTORY | noFollow,
    )
  } catch (error) {
    if (errno(error) === 'ELOOP' || errno(error) === 'ENOTDIR') unsafe()
    if (errno(error) === 'ENOENT') missing()
    throw error
  }
  try {
    return operation({
      binding,
      parent,
      anchor: `/proc/self/fd/${fd}`,
      stat: fstatSync(fd, { bigint: true }),
    })
  } finally {
    closeSync(fd)
  }
}
function descend<T>(
  dir: Directory,
  parts: string[],
  operation: (dir: Directory) => T,
  create = false,
  index = 0,
): T {
  const part = parts[index]
  if (part === undefined) return operation(dir)
  return openDirectory(
    child(dir, part),
    dir,
    (next) => descend(next, parts, operation, create, index + 1),
    create,
  )
}
function checkBinding(dir: Directory) {
  if (dir.parent) checkBinding(dir.parent)
  const current = entry(dir.binding)
  if (!current?.isDirectory() || !sameNode(current, dir.stat)) changed()
}
function checkPrimary(dir: Directory, kind: DefinitionKey['kind']) {
  const stat = entry(child(dir, `${kind.toUpperCase()}.md`))
  if (!stat) missing()
  if (!stat.isFile() || stat.nlink !== 1n) unsafe()
}

function definition<T>(
  roots: Record<'project' | 'user', string>,
  key: DefinitionKey,
  operation: (dir: Directory, readOnly: boolean) => T,
): T {
  if (process.platform !== 'linux')
    throw new ApiError('UNAVAILABLE', 'Safe companion storage is unavailable.')
  const source = key.source
  const [scope, siteId] =
    source.kind === 'site' ? source.siteId.split(':', 2) : [source.kind]
  if (
    (scope !== 'project' && scope !== 'user') ||
    (source.kind === 'site' && !siteId)
  )
    unsafe()
  const parts = resolve(roots[scope]).split('/').filter(Boolean)
  const collection = `${key.kind}s`
  return openDirectory('/', undefined, (root) =>
    descend(root, parts, (base) => {
      // "/." makes the open descriptor refer to the directory even for lstat.
      const owner = registeredSites(`${base.anchor}/.`, scope).find((site) =>
        site.links.some(
          (link) => link.kind === key.kind && link.alias === key.id,
        ),
      )
      if (source.kind === 'site') {
        const link = owner?.links.find(
          (link) => link.kind === key.kind && link.alias === key.id,
        )
        if (
          !owner ||
          !link ||
          owner.status !== 'installed' ||
          `${scope}:${owner.id}` !== source.siteId
        )
          unsafe()
        descend(base, [collection], (dir) => {
          const alias = child(dir, key.id)
          if (
            !entry(alias)?.isSymbolicLink() ||
            readlinkSync(alias) !==
              `../sites/${owner.id}/${collection}/${link.name}`
          )
            unsafe()
        })
        return descend(
          base,
          ['sites', owner.id, collection, link.name],
          (dir) => {
            checkPrimary(dir, key.kind)
            return operation(dir, true)
          },
        )
      }
      if (owner) unsafe()
      return descend(base, [collection, key.id], (dir) => {
        checkPrimary(dir, key.kind)
        return operation(dir, false)
      })
    }),
  )
}

// A bounded read on the exact inode inspected before open. Recheck before
// returning to catch a file growing, being replaced or gaining a hard link.
function read(path: string, charge?: (bytes: number) => void) {
  const expected = entry(path)
  if (!expected) missing()
  if (!expected.isFile() || expected.nlink !== 1n) unsafe()
  if (expected.size > companionByteLimit)
    invalid('The companion exceeds 1 MiB.')
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | noFollow)
  } catch (error) {
    if (errno(error) === 'ENOENT' || errno(error) === 'ELOOP') changed()
    throw error
  }
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || !sameFile(stat, expected)) changed()
    const size = Number(stat.size)
    charge?.(size)
    const bytes = Buffer.allocUnsafe(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    const current = entry(path)
    if (
      offset !== size ||
      !current ||
      !sameFile(stat, current) ||
      !sameFile(stat, fstatSync(fd, { bigint: true }))
    )
      changed()
    const data = bytes.subarray(0, offset)
    let content: string
    try {
      content = utf8.decode(data)
    } catch {
      invalid('The companion is not UTF-8 text.')
    }
    if (content.includes('\0')) invalid('The companion contains NUL bytes.')
    const revision = createHash('sha256')
      .update(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:`)
      .update(data)
      .digest('hex')
    return { content, revision, stat }
  } finally {
    closeSync(fd)
  }
}
function current(path: string, revision: string) {
  if (!entry(path)) changed()
  const file = read(path)
  if (file.revision !== revision) changed(file.revision)
  return file
}
function confirm(path: string, stat: Entry) {
  const info = entry(path)
  if (!info || !sameFile(info, stat)) changed()
}
function mutationParent<T>(
  dir: Directory,
  parents: string[],
  create: boolean,
  operation: (parent: Directory) => T,
) {
  try {
    return descend(dir, parents, operation, create)
  } catch (error) {
    if (!create && error instanceof ApiError && error.code === 'NOT_FOUND')
      changed()
    throw error
  }
}
// The User directory can be shared by multiple Q3 project servers. Keep the
// revision check and mutation together across cooperating writers.
function locked<T>(dir: Directory, operation: () => T): T {
  checkBinding(dir)
  const lock = child(dir, `${internal}lock`)
  try {
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (errno(error) === 'EEXIST')
      throw new ApiError('CONFLICT', 'The companion directory is busy.')
    throw error
  }
  try {
    return operation()
  } finally {
    unlinkSync(lock)
  }
}

export function companions(roots: Record<'project' | 'user', string>) {
  return {
    list(key: DefinitionKey) {
      return definition(roots, key, (dir) => {
        const paths: string[] = []
        let entries = 0
        let bytes = 0
        function visit(parent: Directory, prefix = '', depth = 1) {
          const stream = opendirSync(`${parent.anchor}/.`)
          try {
            for (let item = stream.readSync(); item; item = stream.readSync()) {
              if (++entries > maxEntries) scanLimit()
              const relative = `${prefix}${item.name}`
              if (!isCompanionPath(relative)) continue
              const path = child(parent, item.name)
              try {
                if (item.isDirectory() && depth < maxDepth)
                  openDirectory(path, parent, (next) =>
                    visit(next, `${relative}/`, depth + 1),
                  )
                else if (item.isFile()) {
                  read(path, (size) => {
                    bytes += size
                    if (bytes > maxScanBytes) scanLimit()
                  })
                  paths.push(relative)
                }
              } catch (error) {
                if (
                  !(error instanceof ApiError) ||
                  error.code === 'UNAVAILABLE'
                )
                  throw error
                // Omit vanished, linked, non-text and oversized entries.
              }
            }
          } finally {
            stream.closeSync()
          }
        }
        visit(dir)
        return paths.sort()
      })
    },
    get(ref: CompanionRef): CompanionDocument {
      const { parents, name } = pathParts(ref?.path)
      return definition(roots, ref.key, (dir, readOnly) =>
        descend(dir, parents, (parent) => {
          const { content, revision } = read(child(parent, name))
          return { key: ref.key, path: ref.path, content, revision, readOnly }
        }),
      )
    },
    save(
      ref: CompanionRef,
      draft: unknown,
      revision: string | null,
    ): CompanionDocument {
      const { parents, name } = pathParts(ref?.path)
      const content = input(draft)
      if (revision !== null) checkRevision(revision)
      return definition(roots, ref.key, (dir, readOnly) => {
        if (readOnly) unsafe()
        return locked(dir, () =>
          mutationParent(dir, parents, revision === null, (parent) => {
            const path = child(parent, name)
            const previous =
              revision === null ? undefined : current(path, revision)
            if (!previous && entry(path)) changed()
            const temp = child(parent, `${internal}${randomUUID()}`)
            const fd = openSync(
              temp,
              'wx',
              previous ? Number(previous.stat.mode & 0o777n) : 0o600,
            )
            try {
              writeFileSync(fd, content, 'utf8')
              checkBinding(parent)
              checkPrimary(dir, ref.key.kind)
              if (previous) {
                confirm(path, previous.stat)
                renameSync(temp, path)
              } else {
                linkSync(temp, path)
              }
            } finally {
              closeSync(fd)
              if (entry(temp)) unlinkSync(temp)
            }
            const saved = read(path)
            return {
              key: ref.key,
              path: ref.path,
              readOnly,
              content: saved.content,
              revision: saved.revision,
            }
          }),
        )
      })
    },
    delete(ref: CompanionRef, revision: string) {
      const { parents, name } = pathParts(ref?.path)
      checkRevision(revision)
      definition(roots, ref.key, (dir, readOnly) => {
        if (readOnly) unsafe()
        locked(dir, () =>
          mutationParent(dir, parents, false, (parent) => {
            const path = child(parent, name)
            const file = current(path, revision)
            checkBinding(parent)
            checkPrimary(dir, ref.key.kind)
            confirm(path, file.stat)
            unlinkSync(path)
          }),
        )
      })
    },
  }
}
