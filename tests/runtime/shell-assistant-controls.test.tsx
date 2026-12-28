import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { act } from 'react'
import type {
  AssistantReasoning,
  AssistantSubmission,
} from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import type { StepRun } from '../../src/api/execution'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { modelStream } from '../fixtures/model-stream'
import { fixtureModelCatalog, openSettingsProject } from '../fixtures/settings'
import { definition } from '../fixtures/workflow'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('Narrow SidePanel keeps model, reasoning, History and New usable and ignores obsolete reasoning reads', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  const first = await client.assistant.getSession()
  const model = 'demo/uart'
  const unavailable = 'old'
  const version = { model, variants: [] as string[], variant: unavailable }
  const late = Promise.withResolvers<AssistantReasoning>()
  let heldId: string | undefined
  let delayNextConversation = true
  const getReasoning = mock<typeof client.assistant.getReasoning>(
    async (sessionId) => {
      if (sessionId === first.id) return { ...version, sessionId }
      if (delayNextConversation) {
        heldId = sessionId
        delayNextConversation = false
        return late.promise
      }
      return { sessionId, model, variants: [], variant: null }
    },
  )
  const setReasoning = mock<typeof client.assistant.setReasoning>(async () => {
    // Simulate only the operation allowed by this fixture: clearing stale state.
    late.resolve({
      sessionId: heldId ?? '',
      model,
      variants: ['late'],
      variant: 'late',
    })
  })
  const listModels = mock(async () => [])
  const s = await renderShell(
    projectManifest({
      ...client,
      connections: { ...client.connections, listModels },
      assistant: { ...client.assistant, getReasoning, setReasoning },
    }),
    80,
    28,
  )
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.key('F7')
    await s.waitFor(`${unavailable} ${cod.chevron_down}`)
    await act(async () => s.ui.resize(64, 24))
    await s.frame()
    expect(
      s
        .screen()
        .split('\n')
        .some(
          (row) =>
            row.includes(`demo ${cod.chevron_down}`) &&
            row.includes(`uart ${cod.chevron_down}`),
        ),
    ).toBe(true)
    await s.waitFor(cod.history)
    await s.click(cod.add, 0)
    await s.waitFor(() => heldId !== undefined)
    expect(heldId).not.toBe(first.id)
    expect(s.screen()).not.toContain(unavailable)

    await s.click(cod.history, 0)
    await s.waitFor('Search conversations')
    await act(async () => s.ui.mockInput.pressArrow('down'))
    await s.key('RETURN')
    await s.waitFor(`${unavailable} ${cod.chevron_down}`)
    expect((await client.assistant.getSession()).id).toBe(first.id)
    const nextRead = getReasoning.mock.calls.find(([id]) => id === heldId)
    expect(nextRead?.[1]?.signal?.aborted).toBe(true)
    await s.click(unavailable)
    await s.waitFor('Saved level unavailable.')
    await s.key('RETURN')
    await s.waitFor(unavailable, false)
    await s.waitFor(`Default ${cod.chevron_down}`)
    expect(s.screen()).not.toContain(`late ${cod.chevron_down}`)
    expect(setReasoning.mock.calls).toEqual([
      [{ sessionId: first.id, model, variant: null }],
    ])
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    expect(s.screen()).toContain(cod.history)
    expect(listModels).not.toHaveBeenCalled()
  } finally {
    late.resolve({ sessionId: '', model, variants: [], variant: null })
    await s.close()
  }
})

