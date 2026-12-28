import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { DetailRef, FlowKey } from '../../api/common'
import {
  dependentsOf,
  diagnosticDefinition,
  inspect,
  previewFlow,
  previewStage,
  previewStep,
  same,
} from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type {
  DefinitionDocument,
  DefinitionDraft,
  DefinitionKey,
  DefinitionKind,
  DefinitionSummary,
  Diagnostic,
  ResolvedFlow,
  WorkflowApi,
} from '../../api/workflow'
import { companions } from './companions'
import { type CapturedDocument, captureResources } from './resources'
import { registeredSites, sites } from './sites'

const kinds = ['flow', 'stage', 'step'] as const
const selection = 'selected-flow.json'

function invalid(message: string): never {
  throw new ApiError('VALIDATION_ERROR', message)
}
function checkKind(kind: DefinitionKind) {
  if (!kinds.includes(kind)) invalid('Invalid definition kind.')
}
function checked(key: DefinitionKey, writable = false) {
  checkKind(key?.kind)
  if (
    typeof key.id !== 'string' ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(key.id) ||
    key.id.endsWith('.')
  )
    invalid('Invalid definition ID.')
  if (key.source?.kind === 'site') {
    if (writable)
      throw new ApiError('PERMISSION_DENIED', 'Site definitions are read-only.')
    if (typeof key.source.siteId !== 'string' || !key.source.siteId)
      invalid('Missing site ID.')
  } else if (key.source?.kind !== 'project' && key.source?.kind !== 'user')
    invalid('Invalid definition source.')
  return key
}
function flowKey(key: FlowKey): FlowKey {
  const { id, source } = checked({ ...key, kind: 'flow' })
  return {
    id,
    source:
      source.kind === 'site'
        ? { kind: 'site', siteId: source.siteId }
        : { kind: source.kind },
  }
}
function io<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof ApiError) throw error
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
        throw new ApiError('NOT_FOUND', 'Definition not found.')
      case 'EEXIST':
      case 'ENOTEMPTY':
        throw new ApiError('CONFLICT', 'Definition already exists.')
      case 'EACCES':
      case 'EPERM':
      case 'EROFS':
        throw new ApiError('PERMISSION_DENIED', 'Definition access denied.')
      default:
        throw new ApiError('UNAVAILABLE', 'Cannot access workflow files.')
    }
  }
}
export function definitionTarget(
  key: DefinitionKey,
  revision?: string,
): DetailRef {
  const source =
    key.source.kind === 'site' ? `site/${key.source.siteId}` : key.source.kind
  return {
    kind: 'definition',
    id: `${source}/${key.kind}/${key.id}`,
    ...(revision?.trim() && { revision }),
  }
}
function edit<T>(key: DefinitionKey, operation: () => T, revision?: string): T {
  checked(key)
  try {
    return io(operation)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    throw new ApiError(error.code, error.message, {
      ...error.details,
      target: definitionTarget(key, revision),
    })
  }
}
function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}
function directory(path: string, create = false) {
  const item = entry(path)
  if (item && !item.isDirectory())
    throw new ApiError('PERMISSION_DENIED', 'Expected a local directory.')
  if (!item && create) mkdirSync(path, { recursive: true })
  return path
}
function replace(path: string, content: string) {
  const temporary = join(dirname(path), `.${randomUUID()}`)
  writeFileSync(temporary, content, {
    flag: 'wx',
    mode: entry(path)?.mode ?? 0o600,
  })
  try {
    renameSync(temporary, path)
  } catch (error) {
    unlinkSync(temporary)
    throw error
  }
}
function selectionPath(root: string, create = false) {
  const state = directory(
    join(directory(join(root, '.q3studio')), 'state'),
    create,
  )
  const path = join(state, selection)
  const item = entry(path)
  if (item && !item.isFile())
    throw new ApiError('PERMISSION_DENIED', 'Invalid selection file.')
  return path
}
export async function selectedFlow(root: string): Promise<FlowKey | null> {
  return io(() => {
    const path = selectionPath(root)
    if (!entry(path)) return null
    try {
      return flowKey(JSON.parse(readFileSync(path, 'utf8')))
    } catch (error) {
      if (error instanceof SyntaxError) invalid('Invalid saved flow selection.')
      throw error
    }
  })
}
function summary({
  key,
  displayName,
  description,
  version,
  readOnly,
}: DefinitionDocument): DefinitionSummary {
  return { key, displayName, description, version, readOnly }
}
type Metadata = Pick<
  DefinitionDocument,
  'displayName' | 'description' | 'version'
