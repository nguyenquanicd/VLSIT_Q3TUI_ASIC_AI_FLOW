import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import {
  createServer as createHttpsServer,
  type RequestOptions,
  request,
} from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DetailedPeerCertificate } from 'node:tls'
import { createPinnedStepSearchTransport } from '../../src/server/runtime/models/step-search-transport'
import {
  createStepWebTransport,
  fetchStepWebText,
} from '../../src/server/runtime/models/step-web'
import {
  fetchPublicStepWebText,
  resolveStepWebSearch,
} from '../../src/server/runtime/models/step-web-policy'
import type { SearchOutbound } from '../../src/server/runtime/opencode/step-search-wire'

const publicUrl = 'https://public.example.com/start'
const publicV4 = '93.184.216.34'
const publicV6 = '2606:4700::1111'
const encode = (text: string) => new TextEncoder().encode(text)
const resolvePublic = async () => [publicV4]
const query = 'µm-scale clock skew'
const searchCap = 128 * 1024
const searchBody = (term = query) =>
  JSON.stringify({
    query: term,
    search_depth: 'basic',
    chunks_per_source: 3,
    max_results: 8,
  })
const tavilyPost = () => ({
  url: 'https://api.tavily.com/search' as const,
  method: 'POST' as const,
  redirect: 'error' as const,
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-tavily-access-mode': 'keyless',
    'x-client-name': 'opencode2',
  },
  body: searchBody(),
})
const tinyfishPost = () => ({
  url: 'https://agent.tinyfish.ai/mcp' as const,
  method: 'POST' as const,
  redirect: 'error' as const,
  headers: {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'x-tinyfish-access-mode': 'keyless',
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'search', arguments: { query } },
  }),
})

function response(
  status: number,
  headers: Record<string, string>,
  chunks: Uint8Array[] = [],
  close = () => {},
) {
  return {
    status,
    header: (name: string) => headers[name],
    body: (async function* () {
      yield* chunks
    })(),
    close,
  }
}

test('uses the numeric pin for HTTPS GET, retaining the origin Host and certificate identity', async () => {
  let lookupCalls = 0
  let sent = false
  const transport = createStepWebTransport((options) => {
    expect(options).toMatchObject({
      protocol: 'https:',
      hostname: publicV4,
      port: 443,
      method: 'GET',
      path: '/start?q=term',
      servername: 'public.example.com',
      rejectUnauthorized: true,
      headers: {
        Host: 'public.example.com',
        Accept: 'text/plain, text/html, text/markdown',
        'Accept-Encoding': 'identity',
        Connection: 'close',
      },
    })
    expect(options.lookup).toBeFunction()
    expect(options.agent).not.toBeUndefined()
    expect(options.auth).toBeUndefined()
    const cert = (subjectaltname: string) =>
      ({ subjectaltname }) as DetailedPeerCertificate
    const identity = options.checkServerIdentity
    expect(identity).toBeFunction()
    expect(identity?.(publicV4, cert('DNS:public.example.com'))).toBeUndefined()
    expect(identity?.(publicV4, cert(`IP Address:${publicV4}`))).toBeInstanceOf(
      Error,
    )
    sent = true
    throw new Error('transport detail must not escape')
  })
  await expect(
    fetchStepWebText(`${publicUrl}?q=term#not-sent`, undefined, {
      resolve: async (hostname) => {
        expect(hostname).toBe('public.example.com')
        lookupCalls++
        return [publicV4, publicV6]
      },
      transport,
    }),
  ).rejects.toThrow(/^STEP web: request failed$/)
  expect(lookupCalls).toBe(1)
  expect(sent).toBe(true)
})

function listenOnLoopback(server: ReturnType<typeof createServer>) {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const bound = server.address()
      if (!bound || typeof bound === 'string')
        reject(new Error('Fixture bind failed'))
      else resolve(bound.port)
    })
  })
}

function sniExtension(hello: Buffer): Buffer | undefined {
  // Skip record and handshake headers, legacy version, and random.
  let next = 43
  next += 1 + hello.readUInt8(next) // session ID
  next += 2 + hello.readUInt16BE(next) // cipher suites
  next += 1 + hello.readUInt8(next) // compression methods
  const extensionsEnd = next + 2 + hello.readUInt16BE(next)
  for (next += 2; next < extensionsEnd; ) {
    const type = hello.readUInt16BE(next)
    const size = hello.readUInt16BE(next + 2)
    next += 4
    if (type === 0) return hello.subarray(next, next + size)
    next += size
  }
}

