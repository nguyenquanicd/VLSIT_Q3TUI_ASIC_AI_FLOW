import { addAbortListener } from 'node:events'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStepWebSearch } from '../models/step-web-policy'
import {
  checkSearchReply,
  SearchFailure,
  type SearchOutbound,
  type SearchProvider,
  searchCatalogReady,
  searchOutbound,
} from './step-search-wire'

export const searchDeadlineMs = 10_000
export const maxSearchResponseBytes = 128 * 1024
const maxRequestBytes = 32 * 1024 // Includes JSON escaping of the G2 query.
const selectionPlugin = 'q3-step-search-selection'

type SearchDependencies = {
  signal: AbortSignal
  // The caller rechecks authority and reserves/accounts for this attempt.
  // A denial (or failure to account) must not be reported as success here.
  authorizeAttempt: (
    attempt: Readonly<{ provider: SearchProvider; number: 1 | 2 }>,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>
  // The worker relays through IPC; tests may inject an offline transport.
  // The adapter never uses global fetch.
  transport: (
    outbound: SearchOutbound,
    signal: AbortSignal,
  ) => Promise<Response>
}

async function untilAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>()
  using _listener = addAbortListener(signal, () => reject(signal.reason))
  return await Promise.race([work, promise])
}

function discard(body: ReadableStream<Uint8Array> | null) {
  void body?.cancel().catch(() => {})
}

