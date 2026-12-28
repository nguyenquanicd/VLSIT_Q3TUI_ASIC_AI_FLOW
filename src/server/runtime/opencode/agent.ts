import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import type { ConnectionConfig } from '../../../api/settings'
import {
  type Agent,
  AgentFailure,
  type AgentHandle,
  type AgentHost,
  type AgentTurn,
} from '../../assistant/agent'
import type { settings } from '../../workspace/settings'
import { prepareSessionDatabase, sessionDatabase } from './agent-database'
import { killTree } from './agent-processes'
import {
  isWorkerMessage,
  type ParentMessage,
  type TurnSetup,
  type WorkerMessage,
} from './agent-protocol'
import { claudeConfigDir } from './claude-profile'
import {
  ConnectionHosts,
  connectionKey,
  connectionProblem,
  environmentKey,
  removeWorkerDirectory,
  shareRefreshLocks,
} from './hosts'

const crashed = 'Assistant worker stopped unexpectedly.'
const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
export const agentEntry = join(import.meta.dir, 'agent-worker.ts')

type Listener = (message: WorkerMessage | null) => void

/**
 * The only part of a worker's directory that the model may change without
 * asking. Its siblings hold SDK state and the link to the credential locks.
 */
const scratchDirectory = (temporary: string) => join(temporary, 'scratch')

export function workerEnvironment(
  accounts: string,
  config: ConnectionConfig,
  temporary: string,
  cli: string | null,
  root: string,
): Record<string, string | undefined> {
  const connection = dirname(resolve(accounts))
  const claude = config.provider === 'claude-agent'
  const home = claude ? connection : temporary
  const scratch = scratchDirectory(temporary)
  return {
    // Sessions belong to the project; the connection keeps only the login.
    Q3_AGENT_DATABASE: sessionDatabase(root, basename(connection)),
    Q3_AGENT_ACCOUNTS: resolve(accounts),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claude
      ? claudeConfigDir(config.claude_profile ?? 'isolated', home)
      : undefined,
    APPDATA: temporary,
    LOCALAPPDATA: temporary,
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
    SystemRoot: process.env.SystemRoot,
    SHELL: process.env.SHELL,
    LANG: process.env.LANG,
    PATH: [
      ...(cli ? [dirname(cli)] : []),
      claude ? '/usr/bin:/bin' : (process.env.PATH ?? '/usr/bin:/bin'),
    ].join(delimiter),
    XDG_CONFIG_HOME: join(temporary, 'config'),
    XDG_DATA_HOME: join(temporary, 'data'),
    XDG_CACHE_HOME: join(temporary, 'cache'),
    // A cache nobody reuses, and hundreds of files to remove with the worker.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    XDG_STATE_HOME: join(temporary, 'state'),
  }
}

/** The user's environment, without credentials and worker internals. */
export function shellEnvironment(
  source: Record<string, string | undefined>,
  connections: Record<string, ConnectionConfig>,
): Record<string, string> {
  const hidden = new Set<string>()
  for (const connection of Object.values(connections))
    if ('credential_env' in connection && connection.credential_env)
      hidden.add(connection.credential_env)
  const env = Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !hidden.has(entry[0]) &&
        !/^(?:Q3_|CLAUDE_|ANTHROPIC_|OPENCODE_CLAUDE_)/i.test(entry[0]),
    ),
  )
  env.HOME ??= homedir()
  return env
}

