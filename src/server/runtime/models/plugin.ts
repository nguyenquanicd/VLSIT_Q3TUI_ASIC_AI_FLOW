import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import type { ResolvedArtifact } from '../../../api/workflow'
import { matchingPaths } from '../../artifacts/evidence'
import {
  isOmittedInput,
  projectedArtifact,
} from '../../artifacts/selective-inputs'
import { type ModelContext, ModelFailure } from './types'

export interface TaskPlugin {
  list(): string[]
  read(path: string): string
  search(query: string): { path: string; line: number; text: string }[]
  write(path: string, content: string): void
}

function deny(): never {
  throw new ApiError('PERMISSION_DENIED', 'Operation outside the task scope.')
}

export function active(ctx: ModelContext) {
  if (ctx.signal.aborted) throw new ModelFailure('interrupted')
  if (
    ctx.step.id !== ctx.run.stepId ||
    ctx.run.executionId !== ctx.record.state.execution.id ||
    ctx.invocation.stepRunId !== ctx.run.id ||
    ctx.invocation.taskId !== ctx.task.id ||
    ctx.declaration.taskId !== ctx.task.id ||
    ctx.invocation.declarationId !== ctx.declaration.id ||
    ctx.invocation.type !== 'llm' ||
    ctx.invocation.status !== 'running'
  )
    deny()
}

function guarded<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof ModelFailure || error instanceof ApiError) throw error
    deny()
  }
}

function relativeName(value: string, pattern = false) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('/') ||
    value.startsWith('!') ||
    /[\\:\0\r\n]/.test(value)
  )
    deny()
  const parts = value.split('/').filter((p) => p && p !== '.')
  if (
    !parts.length ||
    parts.some(
      (p) =>
        /[. ]$/.test(p) ||
        (!pattern &&
          /^(?:\.git|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(rsa|ed25519|ecdsa)|.*\.(pem|p12|pfx|key)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(
            p,
          )),
    )
  )
    deny()
  return parts.join('/')
}

function concrete(value: string) {
  const path = relativeName(value)
  if (/[*?[{]/.test(path)) deny()
  return path
}

// Walk one component at a time, including dangling links and missing outputs.
function checked(root: string, name: string, create = false) {
  let path = resolve(root)
  if (!lstatSync(path).isDirectory() || relative(path, realpathSync(path)))
    deny()
  const parts = concrete(name).split('/')
  for (const part of parts.slice(0, -1)) {
    path = join(path, part)
    let stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && create) {
      mkdirSync(path, { mode: 0o700 })
      stat = lstatSync(path)
    }
    if (!stat) throw new ApiError('NOT_FOUND', 'Declared input is missing.')
    if (!stat.isDirectory()) deny()
  }
  const file = join(path, parts.at(-1) ?? deny())
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) deny()
  return { file, entry }
}

// Internal resource reader. Only the four methods returned by createTaskPlugin
// are exposed to the provider.
export function readText(root: string, name: string) {
  return guarded(() => {
    const { file, entry } = checked(root, concrete(name))
    if (!entry) throw new ApiError('NOT_FOUND', 'Declared input is missing.')
    const fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    )
    try {
      const current = fstatSync(fd)
      if (
        !current.isFile() ||
        current.nlink !== 1 ||
        current.ino !== entry.ino ||
        current.dev !== entry.dev
      )
        deny()
      const bytes = readFileSync(fd)
      if (bytes.includes(0))
        throw new ApiError('BLOCKED', 'Expected a UTF-8 model input.')
      try {
        return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
          bytes,
        )
      } catch {
        throw new ApiError('BLOCKED', 'Expected a UTF-8 model input.')
      }
    } finally {
      closeSync(fd)
    }
  })
}

export function grant(
  ctx: ModelContext,
  id: string,
  mode: 'read' | 'direct' | 'response',
) {
  active(ctx)
  const artifact = projectedArtifact(ctx.record.flow, id)
  if (!artifact) deny()
  const { step, task } = ctx
  const output =
    step.outputs.includes(id) &&
    artifact.source.kind === 'output' &&
    artifact.source.stepId === step.id
  const modifier =
    step.modifies.includes(id) && artifact.modifiers.includes(step.id)
  if (mode === 'read') {
    if (
      !task.read.includes(id) ||
      !(
        step.inputs.some((i) => i.id === id) ||
        output ||
        modifier ||
        (artifact.source.kind === 'supplied' && step.outputs.includes(id))
      )
    )
      deny()
  } else if (
    !task.write.some((w) => w.artifactId === id && w.from === mode) ||
    task.write.some((w) => w.artifactId === id && w.from !== mode) ||
    !(output || modifier) ||
    (artifact.source.kind === 'supplied' && !artifact.source.writable)
  )
    deny()
  return artifact
}

