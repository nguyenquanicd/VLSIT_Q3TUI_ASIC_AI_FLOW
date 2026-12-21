import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { ApiError } from '../../api/error'
import type { ProjectInfo } from '../../api/project'
import type { Site } from '../../api/workflow'

const marker = '.q3studio'
const ignores = ['.q3studio/state/', '.q3studio/sites/']

function info(path: string): ProjectInfo {
  return {
    path,
    name: basename(path) || path,
    id: createHash('sha256').update(path).digest('hex'),
  }
}

function optional<T>(operation: Promise<T>) {
  return operation.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function canonical(path: string): Promise<string> {
  const actual = await optional(realpath(path))
  if (actual) return actual
  const parent = dirname(path)
  if (parent === path) return path
  return join(await canonical(parent), basename(path))
}

async function projectOperation(
  path: string,
  initialize: boolean,
): Promise<ProjectInfo> {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) {
    throw new ApiError('VALIDATION_ERROR', 'A directory path is required.')
  }
  try {
    const home = await canonical(
      resolve(process.env.Q3STUDIO_HOME || join(homedir(), marker)),
    )
    const root = initialize
      ? await canonical(resolve(path))
      : await realpath(path)
    const entry = await optional(stat(root))
    if (entry && !entry.isDirectory())
      throw new ApiError('VALIDATION_ERROR', 'Expected a directory.')
    if (!initialize) return await discover(root, home)
    const local = join(root, marker)
    if (!relative(home, local) || !relative(home, root)) {
      throw new ApiError(
        'CONFLICT',
        'The user-wide directory cannot be used as a project.',
      )
    }
    const existing = entry && (await optional(lstat(local)))
    if (existing && !existing.isDirectory()) {
      throw new ApiError(
        'CONFLICT',
        'The project marker must be a local directory.',
      )
    }
    if (!entry) await mkdir(root, { recursive: true })
    await updateIgnores(join(root, '.gitignore'))
    if (!existing) await mkdir(local, { recursive: true })
    return info(root)
  } catch (error) {
    if (error instanceof ApiError) throw error
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
        throw new ApiError('NOT_FOUND', 'Directory not found.')
      case 'EACCES':
      case 'EPERM':
      case 'EROFS':
        throw new ApiError(
          'PERMISSION_DENIED',
          'Project directory access denied.',
        )
      case 'ELOOP':
      case 'ENOTDIR':
      case 'ENAMETOOLONG':
      case 'EINVAL':
        throw new ApiError('VALIDATION_ERROR', 'Invalid project path.')
      case 'EEXIST':
      case 'EISDIR':
        throw new ApiError('CONFLICT', 'A project path is already occupied.')
      default:
        throw new ApiError(
          'UNAVAILABLE',
          'Project filesystem operation failed.',
        )
    }
  }
}

async function updateIgnores(path: string) {
  const entry = await optional(lstat(path))
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new ApiError(
      'CONFLICT',
      'Expected a regular, unlinked .gitignore file.',
    )
  }
  const file = await open(
    path,
    constants.O_RDWR |
      constants.O_APPEND |
      constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0),
  )
  try {
    const contents = await file.readFile('utf8')
    const lines = new Set(
      contents.split(/\r?\n/).map((line) => line.replace(/^\//, '').trimEnd()),
    )
    const missing = ignores.filter((rule) => !lines.has(rule))
    if (!missing.length) return
    const newline = contents.includes('\r\n') ? '\r\n' : '\n'
    const separator = contents && !contents.endsWith('\n') ? newline : ''
    await file.appendFile(separator + missing.join(newline) + newline)
  } finally {
    await file.close()
  }
}

async function discover(start: string, home: string) {
  let nearest: string | undefined
  for (let root = start; ; root = dirname(root)) {
    const local = join(root, marker)
    if (
      !nearest ||
      relative(local, start).startsWith(join('state', 'worktrees') + sep)
    ) {
      const actual = await optional(realpath(local))
      if (
        actual &&
        relative(home, actual) &&
        (await stat(actual)).isDirectory()
      ) {
        const parts = relative(local, start).split(sep)
        if (
          parts[0] === 'state' &&
          parts[1] === 'worktrees' &&
          parts[2] &&
          (await registered(root, join(local, 'state', 'worktrees', parts[2])))
        )
          return info(root)
        nearest ??= root
      }
    }
    if (dirname(root) === root) break
  }
  if (nearest) return info(nearest)
  throw new ApiError('NOT_FOUND', 'No Q3 Studio project found.')
}

async function registered(root: string, checkout: string) {
  if (!(await optional(lstat(join(checkout, '.git'))))?.isFile()) return false
  if (!(await optional(lstat(join(root, '.git'))))) return false
  // Git 2.34 supports line-oriented porcelain but lacks list -z.
  const { stdout } = await promisify(execFile)('git', [
    '-c',
    'core.quotePath=false',
    '-C',
    root,
    'worktree',
    'list',
    '--porcelain',
  ])
  return stdout
    .split(/\r?\n/)
    .some(
      (field) =>
        field.startsWith('worktree ') && !relative(checkout, field.slice(9)),
    )
}

export async function initializeProject(path: string): Promise<ProjectInfo> {
  return projectOperation(path, true)
}

export async function discoverProject(path: string): Promise<ProjectInfo> {
  return projectOperation(path, false)
}

export function updateSiteIgnores(base: string, sites: Pick<Site, 'links'>[]) {
  const path = join(base, '.gitignore')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw new ApiError('BLOCKED', 'Unsafe site ignore file.')
  const old = stat ? readFileSync(path, 'utf8') : ''
  const start = '# Q3 Studio site links'
  const end = '# End Q3 Studio site links'
  const clean = old.replace(
    /^# Q3 Studio site links\r?\n(?:\/(?:step|flow|stage)s\/[\w.-]+\r?\n)*# End Q3 Studio site links(?:\r?\n|$)/m,
    '',
  )
  if (clean.includes(start) || clean.includes(end))
    throw new ApiError('BLOCKED', 'Check the managed site ignore rules.')
  const rules = sites
    .flatMap((site) => site.links.map((l) => `/${l.kind}s/${l.alias}`))
    .sort()
  const next = rules.length
    ? clean +
      (clean && !clean.endsWith('\n') ? '\n' : '') +
      [start, ...rules, end, ''].join('\n')
    : clean
  if (next === old) return
  if (!next) return unlinkSync(path)
  const temp = `${path}.${randomUUID()}`
  writeFileSync(temp, next, { flag: 'wx', mode: stat?.mode ?? 0o644 })
  try {
    renameSync(temp, path)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}
