import { resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import type { ToolCall } from '../../../api/tools'
import { type CallOwner, register } from './recovery'

type Metrics = Pick<
  ToolCall,
  'cpuCores' | 'ramBytes' | 'readBytesPerSecond' | 'writeBytesPerSecond'
>

export class UnresolvedTermination extends ApiError {
  constructor() {
    super('UNAVAILABLE', 'Cannot confirm tool process termination.')
  }
}
export interface ProcessInput {
  owner?: CallOwner
  argv: string[]
  cwd: string
  env: Record<string, string>
  signal: AbortSignal
  output: (bytes: Uint8Array) => void
  sample?: (metrics: Metrics) => void
}

interface ProcessOutcome {
  exitCode: number | null
  interrupted: boolean
}

function validString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0')
}

function startSupervisor() {
  try {
    const command = Bun.main.startsWith('/$bunfs/')
      ? [process.execPath, '--internal-supervise']
      : [process.execPath, `${import.meta.dir}/supervisor.ts`]
    return Bun.spawn(command, {
      cwd: '/',
      env: { LANG: 'C.UTF-8' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch {
    throw new ApiError(
      'UNAVAILABLE',
      'Cannot start the tool supervisor. Check process permissions.',
    )
  }
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  consume: (bytes: Uint8Array) => void,
  fail: () => void,
  abort?: AbortSignal,
) {
  const reader = stream.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  abort?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      try {
        consume(value)
      } catch {
        fail()
      }
    }
  } catch {
    fail()
  } finally {
    abort?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function outcome(status: string): ProcessOutcome {
  switch (status) {
    case 'interrupted':
      return { exitCode: null, interrupted: true }
    case 'missing':
      throw new ApiError(
        'NOT_FOUND',
        'Tool executable or working directory not found.',
      )
    case 'denied':
      throw new ApiError(
        'PERMISSION_DENIED',
        'Cannot access the tool executable or working directory.',
      )
    case 'launch':
      throw new ApiError('UNAVAILABLE', 'Cannot launch the tool process.')
    case 'signal':
      return { exitCode: null, interrupted: false }
    default:
      if (/^\d+$/.test(status))
        return { exitCode: Number(status), interrupted: false }
      throw new ApiError(
        'UNAVAILABLE',
        'Tool supervision requires Bun FFI, Linux glibc, child subreaping and procfs.',
      )
  }
}

export async function runProcess({
  owner,
  argv,
  cwd,
  env,
  signal,
  output,
  sample,
}: ProcessInput): Promise<ProcessOutcome> {
  if (signal.aborted) return { exitCode: null, interrupted: true }
  if (
    !Array.isArray(argv) ||
    !argv[0] ||
    !argv.every(validString) ||
    !validString(cwd) ||
    !cwd ||
    !env ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    !Object.entries(env).every(
      ([key, value]) =>
        key && validString(key) && !key.includes('=') && validString(value),
    )
  )
    throw new ApiError(
      'VALIDATION_ERROR',
      'Invalid tool command, working directory or environment.',
    )
  if (process.platform !== 'linux')
    throw new ApiError(
      'UNAVAILABLE',
      'Tool supervision requires Linux or WSL 2.',
    )

  // Keep the configured environment out of the supervisor's loader and command line.
  const child = startSupervisor()
  let closed = false
  const stop = () => {
    if (closed) return
    closed = true
    child.stdin.end()
  }
  signal.addEventListener('abort', stop, { once: true })
  let outputFailed = false
  const fail = () => {
    outputFailed = true
    stop()
  }
  const lost = new AbortController()
  const logs = drain(
    child.stdout,
    (bytes) => {
      if (!outputFailed) output(bytes)
    },
    fail,
    lost.signal,
  )
  // The supervisor emits one ASCII JSON line per sample and a final status
  // without a newline. The tool cannot write to this control stream.
  let report = ''
  const decoder = new TextDecoder()
  const status = drain(
    child.stderr,
    (bytes) => {
      const lines = (report + decoder.decode(bytes, { stream: true })).split(
        '\n',
      )
      report = lines.pop() ?? ''
      for (const line of lines) {
        if (!outputFailed && line.startsWith('{')) sample?.(JSON.parse(line))
      }
    },
    fail,
    lost.signal,
  )
  try {
    const identity = owner && register(owner, child.pid)
    const request = `${JSON.stringify({ argv, cwd: resolve(cwd), env, sample: !!sample, identity })}\n`
    child.stdin.write(request)
    await child.stdin.flush()
  } catch {
    fail()
  }
  // Output EOF can precede process exit. Keep the lifetime pipe and abort
  // handler active until the supervisor has finished reaping the tree.
  const [exit] = await Promise.all([
    child.exited.then((code) => {
      // A surviving writer may keep stdout open after a supervisor crash.
      if (code !== 0) lost.abort()
      return code
    }),
    logs,
    status,
  ]).finally(() => {
    signal.removeEventListener('abort', stop)
    stop()
  })
  if (exit !== 0) throw new UnresolvedTermination()
  if (outputFailed && !signal.aborted)
    throw new ApiError('UNAVAILABLE', 'Cannot stream tool output.')
  return outcome(report)
}