>
function document(
  key: DefinitionKey,
  path: string,
  content: string,
  readOnly = false,
  cache?: Map<string, Metadata>,
): DefinitionDocument {
  if (typeof content !== 'string') invalid('Expected Markdown content.')
  const revision = createHash('sha256').update(content).digest('hex')
  const identity = `${key.kind}:${key.id}:${revision}`
  let metadata = cache?.get(identity)
  if (!metadata) {
    const meta = inspect({ key, content }, (fields) => fields, false).resolved
    metadata = {
      displayName:
        typeof meta?.display_name === 'string' ? meta.display_name : key.id,
      description:
        typeof meta?.description === 'string' ? meta.description : undefined,
      version: typeof meta?.version === 'string' ? meta.version : undefined,
    }
    if (cache && content.length <= 16384) {
      if (cache.size >= 4096) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(identity, metadata)
    }
  }
  return { key, path, content, readOnly, revision, ...metadata }
}
function matches(a: DefinitionKey, b: DefinitionKey) {
  return a.kind === b.kind && same(a, b)
}
function find(files: DefinitionDocument[], key: DefinitionKey) {
  const doc = files.find((file) => matches(file.key, key))
  if (!doc) throw new ApiError('NOT_FOUND', `Missing ${key.kind}: ${key.id}`)
  return doc
}

function locateDiagnostics<T extends { diagnostics: Diagnostic[] }>(
  result: T,
  requested: DefinitionDocument,
  files: DefinitionDocument[],
): T {
  for (const diagnostic of result.diagnostics) {
    if (!diagnostic.location) continue
    const owner = diagnosticDefinition(diagnostic)
    const doc = owner
      ? files.find((file) => matches(file.key, owner))
      : requested
    // Do not substitute the requested document for an unknown nested owner.
    if (!doc || doc.path !== diagnostic.location.path) continue
    const { kind, id, source } = doc.key
    // Preserve the original diagnostic object used by diagnosticDefinition.
    diagnostic.origin = {
      key: {
        kind,
        id,
        source:
          source.kind === 'site'
            ? { kind: 'site', siteId: source.siteId }
            : { kind: source.kind },
      },
      revision: doc.revision,
    }
  }
  return result
}

