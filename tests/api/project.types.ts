import type { ProjectClient, ProjectLauncher } from '../../src/api/client'
import type { ExecutionId } from '../../src/api/common'
import type { ProjectInfo } from '../../src/api/project'

// Compile-only consumer examples. No filesystem or server is required.
export async function openExisting(launcher: ProjectLauncher, path: string) {
  const project: ProjectInfo = await launcher.discoverProject(path)
  const client = await launcher.openProject(project.path)
  const sessionId = client.project.session.id

  return {
    onEnd: (exit: () => void) =>
      client.subscribe((event) => {
        if (event.type === 'session.ended' && event.sessionId === sessionId) {
          exit()
        }
      }),
    quit: () => client.close(),
    end: () => client.project.endSession({ sessionId }),
    pauseAndExit: (pauseExecutionId: ExecutionId) =>
      client.project.endSession({ sessionId, pauseExecutionId }),
  }
}

export async function invalidRequests(client: ProjectClient) {
  const sessionId = client.project.session.id
  // @ts-expect-error Closing a session must identify the session being ended.
  await client.project.endSession({})
  // @ts-expect-error A boolean cannot identify the execution the user confirmed.
  await client.project.endSession({ sessionId, pauseExecutionId: true })
}
