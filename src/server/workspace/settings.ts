import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { Document, isMap, parseDocument } from 'yaml'
import { ApiError } from '../../api/error'
import type {
  ConnectionConfig,
  SettingDiagnostic,
  SettingPath,
  SettingsApi,
  SettingsLayer,
  SettingsRequest,
  SettingsValidation,
} from '../../api/settings'
import {
  changedSettings,
  checkBudgets,
  cleanConnection,
  decodeSettings,
  effectiveSettings,
  knownField,
  resolveSettings,
} from '../../api/settings-validation'
import type { ProjectState } from '../persistence/project-state'

/** Detect atomic replacements and in-place edits without parsing files on every poll. */
export function fileStamp(path: string): string {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return stat
      ? `${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
      : 'missing'
  } catch {
    return 'unavailable'
  }
}

function read(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return undefined
  if (!entry.isFile())
    throw new ApiError(
      'VALIDATION_ERROR',
      'Expected a regular configuration file.',
      { location: { path } },
    )
  return readFileSync(path, 'utf8')
}

function parse(path: string, text: string | undefined) {
  const doc: Document = parseDocument(text ?? '', {
    prettyErrors: false,
    stringKeys: true,
  })
  const error = doc.errors[0]
  if (error) {
    const offset = error.pos[0]
    const prefix = text?.slice(0, offset) ?? ''
    throw new ApiError(
      'VALIDATION_ERROR',
      `Invalid YAML in ${path} (${error.code}).`,
      {
        location: {
          path,
          line: prefix.split('\n').length,
          column: offset - prefix.lastIndexOf('\n'),
        },
      },
    )
  }
  if (doc.contents === null) doc.contents = doc.createNode({})
  return doc
}

function values(doc: Document, path: string): Record<string, unknown> {
  try {
    return doc.toJS({ maxAliasCount: 0 })
  } catch {
    throw new ApiError(
      'VALIDATION_ERROR',
      'Invalid configuration or unsupported YAML alias.',
      { location: { path } },
    )
  }
}

function rejectErrors(diagnostics: SettingDiagnostic[], path?: string) {
  const first = diagnostics.find((d) => d.severity === 'error')
  if (first)
    throw new ApiError(
      'VALIDATION_ERROR',
      `${path ?? 'Settings'}: ${first.path.join('.') || 'root'} — ${first.message}`,
      {
        settingsDiagnostics: diagnostics,
        location: path ? { path } : undefined,
      },
    )
}

function replace(path: string, text: string, recheck: () => void) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx', flush: true })
    recheck()
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function checkLayer(layer: SettingsLayer) {
  if (layer !== 'user' && layer !== 'project' && layer !== 'session')
    throw new ApiError('VALIDATION_ERROR', 'Invalid settings layer.')
}

function editLayer(doc: Document, request: SettingsRequest) {
  const diagnostics: SettingDiagnostic[] = []
  let changed = false
  if (!Array.isArray(request.edits))
    throw new ApiError('VALIDATION_ERROR', 'Expected settings edits.')
  for (const edit of request.edits) {
    if (
      !edit ||
      !Array.isArray(edit.path) ||
      !edit.path.length ||
      edit.path.some((key) => typeof key !== 'string') ||
      (edit.op !== 'remove' && (edit.op !== 'set' || edit.value === undefined))
    )
      throw new ApiError('VALIDATION_ERROR', 'Invalid settings edit.')
    const { path } = edit
    const connection = path[0] === 'llm' && path[1] === 'connections'
    if (connection && request.layer !== 'user')
      throw new ApiError('PERMISSION_DENIED', 'User settings only.')
    if (connection ? path.length !== 3 : !knownField(path as SettingPath)) {
      diagnostics.push({
        path,
        severity: 'warning',
        message: 'Unknown setting ignored.',
      })
      continue
    }
    if (edit.op === 'remove') {
      if (!doc.hasIn(path)) continue
      doc.deleteIn(path)
      if (path[0] === 'tools') {
        for (let depth = path.length - 1; depth > 0; depth--) {
          const parent = path.slice(0, depth)
          const node = doc.getIn(parent)
          if (!isMap(node) || node.items.length) break
          doc.deleteIn(parent)
        }
      }
    } else {
      const value = connection
        ? cleanConnection(edit.value as ConnectionConfig, path, diagnostics)
        : edit.value
      doc.setIn(path, doc.createNode(value))
    }
    changed = true
  }
  return { diagnostics, changed }
}

export function settings(
  root: string,
  home: string,
  state: ProjectState,
): SettingsApi & {
  effectiveFields(): import('../../api/settings').SettingField[]
  changeStamp(): string
} {
  const paths = {
    user: join(home, 'config.yaml'),
    project: join(root, '.q3studio', 'config.yaml'),
    session: 'session',
  }
  function snapshot() {
    const user = read(paths.user)
    const project = read(paths.project)
    const session = state.readSessionOverrides()
    const sessionId = state.session.id
    const revision = createHash('sha256')
      .update(JSON.stringify([user, project, sessionId, session.revision]))
      .digest('hex')
    return { user, project, session, sessionId, revision }
  }
  function checkRevision(expected: string, currentRevision: string) {
    if (expected !== currentRevision)
      throw new ApiError('CONFLICT', 'Settings changed.', { currentRevision })
  }
  function load(layer: SettingsLayer, request?: SettingsRequest) {
    checkLayer(layer)
    const current = snapshot()
    if (request) checkRevision(request.revision, current.revision)
    const docs = {
      user: parse(paths.user, current.user),
      project: parse(paths.project, current.project),
      session: new Document(current.session.values),
    }
    const doc = docs[layer]
    const { diagnostics, changed: modified } = request
      ? editLayer(doc, request)
      : { diagnostics: [], changed: false }
    function decode(source: SettingsLayer) {
      const decoded = decodeSettings(
        source,
        values(docs[source], paths[source]),
      )
      if (!request || source !== layer)
        rejectErrors(decoded.diagnostics, paths[source])
      diagnostics.push(...decoded.diagnostics)
      return decoded
    }
    const user = decode('user')
    const layers = {
      user: user.fields,
      project: decode('project').fields,
      session: decode('session').fields,
    }
    const view = resolveSettings(current.revision, user.configs, layer, layers)
    diagnostics.push(...checkBudgets(view.fields))
    if (!request) rejectErrors(diagnostics)
    const validation: SettingsValidation = { diagnostics, staleExecutions: [] }
    if (request && !diagnostics.some((d) => d.severity === 'error')) {
      const paused = state.executions.latest()
      if (paused?.state.execution.status === 'paused' && paused.settings) {
        const changed = changedSettings(
          new Map(paused.settings),
          effectiveSettings(view.fields, user.configs),
        )
        if (changed.length)
          validation.staleExecutions.push({
            executionId: paused.state.execution.id,
            changed,
          })
      }
    }
    return { view, validation, doc, current, modified }
  }
  function edit<T>(request: SettingsRequest, operation: () => T): T {
    const { layer, revision } = request
    checkLayer(layer)
    try {
      return operation()
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      const details = { ...error.details }
      // A competing session write can fail after the final file-level recheck.
      if (error.code === 'CONFLICT' && !details.currentRevision)
        details.currentRevision = snapshot().revision
      throw new ApiError(error.code, error.message, {
        ...details,
        target: {
          kind: 'settings',
          id: layer,
          ...(revision?.trim() && { revision }),
        },
      })
    }
  }
  // Fail project opening before exposing a client with invalid configuration.
  load('session')
  return {
    effectiveFields: () => load('user').view.fields,
    changeStamp: () =>
      [
        fileStamp(paths.user),
        fileStamp(paths.project),
        state.session.id,
        state.readSessionOverrides().revision,
      ].join('/'),
    async get(layer, options) {
      options?.signal?.throwIfAborted()
      return load(layer).view
    },
    async validate(request, options) {
      options?.signal?.throwIfAborted()
      return edit(request, () => load(request.layer, request).validation)
    },
    async apply(request) {
      return edit(request, () => {
        const { layer } = request
        const { validation, doc, current, modified, view } = load(
          layer,
          request,
        )
        rejectErrors(validation.diagnostics)
        if (!modified) return { ...validation, settings: view }
        const recheck = () =>
          checkRevision(request.revision, snapshot().revision)
        if (layer === 'session') {
          recheck()
          state.writeSessionOverrides(
            current.sessionId,
            current.session.revision,
            values(doc, paths.session),
          )
        } else {
          replace(paths[layer], doc.toString(), recheck)
        }
        return { ...validation, settings: load(layer).view }
      })
    },
  }
}
