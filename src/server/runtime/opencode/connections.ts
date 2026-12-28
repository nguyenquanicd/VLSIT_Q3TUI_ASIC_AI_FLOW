import { fork } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { OpenCode } from '@opencode/sdk'
import { isAssistantModelRef, isReasoningVariant } from '../../../api/assistant'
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
  allowsReasoning,
  modelSnapshot,
  type ReasoningCatalog,
} from './reasoning'
import {
  authenticationResult,
  staleAuthentication,
  subscriptionSessions,
} from './subscription-worker'
import { defaultChatGPTSignIn, isChatGPTSignIn } from './subscriptions'

type Accounts = Pick<
  ConnectionApi,
  'list' | 'listModels' | 'authenticate' | 'reconnect' | 'cancelAuthentication'
> & {
  cachedModels(id: string, options?: RequestOptions): Promise<string[]>
  reasoningVariants(model: string, options?: RequestOptions): Promise<string[]>
  withdrawReasoning(key: string, modelId: string, variant: string): void
  close(): Promise<void>
}
type CatalogCache = {
  read(key: string): ReasoningCatalog | undefined
  write(key: string, entries: ReasoningCatalog): void
}
type Query = {
  id: string
  config: ConnectionConfig
  key?: string
  environmentCatalog?: true
}
type Snapshot = {
  stored: boolean
  models: string[]
  reasoning: ReasoningCatalog
}
const emptySnapshot = (stored: boolean): Snapshot => ({
  stored,
  models: [],
  reasoning: [],
})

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