export function startWorker(
  accounts: string,
  config: ConnectionConfig,
  root: string,
  entry = compiled ? '--internal-agent' : agentEntry,
) {
  const claude = config.provider === 'claude-agent'
  const cli = claude ? Bun.which('claude') : null
  if (claude && !cli) throw new AgentFailure('auth')
  const dir = mkdtempSync(join(tmpdir(), 'q3-agent-'))
  const cleanup = () => removeWorkerDirectory(dir)
  const listeners = new Map<string, Listener>()
  let alive = true
  const launch = () =>
    fork(entry, [], {
      cwd: dir,
      silent: true,
      execArgv: compiled ? [] : ['--no-install'],
      env: workerEnvironment(accounts, config, dir, cli, root),
    })
  let child: ReturnType<typeof launch>
  let scratch: string
  try {
    mkdirSync(scratchDirectory(dir), { mode: 0o700 })
    // The policy compares real paths.
    scratch = realpathSync(scratchDirectory(dir))
    shareRefreshLocks(
      resolve(dirname(accounts), '../../..'),
      join(dir, 'state'),
    )
    child = launch()
  } catch (error) {
    void cleanup()
    throw error
  }
  child.stdout?.resume()
  child.stderr?.resume()
  /** For a worker that no longer answers, with everything it started. */
  const kill = () => {
    alive = false
    if (child.pid && child.exitCode === null && child.signalCode === null)
      killTree(child.pid, dir)
  }
  child.on('message', (message: unknown) => {
    // A worker that breaks the protocol cannot be trusted with the turn.
    if (!isWorkerMessage(message)) return kill()
    listeners.get(message.id)?.(message)
  })
  const lost = () => {
    alive = false
    for (const listener of listeners.values()) listener(null)
    listeners.clear()
  }
  const closed = new Promise<void>((done) => {
    child.once('close', () => {
      lost()
      void cleanup().then(done)
    })
  })
  child.on('error', () => {
    lost()
    child.kill()
  })
  return {
    listeners,
    scratch,
    get alive() {
      return alive && child.connected
    },
    send(message: ParentMessage) {
      if (child.connected) child.send(message, () => {})
    },
    kill,
    async close() {
      if (child.connected) child.disconnect()
      const deadline = setTimeout(kill, 5000)
      try {
        await closed
      } finally {
        clearTimeout(deadline)
      }
    },
  }
}
type Worker = ReturnType<typeof startWorker>

