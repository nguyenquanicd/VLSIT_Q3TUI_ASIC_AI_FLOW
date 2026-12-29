import type {
  SearchOutbound,
  SearchProvider,
} from '../../src/server/runtime/opencode/step-search-wire'

export function expectedOutbound(
  provider: SearchProvider,
  query: string,
): SearchOutbound {
  const tavily = provider === 'tavily'
  return {
    url: tavily
      ? 'https://api.tavily.com/search'
      : 'https://agent.tinyfish.ai/mcp',
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      accept: tavily
        ? 'application/json'
        : 'application/json, text/event-stream',
      ...(tavily
        ? { 'x-tavily-access-mode': 'keyless', 'x-client-name': 'opencode2' }
        : { 'x-tinyfish-access-mode': 'keyless' }),
    },
    body: JSON.stringify(
      tavily
        ? { query, search_depth: 'basic', chunks_per_source: 3, max_results: 8 }
        : {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'search', arguments: { query } },
          },
    ),
  }
}

export function providerReply(provider: SearchProvider) {
  const url = `https://${provider}.example.invalid/setup`
  const tavily = provider === 'tavily'
  const text = {
    results: [
      {
        title: 'Setup time',
        url,
        [tavily ? 'content' : 'snippet']: 'Stable input before the clock edge.',
      },
    ],
  }
  return Response.json(
    tavily
      ? text
      : {
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: JSON.stringify(text) }] },
        },
  )
}

if (import.meta.main && process.send) {
  process.once('message', ({ query }: { query: string }) => {
    const send = (attempt: number, provider: SearchProvider, text = query) =>
      process.send?.({
        type: 'send',
        attempt,
        outbound: expectedOutbound(provider, text),
      })
    if (query === 'exit') process.exit(1)
    if (query === 'disconnect') return process.disconnect?.()
    if (query === 'unexpected result')
      return process.send?.({
        type: 'done',
        result: { provider: 'tavily', results: [] },
      })
    if (query === 'oversize') return send(1, 'tavily', 'x'.repeat(33 * 1024))
    if (query === 'wrong query')
      return send(1, 'tavily', 'Not the validated query')
    if (query === 'overlap') {
      send(1, 'tavily')
      send(2, 'tinyfish')
      return
    }
    if (query === 'foreign error')
      return process.send?.({ type: 'failed', reason: 'arbitrary child text' })
    process.on('message', () => {
      if (query === 'invalid result')
        return process.send?.({
          type: 'done',
          result: {
            provider: 'tavily',
            results: [{ title: 'x'.repeat(257), excerpt: '' }],
          },
        })
      send(2, query === 'duplicate after limit' ? 'tavily' : 'tinyfish')
    })
    send(1, 'tavily')
  })
}
