import { type CliRenderer, createCliRenderer } from '@opentui/core'
import { createRoot } from '@opentui/react'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { type RouteManifest, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient, ProjectLauncher } from '../api/client'
import RootLayout from './app/layout'
import { ErrorBoundary } from './components/error-boundary'
import { finishAssistantDrafts } from './features/assistant/hooks/use-assistant-prompt'
import {
  createProjectSwitch,
  type ProjectSwitch,
  ProjectSwitchContext,
} from './features/project/lib/project-switch'

export function projectRoutes(project: ProjectClient): RouteManifest {
  return {
    ...routeManifest,
    root: {
      ...routeManifest.root,
      layout: (props) => <RootLayout {...props} project={project} />,
    },
  }
}

export function ProjectWorkspace({ owner }: { owner: ProjectSwitch }) {
  const { client, store, version } = useSyncExternalStore(
    owner.subscribe,
    owner.getView,
  )
  const manifest = useMemo(() => projectRoutes(client), [client])
  useEffect(() => owner.mounted(version), [owner, version])
  return (
    <ProjectSwitchContext.Provider value={owner}>
      <RouterView key={version} manifest={manifest} store={store} />
    </ProjectSwitchContext.Provider>
  )
}

type SignInTerminal = Pick<
  CliRenderer,
  'suspend' | 'resume' | 'isDestroyed' | 'destroy'
>

/** Give the foreground launcher exclusive terminal access until it has cleaned up. */
export function createTerminalSignIn(
  signInClaude: ProjectLauncher['signInClaude'],
  getTerminal: () => SignInTerminal | undefined,
) {
  let closing = false
  let active: { abort: AbortController; done: Promise<void> } | undefined
  async function restore(terminal: SignInTerminal) {
    if (terminal.isDestroyed) return
    try {
      await terminal.resume()
    } catch (error) {
      // A renderer that cannot reacquire the terminal cannot stay open.
      terminal.destroy()
      throw error
    }
  }
  const signIn = signInClaude
    ? async (id: string, caller: AbortSignal) => {
        caller.throwIfAborted()
        const terminal = getTerminal()
        if (closing || !terminal || terminal.isDestroyed)
          throw Error('The interactive terminal is closing.')
        if (active) throw Error('Claude Code sign-in is already running.')

        const abort = new AbortController()
        const signal = AbortSignal.any([caller, abort.signal])
        const done = Promise.resolve()
          .then(async () => {
            signal.throwIfAborted()
            const suspended = terminal.suspend()
            try {
              await suspended
              signal.throwIfAborted()
              await signInClaude(id, signal)
            } finally {
              await restore(terminal)
            }
            signal.throwIfAborted()
          })
          .finally(() => {
            active = undefined
          })
        active = { abort, done }
        await done
      }
    : undefined

  function interrupt() {
    if (!active) return false
    active.abort.abort(
      new DOMException('Claude Code sign-in was cancelled.', 'AbortError'),
    )
    return true
  }

  return {
    signIn,
    interrupt,
    async close() {
      closing = true
      interrupt()
      // The caller still receives the error; shutdown only waits for cleanup.
      await active?.done.catch(() => {})
    },
  }
}

/** Owns the initial and any subsequently attached clients, including on error. */
export async function openTui(
  project: ProjectClient,
  launcher: ProjectLauncher,
) {
  let terminal: CliRenderer | undefined
  const signIn = createTerminalSignIn(
    launcher.signInClaude?.bind(launcher),
    () => terminal,
  )
  const owner = createProjectSwitch(
    project,
    signIn.signIn ? { ...launcher, signInClaude: signIn.signIn } : launcher,
    finishAssistantDrafts,
  )
  try {
    await owner.prepare()
    const renderer = await createCliRenderer({
      exitOnCtrlC: true,
      // These non-interactive faults keep OpenTUI's default cleanup. Handle
      // interrupt and graceful shutdown ourselves, even while suspended.
      exitSignals: ['SIGABRT', 'SIGPIPE', 'SIGBREAK', 'SIGBUS'],
    })
    terminal = renderer
    const stopped = Promise.withResolvers<void>()
    const stop = () => stopped.resolve()
    const interrupt = () => {
      if (!signIn.interrupt()) stop()
    }
    const exit = () => {
      signIn.interrupt()
      renderer.destroy()
    }
    const shutdown = ['SIGTERM', 'SIGHUP', 'SIGQUIT'] as const
    let root: ReturnType<typeof createRoot> | undefined
    try {
      process.on('SIGINT', interrupt)
      for (const signal of shutdown) process.on(signal, stop)
      process.once('exit', exit)
      root = createRoot(renderer)
      root.render(
        <ErrorBoundary>
          <ProjectWorkspace owner={owner} />
        </ErrorBoundary>,
      )
      await Promise.race([renderer.closed, stopped.promise])
    } finally {
      await signIn.close()
      process.off('SIGINT', interrupt)
      for (const signal of shutdown) process.off(signal, stop)
      process.off('exit', exit)
      try {
        root?.unmount()
      } finally {
        renderer.destroy()
        await renderer.closed
      }
    }
  } finally {
    await owner.close()
  }
}
