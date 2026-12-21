import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantApi } from '../../src/api/assistant'
import type { ClientEvent } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { assistantRequest } from '../../src/server/application/assistant-requests'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

function unexpected(): never {
  throw Error('Invalid input reached the Assistant.')
}

test('Assistant requests reject malformed workbench bindings and forged authority', async () => {
  const api: AssistantApi = {
    getSession: unexpected,
    listSessions: unexpected,
    listMessages: unexpected,
    newSession: unexpected,
    switchSession: unexpected,
    getDraft: unexpected,
    saveDraft: unexpected,
    setModel: unexpected,
    send: unexpected,
    stop: unexpected,
    getConfirmationDiff: unexpected,
    confirm: unexpected,
  }
  const submission = {
    message: 'Inspect',
    sessionId: 's',
    context: { workbench: 'home' },
  }
  const cases: [string, unknown][] = [
    ['GET /assistant/getSession', null],
    ['GET /assistant/getDraft', {}],
    ['GET /assistant/getConfirmationDiff', { confirmationId: 'c' }],
    ['GET /assistant/getConfirmationDiff', ' '],
    ['GET /assistant/getConfirmationDiff', 'c\0'],
    ['GET /assistant/listSessions', { limit: 501 }],
    ['GET /assistant/listMessages', { sessionId: 's', page: { cursor: 2 } }],
    ['POST /assistant/newSession', {}],
    ['POST /assistant/switchSession', { sessionId: 's' }],
    ['POST /assistant/switchSession', ' '],
    ['POST /assistant/switchSession', 's\0'],
    ['POST /assistant/setModel', 'missing-model/'],
    ['POST /assistant/setModel', 'bad connection/model'],
    ['POST /assistant/saveDraft', null],
    ['POST /assistant/saveDraft', { text: 'draft' }],
    ['POST /assistant/saveDraft', { text: 'draft', sessionId: '' }],
    ['POST /assistant/saveDraft', { text: 'a\0', sessionId: 's' }],
    ['POST /assistant/saveDraft', { text: 1, sessionId: 's' }],
    ['POST /assistant/saveDraft', { text: '', sessionId: 's', extra: true }],
    ['POST /assistant/stop', ' '],
    ['POST /assistant/confirm', { confirmationId: 'c', decision: 'approve' }],
    [
      'POST /assistant/send',
      { ...submission, authorization: { kind: 'user' } },
    ],
    ['POST /assistant/send', { ...submission, delivery: 'immediate' }],
    ['POST /assistant/send', { ...submission, message: ' ' }],
  ]
  for (const context of [
    { workbench: 'home', flow: { id: 'chip', source: { kind: 'site' } } },
    { workbench: 'settings', layer: 'other' },
    { workbench: 'execution', stepRunId: 'run' },
    { workbench: 'group_chat', ticketId: 1 },
    { workbench: 'task_manager', toolCallId: '' },
    { workbench: 'flow_manager', site: { scope: 'project', id: 'tools' } },
    {
      workbench: 'flow_manager',
      site: { scope: 'team', id: 'tools', commit: 'pin' },
    },
    {
      workbench: 'flow_manager',
      site: { scope: 'user', id: 'tools', commit: 'pin' },
      nodeId: 'step',
    },
    {
      workbench: 'flow_manager',
      draft: {
        key: { kind: 'flow', id: 'chip', source: { kind: 'user' } },
        content: 2,
      },
    },
  ])
    cases.push(['POST /assistant/send', { ...submission, context }])
  for (const [route, input] of cases) {
    await expect(assistantRequest(route, input, api)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
  api.getConfirmationDiff = async (id) => ({ path: id, patch: '+text' })
  expect(
    await assistantRequest('GET /assistant/getConfirmationDiff', 'c', api),
  ).toEqual({ path: 'c', patch: '+text' })
})

async function waitFor(events: ClientEvent[], turnId: string, status: string) {
  for (let i = 0; i < 300; i++) {
    const update = events.find(
      (e) =>
        e.type === 'assistant.updated' &&
        e.turn.turnId === turnId &&
        e.turn.state.status === status,
    )
    if (update?.type === 'assistant.updated') return update.turn.state
    await Bun.sleep(10)
  }
  throw Error(`Missing Assistant update for ${status}`)
}

test('Assistant transport validates operations, confirmations and diff replies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-diff-'))
  const unix = join(root, 's')
  const createdAt = new Date().toISOString()
  const state = {
    status: 'confirmation',
    confirmationId: 'c&1',
    target: { kind: 'file', id: 'FLOW.md' },
    prompt: 'Apply?',
    title: 'Edit',
    description: 'Edit FLOW.md',
    confirmLabel: 'Apply',
    destructive: false,
    hasDiff: true,
  } as const
  const turn = { sessionId: 's', turnId: 't', state }
  const operation = { id: 'o', label: 'Edit', status: 'confirmation' } as const
  const message = {
    ...turn,
    role: 'assistant' as const,
    id: 'm',
    createdAt,
    text: '',
    operations: [operation],
  }
  const update = {
    type: 'assistant.operation',
    revision: 1,
    sessionId: 's',
    turnId: 't',
    messageId: 'm',
    operation,
  } as const
  const diff = { path: 'FLOW.md', patch: '@@ -1 +1 @@\n-old\n+new\n' }
  let reply: unknown = diff
  const server = Bun.serve({
    unix,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/events') {
        const hello = {
          project: { id: 'project', name: 'Chip', path: root },
          session: { id: 'session', startedAt: createdAt },
          info: { id: 'client', access: 'manager' },
          token: 'token',
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const event of [
                hello,
                update,
                { type: 'assistant.updated', revision: 2, turn },
              ])
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify(event)}\n\n`,
                  ),
                )
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (url.pathname === '/close') return new Response(null, { status: 204 })
      if (
        request.method === 'POST' &&
        url.pathname === '/assistant/switchSession'
      )
        return Response.json(reply)
      if (
        request.method === 'GET' &&
        (url.pathname === '/assistant/listMessages' ||
          url.pathname === '/assistant/listSessions' ||
          (url.pathname === '/assistant/getConfirmationDiff' &&
            url.searchParams.get('input') ===
              JSON.stringify(state.confirmationId)))
      )
        return Response.json(reply)
      return new Response(null, { status: 400 })
    },
  })
  try {
    const client = await connectProject(unix)
    try {
      const events: ClientEvent[] = []
      client.subscribe((event) => events.push(event))
      expect(await waitFor(events, 't', 'confirmation')).toEqual(state)
      expect(events).toContainEqual(update)
      const preview = () =>
        client.assistant.getConfirmationDiff(state.confirmationId)
      expect(await preview()).toEqual(diff)
      const unavailable = { code: 'UNAVAILABLE' }
      const session = { id: 's', createdAt, modelOverride: null }
      reply = { ...session, id: 'other' }
      await expect(client.assistant.switchSession('s')).rejects.toMatchObject(
        unavailable,
      )
      const summary = {
        ...session,
        updatedAt: createdAt,
        title: 'Inspect',
        status: 'confirmation' as const,
      }
      reply = { items: [summary] }
      expect(await client.assistant.listSessions()).toMatchObject({
        items: [summary],
      })
      for (const invalid of [
        { title: '' },
        { updatedAt: null },
        { status: 'queued' },
      ]) {
        reply = { items: [{ ...summary, ...invalid }] }
        await expect(client.assistant.listSessions()).rejects.toMatchObject(
          unavailable,
        )
      }
      for (reply of [
        { ...diff, path: '' },
        { ...diff, patch: 42 },
      ])
        await expect(preview()).rejects.toMatchObject(unavailable)
      const history = () => client.assistant.listMessages('s')
      const page = { items: [message] }
      reply = page
      expect(await history()).toEqual(page)
      for (const invalid of [
        { operations: [{ ...operation, status: 'queued' }] },
        { operations: [{ ...operation, reason: 42 }] },
        { state: { ...state, title: undefined } },
        { state: { ...state, description: null } },
        { state: { ...state, confirmLabel: '' } },
        { state: { ...state, destructive: 0 } },
        { state: { ...state, hasDiff: 'yes' } },
      ]) {
        reply = { items: [{ ...message, ...invalid }] }
        await expect(history()).rejects.toMatchObject(unavailable)
      }
    } finally {
      await client.close()
    }
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test('Assistant IPC preserves held turns, UTF-16 offsets, session history and manager access', async () => {
  const { serveProject } = await import('../../src/server/ipc/server')
  const root = await mkdtemp(join(tmpdir(), 'q3-chat-'))
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = join(root, 'home')
  try {
    const project = await initializeProject(root)
    const state = ProjectState.open(root)
    const socket = join(root, 's')
    const server = serveProject(
      socket,
      project,
      state,
      () => {},
      15000,
      async ({ onText }) => {
        onText('🧪')
        onText(' done')
        return { text: '🧪 done', tokens: { input: 1, output: 2 } }
      },
    )
    const clients: Awaited<ReturnType<typeof connectProject>>[] = []
    try {
      const manager = await connectProject(socket)
      clients.push(manager)
      const observer = await connectProject(socket)
      clients.push(observer)
      const chat = manager.assistant
      const session = await chat.getSession()
      const sessionId = session.id
      const initial = await observer.getSnapshot()
      expect(initial.assistantSessionId).toBe(sessionId)
      expect(initial.problems).toEqual({ errors: 0, warnings: 0 })
      await chat.saveDraft('inspect\n')
      expect(await chat.getDraft()).toBe('inspect\n')
      await chat.saveDraft('')
      expect(await chat.getDraft()).toBe('')
      const submission = {
        sessionId,
        message: 'Inspect',
        context: { workbench: 'home' },
      } as const
      await expect(observer.assistant.send(submission)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(observer.assistant.newSession()).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      const events: ClientEvent[] = []
      const observed: ClientEvent[] = []
      manager.subscribe((event) => events.push(event))
      const turn = await chat.send(submission)
      expect(await waitFor(events, turn.turnId, 'held')).toMatchObject({
        request: { action: 'select_model', connectionId: '', model: '' },
      })
      expect((await observer.assistant.listSessions()).items).toMatchObject([
        { id: sessionId, title: 'Inspect', status: 'held' },
      ])
      const queued = await chat.send({ ...submission, delivery: 'queue' })
      await chat.stop(queued.turnId)
      await waitFor(events, queued.turnId, 'stopped')
      await expect(chat.confirm('missing', 'cancel')).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const model = 'local/provider/model'
      expect((await chat.setModel(model)).modelOverride).toBe(model)
      await waitFor(events, turn.turnId, 'completed')
      observer.subscribe((event) => observed.push(event))
      await waitFor(observed, turn.turnId, 'completed')
      for (const updates of [events, observed]) {
        expect(
          updates.some((event) => event.type === 'connection.changed'),
        ).toBe(false)
        const deltas = updates.filter((e) => e.type === 'assistant.delta')
        expect(deltas.map((e) => [e.offset, e.text])).toEqual([
          [0, '🧪'],
          [2, ' done'],
        ])
        expect(deltas[1]?.revision).toBeGreaterThan(deltas[0]?.revision ?? 0)
        expect(deltas[1]?.messageId).toBe(deltas[0]?.messageId)
      }
      expect((await chat.setModel(null)).modelOverride).toBeNull()
      const next = await chat.newSession()
      expect(next.id).not.toBe(sessionId)
      expect((await manager.getSnapshot()).assistantSessionId).toBe(next.id)
      const sessions = await chat.listSessions({ limit: 1 })
      expect(sessions.items).toEqual([
        {
          ...next,
          title: 'New conversation',
          status: 'idle',
          updatedAt: expect.any(String),
        },
      ])
      expect(sessions.nextCursor).toBeDefined()
      expect(
        (await chat.listSessions({ cursor: sessions.nextCursor })).items,
      ).toEqual([
        {
          ...session,
          title: 'Inspect',
          status: 'idle',
          updatedAt: expect.any(String),
        },
      ])
      await chat.saveDraft('active')
      await chat.saveDraft('late write', sessionId)
      const denied = { code: 'PERMISSION_DENIED' }
      await expect(
        observer.assistant.switchSession(sessionId),
      ).rejects.toMatchObject(denied)
      await expect(
        observer.assistant.saveDraft('overwrite', sessionId),
      ).rejects.toMatchObject(denied)
      await expect(
        observer.assistant.saveDraft('overwrite'),
      ).rejects.toMatchObject(denied)
      expect(await chat.getDraft()).toBe('active')
      expect(await chat.switchSession(sessionId)).toEqual(session)
      expect((await observer.getSnapshot()).assistantSessionId).toBe(sessionId)
      expect(await chat.getDraft()).toBe('late write')
      expect(await chat.switchSession(next.id)).toEqual(next)
      expect(await chat.getDraft()).toBe('active')
      const history = await observer.assistant.listMessages(sessionId)
      expect(
        history.items.find(
          (m) => m.turnId === turn.turnId && m.role === 'assistant',
        )?.text,
      ).toBe('🧪 done')
      expect((await chat.listMessages(next.id, { limit: 1 })).items).toEqual([])
      await expect(
        chat.getSession({ signal: AbortSignal.abort() }),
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