test('Assistant toolbar restores drafts, model and background replies by conversation', async () => {
  const stream = modelStream()
  await using project = await openSettingsProject(true, stream.send)
  const c = project.client
  c.connections.listModels = fixtureModelCatalog(c)
  const first = await c.assistant.getSession()
  await c.assistant.saveDraft('Inspect UART')
  const s = await renderShell(projectManifest(c), 135, 36)
  try {
    await s.waitFor('Inspect UART')
    await s.key('RETURN')
    await s.waitFor(cod.history)
    const reply = await stream.next()
    await s.click(`uart ${cod.chevron_down}`, 1, 2)
    await s.waitFor('Search connections or models')
    for (const k of 'gateway') await s.key(k)
    await s.key('RETURN')
    await s.waitFor('Search connections or models', false)
    expect((await c.assistant.getSession()).modelOverride).toBe(
      'gateway/vendor/demo',
    )
    await s.key('F7')
    await s.key('a')
    const newSession = c.assistant.newSession
    c.assistant.newSession = async () => {
      throw Error('Simulated rejection')
    }
    await s.click(cod.add, 0)
    await s.waitFor('Simulated rejection')
    expect((await c.assistant.getSession()).id).toBe(first.id)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('a')
    c.assistant.newSession = newSession
    await s.click(cod.add, 0)
    await s.waitFor('Simulated rejection', false)
    const second = await c.assistant.getSession()
    expect(second.id).not.toBe(first.id)
    expect(second.modelOverride).toBeNull()
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('')
    await s.key('b')
    await act(async () => {
      reply.push('Late reply')
      reply.finish()
    })
    await s.frame()
    expect(s.screen()).not.toContain('Late reply')
    await s.click(cod.history, 0)
    await s.frame()
    expect(s.screen()).toContain('Search conversations')
    for (const k of 'inspect') await s.key(k)
    await s.key('RETURN')
    await s.waitFor('Late reply')
    expect((await c.assistant.getSession()).id).toBe(first.id)
    expect(s.screen()).toContain('vendor/demo')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('a')
    await s.click('vendor/demo')
    await s.frame()
    await s.click('Default (demo/uart)')
    await s.frame()
    expect((await c.assistant.getSession()).modelOverride).toBeNull()
    expect(await c.assistant.getDraft()).toBe('a')
    await s.click(cod.history, 0)
    await s.frame()
    await s.click('New conversation')
    await s.frame()
    expect((await c.assistant.getSession()).id).toBe(second.id)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('b')
  } finally {
    s.close()
    await c.close()
  }
})

test('First /model discovers a saved ChatGPT catalog and /new stays local', async () => {
  const send = mock(async () => {
    throw Error('Unexpected inference')
  })
  await using project = await openSettingsProject(true, send)
  const c = project.client
  const catalog = fixtureModelCatalog(c)
  let discovered = false
  const list = c.connections.list
  c.connections.list = async (options) =>
    (await list(options)).map((item) =>
      item.id === 'personal'
        ? { ...item, status: discovered ? 'connected' : 'unauthenticated' }
        : item,
    )
  const discovery = mock(async (id: string) => {
    if (id === 'personal') discovered = true
    return catalog(id)
  })
  c.connections.listModels = discovery
  const authenticate = spyOn(c.connections, 'authenticate').mockRejectedValue(
    Error('Unexpected authentication'),
  )
  const reconnect = spyOn(c.connections, 'reconnect').mockRejectedValue(
    Error('Unexpected reconnect'),
  )
  const first = await c.assistant.getSession()
  await c.assistant.saveDraft('/model')
  const s = await renderShell(projectManifest(c), 110, 32)
  try {
    await s.waitFor('/model')
    expect(discovered).toBe(false)
    await s.key('RETURN')
    await s.waitFor('Search connections or models')
    await s.click('demo-chat')
    await s.waitFor('Search connections or models', false)
    expect(
      discovery.mock.calls.filter(([id]) => id === 'personal'),
    ).toHaveLength(1)
    expect((await c.assistant.getSession()).modelOverride).toBe(
      'personal/demo-chat',
    )
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('/new')
    })
    await s.frame()
    await s.key('RETURN')
    await s.frame()
    expect((await c.assistant.getSession()).id).not.toBe(first.id)
    expect((await c.assistant.listMessages(first.id)).items).toEqual([])
    expect(authenticate).not.toHaveBeenCalled()
    expect(reconnect).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(s.store.getState().pathname).toBe('/')
    await act(async () => {
      await c.assistant.switchSession(first.id)
    })
    expect(await c.assistant.getDraft()).toBe('')
  } finally {
    s.close()
    await c.close()
  }
})