/** Cancel just this waiter; other callers may still need the shared result. */
async function waitFor<T>(pending: Promise<T>, signal?: AbortSignal) {
  if (!signal) return pending
  const aborted = Promise.withResolvers<never>()
  const abort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([pending, aborted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// SDK migrations can import global auth.json. Isolate the entire runtime before
// importing the SDK, including its environment, config search and working directory.
async function start(home: string) {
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
    await cleanup()
    throw unavailable()
  }
  child.stdout?.resume()
  child.stderr?.resume()
  let usable = true
  const kill = () => {
    usable = false
    child.kill('SIGKILL')
  }
  const exited = new Promise<void>((done) =>
    child.once('close', () => {
      usable = false
      void cleanup().then(done)
    }),
  )
  child.on('error', kill)
  let closing: Promise<void> | undefined
  return {
    get alive() {
      return usable && child.connected
    },
    run(query: Query, signal?: AbortSignal) {
      return new Promise<Snapshot>((accept, reject) => {
        if (!usable || !child.connected) return reject(unavailable())
        signal?.throwIfAborted()
        const timer = setTimeout(failed, 60000)
        let active = true
        function detach() {
          active = false
          clearTimeout(timer)
          child.off('message', finish)
          child.off('close', ended)
          signal?.removeEventListener('abort', abort)
        }
        function ended() {
          detach()
          reject(unavailable())
        }
        function failed() {
          ended()
          kill()
        }
        function finish(value: Snapshot | null) {
          if (!value) return failed()
          detach()
          accept(value)
        }
        function abort() {
          detach()
          reject(signal?.reason)
          // The only running operation is a read. Never reuse its IPC reply
          // channel or let a successor open this database before it closes.
          kill()
        }
        child.once('message', finish)
        child.once('close', ended)
        signal?.addEventListener('abort', abort, { once: true })
        try {
          child.send(query, (err) => {
            if (err && active) failed()
          })
        } catch {
          failed()
        }
      })
    },
    close() {
      closing ??= (async () => {
        const deadline = setTimeout(kill, 5000)
        try {
          if (usable && child.connected) {
            usable = false
            child.disconnect()
          }
          await exited
        } finally {
          clearTimeout(deadline)
        }
      })()
      return closing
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
  const options = {
    models: { fetch: false, snapshot: true },
    config: { project: false, claude: false },
    fetch: async () => new Response(null, { status: 403 }),
    log: { emit: () => {} },
  } satisfies OpenCode.CreateOptions
  const hosts = embeddedHosts(process.env.Q3_ACCOUNTS_HOME, options)
  async function snapshot(host: OpenCode.Interface, providerID: string) {
    // Catalog and provider plugins register asynchronously after create().
    for (let i = 0; i < 100; i++) {
      const catalog = modelSnapshot((await host.model.list()).data, providerID)
      if (catalog.models.length) return { stored: true, ...catalog }
      await Bun.sleep(100)
    }
    return emptySnapshot(true)
  }
  async function run({ id, config, key, environmentCatalog }: Query) {
    const integrationID = integrationId(config)
    if (environmentCatalog) {
      const { OpenCode } = await import('@opencode/sdk')
      const host = await OpenCode.create({
        ...options,
        database: { path: ':memory:' },
      })
      try {
        // Only enable the provider in memory. No user key crosses this path.
        const active = await host.credential.create({
          integrationID,
          value: { type: 'key', key: 'q3-runtime-placeholder' },
          activate: true,
        })
        return active.active
          ? await snapshot(host, integrationID)
          : emptySnapshot(false)
      } finally {
        await host.close()
      }
    }
    return hosts.use(id, config, async (host) => {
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
      return stored && config.provider !== 'openai-compatible'
        ? snapshot(host, integrationID)
        : emptySnapshot(stored)
    })
  }
  process.on('message', (input: Query) => {
    void run(input).then(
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
  cache?: CatalogCache,
): Accounts {
  // A polling client must receive the completed login once before a new probe starts.
  const delivered = new WeakSet<ConnectionInfo>()
  const subscriptions = subscriptionSessions(home, (info) => {
    if ((!settled && !cache && !withdrawn.size) || closed) return
    const observed = catalogVersion
    // A saved connection can be removed or replaced while the browser is open.
    void get(info.id).then(
      (current) => {
        const config = subscription(current.config)
        const session = config && subscriptions.state(info, config)
        if (closed || !config || session?.info !== info) return
        if (info.status === 'connected')
          remember(info.id, config, session.reasoning, observed)
        settled?.(info)
      },
      () => {
        /* Removed or no longer readable. */
      },
    )
  })
  let closed = false
  let closing: Promise<void> | undefined
  type Runtime = {
    worker?: Awaited<ReturnType<typeof start>>
    tail: Promise<void>
    users: number
    idle?: ReturnType<typeof setTimeout>
  }
  const runtimes = new Map<string, Runtime>()
  async function retire(runtime: Runtime) {
    await runtime.worker?.close()
    runtime.worker = undefined
  }
  async function query(input: Query, options?: RequestOptions) {
    check()
    // A read may be abandoned; a credential replacement must finish in order.
    const signal = input.key === undefined ? options?.signal : undefined
    signal?.throwIfAborted()
    const key = connectionKey(input.id, input.config)
    let runtime = runtimes.get(key)
    if (!runtime) {
      runtime = { users: 0, tail: Promise.resolve() }
      runtimes.set(key, runtime)
    }
    const slot = runtime
    clearTimeout(slot.idle)
    slot.users++
    const request = slot.tail.then(async () => {
      signal?.throwIfAborted()
      if (slot.worker && !slot.worker.alive) await retire(slot)
      signal?.throwIfAborted()
      slot.worker ??= await start(home)
      return slot.worker.run(input, signal)
    })
    slot.tail = request.then(
      () => {},
      () => {},
    )
    try {
      return await waitFor(request, signal)
    } finally {
      if (--slot.users === 0 && !closed) {
        slot.idle = setTimeout(() => {
          slot.tail = slot.tail.then(async () => {
            await retire(slot)
            if (!slot.users && runtimes.get(key) === slot) runtimes.delete(key)
          })
        }, idleMs)
        slot.idle.unref()
      }
    }
  }
  const known = new Map<string, ConnectionInfo>()
  // Keep an older session snapshot from re-offering a withdrawn variant.
  // A fresh, nonempty discovery for that fingerprint supersedes this filter.
  const withdrawn = new Map<
    string,
    { version: number; models: Map<string, Set<string>> }
  >()
  let catalogVersion = 0
  const cold = new Map<
    string,
    {
      config: ConnectionConfig
      ready?: {
        info: ConnectionInfo
        models: string[]
        reasoning: ReasoningCatalog
      }
      pending?: Promise<void>
    }
  >()
  function check() {
    if (closed) throw unavailable()
  }
  async function saved(options?: RequestOptions) {
    check()
    options?.signal?.throwIfAborted()
    const view = await waitFor(settings.get('user', options), options?.signal)
    check()
    options?.signal?.throwIfAborted()
    if (view.layer !== 'user') throw unavailable()
    return view.connections
  }
  function catalogFor(
    id: string,
    config: ConnectionConfig,
    entries: ReasoningCatalog,
  ): ReasoningCatalog {
    const reasoning = allowsReasoning(config)
    const key = connectionKey(id, config)
    return entries
      .filter(([model]) => isAssistantModelRef(`${id}/${model}`))
      .map(([model, variants]) => [
        model,
        reasoning ? available(key, model, variants) : [],
      ])
  }
  function available(key: string, modelId: string, variants: string[]) {
    const hidden = withdrawn.get(key)?.models.get(modelId)
    return [
      ...new Set(
        variants.filter((v) => isReasoningVariant(v) && !hidden?.has(v)),
      ),
    ]
  }
  function cached(id: string, config: ConnectionConfig) {
    if (connectionProblem(config)) return
    const entries = cache?.read(connectionKey(id, config))
    return entries ? catalogFor(id, config, entries) : undefined
  }
  function remember(
    id: string,
    config: ConnectionConfig,
    entries: ReasoningCatalog,
    observed: number,
  ) {
    if (!entries.length) return
    const key = connectionKey(id, config)
    if ((withdrawn.get(key)?.version ?? 0) <= observed) withdrawn.delete(key)
    if (!cache) return
    const snapshot = catalogFor(id, config, entries)
    if (!snapshot.length) return
    try {
      cache.write(key, snapshot)
    } catch {
      // An advisory snapshot must not turn completed authentication into a failure.
    }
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
    const observed = catalogVersion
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
          reasoning: result?.stored ? result.reasoning : [],
        }
        if (result?.stored) remember(id, config, result.reasoning, observed)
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
    options?: RequestOptions,
  ) {
    const models = new Set(Object.keys(config.models ?? {}))
    const account = subscription(config)
    if (account) {
      const session = subscriptions.state(info, account)
      const local =
        info.provider === 'chatgpt' ? discovered(id, config) : undefined
      const current = session?.models ?? local?.ready?.models
      for (const model of current ?? []) models.add(model)
      if (!current?.length)
        for (const [model] of cached(id, config) ?? []) models.add(model)
    } else if (
      info.status !== 'unavailable' &&
      !('credential_env' in config && config.credential_env)
    ) {
      check()
      const observed = catalogVersion
      const result = await query({ id, config, key }, options)
      // Settings can change while the SDK stores a key or discovers models.
      options?.signal?.throwIfAborted()
      const current = await get(id, options)
      if (
        connectionKey(id, current.config) !== connectionKey(id, config) ||
        current.info.status === 'unavailable'
      )
        throw new ApiError(
          'CONFLICT',
          'Connection changed. Refresh and try again.',
        )
      for (const model of result.models) models.add(model)
      if (!result.models.length)
        for (const [model] of cached(id, config) ?? []) models.add(model)
      if (result.stored) {
        remember(id, config, result.reasoning, observed)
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
  async function environmentCatalog(
    id: string,
    config: ConnectionConfig,
    options?: RequestOptions,
  ) {
    if (!environmentKey(config)) return
    const expected = structuredClone(config)
    const observed = catalogVersion
    const result = await query(
      { id, config, environmentCatalog: true },
      options,
    )
    options?.signal?.throwIfAborted()
    const latest = await saved(options)
    options?.signal?.throwIfAborted()
    if (!isDeepStrictEqual(latest[id], expected) || !environmentKey(config))
      throw new ApiError(
        'CONFLICT',
        'Connection changed. Refresh and try again.',
      )
    if (result.stored) remember(id, config, result.reasoning, observed)
    return result.reasoning
  }
  return {
    async list(options) {
      const configs = await saved(options)
      return Object.entries(configs).map(([id, config]) => describe(id, config))
    },
    async listModels(id, options) {
      options?.signal?.throwIfAborted()
      let target = await get(id, options)
      if (
        target.config.provider === 'chatgpt' &&
        target.info.status !== 'unavailable'
      ) {
        const pending = discover(target)
        if (pending) {
          const expected = structuredClone(target.config)
          await waitFor(pending, options?.signal)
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
      if (
        target.info.status !== 'unavailable' &&
        'credential_env' in target.config &&
        target.config.credential_env
      ) {
        const entries = await environmentCatalog(id, target.config, options)
        return [
          ...new Set([
            ...Object.keys(target.config.models ?? {}),
            ...(entries?.length
              ? entries
              : (cached(id, target.config) ?? [])
            ).map(([model]) => model),
          ]),
        ].map((model) => `${id}/${model}`)
      }
      return (await inspect(target, undefined, options)).models
    },
    async cachedModels(id, options) {
      options?.signal?.throwIfAborted()
      const configs = await saved(options)
      options?.signal?.throwIfAborted()
      const config = Object.hasOwn(configs, id) ? configs[id] : undefined
      if (!config) throw new ApiError('NOT_FOUND', 'Connection not found.')
      if (connectionProblem(config)) return []
      return (cached(id, config) ?? []).map(([model]) => `${id}/${model}`)
    },
    async reasoningVariants(model, options) {
      options?.signal?.throwIfAborted()
      if (!isAssistantModelRef(model)) return []
      const slash = model.indexOf('/')
      const id = model.slice(0, slash)
      const modelId = model.slice(slash + 1)
      const configs = await saved(options)
      options?.signal?.throwIfAborted()
      const config = Object.hasOwn(configs, id) ? configs[id] : undefined
      if (!config || connectionProblem(config) || !allowsReasoning(config))
        return []
      const account = subscription(config)
      let catalog: ReasoningCatalog | undefined
      if (account) {
        // Use only an already discovered catalog. This read must not start an
        // OAuth attempt, run Claude, or inspect its profile.
        const session = subscriptions.state(describe(id, config), account)
        if (session) {
          if (session.info.status === 'connected') catalog = session.reasoning
        } else if (config.provider === 'chatgpt') {
          catalog = discovered(id, config)?.ready?.reasoning
        }
      } else {
        const snapshot = cached(id, config)
        const environment = 'credential_env' in config && config.credential_env
        if (snapshot?.length) catalog = snapshot
        else if (environment) {
          catalog = await environmentCatalog(id, config, options)
        } else if (hasAccountStore(home, id, config)) {
          const expected = structuredClone(config)
          const observed = catalogVersion
          const result = await query({ id, config }, options)
          options?.signal?.throwIfAborted()
          const latest = await saved(options)
          options?.signal?.throwIfAborted()
          if (!isDeepStrictEqual(latest[id], expected)) return []
          if (result.stored) remember(id, config, result.reasoning, observed)
          catalog = result.reasoning
        }
      }
      if (!catalog?.length) catalog = cached(id, config)
      return available(
        connectionKey(id, config),
        modelId,
        catalog?.find(([name]) => name === modelId)?.[1] ?? [],
      )
    },
    withdrawReasoning(key, modelId, variant) {
      if (
        closed ||
        !/^[a-f0-9]{64}$/.test(key) ||
        !isAssistantModelRef(`connection/${modelId}`) ||
        !isReasoningVariant(variant)
      )
        return
      const current = withdrawn.get(key)
      const models = current?.models ?? new Map<string, Set<string>>()
      withdrawn.set(key, { version: ++catalogVersion, models })
      const variants = models.get(modelId) ?? new Set<string>()
      variants.add(variant)
      models.set(modelId, variants)
      try {
        const entries = cache?.read(key)
        if (
          entries?.some(
            ([model, ids]) => model === modelId && ids.includes(variant),
          )
        )
          cache?.write(
            key,
            entries.map(([model, ids]) => [
              model,
              model === modelId ? ids.filter((id) => id !== variant) : ids,
            ]),
          )
      } catch {
        // Dispatch has already chosen Default; cache I/O must not interrupt it.
      }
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
    close() {
      if (closing) return closing
      closed = true
      cold.clear()
      withdrawn.clear()
      const stopping = [...runtimes.values()].map((slot) => {
        clearTimeout(slot.idle)
        return slot.tail.then(() => retire(slot))
      })
      closing = Promise.all([subscriptions.close(), ...stopping]).then(() => {
        runtimes.clear()
      })
      return closing
    },
  }
}
