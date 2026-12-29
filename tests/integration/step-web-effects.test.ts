import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StepWebBinding } from '../../src/server/persistence/step-web-store'
import type { SendRequest } from '../../src/server/runtime/models/step-web'
import { runStepWebEffect } from '../../src/server/runtime/models/step-web-effects'
import { expectedOutbound, providerReply } from '../fixtures/step-search-worker'

const identity = {
  invocationId: 'invocation',
  requestId: 'request',
  stepRunId: 'step-run',
  callId: 'call',
  scopeDigest: 'b'.repeat(64),
}
const publicIP = '93.184.216.34'
const first = 'https://public.example.com/a'
const fetchProposal = { kind: 'fetch', url: first }
const searchProposal = { kind: 'search', query: '  µm clock edge  ' }
const blocked = { kind: 'error', code: 'blocked' } as const
const unavailable = { kind: 'error', code: 'unavailable' } as const
const cancelled = { kind: 'error', code: 'cancelled' } as const
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function project() {
  const root = mkdtempSync(join(tmpdir(), 'q3-step-web-effects-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const states = new Set<ProjectState>()
  cleanups.push(() => {
    for (const state of states) state.close()
  })
  function open() {
    const state = ProjectState.open(root)
    states.add(state)
    return state
  }
  function close(state: ProjectState) {
    if (states.delete(state)) state.close()
  }
  const state = open()
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  cleanups.push(() => db.close())
  const attempts = () =>
    db
      .query(
        'SELECT ordinal, route, outcome FROM step_web_attempts ORDER BY ordinal',
      )
      .all()
  return { state, db, open, close, attempts }
}

function reply(
  statusCode: number,
  headers: string[],
  body = '',
): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode,
    rawHeaders: headers,
    complete: true,
  }) as unknown as IncomingMessage
}

function requestStub(
  onSend: (
    options: Parameters<SendRequest>[0],
    body: string | undefined,
  ) => IncomingMessage | Promise<IncomingMessage>,
): SendRequest {
  return (options, receive) => {
    const req = new EventEmitter()
    return Object.assign(req, {
      end(body?: string) {
        Promise.resolve(onSend(options, body)).then(receive, (error) =>
          req.emit('error', error),
        )
      },
      destroy() {},
    }) as unknown as ClientRequest
  }
}

const okText = (text: string) =>
  reply(200, ['content-type', 'text/plain'], text)

function harness({
  resolve,
  send,
  authorize,
}: Partial<Parameters<typeof runStepWebEffect>[3]> = {}) {
  const controller = new AbortController()
  const dns: string[] = []
  const bindings: Readonly<StepWebBinding>[] = []
  const dependencies = {
    signal: controller.signal,
    authorize(binding: Readonly<StepWebBinding>) {
      bindings.push(binding)
      return authorize?.(binding) ?? true
    },
    resolve: async (host: string) => {
      dns.push(host)
      return resolve ? resolve(host) : [publicIP]
    },
    send:
      send ??
      (() => {
        throw new Error('Unexpected send')
      }),
  }
  const run = (state: ProjectState, proposal: unknown = fetchProposal) =>
    runStepWebEffect(state, identity, proposal, dependencies)
  return { controller, dependencies, bindings, dns, run }
}

test('installed SDK switches provider only after a committed 429 and replays the projected receipt after reopen', async () => {
  const { state, open, close, attempts } = project()
  const sent: string[] = []
  const { dependencies, bindings, run } = harness({
    send: requestStub(async (options, body) => {
      const provider = options.path === '/search' ? 'tavily' : 'tinyfish'
      sent.push(provider)
      expect(options).toMatchObject({ method: 'POST', hostname: publicIP })
      expect(body).toBe(expectedOutbound(provider, searchProposal.query).body)
      expect(attempts()).toEqual(
        sent.length === 1
          ? [{ ordinal: 1, route: provider, outcome: null }]
          : [
              { ordinal: 1, route: sent[0], outcome: 'rate_limited' },
              { ordinal: 2, route: provider, outcome: null },
            ],
      )
      return sent.length === 1
        ? reply(429, [], 'do not relay')
        : reply(
            200,
            ['content-type', 'application/json'],
            await providerReply(provider).text(),
          )
    }),
  })
  const result = await run(state, searchProposal)
  expect(new Set(sent).size).toBe(2)
  expect(result).toEqual({
    kind: 'result',
    text: JSON.stringify({
      provider: sent[1],
      results: [
        {
          title: 'Setup time',
          excerpt: 'Stable input before the clock edge.',
          url: `https://${sent[1]}.example.invalid/setup`,
        },
      ],
    }),
  })
  expect(
    bindings.every(
      (binding) => binding === bindings[0] && Object.isFrozen(binding),
    ),
  ).toBe(true)
  close(state)
  const reopened = open()
  expect(await run(reopened, searchProposal)).toEqual(result)
  for (const [key, proposal] of [
    [identity, { ...searchProposal, query: searchProposal.query.trim() }],
    [{ ...identity, scopeDigest: 'c'.repeat(64) }, searchProposal],
    [{ ...identity, callId: 'other-call' }, searchProposal],
    [{ ...identity, stepRunId: 'other-run' }, searchProposal],
    [identity, fetchProposal],
  ] as const)
    expect(
      await runStepWebEffect(reopened, key, proposal, dependencies),
    ).toEqual(unavailable)

  // A fresh gate is needed even on receipt replay, including after receipt lookup.
  let checks = 0
  expect(
    await runStepWebEffect(reopened, identity, searchProposal, {
      ...dependencies,
      authorize: () => ++checks === 1,
    }),
  ).toEqual(blocked)
  expect(checks).toBe(2)
  expect(sent).toHaveLength(2)
}, 15_000)

