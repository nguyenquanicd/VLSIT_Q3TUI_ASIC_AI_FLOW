import { createCliRenderer } from '@opentui/core'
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

/** Owns the initial and any subsequently attached clients, including on error. */
export async function openTui(
  project: ProjectClient,
  launcher: ProjectLauncher,
) {
  const owner = createProjectSwitch(project, launcher, finishAssistantDrafts)
  try {
    await owner.prepare()
    const renderer = await createCliRenderer({ exitOnCtrlC: true })
    const stop = () => renderer.destroy()
    const signals = ['SIGINT', 'SIGTERM', 'exit'] as const
    let root: ReturnType<typeof createRoot> | undefined
    try {
      for (const signal of signals) process.once(signal, stop)
      root = createRoot(renderer)
      root.render(
        <ErrorBoundary>
          <ProjectWorkspace owner={owner} />
        </ErrorBoundary>,
      )
      await renderer.closed
    } finally {
      for (const signal of signals) process.off(signal, stop)
      try {
        root?.unmount()
      } finally {
        renderer.destroy()
      }
    }
  } finally {
    await owner.close()
  }
}