/** Run one turn on a worker. Resolves when the SDK session is idle. */
function drive(
  worker: Worker,
  setup: TurnSetup,
  signal: AbortSignal,
  host: AgentHost,
  steering: (send: (text: string) => Promise<boolean>) => void,
  withdraw?: () => void,
) {
  const id = randomUUID()
  const steers = new Map<number, (ok: boolean) => void>()
  let seq = 0
  let reasoningReset = false
  return new Promise<void>((resolve, reject) => {
    let broken: unknown
    function finish(error?: unknown) {
      clearTimeout(deadline)
      worker.listeners.delete(id)
      signal.removeEventListener('abort', abort)
      for (const settle of steers.values()) settle(false)
      steers.clear()
      if (signal.aborted) reject(signal.reason)
      else if (error !== undefined) reject(error)
      else resolve()
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    // A worker that does not confirm Stop is ended, so that nothing it started
    // continues and its lock is freed. Other turns on it fail and can be retried.
    const abort = () => {
      worker.send({ type: 'abort', id })
      deadline ??= setTimeout(() => {
        worker.kill()
        finish(broken)
      }, 5000)
      deadline.unref()
    }
    async function answer(
      message: Extract<WorkerMessage, { type: 'call' }>,
    ): Promise<unknown> {
      switch (message.method) {
        case 'beforeCall':
          return host.beforeCall(message.data)
        case 'evaluate':
          return host.evaluate(message.data.request, message.data.callId)
        case 'permission':
          return host.permission(message.data)
        case 'execute': {
          const { name, callId, input } = message.data
          return host.execute(name, callId, input, signal)
        }
      }
    }
    function receive(message: WorkerMessage | null) {
      if (!message)
        return finish(new AgentFailure('interrupted', { reason: crashed }))
      try {
        if (message.type === 'event') {
          if (signal.aborted) return
          if (message.name === 'session') host.session(message.data)
          else if (message.name === 'delivered') host.delivered()
          else if (message.name === 'reasoningReset') {
            if (reasoningReset || setup.variant === undefined) return
            reasoningReset = true
            try {
              withdraw?.()
            } catch {
              // A cache write cannot prevent the worker from using Default.
            }
            host.reasoningReset?.()
          } else if (message.name === 'text') host.text(message.data)
          else if (message.name === 'usage')
            host.usage(message.data.kind, message.data.usage)
          else if (message.name === 'toolStart') host.toolStart(message.data)
          else host.toolEnd(message.data)
        } else if (message.type === 'call')
          void answer(message).then(
            (value) =>
              worker.send({ type: 'result', id, seq: message.seq, value }),
            (error) =>
              worker.send({
                type: 'result',
                id,
                seq: message.seq,
                error: error instanceof Error ? error.message : 'Unavailable.',
              }),
          )
        else if (message.type === 'steered') {
          steers.get(message.seq)?.(message.ok)
          steers.delete(message.seq)
        } else if (message.type === 'done') finish(broken)
        else
          finish(
            broken ??
              new AgentFailure(message.kind, {
                retryAt: message.retryAt,
                reason: message.reason,
              }),
          )
      } catch (error) {
        broken = error
        abort()
      }
    }
    if (!worker.alive)
      return reject(new AgentFailure('interrupted', { reason: crashed }))
    // Before the turn starts, so that no tool call is evaluated without it.
    host.scratch(worker.scratch)
    worker.listeners.set(id, receive)
    signal.addEventListener('abort', abort, { once: true })
    worker.send({ type: 'turn', id, turn: setup })
    steering((text) => {
      if (!worker.listeners.has(id) || signal.aborted)
        return Promise.resolve(false)
      return new Promise<boolean>((accept) => {
        steers.set(++seq, accept)
        worker.send({ type: 'steer', id, seq, text })
      })
    })
  })
}

export function agentRuntime(
  home: string,
  root: string,
  config: ReturnType<typeof settings>,
  entry?: string,
  withdrawReasoning?: (key: string, modelId: string, variant: string) => void,
): Agent & { close(): Promise<void> } {
  const pool = new ConnectionHosts<Worker>(
    home,
    async (accounts, connection) => {
      await prepareSessionDatabase(
        sessionDatabase(root, basename(dirname(accounts))),
      )
      return startWorker(accounts, connection, root, entry)
    },
  )
  async function run(
    turn: AgentTurn,
    host: AgentHost,
    steering: (send: (text: string) => Promise<boolean>) => void,
  ) {
    const { signal, ...rest } = turn
    const { variant, modelId, connectionId } = rest
    signal.throwIfAborted()
    const view = await config.get('user', { signal })
    if (
      view.layer !== 'user' ||
      !Object.hasOwn(view.connections, turn.connectionId)
    )
      throw new AgentFailure('auth')
    const connection = view.connections[turn.connectionId]
    if (!connection || !turn.modelId.trim() || connectionProblem(connection))
      throw new AgentFailure('invalid')
    const key = environmentKey(connection)
    if ('credential_env' in connection && connection.credential_env && !key)
      throw new AgentFailure('auth')
    await pool.use(turn.connectionId, connection, async (worker) => {
      try {
        await drive(
          worker,
          {
            ...rest,
            config: connection,
            ...(key && { key }),
            root,
            shellEnv: shellEnvironment(process.env, view.connections),
          },
          signal,
          host,
          steering,
          variant === undefined || !withdrawReasoning
            ? undefined
            : () =>
                withdrawReasoning(
                  connectionKey(connectionId, connection),
                  modelId,
                  variant,
                ),
        )
      } catch (error) {
        // The next attempt reloads a changed login in a new worker.
        if (error instanceof AgentFailure && error.kind === 'auth')
          pool.discard(turn.connectionId, connection, worker)
        throw error
      } finally {
        if (!worker.alive) pool.discard(turn.connectionId, connection, worker)
      }
    })
  }
  return {
    start(turn, host): AgentHandle {
      let deliver: ((text: string) => Promise<boolean>) | undefined
      const done = run(turn, host, (send) => {
        deliver = send
      })
      return {
        steer: (text) => deliver?.(text) ?? Promise.resolve(false),
        done,
      }
    },
    close: () => pool.close(),
  }
}