test('redirect records the actual hop before resolving a new pin; competitors cannot finish or send', async () => {
  const { state, open, close, attempts } = project()
  const contender = open()
  const entered = Promise.withResolvers<void>()
  const nextPin = Promise.withResolvers<readonly string[]>()
  const sent: string[] = []
  const { dns, run } = harness({
    resolve: async (host) => {
      if (host === 'redirect.example.com') {
        entered.resolve()
        return nextPin.promise
      }
      return [publicIP]
    },
    send: requestStub((options, body) => {
      expect(body).toBeUndefined()
      expect(options.method).toBe('GET')
      sent.push(String(options.path))
      if (options.path === '/a') {
        expect(attempts()).toEqual([
          { ordinal: 1, route: 'fetch', outcome: null },
        ])
        return reply(302, [
          'location',
          'https://redirect.example.com/b#discard',
        ])
      }
      expect(options).toMatchObject({
        hostname: '1.1.1.1',
        servername: 'redirect.example.com',
      })
      return okText('Public text.\x1b\u202e')
    }),
  })
  const active = run(state)
  await entered.promise
  expect(attempts()).toEqual([
    { ordinal: 1, route: 'fetch', outcome: 'redirect' },
    { ordinal: 2, route: 'fetch', outcome: null },
  ])
  expect(await run(contender)).toEqual(unavailable)
  nextPin.resolve(['1.1.1.1'])
  const expected = { kind: 'result', text: 'Public text.  ' } as const
  expect(await active).toEqual(expected)
  close(state)
  close(contender)
  expect(await run(open())).toEqual(expected)
  expect(sent).toEqual(['/a', '/b'])
  expect(dns).toEqual(['public.example.com', 'redirect.example.com'])
})

test.each([fetchProposal, searchProposal])(
  'revocation during $kind DNS blocks the physical send',
  async (proposal) => {
    const { state, open, attempts } = project()
    const entered = Promise.withResolvers<void>()
    const resolving = Promise.withResolvers<readonly string[]>()
    let allowed = true
    let sends = 0
    const { run, dns } = harness({
      authorize: () => allowed,
      resolve: async () => {
        entered.resolve()
        return resolving.promise
      },
      send() {
        sends++
        throw new Error('Unexpected send')
      },
    })
    const active = run(state, proposal)
    await entered.promise
    allowed = false
    resolving.resolve([publicIP])
    expect(await active).toEqual(blocked)
    expect(attempts()).toMatchObject([{ ordinal: 1, outcome: 'failed' }])
    allowed = true
    expect(await run(open(), proposal)).toEqual(blocked)
    expect(sends).toBe(0)
    expect(dns).toHaveLength(1)
  },
  15_000,
)

test('actual 429 is settled but a revoked gate prevents alternate DNS or disclosure', async () => {
  const { state, attempts } = project()
  let allowed = true
  let sends = 0
  const { run, dns } = harness({
    authorize: () => allowed,
    send: requestStub(() => {
      sends++
      allowed = false
      return reply(429, [])
    }),
  })
  expect(await run(state, searchProposal)).toEqual(blocked)
  expect(attempts()).toMatchObject([{ ordinal: 1, outcome: 'rate_limited' }])
  expect(dns).toHaveLength(1)
  expect(sends).toBe(1)
}, 15_000)

test.each([fetchProposal, searchProposal])(
  'abort while $kind DNS is unresolved returns promptly and late DNS cannot send',
  async (proposal) => {
    const { state, open } = project()
    const entered = Promise.withResolvers<void>()
    const dns = Promise.withResolvers<readonly string[]>()
    let sends = 0
    const { controller, run } = harness({
      resolve: () => {
        entered.resolve()
        return dns.promise
      },
      send() {
        sends++
        throw new Error('Unexpected send')
      },
    })
    const active = run(state, proposal)
    await entered.promise
    controller.abort(new Error('private abort diagnostic'))
    expect(await active).toEqual(cancelled)
    dns.resolve([publicIP])
    expect(await harness().run(open(), proposal)).toEqual(cancelled)
    expect(sends).toBe(0)
  },
  15_000,
)

