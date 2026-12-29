import { expect, spyOn, test } from 'bun:test'
import { fork } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPinnedStepSearchTransport } from '../../src/server/runtime/models/step-search-transport'
import { runStepSearch } from '../../src/server/runtime/opencode/step-search-host'
import { searchWorkerEnvironment } from '../../src/server/runtime/opencode/step-search-protocol'
import type { SearchProvider } from '../../src/server/runtime/opencode/step-search-wire'
import { expectedOutbound, providerReply } from '../fixtures/step-search-worker'

const query = '  What is setup time? “Clock”  '
const server = fileURLToPath(
  new URL('../../src/server/main.ts', import.meta.url),
)
const fixture = fileURLToPath(
  new URL('../fixtures/step-search-worker.ts', import.meta.url),
)

function launcher(alternate?: string) {
  let directory: string | undefined
  const closed = Promise.withResolvers<void>()
  const spawn: NonNullable<Parameters<typeof runStepSearch>[2]> = (
    entry,
    args,
    settings,
  ) => {
    const env = settings.env ?? {}
    directory = String(settings.cwd)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(env.HOME).toBe(directory)
    expect(env.PATH).toBe(directory)
    expect(Object.keys(env).sort()).toEqual([
      'GIT_CONFIG_NOSYSTEM',
      'HOME',
      'PATH',
      'TMPDIR',
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
    ])
    const child = fork(alternate ?? entry, alternate ? [] : args, settings)
    child.once('close', () => closed.resolve())
    return child
  }
  return {
    spawn,
    async cleaned() {
      await closed.promise
      expect(directory).toBeDefined()
      expect(existsSync(directory ?? '')).toBe(false)
    },
  }
}

function harness({ limits = 0, deny = 0, oversize = false } = {}) {
  const worker = launcher()
  const calls: string[] = []
  const sent: SearchProvider[] = []
  const run = runStepSearch(
    { query },
    {
      signal: new AbortController().signal,
      async authorizeAttempt({ provider, number }) {
        calls.push(`authorize:${number}:${provider}`)
        await Promise.resolve()
        return number !== deny
      },
      async transport(outbound, signal) {
        const provider = outbound.url.includes('tavily') ? 'tavily' : 'tinyfish'
        calls.push(`send:${provider}`)
        expect(signal.aborted).toBe(false)
        expect(outbound).toEqual(expectedOutbound(provider, query))
        sent.push(provider)
        if (sent.length <= limits)
          return new Response('discard this', { status: 429 })
        if (oversize) return Response.json('x'.repeat(128 * 1024))
        return providerReply(provider)
      },
    },
    worker.spawn,
  )
  return { run, sent, calls, cleaned: worker.cleaned }
}

test('starts the installed SDK in a private real worker and sends only an exact canonical POST', async () => {
  const { run, sent, calls, cleaned } = harness()
  const { provider, results } = await run
  expect(sent).toEqual([provider])
  expect(calls).toEqual([`authorize:1:${provider}`, `send:${provider}`])
  expect(results).toEqual([
    {
      title: 'Setup time',
      excerpt: 'Stable input before the clock edge.',
      url: `https://${provider}.example.invalid/setup`,
    },
  ])
  await cleaned()
}, 15_000)

test('actual 429 permits one independently authorized send to the other provider', async () => {
  const { run, sent, calls, cleaned } = harness({ limits: 1 })
  const result = await run
  const [first, second] = sent
  expect(first).not.toBe(second)
  expect(sent).toHaveLength(2)
  expect(second).toBe(result.provider)
  expect(calls).toEqual([
    `authorize:1:${first}`,
    `send:${first}`,
    `authorize:2:${second}`,
    `send:${second}`,
  ])
  await cleaned()
}, 15_000)

test('two actual 429 replies cannot cause a third accounting decision or send', async () => {
  const { run, sent, calls, cleaned } = harness({ limits: 2 })
  await expect(run).rejects.toThrow('STEP search: rate limited')
  expect(new Set(sent).size).toBe(2)
  expect(calls).toHaveLength(4)
  await cleaned()
}, 15_000)

