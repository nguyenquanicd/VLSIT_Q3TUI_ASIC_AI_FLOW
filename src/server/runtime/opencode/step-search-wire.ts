const endpoints = {
  tavily: 'https://api.tavily.com/search',
  tinyfish: 'https://agent.tinyfish.ai/mcp',
} as const

export type SearchProvider = keyof typeof endpoints

export type SearchOutbound = Readonly<{
  url: (typeof endpoints)[SearchProvider]
  method: 'POST'
  redirect: 'error'
  headers: Readonly<Record<string, string>>
  body: string
}>

export class SearchFailure extends Error {
  constructor(
    reason:
      | 'request rejected'
      | 'worker unavailable'
      | 'protocol rejected'
      | 'attempt denied'
      | 'response rejected'
      | 'response too large'
      | 'rate limited'
      | 'cancelled'
      | 'timed out'
      | 'request failed',
  ) {
    super(`STEP search: ${reason}`)
  }
}

const userAgent = 'opencode/q3-step-search/2.5.1/q3-step-search'

export function searchCatalogReady(providers: readonly { id: string }[]) {
  const ids = new Set(providers.map(({ id }) => id))
  if (
    ids.size !== providers.length ||
    [...ids].some((id) => id !== 'tavily' && id !== 'tinyfish')
  )
    throw new SearchFailure('protocol rejected')
  return ids.size === 2
}

function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
  throw new SearchFailure('response rejected')
}

function jsonRecord(text: string) {
  try {
    return record(JSON.parse(text))
  } catch {
    throw new SearchFailure('response rejected')
  }
}

export function checkSearchReply(provider: SearchProvider, text: string) {
  const reply = jsonRecord(text)
  let results = reply.results
  if (Object.hasOwn(reply, 'error'))
    throw new SearchFailure('response rejected')
  if (provider === 'tinyfish') {
    // TinyFish's SDK parser can turn absent/malformed output into empty results.
    // Distinguish that from a valid empty result and reject tool error messages.
    if (reply.jsonrpc !== '2.0' || reply.id !== 1)
      throw new SearchFailure('response rejected')
    const { content, isError } = record(reply.result)
    if (
      (isError !== undefined && isError !== false) ||
      !Array.isArray(content) ||
      content.length !== 1
    )
      throw new SearchFailure('response rejected')
    const block = record(content[0])
    if (block.type !== 'text' || typeof block.text !== 'string')
      throw new SearchFailure('response rejected')
    results = jsonRecord(block.text).results
  }
  if (!Array.isArray(results)) throw new SearchFailure('response rejected')
  for (const row of results) {
    const item = record(row)
    if (
      typeof item.url !== 'string' ||
      typeof item.title !== 'string' ||
      typeof item[provider === 'tavily' ? 'content' : 'snippet'] !== 'string'
    )
      throw new SearchFailure('response rejected')
  }
}

export function searchOutbound(
  request: Request,
  raw: string,
  query: string,
): { provider: SearchProvider; outbound: SearchOutbound } {
  const provider =
    request.url === endpoints.tavily
      ? 'tavily'
      : request.url === endpoints.tinyfish
        ? 'tinyfish'
        : undefined
  if (!provider || request.method !== 'POST' || request.redirect !== 'follow')
    throw new SearchFailure('protocol rejected')

  const headers = {
    accept:
      provider === 'tavily'
        ? 'application/json'
        : 'application/json, text/event-stream',
    'content-type': 'application/json',
    [`x-${provider}-access-mode`]: 'keyless',
    ...(provider === 'tavily' ? { 'x-client-name': 'opencode2' } : {}),
  }
  const expected = {
    ...headers,
    'user-agent': userAgent,
  }
  const sdkHeaders = new Headers(request.headers)
  const b3 = sdkHeaders.get('b3')
  const trace = sdkHeaders.get('traceparent')
  sdkHeaders.delete('b3')
  sdkHeaders.delete('traceparent')
  let headerCount = 0
  sdkHeaders.forEach(() => {
    headerCount++
  })
  const body = JSON.stringify(
    provider === 'tavily'
      ? { query, search_depth: 'basic', chunks_per_source: 3, max_results: 8 }
      : {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search', arguments: { query } },
        },
  )
  if (
    !b3 ||
    !/^[a-f0-9]{32}-[a-f0-9]{16}-1-[a-f0-9]{16}$/.test(b3) ||
    !trace ||
    !/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/.test(trace) ||
    headerCount !== Object.keys(expected).length ||
    Object.entries(expected).some(
      ([name, value]) => sdkHeaders.get(name) !== value,
    ) ||
    raw !== body
  )
    throw new SearchFailure('protocol rejected')

  return {
    provider,
    // Never forward the SDK Request or its headers, even if they pass checks.
    outbound: Object.freeze({
      url: endpoints[provider],
      method: 'POST',
      redirect: 'error',
      headers: Object.freeze(headers),
      body,
    }),
  }
}
