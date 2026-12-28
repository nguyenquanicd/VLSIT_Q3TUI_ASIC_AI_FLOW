import { isDeepStrictEqual } from 'node:util'
import Ajv from 'ajv/dist/2020'
import schema from '../../spec/schemas/config.schema.json'
import { splitCommand } from './command'
import { definitionSchemas } from './definition-schemas'
import type {
  ConnectionConfig,
  FieldPath,
  SettingDiagnostic,
  SettingField,
  SettingPath,
  SettingsLayer,
  SettingsView,
} from './settings'
import { connectionProblem } from './settings'

const ajv = new Ajv({
  strict: false,
  strictNumbers: true,
  ownProperties: true,
  allErrors: true,
})
for (const [kind, definition] of Object.entries(definitionSchemas))
  ajv.addSchema(definition, `${kind}.schema.json`)
const validate = ajv.compile(schema)
const root = schema.properties
const tool = root.tools.additionalProperties.properties

export function defaults(layers: SettingField[][]) {
  const fields: SettingField[] = [
    {
      path: ['execution', 'max_parallel_worktrees'],
      value: root.execution.properties.max_parallel_worktrees.default,
    },
    {
      path: ['execution', 'max_step_loops'],
      value: root.execution.properties.max_step_loops.default,
    },
    {
      path: ['execution', 'max_flow_loops'],
      value: root.execution.properties.max_flow_loops.default,
    },
    {
      path: ['execution', 'branch_return_policy'],
      value: root.execution.properties.branch_return_policy.default,
    },
    {
      path: ['tickets', 'max_discussion_turns'],
      value: root.tickets.properties.max_discussion_turns.default,
    },
    {
      path: ['tickets', 'max_repair_rounds'],
      value: root.tickets.properties.max_repair_rounds.default,
    },
    { path: ['llm', 'model'] },
    {
      path: ['assistant', 'permissions'],
      value: root.assistant.properties.permissions.default,
    },
  ]
  for (const owner of ['execution', 'assistant'] as const) {
    fields.push(
      { path: [owner, 'llm_budget', 'amount'] },
      { path: [owner, 'llm_budget', 'currency'] },
    )
  }
  const ids = new Set<string>()
  for (const layer of layers)
    for (const { path } of layer) if (path[0] === 'tools') ids.add(path[1])
  for (const id of ids) {
    fields.push(
      { path: ['tools', id, 'cmd'] },
      { path: ['tools', id, 'cwd'] },
      { path: ['tools', id, 'parse'], value: tool.parse.default },
      { path: ['tools', id, 'setup_script'], value: tool.setup_script.default },
      {
        path: ['tools', id, 'ok_returncodes'],
        value: tool.ok_returncodes.default,
      },
    )
  }
  return fields
}

type Shape = {
  properties?: Record<string, Shape>
  additionalProperties?: Shape
  $ref?: string
  type?: string | string[]
}
function child(parent: Shape, key: string): Shape | undefined {
  const node = parent.$ref?.startsWith('#/$defs/')
    ? (schema.$defs as Record<string, Shape>)[parent.$ref.slice(8)]
    : parent
  return node?.properties && Object.hasOwn(node.properties, key)
    ? node.properties[key]
    : node?.additionalProperties
}
export function knownField(path: SettingPath) {
  let node: Shape | undefined = schema
  for (const part of path) {
    node = child(node, part)
    if (!node) return false
  }
  return (
    node.type !== 'object' &&
    !node.properties &&
    !node.$ref?.startsWith('#/$defs/llmBudget')
  )
}

// Ignore unsupported keys before storing connection data. Never echo their values.
export function cleanConnection(
  value: ConnectionConfig,
  path: FieldPath,
  diagnostics: SettingDiagnostic[],
) {
  function clean(input: unknown, shape: Shape): unknown {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return input
    const entries: [string, unknown][] = []
    for (const [key, item] of Object.entries(input)) {
      const next = child(shape, key)
      if (!next) {
        diagnostics.push({
          path,
          severity: 'warning',
          message: 'Ignored an unknown connection property.',
        })
        continue
      }
      entries.push([key, clean(item, next)])
    }
    return Object.fromEntries(entries)
  }
  return clean(
    value,
    root.llm.properties.connections.additionalProperties,
  ) as ConnectionConfig
}

/** Read only schema-defined fields. Connection IDs and tool IDs are literal keys. */
export function decodeSettings(layer: SettingsLayer, document: unknown) {
  const fields: SettingField[] = []
  const configs: Record<string, ConnectionConfig> = Object.create(null)
  const diagnostics: SettingDiagnostic[] = []
  function visit(input: unknown, shape: Shape, parts: string[]) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      diagnostics.push({
        path: parts as FieldPath,
        severity: 'error',
        message: 'Expected a mapping.',
      })
      return
    }
    for (const [key, value] of Object.entries(input)) {
      const path = [...parts, key] as FieldPath
      const next = child(shape, key)
      if (!next) {
        diagnostics.push({
          path,
          severity: 'warning',
          message: 'Unknown setting ignored.',
        })
      } else if (
        layer === 'project' &&
        parts[0] === 'assistant' &&
        key === 'permissions'
      ) {
        diagnostics.push({
          path,
          severity: 'warning',
          message: 'Permissions are ignored in Project settings.',
        })
      } else if (
        path[0] === 'llm' &&
        path[1] === 'connections' &&
        layer !== 'user'
      ) {
        diagnostics.push({
          path,
          severity: 'error',
          message: 'Connections belong in User settings.',
        })
      } else if (parts[0] === 'llm' && parts[1] === 'connections') {
        configs[key] = cleanConnection(
          value as ConnectionConfig,
          path,
          diagnostics,
        )
      } else if (key === '' && parts[0] === 'tools') {
        diagnostics.push({
          path,
          severity: 'error',
          message: 'Expected a nonempty key.',
        })
      } else if (knownField(path as SettingPath)) {
        fields.push({
          path: path as SettingPath,
          value: value as SettingField['value'],
        })
      } else {
        visit(value, next, path)
      }
    }
  }
  visit(document, schema, [])
  diagnostics.push(...validateLayer(fields, configs))
  return { fields, configs, diagnostics }
}