test.each([
  [publicUrl, 'public.example.com'],
  [`https://${publicV4}/start`, undefined],
])(
  'sends SNI only for DNS names in a real ClientHello: %s',
  async (url, name) => {
    let hello = Buffer.alloc(0)
    const server = createServer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        hello = Buffer.concat([hello, chunk])
        if (hello.length < 5 || hello.length < 5 + hello.readUInt16BE(3)) return
        socket.destroy()
      })
    })
    try {
      const port = await listenOnLoopback(server)
      await expect(
        fetchStepWebText(url, undefined, {
          resolve: resolvePublic,
          transport: createStepWebTransport((options, callback) =>
            request({ ...options, hostname: '127.0.0.1', port }, callback),
          ),
          timeoutMs: 1000,
        }),
      ).rejects.toThrow(/^STEP web: request failed$/)
      expect(hello[0]).toBe(22)
      expect(hello[5]).toBe(1)
      const extension = sniExtension(hello)
      if (name) expect(extension?.subarray(5).toString()).toBe(name)
      else expect(extension).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
)

test('real Bun HTTPS honors the origin TLS name and explicit direct agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-step-web-'))
  try {
    const keyPath = join(root, 'key.pem')
    const certPath = join(root, 'cert.pem')
    const generate = Bun.spawn(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-sha256',
        '-days',
        '1',
        '-subj',
        '/CN=public.example.com',
        '-addext',
        'subjectAltName=DNS:public.example.com,DNS:api.tavily.com,IP:127.0.0.1',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
    )
    expect(await generate.exited).toBe(0)
    const [key, cert] = await Promise.all([
      readFile(keyPath),
      readFile(certPath),
    ])
    const requests: unknown[] = []
    const posts: unknown[] = []
    const postReply = {
      status: 200,
      headers: { 'content-type': 'application/json' } as Record<string, string>,
      chunks: ['{"results":[]}'],
      stall: false,
    }
    let responseClosed = Promise.withResolvers<void>()
    const server = createHttpsServer({ key, cert }, (req, res) => {
      if (req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.once('end', () => {
          posts.push([
            req.method,
            req.url,
            req.headers,
            Buffer.concat(chunks).toString(),
          ])
          res.once('close', responseClosed.resolve)
          res.writeHead(postReply.status, postReply.headers)
          for (const chunk of postReply.chunks) res.write(chunk)
          if (!postReply.stall) res.end()
        })
        return
      }
      requests.push([req.method, req.headers.host, req.url])
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('loopback fixture')
    })
    let proxyConnections = 0
    const proxy = createServer((socket) => {
      proxyConnections++
      socket.destroy()
    })
    try {
      const port = await listenOnLoopback(server)
      const proxyPort = await listenOnLoopback(proxy)
      const fetchLocal = (url: string, ca?: Buffer) =>
        fetchStepWebText(url, undefined, {
          resolve: resolvePublic,
          transport: createStepWebTransport((options, callback) => {
            // Change only the socket endpoint and fixture trust, not TLS identity.
            return request(
              { ...options, hostname: '127.0.0.1', port, ca },
              callback,
            )
          }),
          timeoutMs: 1000,
        })
      expect(await fetchLocal(`${publicUrl}?q=fixture#fragment`, cert)).toEqual(
        {
          mediaType: 'text/plain',
          text: 'loopback fixture',
        },
      )
      await expect(
        fetchLocal('https://wrong.example.com/start', cert),
      ).rejects.toThrow(/^STEP web: request failed$/)
      await expect(fetchLocal(publicUrl)).rejects.toThrow(
        /^STEP web: request failed$/,
      )
      await expect(
        fetchLocal(`https://${publicV4}/start`, cert),
      ).rejects.toThrow(/^STEP web: request failed$/)
      expect(requests).toEqual([
        ['GET', 'public.example.com', '/start?q=fixture'],
      ])

      // Enable ambient proxy settings only in a child. Both possible endpoints
      // are loopback sockets; the child gets no inherited environment or secrets.
      const moduleUrl = new URL(
        '../../src/server/runtime/models/step-web.ts',
        import.meta.url,
      )
      const code = `
        import { request } from 'node:https'
        import { readFile } from 'node:fs/promises'
        import { createStepWebTransport, fetchStepWebText } from ${JSON.stringify(moduleUrl.href)}
        import { createPinnedStepSearchTransport } from ${JSON.stringify(new URL('./step-search-transport.ts', moduleUrl).href)}
        const ca = await readFile(${JSON.stringify(certPath)})
        const result = await fetchStepWebText(${JSON.stringify(publicUrl)}, undefined, {
          resolve: async () => [${JSON.stringify(publicV4)}],
          transport: createStepWebTransport((options, callback) =>
            request({ ...options, hostname: '127.0.0.1', port: ${port}, ca }, callback)),
          timeoutMs: 1000,
        })
        if (result.text !== 'loopback fixture') process.exit(1)
        const search = createPinnedStepSearchTransport({
          resolve: async () => [${JSON.stringify(publicV4)}],
          send: (options, callback) =>
            request({ ...options, hostname: '127.0.0.1', port: ${port}, ca }, callback),
          timeoutMs: 1000,
        })
        const reply = await search(${JSON.stringify(tavilyPost())}, new AbortController().signal)
        if (await reply.text() !== '{"results":[]}') process.exit(1)
      `
      const proxyUrl = `http://127.0.0.1:${proxyPort}`
      const child = Bun.spawn([process.execPath, '-e', code], {
        env: {
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          ALL_PROXY: proxyUrl,
          NO_PROXY: '',
          NODE_USE_ENV_PROXY: '1',
        },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      expect(await child.exited).toBe(0)
      expect(proxyConnections).toBe(0)
      expect(requests.at(-1)).toEqual(['GET', 'public.example.com', '/start'])
      expect(requests).toHaveLength(2)
      expect(posts).toEqual([
        [
          'POST',
          '/search',
          {
            ...tavilyPost().headers,
            host: 'api.tavily.com',
            'content-length': String(Buffer.byteLength(searchBody())),
            connection: 'close',
          },
          searchBody(),
        ],
      ])

      const lookedUp: string[] = []
      const dns = Promise.withResolvers<readonly string[]>()
      let headersSeen = Promise.withResolvers<void>()
      let sends = 0
      const search = createPinnedStepSearchTransport({
        resolve: async (host) => {
          lookedUp.push(host)
          return lookedUp.length === 1 ? dns.promise : [publicV4, publicV6]
        },
        send: (options, callback) => {
          sends++
          expect(options.hostname).toBe(publicV4)
          expect(options.port).toBe(443)
          expect(options.servername).toBe(
            options.path === '/search' ? 'api.tavily.com' : 'agent.tinyfish.ai',
          )
          expect(options.auth).toBeUndefined()
          return request(
            { ...options, hostname: '127.0.0.1', port, ca: cert },
            (message) => {
              callback(message)
              headersSeen.resolve()
            },
          )
        },
        timeoutMs: 1000,
      })
      const signal = new AbortController().signal
      const mutable = tavilyPost()
      const snapshotted = search(mutable, signal)
      mutable.body = searchBody('later mutation')
      mutable.headers['x-client-name'] = 'mutated'
      dns.resolve([publicV4])
      expect(await (await snapshotted).text()).toBe('{"results":[]}')
      expect(posts[1]).toEqual(posts[0])

      // The trusted fixture certificate lacks TinyFish's origin name.
      await expect(search(tinyfishPost(), signal)).rejects.toThrow(
        /^STEP search: request failed$/,
      )
      expect(lookedUp).toEqual(['api.tavily.com', 'agent.tinyfish.ai'])
      expect(posts).toHaveLength(2)

      postReply.stall = true
      postReply.status = 429
      postReply.headers = { 'content-type': 'text/html', 'retry-after': '5' }
      postReply.chunks = ['never returned']
      responseClosed = Promise.withResolvers<void>()
      const limited = await search(tavilyPost(), signal)
      expect(limited.status).toBe(429)
      expect(limited.body).toBeNull()
      const limitedHeaders: string[] = []
      limited.headers.forEach((_value, name) => {
        limitedHeaders.push(name)
      })
      expect(limitedHeaders).toEqual([])
      await responseClosed.promise

      const beforeRedirect = sends
      postReply.status = 307
      postReply.headers = { location: tinyfishPost().url }
      responseClosed = Promise.withResolvers<void>()
      await expect(search(tavilyPost(), signal)).rejects.toThrow(
        /^STEP search: response rejected$/,
      )
      await responseClosed.promise
      expect(sends).toBe(beforeRedirect + 1)
      expect(lookedUp.at(-1)).toBe('api.tavily.com')

      postReply.status = 200
      postReply.stall = false
      const rejectedHeaders: Record<string, string>[] = [
        { 'content-type': 'text/event-stream' },
        { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        { 'content-type': 'application/json', 'mcp-session-id': 'fixture' },
      ]
      for (const headers of rejectedHeaders) {
        postReply.headers = headers
        await expect(search(tavilyPost(), signal)).rejects.toThrow(
          /^STEP search: response rejected$/,
        )
      }

      postReply.headers = { 'content-type': 'application/json; charset=utf-8' }
      const atCap = `{"pad":"${'µ'.repeat((searchCap - 10) / 2)}"}`
      expect(Buffer.byteLength(atCap)).toBe(searchCap)
      postReply.chunks = [atCap]
      expect(await (await search(tavilyPost(), signal)).text()).toBe(atCap)
      postReply.chunks = [atCap, ' ']
      await expect(search(tavilyPost(), signal)).rejects.toThrow(
        /^STEP search: response too large$/,
      )
      postReply.headers['content-length'] = String(searchCap + 1)
      await expect(search(tavilyPost(), signal)).rejects.toThrow(
        /^STEP search: response too large$/,
      )

      delete postReply.headers['content-length']
      postReply.chunks = ['not JSON']
      await expect(search(tavilyPost(), signal)).rejects.toThrow(
        /^STEP search: response rejected$/,
      )
      postReply.chunks = ['{"results":[']
      postReply.stall = true
      for (const outcome of ['cancelled', 'timed out']) {
        headersSeen = Promise.withResolvers<void>()
        responseClosed = Promise.withResolvers<void>()
        const caller = new AbortController()
        const pending = search(tavilyPost(), caller.signal)
        void pending.catch(() => {})
        await headersSeen.promise
        if (outcome === 'cancelled') caller.abort(new Error('private reason'))
        await expect(pending).rejects.toThrow(`STEP search: ${outcome}`)
        await responseClosed.promise
      }
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => proxy.close(() => resolve())),
      ])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pinned search rejects noncanonical or credential-bearing requests before DNS', async () => {
  let lookups = 0
  let sends = 0
  let accessorReads = 0
  const search = createPinnedStepSearchTransport({
    resolve: async () => {
      lookups++
      return [publicV4]
    },
    send: () => {
      sends++
      throw new Error('unexpected connection')
    },
  })
  const signal = new AbortController().signal
  const post = tavilyPost()
  const secret = 'Bearer synthetic-fixture-value'
  for (const invalid of [
    { ...post, url: `${post.url}?q=synthetic` },
    { ...post, url: 'https://api.tavily.com:443/search' },
    { ...post, url: 'https://api.tavily.com/other' },
    { ...post, url: 'https://api.example.net/search' },
    { ...post, method: 'GET' },
    { ...post, redirect: 'follow' },
    { ...post, headers: { ...post.headers, authorization: secret } },
    { ...post, headers: { ...post.headers, cookie: 'fixture' } },
    { ...post, headers: { ...post.headers, host: 'api.example.net' } },
    { ...post, headers: { ...post.headers, 'x-client-name': 'other' } },
    { ...post, body: searchBody(secret) },
    { ...post, body: searchBody('é'.repeat(2049)) },
    { ...post, body: `${post.body} ` },
    { ...post, body: post.body.replace('"max_results":8', '"max_results":9') },
    { ...post, body: post.body.replace('{', '{"query":"hidden",') },
    {
      ...tinyfishPost(),
      body: tinyfishPost().body.replace('tools/call', 'initialize'),
    },
    {
      ...tinyfishPost(),
      headers: { ...tinyfishPost().headers, 'mcp-session-id': 'fixture' },
    },
    { ...post, [Symbol('extra')]: 'fixture' },
    {
      ...post,
      get url() {
        accessorReads++
        return post.url
      },
    },
    new Proxy(post, {
      ownKeys() {
        accessorReads++
        return []
      },
    }),
  ]) {
    await expect(search(invalid as SearchOutbound, signal)).rejects.toThrow(
      /^STEP search: protocol rejected$/,
    )
  }
  await expect(search(post, AbortSignal.abort(secret))).rejects.toThrow(
    /^STEP search: cancelled$/,
  )
  expect([lookups, sends, accessorReads]).toEqual([0, 0, 0])
})

