import { watch } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { generate } from 'tcn-router/tooling'
import { connectProject } from '../src/api/transport/project-client'
import { projectEndpoint } from '../src/cli/launcher'
import { initializeProject } from '../src/server/workspace/project'
import tcnConfig from '../tcn.json'

const root = resolve(import.meta.dir, '..')

async function directory(path: string) {
  await mkdir(path, { recursive: true })
  if (!(await lstat(path)).isDirectory())
    throw Error(`Expected a local dev directory: ${path}`)
  return path
}

async function stop(child: Bun.Subprocess, grace: number) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const timeout = setTimeout(() => child.kill('SIGKILL'), grace)
  try {
    await child.exited
  } finally {
    clearTimeout(timeout)
  }
}

function isListening(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const peer = createConnection(socket)
    peer.once('error', () => resolve(false))
    peer.once('connect', () => {
      peer.destroy()
      resolve(true)
    })
  })
}

async function runDev() {
  const sandbox = await directory(join(root, '.q3studio-dev'))
  const home = await directory(join(sandbox, 'home'))
  const project = await directory(join(sandbox, 'project'))
  process.env.Q3STUDIO_HOME = home
  const { path: cwd } = await initializeProject(project)
  const env = { ...process.env, Q3STUDIO_HOME: home }

  const { lock, socket } = await projectEndpoint(cwd)
  const quit = Promise.withResolvers<void>()
  let quitting = false
  function requestQuit() {
    quitting = true
    quit.resolve()
  }
  process.once('SIGINT', requestQuit)
  process.once('SIGTERM', requestQuit)

  const server = Bun.spawn(
    [
      'flock',
      '--nonblock',
      '--no-fork',
      '--conflict-exit-code',
      '75',
      lock,
      process.execPath,
      join(root, 'src/server/main.ts'),
      cwd,
    ],
    { cwd, env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
  )
  const serverExit = server.exited.then((code) => {
    if (quitting) return
    console.error(
      code === 75
        ? '[dev] This project already has a server. Close the other instance first.'
        : `[dev] Project server exited (${code}).`,
    )
    process.exitCode = 1
    requestQuit()
  })
  let ui: Bun.Subprocess | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  try {
    const deadline = Date.now() + 10000
    while (!quitting && !(await isListening(socket))) {
      if (Date.now() >= deadline)
        throw Error('[dev] Project server did not start.')
      await Promise.race([Bun.sleep(50), quit.promise])
    }
    if (quitting) return

    let changed = Promise.withResolvers<'reload'>()
    watcher = watch(join(root, 'src/tui'), { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => changed.resolve('reload'), 80)
    })
    watcher.on('error', (error) => {
      console.error('[dev] TUI watcher failed:', error.message)
      process.exitCode = 1
      requestQuit()
    })

    while (!quitting) {
      try {
        await generate(root, tcnConfig)
      } catch (error) {
        process.exitCode = 1
        console.error('[dev] Cannot generate routes:', error)
        await Promise.race([changed.promise, quit.promise])
        changed = Promise.withResolvers<'reload'>()
        continue
      }
      if (quitting) break

      console.log('[dev] Starting TUI')
      ui = Bun.spawn([process.execPath, import.meta.path, socket], {
        cwd,
        env,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      })
      const result = await Promise.race([
        ui.exited,
        changed.promise,
        quit.promise,
      ])
      if (result === 0 || quitting) break
      if (typeof result === 'number') {
        process.exitCode = result
        console.error(
          '[dev] TUI exited. Waiting for a source change or Ctrl+C.',
        )
        await Promise.race([changed.promise, quit.promise])
      }
      changed = Promise.withResolvers<'reload'>()
      await stop(ui, 5000)
      ui = undefined
      process.exitCode = 0
    }
  } finally {
    requestQuit()
    clearTimeout(timer)
    watcher?.close()
    if (ui) await stop(ui, 5000)
    await stop(server, 30000)
    await serverExit
    process.off('SIGINT', requestQuit)
    process.off('SIGTERM', requestQuit)
  }
}

async function openUi(socket: string) {
  const client = await connectProject(socket)
  try {
    const { openTui } = await import('../src/tui/start')
    await openTui(client)
  } finally {
    await client.close()
  }
}

const [socket] = process.argv.slice(2)
if (socket) {
  await openUi(socket)
  // OpenTUI's native handles can outlive the closed renderer.
  process.exit(0)
}
await runDev()
