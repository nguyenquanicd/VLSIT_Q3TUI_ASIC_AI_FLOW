import { isAbsolute, sep } from 'node:path'
import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { createNavigationStore } from 'tcn-router'
import type { ProjectClient, ProjectLauncher } from '../../../../api/client'

export type ProjectAction = 'new' | 'open'
type Guard = () => void | Promise<void>

function view(client: ProjectClient, history = false, version = 0) {
  return {
    client,
    version,
    store: createNavigationStore(history ? '/execution' : '/'),
  }
}

type EditorWrapState = {
  enabled: boolean
  status: 'ready' | 'reading' | 'writing' | 'read-error' | 'write-error'
}

/** One foreground display setting, independent of the attached project. */
export function createEditorWrapPreference(
  storage?: ProjectLauncher['editorWrap'],
) {
  let current: EditorWrapState = {
    enabled: false,
    status: storage ? 'reading' : 'ready',
  }
  const listeners = new Set<() => void>()
  let stopped = false
  let writing: Promise<void> | undefined
  function publish(next: EditorWrapState) {
    if (stopped) return
    current = next
    for (const notify of listeners) notify()
  }
  async function read(store: NonNullable<typeof storage>) {
    publish({ enabled: current.enabled, status: 'reading' })
    try {
      publish({ enabled: await store.get(), status: 'ready' })
    } catch {
      publish({ enabled: current.enabled, status: 'read-error' })
    }
  }
  if (storage) void read(storage)

  return {
    get: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    activate() {
      const { status, enabled } = current
      if (stopped || status === 'reading' || status === 'writing') return
      if (storage && status === 'read-error') {
        void read(storage)
        return
      }
      const next = status === 'write-error' ? enabled : !enabled
      if (!storage) {
        publish({ enabled: next, status: 'ready' })
        return
      }
      publish({ enabled: next, status: 'writing' })
      writing = Promise.resolve()
        .then(() => storage.set(next))
        .then(
          () => publish({ enabled: next, status: 'ready' }),
          () => publish({ enabled: next, status: 'write-error' }),
        )
    },
    close() {
      stopped = true
      listeners.clear()
      return writing
    },
  }
}

export function createProjectSwitch(
  initial: ProjectClient,
  launcher: ProjectLauncher,
  beforeClose?: (client: ProjectClient) => Promise<void>,
) {
  let current = view(initial)
  const editorWrap = createEditorWrapPreference(launcher.editorWrap)
  let stopped = false
  let pending: Promise<void> | undefined
  let shutdown: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const guards = new Set<Guard>()
  const retired = new Set<ProjectClient>()
  const detaching = new Set<Promise<void>>()
  const detached = new WeakSet<ProjectClient>()
  const failures: unknown[] = []

  function detach(client: ProjectClient) {
    if (detached.has(client)) return
    detached.add(client)
    const task = Promise.resolve()
      .then(() => client.close())
      .catch((error) => {
        failures.push(error)
      })
      .finally(() => detaching.delete(task))
    detaching.add(task)
    return task
  }

  async function change(action: ProjectAction, path: string) {
    if (!path.trim() || path.includes('\0'))
      throw Error('Enter a project directory path.')
    const from = current
    const root = from.client.project.info.path
    // Let the launcher resolve symlinks before interpreting parent segments.
    const directory = isAbsolute(path)
      ? path
      : `${root}${root.endsWith(sep) ? '' : sep}${path}`
    let candidate: ProjectClient | undefined
    let created = false
    try {
      let target =
        action === 'open'
          ? await launcher.discoverProject(directory)
          : undefined
      if (stopped || target?.path === from.client.project.info.path) return
      for (const guard of guards) {
        await guard()
        if (stopped) return
      }
      if (!target) {
        target = await launcher.createProject(directory)
        created = true
      }
      if (stopped) return
      candidate = await launcher.openProject(target.path)
      if (stopped) return
      if (
        candidate.project.info.path !== target.path ||
        candidate.project.info.id !== target.id
      )
        throw Error('The attached project differs from the selected project.')
      const snapshot = await candidate.getSnapshot()
      if (stopped) return
      current = view(
        candidate,
        action === 'open' && snapshot.hasExecutionHistory,
        from.version + 1,
      )
      candidate = undefined
      retired.add(from.client)
      for (const notify of listeners) notify()
    } catch (cause) {
      if (stopped) return
      if (created)
        throw Error(
          `Created the project, but could not open it. Choose Open Project to try again.\n${
            cause instanceof Error ? cause.message : 'Unable to open project.'
          }`,
          { cause },
        )
      throw cause
    } finally {
      if (candidate && candidate !== from.client) await detach(candidate)
    }
  }

  return {
    editorWrap,
    signInClaude: launcher.signInClaude,
    async prepare() {
      current = view(initial, (await initial.getSnapshot()).hasExecutionHistory)
    },
    getView: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    guard(check: Guard) {
      guards.add(check)
      return () => {
        guards.delete(check)
      }
    },
    open(action: ProjectAction, path: string) {
      if (stopped || pending) return Promise.resolve()
      pending = change(action, path).finally(() => {
        pending = undefined
      })
      return pending
    },
    mounted(version: number) {
      if (version !== current.version) return
      for (const client of retired) detach(client)
      retired.clear()
    },
    close() {
      stopped = true
      shutdown ??= (async () => {
        const wrapWrite = editorWrap.close()
        await pending?.catch(() => {})
        for (const client of retired) detach(client)
        retired.clear()
        try {
          await beforeClose?.(current.client)
        } catch (error) {
          failures.push(error)
        }
        detach(current.client)
        await Promise.all([wrapWrite, ...detaching])
        if (failures.length)
          throw new AggregateError(
            failures,
            failures.map((error) => String(error)).join('\n'),
          )
      })()
      return shutdown
    },
  }
}

export type ProjectSwitch = ReturnType<typeof createProjectSwitch>
export const ProjectSwitchContext = createContext<ProjectSwitch | undefined>(
  undefined,
)
export const useProjectSwitch = () => useContext(ProjectSwitchContext)

export function useProjectSwitchGuard(check: Guard) {
  const owner = useProjectSwitch()
  const latest = useRef(check)
  latest.current = check
  useLayoutEffect(() => owner?.guard(() => latest.current()), [owner])
}
