import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import type { ConnectionConfig } from '../../../api/settings'
import type { settings } from '../../workspace/settings'
import {
  ModelFailure,
  type ModelInput,
  type ModelReply,
  type ModelSend,
} from '../models/types'
import { type CredentialSource, credentialSource } from './agent-credentials'
import { loginStore } from './agent-login'
import { claudeConfigDir, verifyClaudeProfile } from './claude-profile'
import {
  ConnectionHosts,
  connectionProblem,
  environmentKey,
  removeWorkerDirectory,
  shareRefreshLocks,
} from './hosts'
import { inference } from './inference'

type RequestMessage =
  | { id: string; cancel: true }
  | {
      id: string
      cancel: false
      config: ConnectionConfig
      key?: string
      input: Pick<
        ModelInput,
        | 'connectionId'
        | 'modelId'
        | 'variant'
        | 'prompt'
        | 'promptKind'
        | 'nativeRead'
        | 'nativeWeb'
      >
    }
type Reply = { id: string } & (
  | { delta: string }
  | { result: ModelReply }
  | {
      kind: ModelFailure['kind']
      retryAt?: string
      usage?: Partial<ModelReply>
    }
)

function failure(error: unknown, signal: AbortSignal) {
  if (signal.aborted)
    return new ModelFailure(
      'interrupted',
      undefined,
      error instanceof ModelFailure ? error.usage : undefined,
    )
  return error instanceof ModelFailure ? error : new ModelFailure('invalid')
}

// Load the SDK only after isolating environment, home, config search and cwd.
// One worker serves one connection. Its sessions are one-shot and stay in its
// temporary directory; the connection's database only supplies the login.
export function runModelWorker() {
  if (
    !process.send ||
    !process.env.Q3_MODEL_DATABASE ||
    !process.env.Q3_MODEL_ACCOUNTS
  )
    throw new ModelFailure('invalid')
  const runtime = inference((request) => fetch(request), process.env.Q3_GATEWAY)
  const logins = loginStore(process.env.Q3_MODEL_ACCOUNTS)
  let host: Promise<OpenCode.Interface> | undefined
  function open(source: CredentialSource) {
    host ??= import('@opencode/sdk').then(({ OpenCode }) =>
      OpenCode.create({
        ...runtime.options,
        database: { path: process.env.Q3_MODEL_DATABASE },
        // Let the SDK read what the account offers, and nothing else.
        ...(source.fetch && {
          fetch: async (input, init) =>
            new Request(input, init).method === 'GET' && source.fetch
              ? source.fetch(input, init)
              : new Response(null, { status: 403 }),
        }),
      }),
    )
    return host
  }
  // Concurrent requests must not each store a stand-in.
  let registering: Promise<unknown> = Promise.resolve()
  const controllers = new Map<string, AbortController>()
  const post = (reply: Reply) => {
    if (process.connected) process.send?.(reply)
  }
  process.on('message', async (message: RequestMessage) => {
    const { id } = message
    if (message.cancel) {
      controllers.get(id)?.abort()
      return
    }
    const controller = new AbortController()
    controllers.set(id, controller)
    const signal = controller.signal
    try {
      const source = credentialSource(message, logins)
      if (message.config.provider === 'claude-agent')
        await verifyClaudeProfile(signal)
      const sdk = await open(source)
      const registered = registering.then(() => source.register(sdk, signal))
      registering = registered.catch(() => {})
      await registered
      const result = await runtime.send(
        sdk,
        message.config,
        {
          ...message.input,
          signal,
          onText: (delta) => post({ id, delta }),
        },
        source.current,
      )
      post({ id, result })
    } catch (error) {
      const { kind, retryAt, usage } = failure(error, signal)
      post({ id, kind, retryAt, usage })
    } finally {
      controllers.delete(id)
    }
  })
  process.on('disconnect', async () => {
    for (const controller of controllers.values()) controller.abort()
    try {
      await (await host?.catch(() => undefined))?.close()
      await logins.close()
    } finally {
      process.exit(0)
    }
  })
}

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
if (
  !compiled &&
  import.meta.main &&
  process.send &&
  process.env.Q3_MODEL_DATABASE
)
  runModelWorker()

const workerEntry = compiled ? '--internal-model' : import.meta.path

export function modelWorkerEnvironment(
  database: string,
  config: ConnectionConfig,
  dir: string,
  cli: string | null,
) {
  const claude = config.provider === 'claude-agent'
  const home = claude ? dirname(resolve(database)) : dir
  return {
    Q3_MODEL_DATABASE: join(dir, 'sessions.db'),
    Q3_MODEL_ACCOUNTS: resolve(database),
    Q3_GATEWAY:
      config.provider === 'openai-compatible' ? config.base_url : undefined,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claude
      ? claudeConfigDir(config.claude_profile ?? 'isolated', home)
      : undefined,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TEMP: dir,
    TMP: dir,
    SystemRoot: process.env.SystemRoot,
    TMPDIR: dir,
    PATH: cli
      ? [dirname(cli), '/usr/bin', '/bin'].join(delimiter)
      : '/usr/bin:/bin',
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    XDG_STATE_HOME: join(dir, 'state'),
  }
}

