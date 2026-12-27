import { fork } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { RequestOptions } from '../../../api/common'
import { ApiError } from '../../../api/error'
import type {
  AuthenticationResult,
  ConnectionApi,
  ConnectionConfig,
  ConnectionInfo,
  SettingsApi,
} from '../../../api/settings'
import {
  connectionKey,
  connectionProblem,
  embeddedHosts,
  environmentKey,
  hasAccountStore,
  integrationId,
  removeWorkerDirectory,
  shareRefreshLocks,
} from './hosts'
import {
  authenticationResult,
  staleAuthentication,
  subscriptionSessions,
} from './subscription-worker'
import { defaultChatGPTSignIn, isChatGPTSignIn } from './subscriptions'

type Accounts = Pick<
  ConnectionApi,
  'list' | 'listModels' | 'authenticate' | 'reconnect' | 'cancelAuthentication'
> & { close(): Promise<void> }
type Query = { id: string; config: ConnectionConfig; key?: string }
type Snapshot = { stored: boolean; models: string[] }

function subscription(config: ConnectionConfig) {
  return config.provider === 'chatgpt' || config.provider === 'claude-agent'
    ? config
    : undefined
}

function withoutAttemptId(result: AuthenticationResult): AuthenticationResult {
  const { attemptId: _private, ...legacy } = result
  return legacy
}

function unavailable() {
  return new ApiError('UNAVAILABLE', 'Connection storage is unavailable.')
}

// SDK migrations can import global auth.json. Isolate the entire runtime before
// importing the SDK, including its environment, config search and working directory.
function start(home: string) {
  const dir = mkdtempSync(join(tmpdir(), 'q3-accounts-'))
  function launch() {
    return fork(compiled ? '--internal-accounts' : import.meta.path, [], {
      cwd: dir,
      execArgv: compiled ? [] : ['--no-install'],
      silent: true,
      env: {
        Q3_ACCOUNTS_HOME: resolve(home),
        HOME: dir,
        USERPROFILE: dir,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        TEMP: dir,
        TMP: dir,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: dir,
        PATH: '/usr/bin:/bin',
        XDG_CONFIG_HOME: join(dir, 'config'),
        XDG_DATA_HOME: join(dir, 'data'),
        XDG_CACHE_HOME: join(dir, 'cache'),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        XDG_STATE_HOME: join(dir, 'state'),
      },
    })
  }
  const cleanup = () => removeWorkerDirectory(dir)
  let child: ReturnType<typeof launch>
  try {
    shareRefreshLocks(home, join(dir, 'state'))
    child = launch()
  } catch {
    void cleanup()
    throw unavailable()
  }
  child.stdout?.resume()
  child.stderr?.resume()
  const exited = new Promise<void>((done) =>
    child.once('close', () => {
      void cleanup().then(done)
    }),
  )
  child.on('error', () => child.kill())
  // Only one operation at a time so replacement and discovery cannot interleave.
  let queue = Promise.resolve()
  return {
    run(query: Query) {
      const request = queue.then(
        () =>
          new Promise<Snapshot>((accept, reject) => {
            if (!child.connected) return reject(unavailable())
            const timer = setTimeout(() => {
              child.kill()
              finish(null)
            }, 60000)
            function finish(value: Snapshot | null) {
              clearTimeout(timer)
              child.off('message', finish)
              child.off('close', failed)
              if (value) accept(value)
              else reject(unavailable())
            }
            function failed() {
              finish(null)
            }
            child.once('message', finish)
            child.once('close', failed)
            child.send(query, (err) => {
              if (err) failed()
            })
          }),
      )
      queue = request.then(
        () => {},
        () => {},
      )
      return request
    },
    async close() {
      await queue
      if (child.connected) child.disconnect()
      await exited
    },
  }
}

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (
  !compiled &&
  import.meta.main &&
  process.send &&
  process.env.Q3_ACCOUNTS_HOME
)
  runAccountWorker()
