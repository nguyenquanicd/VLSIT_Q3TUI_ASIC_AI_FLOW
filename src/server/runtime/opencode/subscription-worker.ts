import { fork } from 'node:child_process'
import { delimiter, dirname, join, resolve } from 'node:path'
import type {
  AuthenticationResult,
  ConnectionInfo,
} from '../../../api/settings'
import {
  connectionKey,
  embeddedHosts,
  privateDirectory,
  shareRefreshLocks,
} from './hosts'

type Provider = 'chatgpt' | 'claude-agent'
type Prompt = NonNullable<AuthenticationResult['signIn']>
type Result = { stored: boolean; models: string[] }
type Message = { prompt: Prompt } | Result
type Input = { provider: Provider; id: string; login: boolean }

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (!compiled && import.meta.main && process.send && process.env.Q3_SUB_HOME)
  runSubscriptionWorker()
export function runSubscriptionWorker() {
  if (!process.send || !process.env.Q3_SUB_HOME)
    throw Error('Missing private worker environment.')
  const hosts = embeddedHosts(process.env.Q3_SUB_HOME, {
    models: { fetch: false, snapshot: true },
    config: { project: false, claude: false },
    log: { emit: () => {} },
  })
  const controller = new AbortController()
  process.on('disconnect', () => controller.abort())
  process.once('message', async ({ id, provider, login }: Input) => {
    process.once('message', () => controller.abort())
    try {
      const { subscribe, subscriptionModels } = await import('./subscriptions')
      const result = await hosts.use(id, { provider }, async (host) => {
        if (login)
          await subscribe(host, provider, controller.signal, (prompt) =>
            process.send?.({ prompt }),
          )
        return subscriptionModels(host, provider, controller.signal)
      })
      if (process.connected) process.send?.(result)
    } catch {
      process.exitCode = 1
    } finally {
      await hosts.close()
      if (process.connected) process.disconnect?.()
    }
  })
}

export function subscriptionSessions(
  home: string,
  settled?: (info: ConnectionInfo) => void,
) {
  type Session = {
    info: ConnectionInfo
    prompt?: Prompt
    models: string[]
    cancel: () => Promise<void>
  }
  const sessions = new Map<string, Session>()
  async function cancel(id: string) {
    const session = sessions.get(id)
    sessions.delete(id)
    await session?.cancel()
  }
  async function begin(
    info: ConnectionInfo,
    login: boolean,
  ): Promise<AuthenticationResult> {
    const { provider, id } = info
    if (provider !== 'chatgpt' && provider !== 'claude-agent') return info
    const previous = sessions.get(id)
    if (
      previous?.info.provider === provider &&
      previous.info.status === 'connecting'
    )
      return previous.prompt
        ? { ...previous.info, signIn: previous.prompt }
        : previous.info
    await cancel(id)
    const dir = await privateDirectory(home, connectionKey(id, { provider }))
    const cli = provider === 'claude-agent' ? Bun.which('claude') : null
    if (provider === 'claude-agent' && !cli)
      return {
        ...info,
        status: 'unavailable',
        reason: 'Install Claude Code and retry sign-in.',
      }
    const session: Session = {
      info: { id, provider, method: info.method, status: 'connecting' },
      models: [],
      cancel: async () => {},
    }
    // Fail before registering, so a refused directory leaves no pending sign-in.
    shareRefreshLocks(home, join(dir, 'state'))
    sessions.set(id, session)
    const child = fork(
      compiled ? '--internal-subscription' : import.meta.path,
      [],
      {
        cwd: dir,
        execArgv: compiled ? [] : ['--no-install'],
        silent: true,
        env: {
          Q3_SUB_HOME: resolve(home),
          HOME: dir,
          USERPROFILE: dir,
          APPDATA: dir,
          LOCALAPPDATA: dir,
          SystemRoot: process.env.SystemRoot,
          CLAUDE_CONFIG_DIR: join(dir, '.claude'),
          PATH: cli
            ? [dirname(cli), '/usr/bin', '/bin'].join(delimiter)
            : '/usr/bin:/bin',
          XDG_CONFIG_HOME: join(dir, 'config'),
          XDG_DATA_HOME: join(dir, 'data'),
          XDG_STATE_HOME: join(dir, 'state'),
          XDG_CACHE_HOME: join(dir, 'cache'),
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        },
      },
    )
    child.stdout?.resume()
    child.stderr?.resume()
    let completed = false
    const exited = new Promise<void>((done) =>
      child.once('close', () => {
        clearTimeout(timer)
        if (!completed) failed()
        done()
      }),
    )
    function failed() {
      if (completed || sessions.get(id) !== session) return
      completed = true
      session.prompt = undefined
      session.info = {
        id,
        provider,
        method: info.method,
        status: 'reconnect_required',
        reason:
          provider === 'claude-agent'
            ? 'Sign in with Claude Code, then reconnect.'
            : 'Sign-in interrupted. Try again.',
      }
      settled?.(session.info)
    }
    session.cancel = async () => {
      if (child.connected) child.send('cancel', () => {})
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
      await exited
      clearTimeout(kill)
    }
    const timer = setTimeout(
      () => {
        void session.cancel()
      },
      login ? 300000 : 45000,
    )
    child.on('error', failed)
    child.on('message', (value: Message) => {
      if (completed || sessions.get(id) !== session) return
      if ('prompt' in value) {
        session.prompt = value.prompt
        return
      }
      completed = true
      session.prompt = undefined
      session.models = value.models
      session.info = {
        id,
        provider,
        method: info.method,
        status: value.stored ? 'connected' : 'unauthenticated',
      }
      settled?.(session.info)
    })
    child.send({ id, provider, login }, (error) => {
      if (error) failed()
    })
    return session.info
  }
  return {
    begin,
    cancel,
    state(info: ConnectionInfo) {
      const current = sessions.get(info.id)
      if (!current || current.info.provider !== info.provider) return
      return current
    },
    async close() {
      await Promise.all([...sessions.keys()].map(cancel))
    },
  }
}
