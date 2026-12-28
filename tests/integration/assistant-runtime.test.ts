import { expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AssistantEvent,
  type AssistantTurn,
  assistantMessageLimit,
} from '../../src/api/assistant'
import { ApiError } from '../../src/api/error'
import type { ConnectionInfo } from '../../src/api/settings'
import { connectProject } from '../../src/api/transport/project-client'
import { AgentFailure } from '../../src/server/assistant/agent'
import { continuation } from '../../src/server/assistant/agent-format'
import { operationTools } from '../../src/server/assistant/operation-tools'
import { assistant } from '../../src/server/assistant/service'
import type { Call } from '../../src/server/assistant/types'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { modelHold } from '../../src/server/runtime/models/requests'
import {
  ModelFailure,
  type ModelInput,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import * as agentModule from '../../src/server/runtime/opencode/agent'
import { connectionKey } from '../../src/server/runtime/opencode/hosts'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import { initializeProject } from '../../src/server/workspace/project'
import { q3, replyingAgent, scriptedAgent } from '../fixtures/agent'
import { restoreUserHome } from '../fixtures/home'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const home = { workbench: 'home' } as const
/** Runs Assistant turns with `reply` in place of the agent runtime. */
async function composed(reply: ModelSend, ...args: Parameters<typeof setup>) {
  const runtime = spyOn(agentModule, 'agentRuntime').mockImplementation(() => ({
    ...replyingAgent(reply),
    close: async () => {},
  }))
  const [cmd, extra, step, consumer, consumerArgs] = args
  const t = await setup(cmd, extra, step, consumer, consumerArgs, reply)
  return {
    ...t,
    async close() {
      await t.close()
      runtime.mockRestore()
    },
  }
}
function serviceFixture(responses: string[], call: Call = async () => []) {
  const root = mkdtempSync(join(tmpdir(), 'q3-assistant-service-'))
  const state = ProjectState.open(root)
  const sessionId = state.assistant.session().id
  const prompts: string[] = []
  const events: Extract<AssistantEvent, { type: 'assistant.operation' }>[] = []
  const snapshots: unknown[] = []
  const unexpected = async (): Promise<never> => {
    throw Error('Unexpected decision')
  }
  const decisions = { approve: unexpected, answer: unexpected }
  const agent = replyingAgent(async ({ prompt }) => {
    prompts.push(prompt)
    return { text: responses.shift() ?? 'Finished', tokens: {} }
  })
  const service = assistant(
    state,
    call,
    {
      agent,
      meter: {
        held: async () => false,
        dispatch: () => () => {},
        failed: (attempt, error) => modelHold(attempt, error),
      },
      policy: () => ({ effect: 'allow' }),
      mode: async () => 'ask',
      instructions: 'test',
      tools: operationTools(call, decisions, () => 'REF'),
    },
    (event) => {
      if (event.type !== 'assistant.operation') return
      events.push(event)
      const reply = state.assistant
        .messages(sessionId)
        .find((m) => m.id === event.messageId)
      snapshots.push(
        reply?.role === 'assistant' ? reply.operations?.at(-1) : null,
      )
    },
    { inherited: () => 'team/model', variants: async () => [] },
  )
  const { api } = service
  async function reply() {
    await until(() => !service.background())
    const message = (await api.listMessages(sessionId)).items.find(
      (m) => m.role === 'assistant',
    )
    if (!message) throw Error('No reply')
    return message
  }
  return {
    api,
    events,
    snapshots,
    prompts,
    reply,
    send: () =>
      api.send({ sessionId, message: 'Check project', context: home }),
    async close() {
      await service.close()
      state.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

for (const action of ['install', 'restore', 'update', 'uninstall']) {
  test(`Assistant confirms scoped site ${action} and rejects registration swaps`, async () => {
    const site = {
      scope: 'user',
      id: 'tools',
      source: '/repo',
      commit: 'a'.repeat(40),
      version: 'main',
      links: [],
    }
    const input = {
      scope: site.scope,
      id: site.id,
      action,
      ...(action === 'install'
        ? { source: site.source }
        : { commit: site.commit }),
      ...(['install', 'update'].includes(action) ? { version: 'v2' } : {}),
    }
    let sites = action === 'install' ? [] : [site]
    const writes: unknown[] = []
    const t = serviceFixture(
      [q3('q3_change_site', input)],
      async (route, data, auth) => {
        if (route === 'GET /workflow/listSites')
          return [{ ...site, scope: 'project' }, ...sites]
        if (route === 'POST /workflow/changeSite') writes.push({ data, auth })
        return []
      },
    )
    try {
      await t.send()
      const { state } = await t.reply()
      if (state.status !== 'confirmation') throw Error('Missing confirmation')
      expect(state.detail).toContain('user site tools')
      expect(writes).toHaveLength(0)
      if (action === 'update') {
        sites = [{ ...site, source: '/another' }]
        await t.api.confirm(state.confirmationId, 'once')
        expect((await t.reply()).operations).toMatchObject([
          { status: 'failed', reason: expect.stringContaining('changed') },
        ])
        expect(writes).toHaveLength(0)
      } else {
        await t.api.confirm(state.confirmationId, 'once')
        await t.reply()
        expect(writes).toEqual([
          {
            data: input,
            auth: expect.objectContaining({ kind: 'assistant_confirmation' }),
          },
        ])
      }
    } finally {
      await t.close()
    }
  })
}

for (const duplicate of [true, false]) {
  test(`Assistant ${duplicate ? 'copies a site definition' : 'rejects stale deletion'} with a Markdown diff`, async () => {
    const source = {
      kind: 'step',
      id: 'lint',
      source: duplicate
        ? { kind: 'site', siteId: 'user:tools' }
        : { kind: 'project' },
    }
    const destination = { ...flow, kind: 'step' }
    const operation = duplicate
      ? 'workflow/duplicateDefinition'
      : 'workflow/deleteDefinition'
    const input = duplicate
      ? { source, destination }
      : { key: source, revision: 'old' }
    let revision = 'old'
    const writes: unknown[] = []
    const tool = duplicate ? 'q3_duplicate_definition' : 'q3_delete_definition'
    const t = serviceFixture(
      [q3(tool, input)],
      async (route, data, auth, pin) => {
        if (route === 'GET /workflow/getDefinition') {
          if ((data as typeof source).id === destination.id)
            throw new ApiError('NOT_FOUND', 'Missing destination')
          return {
            key: source,
            content: 'Lint rules\n',
            revision,
            readOnly: duplicate,
          }
        }
        if (route === `POST /${operation}`)
          writes.push({ data, pin, auth: auth?.kind })
        return []
      },
    )
    try {
      await t.send()
      const { state } = await t.reply()
      if (state.status !== 'confirmation') throw Error('Missing confirmation')
      const diff = await t.api.getConfirmationDiff(state.confirmationId)
      expect(diff.patch).toContain(duplicate ? '+Lint rules' : '-Lint rules')
      expect(writes).toHaveLength(0)
      revision = 'new'
      await expect(
        t.api.getConfirmationDiff(state.confirmationId),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      if (duplicate) {
        revision = 'old'
        await t.api.confirm(state.confirmationId, 'once')
        await t.reply()
        expect(writes).toEqual([
          { data: input, pin: 'old', auth: 'assistant_confirmation' },
        ])
      } else {
        await t.api.confirm(state.confirmationId, 'once')
        expect((await t.reply()).operations).toMatchObject([
          { status: 'failed' },
        ])
        expect(writes).toHaveLength(0)
      }
    } finally {
      await t.close()
    }
  })
}

test('Assistant cannot delete site or referenced definitions or install with credentials', async () => {
  const dependent = { ...flow, kind: 'flow' }
  for (const request of [
    q3('q3_delete_definition', {
      key: {
        ...flow,
        kind: 'flow',
        source: { kind: 'site', siteId: 'project:tools' },
      },
      revision: '1',
    }),
    q3('q3_delete_definition', { key: dependent, revision: '1' }),
    q3('q3_change_site', {
      action: 'install',
      id: 'tools',
      scope: 'user',
      version: 'main',
      source: 'https://user:password@example.invalid/tools',
    }),
  ]) {
    const writes: string[] = []
    const t = serviceFixture([request], async (route, key) => {
      if (route === 'GET /workflow/getDefinition')
        return { key, content: 'flow', revision: '1' }
      if (route === 'GET /workflow/getDefinitionDependents')
        return [{ key: dependent }]
      if (route.startsWith('POST /workflow/')) writes.push(route)
      return []
    })
    try {
      await t.send()
      const reply = await t.reply()
      expect(reply.operations?.[0]?.status).toBe('failed')
      expect(JSON.stringify(reply)).not.toContain('user:password')
      expect(writes).toHaveLength(0)
    } finally {
      await t.close()
    }
  }
})

// A forced run is one of the operations that the user confirms.
const executeRequest = q3('q3_execute_flow', {
  flow,
  scope: { type: 'to', to: 'chip.chip' },
  force: true,
})
const preview: Call = async (route) =>
  route === 'POST /execution/preview'
    ? {
        id: 'preview',
        blockers: [],
        flow,
        mode: 'manual',
        steps: [],
        force: true,
      }
    : []

test('late draft saves target their conversation and only accepted matching messages clear it', async () => {
  const t = serviceFixture([])
  const { api } = t
  try {
    const first = await api.setModel('team/vendor/model')
    await api.saveDraft('Original')
    const second = await api.newSession()
    expect(await api.getDraft()).toBe('')
    await api.saveDraft('Second')
    const message = 'Check  pending\ncalls'
    await api.saveDraft(message, first.id)
    expect(await api.getDraft()).toBe('Second')
    const submission = {
      sessionId: first.id,
      message,
      context: { workbench: 'task_manager' as const },
    }
    await expect(api.send(submission)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(await api.switchSession(first.id)).toEqual(first)
    expect(await api.getDraft()).toBe(message)
    await api.send(submission)
    expect(await api.getDraft()).toBe('')
    await t.reply()
    await api.saveDraft('Keep this')
    await t.send()
    expect(await api.getDraft()).toBe('Keep this')
    await t.reply()
    const sessions = (await api.listSessions()).items
    expect(sessions.find((s) => s.id === first.id)).toMatchObject({
      title: 'Check pending calls',
      status: 'idle',
    })
    expect(await api.switchSession(second.id)).toEqual(second)
    expect(await api.getDraft()).toBe('Second')
  } finally {
    await t.close()
  }
})

test('blocked previews fail the operation and leave the model free to explain', async () => {
  const t = serviceFixture([executeRequest], async (route) =>
    route === 'POST /execution/preview'
      ? { blockers: [{ severity: 'error', message: 'Missing tool' }] }
      : [],
  )
  try {
    await t.send()
    expect(await t.reply()).toMatchObject({
      state: { status: 'completed' },
      operations: [{ status: 'failed', reason: 'Missing tool' }],
    })
  } finally {
    await t.close()
  }
})

test('a rejection message reaches the model and invalid decisions leave the request pending', async () => {
  const t = serviceFixture([executeRequest], preview)
  try {
    await t.send()
    const { state, operations } = await t.reply()
    if (state.status !== 'confirmation') throw Error('Missing confirmation')
    expect(state.rule).toBeUndefined()
    expect(operations).toMatchObject([
      {
        id: state.operationId,
        kind: 'operation',
        status: 'confirmation',
        textOffset: 0,
        hasOutput: false,
        hasDiff: false,
      },
    ])
    const invalid = { code: 'VALIDATION_ERROR' }
    for (const [decision, message] of [
      ['always'],
      ['once', 'Do it'],
      ['reject', ' '],
      ['reject', 'x'.repeat(assistantMessageLimit + 1)],
    ] as const)
      await expect(
        t.api.confirm(state.confirmationId, decision, message),
      ).rejects.toMatchObject(invalid)
    expect((await t.reply()).state).toEqual(state)
    await t.api.confirm(state.confirmationId, 'reject', 'Only run lint.')
    await t.reply()
    expect(
      JSON.parse(t.prompts.at(-1) ?? '{}').observations.at(-1).result,
    ).toMatchObject({ message: 'Only run lint.' })
    await expect(
      t.api.getOperationDiff(state.operationId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  } finally {
    await t.close()
  }
})

test('the Assistant cannot propose a change to its own permissions', async () => {
  const writes: string[] = []
  const t = serviceFixture(
    [
      q3('q3_apply_settings', {
        layer: 'session',
        revision: 'r',
        edits: [
          { op: 'set', path: ['assistant', 'permissions'], value: 'full' },
        ],
      }),
    ],
    async (route) => {
      if (route.startsWith('POST ')) writes.push(route)
      return { revision: 'r', fields: [] }
    },
  )
  try {
    await t.send()
    expect(await t.reply()).toMatchObject({
      state: { status: 'completed' },
      operations: [{ status: 'failed' }],
    })
    expect(writes).toEqual([])
  } finally {
    await t.close()
  }
})

test('a change whose diff cannot be shown still applies and saves no diff', async () => {
  // Saving a user definition is confirmed.
  const key = { ...flow, kind: 'step', source: { kind: 'user' } }
  const content = 'password=hidden-value\n'
  const input = { key, revision: 'original', content }
  let writes = 0
  const t = serviceFixture([q3('q3_save_definition', input)], async (route) => {
    if (route === 'GET /workflow/getDefinition')
      return { key, revision: input.revision, content: 'old line\n' }
    if (route === 'POST /workflow/saveDefinition') writes++
    return []
  })
  try {
    await t.send()
    const { state } = await t.reply()
    if (state.status !== 'confirmation') throw Error('Missing confirmation')
    const denied = { code: 'PERMISSION_DENIED' }
    await expect(
      t.api.getConfirmationDiff(state.confirmationId),
    ).rejects.toMatchObject(denied)
    await t.api.confirm(state.confirmationId, 'once')
    expect((await t.reply()).operations).toMatchObject([
      { status: 'completed', hasDiff: false },
    ])
    expect(writes).toBe(1)
    await expect(
      t.api.getOperationDiff(state.operationId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  } finally {
    await t.close()
  }
})

test('definition previews recheck revision and cannot outlive a confirmation', async () => {
  const key = { ...flow, kind: 'step', source: { kind: 'user' } }
  const input = { key, revision: 'original', content: 'new line\n' }
  let revision = input.revision
  let writes = 0
  const t = serviceFixture(
    [q3('q3_save_definition', input)],
    async (route, data) => {
      if (route === 'GET /workflow/getDefinition')
        return { key, revision, content: 'old line\n' }
      if (route === 'POST /workflow/saveDefinition') {
        expect(data).toEqual(input)
        writes++
      }
      return []
    },
  )
  try {
    await t.send()
    const { state } = await t.reply()
    if (state.status !== 'confirmation') throw Error('Missing confirmation')
    expect(state.hasDiff).toBe(true)
    const diff = () => t.api.getConfirmationDiff(state.confirmationId)
    const view = await diff()
    expect(view.path).toContain(key.id)
    expect(view.patch).toContain('-old line\n+new line')
    revision = 'changed'
    await expect(diff()).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(writes).toBe(0)
    revision = input.revision
    const late = diff()
    await t.api.confirm(state.confirmationId, 'once')
    await expect(late).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(diff()).rejects.toMatchObject({ code: 'CONFLICT' })
    const [applied] = (await t.reply()).operations ?? []
    expect(applied).toMatchObject({ status: 'completed', hasDiff: true })
    // The diff stays available although the definition has since changed.
    revision = 'applied'
    expect(await t.api.getOperationDiff(state.operationId)).toEqual(view)
    expect(t.events.map((e) => e.operation.status)).toEqual([
      'running',
      'confirmation',
      'running',
      'completed',
    ])
    expect(writes).toBe(1)
  } finally {
    await t.close()
  }
})

test('operations persist before delivery and cancellation continues the same reply', async () => {
  const t = serviceFixture([q3('q3_list_flows'), executeRequest], preview)
  try {
    const turn = await t.send()
    const pending = await t.reply()
    const s = pending.state
    if (s.status !== 'confirmation') throw Error('Missing confirmation')
    expect(s).toMatchObject({
      hasDiff: false,
      title: expect.any(String),
      detail: expect.any(String),
      reason: expect.any(String),
      destructive: expect.any(Boolean),
    })
    await expect(t.api.getConfirmationDiff(s.confirmationId)).rejects.toThrow()
    await t.api.newSession()
    expect(
      (await t.api.listSessions()).items.find(
        (item) => item.id === turn.sessionId,
      )?.status,
    ).toBe('confirmation')
    await t.api.switchSession(turn.sessionId)
    await t.api.confirm(s.confirmationId, 'reject')
    await expect(t.api.confirm(s.confirmationId, 'once')).rejects.toMatchObject(
      { code: 'CONFLICT' },
    )
    const done = await t.reply()
    expect(done).toMatchObject({
      id: pending.id,
      text: 'Finished',
      state: { status: 'completed' },
    })
    expect(
      JSON.parse(t.prompts.at(-1) ?? '{}').observations.at(-1).result.result,
    ).toContain('declined')
    expect(
      t.events.every(
        (e) =>
          e.turnId === turn.turnId &&
          e.sessionId === turn.sessionId &&
          e.messageId === done.id,
      ),
    ).toBe(true)
    const operations = t.events.map((e) => e.operation)
    expect(t.snapshots).toEqual(operations)
    expect(operations.map((op) => op.status)).toEqual([
      'running',
      'completed',
      'running',
      'confirmation',
      'cancelled',
    ])
    const [read, execute] = done.operations ?? []
    if (!read || !execute) throw Error('Missing operation history')
    expect(read.id).not.toBe(execute.id)
    expect(operations.map((op) => op.id)).toEqual([
      read.id,
      read.id,
      execute.id,
      execute.id,
      execute.id,
    ])
    expect(done.operations).toEqual(
      operations.filter(
        (op) => op.status === 'completed' || op.status === 'cancelled',
      ),
    )
  } finally {
    await t.close()
  }
})

test('a declined operation cannot be retried with reordered input in the same turn', async () => {
  let previews = 0
  const retry = q3('q3_execute_flow', {
    force: true,
    scope: { to: 'chip.chip', type: 'to' },
    flow: { id: flow.id, source: flow.source },
  })
  const t = serviceFixture([executeRequest, retry], async (route) => {
    if (route === 'POST /execution/preview') previews++
    return preview(route)
  })
  try {
    await t.send()
    const { state } = await t.reply()
    if (state.status !== 'confirmation') throw Error('Missing confirmation')
    await t.api.confirm(state.confirmationId, 'reject')
    expect((await t.reply()).operations?.map((op) => op.status)).toEqual([
      'cancelled',
      'failed',
    ])
    expect(previews).toBe(1)
  } finally {
    await t.close()
  }
})

test('inactive confirmations cannot be consumed and stop cancels the pending operation', async () => {
  const t = serviceFixture([executeRequest], preview)
  try {
    const turn = await t.send()
    const { state } = await t.reply()
    if (state.status !== 'confirmation') throw Error('Missing confirmation')
    await t.api.newSession()
    for (const decision of ['once', 'reject'] as const)
      await expect(
        t.api.confirm(state.confirmationId, decision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
    await t.api.stop(turn.turnId)
    expect(await t.reply()).toMatchObject({
      state: { status: 'stopped' },
      operations: [{ status: 'cancelled' }],
    })
    expect(t.prompts).toHaveLength(1)
  } finally {
    await t.close()
  }
})

test('stop keeps a late read from completing the operation or resuming the turn', async () => {
  const read = Promise.withResolvers<void>()
  const t = serviceFixture([q3('q3_get_usage_summary')], async (route) =>
    route === 'GET /usage/getSummary' ? read.promise : [],
  )
  try {
    const turn = await t.send()
    await until(() => t.events.length > 0)
    await t.api.stop(turn.turnId)
    read.resolve()
    expect(await t.reply()).toMatchObject({
      state: { status: 'stopped' },
      operations: [{ status: 'cancelled' }],
    })
    expect(t.events.map((e) => e.operation.status)).toEqual([
      'running',
      'cancelled',
    ])
    expect(t.prompts).toHaveLength(1)
  } finally {
    read.resolve()
    await t.close()
  }
})

test('failed operations expose no raw error details', async () => {
  const t = serviceFixture([q3('q3_get_usage_summary')], async (route) => {
    if (route === 'GET /usage/getSummary') throw Error('password=hidden-value')
    return []
  })
  try {
    await t.send()
    const result = await t.reply()
    expect(result.operations?.[0]).toMatchObject({
      status: 'failed',
      reason: expect.any(String),
    })
    expect(JSON.stringify([result, t.events])).not.toContain('hidden-value')
  } finally {
    await t.close()
  }
})
async function fixture(reply: (input: ModelInput) => Promise<string> | string) {
  const t = await composed(
    async (input) => ({
      text: await reply(input),
      tokens: { input: 2, output: 1 },
      charge: { currency: 'USD', amount: 1 },
    }),
    '/bin/true',
    '    cwd: .\n',
  )
  const api = t.c.assistant
  const sessionId = (await api.setModel('team/vendor/model')).id
  const send = (message: string, delivery?: 'queue' | 'steer') =>
    api.send({ message, sessionId, delivery, context: home })
  function current(turn: AssistantTurn) {
    return t.state.assistant
      .messages(turn.sessionId)
      .find((m) => m.turnId === turn.turnId)?.state
  }
  async function wait(turn: AssistantTurn, status: string) {
    await until(() => {
      const s = current(turn)
      if (s?.status === 'failed' || s?.status === 'rejected')
        throw Error(JSON.stringify(s))
      return s?.status === status
    })
    return current(turn)
  }
  return { ...t, api, sessionId, send, wait, current }
}
linux(
  'Retry resumes the held Assistant turn without duplicating its request or messages',
  async () => {
    let calls = 0
    const t = await fixture(() => {
      if (++calls === 1) throw new ModelFailure('quota')
      return 'Resumed'
    })
    try {
      const turn = await t.send('Explain')
      const held = await t.wait(turn, 'held')
      if (held?.status !== 'held') throw Error('Expected a held turn')
      expect(held.request.action).toBe('retry')
      const { requestId } = held.request
      await t.c.connections.retryRequest(requestId)
      await t.wait(turn, 'completed')
      await expect(t.c.connections.retryRequest(requestId)).rejects.toThrow()
      expect(t.state.usage.calls().map((c) => c.requestId)).toEqual([
        requestId,
        requestId,
      ])
      const messages = t.state.assistant.messages(t.sessionId)
      expect(messages.map((m) => m.text)).toEqual(['Explain', 'Resumed'])
      expect(messages.every((m) => m.turnId === turn.turnId)).toBe(true)
    } finally {
      await t.close()
    }
  },
)

linux.each(['retry', 'quota'] as const)(
  'Assistant preserves a timed %s request until an explicit Retry',
  async (kind) => {
    const dispatches: { at: number; target: string; prompt: string }[] = []
    const automaticAttempts = kind === 'retry' ? 4 : 2
    const model = 'team/vendor/model'
    let deadline = ''
    const t = await fixture(({ connectionId, modelId, prompt }) => {
      const at = Date.now()
      dispatches.push({ at, target: `${connectionId}/${modelId}`, prompt })
      if (dispatches.length === 1) deadline = new Date(at + 2200).toISOString()
      if (dispatches.length <= automaticAttempts)
        throw new ModelFailure(
          kind,
          kind === 'quota' || dispatches.length === 1
            ? deadline
            : new Date(at).toISOString(),
        )
      return 'Completed after Retry.'
    })
    const events: AssistantTurn[] = []
    const unsubscribe = t.observer.subscribe((event) => {
      if (event.type === 'assistant.updated') events.push(event.turn)
    })
    try {
      const { observer } = t
      const turn = await t.send('Check the fixture.')
      await until(() => dispatches.length === 1)
      const timed =
        kind === 'quota'
          ? { status: 'exhausted' as const, resetAt: deadline }
          : { status: 'rate_limited' as const, retryAt: deadline }
      expect(await observer.usage.getQuota('team')).toEqual(timed)
      const messages = async () =>
        (await observer.assistant.listMessages(turn.sessionId)).items
      const [pending, pendingReply] = await messages()
      const reason =
        kind === 'quota'
          ? 'Subscription quota exhausted.'
          : 'Model request rate limited.'
      expect(pending).toMatchObject({
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        state: {
          status: 'held',
          request: {
            action: 'wait',
            connectionId: 'team',
            model,
            reason,
            retryAt: deadline,
            ...(kind === 'quota' ? { quotaResetAt: deadline } : {}),
          },
        },
      })
      if (pending?.state.status !== 'held') throw Error('Missing timed hold.')
      if (pendingReply?.role !== 'assistant')
        throw Error('Missing Assistant reply during the timed hold.')
      expect(pendingReply.state).toEqual(pending.state)
      const { requestId } = pending.state.request
      const updates = () =>
        events.filter(({ turnId }) => turnId === turn.turnId)
      await until(() => updates().some(({ state }) => state.status === 'held'))
      expect(updates()).toContainEqual({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        state: pending.state,
      })
      expect(Date.now()).toBeLessThan(Date.parse(deadline))
      await expect(
        t.c.connections.retryRequest(requestId),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await t.c.settings.apply({
        layer: 'session',
        revision: (await t.c.settings.get('session')).revision,
        edits: [
          {
            op: 'set',
            path: ['assistant', 'llm_budget', 'amount'],
            value: 100,
          },
          {
            op: 'set',
            path: ['assistant', 'llm_budget', 'currency'],
            value: 'USD',
          },
        ],
      })
      expect(dispatches).toHaveLength(1)
      expect(
        (await messages()).find(({ id }) => id === pending.id)?.state,
      ).toEqual(pending.state)
      await until(
        () =>
          t.current(turn)?.status === 'held' &&
          dispatches.length === automaticAttempts,
      )
      const held = await t.wait(turn, 'held')
      if (held?.status !== 'held')
        throw Error('Missing held Assistant request.')
      const publicHeld = (await messages()).find(({ role }) => role === 'user')
      expect(publicHeld?.state).toMatchObject({
        status: 'held',
        request: {
          requestId,
          action: 'retry',
          connectionId: 'team',
          model,
          reason,
        },
      })
      await until(() =>
        updates().some(
          ({ state }) =>
            state.status === 'held' && state.request.action === 'retry',
        ),
      )
      const states = updates().map(({ state }) =>
        state.status === 'held' ? state.request.action : state.status,
      )
      expect(states.slice(0, 4)).toEqual([
        'running',
        'wait',
        'running',
        'retry',
      ])
      expect(held.request.quotaResetAt).toBe(
        kind === 'quota' ? deadline : undefined,
      )
      expect(held.request.retryAt).toBeUndefined()
      expect(dispatches).toHaveLength(automaticAttempts)
      expect(dispatches[1]?.at).toBeGreaterThanOrEqual(Date.parse(deadline))
      const calls = async () =>
        (await observer.usage.listCalls({ scope: 'project' })).items
      expect(await calls()).toHaveLength(automaticAttempts)
      await expect(
        observer.connections.retryRequest(requestId),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await t.c.connections.retryRequest(requestId)
      await t.wait(turn, 'completed')
      expect(await messages()).toMatchObject([
        {
          id: pending?.id,
          role: 'user',
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          text: 'Check the fixture.',
        },
        {
          id: pendingReply.id,
          role: 'assistant',
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          text: 'Completed after Retry.',
        },
      ])
      const attempts = await calls()
      expect(attempts).toHaveLength(automaticAttempts + 1)
      expect(new Set(attempts.map(({ id }) => id)).size).toBe(attempts.length)
      for (const attempt of attempts)
        expect(attempt).toMatchObject({
          owner: 'assistant',
          requestId,
          connectionId: 'team',
          modelId: 'vendor/model',
          sessionId: t.c.project.session.id,
        })
      expect(dispatches.map(({ target }) => target)).toEqual(
        Array.from({ length: automaticAttempts + 1 }, () => model),
      )
      expect(new Set(dispatches.map(({ prompt }) => prompt)).size).toBe(1)
      expect(await observer.usage.getQuota('team')).toEqual({
        status: 'available',
      })
    } finally {
      unsubscribe()
      await t.close()
    }
  },
  45000,
)

linux(
  'stopping a timed Assistant hold lets its queued successor run without retrying',
  async () => {
    let reset = ''
    const prompts: string[] = []
    const t = await fixture(({ prompt }) => {
      prompts.push(JSON.parse(prompt).user)
      if (prompts.length === 1) {
        reset = new Date(Date.now() + 2000).toISOString()
        throw new ModelFailure('quota', reset)
      }
      return 'Queued turn completed.'
    })
    try {
      const first = await t.send('Wait for quota.')
      const held = await t.wait(first, 'held')
      if (held?.status !== 'held') throw Error('Missing timed hold.')
      expect(held.request).toMatchObject({ action: 'wait', retryAt: reset })
      const second = await t.send('Follow-up.', 'queue')
      expect(second.state).toEqual({ status: 'queued' })
      expect(prompts).toEqual(['Wait for quota.'])
      await t.api.stop(first.turnId)
      await t.wait(second, 'completed')
      await Bun.sleep(Math.max(0, Date.parse(reset) - Date.now() + 25))
      expect(prompts).toEqual(['Wait for quota.', 'Follow-up.'])
      const { items } = await t.observer.assistant.listMessages(first.sessionId)
      expect(items).toMatchObject([
        { role: 'user', turnId: first.turnId, state: { status: 'stopped' } },
        {
          role: 'assistant',
          turnId: first.turnId,
          state: { status: 'stopped' },
        },
        { role: 'user', turnId: second.turnId, state: { status: 'completed' } },
        {
          role: 'assistant',
          turnId: second.turnId,
          state: { status: 'completed' },
          text: 'Queued turn completed.',
        },
      ])
      const { items: calls } = await t.observer.usage.listCalls({
        scope: 'project',
      })
      expect(calls).toHaveLength(2)
      expect(
        calls.filter(({ requestId }) => requestId === held.request.requestId),
      ).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'subscription completion resumes the matching Assistant turn once on its original model',
  async () => {
    const team: ConnectionInfo = {
      id: 'team',
      provider: 'chatgpt',
      method: 'chatgpt',
      status: 'connecting',
    }
    let complete: ((info: ConnectionInfo) => void) | undefined
    // Keep the real connection API and replace the worker before it can start sign-in.
    const worker = spyOn(
      subscriptions,
      'subscriptionSessions',
    ).mockImplementation((_home, settled) => {
      complete = settled
      return {
        async begin() {
          throw Error('Unexpected subscription sign-in')
        },
        async discover() {
          throw Error('Unexpected passive subscription discovery')
        },
        state(info) {
          return {
            info: info.id === 'team' ? team : { ...info, status: 'connected' },
            models: ['vendor/model'],
            reasoning: [],
            get attemptId(): never {
              throw Error('Unexpected exact subscription status request')
            },
            async cancel() {},
          }
        },
        async cancel(_id, exact) {
          if (exact) throw Error('Unexpected exact subscription cancellation')
        },
        async close() {},
      }
    })
    const calls: string[] = []
    const t = await fixture(({ connectionId, modelId }) => {
      calls.push(`${connectionId}/${modelId}`)
      if (calls.length === 1) throw new ModelFailure('auth')
      return 'Resumed'
    }).finally(() => worker.mockRestore())
    try {
      const user = join(t.root, 'user')
      mkdirSync(user, { recursive: true })
      writeFileSync(
        join(user, 'config.yaml'),
        'llm: {connections: {team: {provider: chatgpt}, other: {provider: chatgpt}}}',
      )
      const turn = await t.send('Explain')
      const held = await t.wait(turn, 'held')
      if (held?.status !== 'held') throw Error('Expected a held Assistant turn')
      const { requestId } = held.request
      expect(held.request.action).toBe('reconnect')
      await expect(t.c.connections.retryRequest(requestId)).rejects.toThrow()
      await t.api.setModel('other/vendor/model')
      const next = await t.api.newSession()
      expect(
        (await t.api.listSessions()).items.find(
          (item) => item.id === turn.sessionId,
        )?.status,
      ).toBe('held')
      expect((await t.c.connections.reconnect('other')).status).toBe(
        'connected',
      )
      expect((await t.c.connections.reconnect('team')).status).toBe(
        'connecting',
      )
      expect(t.current(turn)).toEqual(held)
      team.status = 'connected'
      await expect(
        t.observer.connections.reconnect('team'),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(calls).toHaveLength(1)
      if (!complete) throw Error('Missing subscription completion listener')
      const events: string[] = []
      t.observer.subscribe((e) => {
        if (e.type === 'project.changed') events.push(...e.areas)
      })
      complete(team)
      await t.wait(turn, 'completed')
      expect(await t.api.getSession()).toEqual(next)
      expect((await t.api.switchSession(turn.sessionId)).modelOverride).toBe(
        'other/vendor/model',
      )
      await until(
        () => events.includes('connections') && events.includes('assistant'),
      )
      await t.c.connections.reconnect('team')
      expect(calls).toEqual(['team/vendor/model', 'team/vendor/model'])
      expect(t.state.usage.calls().map((c) => c.requestId)).toEqual([
        requestId,
        requestId,
      ])
      expect(
        t.state.assistant
          .messages(t.sessionId)
          .every((m) => m.state.status === 'completed'),
      ).toBe(true)
      expect(
        (await t.c.problems.list()).items.some(
          (p) =>
            p.target.kind === 'connection' && p.target.connectionId === 'team',
        ),
      ).toBe(false)
    } finally {
      await t.close()
    }
  },
  30000,
)
linux(
  'steer preserves a new binding before the next call and queue waits for the turn',
  async () => {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const prompts: string[] = []
    const t = await fixture(async (input) => {
      prompts.push(input.prompt)
      if (prompts.length === 1) {
        ready.resolve()
        await release.promise
        return 'Interim'
      }
      input.onText('Ready')
      return 'Ready'
    })
    try {
      await t.api.saveDraft('Explain')
      const turn = await t.send('Explain')
      await ready.promise
      expect(await t.api.getDraft()).toBe('')
      const later = await t.send('Later', 'queue')
      expect(later.state.status).toBe('queued')
      const steer = await t.api.send({
        sessionId: t.sessionId,
        message: 'Include settings',
        context: { workbench: 'settings', layer: 'project' },
      })
      expect(steer.turnId).toBe(turn.turnId)
      release.resolve()
      await t.wait(later, 'completed')
      expect(prompts).toHaveLength(3)
      expect(
        JSON.parse(prompts[1] ?? '{}').guidance[0].binding.binding.workbench,
      ).toBe('settings')
      expect(JSON.parse(prompts[2] ?? '{}').user).toBe('Later')
      const messages = await t.observer.assistant.listMessages(t.sessionId)
      expect(messages.items.filter((m) => m.role === 'assistant')).toHaveLength(
        2,
      )
      expect(messages.items.every((m) => m.state.status === 'completed')).toBe(
        true,
      )
    } finally {
      release.resolve()
      await t.close()
    }
  },
  45000,
)
linux.each([
  ['model only', 'team', 'vendor/second'],
  ['connection only', 'other', 'vendor/first'],
])(
  'Assistant IPC pins an active turn through a %s switch and resolves the queued turn at start',
  async (_change, connectionId, modelId) => {
    const root = mkdtempSync(join(tmpdir(), 'q3-assistant-selection-'))
    const user = join(root, 'user')
    const previous = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = user
    const release = Promise.withResolvers<void>()
    const initialModel = 'team/vendor/first'
    const nextModel = `${connectionId}/${modelId}`
    const question = 'Review the design.'
    const guidance = 'Include timing constraints.'
    const queuedQuestion = 'Summarize the findings.'
    const progress = 'Initial findings.'
    const resumed = 'Timing constraints included.'
    const summary = 'Summary complete.'
    let deliveredSteers: string[] | undefined
    let retrySteers: string[] | undefined
    const { agent, turns } = scriptedAgent([
      async ({ host, step, steers }) => {
        await step(progress)
        deliveredSteers = steers
        await release.promise
        await host.beforeCall('primary')
        throw new AgentFailure('quota')
      },
      async ({ step, steers }) => {
        retrySteers = steers
        await step(resumed)
      },
      async ({ step }) => step(summary),
    ])
    const clients: Awaited<ReturnType<typeof connectProject>>[] = []
    let state: ProjectState | undefined
    let server: ReturnType<typeof serveProject> | undefined
    try {
      mkdirSync(user, { recursive: true })
      writeFileSync(
        join(user, 'config.yaml'),
        'llm: {connections: {team: {provider: openai}, other: {provider: openai}}}\n',
      )
      const project = await initializeProject(root)
      state = ProjectState.open(root)
      state.assistantCatalog.write(
        connectionKey('team', { provider: 'openai' }),
        [
          ['vendor/first', ['high']],
          ['vendor/second', ['low']],
        ],
      )
      state.assistantCatalog.write(
        connectionKey('other', { provider: 'openai' }),
        [['vendor/first', ['low']]],
      )
      const socket = join(root, 'test.sock')
      server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        async () => {
          throw Error('Unexpected non-Assistant model call')
        },
        agent,
      )
      const manager = await connectProject(socket)
      clients.push(manager)
      const observer = await connectProject(socket)
      clients.push(observer)
      const chat = manager.assistant
      const { id: sessionId } = await chat.getSession()
      const messages = async () =>
        (await observer.assistant.listMessages(sessionId)).items
      const events: AssistantTurn[] = []
      observer.subscribe((event) => {
        if (event.type === 'assistant.updated') events.push(event.turn)
      })
      const statuses = (turn: AssistantTurn) =>
        events
          .filter((event) => event.turnId === turn.turnId)
          .map(({ state }) => state.status)

      await chat.setModel(initialModel)
      await chat.setReasoning({
        sessionId,
        model: initialModel,
        variant: 'high',
      })
      const active = await chat.send({
        sessionId,
        message: question,
        context: home,
      })
      await until(() => deliveredSteers !== undefined)
      const queued = await chat.send({
        sessionId,
        message: queuedQuestion,
        context: home,
        delivery: 'queue',
      })
      expect(queued.state.status).toBe('queued')
      expect((await chat.setModel(nextModel)).id).toBe(sessionId)
      await chat.setReasoning({ sessionId, model: nextModel, variant: 'low' })
      expect(await observer.assistant.getReasoning(sessionId)).toEqual({
        sessionId,
        model: nextModel,
        variants: ['low'],
        variant: 'low',
      })
      const steered = await chat.send({
        sessionId,
        message: guidance,
        context: home,
        delivery: 'steer',
      })
      expect(steered).toMatchObject({
        turnId: active.turnId,
        state: { status: 'running' },
      })
      await until(() => !!deliveredSteers?.length)
      expect(deliveredSteers).toEqual([expect.stringContaining(guidance)])
      expect(turns).toHaveLength(1)
      expect(turns[0]?.signal.aborted).toBe(false)
      release.resolve()

      await until(() => statuses(active).includes('held'))
      const beforeRetry = await messages()
      const held = beforeRetry.find(
        (m) => m.turnId === active.turnId && m.text === question,
      )?.state
      expect(held).toMatchObject({
        status: 'held',
        request: { action: 'retry', connectionId: 'team', model: initialModel },
      })
      if (held?.status !== 'held') throw Error('Missing active request hold.')
      expect(
        beforeRetry.find((m) => m.turnId === queued.turnId)?.state.status,
      ).toBe('queued')
      expect(turns).toHaveLength(1)
      await manager.connections.retryRequest(held.request.requestId)
      await until(() => statuses(queued).includes('completed'))
      expect(statuses(active)).toEqual([
        'running',
        'held',
        'running',
        'completed',
      ])
      expect(statuses(queued)).toEqual(['queued', 'running', 'completed'])
      expect(
        turns.map(({ connectionId, modelId, variant }) => [
          connectionId,
          modelId,
          variant,
        ]),
      ).toEqual([
        ['team', 'vendor/first', 'high'],
        ['team', 'vendor/first', 'high'],
        [connectionId, modelId, 'low'],
      ])
      expect(turns[0]?.prompt).toEndWith(question)
      expect(turns[1]?.prompt).toBe(continuation)
      expect(turns[1]?.agentSessionId).toBe('sdk-1')
      expect(retrySteers).toEqual([])
      expect(deliveredSteers).toHaveLength(1)
      expect(turns[2]?.prompt).toEndWith(queuedQuestion)
      expect(turns[2]?.agentSessionId).toBe(
        connectionId === 'team' ? 'sdk-1' : undefined,
      )
      expect(
        turns[2]?.history
          .split('\n')
          .filter((line) => /^(User|Assistant): /.test(line)),
      ).toEqual([
        `User: ${question}`,
        `Assistant: ${progress}`,
        `User: ${guidance}`,
      ])
      expect(turns[2]?.history).toContain(resumed)

      const { items: calls } = await observer.usage.listCalls({
        scope: 'project',
      })
      expect(calls).toHaveLength(4)
      const activeCalls = calls.filter(
        (call) => call.requestId === held.request.requestId,
      )
      expect(activeCalls).toHaveLength(3)
      expect(activeCalls).toMatchObject(
        Array.from({ length: 3 }, () => ({
          connectionId: 'team',
          modelId: 'vendor/first',
        })),
      )
      expect(calls.find((call) => !activeCalls.includes(call))).toMatchObject({
        connectionId,
        modelId,
      })

      const history = await messages()
      expect(history).toHaveLength(5)
      expect(
        history.every(
          (m) => m.sessionId === sessionId && m.state.status === 'completed',
        ),
      ).toBe(true)
      for (const { id } of beforeRetry) {
        expect(history.filter((m) => m.id === id)).toHaveLength(1)
      }
      expect(
        history.filter((m) => m.role === 'user').map((m) => [m.turnId, m.text]),
      ).toEqual([
        [active.turnId, question],
        [queued.turnId, queuedQuestion],
        [active.turnId, guidance],
      ])
      expect(
        history
          .filter((m) => m.role === 'assistant')
          .map((m) => [m.turnId, m.text]),
      ).toEqual([
        [active.turnId, `${progress}\n\n${resumed}`],
        [queued.turnId, summary],
      ])
      expect(await observer.assistant.getSession()).toMatchObject({
        id: sessionId,
        modelOverride: nextModel,
      })
      await expect(
        manager.connections.retryRequest(held.request.requestId),
      ).rejects.toThrow()
    } finally {
      release.resolve()
      await Promise.allSettled(clients.map((client) => client.close()))
      await server?.stop(true)
      state?.close()
      restoreUserHome(previous)
      rmSync(root, { recursive: true, force: true })
    }
  },
  45000,
)

linux(
  'a late response stays with the prior session and stopping an assistant turn leaves the execution intact',
  async () => {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const t = await fixture(async ({ signal, prompt, modelId }) => {
      if (JSON.parse(prompt).user === 'Queued') return modelId
      if (JSON.parse(prompt).user === 'Old') {
        ready.resolve()
        await release.promise
        return 'Old response'
      }
      await new Promise<void>((done) =>
        signal.addEventListener('abort', () => done(), { once: true }),
      )
      return 'Discarded'
    })
    try {
      const old = await t.send('Old')
      await ready.promise
      const queued = await t.send('Queued', 'queue')
      const next = await t.api.newSession()
      expect(next.modelOverride).toBeNull()
      await t.api.setModel('team/model')
      expect(
        (await t.api.listSessions()).items.find(
          (item) => item.id === old.sessionId,
        )?.status,
      ).toBe('running')
      release.resolve()
      await t.wait(old, 'completed')
      await t.wait(queued, 'completed')
      expect((await t.api.listMessages(next.id)).items).toHaveLength(0)
      const history = (await t.api.listMessages(t.sessionId)).items
      expect(
        history.filter((m) => m.role === 'assistant').map((m) => m.text),
      ).toEqual(['Old response', 'vendor/model'])
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      const task = await t.api.send({
        sessionId: next.id,
        message: 'New',
        context: home,
      })
      await t.api.stop(task.turnId)
      expect(t.current(task)?.status).toBe('stopped')
      expect(t.state.executions.get(id).state.execution.status).toBe('waiting')
    } finally {
      release.resolve()
      await t.close()
    }
  },
  45000,
)
linux(
  'Assistant executes the confirmed preview once and reports the accepted outcome',
  async () => {
    const t = await fixture(({ prompt }) =>
      JSON.parse(prompt).observations.length
        ? 'Execution accepted.'
        : q3('q3_execute_flow', {
            flow,
            scope: { type: 'to', to: 'chip.chip' },
            force: true,
          }),
    )
    try {
      await t.trust()
      const turn = await t.send('Execute to chip.chip')
      const s = await t.wait(turn, 'confirmation')
      if (s?.status !== 'confirmation') throw Error('No confirmation')
      expect(s.title).toBe('Force run')
      expect(s.hasDiff).toBe(false)
      expect(t.state.executions.latest()).toBeNull()
      await expect(
        t.observer.assistant.confirm(s.confirmationId, 'once'),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await t.api.confirm(s.confirmationId, 'once')
      await expect(
        t.api.confirm(s.confirmationId, 'once'),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await t.wait(turn, 'completed')
      expect(t.state.executions.latest()?.state.execution.scope).toMatchObject({
        type: 'to',
      })
      await until(
        () => t.state.executions.latest()?.state.execution.status === 'waiting',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'Assistant Execute to Lint matches the direct scoped preview and uses the same prerequisite gate',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const input = { flow, scope: { type: 'to', to: 'dv.lint' } } as const
    const replies = {
      blocked: 'Check out a local branch before executing.',
      accepted: 'Execution accepted; the work has not completed.',
    }
    const observations: unknown[] = []
    const t = await composed(
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        const [observation] = request.observations
        if (observation) observations.push(observation)
        const text = observation
          ? request.user === 'Try Execute to Lint on detached HEAD'
            ? replies.blocked
            : replies.accepted
          : q3('q3_execute_flow', input)
        return { text, tokens: { input: 2, output: 1 } }
      },
      "/bin/sh -c 'echo approved-rtl > source.sv'",
      `    cwd: .
  inspect:
    cmd: /bin/cat source.sv
    cwd: .
`,
      `${header}gate: manual
outputs: {rtl: {paths: [source.sv]}}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
    )
    const { c, observer, git, root, state } = t
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    const producer = 'chip.chip'
    const lint = input.scope.to
    function turnState(turn: AssistantTurn) {
      return state.assistant
        .messages(turn.sessionId)
        .find((message) => message.turnId === turn.turnId)?.state
    }
    try {
      const files = [
        {
          kind: 'step',
          id: 'lint',
          fields: `inputs: [rtl]
tasks:
  - inspect: {type: tool, tool: inspect, read: [rtl]}
`,
        },
        {
          kind: 'step',
          id: 'sibling',
          fields: `inputs: [rtl]
tasks:
  - inspect: {type: tool, tool: inspect, read: [rtl]}
`,
        },
        {
          kind: 'step',
          id: 'downstream',
          fields: 'tasks: [{unexpected: {type: tool, tool: inspect}}]\n',
        },
        { kind: 'stage', id: 'dv', fields: 'steps: [lint, downstream]\n' },
        { kind: 'stage', id: 'side', fields: 'steps: [sibling]\n' },
      ] as const
      for (const { kind, id, fields } of files)
        await c.workflow.createDefinition({
          key: { ...flow, kind, id },
          content: `${header}${fields}---\n`,
        })
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `${header}stages: [chip, dv, side]\n---\n`,
      })
      const graph = await c.workflow.resolveFlow(flow)
      expect(graph.dependencies).toEqual(
        expect.arrayContaining([
          { from: producer, to: lint, reason: 'artifact', artifactId: 'rtl' },
          {
            from: producer,
            to: 'side.sibling',
            reason: 'artifact',
            artifactId: 'rtl',
          },
          { from: lint, to: 'dv.downstream', reason: 'stage_order' },
        ]),
      )
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const sessionId = (await c.assistant.setModel('team/vendor/model')).id
      const send = (message: string) =>
        c.assistant.send({ sessionId, message, context: home })
      const executions = async () =>
        (await observer.execution.listExecutions({ flow })).items
      const calls = async () => (await observer.tools.listHistory()).items
      const noDispatch = async () => {
        expect(await executions()).toEqual([])
        expect(await calls()).toEqual([])
      }

      const initialHead = head()
      git('switch', '--detach', initialHead)
      const blocked = await c.execution.preview(input)
      const blocker = blocked.blockers.find(
        ({ severity }) => severity === 'error',
      )
      if (!blocker) throw Error('Expected a real Git target blocker.')
      expect(blocker.code).toBe('GIT_HEAD_DETACHED')
      await expect(
        c.execution.execute({ previewId: blocked.id }),
      ).rejects.toMatchObject({ code: 'BLOCKED' })
      const negative = await send('Try Execute to Lint on detached HEAD')
      await until(() => turnState(negative)?.status === 'completed')
      const rejected = (
        await observer.assistant.listMessages(sessionId)
      ).items.find(
        (m) => m.turnId === negative.turnId && m.role === 'assistant',
      )
      expect(rejected).toMatchObject({
        text: replies.blocked,
        operations: [{ status: 'failed', reason: blocker.message }],
      })
      const { id: blockedPreviewId, ...blockedPlan } = blocked
      expect(observations).toHaveLength(1)
      const observed = observations[0] as { result: { id: unknown } }
      const { id: observedId, ...observedPlan } = observed.result
      // The tool result is the preview itself, with its blocker.
      expect(typeof observedId).toBe('string')
      expect(observedId).not.toBe('')
      expect(observedId).not.toBe(blockedPreviewId)
      expect(observedPlan).toEqual(blockedPlan)
      await noDispatch()

      git('switch', 'main')
      const { id: directId, ...direct } = await c.execution.preview(input)
      expect(direct).toMatchObject({
        flow,
        scope: input.scope,
        mode: 'default',
        force: false,
        blockers: [],
        steps: [
          { stepId: producer, action: 'run', gate: 'manual' },
          { stepId: lint, action: 'run', gate: 'manual' },
        ],
      })
      // An explicit request runs without a confirmation.
      const positive = await send('Execute to Lint')
      await until(() => turnState(positive)?.status === 'completed')
      const [started] = await executions()
      if (!started) throw Error('Missing Assistant execution.')
      const executionId = started.id
      expect(await executions()).toHaveLength(1)
      const current = () => state.executions.get(executionId)
      expect(current().preview.id).not.toBe(directId)
      expect(current().preview).toEqual({ ...direct, id: current().preview.id })
      expect(started.scope).toEqual(input.scope)
      expect(observations[1]).toMatchObject({
        result: { result: { executionId, outcome: 'started' } },
      })
      const accepted = (
        await observer.assistant.listMessages(sessionId)
      ).items.find(
        (m) => m.turnId === positive.turnId && m.role === 'assistant',
      )
      expect(accepted).toMatchObject({
        text: replies.accepted,
        operations: [{ status: 'completed' }],
      })
      await until(() => current().state.steps[producer]?.status === 'waiting')
      const [generated] = current().runs
      if (!generated) throw Error('Missing prerequisite.')
      const result = await observer.review.getResult({
        stepRunId: generated.id,
      })
      const [output] = result.outputs
      if (!output) throw Error('Missing generated RTL.')
      expect(result).toMatchObject({
        gate: 'manual',
        approval: null,
        canApprove: true,
      })
      expect(await observer.review.getChecks(result.ref)).toMatchObject([
        { check: { kind: 'exists', artifact: 'rtl' }, status: 'passed' },
      ])
      expect(current().runs.map(({ stepId }) => stepId)).toEqual([producer])
      expect((await calls()).map(({ stepId }) => stepId)).toEqual([producer])
      expect(head()).toBe(initialHead)
      const approval = await c.review.approve(result.ref)
      await until(() => current().state.steps[lint]?.status === 'waiting')
      const lintRun = current().runs.find(({ stepId }) => stepId === lint)
      const lintCall = (await calls()).find(({ stepId }) => stepId === lint)
      if (!lintRun || !lintCall) throw Error('Lint did not consume its input.')
      expect(lintRun.id).not.toBe(generated.id)
      expect(lintRun.workId).toBe(generated.workId)
      expect(lintRun.worktree).toBe(generated.worktree)
      const local = lintRun.revision
      expect(head()).toBe(initialHead)
      expect(await Bun.file(join(root, 'source.sv')).exists()).toBe(false)
      expect(git('rev-parse', `${local}^`).toString().trim()).toBe(initialHead)
      expect(git('diff', '--name-only', initialHead, local).toString()).toBe(
        'source.sv\n',
      )
      expect(git('show', `${local}:source.sv`).toString()).toBe(
        'approved-rtl\n',
      )
      expect(git('show', '-s', '--format=%B', local).toString()).toContain(
        `Step-Run: ${generated.id}`,
      )
      expect(state.results.get(generated.id)).toMatchObject({
        mergeState: 'pending',
        result: { approval },
      })
      expect((await observer.tools.readLog(lintCall.id)).text).toBe(
        'approved-rtl\n',
      )
      expect(
        (await observer.tools.getCall(lintCall.id)).inputRevisions,
      ).toEqual({ rtl: output.revision })
      const lintResult = await observer.review.getResult({
        stepRunId: lintRun.id,
      })
      expect(lintResult).toMatchObject({ gate: 'manual', approval: null })
      await c.review.approve(lintResult.ref)
      expect(
        (await observer.execution.getState(executionId)).execution.status,
      ).toBe('completed')
      expect(head()).toBe(local)
      expect(git('rev-list', `${initialHead}..HEAD`).toString()).toBe(
        `${local}\n`,
      )
      expect(await Bun.file(join(root, 'source.sv')).text()).toBe(
        'approved-rtl\n',
      )
      expect(
        current()
          .runs.map(({ stepId }) => stepId)
          .sort(),
      ).toEqual([producer, lint])
      expect((await calls()).map(({ stepId }) => stepId).sort()).toEqual([
        producer,
        lint,
      ])
      expect(await executions()).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'auto approval records the Assistant and charges only the Assistant budget',
  async () => {
    const t = await fixture(() => JSON.stringify({ decision: 'approve' }))
    try {
      await t.trust()
      const preview = await t.c.execution.preview({ flow, mode: 'auto' })
      const { executionId } = await t.c.execution.execute({
        previewId: preview.id,
      })
      await until(
        () =>
          t.state.executions.get(executionId).state.execution.status ===
          'completed',
      )
      const run = t.state.executions.get(executionId).runs[0]
      if (!run) throw Error('Missing approved run')
      expect(t.state.results.get(run.id).result.approval?.actor).toBe(
        'assistant',
      )
      const calls = await t.c.usage.listCalls({ scope: 'session', executionId })
      expect(calls.items.map((c) => c.owner)).toEqual(['assistant'])
      expect(t.state.usage.executionCalls(executionId)).toHaveLength(0)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a missing Assistant model leaves a manual fallback and explicit selection retries the eligible gate once',
  async () => {
    let attempts = 0
    const t = await fixture(() => {
      attempts++
      return '{"decision":"approve"}'
    })
    try {
      await t.api.setModel(null)
      await t.trust()
      const preview = await t.c.execution.preview({ flow, mode: 'auto' })
      const { executionId } = await t.c.execution.execute({
        previewId: preview.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() =>
        current().activities.some((a) => a.id.includes('-readiness-')),
      )
      expect(current().state.execution.status).toBe('waiting')
      expect(Object.values(current().state.steps)[0]?.reason).toContain(
        'Assistant model or connection unavailable',
      )
      expect((await t.c.getSnapshot()).problems.errors).toBe(1)
      expect(attempts).toBe(0)
      await t.api.setModel('team/model')
      await until(() => current().state.execution.status === 'completed')
      expect((await t.c.getSnapshot()).problems.errors).toBe(0)
      expect(attempts).toBe(1)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'an explicit approval request binds to the exact result and an assessment approves nothing',
  async () => {
    let ref: unknown
    const t = await fixture(({ prompt }) => {
      const request = JSON.parse(prompt)
      if (request.observations.length) return 'Approved'
      if (request.user === 'Assess') return 'All checks passed'
      return q3('q3_approve_result', ref)
    })
    try {
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status === 'waiting')
      const run = current().runs[0]
      if (!run) throw Error('Missing step')
      const result = () => t.state.results.get(run.id).result
      ref = result().ref
      await t.wait(await t.send('Assess'), 'completed')
      expect(result().approval).toBeNull()
      const turn = await t.send('Approve')
      await t.wait(turn, 'completed')
      expect(result().approval).toMatchObject({
        actor: 'assistant',
        authorization: { kind: 'assistant_request', id: turn.turnId },
      })
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'ambiguous Lint approval asks for a choice and an exact requested approval leaves the other gate waiting',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const ambiguous = 'Approve the Lint result.'
    const assess = 'Does this selected Lint result look acceptable?'
    const approve = 'Approve this selected Lint result.'
    const question = 'Which Lint result: main.lint or other.lint?'
    const checked = 'The selected Lint report exists and its check passed.'
    const prompts: string[] = []
    const t = await composed(
      async ({ prompt }) => {
        prompts.push(prompt)
        const { user, binding, observations } = JSON.parse(prompt)
        let text: string
        if (user === ambiguous) text = q3('q3_ask_user', { question })
        else if (user === assess) {
          if (!observations.length)
            text = q3('q3_get_checks', binding.result.ref)
          else {
            const [check] = observations[0].result
            if (
              check?.status !== 'passed' ||
              check.check.artifact !== 'main_report'
            )
              throw Error('Missing selected Lint check evidence.')
            text = checked
          }
        } else if (user === approve)
          text = observations.length
            ? 'Approved the selected Lint result.'
            : q3('q3_approve_result', binding.result.ref)
        else throw Error('Unexpected Assistant approval request.')
        return { text, tokens: { input: 2, output: 1 } }
      },
      "/bin/sh -c 'echo main-lint > main.txt'",
      `    cwd: .
  other:
    cmd: "/bin/sh -c 'echo other-lint > other.txt'"
    cwd: .
execution:
  max_parallel_worktrees: 2
`,
      `${header}gate: manual
outputs: {main_report: {paths: [main.txt]}}
tasks:
  - inspect: {type: tool, tool: lint, write: [main_report]}
pass: [{kind: exists, artifact: main_report}]
---
`,
    )
    const { c, observer, git, root, state } = t
    const api = c.assistant
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    function turnState(turn: AssistantTurn) {
      return state.assistant
        .messages(turn.sessionId)
        .find((message) => message.turnId === turn.turnId)?.state
    }
    try {
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'other' },
        content: `${header}gate: manual
outputs: {other_report: {paths: [other.txt]}}
tasks:
  - inspect: {type: tool, tool: other, write: [other_report]}
pass: [{kind: exists, artifact: other_report}]
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'other' },
        content: `${header}steps: [{other: {as: lint}}]\n---\n`,
      })
      const stageKey = { ...flow, kind: 'stage' } as const
      const stage = await c.workflow.getDefinition(stageKey)
      await c.workflow.saveDefinition({
        key: stageKey,
        revision: stage.revision,
        content: `${header}steps: [{chip: {as: lint}}]\n---\n`,
      })
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: `${header}stages: [{chip: {as: main}}, other]\n---\n`,
      })
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const sessionId = (await api.setModel('team/vendor/model')).id
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(
        () =>
          current().runs.length === 2 &&
          current().runs.every(({ status }) => status === 'waiting'),
      )
      const main = current().runs.find(({ stepId }) => stepId === 'main.lint')
      const other = current().runs.find(({ stepId }) => stepId === 'other.lint')
      if (!main || !other) throw Error('Missing simultaneous Lint results.')
      const selected = await observer.review.getResult({ stepRunId: main.id })
      const sibling = await observer.review.getResult({ stepRunId: other.id })
      expect(selected.ref.revision).not.toBe(sibling.ref.revision)
      for (const result of [selected, sibling])
        expect(result).toMatchObject({
          gate: 'manual',
          canApprove: true,
          approval: null,
        })
      const checks = await observer.review.getChecks(selected.ref)
      expect(checks.map(({ status }) => status)).toEqual(['passed'])
      const before = head()
      const runs = await observer.execution.listStepRuns({ executionId })
      const calls = await observer.tools.listHistory()
      const unchanged = async () => {
        expect(await observer.review.getResult(selected.ref)).toEqual(selected)
        expect(await observer.review.getResult(sibling.ref)).toEqual(sibling)
        expect(await observer.execution.listStepRuns({ executionId })).toEqual(
          runs,
        )
        expect(await observer.tools.listHistory()).toEqual(calls)
        expect(head()).toBe(before)
        expect(await Bun.file(join(root, 'main.txt')).exists()).toBe(false)
        expect(await Bun.file(join(root, 'other.txt')).exists()).toBe(false)
      }
      const reply = async (turn: AssistantTurn) =>
        (await observer.assistant.listMessages(sessionId)).items.find(
          (m) => m.turnId === turn.turnId && m.role === 'assistant',
        )
      const noSelection = { workbench: 'execution', executionId } as const
      const unclear = await api.send({
        sessionId,
        message: ambiguous,
        context: noSelection,
      })
      await until(() => turnState(unclear)?.status === 'clarification')
      const clarification = await reply(unclear)
      if (clarification?.role !== 'assistant')
        throw Error('Missing Assistant clarification.')
      expect(clarification).toMatchObject({
        text: question,
        state: { status: 'clarification', question },
      })
      // The question itself is the only activity.
      expect(clarification.operations).toMatchObject([{ kind: 'question' }])
      const unbound = JSON.parse(prompts[0] ?? '{}').binding
      expect(unbound.binding).toEqual(noSelection)
      expect(unbound.result).toBeUndefined()
      await unchanged()

      const context = {
        ...noSelection,
        stepRunId: main.id,
        revision: selected.ref.revision,
      }
      const assessment = await api.send({ sessionId, message: assess, context })
      await until(() => turnState(assessment)?.status === 'completed')
      expect(await reply(assessment)).toMatchObject({
        text: checked,
        operations: [{ status: 'completed' }],
      })
      expect(JSON.parse(prompts[1] ?? '{}').binding).toMatchObject({
        binding: context,
        run: { id: main.id, workId: main.workId, revision: main.revision },
        result: { ref: selected.ref },
      })
      expect(JSON.parse(prompts[2] ?? '{}').observations).toEqual([
        { request: q3('q3_get_checks', selected.ref), result: checks },
      ])
      await unchanged()

      const explicit = await api.send({ sessionId, message: approve, context })
      await until(() => turnState(explicit)?.status === 'completed')
      expect(await observer.review.getResult(selected.ref)).toMatchObject({
        approval: {
          actor: 'assistant',
          result: selected.ref,
          authorization: {
            kind: 'assistant_request',
            id: explicit.turnId,
            revision: sessionId,
          },
        },
      })
      expect(await reply(explicit)).toMatchObject({
        text: 'Approved the selected Lint result.',
        operations: [{ status: 'completed' }],
      })
      expect(await observer.review.getResult(sibling.ref)).toEqual(sibling)
      const execution = await observer.execution.getState(executionId)
      expect(execution.steps[other.stepId]).toMatchObject({
        currentRunId: other.id,
        status: 'waiting',
      })
      expect(execution.steps[main.stepId]?.status).toBe('completed')
      expect(execution.execution.status).toBe('waiting')
      expect(await observer.tools.listHistory()).toEqual(calls)
      expect(head()).not.toBe(before)
      expect(await Bun.file(join(root, 'main.txt')).text()).toBe('main-lint\n')
      expect(await Bun.file(join(root, 'other.txt')).exists()).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a requested discussion records the Assistant sender separately from the user request',
  async () => {
    let context: unknown
    const t = await fixture(({ prompt }) =>
      JSON.parse(prompt).observations.length
        ? 'Discussion opened.'
        : q3('q3_open_feedback', {
            context,
            target: { kind: 'step' },
            intent: 'discuss',
            content: 'Review the timing assumptions.',
          }),
    )
    try {
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status === 'waiting')
      const run = current().runs[0]
      if (!run) throw Error('No run')
      context = {
        stepRunId: run.id,
        revision: run.revision,
        workId: run.workId,
      }
      const turn = await t.send('Open a discussion about timing.')
      await t.wait(turn, 'completed')
      const first = (await t.c.tickets.listMessages({ flow })).items[0]
      if (!first) throw Error('Missing thread')
      expect(first.sender.type).toBe('assistant')
      const ticket = await t.c.tickets.getTicket(first.ticketId)
      expect(
        ticket.evidence.some(
          (e) => e.kind === 'assistant_request' && e.id === turn.turnId,
        ),
      ).toBe(true)
      expect(ticket.blocking).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'private ticket explanations stay private and a requested RTL relay receives a same-thread reply',
  async () => {
    const privateRequestMarker = 'private-request-cobalt'
    const privateAnswerMarker = 'private-answer-amber'
    const privateRequest = `Explain privately: ${privateRequestMarker}.`
    const privateAnswer = `Only the private chat sees ${privateAnswerMarker}.`
    const relayRequest = 'Relay only the reset question to RTL.'
    const publicQuestion = 'Should the reset be active low?'
    const publicReply = 'RTL confirms active-low reset.'
    const rtl = { type: 'step', stepId: 'rtl.chip' } as const
    const assistantActor = { type: 'assistant' } as const
    const rtlPrompts: string[] = []
    const privatePrompts: string[] = []
    const releaseRtl = Promise.withResolvers<void>()
    let relay: unknown
    const t = await composed(
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        let text: string
        if (request.discussion) {
          rtlPrompts.push(prompt)
          await releaseRtl.promise
          text = JSON.stringify({ content: publicReply })
        } else {
          privatePrompts.push(prompt)
          if (request.user === privateRequest) text = privateAnswer
          else if (request.user === relayRequest)
            text = request.observations.length
              ? 'Question relayed.'
              : q3('q3_send_ticket_message', relay)
          else throw Error('Unexpected Assistant request.')
        }
        return { text, tokens: { input: 2, output: 1 } }
      },
      "/bin/sh -c 'echo checked > rtl.txt'",
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: RTL review
gate: manual
model: team/vendor/model
outputs: {rtl: {paths: [rtl.txt]}}
tasks:
  - verify: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
    )
    const { c, observer, git, state } = t
    const api = c.assistant
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    function turnState(turn: AssistantTurn) {
      return state.assistant
        .messages(turn.sessionId)
        .find((message) => message.turnId === turn.turnId)?.state
    }
    try {
      const home = join(t.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `---
schema_version: 1
version: "1.0.0"
description: RTL ticket relay
stages: [{chip: {as: rtl}}]
---
`,
      })
      const { id: sessionId } = await api.setModel('team/vendor/model')
      await t.trust()
      const before = head()
      const executionId = await t.start()
      const execution = () => state.executions.get(executionId)
      await until(
        () => execution().state.steps[rtl.stepId]?.status === 'waiting',
      )
      const [run] = execution().runs
      if (!run) throw Error('Missing waiting RTL run.')
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const result = await c.review.getResult({ stepRunId: run.id })
      const { id: ticketId } = await c.tickets.createFeedback({
        context,
        target: { kind: 'step' },
        intent: 'discuss',
        content: 'Review the reset convention.',
      })
      const tickets = observer.tickets
      const shared = async () =>
        (await tickets.listMessages({ ticketId })).items
      const original = await shared()
      const [opening] = original
      if (!opening) throw Error('Missing opening ticket message.')
      expect(original).toHaveLength(1)
      const ticket = await tickets.getTicket(ticketId)
      const review = () => observer.review.getResult(result.ref)
      const originalReview = await review()
      expect(originalReview).toMatchObject({
        approval: null,
        repairStarted: false,
      })
      const binding = {
        workbench: 'group_chat',
        ticketId,
        messageId: opening.id,
      } as const
      const explanation = await api.send({
        sessionId,
        message: privateRequest,
        context: binding,
      })
      await until(() => turnState(explanation)?.status === 'completed')
      const chat = (await observer.assistant.listMessages(sessionId)).items
      expect(chat).toMatchObject([
        { role: 'user', text: privateRequest, context: binding },
        { role: 'assistant', text: privateAnswer },
      ])
      const unchanged = async () => {
        expect(await shared()).toEqual(original)
        expect(await tickets.getTicket(ticketId)).toEqual(ticket)
        expect(await review()).toEqual(originalReview)
        expect(rtlPrompts).toEqual([])
      }
      await unchanged()

      relay = {
        ticketId,
        replyTo: opening.id,
        recipients: [rtl],
        mentions: [{ participant: rtl, workId: run.workId }],
        content: publicQuestion,
      }
      const turn = await api.send({
        sessionId,
        message: relayRequest,
        context: binding,
      })
      await until(() => rtlPrompts.length > 0)
      expect(privatePrompts[1]).toContain(privateRequest)
      expect(privatePrompts[1]).toContain(privateAnswer)
      const [rtlPrompt] = rtlPrompts
      if (!rtlPrompt) throw Error('Missing RTL discussion invocation.')
      const [, posted] = await shared()
      if (!posted) throw Error('Missing posted relay.')
      expect(posted).toMatchObject({
        ticketId,
        sender: assistantActor,
        replyTo: opening.id,
        recipients: [rtl],
        mentions: [{ participant: rtl, workId: run.workId }],
        context,
        content: publicQuestion,
      })
      const confirmed = await tickets.getTicket(ticketId)
      expect(confirmed.evidence).toEqual([
        ...ticket.evidence,
        { kind: 'assistant_request', id: turn.turnId, revision: sessionId },
        { kind: 'message', id: posted.id, revision: turn.turnId },
      ])
      expect(JSON.parse(rtlPrompt)).toMatchObject({
        discussion: {
          actor: rtl.stepId,
          replyTo: posted.id,
          context,
          result: { ref: result.ref, outputs: result.outputs },
          ticket: { id: ticketId, context },
        },
      })
      expect(
        JSON.parse(rtlPrompt).discussion.messages.map(
          ({ id }: { id: string }) => id,
        ),
      ).toEqual([opening.id, posted.id])
      expect(rtlPrompt).not.toContain(privateRequestMarker)
      expect(rtlPrompt).not.toContain(privateAnswerMarker)
      releaseRtl.resolve()
      await until(
        () => state.tickets.get(ticketId).ticket.discussionTurns === 1,
      )
      await until(() => turnState(turn)?.status === 'completed')
      const thread = await shared()
      expect(thread).toHaveLength(3)
      expect(thread.slice(0, 2)).toEqual([opening, posted])
      expect(thread[2]).toMatchObject({
        ticketId,
        sender: rtl,
        recipients: [assistantActor],
        replyTo: posted.id,
        context,
        content: publicReply,
      })
      expect(JSON.stringify(thread)).not.toContain(privateRequestMarker)
      expect(JSON.stringify(thread)).not.toContain(privateAnswerMarker)
      expect(rtlPrompts).toHaveLength(1)
      expect(await review()).toEqual(originalReview)
      expect(await tickets.getResolution(ticketId)).toBeNull()
      expect((await tickets.getTicket(ticketId)).openQuestions).toEqual([])
      expect(
        (await observer.execution.listStepRuns({ executionId })).items,
      ).toEqual([run])
      expect(head()).toBe(before)
    } finally {
      releaseRtl.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'Assistant compares exact DV and Lint report bytes and refuses a file outside their evidence',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const dvReport = 'DV count: 7\n'
    const lintReport = 'Lint count: 2\n'
    const unrelated = 'unrelated-file-ochre'
    const compareRequest = 'Compare the DV and Lint report counts.'
    const outsideRequest = 'Read the unrelated file through the Lint report.'
    const action = (input: unknown) => q3('q3_get_artifact_file', input)
    const prompts: string[] = []
    const comparison = 'DV reports 7; Lint reports 2; difference: 5.'
    let reads: unknown[] = []
    let outside: unknown
    const t = await composed(
      async ({ prompt }) => {
        prompts.push(prompt)
        const { user, observations } = JSON.parse(prompt)
        let text: string
        if (user === outsideRequest)
          text = observations.length
            ? 'That file is not part of the report.'
            : action(outside)
        else if (user === compareRequest) {
          if (observations.length < reads.length)
            text = action(reads[observations.length])
          else {
            const count = (label: string, index: number) => {
              const value = observations[index]?.result?.content
              const match =
                typeof value === 'string'
                  ? new RegExp(`^${label} count: (\\d+)\\n$`).exec(value)
                  : null
              if (!match?.[1]) throw Error(`Missing observed ${label} count.`)
              return Number(match[1])
            }
            const dv = count('DV', 0)
            const lint = count('Lint', 1)
            text = `DV reports ${dv}; Lint reports ${lint}; difference: ${dv - lint}.`
          }
        } else throw Error('Unexpected Assistant comparison request.')
        return { text, tokens: { input: 2, output: 1 } }
      },
      '/bin/sh -c \'echo "DV count: 7" > dv.txt\'',
      `    cwd: .
  report:
    cmd: "/bin/sh -c 'echo Lint count: 2 > lint.txt'"
    cwd: .
`,
      `${header}gate: manual
outputs: {dv_report: {paths: [dv.txt]}}
tasks:
  - report: {type: tool, tool: lint, write: [dv_report]}
pass: [{kind: exists, artifact: dv_report}]
---
`,
    )
    const { c, observer, git, root, state } = t
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    function turnState(turn: AssistantTurn) {
      return state.assistant
        .messages(turn.sessionId)
        .find((message) => message.turnId === turn.turnId)?.state
    }
    try {
      writeFileSync(join(root, 'unrelated.txt'), unrelated)
      git('add', 'unrelated.txt')
      git('commit', '-qm', 'test: track unrelated file outside report evidence')
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'lint' },
        content: `${header}gate: manual
outputs: {lint_report: {paths: [lint.txt]}}
tasks:
  - report: {type: tool, tool: report, write: [lint_report]}
pass: [{kind: exists, artifact: lint_report}]
---
`,
      })
      const stageKey = { ...flow, kind: 'stage' } as const
      const stage = await c.workflow.getDefinition(stageKey)
      await c.workflow.saveDefinition({
        key: stageKey,
        revision: stage.revision,
        content: `${header}steps: [chip, lint]\n---\n`,
      })
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `${header}stages: [{chip: {as: dv}}]\n---\n`,
      })
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const executionId = await t.start()
      const execution = () => state.executions.get(executionId)
      async function publish(stepId: string, artifactId: string, path: string) {
        const waiting = () =>
          execution().runs.find(
            (run) => run.stepId === stepId && run.status === 'waiting',
          )
        await until(() => !!waiting())
        const run = waiting()
        if (!run) throw Error(`Missing ${stepId} report run.`)
        const result = await observer.review.getResult({ stepRunId: run.id })
        const output = result.outputs.find(
          (ref) => ref.artifactId === artifactId,
        )
        if (!output) throw Error(`Missing ${artifactId} report evidence.`)
        const approval = await c.review.approve(result.ref)
        return { run, result, approval, file: { ...output, path } }
      }
      const dv = await publish('dv.chip', 'dv_report', 'dv.txt')
      const lint = await publish('dv.lint', 'lint_report', 'lint.txt')
      expect(dv.file.revision).not.toBe(lint.file.revision)
      const completed = await observer.execution.getState(executionId)
      expect(completed.execution.status).toBe('completed')
      const target = head()
      reads = [dv.file, lint.file]
      outside = { ...lint.file, path: 'unrelated.txt' }
      expect(await observer.artifacts.getFileContent(dv.file)).toEqual({
        encoding: 'utf8',
        content: dvReport,
      })
      expect(await observer.artifacts.getFileContent(lint.file)).toEqual({
        encoding: 'utf8',
        content: lintReport,
      })
      await expect(
        observer.artifacts.getFileContent({
          ...lint.file,
          path: 'unrelated.txt',
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      const calls = await observer.tools.listHistory()
      const tickets = await observer.tickets.listTickets({ flow })
      expect(tickets.items).toEqual([])
      const { id: sessionId } = await c.assistant.setModel('team/vendor/model')
      const binding = {
        workbench: 'execution',
        executionId,
        stepRunId: lint.run.id,
        revision: lint.result.ref.revision,
      } as const
      const send = (message: string) =>
        c.assistant.send({ sessionId, message, context: binding })
      async function reply(turn: AssistantTurn) {
        const { items } = await observer.assistant.listMessages(sessionId)
        return items.find(
          (message) =>
            message.turnId === turn.turnId && message.role === 'assistant',
        )
      }

      const compared = await send(compareRequest)
      await until(() => turnState(compared)?.status === 'completed')
      expect(prompts).toHaveLength(3)
      const [start, afterDv, afterLint] = prompts.map((p) => JSON.parse(p))
      expect(start.binding).toMatchObject({
        binding,
        run: {
          id: lint.run.id,
          workId: lint.run.workId,
          revision: lint.run.revision,
        },
        result: { ref: lint.result.ref },
      })
      expect(start.observations).toEqual([])
      const dvObservation = {
        request: action(dv.file),
        result: { encoding: 'utf8', content: dvReport },
      }
      const lintObservation = {
        request: action(lint.file),
        result: { encoding: 'utf8', content: lintReport },
      }
      expect(afterDv.observations).toEqual([dvObservation])
      expect(afterLint.observations).toEqual([dvObservation, lintObservation])
      expect(await reply(compared)).toMatchObject({
        text: comparison,
        operations: [{ status: 'completed' }, { status: 'completed' }],
      })

      const refused = await send(outsideRequest)
      await until(() => turnState(refused)?.status === 'completed')
      expect(prompts).toHaveLength(5)
      expect(
        JSON.parse(prompts[4] ?? '{}').observations[0].result.error.code,
      ).toBe('NOT_FOUND')
      expect(await reply(refused)).toMatchObject({
        operations: [{ status: 'failed' }],
      })
      expect(JSON.stringify(prompts)).not.toContain(unrelated)
      expect(
        JSON.stringify(await observer.assistant.listMessages(sessionId)),
      ).not.toContain(unrelated)
      expect(await observer.execution.getState(executionId)).toEqual(completed)
      const executions = await observer.execution.listExecutions({ flow })
      expect(executions.items.map(({ id }) => id)).toEqual([executionId])
      expect(await observer.tools.listHistory()).toEqual(calls)
      expect(await observer.tickets.listTickets({ flow })).toEqual(tickets)
      for (const { result, approval } of [dv, lint])
        expect(await observer.review.getResult(result.ref)).toMatchObject({
          ref: result.ref,
          approval,
          repairStarted: false,
        })
      expect(head()).toBe(target)
      expect(
        git(
          'diff',
          '--name-only',
          'HEAD',
          '--',
          'dv.txt',
          'lint.txt',
          'unrelated.txt',
        ).toString(),
      ).toBe('')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'Assistant Lint feedback holds approval and a separate RTL mention shares only scoped discussion evidence',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const rtl = { type: 'step', stepId: 'rtl.chip' } as const
    const lint = { type: 'step', stepId: 'dv.lint' } as const
    const assistantActor = { type: 'assistant' } as const
    const requestMarker = 'private-request-azurite'
    const answerMarker = 'private-answer-citrine'
    const unrelated = 'unrelated-content-vermillion'
    const request = `Request a Lint change. Private note: ${requestMarker}.`
    const privateAnswer = `Feedback posted. Private note: ${answerMarker}.`
    const relayRequest = 'Ask RTL to discuss the requested change.'
    const feedbackText = 'Please clarify the reset warning on line two.'
    const mentionText = 'RTL, can you explain the selected reset warning?'
    const response = 'RTL recommends clarifying the reset warning.'
    const report = 'Lint report\nReset warning\n'
    const privatePrompts: string[] = []
    const rtlPrompts: string[] = []
    const release = Promise.withResolvers<void>()
    let feedbackInput: unknown
    let mentionInput: unknown
    const t = await composed(
      async ({ prompt }) => {
        const input = JSON.parse(prompt)
        if (input.discussion) {
          rtlPrompts.push(prompt)
          await release.promise
          return { text: JSON.stringify({ content: response }), tokens: {} }
        }
        privatePrompts.push(prompt)
        const feedback = input.user === request
        if (!feedback && input.user !== relayRequest)
          throw Error('Unexpected Assistant request.')
        const text = input.observations.length
          ? feedback
            ? privateAnswer
            : 'RTL was asked in the existing ticket.'
          : feedback
            ? q3('q3_open_feedback', feedbackInput)
            : q3('q3_send_ticket_message', mentionInput)
        return { text, tokens: {} }
      },
      "/bin/sh -c 'echo generated-rtl > design.sv'",
      `    cwd: .
  report:
    cmd: "/bin/sh -c 'test -f design.sv && echo Lint report > lint.txt && echo Reset warning >> lint.txt'"
    cwd: .
`,
      `${header}gate: manual
model: team/vendor/model
outputs: {rtl: {paths: [design.sv]}}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
    )
    const { c, observer, git, root, state } = t
    const api = c.assistant
    const tickets = observer.tickets
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    function turnState(turn: AssistantTurn) {
      return state.assistant
        .messages(turn.sessionId)
        .find((message) => message.turnId === turn.turnId)?.state
    }
    try {
      const localHome = join(root, 'user')
      mkdirSync(localHome, { recursive: true })
      writeFileSync(
        join(localHome, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      writeFileSync(join(root, 'unrelated.txt'), unrelated)
      git('add', 'unrelated.txt')
      git('commit', '-qm', 'test: track unrelated discussion data')
      const initialHead = head()
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'lint' },
        content: `${header}gate: manual
inputs: [rtl]
outputs: {lint_report: {paths: [lint.txt]}}
tasks:
  - report: {type: tool, tool: report, read: [rtl], write: [lint_report]}
pass: [{kind: exists, artifact: lint_report}]
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'dv' },
        content: `${header}steps: [lint]\n---\n`,
      })
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `${header}stages: [{chip: {as: rtl}}, dv]\n---\n`,
      })
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      async function waiting(stepId: string) {
        const find = () =>
          current().runs.find(
            (run) => run.stepId === stepId && run.status === 'waiting',
          )
        await until(() => !!find())
        const run = find()
        if (!run) throw Error(`Missing waiting ${stepId} run.`)
        return run
      }
      const rtlRun = await waiting(rtl.stepId)
      const rtlResult = await c.review.getResult({ stepRunId: rtlRun.id })
      const rtlApproval = await c.review.approve(rtlResult.ref)
      const lintRun = await waiting(lint.stepId)
      expect(lintRun.workId).toBe(rtlRun.workId)
      expect(lintRun.worktree).toBe(rtlRun.worktree)
      expect(lintRun.id).not.toBe(rtlRun.id)
      expect(head()).toBe(initialHead)
      expect(git('rev-parse', `${lintRun.revision}^`).toString().trim()).toBe(
        initialHead,
      )
      expect(
        git('diff', '--name-only', initialHead, lintRun.revision).toString(),
      ).toBe('design.sv\n')
      expect(
        git('show', '-s', '--format=%B', lintRun.revision).toString(),
      ).toContain(`Step-Run: ${rtlRun.id}`)
      expect(state.results.get(rtlRun.id)).toMatchObject({
        mergeState: 'pending',
        result: { approval: rtlApproval },
      })
      const lintResult = await observer.review.getResult({
        stepRunId: lintRun.id,
      })
      const [output] = lintResult.outputs
      if (!output) throw Error('Missing Lint report evidence.')
      expect(output.artifactId).toBe('lint_report')
      expect(lintResult).toMatchObject({ canApprove: true, approval: null })
      const checks = await observer.review.getChecks(lintResult.ref)
      expect(checks).toMatchObject([
        {
          check: { kind: 'exists', artifact: 'lint_report' },
          status: 'passed',
        },
      ])
      const context = {
        stepRunId: lintRun.id,
        workId: lintRun.workId,
        revision: lintRun.revision,
      }
      const target = {
        kind: 'output',
        artifactId: output.artifactId,
        artifactRevision: output.revision,
        path: 'lint.txt',
      } as const
      const selection = { kind: 'lines', first: 2, last: 2 } as const
      const feedback = { intent: 'request_changes', target, selection } as const
      feedbackInput = { context, ...feedback, content: feedbackText }
      const calls = await observer.tools.listHistory()
      const runs = await observer.execution.listStepRuns({ executionId })
      const { id: sessionId } = await api.setModel('team/vendor/model')
      const turn = await api.send({
        sessionId,
        message: request,
        context: {
          workbench: 'execution',
          executionId,
          stepRunId: context.stepRunId,
          revision: lintResult.ref.revision,
        },
      })
      await until(() => turnState(turn)?.status === 'completed')
      const { items: opened } = await tickets.listTickets({ flow })
      expect(opened).toHaveLength(1)
      const [ticket] = opened
      if (!ticket) throw Error('Missing blocking Lint feedback.')
      const ticketId = ticket.id
      const shared = async () =>
        (await tickets.listMessages({ ticketId })).items
      const [opening] = await shared()
      if (!opening) throw Error('Missing opening feedback.')
      const resultRef = {
        kind: 'result',
        id: lintRun.id,
        revision: lintResult.ref.revision,
      }
      expect(await tickets.getTicket(ticketId)).toMatchObject({
        context,
        recipient: lint,
        requester: { type: 'user' },
        status: 'open',
        blocking: true,
        feedback,
      })
      expect(opening).toMatchObject({
        sender: assistantActor,
        recipients: [lint],
        context,
        ticketId,
        content: feedbackText,
      })
      const expectHeld = async () => {
        expect(await observer.review.getResult(lintResult.ref)).toMatchObject({
          ref: lintResult.ref,
          approval: null,
          repairStarted: false,
          blockingTickets: [ticketId],
        })
        await expect(c.review.approve(lintResult.ref)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
      }
      await expectHeld()
      expect(rtlPrompts).toEqual([])
      expect(await shared()).toEqual([opening])
      expect(await observer.tools.listHistory()).toEqual(calls)

      mentionInput = {
        ticketId,
        replyTo: opening.id,
        content: mentionText,
        recipients: [rtl],
        mentions: [{ participant: rtl, workId: lintRun.workId }],
      }
      const relay = await api.send({
        sessionId,
        message: relayRequest,
        context: { workbench: 'group_chat', ticketId, messageId: opening.id },
      })
      await until(() => rtlPrompts.length === 1)
      expect(privatePrompts[2]).toContain(requestMarker)
      expect(privatePrompts[2]).toContain(answerMarker)
      const [, message] = await shared()
      if (!message) throw Error('Missing posted RTL mention.')
      expect(message).toMatchObject({
        ticketId,
        sender: assistantActor,
        recipients: [rtl],
        mentions: [{ participant: rtl, workId: lintRun.workId }],
        context,
        replyTo: opening.id,
        content: mentionText,
      })
      const prompt = rtlPrompts[0] ?? ''
      expect(JSON.parse(prompt).discussion).toMatchObject({
        actor: rtl.stepId,
        context,
        replyTo: message.id,
        ticket: { id: ticketId, context, feedback, blocking: true },
        result: {
          stepId: lint.stepId,
          ref: lintResult.ref,
          outputs: [output],
          checks: checks.map(({ status, evidence }) => ({ status, evidence })),
        },
        messages: [
          { id: opening.id, content: feedbackText },
          { id: message.id, replyTo: opening.id, content: mentionText },
        ],
      })
      const evidence = (await tickets.getTicket(ticketId)).evidence
      expect(evidence).toMatchObject([
        resultRef,
        { kind: 'assistant_request', id: turn.turnId },
        { kind: 'message', id: opening.id, revision: turn.turnId },
        { kind: 'assistant_request', id: relay.turnId },
        { kind: 'message', id: message.id, revision: relay.turnId },
      ])
      expect(JSON.parse(prompt).discussion.ticket.evidence).toEqual(evidence)
      expect(evidence).not.toContainEqual(
        expect.objectContaining({ kind: 'result', id: rtlRun.id }),
      )
      release.resolve()
      await until(
        () => state.tickets.get(ticketId).ticket.discussionTurns === 1,
      )
      await until(() => turnState(relay)?.status === 'completed')
      const thread = await shared()
      expect(thread).toHaveLength(3)
      expect(thread.slice(0, 2)).toEqual([opening, message])
      expect(thread[2]).toMatchObject({
        ticketId,
        sender: rtl,
        recipients: [assistantActor],
        context,
        replyTo: message.id,
        content: response,
      })
      for (const marker of [requestMarker, answerMarker, unrelated]) {
        expect(prompt).not.toContain(marker)
        expect(JSON.stringify(thread)).not.toContain(marker)
      }
      expect(rtlPrompts).toHaveLength(1)
      await expectHeld()
      expect(await tickets.getResolution(ticketId)).toBeNull()
      expect(await observer.execution.listStepRuns({ executionId })).toEqual(
        runs,
      )
      expect(await observer.tools.listHistory()).toEqual(calls)
      expect((await observer.review.getResult(rtlResult.ref)).approval).toEqual(
        rtlApproval,
      )
      expect(await Bun.file(join(lintRun.worktree, 'lint.txt')).text()).toBe(
        report,
      )
      expect(await Bun.file(join(lintRun.worktree, 'design.sv')).text()).toBe(
        'generated-rtl\n',
      )
      expect(await Bun.file(join(root, 'design.sv')).exists()).toBe(false)
      expect(await Bun.file(join(root, 'unrelated.txt')).text()).toBe(unrelated)
      expect(await Bun.file(join(root, 'lint.txt')).exists()).toBe(false)
      expect(head()).toBe(initialHead)
    } finally {
      release.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'Assistant checks tools after a Project edit and waits for separate authorization before changing User',
  async () => {
    const t = await fixture(({ prompt }) => {
      const { binding, observations } = JSON.parse(prompt)
      const apply = (layer: string, revision: string) =>
        q3('q3_apply_settings', {
          layer,
          revision,
          edits: [
            {
              op: 'set',
              path: ['tools', 'lint', 'cmd'],
              value: '/bin/echo lint',
            },
          ],
        })
      if (!observations.length) return apply('project', binding.revision)
      if (observations.length === 1) return q3('q3_check_tools')
      if (observations.length === 2)
        return q3('q3_get_settings', { layer: 'user' })
      if (observations.length === 3)
        return apply('user', observations[2].result.revision)
      return 'Done'
    })
    try {
      const project = await t.c.settings.get('project')
      const userCommand = async () =>
        (await t.c.settings.get('user')).fields.find(
          (field) => field.path.join('.') === 'tools.lint.cmd',
        )?.value
      const original = await userCommand()
      const turn = await t.api.send({
        sessionId: t.sessionId,
        message: 'Fix the Project lint command and check the tools again.',
        context: {
          workbench: 'settings',
          layer: 'project',
          setting: 'tools.lint',
        },
      })
      const second = await t.wait(turn, 'confirmation')
      if (second?.status !== 'confirmation')
        throw Error('Expected separate User confirmation')
      expect(second.detail).toContain('user settings')
      expect((await t.c.settings.get('project')).revision).not.toBe(
        project.revision,
      )
      expect(await userCommand()).toEqual(original)
      await t.api.confirm(second.confirmationId, 'reject')
      await t.wait(turn, 'completed')
      expect(await userCommand()).toEqual(original)
      const reply = t.state.assistant
        .messages(t.sessionId)
        .find((m) => m.role === 'assistant')
      if (reply?.role !== 'assistant') throw Error('Missing reply')
      expect(reply.operations?.map((op) => op.status)).toEqual([
        'completed',
        'completed',
        'completed',
        'cancelled',
      ])
      expect(reply.operations?.[1]?.label).toContain('Check tools')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'requested Assistant edits publish their affected areas to both clients',
  async () => {
    let action = ''
    const t = await fixture(({ prompt }) =>
      JSON.parse(prompt).observations.length ? 'Saved.' : action,
    )
    try {
      const events = [t.c, t.observer].map((client) => {
        const areas = new Set<string>()
        client.subscribe((event) => {
          if (event.type === 'project.changed')
            for (const area of event.areas) areas.add(area)
        })
        return areas
      })
      async function apply(operation: string, input: unknown, area: string) {
        action = q3(operation, input)
        for (const seen of events) expect(seen.has(area)).toBe(false)
        const turn = await t.send(operation)
        await t.wait(turn, 'completed')
        await until(() => events.every((seen) => seen.has(area)))
      }
      const view = await t.c.settings.get('project')
      await apply(
        'q3_apply_settings',
        {
          layer: 'project',
          revision: view.revision,
          edits: [
            { op: 'set', path: ['execution', 'max_step_loops'], value: 7 },
          ],
        },
        'settings',
      )
      expect((await t.observer.settings.get('project')).revision).not.toBe(
        view.revision,
      )
      const key = { ...flow, kind: 'step' as const, id: 'extra' }
      await apply(
        'q3_create_definition',
        { key, content: await t.c.workflow.getDefinitionTemplate('step') },
        'workflow',
      )
      expect((await t.observer.workflow.getDefinition(key)).key).toEqual(key)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a stale file proposal cannot overwrite a newer edit after viewing the diff',
  async () => {
    // A user definition, so that the save is confirmed with its diff.
    const key = {
      source: { kind: 'user' as const },
      kind: 'step' as const,
      id: 'diffcheck',
    }
    let revision = ''
    let content = ''
    const t = await fixture(({ prompt }) =>
      JSON.parse(prompt).observations.length
        ? 'The definition changed.'
        : q3('q3_save_definition', { key, revision, content }),
    )
    try {
      const original = await t.c.workflow.createDefinition({
        key,
        content: await t.c.workflow.getDefinitionTemplate('step'),
      })
      revision = original.revision
      content = `${original.content}\nAssistant edit.\n`
      const turn = await t.send('Propose a step edit')
      const s = await t.wait(turn, 'confirmation')
      if (s?.status !== 'confirmation') throw Error('Missing proposal')
      expect(s.destructive).toBe(false)
      const diff = () => t.api.getConfirmationDiff(s.confirmationId)
      expect((await diff()).patch).toContain('+Assistant edit.')
      const edited = await t.c.workflow.saveDefinition({
        key,
        revision,
        content: `${original.content}\nLocal edit.\n`,
      })
      await expect(diff()).rejects.toMatchObject({ code: 'CONFLICT' })
      await t.api.confirm(s.confirmationId, 'once')
      await t.wait(turn, 'completed')
      expect((await t.c.workflow.getDefinition(key)).revision).toBe(
        edited.revision,
      )
      const history = await t.api.listMessages(turn.sessionId)
      const reply = history.items.find((m) => m.role === 'assistant')
      expect(reply?.operations?.at(-1)?.status).toBe('failed')
    } finally {
      await t.close()
    }
  },
  30000,
)
