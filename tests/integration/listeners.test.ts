import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../../src/api/error'
import type { ClientEvent } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

test('real settings conflict includes the submitted target and current revision', async () => {
  const { serveProject } = await import('../../src/server/ipc/server')
  const root = await mkdtemp(join(tmpdir(), 'q3-rev-'))
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = join(root, 'home')
  try {
    const project = await initializeProject(root)
    const state = ProjectState.open(root)
    const unix = join(root, 's')
    const server = serveProject(unix, project, state, () => {})
    try {
      const client = await connectProject(unix)
      try {
        const { revision } = await client.settings.get('session')
        const updated = await client.settings.apply({
          layer: 'session',
          revision,
          edits: [
            { op: 'set', path: ['execution', 'max_step_loops'], value: 12 },
          ],
        })
        expect(updated.settings.revision).not.toBe(revision)
        await expect(
          client.settings.apply({ layer: 'session', revision, edits: [] }),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          details: {
            target: { kind: 'settings', id: 'session', revision },
            currentRevision: updated.settings.revision,
          },
        })
      } finally {
        await client.close()
      }
    } finally {
      await server.stop(true)
      state.close()
    }
  } finally {
    if (previous === undefined) delete process.env.Q3STUDIO_HOME
    else process.env.Q3STUDIO_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

async function until(ready: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (ready()) return
    await Bun.sleep(10)
  }
  throw Error('Timed out waiting for client events.')
}

const target = { kind: 'result', id: 'run', revision: 'shown' }
const conflict = { target, currentRevision: 'latest' }

async function socket(
  onClose?: (disconnect: () => void) => Response | Promise<Response>,
  onEnd?: () => Response | Promise<Response>,
) {
  const root = await mkdtemp(join(tmpdir(), 'q3-sub-'))
  const unix = join(root, 's')
  let opens = 0
  let endRequests = 0
  let stream: ReadableStreamDefaultController<Uint8Array>
  let revision = 0
  const session = { id: 'session', startedAt: new Date().toISOString() }
  function send(value: unknown) {
    stream.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`),
    )
  }
  const server = Bun.serve({
    unix,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/events') {
        opens++
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller
              send({
                session,
                info: { id: 'client', access: 'manager' },
                project: { id: 'project', name: 'test', path: root },
                token: 'local',
              })
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (request.headers.get('authorization') !== 'Bearer local')
        return new Response(null, { status: 401 })
      if (request.method === 'POST' && url.pathname === '/close')
        return (
          onClose?.(() => stream.close()) ?? new Response(null, { status: 204 })
        )
      if (request.method === 'POST' && url.pathname === '/end-session') {
        endRequests++
        if (onEnd) return onEnd()
      }
      if (url.pathname === '/review/getResult') {
        const input = JSON.parse(url.searchParams.get('input') ?? 'null')
        const details =
          input.stepRunId === 'run'
            ? conflict
            : {
                ...conflict,
                target: { ...target, id: input.stepRunId, internal: true },
                location: { path: 'STEP.md', line: 3 },
                settingsDiagnostics: [{ path: 42 }],
                internal: true,
              }
        return Response.json(
          { code: 'CONFLICT', message: 'Result changed.', details },
          { status: 409 },
        )
      }
      return new Response(null, { status: 404 })
    },
  })
  return {
    unix,
    opens: () => opens,
    endRequests: () => endRequests,
    update: () =>
      send({
        type: 'project.changed',
        revision: ++revision,
        areas: ['project'],
      }),
    end: () =>
      send({
        type: 'session.ended',
        sessionId: session.id,
        revision: ++revision,
      }),
    async close() {
      await server.stop(true)
      await rm(root, { recursive: true, force: true })
    },
  }
}

function bounded<T>(promise: Promise<T>, description: string) {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(Error(description)), 2000)
  return Promise.race([promise, timeout.promise]).finally(() =>
    clearTimeout(timer),
  )
}

function gatedResponse() {
  const requested = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  return {
    requested: () =>
      bounded(requested.promise, 'Timed out waiting for the request.'),
    acknowledge: () => acknowledge.resolve(),
    async respond() {
      requested.resolve()
      await acknowledge.promise
      return new Response(null, { status: 204 })
    },
  }
}

function observeStream(unix: string) {
  let pending:
    | { resolve: (outcome: 'drained' | 'cancelled') => void; frame: string }
    | undefined
  const fetch = Bun.fetch
  async function observeFetch(...args: Parameters<typeof fetch>) {
    const [input, init] = args
    const response = await fetch(...args)
    if (
      input !== 'http://localhost/events' ||
      !init ||
      !('unix' in init) ||
      init.unix !== unix ||
      !response.body
    )
      return response
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            // With no read-ahead, the next pull proves the client handled the
            // complete event and asked to drain another one before the ACK.
            if (pending?.frame.includes('\n\n')) {
              pending.resolve('drained')
              pending = undefined
            }
            const { done, value } = await reader.read()
            if (done) controller.close()
            else {
              if (pending) {
                pending.frame += decoder.decode(value, { stream: true })
              }
              controller.enqueue(value)
            }
          },
          cancel() {
            pending?.resolve('cancelled')
            pending = undefined
            return reader.cancel()
          },
        },
        { highWaterMark: 0 },
      ),
      { status: response.status, headers: response.headers },
    )
  }
  const watch = spyOn(Bun, 'fetch').mockImplementation(
    Object.assign(observeFetch, { preconnect: fetch.preconnect }),
  )
  return {
    async update(send: () => void) {
      const observed = Promise.withResolvers<'drained' | 'cancelled'>()
      pending = { resolve: observed.resolve, frame: '' }
      send()
      expect(
        await bounded(observed.promise, 'Timed out observing the SSE reader.'),
      ).toBe('drained')
    },
    restore: () => watch.mockRestore(),
  }
}

test('explicit close drains SSE and does not deliver an in-flight End Session acknowledgement', async () => {
  const closeReply = gatedResponse()
  const endReply = gatedResponse()
  const peer = await socket(closeReply.respond, endReply.respond)
  const stream = observeStream(peer.unix)
  let closing: Promise<void> | undefined
  let ending: Promise<void> | undefined
  try {
    const client = await connectProject(peer.unix)
    const seen: ClientEvent[] = []
    client.subscribe((event) => seen.push(event))
    ending = client.project.endSession({ sessionId: client.project.session.id })
    await endReply.requested()
    closing = client.close()
    await closeReply.requested()
    expect(client.connectionState).toBe('disconnected')
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    })
    await expect(
      client.project.endSession({ sessionId: client.project.session.id }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(peer.endRequests()).toBe(1)
    endReply.acknowledge()
    await ending
    await stream.update(peer.update)
    await stream.update(peer.end)
    expect(seen).toEqual([])
    expect(peer.opens()).toBe(1)
    closeReply.acknowledge()
    await closing
    await client.close()
    expect(client.connectionState).toBe('disconnected')
    expect(seen).toEqual([])
    expect(peer.opens()).toBe(1)
  } finally {
    closeReply.acknowledge()
    endReply.acknowledge()
    await Promise.allSettled([closing, ending])
    stream.restore()
    await peer.close()
  }
})

for (const [mode, expected] of [
  ['after close', []],
  ['buffered reentrant', ['buffered']],
  ['live reentrant', ['first']],
] as const) {
  test(`explicit close stops listener delivery: ${mode}`, async () => {
    const closeReply = gatedResponse()
    const peer = await socket(closeReply.respond)
    const stream = observeStream(peer.unix)
    let client: Awaited<ReturnType<typeof connectProject>> | undefined
    let closing: Promise<void> | undefined
    const seen: string[] = []
    try {
      const connection = await connectProject(peer.unix)
      client = connection
      if (mode === 'live reentrant') {
        connection.subscribe(() => {
          seen.push('first')
          closing = connection.close()
        })
        connection.subscribe(() => seen.push('second'))
        await stream.update(peer.update)
      } else {
        await stream.update(peer.update)
        await stream.update(peer.update)
        if (mode === 'buffered reentrant') {
          connection.subscribe(() => {
            seen.push('buffered')
            closing ??= connection.close()
          })
        } else {
          closing = connection.close()
        }
      }
      await closeReply.requested()
      connection.subscribe(() => seen.push('late'))
      expect(seen).toEqual([...expected])
      expect(connection.connectionState).toBe('disconnected')
      await stream.update(peer.update)
      closeReply.acknowledge()
      await closing
      expect(seen).toEqual([...expected])
      expect(peer.opens()).toBe(1)
    } finally {
      closeReply.acknowledge()
      await (closing ?? client?.close())?.catch(() => {})
      stream.restore()
      await peer.close()
    }
  })
}

test('normal End Session acknowledgement still replays terminal events to a late listener', async () => {
  const peer = await socket(
    undefined,
    () => new Response(null, { status: 204 }),
  )
  try {
    const client = await connectProject(peer.unix)
    await client.project.endSession({ sessionId: client.project.session.id })
    await client.close()
    const seen: ClientEvent[] = []
    client.subscribe((event) => seen.push(event))
    expect(seen).toEqual([
      {
        type: 'session.ended',
        sessionId: client.project.session.id,
        revision: 1,
      },
      { type: 'connection.changed', state: 'disconnected' },
    ])
    expect(peer.endRequests()).toBe(1)
    expect(peer.opens()).toBe(1)
  } finally {
    await peer.close()
  }
})

for (const { status, code, message, detached } of [
  {
    status: 401,
    code: 'PERMISSION_DENIED',
    message: 'Client disconnected',
    detached: true,
  },
  {
    status: 401,
    code: 'PERMISSION_DENIED',
    message: 'Invalid credentials',
    detached: false,
  },
  {
    status: 401,
    code: 'CONFLICT',
    message: 'Client disconnected',
    detached: false,
  },
  {
    status: 403,
    code: 'PERMISSION_DENIED',
    message: 'Client disconnected',
    detached: false,
  },
]) {
  test(`explicit close ${detached ? 'accepts' : 'rejects'} ${status} ${code}: ${message}`, async () => {
    let requests = 0
    const peer = await socket((disconnect) => {
      requests++
      disconnect()
      return Response.json({ code, message }, { status })
    })
    try {
      const client = await connectProject(peer.unix)
      if (detached) await client.close()
      else await expect(client.close()).rejects.toMatchObject({ code, message })
      expect(client.connectionState).toBe('disconnected')
      await expect(client.getSnapshot()).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      })
      await client.close()
      expect(requests).toBe(1)
      expect(peer.opens()).toBe(1)
    } finally {
      await peer.close()
    }
  })
}

test('live listener failures leave peers, unsubscribe and the original stream intact', async () => {
  const peer = await socket()
  try {
    const client = await connectProject(peer.unix)
    try {
      const seen: ClientEvent[] = []
      let calls = 0
      const unsubscribe = client.subscribe(() => {
        calls++
        throw Error('Subscriber failed')
      })
      client.subscribe(async () => {
        throw Error('Async subscriber failed')
      })
      client.subscribe((event) => seen.push(event))
      peer.update()
      peer.update()
      await until(() => seen.length >= 2)
      unsubscribe()
      peer.update()
      await until(() => seen.length >= 3)
      expect(calls).toBe(2)
      expect(
        seen.map((event) =>
          event.type === 'project.changed' ? event.revision : event.type,
        ),
      ).toEqual([1, 2, 3])
      expect(peer.opens()).toBe(1)
      expect(client.connectionState).toBe('connected')
      peer.end()
      await until(() => client.connectionState === 'disconnected')
      expect(seen.slice(3).map((event) => event.type)).toEqual([
        'session.ended',
        'connection.changed',
      ])
    } finally {
      await client.close()
    }
  } finally {
    await peer.close()
  }
})

test('buffered replay continues after a throw and drains once', async () => {
  const peer = await socket()
  try {
    const client = await connectProject(peer.unix)
    try {
      peer.update()
      peer.update()
      peer.end()
      await until(() => client.connectionState === 'disconnected')
      const seen: string[] = []
      const off = client.subscribe((event) => {
        seen.push(event.type)
        if (seen.length === 1) throw Error('First buffered callback failed')
      })
      off()
      client.subscribe(() => seen.push('duplicate'))
      expect(seen).toEqual([
        'project.changed',
        'project.changed',
        'session.ended',
        'connection.changed',
      ])
    } finally {
      await client.close()
    }
  } finally {
    await peer.close()
  }
})

test('conflict targets and revisions survive a malformed optional diagnostic', async () => {
  const peer = await socket()
  try {
    const client = await connectProject(peer.unix)
    try {
      for (const stepRunId of ['run', 'other']) {
        const error: unknown = await client.review
          .getResult({ stepRunId, revision: 'shown' })
          .catch((reason: unknown) => reason)
        expect(error).toBeInstanceOf(ApiError)
        if (!(error instanceof ApiError)) throw Error('Expected an API error')
        expect(error.code).toBe('CONFLICT')
        expect(error.message).toBe('Result changed.')
        expect(error.details).toEqual(
          stepRunId === 'run'
            ? conflict
            : {
                target: { ...target, id: stepRunId },
                currentRevision: 'latest',
                location: { path: 'STEP.md', line: 3 },
              },
        )
      }
    } finally {
      await client.close()
    }
  } finally {
    await peer.close()
  }
})
