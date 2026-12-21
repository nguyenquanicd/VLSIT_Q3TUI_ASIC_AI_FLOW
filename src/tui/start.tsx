import { start } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../api/client'
import RootLayout from './app/layout'
import { ErrorBoundary } from './components/error-boundary'

export async function openTui(project: ProjectClient) {
  const { renderer, shutdown } = await start({
    manifest: {
      ...routeManifest,
      root: {
        ...routeManifest.root,
        layout: (props) => <RootLayout {...props} project={project} />,
      },
    },
    boundary: ErrorBoundary,
  })
  try {
    await renderer.closed
  } finally {
    shutdown()
  }
}