test('rejects oversized transport JSON before it crosses IPC', async () => {
  const { run, sent, calls, cleaned } = harness({ oversize: true })
  await expect(run).rejects.toThrow('STEP search: response too large')
  expect(sent).toHaveLength(1)
  expect(calls).toHaveLength(2)
  await cleaned()
}, 15_000)

test('the explicitly injected G7 transport checks pins after authorization with no network', async () => {
  const worker = launcher()
  const calls: string[] = []
  const transport = createPinnedStepSearchTransport({
    resolve: async (host) => {
      calls.push(`resolve:${host}`)
      return ['127.0.0.1']
    },
    send() {
      calls.push('unexpected send')
      throw Error('no sockets in this test')
    },
  })
  await expect(
    runStepSearch(
      { query },
      {
        signal: new AbortController().signal,
        authorizeAttempt({ provider }) {
          calls.push(
            provider === 'tavily' ? 'api.tavily.com' : 'agent.tinyfish.ai',
          )
          return true
        },
        transport,
      },
      worker.spawn,
    ),
  ).rejects.toThrow('STEP search: request failed')
  expect(calls).toHaveLength(2)
  expect(calls[1]).toBe(`resolve:${calls[0]}`)
  await worker.cleaned()
}, 15_000)

test.each([1, 2])(
  'a denial on attempt %i never reaches the transport',
  async (deny) => {
    const { run, sent, calls, cleaned } = harness({ limits: 1, deny })
    await expect(run).rejects.toThrow('STEP search: attempt denied')
    expect(sent).toHaveLength(deny - 1)
    expect(calls).toHaveLength(deny * 2 - 1)
    if (deny === 2) expect(calls[2]).not.toBe(`authorize:2:${sent[0]}`)
    await cleaned()
  },
  15_000,
)

test('rejects invalid and already cancelled proposals before launch', async () => {
  const dependencies = {
    signal: AbortSignal.abort('do not relay caller data'),
    authorizeAttempt: () => true,
    transport: async () => {
      throw new Error('unexpected send')
    },
  }
  const spawn = () => {
    throw new Error('unexpected spawn')
  }
  await expect(
    runStepSearch({ query, context: 'private' }, dependencies, spawn),
  ).rejects.toThrow('STEP search: request rejected')
  await expect(
    runStepSearch({ query: 'x'.repeat(4097) }, dependencies, spawn),
  ).rejects.toThrow('STEP search: request rejected')
  await expect(runStepSearch({ query }, dependencies, spawn)).rejects.toThrow(
    'STEP search: cancelled',
  )
})

test('cancels while awaiting authorization; a late grant cannot send', async () => {
  const worker = launcher()
  const caller = new AbortController()
  const entered = Promise.withResolvers<AbortSignal>()
  const allow = Promise.withResolvers<boolean>()
  let sends = 0
  const run = runStepSearch(
    { query },
    {
      signal: caller.signal,
      authorizeAttempt: (_, signal) => {
        entered.resolve(signal)
        return allow.promise
      },
      async transport() {
        sends++
        return new Response(null, { status: 429 })
      },
    },
    worker.spawn,
  )
  const failure = run.catch((error: unknown) => error)
  const signal = await Promise.race([
    entered.promise,
    run.then(() => {
      throw Error('no gate')
    }),
  ])
  caller.abort('private caller reason')
  expect(await failure).toMatchObject({ message: 'STEP search: cancelled' })
  expect(signal.aborted).toBe(true)
  allow.resolve(true)
  await allow.promise
  expect(sends).toBe(0)
  await worker.cleaned()
}, 15_000)

test('aborts an in-flight send and disposes late response without fallback', async () => {
  const worker = launcher()
  const caller = new AbortController()
  const entered = Promise.withResolvers<AbortSignal>()
  const late = Promise.withResolvers<Response>()
  const disposed = Promise.withResolvers<void>()
  let sends = 0
  const run = runStepSearch(
    { query },
    {
      signal: caller.signal,
      authorizeAttempt: () => true,
      transport(_, signal) {
        sends++
        entered.resolve(signal)
        return late.promise
      },
    },
    worker.spawn,
  )
  const failure = run.catch((error: unknown) => error)
  const signal = await Promise.race([
    entered.promise,
    run.then(() => {
      throw Error('no send')
    }),
  ])
  caller.abort()
  expect(await failure).toMatchObject({ message: 'STEP search: cancelled' })
  expect(signal.aborted).toBe(true)
  late.resolve(
    new Response(new ReadableStream({ cancel: () => disposed.resolve() }), {
      status: 429,
    }),
  )
  await disposed.promise
  expect(sends).toBe(1)
  await worker.cleaned()
}, 15_000)