export function validateLayer(
  fields: SettingField[],
  configs?: Record<string, ConnectionConfig>,
) {
  const diagnostics: SettingDiagnostic[] = []
  const document: Record<string, unknown> = Object.create(null)
  function write(path: FieldPath, value: unknown) {
    let target = document
    for (const key of path.slice(0, -1)) {
      target[key] ??= Object.create(null)
      target = target[key] as Record<string, unknown>
    }
    const last = path.at(-1)
    if (last !== undefined) target[last] = value
  }
  for (const { path, value } of fields) {
    write(path, value)
    if (path[0] === 'tools' && path[2] === 'cmd' && typeof value === 'string') {
      try {
        splitCommand(value)
      } catch (error) {
        diagnostics.push({
          path,
          severity: 'error',
          message: error instanceof Error ? error.message : 'Invalid command.',
        })
      }
    }
  }
  if (configs)
    for (const [name, config] of Object.entries(configs)) {
      const path: FieldPath = ['llm', 'connections', name]
      write(path, config)
      if (
        config &&
        typeof config === 'object' &&
        'base_url' in config &&
        typeof config.base_url === 'string'
      ) {
        const message = connectionProblem(config)
        if (message) diagnostics.push({ path, severity: 'error', message })
      }
    }
  if (!validate(document)) {
    for (const error of validate.errors ?? []) {
      if (error.keyword === 'if' || error.keyword === 'propertyNames') continue
      const parts = error.instancePath
        .split('/')
        .slice(1)
        .map((v) => v.replaceAll('~1', '/').replaceAll('~0', '~'))
      if (error.propertyName !== undefined) parts.push(error.propertyName)
      const connection = parts[0] === 'llm' && parts[1] === 'connections'
      const path = connection
        ? parts.slice(0, 3)
        : fields.find((f) => f.path.every((key, i) => parts[i] === key))?.path
      if (!path) continue
      const detail = connection ? parts.slice(3).join('.') : ''
      const message =
        error.keyword === 'false schema'
          ? 'Property not allowed for this provider.'
          : (error.message ?? 'Invalid setting.')
      diagnostics.push({
        path: path as FieldPath,
        severity: 'error',
        message: [detail, message].filter(Boolean).join(' '),
      })
    }
  }
  return diagnostics
}

export function checkBudgets(fields: SettingField[]) {
  const diagnostics: SettingDiagnostic[] = []
  for (const owner of ['execution', 'assistant'] as const) {
    const has = (key: string) =>
      fields.some(
        (f) =>
          f.path[0] === owner &&
          f.path[1] === 'llm_budget' &&
          f.path[2] === key &&
          f.effective !== undefined,
      )
    const amount = has('amount')
    if (amount !== has('currency'))
      diagnostics.push({
        path: [owner, 'llm_budget', amount ? 'currency' : 'amount'],
        severity: 'error',
        message: 'Set both amount and currency or inherit the missing value.',
      })
  }
  return diagnostics
}

const layers = ['user', 'project', 'session'] as const
export function resolveSettings(
  revision: string,
  configs: Record<string, ConnectionConfig>,
  layer: SettingsLayer,
  values: Record<SettingsLayer, SettingField[]>,
): SettingsView {
  const all = new Map<string, SettingField>()
  for (const source of ['defaults', ...layers] as const) {
    if (source === layer)
      for (const field of all.values()) field.inherited = field.effective
    for (const { path, value } of source === 'defaults'
      ? defaults(Object.values(values))
      : values[source]) {
      const key = JSON.stringify(path)
      const field: SettingField = all.get(key) ?? { path }
      if (source === layer) field.value = value
      if (value !== undefined)
        field.effective = { source, value: structuredClone(value) }
      all.set(key, field)
    }
  }
  const base = { revision, fields: [...all.values()] }
  return layer === 'user'
    ? { ...base, layer, connections: configs }
    : { ...base, layer }
}

type CapturedSettings = Map<string, { path: FieldPath; value: unknown }>
export function effectiveSettings(
  fields: SettingField[],
  configs: Record<string, ConnectionConfig>,
) {
  const result: CapturedSettings = new Map()
  function add(path: FieldPath, value: unknown) {
    result.set(JSON.stringify(path), { path, value })
  }
  for (const field of fields) {
    if (field.path[0] !== 'assistant' && field.effective)
      add(field.path, field.effective.value)
  }
  for (const [id, config] of Object.entries(configs))
    add(['llm', 'connections', id], config)
  return result
}
export function changedSettings(
  before: CapturedSettings,
  after: CapturedSettings,
) {
  const changed: FieldPath[] = []
  for (const [id, entry] of new Map([...before, ...after])) {
    if (!isDeepStrictEqual(before.get(id)?.value, after.get(id)?.value))
      changed.push(entry.path)
  }
  return changed
}