test('/new preserves a newer durable draft in the previous conversation', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  const original = await client.assistant.getSession()
  const command = ' /new '
  const newer = '  Keep this new draft\nexactly as written.  '
  await client.assistant.saveDraft(command, original.id)
  const send = spyOn(client.assistant, 'send')
  const listSessions = client.assistant.listSessions
  client.assistant.listSessions = async (page, options) => {
    const result = await listSessions(page, options)
    return {
      ...result,
      items: result.items.map((item) =>
        item.id === original.id ? { ...item, title: 'Original draft' } : item,
      ),
    }
  }
  const s = await renderShell(projectManifest(client), 110, 32)
  try {
    const promptText = () => s.ui.renderer.currentFocusedEditor?.plainText
    await s.waitFor(() => promptText() === command)
    await act(async () => {
      await client.assistant.saveDraft(newer, original.id)
    })
    expect(promptText()).toBe(command)
    await s.key('RETURN')
    await s.waitFor(() => promptText() === '')
    const fresh = await client.assistant.getSession()
    expect(fresh.id).not.toBe(original.id)
    expect(fresh.modelOverride).toBeNull()
    expect(await client.assistant.getDraft()).toBe('')
    const panelDraft = 'Draft for the fresh conversation'
    await act(async () => {
      await client.assistant.saveDraft(panelDraft, fresh.id)
    })
    await s.click('View')
    await s.click('Task Manager')
    await s.key('F7')
    await s.waitFor('SidePanel › Assistant › Prompt')
    // A focused editor can still be restoring and have its toolbar disabled.
    await s.waitFor(() => promptText() === panelDraft)
    await s.click(cod.history, 0)
    await s.waitFor('Search conversations')
    await s.waitFor('Original draft')
    await s.click('Original draft')
    await s.waitFor(() => promptText() === newer)
    expect(await client.assistant.getSession()).toEqual(original)
    expect(await client.assistant.getDraft()).toBe(newer)
    expect(send).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('A rejected or uncertain /new keeps the original draft across reattachment', async () => {
  for (const accepted of [false, true]) {
    await using project = await openSettingsProject()
    const { client } = project
    const original = await client.assistant.setModel('gateway/vendor/demo')
    const command = ' /new '
    await client.assistant.saveDraft(command, original.id)
    const create = client.assistant.newSession
    const newSession = spyOn(client.assistant, 'newSession').mockImplementation(
      async () => {
        if (accepted) await create()
        throw Error('Conversation creation was not confirmed.')
      },
    )
    const send = spyOn(client.assistant, 'send')
    const first = await renderShell(projectManifest(client), 110, 32)
    try {
      await first.waitFor(
        () => first.ui.renderer.currentFocusedEditor?.plainText === command,
      )
      await first.key('RETURN')
      await first.waitFor(() => newSession.mock.calls.length === 1)
      if (!accepted)
        await first.waitFor('Conversation creation was not confirmed.')
      expect(send).not.toHaveBeenCalled()
      expect((await client.assistant.getSession()).id === original.id).toBe(
        !accepted,
      )
      expect((await client.assistant.listMessages(original.id)).items).toEqual(
        [],
      )
    } finally {
      await first.close()
      await client.close()
    }
    const reopened = await project.connect()
    await reopened.assistant.switchSession(original.id)
    const s = await renderShell(projectManifest(reopened), 110, 32)
    try {
      await s.waitFor(
        () => s.ui.renderer.currentFocusedEditor?.plainText === command,
      )
      expect(await reopened.assistant.getSession()).toEqual(original)
      expect(await reopened.assistant.getDraft()).toBe(command)
    } finally {
      await s.close()
      await reopened.close()
    }
  }
})

test('A held /new is not dispatched after the managing connection reconnects', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  const original = await client.assistant.getSession()
  await client.assistant.saveDraft('/new', original.id)
  const held = Promise.withResolvers<typeof original>()
  const getSession = spyOn(client.assistant, 'getSession')
  const create = spyOn(client.assistant, 'newSession')
  const send = spyOn(client.assistant, 'send')
  const subscribe = client.subscribe
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  client.subscribe = (listener) => {
    emit = listener
    return subscribe(listener)
  }
  const s = await renderShell(projectManifest(client), 110, 32)
  try {
    await s.waitFor('/new')
    getSession.mockClear()
    getSession.mockImplementationOnce(() => held.promise)
    await s.key('RETURN')
    expect(getSession).toHaveBeenCalledTimes(1)
    await act(async () => {
      emit({ type: 'connection.changed', state: 'reconnecting' })
    })
    await s.waitFor('Reconnecting to project')
    await act(async () => {
      emit({ type: 'connection.changed', state: 'connected' })
    })
    await s.waitFor('Reconnecting to project', false)
    await act(async () => held.resolve(original))
    await s.frame()
    expect(create).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(await client.assistant.getSession()).toEqual(original)
    expect(await client.assistant.getDraft()).toBe('/new')
  } finally {
    held.resolve(original)
    await s.close()
  }
})

test('A stale Assistant model picker cannot change a different active conversation', async () => {
  await using project = await openSettingsProject(true)
  const { client } = project
  client.connections.listModels = fixtureModelCatalog(client)
  const first = await client.assistant.getSession()
  const next = await client.assistant.newSession()
  await client.assistant.saveDraft('Other conversation draft', next.id)
  await client.assistant.switchSession(first.id)
  await client.assistant.saveDraft('/model', first.id)
  const history = Promise.withResolvers<void>()
  let held = false
  const listMessages = client.assistant.listMessages
  const setModel = spyOn(client.assistant, 'setModel')
  const send = spyOn(client.assistant, 'send')
  client.assistant.listMessages = async (id, page, options) => {
    if (id === next.id) {
      held = true
      await history.promise
    }
    return listMessages(id, page, options)
  }
  const s = await renderShell(projectManifest(client), 110, 32)
  try {
    await s.waitFor('/model')
    await s.key('RETURN')
    await s.waitFor('demo-chat')
    await act(async () => {
      await client.assistant.switchSession(next.id)
    })
    await s.waitFor(() => held)
    await s.click('demo-chat')
    await s.waitFor('Search connections or models', false)
    expect(setModel).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    await act(async () => history.resolve())
    await s.waitFor('Other conversation draft')
    expect((await client.assistant.getSession()).modelOverride).toBeNull()
    expect(await client.assistant.getDraft()).toBe('Other conversation draft')
  } finally {
    history.resolve()
    await s.close()
  }
})

test('Assistant dispatch uses /model override after flow switch and default after /new', async () => {
  const calls: string[] = []
  await using project = await openSettingsProject(true, async (request) => {
    const model = `${request.connectionId}/${request.modelId}`
    calls.push(model)
    return { text: `Fixture model: ${model}`, tokens: {} }
  })
  const { client } = project
  client.connections.listModels = fixtureModelCatalog(client)
  const first = await client.assistant.getSession()
  const source = { kind: 'project' } as const
  for (const [kind, id, body] of [
    ['step', 'lint', 'display_name: Fixture lint'],
    ['stage', 'check', 'steps: [lint]'],
    ['flow', 'first', 'stages: [check]'],
    ['flow', 'second', 'stages: [check]'],
  ] as const)
    await client.workflow.createDefinition({
      key: { kind, id, source },
      content: definition(body),
    })
  await client.workflow.selectFlow({ source, id: 'first' })
  await client.assistant.saveDraft('/model', first.id)
  const initial = await renderShell(projectManifest(client), 135, 36)
  try {
    await initial.waitFor('/model')
    await initial.key('RETURN')
    await initial.waitFor('vendor/demo')
    await initial.click('vendor/demo')
    await initial.waitFor('Search connections or models', false)
    await initial.waitFor(
      () => initial.ui.renderer.currentFocusedEditor?.plainText === '',
    )
    expect((await client.assistant.getSession()).modelOverride).toBe(
      'gateway/vendor/demo',
    )
    expect(calls).toEqual([])
    await client.assistant.saveDraft('Explain the selected flow', first.id)
    await client.workflow.selectFlow({ source, id: 'second' })
  } finally {
    await initial.close()
    await client.close()
  }
  const reopened = await project.connect()
  const s = await renderShell(projectManifest(reopened), 135, 36)
  try {
    expect((await reopened.assistant.getSession()).id).toBe(first.id)
    await s.waitFor('Explain the selected flow')
    await s.key('RETURN')
    await s.waitFor('Fixture model: gateway/vendor/demo')
    expect(calls).toEqual(['gateway/vendor/demo'])
    await s.key('F7')
    await s.waitFor('SidePanel › Assistant › Prompt')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('/new')
    })
    await s.key('RETURN')
    await s.waitFor(`uart ${cod.chevron_down}`)
    const next = await reopened.assistant.getSession()
    expect(next.id).not.toBe(first.id)
    expect(next.modelOverride).toBeNull()
    await s.key('F7')
    await s.waitFor(() => s.ui.renderer.currentFocusedEditor?.plainText === '')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('Explain the default')
    })
    await s.key('RETURN')
    await s.waitFor('Fixture model: demo/uart')
    expect(calls).toEqual(['gateway/vendor/demo', 'demo/uart'])
    await s.click(cod.history, 0)
    await s.waitFor('Search conversations')
    for (const key of 'selected') await s.key(key)
    await s.key('RETURN')
    await s.waitFor('Fixture model: gateway/vendor/demo')
    expect((await reopened.assistant.getSession()).id).toBe(first.id)
    expect(await reopened.assistant.getDraft()).toBe('')
  } finally {
    await s.close()
    await reopened.close()
  }
})