function selects(artifact: ResolvedArtifact, name: string) {
  const matches = (pattern: string) =>
    new Bun.Glob(relativeName(pattern, true)).match(name)
  return artifact.paths.some(matches) && !artifact.excludes.some(matches)
}

export function readablePaths(ctx: ModelContext, id: string) {
  return guarded(() => {
    const root = ctx.run.worktree
    return matchingPaths(root, grant(ctx, id, 'read')).map((path) => {
      if (path !== concrete(path)) deny()
      if (!checked(root, path).entry)
        throw new ApiError('NOT_FOUND', 'Declared input is missing.')
      return path
    })
  })
}

function destinations(
  ctx: ModelContext,
  mode: 'direct' | 'response',
  name?: string,
) {
  const paths: string[] = []
  for (const write of ctx.task.write) {
    if (write.from !== mode) continue
    const artifact = grant(ctx, write.artifactId, mode)
    if (mode === 'response' && artifact.paths.length !== 1) deny()
    const path = concrete(name ?? artifact.paths[0] ?? '')
    if (!selects(artifact, path)) {
      if (mode === 'response') deny()
      continue
    }
    // A second declaration must not turn a read-only input or response
    // destination into a direct write capability.
    if (
      ctx.record.flow.artifacts.some(
        (other) => other.id !== artifact.id && selects(other, path),
      )
    )
      deny()
    paths.push(path)
  }
  if (
    new Set(
      paths.map((p) => (process.platform === 'win32' ? p.toLowerCase() : p)),
    ).size !== paths.length ||
    (mode === 'direct' && paths.length !== 1)
  )
    deny()
  return paths
}

function publish(ctx: ModelContext, paths: string[], content: string) {
  if (typeof content !== 'string') deny()
  const staged: {
    file: string
    temp: string
    backup?: string
    written: boolean
  }[] = []
  try {
    for (const path of paths) {
      const { file } = checked(ctx.run.worktree, path, true)
      const temp = join(dirname(file), crypto.randomUUID())
      const fd = openSync(temp, 'wx', 0o600)
      staged.push({ file, temp, written: false })
      try {
        writeFileSync(fd, content)
      } finally {
        closeSync(fd)
      }
    }
    active(ctx)
    for (const item of staged) {
      const existing = lstatSync(item.file, { throwIfNoEntry: false })
      if (existing && (!existing.isFile() || existing.nlink !== 1)) deny()
      if (existing) {
        const backup = join(dirname(item.file), crypto.randomUUID())
        renameSync(item.file, backup)
        item.backup = backup
      }
      renameSync(item.temp, item.file)
      item.written = true
    }
  } catch (error) {
    for (const item of staged.reverse()) {
      if (item.written) unlinkSync(item.file)
      else unlinkSync(item.temp)
      if (item.backup) renameSync(item.backup, item.file)
    }
    throw error
  }
  for (const item of staged) if (item.backup) unlinkSync(item.backup)
}

export function writeResponse(ctx: ModelContext, content: string) {
  active(ctx)
  guarded(() => publish(ctx, destinations(ctx, 'response'), content))
}

export function createTaskPlugin(ctx: ModelContext): TaskPlugin {
  active(ctx)
  function list() {
    active(ctx)
    return guarded(() =>
      [
        ...new Set(ctx.task.read.flatMap((id) => readablePaths(ctx, id))),
      ].sort(),
    )
  }
  function read(path: string) {
    active(ctx)
    const name = concrete(path)
    if (
      !ctx.task.read.some((id) => {
        const artifact = grant(ctx, id, 'read')
        return !isOmittedInput(artifact) && selects(artifact, name)
      })
    )
      deny()
    return readText(ctx.run.worktree, name)
  }
  return {
    list,
    read,
    search(query) {
      if (typeof query !== 'string' || !query) deny()
      const hits: ReturnType<TaskPlugin['search']> = []
      for (const path of list()) {
        const lines = read(path).split(/\r?\n/)
        for (const [index, text] of lines.entries()) {
          if (text.includes(query)) hits.push({ path, line: index + 1, text })
          if (hits.length === 100) return hits
        }
      }
      return hits
    },
    write(path, content) {
      active(ctx)
      guarded(() =>
        publish(ctx, destinations(ctx, 'direct', concrete(path)), content),
      )
    },
  }
}
