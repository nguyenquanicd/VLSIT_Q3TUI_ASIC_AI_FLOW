import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantApi } from '../../src/api/assistant'
import type { ClientEvent } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { assistantRequest } from '../../src/server/application/assistant-requests'
import { assistantModel } from '../../src/server/assistant/model'
import { ProjectState } from '../../src/server/persistence/project-state'
import { connectionKey } from '../../src/server/runtime/opencode/hosts'
import { usage } from '../../src/server/runtime/usage'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { q3, replyingAgent } from '../fixtures/agent'
import { restoreUserHome } from '../fixtures/home'
import { openTestProject } from '../fixtures/project'
import { until } from './runtime-fixture'

function unexpected(): never {
  throw Error('Invalid input reached the Assistant.')
}

test('the Assistant one-shot model keeps its text API and rejects unsolicited native calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-assistant-model-'))
  const state = ProjectState.open(root)
  try {
    const config = settings(root, root, state)
    const chunks: string[] = []
    let attempts = 0
    const model = assistantModel(
      state,
      config,
      usage(state),
      async (input) => {
        expect(input).toMatchObject({
          connectionId: 'fixture',
          modelId: 'model',
        })
        expect(input).not.toHaveProperty('nativeRead')
        expect(input).not.toHaveProperty('nativeWeb')
        expect(input).not.toHaveProperty('promptKind')
        const tokens = { input: 2, output: 1 }
        switch (++attempts) {
          case 1:
            input.onText('hello')
            return { text: 'hello', tokens }
          case 2:
            return {
              text: 'mixed',
              nativeRead: { callId: 'read', path: 'artifact' },
              tokens,
            }
          default:
            return {
              text: '',
              nativeWeb: { callId: 'web', kind: 'search', query: 'Reset' },
              tokens,
            }
        }
      },
      () => {},
    )
    const call = (id: string) =>
      model(
        'Answer the ticket.',
        'execution',
        new AbortController().signal,
        state.assistant.session().id,
        (text) => chunks.push(text),
        id,
        { model: 'fixture/model', retries: 0 },
      )
    expect(await call('text')).toBe('hello')
    await expect(call('read')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    await expect(call('web')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    expect(chunks).toEqual(['hello'])
    expect(state.usage.calls()).toHaveLength(3)
    for (const record of state.usage.calls())
      expect(record).toMatchObject({
        owner: 'assistant',
        executionId: 'execution',
        tokens: { input: 2, output: 1 },
      })
  } finally {
    state.close()
    await rm(root, { force: true, recursive: true })
  }
})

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
    getReasoning: unexpected,
    setReasoning: unexpected,
    cachedModels: unexpected,
    send: unexpected,
    stop: unexpected,
    getConfirmationDiff: unexpected,
    confirm: unexpected,
    getOperationOutput: unexpected,
    getOperationDiff: unexpected,
    listPermissionRules: unexpected,
    removePermissionRule: unexpected,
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
    ['GET /assistant/getReasoning', { sessionId: 's' }],
    ['GET /assistant/getReasoning', 's\0'],
    ['GET /assistant/cachedModels', { id: 'team' }],
    ['GET /assistant/cachedModels', 'team/group'],
    ['GET /assistant/cachedModels', 'team space'],
    ...[
      undefined,
      '',
      'default',
      'Default',
      'has space',
      'has\u0085control',
      'x'.repeat(129),
      2,
    ].map((variant): [string, unknown] => [
      'POST /assistant/setReasoning',
      { sessionId: 's', model: 'team/model', variant },
    ]),
    [
      'POST /assistant/setReasoning',
      { sessionId: 's', model: 'team/', variant: null },
    ],
    [
      'POST /assistant/setReasoning',
      { sessionId: 's', model: 'team/model', variant: null, extra: true },
    ],
    ['POST /assistant/saveDraft', null],
    ['POST /assistant/saveDraft', { text: 'draft' }],
    ['POST /assistant/saveDraft', { text: 'draft', sessionId: '' }],
    ['POST /assistant/saveDraft', { text: 'a\0', sessionId: 's' }],
    ['POST /assistant/saveDraft', { text: 1, sessionId: 's' }],
    ['POST /assistant/saveDraft', { text: '', sessionId: 's', extra: true }],
    ['POST /assistant/stop', ' '],
    ['POST /assistant/confirm', { confirmationId: 'c', decision: 'approve' }],
    ['POST /assistant/confirm', { confirmationId: 'c', decision: 'confirm' }],
    ['POST /assistant/confirm', { confirmationId: ' ', decision: 'once' }],
    ...[
      { decision: 'once', message: 'No' },
      { decision: 'always', message: 'No' },
      { decision: 'reject', message: ' ' },
      { decision: 'reject', message: 'a\0' },
      { decision: 'reject', message: 1 },
      { decision: 'reject', message: 'x'.repeat(4001) },
    ].map((request): [string, unknown] => [
      'POST /assistant/confirm',
      { confirmationId: 'c', ...request },
    ]),
    ['GET /assistant/getOperationOutput', 'o'],
    ['GET /assistant/getOperationOutput', { operationId: '' }],
    ['GET /assistant/getOperationOutput', { operationId: 'o', offset: -1 }],
    ['GET /assistant/getOperationOutput', { operationId: 'o', limit: 1 }],
    ['GET /assistant/getOperationOutput', { operationId: 'o', limit: 65537 }],
    ['GET /assistant/getOperationOutput', { operationId: 'o', page: 1 }],
    ['GET /assistant/getOperationDiff', ' '],
    ['GET /assistant/listPermissionRules', {}],
    ['POST /assistant/removePermissionRule', ''],
    ['POST /assistant/removePermissionRule', { id: 'r' }],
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
  const calls: unknown[][] = []
  api.confirm = async (...args) => void calls.push(args)
  api.getOperationOutput = async (...args) => {
    calls.push(args)
    return { text: '', truncated: false }
  }
  await assistantRequest(
    'POST /assistant/confirm',
    { confirmationId: 'c', decision: 'reject', message: 'Keep it.' },
    api,
  )
  await assistantRequest(
    'POST /assistant/confirm',
    { confirmationId: 'c', decision: 'always' },
    api,
  )
  await assistantRequest(
    'GET /assistant/getOperationOutput',
    { operationId: 'o', offset: 4, limit: 2 },
    api,
  )
  expect(calls).toEqual([
    ['c', 'reject', 'Keep it.'],
    ['c', 'always'],
    ['o', { offset: 4, limit: 2 }],
  ])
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
    operationId: 'o',
    title: 'Edit',
    reason: 'Changes a file',
    detail: 'Edit FLOW.md',
    destructive: false,
    hasDiff: true,
    rule: 'edit FLOW.md',
  } as const
  const turn = { sessionId: 's', turnId: 't', state }
  const operation = {
    id: 'o',
    label: 'Edit',
    status: 'confirmation',
    kind: 'edit',
    detail: 'FLOW.md',
    textOffset: 0,
    hasOutput: true,
    hasDiff: false,
  } as const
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
  let reasoningWrite: unknown
  const server = Bun.serve({
    unix,
    async fetch(request) {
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
        url.pathname === '/assistant/setReasoning'
      ) {
        reasoningWrite = await request.json()
        return new Response(null, { status: 204 })
      }
      if (
        request.method === 'POST' &&
        url.pathname === '/assistant/switchSession'
      )
        return Response.json(reply)
      if (
        request.method === 'GET' &&
        (url.pathname === '/assistant/getOperationOutput' ||
          url.pathname === '/assistant/getOperationDiff' ||
          url.pathname === '/assistant/listPermissionRules' ||
          url.pathname === '/assistant/listMessages' ||
          url.pathname === '/assistant/listSessions' ||
          (url.pathname === '/assistant/getReasoning' &&
            url.searchParams.get('input') === '"s"') ||
          (url.pathname === '/assistant/cachedModels' &&
            url.searchParams.get('input') === '"team"') ||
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
      const getReasoning = () => client.assistant.getReasoning('s')
      const reasoning = {
        sessionId: 's',
        model: 'team/vendor/model',
        variants: ['high', 'High', 'x'.repeat(128)],
        variant: 'previously-available',
      }
      reply = reasoning
      expect(await getReasoning()).toEqual(reasoning)
      reply = {
        ...reasoning,
        variants: [],
        variant: null,
        notice: 'Using Default.',
      }
      expect(await getReasoning()).toMatchObject({ notice: 'Using Default.' })
      const input = { sessionId: 's', model: reasoning.model, variant: null }
      expect(await client.assistant.setReasoning(input)).toBeUndefined()
      expect(reasoningWrite).toEqual(input)
      for (const invalid of [
        { sessionId: 'another' },
        { model: null },
        { model: 'team/model\u0085' },
        { variants: ['high', 'high'] },
        { variants: ['Default'] },
        { variants: ['x'.repeat(129)] },
        { variants: ['two words'] },
        { variant: 'has\0control' },
        { variant: undefined },
        { notice: true },
        {
          notice: 'Cannot have a notice while an explicit variant is selected',
        },
      ]) {
        reply = { ...reasoning, ...invalid }
        await expect(getReasoning()).rejects.toMatchObject(unavailable)
      }
      const cached = () => client.assistant.cachedModels('team')
      reply = ['team/model', 'team/vendor/second']
      expect(await cached()).toEqual(reply as string[])
      for (reply of [
        ['other/model'],
        ['team/model', 'team/model'],
        ['team/'],
        ['team/model with spaces'],
      ])
        await expect(cached()).rejects.toMatchObject(unavailable)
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
        { state: { ...state, reason: null } },
        { state: { ...state, detail: '' } },
        { state: { ...state, destructive: 0 } },
        { state: { ...state, hasDiff: 'yes' } },
        { state: { ...state, operationId: undefined } },
        { state: { ...state, reason: '' } },
        { state: { ...state, rule: '' } },
        { operations: [{ ...operation, kind: 'other' }] },
        { operations: [{ ...operation, kind: undefined }] },
        { operations: [{ ...operation, textOffset: -1 }] },
        { operations: [{ ...operation, detail: 2 }] },
        { operations: [{ ...operation, hasOutput: undefined }] },
        { operations: [{ ...operation, hasDiff: 'yes' }] },
      ]) {
        reply = { items: [{ ...message, ...invalid }] }
        await expect(history()).rejects.toMatchObject(unavailable)
      }
      const output = (limit?: number) =>
        client.assistant.getOperationOutput('o', { offset: 2, limit })
      reply = { text: 'ok', nextOffset: 4, truncated: true }
      expect(await output()).toEqual(reply as never)
      for (const invalid of [
        { text: 1, truncated: false },
        { text: 'ok' },
        { text: 'ok', truncated: false, nextOffset: 2 },
      ]) {
        reply = invalid
        await expect(output()).rejects.toMatchObject(unavailable)
      }
      reply = { text: 'long', truncated: false }
      await expect(output(2)).rejects.toMatchObject(unavailable)
      reply = diff
      expect(await client.assistant.getOperationDiff('o')).toEqual(diff)
      reply = { path: 'FLOW.md' }
      await expect(
        client.assistant.getOperationDiff('o'),
      ).rejects.toMatchObject(unavailable)
      const rule = { id: 'r', action: 'shell', pattern: 'git *', createdAt }
      reply = [rule]
      expect(await client.assistant.listPermissionRules()).toEqual([rule])
      for (const invalid of [
        { pattern: '' },
        { action: 1 },
        { createdAt: 'today' },
      ]) {
        reply = [{ ...rule, ...invalid }]
        await expect(
          client.assistant.listPermissionRules(),
        ).rejects.toMatchObject(unavailable)
      }
    } finally {
      await client.close()
    }
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test('the test project runs a scripted chat agent through a rejected permission', async () => {
  const replies: string[] = []
  await using project = await openTestProject({
    agent: replyingAgent(async () => ({
      text: replies.shift() ?? 'Finished',
      tokens: {},
    })),
  })
  const { client } = project
  const events: ClientEvent[] = []
  client.subscribe((event) => events.push(event))
  // Saving a user definition asks for permission.
  const key = {
    kind: 'step' as const,
    id: 'demo',
    source: { kind: 'user' as const },
  }
  const original = await client.workflow.createDefinition({
    key,
    content: await client.workflow.getDefinitionTemplate('step'),
  })
  replies.push(
    q3('q3_save_definition', {
      key,
      revision: original.revision,
      content: `${original.content}\nMore.\n`,
    }),
    'Kept the definition.',
  )
  await client.assistant.setModel('local/provider/model')
  const { sessionId, turnId } = await client.assistant.send({
    sessionId: (await client.assistant.getSession()).id,
    message: 'Add a line',
    context: { workbench: 'home' },
  })
  const pending = await waitFor(events, turnId, 'confirmation')
  if (pending.status !== 'confirmation') throw Error('Missing permission.')
  await client.assistant.confirm(pending.confirmationId, 'reject')
  await waitFor(events, turnId, 'completed')
  expect((await client.workflow.getDefinition(key)).revision).toBe(
    original.revision,
  )
  const { items } = await client.assistant.listMessages(sessionId)
  expect(items.find((m) => m.role === 'assistant')?.text).toBe(
    'Kept the definition.',
  )
}, 30000)

test('Assistant IPC preserves held turns, UTF-16 offsets, session history and manager access', async () => {
  const { serveProject } = await import('../../src/server/ipc/server')
  const root = await mkdtemp(join(tmpdir(), 'q3-chat-'))
  const previous = process.env.Q3STUDIO_HOME
  const home = join(root, 'home')
  process.env.Q3STUDIO_HOME = home
  const replying = replyingAgent(async ({ onText }) => {
    onText('🧪')
    onText(' done')
    return { text: '🧪 done', tokens: { input: 1, output: 2 } }
  })
  const agent: typeof replying = {
    start(turn, host) {
      if (turn.variant === 'stale') host.reasoningReset?.()
      return replying.start(turn, host)
    },
  }
  try {
    await mkdir(home, { recursive: true })
    await writeFile(
      join(home, 'config.yaml'),
      'llm: {connections: {local: {provider: openai}}}\n',
    )
    const project = await initializeProject(root)
    const state = ProjectState.open(root)
    state.assistantCatalog.write(
      connectionKey('local', { provider: 'openai' }),
      [
        ['provider/model', []],
        ['provider/second', ['high']],
      ],
    )
    const socket = join(root, 's')
    const server = serveProject(
      socket,
      project,
      state,
      () => {},
      15000,
      undefined,
      agent,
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
      expect(await observer.assistant.getReasoning(sessionId)).toEqual({
        sessionId,
        model: null,
        variants: [],
        variant: null,
      })
      expect(await observer.assistant.cachedModels('local')).toEqual([
        'local/provider/model',
        'local/provider/second',
      ])
      await expect(
        observer.assistant.cachedModels('missing'),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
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
      await expect(chat.confirm('missing', 'reject')).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await expect(
        observer.assistant.confirm('missing', 'once'),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      const saved = state.assistant.addRule('shell', 'git push *')
      expect(await observer.assistant.listPermissionRules()).toEqual([saved])
      await expect(
        observer.assistant.removePermissionRule(saved.id),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(await chat.listPermissionRules()).toEqual([saved])
      await chat.removePermissionRule(saved.id)
      expect(await observer.assistant.listPermissionRules()).toEqual([])
      await expect(chat.removePermissionRule(saved.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      await expect(chat.getOperationOutput('missing')).rejects.toMatchObject({
        code: 'NOT_FOUND',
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
      expect(await observer.assistant.getReasoning(sessionId)).toEqual({
        sessionId,
        model,
        variants: [],
        variant: null,
      })
      const selection = { sessionId, model, variant: null }
      await expect(
        observer.assistant.setReasoning(selection),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(
        chat.setReasoning({ ...selection, variant: 'unknown' }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
      const before = (await manager.getSnapshot()).revision
      state.assistant.saveReasoning(sessionId, model, 'stale')
      expect((await chat.getReasoning(sessionId)).variant).toBe('stale')
      const fallback = await chat.send(submission)
      await waitFor(events, fallback.turnId, 'completed')
      expect(await observer.assistant.getReasoning(sessionId)).toMatchObject({
        variant: null,
        variants: [],
        notice: expect.stringContaining('Using Default'),
      })
      await until(() =>
        observed.some(
          (event) =>
            event.type === 'project.changed' &&
            event.revision > before &&
            event.areas.includes('assistant') &&
            event.areas.includes('assistant_selection'),
        ),
      )
      expect((await chat.setModel(null)).modelOverride).toBeNull()
      await expect(chat.setReasoning(selection)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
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
      const beforeDraft = (await manager.getSnapshot()).revision
      await chat.saveDraft('active')
      await chat.saveDraft('late write', sessionId)
      const draftRevision = (await manager.getSnapshot()).revision
      expect(
        observed.filter(
          (event) =>
            event.type === 'project.changed' &&
            event.revision > beforeDraft &&
            event.revision <= draftRevision &&
            event.areas.includes('assistant_selection'),
        ),
      ).toEqual([])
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
      const supportedModel = 'local/provider/second'
      await chat.setModel(supportedModel)
      const beforeLevel = (await manager.getSnapshot()).revision
      await chat.setReasoning({
        sessionId: next.id,
        model: supportedModel,
        variant: 'high',
      })
      await until(() =>
        observed.some(
          (event) =>
            event.type === 'project.changed' &&
            event.revision > beforeLevel &&
            event.areas.includes('assistant_selection'),
        ),
      )
      expect(await observer.assistant.getReasoning(next.id)).toEqual({
        sessionId: next.id,
        model: supportedModel,
        variants: ['high'],
        variant: 'high',
      })
      await expect(
        chat.getSession({ signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()))
      await server.stop(true)
      state.close()
    }
  } finally {
    restoreUserHome(previous)
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
