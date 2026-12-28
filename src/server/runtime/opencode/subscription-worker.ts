import { fork } from 'node:child_process'
import { delimiter, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../../../api/error'
import type {
  AuthenticationResult,
  ChatGPTSignIn,
  ConnectionConfig,
  ConnectionInfo,
} from '../../../api/settings'
import { claudeConfigDir, verifyClaudeProfile } from './claude-profile'
import {
  connectionKey,
  embeddedHosts,
  privateDirectory,
  shareRefreshLocks,
} from './hosts'
import type { ReasoningCatalog } from './reasoning'

type Subscription = Extract<
  ConnectionConfig,
  { provider: 'chatgpt' | 'claude-agent' }
>
type Prompt = NonNullable<AuthenticationResult['signIn']>
type Result = { stored: boolean; models: string[]; reasoning: ReasoningCatalog }
type Message = { prompt: Prompt } | Result
type Input = {
  config: Subscription
  id: string
  login: boolean
  variant?: ChatGPTSignIn
  passive?: true
}

export function staleAuthentication() {
  return new ApiError('CONFLICT', 'Sign-in attempt is no longer current.')
}

type SessionView = {
  info: ConnectionInfo
  models: string[]
  reasoning: ReasoningCatalog
  prompt?: Prompt
  attemptId?: string
  cancel: () => Promise<void>
}

export function authenticationResult(
  session: SessionView,
  privateId?: string,
): AuthenticationResult {
  if (!privateId && session.info.status !== 'connecting') return session.info
  return {
    ...session.info,
    ...(privateId ? { attemptId: privateId } : {}),
    ...(session.info.status === 'connecting' && session.prompt
      ? { signIn: session.prompt }
      : {}),
  }
}

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (!compiled && import.meta.main && process.send && process.env.Q3_SUB_HOME)
  runSubscriptionWorker()
export function runSubscriptionWorker() {
  const home = process.env.Q3_SUB_HOME
  if (!process.send || !home) throw Error('Missing private worker environment.')
  const privateHome = home
  const controller = new AbortController()
  process.on('disconnect', () => controller.abort())
  process.once('message', run)
  async function run({ id, config, login, variant, passive }: Input) {
    const { provider } = config
    const hosts = embeddedHosts(privateHome, {
      models: { fetch: false, snapshot: true },
      config: { project: false, claude: false },
      log: { emit: () => {} },
      ...(passive
        ? { fetch: async () => new Response(null, { status: 403 }) }
        : {}),
    })
    process.once('message', () => controller.abort())
    try {
      const { subscribe, subscriptionCatalog } = await import('./subscriptions')
      if (provider === 'claude-agent')
        await verifyClaudeProfile(controller.signal)
      const result = await hosts.use(id, config, async (host) => {
        if (login && !passive)
          await subscribe(
            host,
            provider,
            controller.signal,
            (prompt) => process.send?.({ prompt }),
            variant,
          )
        return subscriptionCatalog(host, provider, controller.signal)
      })
      if (process.connected) process.send?.(result)
    } catch {
      process.exitCode = 1
    } finally {
      await hosts.close()
      if (process.connected) process.disconnect?.()
    }
  }
}

export function subscriptionSessions(
  home: string,
  settled?: (info: ConnectionInfo) => void,
  spawn: typeof fork = fork,
) {
  type Session = SessionView & {
    config: Subscription
    login: boolean
    variant?: ChatGPTSignIn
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
  async function launch(
    info: ConnectionInfo,
    config: Subscription,
    login: boolean,
    variant?: ChatGPTSignIn,
    passive?: true,
  ) {
    const { id } = info
    const saved = structuredClone(config)
    const { provider } = saved
    if (closed) return
    const dir = await privateDirectory(home, connectionKey(id, saved))
    if (closed) return
    const cli = provider === 'claude-agent' ? Bun.which('claude') : null
    if (provider === 'claude-agent' && !cli) return
    const claudeDir =
      saved.provider === 'claude-agent'
        ? claudeConfigDir(saved.claude_profile ?? 'isolated', dir)
        : undefined
    const discovery = Promise.withResolvers<Result | null | undefined>()
    const session: Session = {
      info: { id, provider, method: info.method, status: 'connecting' },
      config: saved,
      login,
      variant,
      attemptId: passive ? undefined : crypto.randomUUID(),
      models: [],
      reasoning: [],
      cancel: async () => {},
      ...(passive ? { discovery: discovery.promise } : {}),
    }
    // Fail before registering, so a refused directory leaves no pending sign-in.
    shareRefreshLocks(home, join(dir, 'state'))
    const child = spawn(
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
          CLAUDE_CONFIG_DIR: claudeDir,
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
      session.reasoning = value.stored ? (value.reasoning ?? []) : []
      session.info = {
        id,
        provider,
        method: info.method,
        status: value.stored ? 'connected' : 'unauthenticated',
      }
      settled?.(session.info)
    })
    child.send({ id, config: saved, login, variant, passive }, (error) => {
      if (error) failed()
    })
    return session
  }
  function state(info: ConnectionInfo, config: Subscription) {
    const current = sessions.get(info.id)
    return current &&
      !current.discovery &&
      current.info.provider === info.provider &&
      isDeepStrictEqual(current.config, config)
      ? current
      : undefined
  }
  return {
    begin(
      info: ConnectionInfo,
      config: Subscription,
      login: boolean,
      variant?: ChatGPTSignIn,
    ): Promise<AuthenticationResult> {
      return serialize(info.id, async () => {
        const previous = state(info, config)
        if (
          previous?.info.status === 'connecting' &&
          (!login || (previous.login && previous.variant === variant))
        )
          return authenticationResult(
            previous,
            login ? previous.attemptId : undefined,
          )
        await cancelCurrent(info.id)
        const session = await launch(info, config, login, variant)
        if (session)
          return authenticationResult(
            session,
            login ? session.attemptId : undefined,
          )
        if (info.provider === 'claude-agent' && !closed)
          return {
            ...info,
            status: 'unavailable',
            reason: 'Install Claude Code and retry sign-in.',
          }
        return closedInfo(info)
      })
    },
    async discover(info: ConnectionInfo, config: Subscription) {
      const session = await serialize(info.id, async () => {
        if (closed || info.provider !== 'chatgpt') return
        const previous = sessions.get(info.id)
        if (previous?.info.provider === info.provider)
          return previous.discovery ? previous : undefined
        // Reusing the ID for another provider never reuses its worker or store.
        if (previous) await cancelCurrent(info.id)
        return launch(info, config, false, undefined, true)
      })
      return session?.discovery
    },
    cancel(
      id: string,
      exact?: { info: ConnectionInfo; config: Subscription; attemptId: string },
    ) {
      return serialize(id, async () => {
        if (exact) {
          const current = state(exact.info, exact.config)
          if (
            current?.attemptId !== exact.attemptId ||
            current.info.status !== 'connecting'
          )
            throw staleAuthentication()
        }
        await cancelCurrent(id)
      })
    },
    state(info: ConnectionInfo, config: Subscription): SessionView | undefined {
      return state(info, config)
    },
    async close() {
      closed = true
      await Promise.all([...opening.values()])
      await Promise.all([...sessions.keys()].map(cancelCurrent))
    },
  }
}
