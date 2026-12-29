import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import { queryStepSearch } from '../../src/server/runtime/opencode/step-search'
import {
  type SearchOutbound,
  searchCatalogReady,
  searchOutbound,
} from '../../src/server/runtime/opencode/step-search-wire'
import {
  requireSearchIsolation,
  runSearchChild,
  searchChildDirectory,
  withSearchRandom,
} from '../fixtures/opencode-search'

if (searchChildDirectory === undefined) {
  test('installed embedded OpenCode search in an isolated offline process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'q3-opencode-search-'))
    try {
      expect(await runSearchChild(import.meta.path, root)).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
} else {
  requireSearchIsolation(searchChildDirectory)
  const location = { directory: searchChildDirectory }
  const query = 'What is setup time in synchronous logic?'
  const input = { location, query }
  let outOfBand = 0
  // This catches use of global fetch, including dependencies that might
  // otherwise bypass the embedded host's injected transport.
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => {
      outOfBand++
      throw new Error('Network denied in the OpenCode search fixture.')
    },
    writable: false,
    configurable: false,
  })
  afterAll(() => expect(outOfBand).toBe(0))

  const providers = {
    tavily: {
      name: 'Tavily',
      url: 'https://api.tavily.com/search',
      result: {
        url: 'https://tavily.example.invalid/setup',
        title: 'Synthetic Tavily result',
        content: 'Setup time precedes the clock edge.',
        time: {},
      },
    },
    tinyfish: {
      name: 'TinyFish',
      url: 'https://agent.tinyfish.ai/mcp',
      result: {
        url: 'https://tinyfish.example.invalid/setup',
        title: 'Synthetic TinyFish result',
        content: 'Setup time is a timing constraint.',
        time: {},
      },
    },
  } as const
  type Provider = keyof typeof providers
  type Reply = (
    id: Provider,
    signal: AbortSignal,
    requestSignal: AbortSignal,
  ) => Response | Promise<Response>
  type SdkPlugin = NonNullable<OpenCode.CreateOptions['plugins']>[number]
  const selectionPlugin = 'q3-search-test-selection'

  async function ready(sdk: OpenCode.Interface, configured: boolean) {
    // Built-in provider and fixture transforms initialize asynchronously for a
    // new Location. Wait for the catalog, not for any query or selection.
    const signal = AbortSignal.timeout(5_000)
    for (;;) {
      signal.throwIfAborted()
      const catalog = await sdk.websearch.providers({ location }, { signal })
      if (catalog.data.some(({ id }) => id === 'tinyfish')) {
        if (!configured) return
        const plugins = await sdk.plugin.list({ location }, { signal })
        if (
          plugins.data.some(
            ({ id, state }) =>
              id === selectionPlugin && state.status === 'active',
          )
        )
          return
      }
      await Bun.sleep(20)
    }
  }

  function success(id: Provider) {
    const { url, title, content } = providers[id].result
    return id === 'tavily'
      ? Response.json({ results: [{ url, title, content }] })
      : Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [{ url, title, snippet: content }],
                }),
              },
            ],
          },
        })
  }

  async function expectWire(id: Provider, request: Request) {
    expect(request.method).toBe('POST')
    expect(request.url).toBe(providers[id].url)
    expect(request.redirect).toBe('follow')
    const raw = JSON.stringify(
      id === 'tavily'
        ? { query, search_depth: 'basic', chunks_per_source: 3, max_results: 8 }
        : {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'search', arguments: { query } },
          },
    )
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    expect(headers).toEqual({
      accept:
        id === 'tavily'
          ? 'application/json'
          : 'application/json, text/event-stream',
      b3: expect.stringMatching(/^[a-f0-9]{32}-[a-f0-9]{16}-1-[a-f0-9]{16}$/),
      traceparent: expect.stringMatching(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/),
      'content-type': 'application/json',
      'user-agent': 'opencode/test/2.5.1/q3-search',
      [`x-${id}-access-mode`]: 'keyless',
      ...(id === 'tavily' ? { 'x-client-name': 'opencode2' } : {}),
    })
    expect(await request.text()).toBe(raw)
  }

  async function withSdk(
    selection: false | 'random' | undefined,
    reply: Reply | undefined,
    inspect: (sdk: OpenCode.Interface, calls: Provider[]) => Promise<void>,
    callerSignal?: AbortSignal,
  ) {
    const { OpenCode } = await import('@opencode/sdk')
    const unexpected: unknown[] = []
    const calls: Provider[] = []
    let inspecting = false
    const config: SdkPlugin | undefined =
      selection === undefined
        ? undefined
        : {
            id: selectionPlugin,
            async setup(ctx) {
              await ctx.websearch.transform((editor) =>
                editor.default.set(selection),
              )
            },
          }
    const sdk = await OpenCode.create({
      app: { name: 'q3-search', version: '2.5.1', channel: 'test' },
      database: { path: ':memory:' },
      config: {
        directory: join(location.directory, 'config'),
        project: false,
        claude: false,
        content: JSON.stringify({
          plugins: [
            '-opencode.browser',
            '-opencode.provider.lmstudio',
            '-opencode.provider.ollama',
            '-opencode.provider.vllm',
            ...(selection === 'random'
              ? [
                  '-opencode.websearch.exa',
                  '-opencode.websearch.firecrawl',
                  '-opencode.websearch.parallel',
                ]
              : []),
          ],
        }),
      },
      instructions: { claude: false },
      models: { fetch: false, snapshot: false },
      fs: { filewatcher: false, fff: false },
      plugins: config ? [config] : [],
      log: { emit: () => {} },
      fetch: async (url, init) => {
        const request = new Request(url, init)
        const id =
          request.url === providers.tavily.url
            ? 'tavily'
            : request.url === providers.tinyfish.url
              ? 'tinyfish'
              : undefined
        if (!id || !reply || !inspecting || !init?.signal) {
          const error = new Error(
            `Unexpected embedded OpenCode request to ${new URL(request.url).origin}.`,
          )
          unexpected.push(error)
          throw error
        }
        calls.push(id)
        // Keep assertion failures visible even if the SDK handles fetch errors.
        try {
          await expectWire(id, request.clone())
        } catch (error) {
          unexpected.push(error)
          throw error
        }
        const sdkSignal = init.signal
        // Test-only stand-in for an adapter that owns the caller's signal.
        const signal = callerSignal
          ? AbortSignal.any([callerSignal, sdkSignal])
          : sdkSignal
        signal.throwIfAborted()
        return reply(id, signal, request.signal)
      },
    })
    try {
      await ready(sdk, config !== undefined)
      inspecting = true
      await inspect(sdk, calls)
    } catch (error) {
      unexpected.push(error)
    } finally {
      inspecting = false
      await sdk.close()
    }
    if (unexpected.length) throw new AggregateError(unexpected)
  }

  const expectedResult = (id: Provider) => ({
    providerID: id,
    results: [providers[id].result],
  })

  test('fresh SDK lists providers but requires a selection before sending', async () => {
    await withSdk(undefined, undefined, async (sdk, calls) => {
      expect((await sdk.websearch.providers({ location })).data).toEqual([
        { id: 'exa', name: 'Exa' },
        { id: 'firecrawl', name: 'Firecrawl' },
        { id: 'parallel', name: 'Parallel' },
        { id: 'tavily', name: 'Tavily' },
        { id: 'tinyfish', name: 'TinyFish' },
      ])
      await expect(sdk.websearch.query(input)).rejects.toMatchObject({
        name: 'InvalidRequestError',
        message: 'Web search provider is required',
        kind: 'websearch_provider_required',
        field: 'providerID',
      })
      expect(calls).toEqual([])
    })
  }, 12_000)

  test('a disabled default rejects an omitted provider without a send', async () => {
    await withSdk(false, undefined, async (sdk, calls) => {
      await expect(sdk.websearch.query(input)).rejects.toMatchObject({
        message: 'Web search is disabled',
        kind: 'websearch_disabled',
      })
      expect(calls).toEqual([])
    })
  }, 12_000)

  for (const providerID of ['tavily', 'tinyfish'] as const) {
    test(`explicit keyless ${providerID} bypasses the disabled default`, async () => {
      await withSdk(false, success, async (sdk, calls) => {
        const result = await sdk.websearch.query({ ...input, providerID })
        expect(result.data).toEqual(expectedResult(providerID))
        expect(calls).toEqual([providerID])
      })
    }, 12_000)
  }

  test('configured random selection fails over once after a simulated 429', async () => {
    // Accept either initial random pick. The first request gets a 429 and
    // there is exactly one other eligible provider, so failover is deterministic.
    let attempts = 0
    await withSdk(
      'random',
      (id) =>
        ++attempts === 1
          ? new Response(null, {
              status: 429,
              headers: { 'retry-after': '60' },
            })
          : success(id),
      async (sdk, calls) => {
        const catalog = await sdk.websearch.providers({ location })
        expect(catalog.data).toEqual([
          { id: 'tavily', name: 'Tavily' },
          { id: 'tinyfish', name: 'TinyFish' },
        ])
        const result = await sdk.websearch.query(input)
        const winner =
          result.data.providerID === 'tavily' ? 'tavily' : 'tinyfish'
        expect(calls).toEqual(
          winner === 'tavily' ? ['tinyfish', 'tavily'] : ['tavily', 'tinyfish'],
        )
        expect(result.data).toEqual(expectedResult(winner))
      },
    )
  }, 12_000)

  test('an explicit provider does not retry or fail over after a simulated 429', async () => {
    await withSdk(
      'random',
      () => new Response(null, { status: 429 }),
      async (sdk, calls) => {
        await expect(
          sdk.websearch.query({ ...input, providerID: 'tavily' }),
        ).rejects.toMatchObject({
          message: 'Web search request failed: tavily',
          service: 'tavily',
        })
        expect(calls).toEqual(['tavily'])
      },
    )
  }, 12_000)

  const explicitTinyFish = { ...input, providerID: 'tinyfish' }
  const cancelReason = new Error('Synthetic caller cancellation.')

  async function beforeDeadline<T>(promise: Promise<T>, message: string) {
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      deadline.reject(new Error(message))
    }, 3_000)
    try {
      return await Promise.race([promise, deadline.promise])
    } finally {
      clearTimeout(timer)
    }
  }

  async function expectCallerRejection(pending: Promise<unknown>) {
    const error = await beforeDeadline(
      pending.then(
        () => {
          throw new Error('The cancelled SDK query succeeded.')
        },
        (reason: unknown) => reason,
      ),
      'The SDK query did not reject after caller cancellation.',
    )
    expect(error).toMatchObject({
      name: 'ClientError',
      reason: 'Transport',
    })
    expect(error instanceof Error && error.cause).toBe(cancelReason)
  }

  function waitForStart<T>(started: Promise<T>, query: Promise<unknown>) {
    return beforeDeadline(
      Promise.race([
        started,
        query.then(() => {
          throw new Error('The SDK query finished before the mock started.')
        }),
      ]),
      'The mock search fetch did not start.',
    )
  }

  test('caller cancellation rejects the SDK query and aborts both fetch signals before release', async () => {
    const stop = new AbortController()
    const started = Promise.withResolvers<readonly AbortSignal[]>()
    const mock = Promise.withResolvers<Response>()
    await withSdk(
      false,
      (_id, signal, requestSignal) => {
        started.resolve([signal, requestSignal])
        return mock.promise
      },
      async (sdk, calls) => {
        const pending = sdk.websearch.query(explicitTinyFish, {
          signal: stop.signal,
        })
        try {
          const signals = await waitForStart(started.promise, pending)
          expect(signals.map((signal) => signal.aborted)).toEqual([
            false,
            false,
          ])
          const fetchAborts = Promise.all(
            signals.map(
              (signal) =>
                new Promise<void>((resolve) => {
                  signal.addEventListener('abort', () => resolve(), {
                    once: true,
                  })
                }),
            ),
          )
          stop.abort(cancelReason)
          await expectCallerRejection(pending)
          // Neither fixture release nor disposal can cause these observations.
          await beforeDeadline(fetchAborts, 'The fetch signals did not abort.')
          expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
          expect(calls).toEqual(['tinyfish'])
        } finally {
          mock.resolve(new Response(null, { status: 503 }))
        }
      },
    )
  }, 12_000)

  test('a test-owned fetch boundary aborts an explicit in-flight search', async () => {
    const stop = new AbortController()
    const started = Promise.withResolvers<AbortSignal>()
    const observed = Promise.withResolvers<unknown>()
    const mock = Promise.withResolvers<Response>()
    await withSdk(
      'random',
      (_id, signal) => {
        const abort = () => {
          observed.resolve(signal.reason)
          mock.reject(signal.reason)
        }
        signal.addEventListener('abort', abort, { once: true })
        started.resolve(signal)
        return mock.promise.finally(() =>
          signal.removeEventListener('abort', abort),
        )
      },
      async (sdk, calls) => {
        const pending = sdk.websearch.query(explicitTinyFish, {
          signal: stop.signal,
        })
        try {
          const signal = await waitForStart(started.promise, pending)
          expect(signal.aborted).toBe(false)
          stop.abort(cancelReason)
          expect(signal.aborted).toBe(true)
          expect(await observed.promise).toBe(cancelReason)
          await expectCallerRejection(pending)
          expect(calls).toEqual(['tinyfish'])
        } finally {
          mock.resolve(new Response(null, { status: 503 }))
        }
      },
      stop.signal,
    )
  }, 12_000)

  test('a test-owned fetch boundary denies an already cancelled caller before forwarding', async () => {
    let forwarded = 0
    await withSdk(
      'random',
      (id) => {
        forwarded++
        return success(id)
      },
      async (sdk, calls) => {
        // Omit the public client's signal here to exercise the fetch guard
        // itself, rather than the client's pre-abort short circuit.
        await expect(
          sdk.websearch.query(explicitTinyFish),
        ).rejects.toMatchObject({
          message: 'Web search request failed: tinyfish',
          service: 'tinyfish',
        })
        expect(calls).toEqual(['tinyfish'])
        expect(forwarded).toBe(0)
      },
      AbortSignal.abort(cancelReason),
    )
  }, 12_000)

  function providerOf(outbound: SearchOutbound): Provider {
    if (outbound.url === providers.tavily.url) return 'tavily'
    expect(outbound.url).toBe(providers.tinyfish.url)
    return 'tinyfish'
  }

  function expectedBody(provider: Provider, exact: string) {
    return JSON.stringify(
      provider === 'tavily'
        ? {
            query: exact,
            search_depth: 'basic',
            chunks_per_source: 3,
            max_results: 8,
          }
        : {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'search', arguments: { query: exact } },
          },
    )
  }

  type AdapterDeps = Parameters<typeof queryStepSearch>[2]
  const exactQuery = '  timing d’établissement « α »  '

  function adapter(
    transport: AdapterDeps['transport'],
    authorizeAttempt: AdapterDeps['authorizeAttempt'] = () => true,
    signal = new AbortController().signal,
    proposal: unknown = { query: exactQuery },
  ) {
    return queryStepSearch(location.directory, proposal, {
      authorizeAttempt,
      signal,
      transport,
    })
  }

  for (const [random, first, second] of [
    [0.01, 'tavily', 'tinyfish'],
    [0.99, 'tinyfish', 'tavily'],
  ] as const) {
    test(`adapter chooses ${first}, then sends the exact query once to ${second} on 429`, async () => {
      const events: string[] = []
      const outbounds: SearchOutbound[] = []
      const result = await withSearchRandom(random, () =>
        adapter(
          async (outbound) => {
            const provider = providerOf(outbound)
            events.push(`send:${provider}`)
            outbounds.push(outbound)
            return provider === first
              ? new Response('Untrusted rate-limit text', { status: 429 })
              : success(provider)
          },
          ({ provider, number }, signal) => {
            events.push(`authorize:${number}:${provider}`)
            return !signal.aborted
          },
        ),
      )
      expect(events).toEqual([
        `authorize:1:${first}`,
        `send:${first}`,
        `authorize:2:${second}`,
        `send:${second}`,
      ])
      expect(outbounds).toEqual(
        [first, second].map((id) => ({
          url: providers[id].url,
          method: 'POST',
          redirect: 'error',
          headers: {
            accept:
              id === 'tavily'
                ? 'application/json'
                : 'application/json, text/event-stream',
            'content-type': 'application/json',
            [`x-${id}-access-mode`]: 'keyless',
            ...(id === 'tavily' ? { 'x-client-name': 'opencode2' } : {}),
          },
          body: expectedBody(id, exactQuery),
        })),
      )
      const expected = providers[second].result
      expect(result).toEqual({
        provider: second,
        results: [
          {
            title: expected.title,
            excerpt: expected.content,
            url: expected.url,
          },
        ],
      })
    }, 12_000)
  }

  test('adapter rejects a catalog addition and wire drift, including auth and alternate endpoints', () => {
    expect(searchCatalogReady([{ id: 'tinyfish' }])).toBe(false)
    expect(() =>
      searchCatalogReady([{ id: 'tavily' }, { id: 'tinyfish' }, { id: 'exa' }]),
    ).toThrow('STEP search: protocol rejected')
    const headers = {
      accept: 'application/json',
      b3: `${'0'.repeat(32)}-${'1'.repeat(16)}-1-${'2'.repeat(16)}`,
      traceparent: `00-${'0'.repeat(32)}-${'1'.repeat(16)}-01`,
      'content-type': 'application/json',
      'user-agent': 'opencode/q3-step-search/2.5.1/q3-step-search',
      'x-tavily-access-mode': 'keyless',
      'x-client-name': 'opencode2',
    }
    const raw = expectedBody('tavily', exactQuery)
    expect(
      searchOutbound(
        new Request(providers.tavily.url, { method: 'POST', headers }),
        raw,
        exactQuery,
      ).provider,
    ).toBe('tavily')
    for (const [url, init, body] of [
      ['https://api.tavily.com/search?extra=1', { headers }, raw],
      [
        providers.tavily.url,
        { headers: { ...headers, authorization: 'not-allowed' } },
        raw,
      ],
      [
        providers.tavily.url,
        { headers: { ...headers, 'mcp-session-id': 'not-allowed' } },
        raw,
      ],
      [
        providers.tavily.url,
        { headers },
        expectedBody('tavily', exactQuery.trim()),
      ],
      [providers.tavily.url, { headers }, raw.replace(/}$/, ',"extra":true}')],
    ] as const) {
      expect(() =>
        searchOutbound(
          new Request(url, { ...init, method: 'POST' }),
          body,
          exactQuery,
        ),
      ).toThrow('STEP search: protocol rejected')
    }
  })

  test('adapter denies malformed or credential-bearing proposals and pre-aborted queries before preflight', async () => {
    let gates = 0
    let sends = 0
    const send = async () => {
      sends++
      return success('tavily')
    }
    const gate = () => {
      gates++
      return true
    }
    const signal = new AbortController().signal
    for (const proposal of [
      { query: 'clock skew', providerID: 'tavily' },
      { query: ' '.repeat(3) },
      { query: 'é'.repeat(2049) },
      { query: 'find https://example.invalid/?%61ccess_token=synthetic' },
    ]) {
      await expect(adapter(send, gate, signal, proposal)).rejects.toThrow(
        'STEP search: request rejected',
      )
    }
    await expect(
      adapter(send, gate, AbortSignal.abort(cancelReason)),
    ).rejects.toThrow('STEP search: cancelled')
    expect([gates, sends]).toEqual([0, 0])
  })

  test('adapter denies attempt one or two without a send past the gate', async () => {
    for (const denied of [1, 2]) {
      const gates: number[] = []
      let sends = 0
      await expect(
        adapter(
          async () => {
            sends++
            return new Response(null, { status: 429 })
          },
          ({ number }) => {
            gates.push(number)
            if (number === 2) throw new Error('do not expose callback details')
            return number !== denied
          },
        ),
      ).rejects.toThrow('STEP search: attempt denied')
      expect(gates).toEqual(denied === 1 ? [1] : [1, 2])
      expect(sends).toBe(denied - 1)
    }
  }, 20_000)

  test('adapter never sends a third attempt or follows redirects or non-429 failures', async () => {
    for (const [status, expected, sends] of [
      [429, 'rate limited', 2],
      [402, 'response rejected', 1],
      [307, 'response rejected', 1],
    ] as const) {
      const called: Provider[] = []
      await expect(
        adapter(async (outbound) => {
          called.push(providerOf(outbound))
          return new Response('Do not expose this provider failure', {
            status,
            headers: { location: 'https://alternate.example.invalid/' },
          })
        }),
      ).rejects.toThrow(`STEP search: ${expected}`)
      expect(called).toHaveLength(sends)
      expect(new Set(called).size).toBe(sends)
    }
  }, 30_000)

  test('adapter rejects malformed TinyFish output rather than treating it as empty success', async () => {
    const calls: Provider[] = []
    await expect(
      withSearchRandom(0.99, () =>
        adapter(async (outbound) => {
          calls.push(providerOf(outbound))
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [{ type: 'text', text: 'private provider error' }],
            },
          })
        }),
      ),
    ).rejects.toThrow('STEP search: response rejected')
    expect(calls).toEqual(['tinyfish'])
  }, 12_000)

  test('adapter bounds streamed bytes, cancels an oversized body and never falls back', async () => {
    let cancelled = 0
    let sends = 0
    const chunk = new Uint8Array(64 * 1024).fill(32)
    await expect(
      adapter(async () => {
        sends++
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(chunk)
            },
            cancel() {
              cancelled++
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      }),
    ).rejects.toThrow('STEP search: response too large')
    expect([sends, cancelled]).toEqual([1, 1])
  }, 12_000)

  test('adapter returns bounded untrusted fields and omits unsafe links and metadata', async () => {
    const urls = [
      'javascript:alert(0)',
      'https://userinfo@example.invalid/',
      'https://example.invalid/?access_token=synthetic',
      'https://public.example.invalid/paper',
    ]
    let sends = 0
    const result = await withSearchRandom(0.01, () =>
      adapter(async (outbound) => {
        sends++
        expect(providerOf(outbound)).toBe('tavily')
        return Response.json({
          results: Array.from({ length: 12 }, (_, index) => ({
            url: urls[index % urls.length],
            title: `x\u001b\u202ey${'z'.repeat(400)}`,
            content: 'a'.repeat(3000),
            metadata: { notReturned: true },
          })),
        })
      }),
    )
    expect(sends).toBe(1)
    expect(result.results).toHaveLength(8)
    expect(result.results.slice(0, 4).map(({ url }) => url)).toEqual([
      undefined,
      undefined,
      undefined,
      urls[3],
    ])
    expect(result.results[0]).toEqual({
      title: `x  y${'z'.repeat(252)}`,
      excerpt: 'a'.repeat(2048),
      url: undefined,
    })
  }, 12_000)

  test('adapter abort during preflight cannot forward a late authorization', async () => {
    const stop = new AbortController()
    const started = Promise.withResolvers<AbortSignal>()
    const authorization = Promise.withResolvers<boolean>()
    let sends = 0
    const pending = adapter(
      async () => {
        sends++
        return success('tavily')
      },
      (_attempt, signal) => {
        started.resolve(signal)
        return authorization.promise
      },
      stop.signal,
    )
    try {
      const signal = await waitForStart(started.promise, pending)
      stop.abort(cancelReason)
      expect(signal.aborted).toBe(true)
      await expect(pending).rejects.toThrow('STEP search: cancelled')
    } finally {
      authorization.resolve(true)
    }
    expect(sends).toBe(0)
  }, 12_000)

  test('adapter aborts an in-flight streamed response and does not fail over', async () => {
    const stop = new AbortController()
    const reading = Promise.withResolvers<AbortSignal>()
    const cancelled = Promise.withResolvers<void>()
    let sends = 0
    const pending = adapter(
      async (_outbound, signal) => {
        sends++
        return new Response(
          new ReadableStream(
            {
              pull() {
                reading.resolve(signal)
              },
              cancel() {
                cancelled.resolve()
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { 'content-type': 'application/json' } },
        )
      },
      undefined,
      stop.signal,
    )
    const signal = await waitForStart(reading.promise, pending)
    stop.abort(cancelReason)
    expect(signal.aborted).toBe(true)
    await expect(pending).rejects.toThrow('STEP search: cancelled')
    await beforeDeadline(
      cancelled.promise,
      'Adapter did not cancel the response stream.',
    )
    expect(sends).toBe(1)
  }, 12_000)

  test('adapter deadline aborts an unresponsive transport and discards its late body', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const late = Promise.withResolvers<Response>()
    const discarded = Promise.withResolvers<void>()
    let sends = 0
    const pending = adapter(async (_outbound, signal) => {
      sends++
      started.resolve(signal)
      return late.promise
    })
    try {
      const signal = await waitForStart(started.promise, pending)
      await expect(pending).rejects.toThrow('STEP search: timed out')
      expect(signal.aborted).toBe(true)
      expect(sends).toBe(1)
    } finally {
      late.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              discarded.resolve()
            },
          }),
        ),
      )
    }
    await beforeDeadline(
      discarded.promise,
      'Adapter did not discard a late body.',
    )
  }, 15_000)
}