test('pinned TinyFish search uses the vetted IPv6 address and rejects a mixed DNS answer', async () => {
  let mixed = true
  const hosts: string[] = []
  const sends: RequestOptions[] = []
  const search = createPinnedStepSearchTransport({
    resolve: async (host) => {
      hosts.push(host)
      return mixed ? [publicV6, '127.0.0.1'] : [publicV6]
    },
    send: (options) => {
      sends.push(options)
      throw new Error('fixture socket failure')
    },
  })
  const signal = new AbortController().signal
  await expect(search(tinyfishPost(), signal)).rejects.toThrow(
    /^STEP search: request failed$/,
  )
  expect(sends).toHaveLength(0)
  mixed = false
  await expect(search(tinyfishPost(), signal)).rejects.toThrow(
    /^STEP search: request failed$/,
  )
  expect(sends).toHaveLength(1)
  expect(sends[0]).toMatchObject({
    protocol: 'https:',
    hostname: publicV6,
    port: 443,
    method: 'POST',
    path: '/mcp',
    servername: 'agent.tinyfish.ai',
    rejectUnauthorized: true,
  })
  expect(sends[0]?.headers).toEqual({
    ...tinyfishPost().headers,
    Host: 'agent.tinyfish.ai',
    'Content-Length': Buffer.byteLength(tinyfishPost().body),
    Connection: 'close',
  })
  expect(hosts).toEqual(['agent.tinyfish.ai', 'agent.tinyfish.ai'])
})

