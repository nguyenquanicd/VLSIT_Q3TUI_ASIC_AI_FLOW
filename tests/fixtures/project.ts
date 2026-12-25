import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import type { ProjectInfo } from '../../src/api/project'
import { connectProject } from '../../src/api/transport/project-client'
import type { Agent } from '../../src/server/assistant/agent'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { initializeProject } from '../../src/server/workspace/project'
import { replyingAgent } from './agent'
import { assertTestHome, enterUserHome } from './home'

export async function openTestProject(
  options: {
    home?: string
    /** Model requests of Group Chat, delegated decisions and STEP. */
    send?: ModelSend
    /**
     * Runs Assistant chat turns, for example replyingAgent or scriptedAgent.
     * Without one, chat gets a fixed reply: tests never start a real worker.
     */
    agent?: Agent
    restartAfterEnd?: boolean
  } = {},
) {
  if (options.home !== undefined) assertTestHome(options.home)
  // One agent for every server generation, so a reopened project resumes it.
  const agent =
    options.agent ??
    replyingAgent(async () => ({ text: 'Fixture reply.', tokens: {} }))
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'q3-test-')))
  const home = options.home ?? join(dir, 'home')
  const restoreHome = enterUserHome(home)

  let generation: ReturnType<typeof start> | undefined
  let initial: ProjectClient | undefined
  let endedSessionId: string | undefined
  let restarts = 0
  const clients = new Map<ProjectClient, () => void>()
  function start(project: ProjectInfo, socket: string) {
    const state = ProjectState.open(project.path)
    try {
      // The server reads the variable as it starts. Another project may have
      // changed it since this one was opened.
      process.env.Q3STUDIO_HOME = home
      const server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        options.send,
        agent,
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
      restoreHome()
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
