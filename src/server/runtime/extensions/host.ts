import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import { isToolDiagnostic } from '../../../api/tools'
import type { ResolvedStep } from '../../../api/workflow'
import type { AddonSource } from './source'

export type AddonRequest =
  | { kind: 'inspect' }
  | { kind: 'parser'; name: string; callId: string; logPath: string }
  | { kind: 'check'; name: string; inputs: ResolvedStep['parameters'] }
  | { kind: 'runner'; context: Record<string, unknown> }

const readers = ['artifacts.files', 'artifacts.text', 'artifacts.json']
const methods = {
  inspect: [],
  parser: [],
  check: [...readers, 'tool'],
  runner: [
    ...readers,
    'artifacts.write',
    'artifacts.remove',
    'task',
    'log',
    'checkpoint.load',
    'checkpoint.save',
    'ticket.ask',
    'ticket.create',
    'ticket.proposeRepair',
  ],
} satisfies Record<AddonRequest['kind'], string[]>

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 65536
}

function validResult(kind: AddonRequest['kind'], value: unknown) {
  if (kind === 'runner') return value === undefined
  if (kind === 'parser')
    return Array.isArray(value) && value.every(isToolDiagnostic)
  if (!object(value)) return false
  if (kind === 'inspect')
    return (
      typeof value.runner === 'boolean' &&
      Array.isArray(value.parsers) &&
      value.parsers.every(text) &&
      Array.isArray(value.checks) &&
      value.checks.every(text)
    )
  if (value.passed === false)
    return text(value.reason) && Object.keys(value).length === 2
  return value.passed === true && Object.keys(value).length === 1
}

// The caller resolves trust and supplies the exact approved bundle. Never reopen
// the source path or import user code in the server.
export async function invokeAddon(
  addon: AddonSource,
  request: AddonRequest,
  signal: AbortSignal,
  operation?: (method: string, args: unknown[]) => Promise<unknown>,
): Promise<unknown> {
  signal.throwIfAborted()
  const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
  const command = compiled
    ? [process.execPath, '--internal-addon']
    : [process.execPath, '--no-install', join(import.meta.dir, 'worker.ts')]
  const dir = mkdtempSync(join(tmpdir(), 'q3-addon-'))
  const failure = () =>
    new ApiError('BLOCKED', 'Extension worker failed or returned invalid data.')
  try {
    const result = Promise.withResolvers<unknown>()
    const allowed: readonly string[] = methods[request.kind]
    let stopped = false
    let pending = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    function arm() {
      timeout = setTimeout(
        () =>
          result.reject(new ApiError('BLOCKED', 'Extension worker timed out.')),
        30000,
      )
    }
    async function receive(message: unknown) {
      if (stopped) return
      if (pending || !object(message)) throw failure()
      if (message.type === 'done' && validResult(request.kind, message.value)) {
        result.resolve(message.value)
        return
      }
      const { method, args } = message
      if (
        message.type !== 'operation' ||
        !operation ||
        typeof method !== 'string' ||
        !allowed.includes(method) ||
        !Array.isArray(args)
      )
        throw failure()
      // Declared tasks and user decisions own their own deadlines. A yielded
      // operation must reject the caller even if the addon catches exceptions.
      clearTimeout(timeout)
      signal.throwIfAborted()
      pending = true
      const value = await operation(method, args)
      if (stopped || signal.aborted) return
      pending = false
      arm()
      child.send({ type: 'reply', value })
    }
    const child = Bun.spawn(command, {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: dir,
        USERPROFILE: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        SystemRoot: process.env.SystemRoot,
        LANG: 'C.UTF-8',
      },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
      onDisconnect: () => result.reject(failure()),
      ipc(message: unknown) {
        void receive(message).catch(result.reject)
      },
    })
    const abort = () => result.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      void child.exited.then(() => result.reject(failure()), result.reject)
      arm()
      child.send({
        type: 'start',
        code: addon.code,
        request:
          request.kind === 'parser'
            ? { ...request, logPath: resolve(request.logPath) }
            : request,
      })
      return await result.promise
    } finally {
      stopped = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (child.exitCode === null) {
        if (signal.aborted) {
          try {
            child.send({ type: 'abort' })
          } catch {
            /* Already disconnected. */
          }
          const deadline = setTimeout(() => child.kill('SIGKILL'), 75)
          await child.exited.finally(() => clearTimeout(deadline))
        } else {
          child.kill('SIGKILL')
          await child.exited
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