test('Assistant keeps input literal and renders Markdown, tables and diagrams in replies', async () => {
  const stream = modelStream()
  await using project = await openSettingsProject(false, stream.send)
  const { client } = project
  await client.assistant.saveDraft('**UART**')
  const s = await renderShell(projectManifest(client), 135, 52)
  const wireColor = () =>
    s.ui
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find(({ text }) => text.includes('wire'))
      ?.fg.toInts()
  try {
    await s.waitFor('**UART**')
    await s.key('RETURN')
    const reply = await stream.next()
    await act(async () =>
      reply.push('## Report\n\n**Check**\n\n| Port | Rate |\n'),
    )
    await s.waitFor('| Port | Rate |')
    await act(async () =>
      reply.push(
        '|:---|---:|\n| TX | 9600 |\n\n~~~verilog\nwire tx;\n~~~\n\n~~~mermaid\nflowchart LR\n A[Host] --> B[UART]\n',
      ),
    )
    await s.waitFor('flowchart LR')
    expect(s.screen()).toContain('**UART**')
    expect(s.screen()).toContain('## Report')
    expect(s.screen()).not.toContain('**Check**')
    await s.waitFor(/│ *Port *│ *Rate *│/)
    expect(s.screen()).toMatch(/╭─+┬─+╮/)
    expect(s.screen()).toMatch(/├─+┼─+┤/)
    expect(s.screen()).toMatch(/│ *TX *│ *9600 *│/)
    expect(s.screen()).toMatch(/╰─+┴─+╯/)
    expect(s.screen()).not.toContain('| Port | Rate |')
    expect(s.screen()).toContain('wire tx;')
    const streamingColor = wireColor()
    expect(streamingColor).toBeDefined()
    expect(s.screen()).toContain('flowchart LR')
    expect(s.screen()).not.toContain('Unable to render diagram')
    await act(async () => {
      reply.push(
        "~~~\n\n~~~wavedrom\n{signal:[{name:'uart_clk',wave:'p.'}]}\n~~~",
      )
      reply.finish()
    })
    await s.waitFor(
      (frame) =>
        frame.includes('Host') &&
        frame.includes('uart_clk') &&
        !frame.includes('flowchart LR') &&
        !frame.includes('{signal:'),
    )
    expect(s.screen()).toContain('Host')
    expect(s.screen()).not.toContain('flowchart LR')
    expect(s.screen()).toContain('uart_clk')
    expect(wireColor()).toBeDefined()
    expect(wireColor()).not.toEqual(streamingColor)
    expect(s.screen()).not.toContain('Unable to render diagram')
  } finally {
    s.close()
    await client.close()
  }
})