async function readUtf8(
  response: Request | Response,
  max: number,
  signal: AbortSignal,
) {
  if (!response.body) throw new SearchFailure('protocol rejected')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const part = await untilAbort(reader.read(), signal)
      if (part.done) return text + decoder.decode()
      bytes += part.value.byteLength
      if (bytes > max) throw new SearchFailure('response too large')
      text += decoder.decode(part.value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function inertUrl(value: string) {
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (
    value.length > 2048 ||
    !authority ||
    authority.includes('@') ||
    /[\s\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
  )
    return undefined
  const url = URL.parse(value)
  if (
    !url ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > 2048
  )
    return undefined
  try {
    resolveStepWebSearch({ query: url.href })
    return url.href
  } catch {
    return undefined
  }
}

export function textField(value: string, limit: number) {
  return value
    .slice(0, limit)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .trim()
}

function privateWorker(directory: string) {
  try {
    return (
      process.platform === 'linux' &&
      directory === process.cwd() &&
      directory === process.env.HOME &&
      !lstatSync('/etc/opencode', { throwIfNoEntry: false })
    )
  } catch {
    return false
  }
}

/**
 * Adapter for a dedicated, privately configured worker. The trusted
 * directory is the worker's scratch HOME/cwd, never a project location.
 */
export async function queryStepSearch(
  directory: string,
  proposal: unknown,
  { signal: caller, authorizeAttempt, transport }: SearchDependencies,
) {
  let query: string
  try {
    query = resolveStepWebSearch(proposal)
  } catch {
    throw new SearchFailure('request rejected')
  }
  if (caller.aborted) throw new SearchFailure('cancelled')
  if (
    typeof authorizeAttempt !== 'function' ||
    typeof transport !== 'function' ||
    !privateWorker(directory)
  )
    throw new SearchFailure('worker unavailable')

  const deadline = AbortSignal.timeout(searchDeadlineMs)
  const stop = new AbortController()
  const signal = AbortSignal.any([caller, deadline, stop.signal])
  const location = { directory }
  const sent = new Set<SearchProvider>()
  let querying = false
  let inAttempt = false
  let lastStatus: number | undefined
  let winner: SearchProvider | undefined
  let fault: SearchFailure | undefined

  const guardFetch = async (...[url, init]: Parameters<typeof fetch>) => {
    // Reentrancy must not let two attempts pass the same preflight.
    const ownsAttempt = !inAttempt
    inAttempt = true
    try {
      if (!ownsAttempt || !querying || fault || !init?.signal)
        throw new SearchFailure('protocol rejected')
      const attemptSignal = AbortSignal.any([signal, init.signal])
      attemptSignal.throwIfAborted()
      const request = new Request(url, init)
      const raw = await readUtf8(request, maxRequestBytes, attemptSignal)
      const { provider, outbound } = searchOutbound(request, raw, query)
      if (
        sent.has(provider) ||
        sent.size >= 2 ||
        (sent.size > 0 && lastStatus !== 429)
      )
        throw new SearchFailure('protocol rejected')

      const number = sent.size === 0 ? 1 : 2
      attemptSignal.throwIfAborted()
      let allowed: boolean
      try {
        allowed = await untilAbort(
          Promise.resolve(
            authorizeAttempt({ provider, number }, attemptSignal),
          ),
          attemptSignal,
        )
      } catch {
        throw new SearchFailure('attempt denied')
      }
      if (allowed !== true) throw new SearchFailure('attempt denied')
      attemptSignal.throwIfAborted()
      if (fault) throw fault
      sent.add(provider)
      const response = await untilAbort(
        transport(outbound, attemptSignal).then((response) => {
          if (attemptSignal.aborted) discard(response.body)
          return response
        }),
        attemptSignal,
      )
      if (attemptSignal.aborted) {
        discard(response.body)
        attemptSignal.throwIfAborted()
      }
      lastStatus = response.status
      const reply = await searchTransportReply(
        outbound,
        response,
        attemptSignal,
      )
      if (reply.status === 429) return new Response(null, { status: 429 })
      checkSearchReply(provider, reply.content)
      winner = provider
      return new Response(reply.content, {
        headers: { 'content-type': 'application/json' },
      })
    } catch (error) {
      fault ??=
        error instanceof SearchFailure
          ? error
          : new SearchFailure('request failed')
      // Do not pass transport errors, response bodies or caller reasons to SDK.
      throw fault
    } finally {
      if (ownsAttempt) inAttempt = false
    }
  }

  try {
    const { OpenCode } = await untilAbort(import('@opencode/sdk'), signal)
    signal.throwIfAborted()
    const sdk = await untilAbort(
      OpenCode.create({
        app: {
          name: 'q3-step-search',
          version: '2.5.1',
          channel: 'q3-step-search',
        },
        database: { path: ':memory:' },
        config: {
          directory: join(directory, 'config'),
          project: false,
          claude: false,
          content: JSON.stringify({
            plugins: [
              '-opencode.browser',
              '-opencode.provider.lmstudio',
              '-opencode.provider.ollama',
              '-opencode.provider.vllm',
              '-opencode.websearch.exa',
              '-opencode.websearch.firecrawl',
              '-opencode.websearch.parallel',
            ],
          }),
        },
        instructions: { claude: false },
        models: { fetch: false, snapshot: false },
        fs: { filewatcher: false, fff: false },
        plugins: [
          {
            id: selectionPlugin,
            async setup(ctx) {
              await ctx.websearch.transform((editor) =>
                editor.default.set('random'),
              )
            },
          },
        ],
        log: { emit: () => {} },
        fetch: Object.assign(guardFetch, {
          preconnect() {
            fault ??= new SearchFailure('protocol rejected')
            throw fault
          },
        }),
      }).then((sdk) => {
        if (signal.aborted) void sdk.close().catch(() => {})
        return sdk
      }),
      signal,
    )
    try {
      // Registrations load asynchronously. Refuse any extra provider, even
      // while initializing, and wait for the random selection transform.
      for (;;) {
        signal.throwIfAborted()
        if (fault) throw fault
        const { data: providers } = await sdk.websearch.providers(
          { location },
          { signal },
        )
        if (searchCatalogReady(providers)) {
          const { data: plugins } = await sdk.plugin.list(
            { location },
            { signal },
          )
          if (
            plugins.some(
              ({ id, state }) =>
                id === selectionPlugin && state.status === 'active',
            )
          )
            break
        }
        await untilAbort(Bun.sleep(20), signal)
      }

      signal.throwIfAborted()
      if (fault) throw fault
      querying = true
      const { data } = await sdk.websearch.query(
        { location, query },
        { signal },
      )
      signal.throwIfAborted()
      if (fault) throw fault
      if (!winner || data.providerID !== winner || !Array.isArray(data.results))
        throw new SearchFailure('response rejected')
      return {
        provider: winner,
        // Untrusted strings only; no provider metadata, time, raw response,
        // trusted citations or automatically actionable links.
        results: data.results.slice(0, 8).map(({ title, content, url }) => ({
          title: textField(title ?? '', 256),
          excerpt: textField(content ?? '', 2048),
          url: url === undefined ? undefined : inertUrl(url),
        })),
      }
    } finally {
      querying = false
      stop.abort()
      await untilAbort(sdk.close(), AbortSignal.any([caller, deadline]))
    }
  } catch (error) {
    if (caller.aborted) throw new SearchFailure('cancelled')
    if (deadline.aborted) throw new SearchFailure('timed out')
    if (fault) throw fault
    if (lastStatus === 429) throw new SearchFailure('rate limited')
    if (error instanceof SearchFailure) throw error
    throw new SearchFailure('request failed')
  }
}

/** Project a transport response onto the two permitted IPC reply shapes. */
export async function searchTransportReply(
  outbound: SearchOutbound,
  response: Response,
  signal: AbortSignal,
) {
  let reading = false
  try {
    signal.throwIfAborted()
    if (response.redirected || (response.url && response.url !== outbound.url))
      throw new SearchFailure('response rejected')
    if (response.status === 429) return { status: 429 } as const
    const media = response.headers.get('content-type')?.toLowerCase().trim()
    const encoding = response.headers.get('content-encoding')
    if (
      response.status !== 200 ||
      !media ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(media) ||
      (encoding !== null && encoding !== 'identity') ||
      response.headers.has('mcp-session-id')
    )
      throw new SearchFailure('response rejected')
    reading = true
    const content = await readUtf8(response, maxSearchResponseBytes, signal)
    signal.throwIfAborted()
    return { status: 200, content } as const
  } finally {
    if (!reading) discard(response.body)
  }
}