test('the parent deadline closes a real worker even when accounting never returns', async () => {
  const worker = launcher()
  let attemptSignal: AbortSignal | undefined
  await expect(
    runStepSearch(
      { query },
      {
        signal: new AbortController().signal,
        authorizeAttempt(_, signal) {
          attemptSignal = signal
          return new Promise(() => {})
        },
        async transport() {
          throw new Error('unexpected send')
        },
      },
      worker.spawn,
    ),
  ).rejects.toThrow('STEP search: timed out')
  expect(attemptSignal?.aborted).toBe(true)
  await worker.cleaned()
}, 18_000)

test('the transport can enforce the query deadline before the timer callback runs', async () => {
  const worker = launcher()
  let sends = 0
  await expect(
    runStepSearch(
      { query },
      {
        signal: new AbortController().signal,
        authorizeAttempt: () => true,
        async transport(_, signal, checkActive) {
          const clock = spyOn(performance, 'now').mockReturnValue(
            performance.now() + 10_001,
          )
          try {
            expect(signal.aborted).toBe(false)
            checkActive()
            sends++
            return new Response(null, { status: 429 })
          } finally {
            clock.mockRestore()
          }
        },
      },
      worker.spawn,
    ),
  ).rejects.toThrow('STEP search: timed out')
  expect(sends).toBe(0)
  await worker.cleaned()
}, 15_000)

test.each([
  ['wrong query', 0, 0, 'protocol rejected'],
  ['oversize', 0, 0, 'protocol rejected'],
  ['unexpected result', 0, 0, 'protocol rejected'],
  ['foreign error', 0, 0, 'protocol rejected'],
  ['overlap', 1, 0, 'protocol rejected'],
  ['switch after success', 1, 1, 'protocol rejected'],
  ['duplicate after limit', 1, 1, 'protocol rejected'],
  ['invalid result', 1, 1, 'protocol rejected'],
  ['exit', 0, 0, 'worker unavailable'],
  ['disconnect', 0, 0, 'worker unavailable'],
] as const)(
  'rejects abnormal child IPC: %s',
  async (query, gates, sends, reason) => {
    const worker = launcher(fixture)
    const late = Promise.withResolvers<boolean>()
    let authorized = 0
    let transported = 0
    await expect(
      runStepSearch(
        { query },
        {
          signal: new AbortController().signal,
          authorizeAttempt() {
            authorized++
            return query === 'overlap' ? late.promise : true
          },
          async transport() {
            transported++
            return query === 'duplicate after limit'
              ? new Response(null, { status: 429 })
              : providerReply('tavily')
          },
        },
        worker.spawn,
      ),
    ).rejects.toThrow(`STEP search: ${reason}`)
    late.resolve(true)
    await late.promise
    expect(authorized).toBe(gates)
    expect(transported).toBe(sends)
    await worker.cleaned()
  },
)

test('the real child rejects a malformed parent response before continuing the SDK query', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'q3-search-test-'))
  const worker = fork(server, ['--internal-step-search'], {
    cwd: directory,
    env: searchWorkerEnvironment(directory),
    execArgv: ['--no-env-file', '--no-install'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const closed = new Promise<void>((done) => worker.once('close', () => done()))
  try {
    const disconnected = new Promise<void>((done) =>
      worker.once('disconnect', done),
    )
    let messages = 0
    worker.on('message', () => {
      messages++
      worker.send({ type: 'reply', attempt: 2, status: 429 })
    })
    worker.send({ query })
    await disconnected
    expect(messages).toBe(1)
  } finally {
    worker.kill('SIGKILL')
    await closed
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)