test.each(['cancelled', 'timed out'] as const)(
  'pinned search is %s with pending DNS and never sends on a late answer',
  async (outcome) => {
    const caller = new AbortController()
    const started = Promise.withResolvers<void>()
    const dns = Promise.withResolvers<readonly string[]>()
    let sends = 0
    const search = createPinnedStepSearchTransport({
      timeoutMs: outcome === 'timed out' ? 30 : 1000,
      resolve: () => {
        started.resolve()
        return dns.promise
      },
      send: () => {
        sends++
        throw new Error('late request')
      },
    })
    const pending = search(tavilyPost(), caller.signal)
    await started.promise
    if (outcome === 'cancelled')
      caller.abort(new Error('private caller reason'))
    await expect(pending).rejects.toThrow(`STEP search: ${outcome}`)
    dns.resolve([publicV4])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(sends).toBe(0)
  },
)

test('revalidates relative and cross-origin redirects, pins each send, and returns only text data', async () => {
  const resolved: string[] = []
  const targets: Array<[string, string, string]> = []
  let closed = 0
  const close = () => closed++
  const result = await fetchStepWebText(publicUrl, undefined, {
    resolve: async (hostname) => {
      resolved.push(hostname)
      return [resolved.length === 1 ? publicV4 : publicV6]
    },
    transport: async ({ host, address, path }) => {
      targets.push([host, address, path])
      if (targets.length === 1)
        return response(302, { location: '../second' }, [], close)
      if (targets.length === 2) {
        return response(
          307,
          { location: 'https://different.example.com/final' },
          [],
          close,
        )
      }
      const bytes = encode('<script>untrusted</script>µ')
      return response(
        200,
        { 'content-type': 'text/html; charset="UTF-8"' },
        [bytes.slice(0, -1), bytes.slice(-1)],
        close,
      )
    },
  })
  expect(resolved).toEqual([
    'public.example.com',
    'public.example.com',
    'different.example.com',
  ])
  expect(targets).toEqual([
    ['public.example.com', publicV4, '/start'],
    ['public.example.com', publicV6, '/second'],
    ['different.example.com', publicV6, '/final'],
  ])
  expect(closed).toBe(3)
  expect(result).toEqual({
    mediaType: 'text/html',
    text: '<script>untrusted</script>µ',
  })
})

