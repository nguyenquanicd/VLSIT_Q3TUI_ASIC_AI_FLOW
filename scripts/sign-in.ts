import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { connectProject } from '../src/api/transport/project-client'
import { signInClaude } from '../src/cli/claude-login'
import { serveProject } from '../src/server/ipc/server'
import { ProjectState } from '../src/server/persistence/project-state'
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
    const controller = new AbortController()
    const { signal } = controller
    const interrupt = () => controller.abort()
    let attemptId: string | undefined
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
      if (
        config?.provider === 'claude-agent' &&
        config.claude_profile === 'local'
      )
        throw Error(
          'This connection uses a shared local Claude Code profile. Choose another name for isolated sign-in.',
        )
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
      if (choice === 'claude') await signInClaude(id, signal)
      if (signal.aborted) return
      let result = await client.connections.authenticate(
        choice === 'claude'
          ? { connectionId: id, method: 'claude', variant: 'isolated' }
          : {
              connectionId: id,
              method: 'chatgpt',
              variant: 'chatgpt-token-sharing',
            },
      )
      if (result.status === 'connecting') {
        attemptId = result.attemptId
        if (!attemptId) throw Error('The server did not identify this sign-in.')
      }
      let shown = false
      while (result.status === 'connecting' && !signal.aborted) {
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
        // Never use legacy reconnect: it may begin a different sign-in.
        if (!attemptId || signal.aborted) break
        result = await client.connections.reconnect(id, attemptId)
      }
      if (result.status !== 'connecting') attemptId = undefined
      if (signal.aborted) return
      if (result.status !== 'connected')
        throw Error(result.reason ?? 'Sign-in did not complete.')
      console.log('Connected', id)
      console.log(
        (await client.connections.listModels(id)).join(
          String.fromCharCode(10),
        ) || 'No models available yet.',
      )
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      try {
        if (attemptId)
          await client.connections.cancelAuthentication(id, attemptId)
      } finally {
        process.off('SIGINT', interrupt)
        await client.close()
      }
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