for (const action of ['retry', 'select_model', 'reconnect', 'wait'] as const) {
  test(`Held Assistant request offers the matching recovery action: ${action}`, async () => {
    await using project = await openSettingsProject()
    const { client } = project
    await client.assistant.getSession()
    await client.assistant.saveDraft('Inspect the held request')
    const calls: string[] = []
    const c: ProjectClient = {
      ...client,
      connections: {
        ...client.connections,
        async retryRequest(id) {
          calls.push(id)
        },
      },
      assistant: {
        ...client.assistant,
        async listMessages(id, page) {
          const result = await client.assistant.listMessages(id, page)
          const reply = result.items.find((m) => m.role === 'assistant')
          if (reply)
            reply.state = {
              status: 'held',
              request: {
                requestId: 'original',
                connectionId: 'demo',
                model: 'demo/vendor/uart',
                reason: 'Provider unavailable.',
                action,
                ...(action === 'wait'
                  ? {
                      retryAt: '2030-01-02T00:05:00Z',
                      quotaResetAt: '2030-01-02T00:01:00Z',
                    }
                  : {}),
              },
            }
          return result
        },
      },
    }
    const s = await renderShell(projectManifest(c), 135, 40)
    try {
      await s.waitFor('Inspect the held request')
      await s.key('RETURN')
      await s.waitFor('Connection: demo')
      expect(s.screen()).toContain('Model: vendor/uart')
      if (action === 'wait') {
        expect(s.screen()).toContain('Quota resets:')
        expect(s.screen()).toContain('Next retry:')
        expect(s.screen()).not.toContain('Retry')
      } else if (action === 'retry') {
        await s.click('Retry')
        expect(calls).toEqual(['original'])
      } else if (action === 'select_model') {
        await s.click('Select model')
        await s.frame()
        expect(s.screen()).toContain('Search connections or models')
      } else {
        await s.click('Reconnect')
        await s.frame()
        expect(s.screen()).toContain('User / Connections / demo')
      }
    } finally {
      s.close()
      await client.close()
    }
  })
}