test.each([
  'http://public.example.com/',
  'file:///tmp/item',
  'https:public.example.com',
  'https:///public.example.com',
  'https://public.example.com:444/',
  'https://name@public.example.com/',
  'https://@public.example.com/',
  'https://public.example.com\\other/',
  'https://localhost/',
  'https://service.local/',
  'https://127.1/',
  'https://2130706433/',
  'https://0x7f000001/',
  'https://[::ffff:127.0.0.1]/',
  'https://[::1]/',
])('rejects %s before even resolving or requesting', async (url) => {
  const unexpected = async () => {
    throw new Error('unexpected I/O')
  }
  await expect(
    fetchStepWebText(url, undefined, {
      resolve: unexpected,
      transport: unexpected,
    }),
  ).rejects.toThrow('destination rejected')
})

test.each([
  '0.1.2.3',
  '10.0.0.1',
  '100.127.255.255',
  '127.0.0.1',
  '168.63.129.16',
  '169.254.169.254',
  '172.31.255.255',
  '192.0.0.9',
  '192.0.2.1',
  '192.168.1.1',
  '198.19.255.255',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '240.0.0.1',
  '::',
  '::1',
  '::ffff:5db8:d822',
  '::ffff:169.254.169.254',
  '64:ff9b::a00:1',
  '100::1',
  '2001::1',
  '2001:db8::1',
  '2002::1',
  '3fff:0fff::1',
  'fc00::1',
  'fe80::1%eth0',
  'ff02::1',
  'not-an-ip',
])(
  'rejects a DNS answer mixing %s with public IPs without a send',
  async (address) => {
    await expect(
      fetchStepWebText(publicUrl, undefined, {
        resolve: async () => [publicV4, address, publicV6],
        transport: async () => {
          throw new Error('unexpected connection')
        },
      }),
    ).rejects.toThrow('destination rejected')
  },
)

test.each([
  'https://private.example.com/',
  '//169.254.169.254/',
  'http://public.example.com/',
])('denies redirect to %s with no second send', async (location) => {
  let sent = 0
  let closed = 0
  await expect(
    fetchStepWebText(publicUrl, undefined, {
      resolve: async (host) =>
        host === 'private.example.com' ? ['10.1.2.3'] : [publicV4],
      transport: async () => {
        sent++
        return response(302, { location }, [], () => closed++)
      },
    }),
  ).rejects.toThrow('destination rejected')
  expect(sent).toBe(1)
  expect(closed).toBe(1)
})

