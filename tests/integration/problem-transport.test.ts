import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Problem } from '../../src/api/problems'
import type { ClientEvent, ProjectSnapshot } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { problemRequest } from '../../src/server/application/problem-requests'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

async function until(ready: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (ready()) return
    await Bun.sleep(10)
  }
  throw Error('Timed out waiting for project synchronization.')
}

test('Problems validates filters and preserves opaque cursors', async () => {
  const api = {
    async list() {
      return { items: [] }
    },
    get(): never {
      throw Error('Unexpected lookup')
    },
  }
  for (const filter of [
    null,
    [],
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { cursor: '' },
    { severity: 'fatal' },
    { executionId: 4 },
    { flow: { id: 'chip', source: { kind: 'site' } } },
    { flow: { id: 'chip', source: { kind: 'user', siteId: 'lab' } } },
    { access: 'manager' },
  ]) {
    await expect(
      problemRequest('GET /problems/list', filter, api),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  await expect(
    problemRequest('GET /problems/get', ' ', api),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(
    problemRequest('POST /problems/get', 'p', api),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const filter = {
    flow: { id: 'chip', source: { kind: 'site', siteId: 'lab' } },
    executionId: 'e',
    severity: 'info',
    cursor: 'a+b/c=',
    limit: 1,
  } as const
  await problemRequest(
    'GET /problems/list',
    { ...filter, flow: { ...filter.flow, kind: 'flow' } },
    {
      ...api,
      async list(input) {
        expect(input).toEqual(filter)
        return { items: [] }
      },
    },
  )
})

test('real project broadcasts settings diagnostics and clears only the repaired ID', async () => {
  const { serveProject } = await import('../../src/server/ipc/server')
  const root = await mkdtemp(join(tmpdir(), 'q3-p-'))
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = join(root, 'home')
  try {
    const project = await initializeProject(root)
    const state = ProjectState.open(root)
    const socket = join(root, 's')
    const server = serveProject(socket, project, state, () => {})
    const clients: Awaited<ReturnType<typeof connectProject>>[] = []
    try {
      const manager = await connectProject(socket)
      clients.push(manager)
      const observer = await connectProject(socket)
      clients.push(observer)
      const events: ClientEvent[] = []
      observer.subscribe((event) => events.push(event))
      const before = await manager.getSnapshot()
      const config = join(root, '.q3studio', 'config.yaml')
      await writeFile(config, 'execution: {max_step_loops: 0}')
      const invalid = await manager.getSnapshot()
      expect(invalid.problems.errors).toBeGreaterThan(before.problems.errors)
      const list = await observer.problems.list({ severity: 'error' })
      const row = list.items.find(
        (p) => p.target.kind === 'setting' && p.target.layer === 'project',
      )
      if (!row) throw Error('Missing project setting problem.')
      expect(row).not.toHaveProperty('actions')
      expect((await observer.problems.get(row.id)).actions).toContain(
        'open_settings',
      )
      await until(() =>
        events.some(
          (e) => e.type === 'problems.updated' && e.problem.id === row.id,
        ),
      )
      expect(
        events.find(
          (e) => e.type === 'problems.updated' && e.problem.id === row.id,
        ),
      ).toMatchObject({ counts: invalid.problems, problem: row })
      await writeFile(config, 'execution: {max_step_loops: 3}')
      expect((await manager.getSnapshot()).problems).toEqual(before.problems)
      await until(() =>
        events.some((e) => e.type === 'problems.cleared' && e.id === row.id),
      )
      await expect(observer.problems.get(row.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      await expect(
        observer.problems.list(undefined, { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()))
      await server.stop(true)
      state.close()
    }
  } finally {
    if (previous === undefined) delete process.env.Q3STUDIO_HOME
    else process.env.Q3STUDIO_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

// Exercise wire failures and timing that a conforming server cannot reproduce on demand.
test('snapshot races, malformed events and restored access over a local socket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-sync-'))
  const unix = join(root, 's')
  const project = { id: 'project', name: 'Chip', path: root }
  const session = { id: 'session', startedAt: new Date().toISOString() }
  const totals = { byCurrency: [], unknownCalls: 0 }
  const snapshot: ProjectSnapshot = {
    project,
    session,
    revision: 0,
    access: 'manager',
    selectedFlow: null,
    execution: null,
    hasExecutionHistory: false,
    pendingTickets: [],
    pendingApprovals: [],
    tools: [],
    assistantSessionId: 'chat',
    usage: { session: totals, project: totals },
    problems: { errors: 0, warnings: 0 },
  }
  const flow = { id: 'chip', source: { kind: 'project' } } as const
  const problem: Problem = {
    id: 'a+b/?',
    severity: 'error',
    affected: 'chip',
    code: 'INVALID',
    message: 'Invalid definition',
    scope: { flow, stepIds: ['rtl.lint'] },
    location: { path: 'FLOW.md', line: 1, column: 1 },
    target: { kind: 'definition', definition: { ...flow, kind: 'flow' } },
  }
  let reply: unknown = { items: [problem] }
  const events: ClientEvent[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  function emit(event: unknown) {
    if (!stream) throw Error('Expected an open event stream.')
    stream.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    )
  }
  let opens = 0
  let reads = 0
  let end = false
  let badCounts = false
  const server = Bun.serve({
    unix,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/events') {
        if (opens && request.headers.get('x-q3-session') !== session.id)
          return new Response(null, { status: 403 })
        if (end)
          return Response.json(
            { code: 'CONFLICT', message: 'Ended' },
            { status: 409 },
          )
        opens++
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller
              emit({
                project,
                session,
                info: {
                  id: String(opens),
                  access: opens === 1 ? 'manager' : 'read_only',
                },
                token: `token-${opens}`,
              })
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (request.headers.get('authorization') !== `Bearer token-${opens}`)
        return new Response(null, { status: 401 })
      if (url.pathname === '/snapshot') {
        reads++
        if (reads === 1) {
          emit({
            type: 'problems.updated',
            revision: 1,
            problem,
            counts: { errors: 1, warnings: 0 },
          })
          await until(() => events.some((e) => e.type === 'problems.updated'))
          return Response.json(snapshot)
        }
        if (badCounts)
          return Response.json({
            ...snapshot,
            revision: 1,
            problems: { errors: -1, warnings: 0 },
          })
        if (opens > 1) {
          emit({
            type: 'problems.cleared',
            revision: 2,
            id: problem.id,
            counts: snapshot.problems,
          })
          return Response.json({
            ...snapshot,
            revision: 2,
            access: 'read_only',
          })
        }
        return Response.json({
          ...snapshot,
          revision: 1,
          problems: { errors: 1, warnings: 0 },
        })
      }
      if (
        url.pathname === '/problems/get' &&
        url.searchParams.get('input') !== JSON.stringify(problem.id)
      )
        return new Response(null, { status: 400 })
      if (url.pathname === '/close') return new Response(null, { status: 204 })
      return Response.json(reply)
    },
  })
  try {
    const client = await connectProject(unix)
    try {
      client.subscribe((event) => events.push(event))
      const snapshots = await Promise.all([
        client.getSnapshot(),
        client.getSnapshot(),
      ])
      expect(snapshots.map((s) => s.problems.errors)).toEqual([1, 1])
      expect(reads).toBe(2)
      badCounts = true
      const unavailable = { code: 'UNAVAILABLE' }
      await expect(client.getSnapshot()).rejects.toMatchObject(unavailable)
      badCounts = false
      expect((await client.problems.list()).items).toEqual([problem])
      await expect(
        client.problems.list({ severity: 'warning' }),
      ).rejects.toMatchObject(unavailable)
      for (const invalid of [
        { location: { path: 'FLOW.md', line: 0 } },
        { scope: { stepIds: ['unqualified'] } },
        {
          target: { kind: 'setting', layer: 'user', path: ['llm', 'unknown'] },
        },
        { target: { kind: 'source', source: 'file', stepIds: [] } },
        { target: { kind: 'connection', connectionId: '' } },
        { target: { kind: 'tool', tool: 5 } },
        { detail: { kind: 'result', id: null } },
      ]) {
        reply = { items: [{ ...problem, ...invalid }] }
        await expect(client.problems.list()).rejects.toMatchObject(unavailable)
      }
      reply = { ...problem, actions: ['open_definition'] }
      expect(reply).toEqual(await client.problems.get(problem.id))
      reply = { ...problem, actions: ['execute'] }
      await expect(client.problems.get(problem.id)).rejects.toMatchObject(
        unavailable,
      )
      reply = { flow, revision: 'r', affectedSteps: ['rtl.lint'] }
      expect(reply).toEqual(await client.execution.getDefinitionUpdate(flow))
      reply = null
      expect(
        await client.execution.resolveDefinitionUpdate({
          flow,
          revision: 'r',
          action: 'later',
        }),
      ).toBeNull()
      const update = { flow, revision: 'r', action: 'rerun' } as const
      reply = {
        id: 'preview',
        flow,
        mode: 'default',
        force: false,
        blockers: [],
        scope: { type: 'update', revision: 'r', affectedSteps: ['rtl.lint'] },
        steps: [
          {
            stepId: 'rtl.lint',
            gate: 'manual',
            approval: false,
            questions: false,
            action: 'run',
          },
        ],
      }
      expect(reply).toEqual(
        await client.execution.resolveDefinitionUpdate(update),
      )
      await expect(
        client.execution.resolveDefinitionUpdate({
          ...update,
          revision: 'stale',
        }),
      ).rejects.toMatchObject(unavailable)
      emit({
        type: 'problems.updated',
        revision: 2,
        problem,
        counts: { errors: '1', warnings: 0 },
      })
      await until(() => events.some((e) => e.type === 'problems.cleared'))
      expect(client.info).toEqual({ id: '2', access: 'read_only' })
      expect(reads).toBe(4)
      expect(
        events.map((e) => (e.type === 'connection.changed' ? e.state : e.type)),
      ).toEqual([
        'problems.updated',
        'reconnecting',
        'connected',
        'problems.cleared',
      ])
      end = true
      stream?.close()
      await until(() => client.connectionState === 'disconnected')
      expect(events.filter((e) => e.type === 'session.ended')).toHaveLength(1)
    } finally {
      await client.close()
    }
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 15000)