test('Assistant shows a held or failed reply even without any streamed text', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  const api = client.assistant
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...api,
        listMessages: async (id, page) => {
          const result = await api.listMessages(id, page)
          const reply = result.items.find((m) => m.role === 'assistant')
          if (reply)
            result.items.push(
              {
                ...reply,
                id: 'hold',
                state: {
                  status: 'held',
                  request: {
                    requestId: 'r',
                    connectionId: 'c',
                    model: 'm',
                    action: 'select_model',
                    reason: 'Choose a model.',
                  },
                },
              },
              {
                ...reply,
                id: 'failure',
                state: { status: 'failed', reason: 'Cannot reach provider.' },
              },
            )
          return result
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.waitFor('Ask Assistant')
    await s.key('x')
    await s.key('RETURN')
    await s.waitFor('Cannot reach provider.')
    for (const label of [
      'Held',
      'Choose a model.',
      'Failed',
      'Cannot reach provider.',
    ])
      expect(s.screen()).toContain(label)
  } finally {
    s.close()
    await client.close()
  }
})

test('Assistant follows streaming replies only while reading the bottom of a long conversation', async () => {
  const stream = modelStream()
  await using project = await openSettingsProject(false, stream.send)
  const { client } = project
  const { id: sessionId } = await client.assistant.getSession()
  const turns = Number(process.env.Q3_CHAT_BENCH || 28)
  for (let i = 0; i < turns; i++) {
    const turn = await client.assistant.send({
      sessionId,
      message: `Review module ${i}`,
      context: { workbench: 'home' },
    })
    const reply = await stream.next()
    reply.push(
      '## UART ' +
        i +
        '\n\nCheck **baud rate** and parity.\n\n| Port | Rate |\n|---|---|\n| TX | 9600 |',
    )
    reply.finish()
    for (let attempt = 0; attempt < 100; attempt++) {
      const { items } = await client.assistant.listMessages(sessionId)
      if (
        items.some(
          (m) => m.turnId === turn.turnId && m.state.status === 'completed',
        )
      )
        break
      await Bun.sleep(10)
    }
  }
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.waitFor('Ask Assistant')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    const start = performance.now()
    await s.key('RETURN')
    const reply = await stream.next()
    await s.waitFor('SidePanel › Assistant › Prompt')
    const opened = performance.now() - start
    const samples: number[] = []
    const n = process.env.Q3_CHAT_BENCH ? 80 : 4
    for (let i = 0; i < n; i++) {
      const before = performance.now()
      await act(async () => {
        reply.push(`line ${i}\n`)
      })
      await s.frame()
      samples.push(performance.now() - before)
    }
    if (process.env.Q3_CHAT_BENCH) {
      samples.sort((a, b) => a - b)
      console.log({ turns, opened, p50: samples[40], p95: samples[76] })
    }
    await s.waitFor(`line ${n - 1}`)
    await act(async () => {
      for (let i = 0; i < 5; i++) await s.ui.mockMouse.scroll(8, 10, 'up')
    })
    await s.frame()
    const visible = () =>
      s
        .screen()
        .split('\n')
        .slice(5, 20)
        .map((line) => line.slice(0, 36))
    const before = visible()
    expect(
      before.some((row) => row.includes('UART') || row.includes('line ')),
    ).toBe(true)
    await act(async () => {
      reply.push(`${'more\n'.repeat(35)}final line`)
    })
    await s.frame()
    expect(visible()).toEqual(before)
    expect(s.screen()).not.toContain('final line')
    await act(async () => {
      for (let i = 0; i < 50; i++) await s.ui.mockMouse.scroll(8, 10, 'down')
    })
    await s.frame()
    await act(async () => {
      reply.push('\nresponse complete')
      reply.finish()
    })
    await s.frame()
    await s.waitFor('response complete')
    if (!process.env.Q3_CHAT_BENCH) {
      for (let i = 0; i < 9; i++) {
        await act(async () => {
          for (let j = 0; j < 55; j++) await s.ui.mockMouse.scroll(8, 10, 'up')
        })
        await s.frame()
      }
      expect(s.screen()).toContain('Review module 0')
    }
  } finally {
    s.close()
    await client.close()
  }
}, 30000)

