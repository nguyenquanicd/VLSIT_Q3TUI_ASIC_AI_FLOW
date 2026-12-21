import { createReadStream } from 'node:fs'
import { isToolDiagnostic } from '../../../api/tools'
import {
  type Addon,
  type ArtifactReader,
  type Diagnostic,
  defineAddon,
  type RunnerContext,
} from '../../../sdk'
import type { AddonRequest } from './host'

type Command =
  | { type: 'start'; code: string; request: AddonRequest }
  | { type: 'reply'; value: unknown }
  | { type: 'abort' }

// Fail parsing instead of truncating a finding or splitting a long line into
// several diagnostics. A large log with short lines needs only one chunk.
async function* lines(path: string, signal: AbortSignal) {
  let rest = ''
  for await (const chunk of createReadStream(path, {
    encoding: 'utf8',
    signal,
  })) {
    signal.throwIfAborted()
    const parts = (rest + chunk).split('\n')
    rest = parts.pop() ?? ''
    if (rest.length > 1024 * 1024) throw Error('Log line too long.')
    for (const line of parts) {
      if (line.length > 1024 * 1024) throw Error('Log line too long.')
      yield line.endsWith('\r') ? line.slice(0, -1) : line
    }
  }
  if (rest) yield rest
}

async function execute(
  code: string,
  request: AddonRequest,
  signal: AbortSignal,
  call: <T>(method: string, ...args: unknown[]) => Promise<T>,
) {
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  const addon: Addon = defineAddon((await import(url)).default)
  const { runner, checks = {}, parsers = {} } = addon
  const artifacts: ArtifactReader = {
    files: (...args) => call('artifacts.files', ...args),
    text: (...args) => call('artifacts.text', ...args),
    json: (...args) => call('artifacts.json', ...args),
  }
  switch (request.kind) {
    case 'inspect':
      return {
        runner: !!runner,
        parsers: Object.keys(parsers),
        checks: Object.keys(checks),
      }
    case 'parser': {
      const parser = parsers[request.name]
      if (!Object.hasOwn(parsers, request.name) || !parser)
        throw Error('Unknown parser.')
      const diagnostics: Diagnostic[] = []
      let remaining = 4 * 1024 * 1024
      let failed = false
      await parser({
        signal,
        callId: request.callId,
        lines: lines(request.logPath, signal),
        diagnostic(value) {
          const item = { ...value }
          if (!isToolDiagnostic(item) || diagnostics.length >= 10000) {
            failed = true
            throw Error('Invalid or excessive parser output.')
          }
          remaining -= Buffer.byteLength(JSON.stringify(item))
          if (remaining < 0) {
            failed = true
            throw Error('Excessive parser output.')
          }
          diagnostics.push(item)
        },
      })
      if (failed) throw Error('Invalid parser output.')
      return diagnostics
    }
    case 'check': {
      const check = checks[request.name]
      if (!Object.hasOwn(checks, request.name) || !check)
        throw Error('Unknown check.')
      return check({
        artifacts,
        signal,
        inputs: request.inputs,
        tool: (...args) => call('tool', ...args),
      })
    }
    case 'runner': {
      if (!runner) throw Error('Missing runner.')
      const context = request.context as Pick<
        RunnerContext,
        | 'executionId'
        | 'stepId'
        | 'stepRunId'
        | 'workId'
        | 'revision'
        | 'assignment'
        | 'inputs'
        | 'settings'
      >
      await runner({
        ...context,
        signal,
        artifacts: {
          ...artifacts,
          write: (...args) => call('artifacts.write', ...args),
          remove: (...args) => call('artifacts.remove', ...args),
        },
        checkpoint: {
          load: () => call('checkpoint.load'),
          save: (...args) => call('checkpoint.save', ...args),
        },
        ticket: {
          ask: (...args) => call('ticket.ask', ...args),
          create: (...args) => call('ticket.create', ...args),
          proposeRepair: (...args) => call('ticket.proposeRepair', ...args),
        },
        task: (...args) => call('task', ...args),
        log: (...args) => {
          void call('log', ...args)
        },
      })
      return
    }
  }
}

export function runAddonWorker() {
  if (!process.send) throw Error('Extension worker requires IPC.')
  const send = process.send.bind(process)
  const controller = new AbortController()
  let started = false
  let reply: ((value: unknown) => void) | undefined
  let tail: Promise<unknown> = Promise.resolve()
  // Only one request may be outstanding. This also orders void log calls
  // relative to awaited operations and the final completion message.
  function call<T>(method: string, ...args: unknown[]): Promise<T> {
    const next = tail.then(
      () =>
        new Promise<T>((resolve) => {
          reply = (value) => resolve(value as T)
          send({ type: 'operation', method, args })
        }),
    )
    tail = next
    return next
  }
  process.once('disconnect', () => process.exit(1))
  process.on('message', (message: Command) => {
    if (message.type === 'abort') {
      controller.abort()
      process.exit(1)
    }
    if (message.type === 'reply' && reply) {
      const finish = reply
      reply = undefined
      finish(message.value)
      return
    }
    if (message.type !== 'start' || started) process.exit(1)
    started = true
    void execute(message.code, message.request, controller.signal, call)
      .then(async (value) => {
        await tail
        send({ type: 'done', value })
      })
      .catch(() => process.exit(1))
  })
}

if (
  import.meta.main &&
  !Bun.main.includes('$bunfs') &&
  !Bun.main.includes('~BUN')
)
  runAddonWorker()
