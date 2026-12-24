import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import type { ProjectInfo } from '../../src/api/project'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { initializeProject } from '../../src/server/workspace/project'

export async function openTestProject(
  options: { home?: string; send?: ModelSend; restartAfterEnd?: boolean } = {},
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'q3-test-')))
  const previousHome = process.env.Q3STUDIO_HOME
  const home = options.home ?? join(dir, 'home')
  process.env.Q3STUDIO_HOME = home

  let generation: ReturnType<typeof start> | undefined
  let initial: ProjectClient | undefined
  let endedSessionId: string | undefined
  let restarts = 0
  const clients = new Map<ProjectClient, () => void>()
  function start(project: ProjectInfo, socket: string) {
    const state = ProjectState.open(project.path)
    try {
      const server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        options.send,
      )
      return { socket, state, server }
    } catch (error) {
      state.close()
      throw error
    }
  }
  function active() {
    if (!generation) throw Error('The test project server is closed.')
    return generation
  }
  async function connect() {
    const client = await connectProject(active().socket)
    const stop = options.restartAfterEnd
      ? client.subscribe((event) => {
          if (event.type === 'session.ended') endedSessionId = event.sessionId
        })
      : () => {}
    clients.set(client, stop)
    return client
  }
  async function stopGeneration() {
    const retired = generation
    generation = undefined
    initial = undefined
    try {
      for (const stop of clients.values()) stop()
      await Promise.allSettled(
        Array.from(clients.keys(), (client) => client.close()),
      )
    } finally {
      clients.clear()
      try {
        await retired?.server.stop(true)
      } finally {
        retired?.state.close()
      }
    }
  }
  async function close() {
    try {
      await stopGeneration()
    } finally {
      if (previousHome === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = previousHome
      await rm(dir, { recursive: true, force: true })
    }
  }

  try {
    const project = await initializeProject(join(dir, 'project'))
    generation = start(project, join(dir, 'project.sock'))
    initial = await connect()
    return {
      get client() {
        if (!initial) throw Error('The test project client is closed.')
        return initial
      },
      connect,
      async reopen() {
        if (options.restartAfterEnd)
          throw Error('Use reopenAfterEnd for an End Session fixture.')
        active()
        await stopGeneration()
        generation = start(project, join(dir, `reopened-${++restarts}.sock`))
        initial = await connect()
        return initial
      },
      async reopenAfterEnd() {
        if (
          !options.restartAfterEnd ||
          endedSessionId !== active().state.session.id
        )
          throw Error('Reopen requires an observed End Session.')
        endedSessionId = undefined
        await stopGeneration()
        generation = start(project, join(dir, `reopened-${++restarts}.sock`))
        initial = await connect()
        return initial
      },
      home,
      root: project.path,
      get socket() {
        return active().socket
      },
      get state() {
        return active().state
      },
      [Symbol.asyncDispose]: close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
