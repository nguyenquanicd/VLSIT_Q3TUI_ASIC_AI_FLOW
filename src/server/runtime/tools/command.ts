import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { placeholder, splitCommand } from '../../../api/command'
import { ApiError } from '../../../api/error'
import type {
  ParameterValue,
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedInvocation,
  ResolvedTask,
} from '../../../api/workflow'
import {
  isOmittedInput,
  projectedArtifact,
} from '../../artifacts/selective-inputs'

export { splitCommand }

function inside(root: string, path: string) {
  const name = relative(root, path)
  return name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name)
}

export async function workingDirectory(
  worktree: string,
  configured: string | null,
  managed: string,
): Promise<string> {
  if (configured === null) return managed
  try {
    if (!configured.trim() || isAbsolute(configured)) throw new Error()
    const root = await realpath(worktree)
    const path = join(root, configured)
    if (!inside(root, path)) throw new Error()
    const cwd = await realpath(path)
    if (inside(root, cwd) && (await stat(cwd)).isDirectory()) return cwd
  } catch {
    // Do not expose the resolved target of an inaccessible link.
  }
  throw new ApiError(
    'BLOCKED',
    'Tool working directory must exist inside the worktree.',
  )
}

function selector(root: string, path: string) {
  const name = isAbsolute(path) ? relative(root, path) : path
  const parts = name
    .split(sep)
    .join('/')
    .split('/')
    .filter((part) => part && part !== '.')
  if (
    !parts.length ||
    parts.includes('..') ||
    isAbsolute(name) ||
    name.includes('\0')
  )
    throw new Error()
  return parts.join('/')
}

// Check each existing component. A dangling link is not a new output path.
async function checkedPath(root: string, name: string, create: boolean) {
  let current = root
  for (const part of name.split('/')) {
    current = join(current, part)
    if (!inside(root, current)) throw new Error()
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (create && error.code === 'ENOENT') return undefined
      throw error
    })
    if (entry?.isSymbolicLink()) {
      current = await realpath(current)
      if (!inside(root, current)) throw new Error()
    }
  }
  return current
}

async function files(
  root: string,
  artifact: ResolvedArtifact,
  read: boolean,
  write: boolean,
) {
  const includes = artifact.paths.map((path) => selector(root, path))
  const excludes = artifact.excludes.map(
    (path) => new Bun.Glob(selector(root, path)),
  )
  const excluded = (name: string) => excludes.some((glob) => glob.match(name))
  const selected = new Map<string, boolean>()
  const magic = /[*?[{]/
  for (const pattern of includes) {
    if (!magic.test(pattern)) {
      if (!excluded(pattern)) selected.set(pattern, true)
      continue
    }
    if (!read) continue
    const parts = pattern.split('/')
    const prefix = parts
      .slice(
        0,
        parts.findIndex((p) => magic.test(p)),
      )
      .join('/')
    // A missing glob directory contributes no files to a union of selectors.
    const cwd = prefix
      ? await checkedPath(root, prefix, false).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined
            throw error
          },
        )
      : root
    if (!cwd) continue
    const glob = new Bun.Glob(pattern)
    const matches: string[] = []
    // Never pass an untrusted pattern as a traversal root or follow directory links.
    for await (const item of new Bun.Glob('**/*').scan({
      cwd,
      followSymlinks: false,
      onlyFiles: false,
      dot: true,
    })) {
      const name = (prefix ? `${prefix}/` : '') + item.split(sep).join('/')
      if (!glob.match(name) || excluded(name)) continue
      matches.push(name)
    }
    for (const name of matches.sort())
      if (!selected.has(name)) selected.set(name, false)
  }
  const paths = new Set<string>()
  const grants = includes.map((pattern) => new Bun.Glob(pattern))
  for (const [name, explicit] of selected) {
    const path = await checkedPath(root, name, write && !read)
    const actual = relative(root, path).split(sep).join('/')
    if (
      actual !== name &&
      (excluded(actual) || !grants.some((g) => g.match(actual)))
    )
      throw new Error()
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (write && !read && error.code === 'ENOENT') return undefined
      throw error
    })
    if (info && !info.isFile()) {
      if (explicit) throw new Error()
      continue
    }
    paths.add(path)
  }
  const result = [...paths]
  const first = result[0]
  if (!first) throw new Error()
  return result.length === 1 ? first : result
}

function scalar(value: ParameterValue) {
  if (
    (typeof value === 'string' && !value.includes('\0')) ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return String(value)
  throw new Error()
}

export async function toolArgv(
  cmd: string,
  task: ResolvedTask,
  invocation: ResolvedInvocation,
  flow: ResolvedFlow,
  worktree: string,
): Promise<string[]> {
  if (task.type !== 'tool' || invocation.taskId !== task.id)
    throw new ApiError(
      'VALIDATION_ERROR',
      'Expected a matching tool invocation.',
    )
  const words = splitCommand(cmd)
  const tool = task.tool
  const args = { ...task.arguments, ...invocation.arguments }
  const resolved = new Map<string, string | string[]>()
  function fail(name: string, reason: string): never {
    throw new ApiError('BLOCKED', `Tool ${tool} argument ${name} ${reason}.`)
  }
  async function argument(value: ParameterValue) {
    if (Array.isArray(value)) return value.map(scalar)
    if (!value || typeof value !== 'object') return scalar(value)
    if (
      !Object.hasOwn(value, 'artifact') ||
      Object.keys(value).length !== 1 ||
      typeof value.artifact !== 'string'
    )
      throw new Error()
    let id = value.artifact
    if (id.includes('{{')) {
      const key = /^\{\{([^{}]+)\}\}$/.exec(id)?.[1]
      const step = flow.stages
        .flatMap((stage) => stage.steps)
        .find((step) => step.tasks.includes(task))
      const parameter = key && step?.parameters[key]
      if (typeof parameter !== 'string' || !parameter.trim()) throw new Error()
      id = parameter
    }
    const read = task.read.includes(id)
    const write = task.write.some(
      (grant) => grant.artifactId === id && grant.from === 'direct',
    )
    if (!read && !write) throw new Error()
    const artifact = projectedArtifact(flow, id)
    if (
      !artifact ||
      (write &&
        artifact.source.kind === 'supplied' &&
        !artifact.source.writable)
    )
      throw new Error()
    if (read && !write && isOmittedInput(artifact)) return []
    return files(await realpath(worktree), artifact, read, write)
  }
  for (const [name, value] of Object.entries(args)) {
    try {
      resolved.set(name, await argument(value))
    } catch {
      fail(name, 'cannot be resolved within the task grants')
    }
  }
  return words.flatMap((word) => {
    const whole = /^\{([^{}\s]+)\}$/.exec(word)?.[1]
    if (whole) return resolved.get(whole) ?? fail(whole, 'is missing')
    return word.replace(placeholder, (_, name: string) => {
      const value = resolved.get(name) ?? fail(name, 'is missing')
      if (Array.isArray(value)) fail(name, 'requires a whole word')
      return value
    })
  })
}
