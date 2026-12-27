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
type Input = { provider: Provider; id: string; login: boolean; passive?: true }

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (!compiled && import.meta.main && process.send && process.env.Q3_SUB_HOME)
  runSubscriptionWorker()
export function runSubscriptionWorker() {
  const home = process.env.Q3_SUB_HOME
  if (!process.send || !home) throw Error('Missing private worker environment.')
  const controller = new AbortController()
  process.on('disconnect', () => controller.abort())
  process.once('message', async ({ id, provider, login, passive }: Input) => {
    const hosts = embeddedHosts(home, {
      models: { fetch: false, snapshot: true },
      config: { project: false, claude: false },
      log: { emit: () => {} },
      ...(passive
        ? { fetch: async () => new Response(null, { status: 403 }) }
        : {}),
    })
    process.once('message', () => controller.abort())
    try {
      const { subscribe, subscriptionModels } = await import('./subscriptions')
      const result = await hosts.use(id, { provider }, async (host) => {
        if (login && !passive)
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
    discovery?: Promise<Result | null | undefined>
  }
  const sessions = new Map<string, Session>()
  const opening = new Map<string, Promise<void>>()
  let closed = false
  async function cancelCurrent(id: string) {
    const session = sessions.get(id)
    sessions.delete(id)
    await session?.cancel()
  }
  function serialize<T>(id: string, run: () => Promise<T>) {
    const next = (opening.get(id) ?? Promise.resolve()).then(run)
    const tail = next.then(
      () => {},
      () => {},
    )
    opening.set(id, tail)
    void tail.then(() => {
      if (opening.get(id) === tail) opening.delete(id)
    })
    return next
  }
  function closedInfo(info: ConnectionInfo): ConnectionInfo {
    return {
      ...info,
      status: 'unavailable',
      reason: 'Connection storage is unavailable.',
    }
  }
  async function launch(info: ConnectionInfo, login: boolean, passive?: true) {
    const { provider, id } = info
    if (closed || (provider !== 'chatgpt' && provider !== 'claude-agent'))
      return
    const dir = await privateDirectory(home, connectionKey(id, { provider }))
    if (closed) return
    const cli = provider === 'claude-agent' ? Bun.which('claude') : null
    if (provider === 'claude-agent' && !cli) return
    const discovery = Promise.withResolvers<Result | null | undefined>()
    const session: Session = {
      info: { id, provider, method: info.method, status: 'connecting' },
      models: [],
      cancel: async () => {},
      ...(passive ? { discovery: discovery.promise } : {}),
    }
    // Fail before registering, so a refused directory leaves no pending sign-in.
    shareRefreshLocks(home, join(dir, 'state'))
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
    sessions.set(id, session)
    child.stdout?.resume()
    child.stderr?.resume()
    let completed = false
    let discovered: Result | null = null
    const exited = new Promise<void>((done) =>
      child.once('close', () => {
        clearTimeout(timer)
        if (!completed) failed()
        if (passive && !closed && sessions.get(id) === session) {
          // Settle the shared probe once, before any waiter can start another.
          sessions.delete(id)
          discovery.resolve(discovered)
        } else discovery.resolve(undefined)
        done()
      }),
    )
    function failed() {
      if (completed || sessions.get(id) !== session) return
      completed = true
      if (passive) return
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
        if (!passive) session.prompt = value.prompt
        return
      }
      completed = true
      if (passive) {
        discovered = value
        return
      }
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
    child.send({ id, provider, login, passive }, (error) => {
      if (error) failed()
    })
    return session
  }
  return {
    begin(info: ConnectionInfo, login: boolean): Promise<AuthenticationResult> {
      return serialize(info.id, async () => {
        const previous = sessions.get(info.id)
        if (
          !previous?.discovery &&
          previous?.info.provider === info.provider &&
          previous.info.status === 'connecting'
        )
          return previous.prompt
            ? { ...previous.info, signIn: previous.prompt }
            : previous.info
        await cancelCurrent(info.id)
        const session = await launch(info, login)
        if (session) return session.info
        if (info.provider === 'claude-agent' && !closed)
          return {
            ...info,
            status: 'unavailable',
            reason: 'Install Claude Code and retry sign-in.',
          }
        return closedInfo(info)
      })
    },
    async discover(info: ConnectionInfo) {
      const session = await serialize(info.id, async () => {
        if (closed || info.provider !== 'chatgpt') return
        const previous = sessions.get(info.id)
        if (previous?.info.provider === info.provider)
          return previous.discovery ? previous : undefined
        // Reusing the ID for another provider never reuses its worker or store.
        if (previous) await cancelCurrent(info.id)
        return launch(info, false, true)
      })
      return session?.discovery
    },
    cancel(id: string) {
      return serialize(id, () => cancelCurrent(id))
    },
    state(info: ConnectionInfo) {
      const current = sessions.get(info.id)
      if (
        !current ||
        current.discovery ||
        current.info.provider !== info.provider
      )
        return
      return current
    },
    async close() {
      closed = true
      await Promise.all([...opening.values()])
      await Promise.all([...sessions.keys()].map(cancelCurrent))
    },
  }
}
