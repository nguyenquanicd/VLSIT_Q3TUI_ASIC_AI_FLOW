import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { inspect, same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type {
  DefinitionDocument,
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedStep,
} from '../../api/workflow'
import { addonRevision, needsAddon } from '../runtime/extensions/source'

export type CapturedDocument = DefinitionDocument & {
  modelFiles?: Record<string, { hash: string; root?: string }>
  resourceHash?: string
  resourceHashes?: Record<string, string>
}

// Match the model reader's exclusions. Resource paths are not artifact globs.
const privateName =
  /^(?:\.git|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(rsa|ed25519|ecdsa)|.*\.(pem|p12|pfx|key)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i

// Only absence permits lookup in the next root. Never follow a resource
// symlink or silently substitute another file for an unreadable override.
function digest(
  root: string,
  name: string,
  output?: number | ((chunk: Buffer) => void),
): string | undefined {
  if (
    !name ||
    /[\\:\0\r\n*?[{]/.test(name) ||
    name.startsWith('/') ||
    name.startsWith('!')
  )
    return 'unsafe'
  const parts = name.split('/').filter((p) => p && p !== '.')
  if (
    !parts.length ||
    parts.some((p) => /[. ]$/.test(p) || privateName.test(p))
  )
    return 'unsafe'
  try {
    let path = resolve(root)
    const directory = lstatSync(path, { throwIfNoEntry: false })
    if (!directory) return
    if (!directory.isDirectory() || relative(path, realpathSync(path)))
      return 'unsafe'
    for (const part of parts.slice(0, -1)) {
      path = join(path, part)
      const entry = lstatSync(path, { throwIfNoEntry: false })
      if (!entry) return
      if (!entry.isDirectory()) return 'unsafe'
    }
    const file = join(path, parts.at(-1) ?? '')
    const entry = lstatSync(file, { throwIfNoEntry: false, bigint: true })
    if (!entry) return
    if (!entry.isFile() || entry.nlink !== 1n) return 'unsafe'
    const fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    )
    try {
      const before = fstatSync(fd, { bigint: true })
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        entry.dev !== before.dev ||
        entry.ino !== before.ino
      )
        return 'unsafe'
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(Math.min(Number(before.size), 65536))
      let remaining = Number(before.size)
      while (remaining > 0) {
        const n = readSync(
          fd,
          buffer,
          0,
          Math.min(remaining, buffer.length),
          null,
        )
        if (!n) return 'changed'
        if (typeof output === 'number' && writeSync(output, buffer, 0, n) !== n)
          return 'unavailable'
        const chunk = buffer.subarray(0, n)
        hash.update(chunk)
        if (typeof output === 'function') output(chunk)
        remaining -= n
      }
      const after = fstatSync(fd, { bigint: true })
      if (
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      )
        return 'changed'
      return hash.digest('hex')
    } finally {
      closeSync(fd)
    }
  } catch {
    return 'unavailable'
  }
}

function fingerprint(entries: Map<string, string>) {
  const ordered = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex')
}

// An extension selects its own tasks. Builtins can only dispatch run entries.
export function effectiveTasks(step: ResolvedStep) {
  if (step.taskFlow.runner === 'extension') return step.tasks
  const ids = new Set(step.taskFlow.invocations.map((entry) => entry.taskId))
  return step.tasks.filter((task) => ids.has(task.id))
}

// Substitution changes the selected files, not the declaration of their schema.
function suppliedSchemaDirectory(
  flow: ResolvedFlow,
  artifact: ResolvedArtifact,
) {
  const declaration = flow.stages
    .flatMap(({ steps }) => steps)
    .find(({ outputs }) => outputs.includes(artifact.id))
  return declaration && dirname(declaration.path)
}

export function readSuppliedOutputSchema(
  flow: ResolvedFlow,
  artifact: ResolvedArtifact,
) {
  const directory = suppliedSchemaDirectory(flow, artifact)
  if (!directory || !artifact.schema) return
  const chunks: Buffer[] = []
  const hash = digest(directory, artifact.schema, (chunk) =>
    chunks.push(Buffer.from(chunk)),
  )
  if (hash && /^[a-f0-9]{64}$/.test(hash))
    return Buffer.concat(chunks).toString('utf8')
}

// Share file reads across instances, but fingerprint only each instance's
// active resources. Conditional outputs and checks can differ.
export function captureResources(
  root: string,
  home: string,
  flow: ResolvedFlow,
  doc: DefinitionDocument,
  configs: Record<string, { parser: string | null }> = {},
): CapturedDocument {
  if (doc.key.kind !== 'step') return doc
  const shared = [join(root, '.q3studio'), home]
  const source = doc.key.source
  if (source.kind === 'site')
    shared.push(...siteResourceRoots(shared, source.siteId, doc.path))
  const local = [dirname(doc.path)]
  const fields = inspect(doc, (f) => f, false).resolved
  const modelFiles: NonNullable<CapturedDocument['modelFiles']> =
    Object.create(null)
  const cached = new Map<string, string>()
  const instances = new Map<string, string>()
  function lookup(path: string, roots: string[]) {
    for (const dir of roots) {
      const value = digest(dir, path)
      if (value !== undefined) return { hash: value, root: dir }
    }
    return { hash: 'missing' }
  }
  for (const stage of flow.stages)
    for (const step of stage.steps) {
      if (!same(step.definition, doc.key)) continue
      const resources = new Map<string, string>()
      function add(kind: string, id: string, path: string, roots: string[]) {
        const key = JSON.stringify([roots === shared, path])
        const cacheKey = JSON.stringify([roots, path])
        let hash = cached.get(cacheKey)
        if (hash === undefined) {
          const file = lookup(path, roots)
          hash = file.hash
          if (kind !== 'output') modelFiles[key] = file
          cached.set(cacheKey, hash)
        } else if (kind === 'response' && !modelFiles[key])
          modelFiles[key] = lookup(path, roots)
        resources.set(JSON.stringify([kind, id, path]), hash)
      }
      const tasks = effectiveTasks(step)
      for (const task of tasks) {
        if (task.type !== 'llm') continue
        for (const kind of ['assets', 'skills'] as const) {
          const paths = fields?.[kind]
          for (const id of task[kind]) {
            const path =
              paths && typeof paths === 'object' && Object.hasOwn(paths, id)
                ? (paths as Record<string, unknown>)[id]
                : undefined
            add(
              kind,
              id,
              typeof path === 'string' && path.startsWith(`${kind}/`)
                ? path
                : '',
              shared,
            )
          }
        }
        if (task.outputSchema)
          add('response', task.id, task.outputSchema, local)
      }
      for (const id of [...step.outputs, ...step.modifies]) {
        const artifact = flow.artifacts.find((a) => a.id === id)
        if (!artifact?.schema) continue
        const directory =
          artifact.source.kind === 'supplied'
            ? suppliedSchemaDirectory(flow, artifact)
            : local[0]
        add('output', id, artifact.schema, directory ? [directory] : [])
      }
      if (needsAddon({ ...step, tasks }, configs)) {
        const key = JSON.stringify(['extension', 'addons', 'addons.ts'])
        if (!cached.has(key)) {
          try {
            cached.set(key, addonRevision(step) ?? 'missing')
          } catch {
            // Keep the flow selectable. Check tools reports the source blocker.
            cached.set(key, 'unavailable')
          }
        }
        resources.set(key, cached.get(key) ?? 'missing')
      }
      instances.set(step.id, resources.size ? fingerprint(resources) : '')
    }
  if (!cached.size) return doc
  if (Object.keys(modelFiles).length)
    doc = { ...doc, modelFiles } as CapturedDocument
  const [first] = instances.values()
  if (new Set(instances.values()).size === 1)
    return { ...doc, resourceHash: first }
  return {
    ...doc,
    resourceHash: fingerprint(instances),
    resourceHashes: Object.fromEntries(instances),
  }
}

export function siteResourceRoots(
  roots: string[],
  siteId: string,
  stepPath?: string,
) {
  const match = /^(?:(project|user):)?([\w-][\w.-]*)$/.exec(siteId)
  if (!match?.[2]) throw new Error('Invalid resource source.')
  const scope = match[1],
    id = match[2]
  const candidates = roots
    .filter((_, i) => !scope || i === (scope === 'project' ? 0 : 1))
    .map((root) => join(root, 'sites', id))
  if (!scope && stepPath) {
    const supplying = dirname(dirname(dirname(stepPath)))
    return candidates.filter((dir) => !relative(dir, supplying))
  }
  return candidates
}

// Execution records keep only content hashes. Never publish resources during preview.
export function pinModelFiles(
  root: string,
  documents: CapturedDocument[],
  active: Set<string>,
) {
  const directory = join(root, '.q3studio', 'state', 'model-inputs')
  const pinned = new Set<string>()
  for (const doc of documents) {
    if (!doc.modelFiles) continue
    if (!active.has(doc.path)) {
      delete doc.modelFiles
      continue
    }
    for (const [key, file] of Object.entries(doc.modelFiles)) {
      const source = file.root
      delete file.root
      if (!source || !/^[a-f0-9]{64}$/.test(file.hash) || pinned.has(file.hash))
        continue
      if (!pinned.size) {
        const state = dirname(directory)
        if (relative(realpathSync(state), state))
          throw new ApiError('BLOCKED', 'Unsafe project state directory.')
        if (!lstatSync(directory, { throwIfNoEntry: false }))
          mkdirSync(directory, { mode: 0o700 })
        if (!lstatSync(directory).isDirectory())
          throw new ApiError('BLOCKED', 'Unsafe model input directory.')
      }
      const target = join(directory, file.hash)
      if (digest(directory, file.hash) !== file.hash) {
        const temporary = join(directory, randomUUID())
        const fd = openSync(temporary, 'wx', 0o600)
        try {
          try {
            const [, path] = JSON.parse(key)
            if (digest(source, path, fd) !== file.hash)
              throw new ApiError(
                'CONFLICT',
                'Model inputs changed. Preview the execution again.',
              )
          } finally {
            closeSync(fd)
          }
          renameSync(temporary, target)
        } catch (error) {
          unlinkSync(temporary)
          throw error
        }
      }
      pinned.add(file.hash)
    }
  }
}
