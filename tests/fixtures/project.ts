import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { initializeProject } from '../../src/server/workspace/project'

export async function openTestProject(
  options: { home?: string; send?: ModelSend } = {},
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'q3-test-')))
  const previousHome = process.env.Q3STUDIO_HOME
  const home = options.home ?? join(dir, 'home')
  process.env.Q3STUDIO_HOME = home

  let state: ProjectState | undefined
  let server: ReturnType<typeof serveProject> | undefined
  const clients: ProjectClient[] = []
  const socket = join(dir, 'project.sock')
  async function connect() {
    const client = await connectProject(socket)
    clients.push(client)
    return client
  }
  async function close() {
    try {
      await Promise.allSettled(clients.map((client) => client.close()))
      await server?.stop(true)
    } finally {
      state?.close()
      if (previousHome === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = previousHome
      await rm(dir, { recursive: true, force: true })
    }
  }

  try {
    const project = await initializeProject(join(dir, 'project'))
    state = ProjectState.open(project.path)
    server = serveProject(socket, project, state, () => {}, 15000, options.send)
    const client = await connect()
    return {
      client,
      connect,
      home,
      root: project.path,
      socket,
      state,
      [Symbol.asyncDispose]: close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