export interface DefinitionStore extends WorkflowApi {
  captureFlow(key: FlowKey): {
    flow: ResolvedFlow
    documents: CapturedDocument[]
  }
}
export function workflow(
  root: string,
  home: string,
  toolConfig: () => Record<string, { parser: string | null }> = () => ({}),
): DefinitionStore {
  const roots = { project: join(root, '.q3studio'), user: home }
  const files = companions(roots)
  // Recheck paths, ownership and file bytes on every read. Only reuse parsed labels.
  const labels = new Map<string, Metadata>()
  function folder(
    scope: 'project' | 'user',
    kind: DefinitionKind,
    create = false,
  ) {
    checkKind(kind)
    return directory(join(directory(roots[scope], create), `${kind}s`), create)
  }
  function location(key: DefinitionKey, create = false) {
    checked(key, true)
    const scope = key.source.kind === 'user' ? 'user' : 'project'
    return join(
      folder(scope, key.kind, create),
      key.id,
      `${key.kind.toUpperCase()}.md`,
    )
  }
  function read(
    scope: 'project' | 'user',
    kind: DefinitionKind,
    id: string,
    strict: boolean,
    registry = registeredSites(roots[scope], scope),
    base = folder(scope, kind),
  ) {
    const dir = join(base, id)
    const path = join(dir, `${kind.toUpperCase()}.md`)
    const key: DefinitionKey = { kind, id, source: { kind: scope } }
    const linked = entry(dir)?.isSymbolicLink() || entry(path)?.isSymbolicLink()
    const owner = registry.find((site) =>
      site.links.some((l) => l.kind === kind && l.alias === id),
    )
    const link = owner?.links.find((l) => l.kind === kind && l.alias === id)
    if (owner) key.source = { kind: 'site', siteId: `${scope}:${owner.id}` }
    try {
      if (owner && (!linked || owner.status !== 'installed'))
        invalid('Site unavailable.')
      const actual = realpathSync(path)
      if (owner && link) {
        if (
          actual !==
          join(
            realpathSync(roots[scope]),
            'sites',
            owner.id,
            `${kind}s`,
            link.name,
            `${kind.toUpperCase()}.md`,
          )
        )
          invalid('Invalid site link.')
        return {
          ...document(key, actual, readFileSync(actual, 'utf8'), true, labels),
          siteName: link.name,
        }
      }
      if (!statSync(actual).isFile())
        invalid('Expected a regular Markdown file.')
      if (linked) {
        const parts = relative(
          join(realpathSync(roots[scope]), 'sites'),
          actual,
        ).split(sep)
        if (
          parts.length === 4 &&
          parts[0] &&
          parts[0] !== '..' &&
          parts[1] === `${kind}s`
        )
          key.source = { kind: 'site', siteId: parts[0] }
      }
      return document(key, actual, readFileSync(actual, 'utf8'), linked, labels)
    } catch (error) {
      if (strict) {
        if (linked) invalid(`Broken or inaccessible definition link: ${path}`)
        throw error
      }
      const unavailable = document(key, path, '', linked || !!owner)
      return link ? { ...unavailable, siteName: link.name } : unavailable
    }
  }
  function registries() {
    return {
      project: registeredSites(roots.project, 'project'),
      user: registeredSites(roots.user, 'user'),
    }
  }
  function list(kind: DefinitionKind, all = registries()) {
    const files: DefinitionDocument[] = []
    for (const scope of ['project', 'user'] as const) {
      const base = folder(scope, kind)
      if (!entry(base)) continue
      const registry = all[scope]
      for (const item of readdirSync(base, { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        if (!item.isDirectory() && !item.isSymbolicLink()) continue
        if (
          !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(item.name) ||
          item.name.endsWith('.')
        )
          continue
        files.push(read(scope, kind, item.name, false, registry, base))
      }
    }
    return files
  }
  function get(key: DefinitionKey) {
    checked(key)
    for (const scope of ['project', 'user'] as const) {
      if (key.source.kind !== 'site' && key.source.kind !== scope) continue
      if (
        key.source.kind === 'site' &&
        key.source.siteId.includes(':') &&
        !key.source.siteId.startsWith(`${scope}:`)
      )
        continue
      if (!entry(join(folder(scope, key.kind), key.id))) continue
      const doc = read(scope, key.kind, key.id, true)
      if (matches(doc.key, key)) return doc
    }
    throw new ApiError('NOT_FOUND', `Missing definition: ${key.id}`)
  }
  function catalog(drafts: DefinitionDraft[] = []) {
    const all = registries()
    const files = kinds.flatMap((kind) => list(kind, all))
    // Reserve missing links during lookup so a lower-priority definition cannot silently take over.
    for (const site of [...all.project, ...all.user]) {
      if (site.status === 'installed') continue
      for (const { kind, name, alias } of site.links) {
        const key: DefinitionKey = {
          kind,
          id: alias,
          source: { kind: 'site', siteId: `${site.scope}:${site.id}` },
        }
        if (!files.some((doc) => matches(doc.key, key)))
          files.push({
            ...document(
              key,
              join(roots[site.scope], `${kind}s`, alias),
              '',
              true,
            ),
            siteName: name,
          })
      }
    }
    if (!Array.isArray(drafts)) invalid('Expected a list of drafts.')
    for (const draft of drafts) {
      const key = checked(draft?.key)
      const index = files.findIndex((doc) => matches(doc.key, key))
      const current = files[index]
      const next = document(
        key,
        current?.path ?? location(key),
        draft.content,
        current?.readOnly,
      )
      if (index < 0) files.push(next)
      else files[index] = next
    }
    return files
  }

  function stagePreview(key: DefinitionKey, drafts?: DefinitionDraft[]) {
    if (checked(key).kind !== 'stage') invalid('Expected a stage.')
    const files = catalog(drafts)
    const doc = find(files, key)
    const result = previewStage(
      doc,
      new Set(
        files
          .filter((f) => f.key.kind === 'step' && f.content)
          .flatMap((f) =>
            f.siteName &&
            f.key.source.kind === 'site' &&
            key.source.kind === 'site' &&
            key.source.siteId === f.key.source.siteId
              ? [f.key.id, f.siteName]
              : [f.key.id],
          ),
      ),
    )
    return locateDiagnostics(result, doc, files)
  }
  function stepPreview(key: DefinitionKey, drafts?: DefinitionDraft[]) {
    if (checked(key).kind !== 'step') invalid('Expected a step.')
    const files = catalog(drafts)
    const doc = find(files, key)
    return locateDiagnostics(previewStep(doc), doc, files)
  }
  function flowPreview(
    flow: FlowKey,
    drafts?: DefinitionDraft[],
    files = catalog(drafts),
  ) {
    const key = flowKey(flow)
    const doc = find(files, { ...key, kind: 'flow' })
    const result = previewFlow(
      doc,
      {
        key,
        displayName: doc.displayName,
        stages: [],
        artifacts: [],
        dependencies: [],
      },
      files,
    )
    return locateDiagnostics(result, doc, files)
  }
  function validate(draft: DefinitionDraft) {
    const key = checked(draft?.key)
    const result =
      key.kind === 'flow'
        ? flowPreview(key, [draft])
        : key.kind === 'stage'
          ? stagePreview(key, [draft])
          : stepPreview(key, [draft])
    return { valid: result.resolved !== null, diagnostics: result.diagnostics }
  }
  function writable(key: DefinitionKey) {
    const path = location(key)
    directory(dirname(path))
    const file = entry(path)
    if (file && (!file.isFile() || file.nlink !== 1))
      throw new ApiError(
        'PERMISSION_DENIED',
        'Linked definitions are read-only.',
      )
    return get(key)
  }
  /** A local directory holding only supporting files can take a definition. */
  function taken(path: string) {
    const folder = entry(dirname(path))
    return !!folder && (!folder.isDirectory() || !!entry(path))
  }
  function save(
    draft: DefinitionDraft,
    create: boolean,
    revision?: string,
    /** Keeps the supporting files of an existing directory. */
    adopt = create,
  ) {
    const key = checked(draft?.key, true)
    const path = location(key)
    const scope = key.source.kind === 'user' ? 'user' : 'project'
    if (
      create &&
      ((adopt ? taken(path) : entry(dirname(path))) ||
        registeredSites(roots[scope], scope).some((site) =>
          site.links.some(
            (link) => link.kind === key.kind && link.alias === key.id,
          ),
        ))
    )
      throw new ApiError('CONFLICT', 'Definition ID already exists.')
    if (!create) {
      const currentRevision = writable(key).revision
      if (currentRevision !== revision)
        throw new ApiError('CONFLICT', 'Definition changed.', {
          currentRevision,
        })
    }
    const { diagnostics } = validate(draft)
    const error = diagnostics[0]
    if (error)
      throw new ApiError('VALIDATION_ERROR', error.message, {
        location: error.location,
      })
    if (create) {
      location(key, true)
      const made = !entry(dirname(path))
      if (made) mkdirSync(dirname(path))
      try {
        writeFileSync(path, draft.content, { flag: 'wx' })
      } catch (error) {
        if (made && !entry(path)) rmdirSync(dirname(path))
        throw error
      }
    } else replace(path, draft.content)
    return get(key)
  }
  function dependents(key: DefinitionKey) {
    return dependentsOf(catalog(), checked(key)).map(summary)
  }
  function resolved(key: FlowKey, files: DefinitionDocument[]) {
    const result = flowPreview(key, undefined, files)
    if (!result.resolved)
      throw new ApiError(
        'VALIDATION_ERROR',
        result.diagnostics[0]?.message ?? 'Invalid flow.',
        { location: result.diagnostics[0]?.location },
      )
    return result.resolved
  }
  function captureFlow(key: FlowKey) {
    return io(() => {
      const files = catalog()
      const flow = resolved(key, files)
      const tools = toolConfig()
      const documents = new Set([find(files, { ...flow.key, kind: 'flow' })])
      for (const stage of flow.stages) {
        documents.add(find(files, stage.definition))
        for (const step of stage.steps)
          documents.add(find(files, step.definition))
      }
      return {
        flow,
        documents: [...documents].map((doc) =>
          captureResources(root, home, flow, doc, tools),
        ),
      }
    })
  }
  return {
    ...sites(roots, (site, removed, replacement) => {
      const siteId = `${site.scope}:${site.id}`
      // Keep removed entries as lookup targets, but inspect the definitions
      // that will actually remain after this transaction.
      const files = catalog().filter(
        ({ key }) =>
          key.source.kind !== 'site' ||
          key.source.siteId !== siteId ||
          removed.some(
            (link) => link.kind === key.kind && link.alias === key.id,
          ),
      )
      if (replacement) {
        for (const { kind, name, alias } of replacement.links) {
          const path = join(
            replacement.tree,
            `${kind}s`,
            name,
            `${kind.toUpperCase()}.md`,
          )
          const key: DefinitionKey = {
            kind,
            id: alias,
            source: { kind: 'site', siteId },
          }
          files.push({
            ...document(key, path, readFileSync(path, 'utf8'), true),
            siteName: name,
          })
        }
      }
      for (const link of removed) {
        const refs = dependentsOf(files, {
          source: { kind: 'site', siteId },
          kind: link.kind,
          id: link.alias,
        })
        const ref = refs.find(
          (d) =>
            d.key.source.kind !== 'site' ||
            d.key.source.siteId !== siteId ||
            !removed.some((l) => l.kind === d.key.kind && l.alias === d.key.id),
        )
        if (ref)
          throw new ApiError(
            'BLOCKED',
            `${link.alias} is referenced by ${ref.key.id}.`,
          )
      }
    }),
    captureFlow,
    listFlows: async () =>
      io(() =>
        list('flow').map((doc) => ({
          ...summary(doc),
          key: { ...doc.key, kind: 'flow' as const },
        })),
      ),
    listDefinitions: async (kind) => io(() => list(kind).map(summary)),
    getDefinition: async (key) => io(() => get(key)),
    listCompanions: async (key) => edit(key, () => files.list(key)),
    getCompanion: async (ref) => edit(ref?.key, () => files.get(ref)),
    saveCompanion: async (draft) =>
      edit(draft?.key, () => {
        checked(draft.key, true)
        return files.save(draft, draft.content, draft.revision)
      }),
    deleteCompanion: async (request) =>
      edit(request?.key, () => {
        checked(request.key, true)
        files.delete(request, request.revision)
      }),
    getDefinitionTemplate: async (kind) =>
      io(() => {
        checkKind(kind)
        const ref = kind === 'flow' ? 'stage' : 'step'
        const body =
          kind === 'step'
            ? 'tasks:\n  - draft:\n      type: llm\n      output_format: markdown'
            : `${kind === 'flow' ? 'stages' : 'steps'}:\n  - ${JSON.stringify(list(ref)[0]?.key.id ?? `${ref}_id`)}`
        const prompt =
          kind === 'step'
            ? '<!-- draft -->\nDraft the requested result.\n<!-- /draft -->\n'
            : kind === 'stage'
              ? '<!-- SYSTEM PROMPT -->\nFollow the task instructions and report your findings.\n<!-- /SYSTEM PROMPT -->\n'
              : ''
        return `---\nschema_version: 1\nversion: "1.0.0"\ndescription: New ${kind}\n${body}\n---\n${prompt}`
      }),
    createDefinition: async (draft) =>
      edit(draft?.key, () => save(draft, true)),
    saveDefinition: async (draft) =>
      edit(
        draft?.key,
        () => save(draft, false, draft.revision),
        draft?.revision,
      ),
    duplicateDefinition: async (request) =>
      edit(request?.destination, () => {
        const source = checked(request?.source)
        const key = checked(request.destination, true)
        if (key.kind !== source.kind) invalid('Definition kinds must match.')
        // A copy brings no resources, so leftover files would become its own.
        return save(
          { key, content: get(source).content },
          true,
          undefined,
          false,
        )
      }),
    deleteDefinition: async (key) =>
      edit(key, () => {
        const doc = writable(key)
        const refs = dependents(key)
        if (refs.length)
          throw new ApiError(
            'BLOCKED',
            `Referenced by ${refs.map((d) => `${d.key.source.kind}/${d.key.kind}/${d.key.id}`).join(', ')}`,
          )
        unlinkSync(doc.path)
        const dir = dirname(doc.path)
        if (!readdirSync(dir).length) rmdirSync(dir)
      }),
    getDefinitionDependents: async (key) => io(() => dependents(key)),
    validateDefinition: async (draft) => io(() => validate(draft)),
    previewFlow: async (request) =>
      io(() => flowPreview(request?.flow, request?.drafts)),
    previewStage: async (request) =>
      io(() => stagePreview(request?.stage, request?.drafts)),
    previewStep: async (request) =>
      io(() => stepPreview(request?.step, request?.drafts)),
    resolveFlow: async (key) => io(() => resolved(key, catalog())),
    selectFlow: async (flow) =>
      edit({ ...flow, kind: 'flow' }, () => {
        const key = flowKey(flow)
        flowPreview(key)
        replace(selectionPath(root, true), `${JSON.stringify(key)}\n`)
      }),
  }
}
