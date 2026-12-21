import { type RouteManifest, start } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../api/client'
import RootLayout from './app/layout'
import { ErrorBoundary } from './components/error-boundary'

export function projectRoutes(project: ProjectClient): RouteManifest {
  return {
    ...routeManifest,
    root: {
      ...routeManifest.root,
      layout: (props) => <RootLayout {...props} project={project} />,
    },
  }
}

export async function openTui(project: ProjectClient) {
  const { renderer, shutdown } = await start({
    manifest: projectRoutes(project),
    boundary: ErrorBoundary,
  })
  try {
    await renderer.closed
  } finally {
    shutdown()
  }
}
