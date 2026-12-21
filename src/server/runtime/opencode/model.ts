import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { ConnectionConfig } from '../../../api/settings'
import type { settings } from '../../workspace/settings'
import {
  ModelFailure,
  type ModelInput,
  type ModelReply,
  type ModelSend,
} from '../models/types'
import {
  ConnectionHosts,
  connectionProblem,
  environmentKey,
  integrationId,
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
        'connectionId' | 'modelId' | 'prompt' | 'assistantActions'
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
// One worker owns one connection database. Concurrent turns use separate sessions.
export function runModelWorker() {
  if (!process.send || !process.env.Q3_MODEL_DATABASE)
    throw new ModelFailure('invalid')
  const runtime = inference((request) => fetch(request), process.env.Q3_GATEWAY)
  const host = import('@opencode/sdk').then(async ({ OpenCode }) => {
    const sdk = await OpenCode.create({
      ...runtime.options,
      database: { path: process.env.Q3_MODEL_DATABASE },
    })
    const integrationID = process.env.Q3_ENV_INTEGRATION
    // Activate the SDK adapter in a disposable database. Only the HTTP hook
    // receives the environment credential, separately for each request.
    if (integrationID)
      await sdk.credential.create({
        integrationID,
        value: { type: 'key', key: 'q3-runtime-placeholder' },
        activate: true,
      })
    return sdk
  })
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
      const result = await runtime.send(
        await host,
        message.config,
        {
          ...message.input,
          signal,
          onText: (delta) => post({ id, delta }),
        },
        message.key,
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
      await (await host).close()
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

function worker(database: string, config: ConnectionConfig) {
  const claude = config.provider === 'claude-agent'
  const cli = claude ? Bun.which('claude') : null
  if (claude && !cli) throw new ModelFailure('auth')
  const env = 'credential_env' in config && config.credential_env
  const dir = mkdtempSync(join(tmpdir(), 'q3-inference-'))
  const home = claude ? dirname(resolve(database)) : dir
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  const launch = () =>
    fork(compiled ? '--internal-model' : import.meta.path, [], {
      cwd: dir,
      silent: true,
      execArgv: compiled ? [] : ['--no-install'],
      env: {
        Q3_MODEL_DATABASE: env ? join(dir, 'accounts.db') : resolve(database),
        Q3_ENV_INTEGRATION: env ? integrationId(config) : undefined,
        Q3_GATEWAY:
          config.provider === 'openai-compatible' ? config.base_url : undefined,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: claude ? join(home, '.claude') : undefined,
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
        XDG_STATE_HOME: join(dir, 'state'),
      },
    })
  let child: ReturnType<typeof launch>
  try {
    child = launch()
  } catch (error) {
    cleanup()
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
      cleanup()
      done()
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
      const { connectionId, modelId, prompt, signal, onText } = input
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
            prompt,
            assistantActions: input.assistantActions,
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
): ModelSend & { close(): Promise<void> } {
  const pool = new ConnectionHosts(home, async (path, connection) =>
    worker(path, connection),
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
      return await pool.use(connectionId, connection, (host) =>
        host.send(connection, input),
      )
    } catch (error) {
      throw failure(error, signal)
    }
  }
  return Object.assign(send, { close: () => pool.close() })
}
