import { expect, test } from 'bun:test'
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

async function socket() {
  const root = await mkdtemp(join(tmpdir(), 'q3-sub-'))
  const unix = join(root, 's')
  let opens = 0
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
      if (url.pathname === '/close') return new Response(null, { status: 204 })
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