test('bounds redirects and accepts a default-port public IP literal without DNS', async () => {
  let sent = 0
  let verified = 0
  await expect(
    fetchStepWebText(`https://[${publicV6}]:443/start`, undefined, {
      resolve: async () => {
        throw new Error('unexpected DNS')
      },
      async verifyBeforeSend() {
        await Promise.resolve()
        verified++
      },
      beforeSend() {
        expect(verified).toBe(sent + 1)
      },
      transport: async (target) => {
        expect(verified).toBe(sent + 1)
        expect(target.address).toBe(publicV6)
        expect(target.host).toBe(`[${publicV6}]`)
        sent++
        return response(308, { location: '/again' })
      },
    }),
  ).rejects.toThrow('redirect limit exceeded')
  expect(sent).toBe(4)
  expect(verified).toBe(4)
})

test.each([
  ['GET', 'cancelled'],
  ['GET', 'timed out'],
  ['POST', 'cancelled'],
  ['POST', 'timed out'],
] as const)(
  '%s cannot send when %s during the awaited pre-send check',
  async (method, outcome) => {
    const controller = new AbortController()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let dns = 0
    let finalChecks = 0
    let sends = 0
    const dependencies = {
      timeoutMs: 150,
      resolve: async () => {
        dns++
        return [publicV4]
      },
      async verifyBeforeSend() {
        entered.resolve()
        await release.promise
      },
      beforeSend() {
        finalChecks++
      },
    }
    const pending =
      method === 'POST'
        ? createPinnedStepSearchTransport({
            ...dependencies,
            send() {
              sends++
              throw Error('Unexpected send.')
            },
          })(tavilyPost(), controller.signal)
        : fetchStepWebText(`https://${publicV4}/start`, controller.signal, {
            ...dependencies,
            async transport() {
              sends++
              throw Error('Unexpected send.')
            },
          })
    void pending.catch(() => {})
    try {
      await entered.promise
      expect(dns).toBe(method === 'POST' ? 1 : 0)
      if (outcome === 'cancelled') controller.abort()
      await expect(pending).rejects.toThrow(outcome)
    } finally {
      release.resolve()
    }
    await Bun.sleep(0)
    expect(finalChecks).toBe(0)
    expect(sends).toBe(0)
  },
)

test('refuses empty DNS answers and redacts resolver errors', async () => {
  const transport = async () => {
    throw new Error('unexpected connection')
  }
  await expect(
    fetchStepWebText(publicUrl, undefined, {
      resolve: async () => [],
      transport,
    }),
  ).rejects.toThrow('destination rejected')
  await expect(
    fetchStepWebText(publicUrl, undefined, {
      resolve: async () => {
        throw new Error('raw resolver diagnostics')
      },
      transport,
    }),
  ).rejects.toThrow(/^STEP web: request failed$/)
})

test.each([
  [404, 'text/plain', 'identity'],
  [200, 'application/octet-stream', 'identity'],
  [200, 'text/plain', 'gzip'],
  [200, 'text/plain; charset=iso-8859-1', 'identity'],
])(
  'rejects status %s/type %s/encoding %s without consuming the body',
  async (status, type, encoding) => {
    let closed = 0
    let read = 0
    await expect(
      fetchStepWebText(publicUrl, undefined, {
        resolve: resolvePublic,
        transport: async () => ({
          ...response(
            status,
            { 'content-type': type, 'content-encoding': encoding },
            [],
            () => closed++,
          ),
          body: (async function* () {
            read++
            yield encode('must not be read')
          })(),
        }),
      }),
    ).rejects.toThrow('response rejected')
    expect(read).toBe(0)
    expect(closed).toBe(1)
  },
)

test('accepts the exact byte cap, rejects larger advertised or streamed bodies and incomplete text', async () => {
  const cap = 256 * 1024
  const full = encode('x'.repeat(cap))
  const fetchBody = (
    chunks: Uint8Array[],
    headers: Record<string, string> = {},
  ) =>
    fetchStepWebText(publicUrl, undefined, {
      resolve: resolvePublic,
      transport: async () =>
        response(200, { 'content-type': 'text/plain', ...headers }, chunks),
    })
  expect((await fetchBody([full])).text.length).toBe(cap)
  await expect(
    fetchBody([], { 'content-length': `${cap + 1}` }),
  ).rejects.toThrow('response too large')
  await expect(fetchBody([full, encode('x')])).rejects.toThrow(
    'response too large',
  )
  await expect(
    fetchBody([encode('short')], { 'content-length': '6' }),
  ).rejects.toThrow('response rejected')
  await expect(fetchBody([Uint8Array.of(0xff)])).rejects.toThrow(
    /^STEP web: request failed$/,
  )
})

