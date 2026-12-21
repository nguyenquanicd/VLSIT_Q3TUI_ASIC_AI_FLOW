import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../error'
import type {
  ConnectionApi,
  ConnectionConfig,
  ConnectionInfo,
  FieldPath,
  ResolvedValue,
  SettingDiagnostic,
  SettingPath,
  SettingsApi,
  SettingsLayer,
  SettingsRequest,
  SettingsView,
} from '../settings'
import {
  changedSettings,
  checkBudgets,
  cleanConnection,
  effectiveSettings,
  knownField,
  resolveSettings,
  validateLayer,
} from '../settings-validation'
import { update as updateTurn } from './conversations'
import { fail, need, type State } from './state'

export function view(
  s: State,
  layer: SettingsLayer,
  values = s.layers,
): SettingsView {
  return resolveSettings(s.settingsRevision, s.configs, layer, values)
}
export function captureSettings(s: State, executionId: string) {
  const fields = view(s, 'session').fields
  s.capturedSettings = effectiveSettings(fields, s.configs)
  const budget = fields.filter(
    (f) => f.path[0] === 'execution' && f.path[1] === 'llm_budget',
  )
  const amount = budget.find((f) => f.path[2] === 'amount')?.effective?.value
  const currency = budget.find((f) => f.path[2] === 'currency')?.effective
    ?.value
  if (typeof amount === 'number' && typeof currency === 'string')
    s.budgets.set(executionId, {
      owner: 'execution',
      executionId,
      revision: s.settingsRevision,
      limit: { amount, currency },
      spent: 0,
      incomplete: false,
      held: false,
    })
}
function markStale(s: State, changed: FieldPath[]) {
  const current = s.current
  if (!changed.length || current?.execution.status !== 'paused') return false
  current.execution = {
    ...current.execution,
    status: 'stale',
    reason: `Changed ${changed.map((path) => path.join('.')).join(', ')}`,
  }
  return true
}
export function checkPausedSettings(s: State) {
  return markStale(
    s,
    changedSettings(
      s.capturedSettings,
      effectiveSettings(view(s, 'session').fields, s.configs),
    ),
  )
}
export function clearSessionSettings(s: State) {
  s.layers.session = []
  s.settingsRevision = s.id('settings')
  checkPausedSettings(s)
}
function connectionList(s: State, configs: State['configs']): ConnectionInfo[] {
  return Object.entries(configs).map(([id, config]) => {
    const old = s.connections.find((c) => c.id === id)
    if (old && isDeepStrictEqual(s.configs[id], config)) return old
    const method =
      config.provider === 'chatgpt'
        ? 'chatgpt'
        : config.provider === 'claude-agent'
          ? 'claude'
          : 'api_key'
    return { id, provider: config.provider, method, status: 'unauthenticated' }
  })
}
export function settings(s: State): SettingsApi {
  function prepare(r: SettingsRequest) {
    if (r.revision !== s.settingsRevision)
      throw new ApiError('CONFLICT', 'Settings changed', {
        currentRevision: s.settingsRevision,
      })
    const local = new Map(
      s.layers[r.layer].map((f) => [JSON.stringify(f.path), f]),
    )
    const configs = Object.assign(
      Object.create(null),
      s.configs,
    ) as State['configs']
    const diagnostics: SettingDiagnostic[] = []
    for (const edit of r.edits) {
      const { path } = edit
      if (path[0] === 'llm' && path[1] === 'connections') {
        if (r.layer !== 'user') fail('PERMISSION_DENIED', 'User settings only')
        const id = path[2]
        if (edit.op === 'remove') delete configs[id]
        else
          configs[id] = cleanConnection(
            edit.value as ConnectionConfig,
            path,
            diagnostics,
          )
        continue
      }
      const key = JSON.stringify(path)
      if (!knownField(path as SettingPath)) {
        diagnostics.push({
          path,
          severity: 'warning',
          message: 'Unknown setting ignored.',
        })
        continue
      }
      if (edit.op === 'remove') local.delete(key)
      else
        local.set(key, {
          path: path as SettingPath,
          value: edit.value as ResolvedValue['value'],
        })
    }
    const fields = [...local.values()]
    diagnostics.push(
      ...validateLayer(fields, r.layer === 'user' ? configs : undefined),
    )
    const projects = r.layer === 'user' ? [...s.settingsPeers()] : [s]
    const updates = projects.map((project) => {
      const layers = { ...project.layers, [r.layer]: fields }
      const merged = view(project, r.layer, layers).fields
      for (const issue of checkBudgets(merged))
        diagnostics.push(
          project === s
            ? issue
            : {
                ...issue,
                message: 'Another project needs this inherited budget value.',
              },
        )
      const next = effectiveSettings(merged, configs)
      const changed =
        project.current?.execution.status === 'paused'
          ? changedSettings(project.capturedSettings, next)
          : []
      const invalidate =
        changedSettings(
          effectiveSettings(view(project, r.layer).fields, project.configs),
          next,
        ).length > 0
      return { project, layers, changed, invalidate }
    })
    const changed = updates.find((u) => u.project === s)?.changed ?? []
    const staleExecutions =
      s.current &&
      changed.length &&
      !diagnostics.some((d) => d.severity === 'error')
        ? [{ executionId: s.current.execution.id, changed }]
        : []
    return { updates, configs, diagnostics, staleExecutions }
  }
  return {
    get: async (layer) => view(s, layer),
    validate: async (r) => {
      const { diagnostics, staleExecutions } = prepare(r)
      return { diagnostics, staleExecutions }
    },
    apply: async (r) => {
      const { diagnostics, staleExecutions, configs, updates } = prepare(r)
      if (diagnostics.some((d) => d.severity === 'error'))
        throw new ApiError('VALIDATION_ERROR', 'Invalid settings', {
          settingsDiagnostics: diagnostics,
        })
      const connections =
        r.layer === 'user' ? connectionList(s, configs) : s.connections
      for (const { project, layers, changed, invalidate } of updates) {
        project.layers = layers
        project.settingsRevision = project.id('settings')
        if (r.layer === 'user') {
          project.connections = connections
          project.configs = configs
        }
        if (invalidate) project.previews.clear()
        markStale(project, changed)
      }
      for (const { project } of updates)
        project.change('settings', 'connections', 'execution', 'usage')
      return { diagnostics, staleExecutions, settings: view(s, r.layer) }
    },
  }
}
export function connections(s: State): ConnectionApi {
  const get = (id: string) => need(s.connections.find((c) => c.id === id))
  return {
    list: async () => s.connections,
    listModels: async (id) => {
      get(id)
      return Object.keys(need(s.configs[id]).models ?? {}).map(
        (model) => `${id}/${model}`,
      )
    },
    authenticate: async (r) => {
      const c = get(r.connectionId)
      if (c.method !== r.method) fail('VALIDATION_ERROR', 'Wrong method')
      if (r.method === 'api_key' && !r.apiKey.trim())
        fail('VALIDATION_ERROR', 'API key required')
      c.status = 'connected'
      for (const project of s.settingsPeers()) project.change('connections')
      return c
    },
    reconnect: async (id) => {
      const c = get(id)
      c.status = c.method === 'api_key' ? 'unauthenticated' : 'connected'
      for (const project of s.settingsPeers()) project.change('connections')
      return c
    },
    cancelAuthentication: async (id) => {
      const c = get(id)
      if (c.status === 'connecting') {
        c.status = 'unauthenticated'
        for (const project of s.settingsPeers()) project.change('connections')
      }
    },
    retryRequest: async (id) => {
      const task = s.tasks.find((item) => item.heldRequest?.requestId === id)
      if (task) {
        if (task.heldRequest?.action !== 'retry')
          fail('BLOCKED', 'Retry unavailable')
        delete task.heldRequest
        task.status = 'running'
        s.change('execution')
        return
      }
      const message = need(
        s.chat.find(
          (m) => m.state.status === 'held' && m.state.request.requestId === id,
        ),
      )
      if (
        message.state.status !== 'held' ||
        message.state.request.action !== 'retry'
      )
        fail('BLOCKED', 'Retry unavailable')
      const { sessionId, turnId } = message
      updateTurn(s, { sessionId, turnId, state: { status: 'running' } })
      s.change('assistant')
    },
  }
}