export function runAccountWorker() {
  if (!process.send || !process.env.Q3_ACCOUNTS_HOME)
    throw Error('Missing private worker environment.')
  const hosts = embeddedHosts(process.env.Q3_ACCOUNTS_HOME, {
    models: { fetch: false, snapshot: true },
    config: { project: false, claude: false },
    fetch: async () => new Response(null, { status: 403 }),
    log: { emit: () => {} },
  })
  process.on('message', ({ id, config, key }: Query) => {
    void hosts
      .use(id, config, async (host) => {
        const integrationID = integrationId(config)
        const entries = async () =>
          (await host.credential.list()).filter(
            (c) => c.integrationID === integrationID && c.value.type === 'key',
          )
        if (key) {
          const previous = await entries()
          const added = await host.credential.create({
            integrationID,
            value: { type: 'key', key },
            activate: true,
          })
          if (!added.active) throw unavailable()
          for (const old of previous)
            await host.credential.remove({ credentialID: old.id })
        }
        const stored = (await entries()).some((c) => c.active)
        if (!stored || config.provider === 'openai-compatible')
          return { stored, models: [] }
        // Catalog and provider plugins register asynchronously after create().
        for (let i = 0; i < 100; i++) {
          const models = (await host.model.list()).data
            .filter(
              (m) =>
                m.enabled &&
                m.providerID === integrationID &&
                (!m.type || m.type === 'chat'),
            )
            .map((m) => m.id)
          if (models.length) return { stored, models }
          await Bun.sleep(100)
        }
        return { stored, models: [] }
      })
      .then(
        (result) => process.send?.(result),
        () => process.send?.(null),
      )
  })
  process.on('disconnect', async () => {
    await hosts.close()
    process.exit(0)
  })
}