test.each(['cancelled', 'timed out'] as const)(
  'ends pending DNS when %s and never sends after a late answer',
  async (outcome) => {
    const caller = new AbortController()
    const dns = Promise.withResolvers<readonly string[]>()
    let sent = 0
    const pending = fetchStepWebText(publicUrl, caller.signal, {
      timeoutMs: outcome === 'timed out' ? 15 : undefined,
      resolve: () => dns.promise,
      transport: async () => {
        sent++
        return response(200, { 'content-type': 'text/plain' })
      },
    })
    if (outcome === 'cancelled')
      caller.abort(new Error('private caller reason'))
    await expect(pending).rejects.toThrow(`STEP web: ${outcome}`)
    dns.resolve([publicV4])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(sent).toBe(0)
  },
)

test('pre-abort avoids DNS; cancellation during a stalled body closes the response', async () => {
  await expect(
    fetchStepWebText(publicUrl, AbortSignal.abort(), {
      resolve: async () => {
        throw new Error('unexpected DNS')
      },
    }),
  ).rejects.toThrow('cancelled')

  const caller = new AbortController()
  const reading = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let closed = 0
  const pending = fetchStepWebText(publicUrl, caller.signal, {
    resolve: resolvePublic,
    transport: async (_target, signal) => ({
      ...response(200, { 'content-type': 'text/plain' }, [], () => {
        closed++
        expect(signal.aborted).toBe(true)
        finish.resolve()
      }),
      body: (async function* () {
        reading.resolve()
        await finish.promise
        yield encode('late')
      })(),
    }),
  })
  await reading.promise
  caller.abort()
  await expect(pending).rejects.toThrow('cancelled')
  expect(closed).toBe(1)
})

const privateFixture = 'synthetic-private-ticket-123'
const argsRejected = /^STEP web: arguments rejected$/
const queryRejected = /^STEP web: query rejected$/
const destinationRejected = /^STEP web: destination rejected$/
const researchUrl = 'https://research.example.net/articles/clock%20trees'
const redirectUrl =
  'https://papers.example.org/archive/%E6%8A%80%E8%A1%93?q=EDA'

test('returns novel and multilingual public research queries unchanged, up to 4 KiB', () => {
  for (const query of [
    '  Compare directional via enclosures for staggered 2.5D microbumps  ',
    'クロックツリーの遅延と配線容量 — مقالات عن تخطيط الدارات',
    'source impedance vs. phase noise: ±0.5 dB, 100% nominal load',
    'é'.repeat(2048),
  ]) {
    expect(resolveStepWebSearch({ query })).toBe(query)
  }
  expect(() => resolveStepWebSearch({ query: 'é'.repeat(2049) })).toThrow(
    queryRejected,
  )
})

test('rejects nonexact proposal shapes without I/O or reading properties', async () => {
  let lookups = 0
  let sends = 0
  let propertyReads = 0
  const dependencies = {
    resolve: async () => {
      lookups++
      return [publicV4]
    },
    transport: async () => {
      sends++
      return response(200, { 'content-type': 'text/plain' })
    },
  }
  const invalidFor = (field: 'query' | 'url', value: string) => [
    null,
    [],
    {},
    value,
    { id: 'retired-choice' },
    { [field]: '' },
    { [field]: ' \t' },
    { [field]: 1 },
    { [field]: [value] },
    { [field]: value, headers: {} },
    { [field]: value, body: privateFixture },
    { [field]: value, context: privateFixture },
    { [field]: value, [Symbol('extra')]: privateFixture },
    Object.defineProperty({ [field]: value }, 'extra', {
      value: privateFixture,
    }),
    Object.defineProperty({}, field, { value }),
    Object.create({ [field]: value }),
    {
      get [field]() {
        propertyReads++
        return value
      },
    },
    new Proxy(
      { [field]: value },
      {
        ownKeys() {
          propertyReads++
          throw new Error(privateFixture)
        },
      },
    ),
  ]
  for (const proposal of invalidFor('query', 'clock phase noise')) {
    expect(() => resolveStepWebSearch(proposal)).toThrow(argsRejected)
  }
  for (const proposal of invalidFor('url', researchUrl)) {
    await expect(
      fetchPublicStepWebText(proposal, undefined, dependencies),
    ).rejects.toThrow(argsRejected)
  }
  expect([lookups, sends, propertyReads]).toEqual([0, 0, 0])
})

test('rejects recognizable secrets and malformed text in search without echoing inputs', () => {
  for (const query of [
    `find logs using Bearer ${privateFixture}`,
    `password=${privateFixture}`,
    'explain sk-syntheticFixtureOnly',
    '-----BEGIN OPENSSH PRIVATE KEY----- placeholder',
    '-----BEGIN PGP PRIVATE KEY BLOCK----- placeholder',
    'find https://papers.example.org/?%61ccess_token=synthetic',
    'clock\u0000skew',
    'clock\ud800skew',
  ]) {
    expect(() => resolveStepWebSearch({ query })).toThrow(queryRejected)
  }
})

