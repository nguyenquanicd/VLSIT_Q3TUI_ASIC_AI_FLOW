import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { connectProject } from '../src/api/transport/project-client'
import { serveProject } from '../src/server/ipc/server'
import { ProjectState } from '../src/server/persistence/project-state'
import {
  connectionKey,
  privateDirectory,
} from '../src/server/runtime/opencode/hosts'
import { initializeProject } from '../src/server/workspace/project'

async function login(root: string) {
  const [, , choice, id = choice] = process.argv
  if (
    process.platform !== 'linux' ||
    (choice !== 'chatgpt' && choice !== 'claude') ||
    !id
  )
    throw Error(
      'On Linux or WSL2 use bun scripts/sign-in.ts chatgpt|claude [name]',
    )
  const provider = choice === 'chatgpt' ? 'chatgpt' : 'claude-agent'
  const project = await initializeProject(root)
  const socket = join(root, 'login.sock')
  const state = ProjectState.open(root)
  const server = serveProject(socket, project, state, () => {})
  try {
    const client = await connectProject(socket)
    let interrupted = false
    const interrupt = () => {
      interrupted = true
    }
    process.on('SIGINT', interrupt)
    try {
      const user = await client.settings.get('user')
      if (user.layer !== 'user') throw Error('User settings unavailable.')
      const config = Object.hasOwn(user.connections, id)
        ? user.connections[id]
        : undefined
      if (
        config &&
        (config.provider !== provider ||
          ('base_url' in config && config.base_url) ||
          ('credential_env' in config && config.credential_env))
      )
        throw Error(
          'This name is already in use. Choose another connection name.',
        )
      const cli = choice === 'claude' ? Bun.which('claude') : null
      if (choice === 'claude' && !cli)
        throw Error('Install Claude Code and try again.')
      if (!config)
        await client.settings.apply({
          layer: 'user',
          revision: user.revision,
          edits: [
            {
              op: 'set',
              path: ['llm', 'connections', id],
              value: { provider },
            },
          ],
        })
      if (cli) {
        const home = resolve(
          process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio'),
        )
        const dir = await privateDirectory(
          home,
          connectionKey(id, { provider }),
        )
        const child = Bun.spawn([cli, 'auth', 'login'], {
          cwd: dir,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
          env: {
            HOME: dir,
            CLAUDE_CONFIG_DIR: join(dir, '.claude'),
            PATH: process.env.PATH,
            TERM: process.env.TERM,
            LANG: process.env.LANG,
          },
        })
        if ((await child.exited) !== 0)
          throw Error('Claude Code sign-in failed.')
      }
      if (interrupted) return
      let result = await client.connections.authenticate({
        connectionId: id,
        method: choice,
      })
      let shown = false
      while (result.status === 'connecting' && !interrupted) {
        if (result.signIn && !shown) {
          if (!process.stdout.isTTY)
            throw Error('Open an interactive terminal to sign in.')
          console.log(
            'Open this private link in your browser. Press Ctrl+C to cancel.',
          )
          console.log(result.signIn.url)
          shown = true
        }
        await Bun.sleep(750)
        result = await client.connections.reconnect(id)
      }
      if (interrupted) {
        await client.connections.cancelAuthentication(id)
        return
      }
      if (result.status !== 'connected')
        throw Error(result.reason ?? 'Sign-in did not complete.')
      console.log('Connected', id)
      console.log(
        (await client.connections.listModels(id)).join(
          String.fromCharCode(10),
        ) || 'No models available yet.',
      )
    } finally {
      process.off('SIGINT', interrupt)
      await client.close()
    }
  } finally {
    await server.stop(true)
    state.close()
  }
}
if (import.meta.main) {
  const root = await mkdtemp('/tmp/q3-login-')
  try {
    await login(root)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Sign-in failed.')
    process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