export function connections(
  home: string,
  settings: SettingsApi,
  idleMs = 60000,
  settled?: (info: ConnectionInfo) => void,
): Accounts {
  // A polling client must receive the completed login once before a new probe starts.
  const delivered = new WeakSet<ConnectionInfo>()
  const subscriptions = subscriptionSessions(home, (info) => {
    if (!settled || closed) return
    // A saved connection can be removed or replaced while the browser is open.
    void get(info.id).then(
      (current) => {
        const config = subscription(current.config)
        if (
          !closed &&
          config &&
          current.info.status === info.status &&
          subscriptions.state(info, config)?.info === info
        )
          settled(info)
      },
      () => {
        /* Removed or no longer readable. */
      },
    )
  })
  let runtime: ReturnType<typeof start> | undefined
  let closed = false
  let idle: ReturnType<typeof setTimeout> | undefined
  let stopping = Promise.resolve()
  let requests = 0
  function retire() {
    clearTimeout(idle)
    if (runtime) {
      stopping = runtime.close()
      runtime = undefined
    }
    return stopping
  }
  async function query(input: Query) {
    clearTimeout(idle)
    requests++
    try {
      await stopping
      check()
      runtime ??= start(home)
      return await runtime.run(input)
    } finally {
      if (--requests === 0 && !closed) {
        idle = setTimeout(retire, idleMs)
        idle.unref()
      }
    }
  }
  const known = new Map<string, ConnectionInfo>()
  const cold = new Map<
    string,
    {
      config: ConnectionConfig
      ready?: { info: ConnectionInfo; models: string[] }
      pending?: Promise<void>
    }
  >()
  function check() {
    if (closed) throw unavailable()
  }
  async function saved(options?: RequestOptions) {
    check()
    const view = await settings.get('user', options)
    check()
    if (view.layer !== 'user') throw unavailable()
    return view.connections
  }
  function describe(id: string, config: ConnectionConfig): ConnectionInfo {
    const provider = config.provider
    const method =
      provider === 'chatgpt'
        ? 'chatgpt'
        : provider === 'claude-agent'
          ? 'claude'
          : 'api_key'
    const info: ConnectionInfo = {
      id,
      provider,
      method,
      status: 'unauthenticated',
    }
    const reason = connectionProblem(config)
    if (reason) return { ...info, status: 'unavailable', reason }
    if ('credential_env' in config && config.credential_env)
      return environmentKey(config)
        ? {
            ...info,
            status: 'connected',
            reason:
              'Environment credential available. Provider access has not been verified.',
          }
        : {
            ...info,
            status: 'reconnect_required',
            reason:
              'Set the configured credential environment variable and reconnect.',
          }
    const account = subscription(config)
    if (account) {
      const local = provider === 'chatgpt' ? discovered(id, config) : undefined
      return (
        subscriptions.state(info, account)?.info ?? local?.ready?.info ?? info
      )
    }
    const cached = known.get(connectionKey(id, config))
    return cached?.provider === provider ? { ...cached } : info
  }
  async function get(id: string, options?: RequestOptions) {
    const configs = await saved(options)
    const config = Object.hasOwn(configs, id) ? configs[id] : undefined
    if (!config) throw new ApiError('NOT_FOUND', 'Connection not found.')
    return { id, config, info: describe(id, config) }
  }
  function discovered(id: string, config: ConnectionConfig) {
    const found = cold.get(id)
    return found && isDeepStrictEqual(found.config, config) ? found : undefined
  }
  function discover({ id, config, info }: Awaited<ReturnType<typeof get>>) {
    const cached = discovered(id, config)
    if (cached) return cached.pending
    if (config.provider !== 'chatgpt') return
    if (subscriptions.state(info, config) || !hasAccountStore(home, id, config))
      return
    const entry: NonNullable<ReturnType<typeof discovered>> = {
      config: structuredClone(config),
    }
    cold.set(id, entry)
    entry.pending = (async () => {
      try {
        const result = await subscriptions
          .discover(info, config)
          .catch(() => null)
        const current = await get(id)
        check()
        if (!isDeepStrictEqual(current.config, entry.config))
          throw new ApiError(
            'CONFLICT',
            'Connection changed. Refresh and try again.',
          )
        if (
          result === undefined ||
          cold.get(id) !== entry ||
          subscriptions.state(current.info, config)
        )
          return
        const models = result?.models ?? []
        entry.ready = {
          info: result
            ? {
                ...info,
                status:
                  result.stored && models.length
                    ? 'connected'
                    : 'unauthenticated',
              }
            : {
                ...info,
                status: 'reconnect_required',
                reason:
                  'Stored sign-in could not be checked. Try reconnecting.',
              },
          models: result?.stored ? models : [],
        }
        // Passive discovery only updates list(); it must not publish the
        // interactive authentication notification that retries held turns.
      } finally {
        entry.pending = undefined
        if (!entry.ready && cold.get(id) === entry) cold.delete(id)
      }
    })()
    return entry.pending
  }
  async function inspect(
    { id, config, info }: Awaited<ReturnType<typeof get>>,
    key?: string,
  ) {
    const models = new Set(Object.keys(config.models ?? {}))
    const account = subscription(config)
    if (account) {
      const session = subscriptions.state(info, account)
      const local =
        info.provider === 'chatgpt' ? discovered(id, config) : undefined
      for (const model of session?.models ?? local?.ready?.models ?? [])
        models.add(model)
    } else if (
      info.status !== 'unavailable' &&
      !('credential_env' in config && config.credential_env)
    ) {
      check()
      const result = await query({ id, config, key })
      // Settings can change while the SDK stores a key or discovers models.
      const current = await get(id)
      if (
        connectionKey(id, current.config) !== connectionKey(id, config) ||
        current.info.status === 'unavailable'
      )
        throw new ApiError(
          'CONFLICT',
          'Connection changed. Refresh and try again.',
        )
      for (const model of result.models) models.add(model)
      if (result.stored) {
        info.status = 'connected'
        info.reason =
          'API key stored in the SDK. Provider access has not been verified.'
      } else {
        info.status = 'unauthenticated'
        info.reason = 'Enter an API key.'
      }
      known.set(connectionKey(id, config), { ...info })
    }
    return { info, models: Array.from(models, (m) => `${id}/${m}`) }
  }
  return {
    async list(options) {
      const configs = await saved(options)
      return Object.entries(configs).map(([id, config]) => describe(id, config))
    },
    async listModels(id, options) {
      let target = await get(id, options)
      if (
        target.config.provider === 'chatgpt' &&
        target.info.status !== 'unavailable'
      ) {
        const pending = discover(target)
        if (pending) {
          const expected = structuredClone(target.config)
          await pending
          options?.signal?.throwIfAborted()
          target = await get(id, options)
          if (!isDeepStrictEqual(target.config, expected))
            throw new ApiError(
              'CONFLICT',
              'Connection changed. Refresh and try again.',
            )
        }
      }
      // Static gateway catalogs need no host. Check an existing store on first
      // access so reopening Settings does not ask for a saved key again.
      if (
        target.config.provider === 'openai-compatible' &&
        (target.info.status !== 'unauthenticated' ||
          !hasAccountStore(home, id, target.config))
      )
        return Object.keys(target.config.models ?? {}).map(
          (model) => `${id}/${model}`,
        )
      return (await inspect(target)).models
    },
    async authenticate(request) {
      const target = await get(request.connectionId)
      if (target.info.method !== request.method)
        throw new ApiError('VALIDATION_ERROR', 'Wrong authentication method.')
      if (target.info.status === 'unavailable') return target.info
      if (
        request.method === 'chatgpt' &&
        target.config.provider === 'chatgpt'
      ) {
        const variant =
          request.variant === undefined ? defaultChatGPTSignIn : request.variant
        if (!isChatGPTSignIn(variant))
          throw new ApiError(
            'VALIDATION_ERROR',
            'Unknown ChatGPT sign-in method.',
          )
        cold.delete(request.connectionId)
        const result = await subscriptions.begin(
          target.info,
          target.config,
          true,
          variant,
        )
        // Older clients reject unknown response fields. The worker keeps its
        // UUID so an explicit request can still reuse and poll this attempt.
        return request.variant === undefined ? withoutAttemptId(result) : result
      }
      if (
        request.method === 'claude' &&
        target.config.provider === 'claude-agent'
      ) {
        const profile =
          request.variant === undefined ? 'isolated' : request.variant
        if (profile !== (target.config.claude_profile ?? 'isolated'))
          throw new ApiError(
            'VALIDATION_ERROR',
            'Claude sign-in method does not match the saved profile.',
          )
        cold.delete(request.connectionId)
        const result = await subscriptions.begin(
          target.info,
          target.config,
          true,
        )
        return request.variant === undefined ? withoutAttemptId(result) : result
      }
      if (request.method !== 'api_key')
        throw new ApiError('VALIDATION_ERROR', 'Wrong authentication method.')
      if ('credential_env' in target.config && target.config.credential_env)
        throw new ApiError(
          'VALIDATION_ERROR',
          'This connection uses an environment credential.',
        )
      if (
        typeof request.apiKey !== 'string' ||
        !request.apiKey.trim() ||
        /[\r\n]/.test(request.apiKey)
      )
        throw new ApiError('VALIDATION_ERROR', 'API key required.')
      return (await inspect(target, request.apiKey.trim())).info
    },
    async reconnect(id, attemptId) {
      const target = await get(id)
      const account = subscription(target.config)
      if (attemptId !== undefined) {
        if (!account || target.info.status === 'unavailable')
          throw staleAuthentication()
        // This path reads the current session only. No queued start or shared
        // cold discovery is needed to answer an exact status request.
        const session = subscriptions.state(target.info, account)
        if (session?.attemptId !== attemptId) throw staleAuthentication()
        if (session.info.status !== 'connecting') delivered.add(session.info)
        return authenticationResult(session, attemptId)
      }
      if (target.info.status === 'unavailable') return target.info
      if (account) {
        const session = subscriptions.state(target.info, account)
        if (
          session &&
          (session.info.status === 'connecting' || !delivered.has(session.info))
        ) {
          if (session.info.status !== 'connecting') delivered.add(session.info)
          return authenticationResult(session)
        }
        cold.delete(id)
        return subscriptions.begin(target.info, account, false)
      }
      return (await inspect(target)).info
    },
    async cancelAuthentication(id, attemptId) {
      const target = await get(id)
      if (attemptId !== undefined) {
        const account = subscription(target.config)
        if (!account || target.info.status === 'unavailable')
          throw staleAuthentication()
        const current = subscriptions.state(target.info, account)
        if (
          current?.attemptId !== attemptId ||
          current.info.status !== 'connecting'
        )
          throw staleAuthentication()
        return subscriptions.cancel(id, {
          info: target.info,
          config: account,
          attemptId,
        })
      }
      cold.delete(id)
      await subscriptions.cancel(id)
    },
    async close() {
      closed = true
      cold.clear()
      await Promise.all([subscriptions.close(), retire()])
    },
  }
}
