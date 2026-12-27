import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import type { SettingDestination } from '@tui/features/problems/lib/destination'
import { useProject } from '@tui/features/project/lib/client'
import { useProjectSwitchGuard } from '@tui/features/project/lib/project-switch'
import { ApiError } from '../../../../api/error'
import type {
  AuthenticationResult,
  ConnectionInfo,
  FieldPath,
  SettingDiagnostic,
  SettingsLayer,
  SettingsView,
} from '../../../../api/settings'
import {
  type Draft,
  groupOf,
  type groups,
  key,
  type ProviderDraft,
  request,
} from '../utils/fields'

type Group = (typeof groups)[number]
export function useSettings(destination?: SettingDestination) {
  const client = useProject()
  const terminal = useTerminalDimensions()
  const observer = client.info.access === 'read_only'
  const path = destination?.path
  const [layer, setLayer] = useState<SettingsLayer>(
    destination?.layer ?? 'user',
  )
  const [tool, selectTool] = useState(path?.[0] === 'tools' ? path[1] : '')
  const [connection, selectConnection] = useState(
    path?.[0] === 'llm' && path[1] === 'connections' ? path[2] : '',
  )
  const [group, setGroup] = useState<Group>(path ? groupOf(path) : 'Execution')
  const [focusPath, setFocusPath] = useState(path ? key(path) : undefined)
  // A link from the Settings sidebar can change the destination without remounting the page.
  useEffect(() => {
    if (path?.[0] !== 'llm' || path[1] !== 'connections' || !path[2]) return
    setLayer('user')
    setGroup('Connections')
    selectConnection(path[2])
    setFocusPath(key(path))
  }, [path])
  const [views, setViews] = useState<SettingsView[]>([])
  const [connections, setConnections] = useState<ConnectionInfo[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [failedModels, setFailedModels] = useState<string[]>([])
  const [models, setModels] = useState<string[]>([])
  const [pending, setPending] = useState<Record<SettingsLayer, Draft[]>>({
    user: [],
    project: [],
    session: [],
  })
  const [issues, setIssues] = useState<SettingDiagnostic[]>([])
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  useProjectSwitchGuard(() => {
    if (busy || saving.current)
      throw Error(
        'Wait for the current Settings operation before switching projects.',
      )
    if (Object.values(pending).some((drafts) => drafts.length))
      throw Error(
        'Apply or discard unapplied Settings changes before switching projects.',
      )
  })
  const [version, reload] = useState(0)
  const [conflict, setConflict] = useState(false)
  const [refreshRequired, setRefreshRequired] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const savedRevision = useRef<string>(undefined)
  const readGeneration = useRef(0)
  const user = views.find((v) => v.layer === 'user')
  const connectionIds = Object.keys(user?.connections ?? {})
  const [login, setLogin] = useState<AuthenticationResult>()
  const info = connections.find((c) => c.id === connection)
  const signIn =
    info?.status === 'connecting' && login?.id === connection
      ? login.signIn
      : undefined
  useEffect(() => {
    if (
      observer ||
      group !== 'Connections' ||
      info?.status !== 'connecting' ||
      signIn ||
      busy
    )
      return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const result = await client.connections.reconnect(connection)
        if (!live) return
        if (result.status !== 'connecting') reload((v) => v + 1)
        else if (result.signIn) setLogin(result)
        else timer = setTimeout(check, 800)
      } catch {
        if (live)
          setNotice(
            'Could not retrieve sign-in instructions. Cancel and try again.',
          )
      }
    }
    timer = setTimeout(check, 400)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [observer, group, info?.status, signIn, busy, client, connection])
  function tools(scope: SettingsLayer) {
    const fields = views.find((v) => v.layer === scope)?.fields ?? []
    return [
      ...new Set(
        [...fields, ...pending[scope]].flatMap(({ path }) =>
          path[0] === 'tools' ? [path[1]] : [],
        ),
      ),
    ]
  }
  const drafts = pending[layer]
  const view = refreshRequired
    ? undefined
    : views.find((v) => v.layer === layer)
  const browseModels = group === 'Models'
  const inspectConnection = group === 'Connections' ? connection : ''
  const currentDrafts = useRef(pending)
  currentDrafts.current = pending
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events and successful writes trigger a fresh read.
  useEffect(() => {
    const controller = new AbortController()
    const options = { signal: controller.signal }
    const generation = ++readGeneration.current
    const live = () =>
      !controller.signal.aborted && readGeneration.current === generation
    let settingsLoaded = false
    async function load() {
      try {
        const [user, project, session] = await Promise.all([
          client.settings.get('user', options),
          client.settings.get('project', options),
          client.settings.get('session', options),
        ])
        if (!live()) return
        const loaded = [user, project, session]
        const committed = savedRevision.current
        if (loaded.some((next) => next.revision !== user.revision)) {
          setRefreshRequired(true)
          setRefreshFailed(true)
          return
        }
        if (
          loaded.some(
            (next) =>
              currentDrafts.current[next.layer].length &&
              (committed !== undefined
                ? next.revision !== committed
                : views.some(
                    (previous) =>
                      previous.layer === next.layer &&
                      previous.revision !== next.revision,
                  )),
          )
        ) {
          setConflict(true)
          return
        }
        setViews(loaded)
        savedRevision.current = undefined
        setRefreshRequired(false)
        setRefreshFailed(false)
        settingsLoaded = true
        const list = await client.connections.list(options)
        if (!live()) return
        setConnections(list)
        setLogin((prev) =>
          list.some((c) => c.id === prev?.id && c.status === 'connecting')
            ? prev
            : undefined,
        )
        const targets = browseModels
          ? list
          : list.filter((c) => c.id === inspectConnection)
        setModels([])
        setFailedModels([])
        if (!targets.length) return
        setLoadingModels(true)
        await Promise.all(
          targets.map(async (c) => {
            try {
              const refs = await client.connections.listModels(c.id, options)
              if (live()) setModels((old) => [...old, ...refs])
            } catch {
              if (live()) setFailedModels((old) => [...old, c.id])
            }
          }),
        )
        // Discovery can resolve a stored ChatGPT session or API key even
        // when the provider does not return any models.
        if (
          live() &&
          targets.some(
            (c) =>
              c.method === 'chatgpt' ||
              (c.method === 'api_key' && c.status === 'unauthenticated'),
          )
        ) {
          const refreshed = await client.connections.list(options)
          if (live()) setConnections(refreshed)
        }
      } catch {
        if (!live()) return
        if (!settingsLoaded) {
          setRefreshRequired(true)
          setRefreshFailed(true)
        } else setNotice('Unable to load connections.')
      } finally {
        if (live()) setLoadingModels(false)
      }
    }
    void load()
    return () => {
      controller.abort()
    }
  }, [client, version, browseModels, inspectConnection])
  useEffect(
    () =>
      client.subscribe((e) => {
        if (saving.current) return
        if (e.type === 'connection.changed' && e.state === 'connected') {
          readGeneration.current++
          reload((v) => v + 1)
          return
        }
        if (e.type !== 'project.changed') return
        if (e.areas.includes('settings') || e.areas.includes('connections')) {
          readGeneration.current++
          reload((v) => v + 1)
        }
      }),
    [client],
  )
  function find(path: FieldPath) {
    return drafts.find((d) => key(d.path) === key(path))
  }
  function edit(path: FieldPath, value: Draft['value']) {
    if (observer || busy || refreshRequired || savedRevision.current) return
    const fieldKey = key(path)
    const resetDraft =
      (path[0] === 'tools' ||
        (path[0] === 'llm' && path[1] === 'model') ||
        (path[0] === 'assistant' && path[1] === 'permissions')) &&
      value === undefined &&
      view?.fields.find((field) => key(field.path) === fieldKey)?.value ===
        undefined
    setPending((old) => {
      const next = old[layer].filter((d) => key(d.path) !== fieldKey)
      if (!resetDraft) next.push({ path, value })
      return { ...old, [layer]: next }
    })
    setIssues([])
    setNotice('')
  }
  function removeTool(id: string) {
    if (!view || observer || busy || conflict || !id) return
    const matches = (path: FieldPath) => path[0] === 'tools' && path[1] === id
    const removals = view.fields
      .filter((f) => matches(f.path) && f.value !== undefined)
      .map(({ path }) => ({ path, value: undefined }))
    setPending((old) => ({
      ...old,
      [layer]: [...old[layer].filter((d) => !matches(d.path)), ...removals],
    }))
    setIssues((old) => old.filter((i) => !matches(i.path)))
    setNotice(removals.length ? 'Tool removal pending.' : 'New tool discarded.')
  }
  function errors(path: FieldPath) {
    return issues
      .filter((d) => key(d.path) === key(path))
      .map((d) => d.message)
      .join(' ')
  }
  function discard() {
    if (conflict) {
      savedRevision.current = undefined
      setRefreshFailed(false)
      setViews([])
      reload((v) => v + 1)
      setPending({ user: [], project: [], session: [] })
      setConflict(false)
    } else if (!view) {
      setRefreshFailed(false)
      reload((v) => v + 1)
    } else setPending((old) => ({ ...old, [layer]: [] }))
    setIssues([])
    setNotice('')
  }
  async function manageConnection(
    id: string,
    action: 'connect' | 'cancel' | 'delete' | 'save',
    config?: ProviderDraft,
    apiKey?: string,
  ) {
    if (
      !id ||
      !user ||
      observer ||
      refreshRequired ||
      savedRevision.current ||
      conflict ||
      saving.current ||
      layer !== 'user'
    )
      return
    saving.current = true
    setBusy(true)
    setNotice(action === 'connect' ? 'Connecting...' : '')
    setLogin(undefined)
    let saved = false
    try {
      const api = client.connections
      if (action === 'cancel') {
        await api.cancelAuthentication(id)
        setNotice('Sign-in cancelled.')
        return
      }
      if (config || action === 'delete') {
        const { r, errors } = request(user, [
          { path: ['llm', 'connections', id], value: config },
        ])
        const problem =
          errors[0] ??
          (await client.settings.validate(r)).diagnostics.find(
            (d) => d.severity === 'error',
          )
        if (problem) {
          setNotice(problem.message)
          return
        }
        const result = await client.settings.apply(r)
        saved = true
        // All three layers share a revision. Only connection metadata changed.
        setViews((old) =>
          old.map((v) =>
            v.layer === 'user'
              ? result.settings
              : { ...v, revision: result.settings.revision },
          ),
        )
        selectConnection(action === 'delete' ? '' : id)
        if (action !== 'connect') {
          setNotice(
            action === 'delete' ? 'Connection deleted.' : 'Connection saved.',
          )
          return true
        }
      }
      const provider = config?.provider ?? user.connections[id]?.provider
      const authConfig = user.connections[id]
      const result =
        !config &&
        authConfig &&
        'credential_env' in authConfig &&
        authConfig.credential_env
          ? await api.reconnect(id)
          : apiKey
            ? await api.authenticate({
                method: 'api_key',
                connectionId: id,
                apiKey,
              })
            : await api.authenticate({
                method: provider === 'chatgpt' ? 'chatgpt' : 'claude',
                connectionId: id,
              })
      if (result.signIn) setLogin(result)
      setConnections((old) => [
        ...old.filter((c) => c.id !== id),
        {
          id,
          method: result.method,
          provider: result.provider,
          status: result.status,
          reason: result.reason,
        },
      ])
      setNotice(
        result.status === 'unavailable'
          ? (result.reason ?? 'Provider unavailable.')
          : '',
      )
      return true
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFLICT') setConflict(true)
      else
        setNotice(
          saved
            ? 'Connection saved. Sign-in failed. Try again.'
            : action === 'cancel'
              ? 'Could not cancel sign-in.'
              : action === 'connect' && !config
                ? 'Authentication failed. Try again.'
                : 'Could not save connection.',
        )
    } finally {
      saving.current = false
      setBusy(false)
      reload((v) => v + 1)
    }
  }
  async function apply() {
    if (
      !view ||
      busy ||
      observer ||
      conflict ||
      saving.current ||
      savedRevision.current ||
      !drafts.length
    )
      return
    saving.current = true
    setBusy(true)
    function report(items: SettingDiagnostic[]) {
      setIssues(items)
      const first = items.find((i) => i.severity === 'error')
      if (first) {
        setGroup(groupOf(first.path))
        if (first.path[0] === 'tools') selectTool(first.path[1])
        if (first.path[0] === 'llm' && first.path[1] === 'connections')
          selectConnection(first.path[2])
        setNotice(`${first.path.join('.')} · ${first.message}`)
      }
      return !!first
    }
    try {
      const { r, errors } = request(view, drafts)
      if (report(errors)) return
      const check = await client.settings.validate(r)
      if (report(check.diagnostics)) return
      const saved = await client.settings.apply(r)
      readGeneration.current++
      savedRevision.current = saved.settings.revision
      setRefreshRequired(true)
      setRefreshFailed(false)
      setPending((old) => ({ ...old, [layer]: [] }))
      reload((v) => v + 1)
      const changed = saved.staleExecutions.flatMap((s) =>
        s.changed.map((p) => p.join('.')),
      )
      setNotice(
        changed.length
          ? `Execution stale · ${changed.join(', ')}`
          : (saved.diagnostics[0]?.message ?? 'Applied'),
      )
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFLICT') setConflict(true)
      else if (
        !(e instanceof ApiError && report(e.details.settingsDiagnostics ?? []))
      )
        setNotice('Could not apply settings.')
    } finally {
      saving.current = false
      setBusy(false)
    }
  }
  return {
    client,
    terminal,
    observer,
    layer,
    group,
    focusPath,
    tools,
    connectionIds,
    manageConnection,
    signIn,
    tool: tools(layer).includes(tool) ? tool : '',
    selectTool,
    removeTool,
    connection: connectionIds.includes(connection) ? connection : '',
    selectConnection,
    setGroup,
    view,
    connections,
    models,
    loadingModels,
    failedModels,
    retryModels: () => reload((v) => v + 1),
    pending,
    drafts,
    find,
    edit,
    errors,
    apply,
    discard,
    notice: refreshFailed ? 'Unable to load settings. Retry.' : notice,
    setNotice,
    busy,
    conflict,
    disabled: observer || busy || conflict || refreshRequired,
    select(scope: SettingsLayer, next: Group, id = '') {
      if (busy) return
      setFocusPath(undefined)
      if (scope !== layer) setIssues([])
      setLayer(scope)
      setGroup(next)
      if (next === 'Tools') selectTool(id)
      if (next === 'Connections') selectConnection(id)
      setNotice('')
    },
  }
}
export type Settings = ReturnType<typeof useSettings>