test('fetches an independent public URL and revalidates cross-origin and relative redirects', async () => {
  const lookups: string[] = []
  const sends: unknown[] = []
  let closed = 0
  const dependencies = {
    resolve: async (hostname) => {
      lookups.push(hostname)
      return [lookups.length === 1 ? publicV4 : publicV6]
    },
    transport: async (target) => {
      sends.push(target)
      const close = () => closed++
      if (sends.length === 1)
        return response(302, { location: redirectUrl }, [], close)
      if (sends.length === 2)
        return response(307, { location: '../final?q=clock+skew' }, [], close)
      return response(
        200,
        { 'content-type': 'text/html' },
        [encode('<script>untrusted result</script>')],
        close,
      )
    },
  } satisfies NonNullable<Parameters<typeof fetchPublicStepWebText>[2]>
  const proposal = { url: researchUrl }
  const pending = fetchPublicStepWebText(proposal, undefined, dependencies)
  proposal.url = `https://${privateFixture}.example.net/`
  expect(await pending).toEqual({
    mediaType: 'text/html',
    text: '<script>untrusted result</script>',
  })
  expect(lookups).toEqual([
    'research.example.net',
    'papers.example.org',
    'papers.example.org',
  ])
  expect(sends).toEqual([
    {
      hostname: 'research.example.net',
      host: 'research.example.net',
      address: publicV4,
      path: '/articles/clock%20trees',
    },
    {
      hostname: 'papers.example.org',
      host: 'papers.example.org',
      address: publicV6,
      path: '/archive/%E6%8A%80%E8%A1%93?q=EDA',
    },
    {
      hostname: 'papers.example.org',
      host: 'papers.example.org',
      address: publicV6,
      path: '/final?q=clock+skew',
    },
  ])
  expect(closed).toBe(3)
})

test('rejects credential-bearing URLs and oversized or non-HTTPS URLs before DNS', async () => {
  let lookups = 0
  let sends = 0
  for (const url of [
    researchUrl.replace('https:', 'http:'),
    `${researchUrl}/${'a'.repeat(8192)}`,
    `https://user:${privateFixture}@research.example.net/`,
    `${researchUrl}?password=${privateFixture}`,
    `${researchUrl}?%2561ccess_token=${privateFixture}`,
    `${researchUrl}/%73k-syntheticFixtureOnly/../final`,
    `${researchUrl}#-----BEGIN%20OPENSSH%20PRIVATE%20KEY-----`,
    `${researchUrl}?q=%FF&x-amz-signature=${privateFixture}`,
    `${researchUrl}?q=%FF%26%70assword%3D${privateFixture}`,
  ]) {
    await expect(
      fetchPublicStepWebText({ url }, undefined, {
        resolve: async () => {
          lookups++
          return [publicV4]
        },
        transport: async () => {
          sends++
          return response(200, { 'content-type': 'text/plain' })
        },
      }),
    ).rejects.toThrow(destinationRejected)
  }
  expect([lookups, sends]).toEqual([0, 0])
})

test('rejects credential-bearing redirects before the next DNS lookup or send', async () => {
  for (const location of [
    `/download?%74oken=${privateFixture}`,
    `/download?q=Bearer+${privateFixture}`,
    `/download?q=-----BEGIN%2520PRIVATE%2520KEY-----`,
    `${redirectUrl}&x-goog-signature=${privateFixture}`,
    `//name:${privateFixture}@papers.example.org/archive`,
  ]) {
    const lookups: string[] = []
    let sent = 0
    let closed = 0
    await expect(
      fetchPublicStepWebText({ url: researchUrl }, undefined, {
        resolve: async (host) => {
          lookups.push(host)
          return [publicV4]
        },
        transport: async () => {
          sent++
          return response(302, { location }, [], () => closed++)
        },
      }),
    ).rejects.toThrow(destinationRejected)
    expect(lookups).toEqual(['research.example.net'])
    expect([sent, closed]).toEqual([1, 1])
  }
})

test('fetch policy retains G1 DNS denial for a redirect without recognizable credentials', async () => {
  let lookups = 0
  let sent = 0
  await expect(
    fetchPublicStepWebText({ url: researchUrl }, undefined, {
      resolve: async () =>
        ++lookups === 1 ? [publicV4] : [publicV4, '10.1.2.3'],
      transport: async () => {
        sent++
        return response(302, { location: redirectUrl })
      },
    }),
  ).rejects.toThrow(destinationRejected)
  expect([lookups, sent]).toEqual([2, 1])
})