function worker(database: string, config: ConnectionConfig, entry: string) {
  const claude = config.provider === 'claude-agent'
  const cli = claude ? Bun.which('claude') : null
  if (claude && !cli) throw new ModelFailure('auth')
  const env = 'credential_env' in config && config.credential_env
  const dir = mkdtempSync(join(tmpdir(), 'q3-inference-'))
  const cleanup = () => removeWorkerDirectory(dir)
  const launch = () =>
    fork(entry, [], {
      cwd: dir,
      silent: true,
      execArgv: compiled ? [] : ['--no-install'],
      env: modelWorkerEnvironment(database, config, dir, cli),
    })
  let child: ReturnType<typeof launch>
  try {
    // The database is <home>/credentials/opencode/<connection>/accounts.db.
    shareRefreshLocks(
      resolve(dirname(database), '../../..'),
      join(dir, 'state'),
    )
    child = launch()
  } catch (error) {
    void cleanup()
    throw error
  }
  child.stdout?.resume()
  child.stderr?.resume()
  const pending = new Map<string, (reply: Reply) => void>()
  child.on('message', (reply: Reply) => pending.get(reply.id)?.(reply))
  child.on('error', () => child.kill())
  const closed = new Promise<void>((done) =>
    child.once('close', () => {
      for (const [id, finish] of pending) finish({ id, kind: 'interrupted' })
      void cleanup().then(done)
    }),
  )
  return {
    async close() {
      if (child.connected) child.disconnect()
      const deadline = setTimeout(() => child.kill('SIGKILL'), 5000)
      try {
        await closed
      } finally {
        clearTimeout(deadline)
      }
    },
    send(config: ConnectionConfig, input: ModelInput) {
      const {
        connectionId,
        modelId,
        variant,
        prompt,
        promptKind,
        nativeRead,
        nativeWeb,
        signal,
        onText,
      } = input
      const key = environmentKey(config)
      if (env && !key) throw new ModelFailure('auth')
      return new Promise<ModelReply>((accept, reject) => {
        signal.throwIfAborted()
        const id = randomUUID()
        const abort = () => {
          if (child.connected) child.send({ id, cancel: true })
        }
        function finish(reply: Reply) {
          if ('delta' in reply) {
            if (!signal.aborted)
              try {
                onText(reply.delta)
              } catch {
                abort()
              }
            return
          }
          pending.delete(id)
          signal.removeEventListener('abort', abort)
          if (signal.aborted && 'result' in reply)
            reject(
              new ModelFailure('interrupted', undefined, {
                charge: reply.result.charge,
                tokens: reply.result.tokens,
                rates: reply.result.rates,
                subscription: reply.result.subscription,
              }),
            )
          else if ('result' in reply) accept(reply.result)
          else reject(new ModelFailure(reply.kind, reply.retryAt, reply.usage))
        }
        if (!child.connected) return finish({ id, kind: 'interrupted' })
        pending.set(id, finish)
        signal.addEventListener('abort', abort, { once: true })
        const message: RequestMessage = {
          id,
          cancel: false,
          config,
          key,
          input: {
            connectionId,
            modelId,
            variant,
            prompt,
            promptKind,
            nativeRead,
            nativeWeb,
          },
        }
        child.send(message, (error) => {
          if (error) finish({ id, kind: 'interrupted' })
        })
      })
    },
  }
}

export function modelSender(
  home: string,
  config: ReturnType<typeof settings>,
  entry = workerEntry,
): ModelSend & { close(): Promise<void> } {
  const pool = new ConnectionHosts(home, async (path, connection) =>
    worker(path, connection, entry),
  )
  const send: ModelSend = async (input) => {
    const { connectionId, modelId, signal } = input
    try {
      signal.throwIfAborted()
      const view = await config.get('user', { signal })
      if (
        view.layer !== 'user' ||
        !Object.hasOwn(view.connections, connectionId)
      )
        throw new ModelFailure('auth')
      const connection = view.connections[connectionId]
      if (!connection || !modelId.trim() || connectionProblem(connection))
        throw new ModelFailure('invalid')
      if (
        'credential_env' in connection &&
        connection.credential_env &&
        !environmentKey(connection)
      )
        throw new ModelFailure('auth')
      return await pool.use(connectionId, connection, async (host) => {
        try {
          return await host.send(connection, input)
        } catch (error) {
          if (
            connection.provider === 'claude-agent' &&
            error instanceof ModelFailure &&
            error.kind === 'auth'
          )
            pool.discard(connectionId, connection, host)
          throw error
        }
      })
    } catch (error) {
      throw failure(error, signal)
    }
  }
  return Object.assign(send, { close: () => pool.close() })
}
