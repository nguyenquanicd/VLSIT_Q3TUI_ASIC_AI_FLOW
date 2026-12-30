import type { StepWebTransportDependencies } from './runtime/models/step-web-effects'

async function main(root: string) {
  const { lstat, unlink } = await import('node:fs/promises')
  const { projectEndpoint } = await import('../cli/launcher')
  const { serveProject } = await import('./ipc/server')
  const { ProjectState } = await import('./persistence/project-state')
  const { discoverProject } = await import('./workspace/project')
  const project = await discoverProject(root)
  if (project.path !== root) throw Error('Project root changed.')
  const { socket } = await projectEndpoint(root)
  const socketEntry = () =>
    lstat(socket).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  const previous = await socketEntry()
  if (previous) {
    if (!previous.isSocket()) throw Error('Unexpected file at socket path.')
    // The launcher owns the lock. A direct second start must not strand
    // clients on a live daemon by replacing its socket.
    const { createConnection } = await import('node:net')
    await new Promise<void>((resolve, reject) => {
      const probe = createConnection({ path: socket })
      probe.once('connect', () => {
        probe.destroy()
        reject(Error('Project server is already running.'))
      })
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve()
        else reject(error)
      })
    })
    const entry = await socketEntry()
    if (entry) {
      if (
        !entry.isSocket() ||
        entry.dev !== previous.dev ||
        entry.ino !== previous.ino
      )
        throw Error('Project socket changed during startup.')
      await unlink(socket)
    }
  }
  let stepWebTransport: StepWebTransportDependencies | undefined
  if (process.platform === 'linux') {
    const { resolveHost } = await import('./runtime/models/step-web')
    const { request } = await import('node:https')
    stepWebTransport = { resolve: resolveHost, send: request }
  }
  const state = ProjectState.open(root)
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    void server.stop(true).finally(() => state.close())
  }
  const server = serveProject(
    socket,
    project,
    state,
    stop,
    undefined,
    undefined,
    undefined,
    stepWebTransport,
  )
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
if (import.meta.main && process.argv[2]) await serverMain(process.argv[2])
export async function serverMain(command: string) {
  if (command === '--internal-supervise') {
    const { runSupervisor } = await import('./runtime/tools/supervisor')
    await runSupervisor()
  } else if (command === '--internal-addon') {
    const { runAddonWorker } = await import('./runtime/extensions/worker')
    runAddonWorker()
  } else if (command === '--internal-model') {
    const { runModelWorker } = await import('./runtime/opencode/model')
    runModelWorker()
  } else if (command === '--internal-agent') {
    const { runAgentWorker } = await import('./runtime/opencode/agent-worker')
    runAgentWorker()
  } else if (command === '--internal-accounts') {
    const { runAccountWorker } = await import('./runtime/opencode/connections')
    runAccountWorker()
  } else if (command === '--internal-subscription') {
    const { runSubscriptionWorker } = await import(
      './runtime/opencode/subscription-worker'
    )
    runSubscriptionWorker()
  } else if (command === '--internal-step-search') {
    const { runStepSearchWorker } = await import(
      './runtime/opencode/step-search-worker'
    )
    runStepSearchWorker()
  } else await main(command)
}