test('redirect policy screens the next URL before DNS and the receipt omits the raw response', async () => {
  const { state, open, attempts } = project()
  const { run, dns } = harness({
    send: requestStub(() =>
      reply(307, [
        'location',
        'https://redirect.example.com/?%72efresh_token=synthetic-value',
      ]),
    ),
  })
  expect(await run(state)).toEqual(blocked)
  expect(await harness().run(open())).toEqual(blocked)
  expect(dns).toEqual(['public.example.com'])
  expect(attempts()).toEqual([
    { ordinal: 1, route: 'fetch', outcome: 'failed' },
  ])
})

test('oversized fetched text becomes a fixed terminal error, not partial data', async () => {
  const { state, open, db } = project()
  const { run } = harness({
    send: requestStub(() => okText('µ'.repeat(128 * 1024 + 1))),
  })
  const invalid = { kind: 'error', code: 'invalid_response' } as const
  expect(await run(state)).toEqual(invalid)
  expect(await harness().run(open())).toEqual(invalid)
  expect(db.query('SELECT result FROM step_web_intents').get()).toEqual({
    result: null,
  })
})

test('late response cannot persist or return data after revocation', async () => {
  const { state, open, db } = project()
  let allowed = true
  const { run } = harness({
    authorize: () => allowed,
    send: requestStub(() => {
      allowed = false
      return okText('must not persist')
    }),
  })
  expect(await run(state)).toEqual(blocked)
  expect(
    db.query('SELECT result, error_code FROM step_web_intents').get(),
  ).toEqual({ result: null, error_code: 'blocked' })
  expect(await harness().run(open())).toEqual(blocked)
})

test.each(['pending', 'redirect'] as const)(
  'reopen %s never resolves or sends another attempt',
  async (prior) => {
    const { state, open, close, attempts } = project()
    let binding: Readonly<StepWebBinding> | undefined
    const { run } = harness({
      authorize(candidate) {
        binding = candidate
        return false
      },
    })
    expect(await run(state)).toEqual(blocked)
    if (!binding) throw new Error('Expected exact binding')
    state.stepWeb.bind(binding)
    const reservation = state.stepWeb.reserve(binding, { hop: 0 }, 1)
    if (prior === 'redirect')
      state.stepWeb.settle(binding, reservation, 'redirect')
    close(state)
    const reentry = harness()
    expect(await reentry.run(open())).toEqual(unavailable)
    expect(reentry.dns).toEqual([])
    expect(attempts()).toEqual([
      {
        ordinal: 1,
        route: 'fetch',
        outcome: prior === 'redirect' ? prior : null,
      },
    ])
  },
)

test('invalid proposal, denied gate and missing transport fail closed before DNS', async () => {
  const { state, db } = project()
  const { dependencies, dns, run } = harness()
  let accessors = 0
  for (const proposal of [
    { ...fetchProposal, headers: {} },
    {
      kind: 'fetch',
      url: 'https://public.example.com/a?refresh_token=test-only',
    },
    { kind: 'fetch', url: 'http://public.example.com/' },
    { kind: 'search', query: `${' '.repeat(4096)}x` },
    {
      kind: 'search',
      get query(): string {
        accessors++
        return searchProposal.query
      },
    },
    new Proxy(fetchProposal, {
      ownKeys() {
        accessors++
        throw new Error('not evaluated')
      },
    }),
  ])
    expect(await run(state, proposal)).toEqual(blocked)
  expect(
    await runStepWebEffect(state, identity, fetchProposal, {
      ...dependencies,
      authorize: () => false,
    }),
  ).toEqual(blocked)
  expect(
    await runStepWebEffect(state, identity, fetchProposal, {
      ...dependencies,
      resolve: undefined as never,
    }),
  ).toEqual(blocked)
  expect(db.query('SELECT * FROM step_web_intents').all()).toEqual([])
  expect(dns).toEqual([])
  expect(accessors).toBe(0)
})

test('ambient rollback cannot allow a send or undo a send reservation', async () => {
  const { state, db, attempts } = project()
  const connection = Reflect.get(state, 'db') as Database
  const { dependencies, dns, run } = harness()
  connection.run('BEGIN')
  try {
    expect(await run(state)).toEqual(unavailable)
    expect(dns).toEqual([])
  } finally {
    connection.run('ROLLBACK')
  }
  let checks = 0
  try {
    expect(
      await runStepWebEffect(state, identity, fetchProposal, {
        ...dependencies,
        authorize() {
          if (++checks === 2) connection.run('BEGIN')
          return true
        },
      }),
    ).toEqual(unavailable)
    expect(dns).toEqual([])
  } finally {
    connection.run('ROLLBACK')
  }
  let sends = 0
  try {
    expect(
      await runStepWebEffect(state, identity, fetchProposal, {
        ...dependencies,
        async resolve() {
          connection.run('BEGIN')
          return [publicIP]
        },
        send() {
          sends++
          throw new Error('Unexpected send')
        },
      }),
    ).toEqual(unavailable)
  } finally {
    connection.run('ROLLBACK')
  }
  expect(sends).toBe(0)
  expect(db.query('SELECT result FROM step_web_intents').get()).toEqual({
    result: null,
  })
  expect(attempts()).toEqual([{ ordinal: 1, route: 'fetch', outcome: null }])
})