test('Assistant pins the displayed Lint binding before DV and uses a new Settings scope', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const snapshot = await client.getSnapshot()
  const original = snapshot.execution
  const executionId = original?.execution.id
  const specId = original?.steps['rtl.spec']?.currentRunId
  if (!original || !executionId || !specId) throw Error('Missing fixture run')
  const spec = await client.execution.getStepRun(specId)
  const specResult = await client.review.getResult({ stepRunId: specId })
  const sessionId = (await client.assistant.getSession()).id
  const makeRun = (
    id: string,
    stepId: StepRun['stepId'],
    revision: string,
  ): StepRun => ({
    ...spec,
    id,
    stepId,
    workId: `${id}-work`,
    worktree: `/fixture/${id}`,
    revision,
  })
  const old = makeRun('lint-history', 'dv.lint', 'historic-git')
  const lint = makeRun('lint-current', 'dv.lint', 'current-git')
  const dv = makeRun('dv-simulation', 'dv.sim', 'simulation-git')
  const execution = {
    ...original,
    steps: {
      ...original.steps,
      'dv.lint': {
        status: lint.status,
        freshness: lint.freshness,
        currentRunId: lint.id,
        reused: false,
      },
      'dv.sim': {
        status: dv.status,
        freshness: dv.freshness,
        currentRunId: dv.id,
        reused: false,
      },
    },
  }
  const result = {
    ...specResult,
    ref: { stepRunId: lint.id, revision: 'visible-result-revision' },
    stepId: lint.stepId,
    gate: 'manual' as const,
    outputs: [],
    approval: null,
    repairStarted: false,
    canApprove: true,
  }
  const lateResult = Promise.withResolvers<typeof result>()
  let holdReview = false
  let heldReview = false
  const releaseSend = Promise.withResolvers<void>()
  const currentText = 'Explain this Lint result'
  const historicalText = 'Explain the Lint history'
  const settingsText = 'Explain this tool setting'
  const send = mock(async (request: AssistantSubmission) => {
    if (request.message === historicalText) await releaseSend.promise
    await client.assistant.saveDraft('', request.sessionId)
    return {
      sessionId: request.sessionId,
      turnId: request.message,
      state: { status: 'completed' as const },
    }
  })
  const uiClient: ProjectClient = {
    ...client,
    async getSnapshot(options) {
      return { ...(await client.getSnapshot(options)), execution }
    },
    assistant: { ...client.assistant, send },
    execution: {
      ...client.execution,
      async listStepRuns() {
        return { items: [lint, old, dv, spec] }
      },
      async listInvocations(request, options) {
        return request.stepRunId === specId
          ? client.execution.listInvocations(request, options)
          : { items: [] }
      },
      async listActivities() {
        return {
          items: [
            {
              id: 'dv-activity',
              executionId,
              timestamp: dv.startedAt,
              level: 'info',
              message: 'Inspect DV activity',
              stepId: dv.stepId,
              stepRunId: dv.id,
            },
          ],
        }
      },
    },
    review: {
      ...client.review,
      async getResult(request, options) {
        if (request.stepRunId === dv.id)
          throw new ApiError('NOT_FOUND', 'No DV result')
        if (request.stepRunId !== lint.id)
          return client.review.getResult(request, options)
        if (holdReview) {
          heldReview = true
          return lateResult.promise
        }
        return result
      },
      async getChecks(request, options) {
        return request.stepRunId === lint.id
          ? []
          : client.review.getChecks(request, options)
      },
    },
  }
  const s = await renderShell(projectManifest(uiClient), 145, 44)
  const sendFromPrompt = async (text: string) => {
    await client.assistant.saveDraft(text, sessionId)
    await s.key('F7')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.plainText === text,
    )
    await s.key('RETURN')
  }
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.click('Lint')
    await s.waitFor('Approve Step')
    await sendFromPrompt(currentText)
    await s.waitFor(() => send.mock.calls.length === 1)
    await s.waitFor(currentText, false)
    expect(send.mock.calls[0]?.[0].context).toEqual({
      workbench: 'execution',
      executionId,
      stepRunId: lint.id,
      revision: result.ref.revision,
    })

    await s.click('Flow Tree')
    holdReview = true
    await s.click('Log')
    await s.waitFor(() => heldReview)
    await s.click(old.id)
    await s.waitFor(`› ${old.id}`)
    await act(async () => {
      lateResult.resolve({
        ...result,
        ref: { ...result.ref, revision: 'late-current-result' },
      })
    })
    await sendFromPrompt(historicalText)
    await s.waitFor(() => send.mock.calls.length === 2)
    const historical = {
      workbench: 'execution' as const,
      executionId,
      stepRunId: old.id,
      revision: old.revision,
    }
    expect(send.mock.calls[1]?.[0].context).toEqual(historical)
    await s.click('Inspect DV activity')
    await s.waitFor('Verification / Simulation')
    expect(s.screen()).toContain(dv.id)
    expect(send.mock.calls[1]?.[0].context).toEqual(historical)
    expect(send).toHaveBeenCalledTimes(2)
    await act(async () => releaseSend.resolve())
    await s.waitFor(historicalText, false)

    await s.click('Edit')
    await s.click('Settings')
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Tools')
    await s.click('spec')
    await s.waitFor('Project / Tools / spec')
    await sendFromPrompt(settingsText)
    await s.waitFor(() => send.mock.calls.length === 3)
    expect(send.mock.calls[2]?.[0]).toEqual({
      sessionId,
      message: settingsText,
      delivery: 'steer',
      context: {
        workbench: 'settings',
        layer: 'project',
        setting: 'tools.spec',
      },
    })
    expect(send.mock.calls.map(([request]) => request.sessionId)).toEqual([
      sessionId,
      sessionId,
      sessionId,
    ])
  } finally {
    lateResult.resolve(result)
    releaseSend.resolve()
    await s.close()
  }
})
