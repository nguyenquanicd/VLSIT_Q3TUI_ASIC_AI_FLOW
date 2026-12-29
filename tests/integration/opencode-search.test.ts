import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import {
  requireSearchIsolation,
  runSearchChild,
  searchChildDirectory,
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
  }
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
}
