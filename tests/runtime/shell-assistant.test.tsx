import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { q3 } from '../fixtures/agent'
import { modelStream } from '../fixtures/model-stream'
import { openTestProject } from '../fixtures/project'
import { openSettingsProject } from '../fixtures/settings'
import { definition } from '../fixtures/workflow'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('Home restores a draft, keeps failed input and sends to the same Assistant without starting a flow', async () => {
  const stream = modelStream()
  await using project = await openSettingsProject(false, stream.send)
  const { client } = project
  await client.assistant.saveDraft('uart')
  const s = await renderShell(projectManifest(client))
  try {
    await s.waitFor('uart')
    const editor = () => s.ui.renderer.currentFocusedEditor
    expect(editor()?.plainText).toBe('uart')
    await s.key('END')
    await s.key('RETURN', false, true)
    await s.key('a')
    expect(await client.assistant.getDraft()).toBe('uart\na')
    const send = client.assistant.send
    client.assistant.send = async () => {
      throw Error('Simulated rejection')
    }
    await s.key('RETURN')
    expect(s.store.getState().pathname).toBe('/')
    await s.waitFor('Simulated rejection')
    expect(editor()?.plainText).toBe('uart\na')
    expect(await client.assistant.getDraft()).toBe('uart\na')
    client.assistant.send = send
    await s.key('RETURN')
    await s.waitFor('SidePanel › Assistant › Prompt')
    expect(s.store.getState().pathname).toBe('/execution')
    expect(await client.assistant.getDraft()).toBe('')
    const snapshot = await client.getSnapshot()
    expect(snapshot.hasExecutionHistory).toBe(false)
    const messages = await client.assistant.listMessages(
      snapshot.assistantSessionId,
    )
    expect(
      messages.items.filter((m) => m.role === 'user').map((m) => m.text),
    ).toEqual(['uart\na'])
    // Prompt focus can precede the conversation history on the new route.
    await s.waitFor(/^ {2,}uart\b/m)
    expect(s.screen()).toContain('  uart')
    expect(s.screen()).toContain('SidePanel › Assistant › Prompt')
    const reply = await stream.next()
    await act(async () => reply.push('Ready'))
    await s.waitFor(' Ready')
    await act(async () => {
      reply.push(' now')
      reply.finish()
    })
    await s.waitFor('Ready now')
    await s.click(cod.error)
    expect(s.screen()).toContain('No problems to display.')
    const sidebar = s.ui.renderer.root.findDescendantById('SidePanel')
    const bottom = s.ui.renderer.root.findDescendantById('BottomPanel')
    expect(sidebar).toBeDefined()
    expect(bottom).toBeDefined()
    if (!sidebar || !bottom) throw new Error('Missing execution panels')
    expect(bottom.screenX).toBeGreaterThanOrEqual(sidebar.width)
    const lines = s.screen().split('\n')
    expect(lines[sidebar.screenY]).toStartWith('  Flow Tree   Assistant')
    expect(lines[bottom.screenY]).toEndWith(`${cod.close}  `)
    const panelRow = (offset: number) =>
      lines[sidebar.screenY + offset]?.slice(0, sidebar.width).trim()
    expect(panelRow(2)).toContain(`demo ${cod.chevron_down}`)
    expect(panelRow(2)).toContain(`uart ${cod.chevron_down}`)
    expect(panelRow(3)).toContain(`Default ${cod.chevron_down}`)
    expect(panelRow(3)).toContain(cod.history)
    expect(panelRow(3)).toContain(cod.add)
    expect(panelRow(4)).toBe('─'.repeat(sidebar.width - 2))
    const row = sidebar.screenY + 6
    const left = lines[row]?.indexOf('uart')
    expect(lines[row - 1]?.slice(0, sidebar.width).trim()).toBe('')
    expect(left).toBe(sidebar.width - 6)
    expect(lines[row + 1]?.indexOf('a')).toBe(left)
    expect(lines[row + 2]?.slice(0, sidebar.width).trim()).toBe('')
    expect(lines[row + 3]?.slice(0, sidebar.width).trim()).toBe('')
    expect(lines[row + 4]).toStartWith(' Ready now')
    await act(async () => {
      await s.ui.mockMouse.click(sidebar.width - 3, sidebar.screenY)
    })
    await s.frame()
    expect(s.ui.renderer.root.findDescendantById('SidePanel')).toBeUndefined()
    expect(s.screen()).toContain('No problems to display.')
    await s.key('F7')
    await s.frame()
    expect(s.screen()).toContain('Ready now')
  } finally {
    s.close()
    await client.close()
  }
})

test('Reopened Home recovers its durable draft after restored connections without replacing newer edits', async () => {
  await using project = await openTestProject()
  const original = 'Inspect UART\nKeep exact spacing'
  const session = await project.client.assistant.getSession()
  await project.client.assistant.saveDraft('Inspect UART', session.id)
  const firstSave = Promise.withResolvers<void>()
  const saveFirst = project.client.assistant.saveDraft
  project.client.assistant.saveDraft = async (text, id) => {
    await saveFirst(text, id)
    if (text === original) firstSave.resolve()
  }
  const first = await renderShell(projectManifest(project.client), 120, 32)
  try {
    await first.waitFor('Inspect UART')
    await first.key('END')
    await act(async () => {
      await first.ui.mockInput.pasteBracketedText('\nKeep exact spacing')
    })
    await first.waitFor('Keep exact spacing')
    await firstSave.promise
    expect(await project.client.assistant.getDraft()).toBe(original)
  } finally {
    await first.close()
    await project.client.close()
  }

  const client = await project.connect()
  const oldSession = Promise.withResolvers<typeof session>()
  const oldDraft = Promise.withResolvers<string>()
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  let sessionReads = 0
  let draftReads = 0
  let staleSignal: AbortSignal | undefined
  const send = mock(client.assistant.send)
  const latest = `${original}x`
  const latestSaved = Promise.withResolvers<void>()
  const uiClient: ProjectClient = {
    ...client,
    subscribe(listener) {
      listeners.add(listener)
      const stop = client.subscribe(listener)
      return () => {
        listeners.delete(listener)
        stop()
      }
    },
    assistant: {
      ...client.assistant,
      send,
      async saveDraft(text, id) {
        await client.assistant.saveDraft(text, id)
        if (text === latest) latestSaved.resolve()
      },
      async getSession(options) {
        if (++sessionReads === 1) return oldSession.promise
        return client.assistant.getSession(options)
      },
      async getDraft(options) {
        if (++draftReads === 1) throw Error('Initial restore failed')
        if (draftReads === 2) {
          staleSignal = options?.signal
          return oldDraft.promise
        }
        return client.assistant.getDraft(options)
      },
    },
  }
  const restored = () =>
    act(async () => {
      for (const listener of listeners)
        listener({ type: 'connection.changed', state: 'connected' })
    })
  const s = await renderShell(projectManifest(uiClient), 120, 32)
  try {
    // The prompt reads first; the shell's pending-request tracking reads too.
    await s.waitFor(() => sessionReads >= 1)
    await restored()
    await s.waitFor('Unable to restore the conversation draft.')
    await restored()
    await s.waitFor(() => draftReads === 2)
    await restored()
    await s.waitFor('Keep exact spacing')
    await s.waitFor('Home › Assistant')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(original)
    expect(staleSignal?.aborted).toBe(true)
    expect(draftReads).toBe(3)
    await s.key('END')
    await s.key('x')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(latest)
    await latestSaved.promise
    await act(async () => {
      oldSession.reject(Error('Superseded session read'))
      oldDraft.resolve('Obsolete draft content')
    })
    await restored()
    await s.frame()
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(latest)
    expect(await client.assistant.getDraft()).toBe(latest)
    expect(draftReads).toBe(3)
    expect(s.screen()).not.toContain(
      'Unable to restore the conversation draft.',
    )
    expect(s.screen()).not.toContain('Unable to load conversation.')
    expect((await client.assistant.getSession()).id).toBe(session.id)
    expect((await client.getSnapshot()).hasExecutionHistory).toBe(false)
    expect(send).not.toHaveBeenCalled()
  } finally {
    await s.close()
    await client.close()
  }
})

test('Home waits for the active conversation after access changes on reconnect', async () => {
  await using project = await openTestProject()
  const { client } = project
  const first = await client.assistant.getSession()
  const firstText = 'Original observer draft'
  const secondText = 'New manager conversation'
  const editedText = `${secondText}x`
  await client.assistant.saveDraft(firstText, first.id)
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  const historyReady = Promise.withResolvers<void>()
  const edited = Promise.withResolvers<void>()
  const writes = mock(async (text: string, id?: string) => {
    await client.assistant.saveDraft(text, id)
    if (text === editedText) edited.resolve()
  })
  const send = mock(client.assistant.send)
  let access: ProjectClient['info']['access'] = 'read_only'
  let secondId: string | undefined
  let heldHistory = 0
  let draftReads = 0
  const uiClient: ProjectClient = {
    ...client,
    info: { ...client.info, access },
    async getSnapshot(options) {
      return { ...(await client.getSnapshot(options)), access }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    assistant: {
      ...client.assistant,
      send,
      saveDraft: writes,
      async getDraft(options) {
        draftReads++
        return client.assistant.getDraft(options)
      },
      async listMessages(id, request, options) {
        if (id === secondId) {
          heldHistory++
          await historyReady.promise
        }
        return client.assistant.listMessages(id, request, options)
      },
    },
  }
  async function connection(state: 'reconnecting' | 'connected') {
    await act(async () => {
      for (const listener of listeners)
        listener({ type: 'connection.changed', state })
    })
  }
  const s = await renderShell(projectManifest(uiClient), 120, 32)
  try {
    await s.waitFor(firstText)
    expect(draftReads).toBe(1)
    await connection('reconnecting')
    const second = await client.assistant.newSession()
    secondId = second.id
    await client.assistant.saveDraft(secondText, second.id)
    access = 'manager'
    await connection('connected')
    await s.waitFor(() => heldHistory > 0)
    await s.waitFor(firstText, false)
    expect(s.screen()).not.toContain(secondText)
    expect(draftReads).toBe(1)
    await s.key('x')
    await s.key('RETURN')
    expect(writes).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    await act(async () => historyReady.resolve())
    await s.waitFor(secondText)
    await s.waitFor('Home › Assistant')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(secondText)
    await s.key('END')
    await s.key('x')
    await edited.promise
    expect(writes.mock.calls).toEqual([[editedText, second.id]])

    await connection('reconnecting')
    access = 'read_only'
    const readsBeforeDowngrade = draftReads
    await connection('connected')
    await s.waitFor(() => draftReads > readsBeforeDowngrade)
    await s.waitFor(editedText)
    await s.key('END')
    await s.key('y')
    await s.key('RETURN')
    expect(writes.mock.calls).toEqual([[editedText, second.id]])
    expect(send).not.toHaveBeenCalled()
    expect(await client.assistant.getDraft()).toBe(editedText)
    await client.assistant.switchSession(first.id)
    expect(await client.assistant.getDraft()).toBe(firstText)
  } finally {
    historyReady.resolve()
    await s.close()
  }
})

test('Home restores a running turn and SidePanel steers, queues and stops it', async () => {
  const stream = modelStream()
  await using project = await openSettingsProject(false, stream.send)
  const { client } = project
  const session = await client.assistant.getSession()
  const first = await client.assistant.send({
    sessionId: session.id,
    message: 'initial',
    context: { workbench: 'home' },
  })
  const assistant = { ...client.assistant }
  const list = spyOn(assistant, 'listMessages')
  const s = await renderShell(
    projectManifest({ ...client, assistant }),
    112,
    32,
  )
  try {
    await s.waitFor('Steer')
    await s.key('a')
    await s.key('RETURN')
    await s.waitFor('SidePanel › Assistant › Prompt')
    expect(s.store.getState().pathname).toBe('/execution')
    const reply = await stream.next()
    await act(async () => reply.push('abc'))
    await s.waitFor('abc')
    const calls = list.mock.calls.length
    await act(async () => reply.push('def'))
    await s.waitFor('abcdef')
    expect(list.mock.calls.length).toBe(calls)
    await s.key('b')
    await s.key('RETURN', true)
    await s.waitFor('Queued')
    const messages = async () =>
      (await client.assistant.listMessages(session.id)).items.filter(
        (m) => m.role === 'user',
      )
    const sent = await messages()
    expect(sent.map((m) => [m.text, m.delivery, m.state.status])).toEqual([
      ['initial', 'steer', 'running'],
      ['a', 'steer', 'running'],
      ['b', 'queue', 'queued'],
    ])
    expect(sent[1]?.turnId).toBe(first.turnId)
    const rows = s.screen().split('\n')
    const queued = rows.findIndex((line) => line.includes('Queued'))
    const width = s.ui.renderer.root.findDescendantById('SidePanel')?.width ?? 0
    expect(queued).toBeGreaterThan(1)
    expect(rows[queued]?.indexOf('Queued')).toBe(width - 7)
    expect(rows[queued - 1]?.slice(0, width).trim()).toBe('')
    expect(rows[queued - 2]?.indexOf('b')).toBe(width - 3)
    await s.key('c')
    await s.click('Stop ')
    expect((await messages()).map((m) => m.state.status)).toEqual([
      'stopped',
      'stopped',
      'running',
    ])
    expect(s.screen()).toContain('Steer')
    await s.click('Stop ')
    // Wait for the composer button, not the Send hint in the status bar.
    await s.waitFor(/^ {2,}Send\b/m)
    expect(s.screen()).toContain('Send')
    expect(s.screen()).not.toContain('Steer')
    expect(s.screen()).toContain('Stopped')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('c')
    await s.click('Send')
    await s.key('d')
    await s.click('Steer')
    await s.key('e')
    await s.click('Queue')
    expect(
      (await messages()).slice(-3).map((m) => [m.text, m.delivery]),
    ).toEqual([
      ['c', 'steer'],
      ['d', 'steer'],
      ['e', 'queue'],
    ])
  } finally {
    list.mockRestore()
    s.close()
    await client.close()
  }
})

test('Assistant wraps long user text inside a right-aligned bubble', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  const message =
    'Which signals should I inspect first when debugging a framing error?'
  await client.assistant.saveDraft(message)
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.waitFor('Which signals')
    await s.key('RETURN')
    await s.waitFor(function messageInSidePanel(frame) {
      const panel = s.ui.renderer.root.findDescendantById('SidePanel')
      if (!panel?.visible || !panel.width || !panel.height) return false
      const text = frame
        .split('\n')
        .slice(panel.screenY, panel.screenY + panel.height)
        .map((row) => row.slice(panel.screenX, panel.screenX + panel.width))
        .join('\n')
      return text.includes('Which signals') && text.includes('error?')
    })
    const width = s.ui.renderer.root.findDescendantById('SidePanel')?.width ?? 0
    const rows = s
      .screen()
      .split('\n')
      .map((row) => row.slice(0, width))
    const first = rows.findIndex((row) => row.includes('Which'))
    const last = rows.findIndex((row) => row.includes('error?'))
    expect(first).toBeGreaterThan(1)
    expect(last).toBeGreaterThan(first)
    const wrapped = rows.slice(first, last + 1)
    expect(wrapped.map((row) => row.trim()).join(' ')).toBe(message)
    const left = width - 1 - Math.round((width - 2) * 0.85) + 1
    for (const row of wrapped) expect(row.search(/\S/)).toBe(left)
    expect(rows[first - 2]?.trim()).toMatch(/^\u2500+$/)
    expect(rows[first - 1]?.trim()).toBe('')
    expect(rows[last + 1]?.trim()).toBe('')
    expect(rows[last + 2]?.trim()).toBe('')
  } finally {
    s.close()
    await client.close()
  }
})

async function openProposalProject() {
  const replies: string[] = []
  const project = await openSettingsProject(false, async () => ({
    text: replies.shift() ?? 'Applied the sample change.',
    tokens: {},
  }))
  try {
    // Saving a user definition asks for permission; a project one would not.
    const key = {
      id: 'uart',
      kind: 'step',
      source: { kind: 'user' },
    } as const
    const workflow = project.client.workflow
    await workflow.createDefinition({
      key,
      content: definition('gate: manual'),
    })
    const original = await workflow.getDefinition(key)
    const content = original.content.replace('gate: manual', 'gate: auto')
    replies.push(
      q3('q3_get_definition', { key }),
      q3('q3_validate_definition', { key, content }),
      q3('q3_save_definition', { key, content, revision: original.revision }),
    )
    return project
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}

for (const choice of ['Reject', 'Allow once'] as const) {
  test(`Assistant previews a change on demand and handles ${choice} inline`, async () => {
    await using project = await openProposalProject()
    const { client } = project
    await client.assistant.saveDraft('Preview a UART step change')
    const assistant = { ...client.assistant }
    const preview = spyOn(assistant, 'getConfirmationDiff')
    const confirm = spyOn(assistant, 'confirm')
    const s = await renderShell(
      projectManifest({ ...client, assistant }),
      135,
      36,
    )
    try {
      await s.waitFor('Preview a UART step change')
      await s.key('RETURN')
      await s.waitFor('View diff')
      expect(s.screen()).toContain('Read definition')
      expect(s.screen()).toContain('Validate definition')
      expect(preview.mock.calls.length).toBe(0)
      await s.click('View diff')
      await s.waitFor('+gate: auto')
      expect(s.screen()).toContain('steps/uart/STEP.md')
      expect(s.screen()).toContain('-gate: manual')
      const rows = s.screen().split('\n')
      const previous = rows.find((row) => row.includes('-gate: manual'))
      const change = rows.find((row) => row.includes('+gate: auto'))
      expect(change?.indexOf('+gate: auto')).toBe(
        previous?.indexOf('-gate: manual'),
      )
      expect(preview.mock.calls.length).toBe(1)
      await s.key('ESCAPE')
      expect(s.screen()).not.toContain('+gate: auto')
      expect(confirm.mock.calls.length).toBe(0)
      await s.click(choice)
      await s.waitFor('Allow once', false)
      expect(confirm.mock.calls).toHaveLength(1)
      expect(confirm.mock.calls[0]?.[0]).toBe(preview.mock.calls[0]?.[0])
      expect(confirm.mock.calls[0]?.[1]).toBe(
        choice === 'Allow once' ? 'once' : 'reject',
      )
      expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
      // An applied change stays inspectable; a rejected one has no diff.
      if (choice === 'Allow once') {
        await s.click('View diff')
        await s.waitFor('+gate: auto')
        await s.key('ESCAPE')
        await s.waitFor('+gate: auto', false)
      } else expect(s.screen()).not.toContain('View diff')
      const key = {
        id: 'uart',
        kind: 'step',
        source: { kind: 'user' },
      } as const
      expect((await client.workflow.getDefinition(key)).content).toContain(
        choice === 'Allow once' ? 'gate: auto' : 'gate: manual',
      )
      expect(s.screen()).not.toContain('Stopped')
      const session = await client.assistant.getSession()
      const reply = (
        await client.assistant.listMessages(session.id)
      ).items.find((m) => m.role === 'assistant')
      expect(reply?.operations?.at(-1)?.status).toBe(
        choice === 'Allow once' ? 'completed' : 'cancelled',
      )
    } finally {
      preview.mockRestore()
      confirm.mockRestore()
      s.close()
      await client.close()
    }
  })
}

test('Assistant discards a held preview across reconnect and lets observers reopen it', async () => {
  await using project = await openProposalProject()
  const { client } = project
  await client.assistant.saveDraft('Inspect the proposed change')
  const late = Promise.withResolvers<{ path: string; patch: string }>()
  const preview = mock(
    (...args: Parameters<ProjectClient['assistant']['getConfirmationDiff']>) =>
      client.assistant.getConfirmationDiff(...args),
  )
  preview.mockImplementationOnce(() => late.promise)
  const confirm = spyOn(client.assistant, 'confirm')
  let access = client.info.access
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        emit = listener
        return client.subscribe(listener)
      },
      async getSnapshot(options) {
        return { ...(await client.getSnapshot(options)), access }
      },
      assistant: { ...client.assistant, getConfirmationDiff: preview },
    }),
    135,
    36,
  )
  try {
    await s.waitFor('Inspect the proposed change')
    await s.key('RETURN')
    await s.click('View diff')
    await s.waitFor('Loading diff')
    const [id, options] = preview.mock.calls[0] ?? []
    expect(id).toBeDefined()
    expect(options?.signal?.aborted).toBe(false)
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor('Reconnecting to project')
    await s.waitFor('Loading diff', false)
    expect(options?.signal?.aborted).toBe(true)
    access = 'read_only'
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Read-only project')
    await s.click('Dismiss')
    await s.waitFor('Read-only project', false)
    await s.waitFor('View diff')
    await s.waitFor('Allow once', false)
    await act(async () =>
      late.resolve({ path: 'expired-preview', patch: '+old generation' }),
    )
    expect(s.screen()).not.toContain('expired-preview')
    expect(preview).toHaveBeenCalledTimes(1)
    await s.click('View diff')
    await s.waitFor(() => preview.mock.calls.length === 2)
    expect(preview.mock.calls[1]?.[0]).toBe(id)
    await s.waitFor('steps/uart/STEP.md')
    await s.waitFor('+gate: auto')
    expect(confirm).not.toHaveBeenCalled()
  } finally {
    late.resolve({ path: '', patch: '' })
    await s.close()
  }
})

test('A replaced Assistant request starts fresh and is decided inline once', async () => {
  await using project = await openProposalProject()
  const { client } = project
  await client.assistant.saveDraft('Inspect the destructive proposal')
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  let replacement = false
  const confirm = mock<ProjectClient['assistant']['confirm']>(async () => {})
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        emit = listener
        return client.subscribe(listener)
      },
      assistant: {
        ...client.assistant,
        confirm,
        async listMessages(id, page, options) {
          const result = await client.assistant.listMessages(id, page, options)
          return {
            ...result,
            items: result.items.map((message) => {
              if (message.state.status !== 'confirmation') return message
              return {
                ...message,
                state: {
                  ...message.state,
                  confirmationId: replacement
                    ? 'replacement-confirmation'
                    : message.state.confirmationId,
                  destructive: true,
                  hasDiff: false,
                  title: replacement ? 'Replace second?' : 'Replace first?',
                },
              }
            }),
          }
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.waitFor('Inspect the destructive proposal')
    await s.key('RETURN')
    await s.waitFor('Replace first?')
    await s.click('Optional message')
    for (const char of 'stale') await s.key(char)
    await s.waitFor('stale')
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.click('Allow once')
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    expect(confirm).not.toHaveBeenCalled()
    // Model a history refresh that skips the running state between proposals
    // on the same reply. Keep the underlying service operation unchanged.
    replacement = true
    const { revision } = await client.getSnapshot()
    await act(async () =>
      emit({ type: 'project.changed', revision, areas: ['assistant'] }),
    )
    await s.waitFor('Replace second?')
    // The replacement starts with an empty message.
    await s.waitFor('Optional message')
    expect(s.screen()).not.toContain('stale')
    expect(confirm).not.toHaveBeenCalled()
    await s.click('Allow once')
    expect(confirm.mock.calls).toEqual([['replacement-confirmation', 'once']])
    // The fixture deliberately keeps B in the available history after ACK.
    await s.click('Allow once')
    await s.click('Reject')
    expect(confirm).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})

for (const outcome of ['accept', 'reject'] as const) {
  test(`A late Assistant decision ${outcome} does not update a different workbench`, async () => {
    await using project = await openProposalProject()
    const { client } = project
    await client.assistant.saveDraft('Inspect before navigation')
    const held = Promise.withResolvers<void>()
    const confirm = mock(() => held.promise)
    const s = await renderShell(
      projectManifest({
        ...client,
        assistant: { ...client.assistant, confirm },
      }),
      135,
      36,
    )
    try {
      await s.waitFor('Inspect before navigation')
      await s.key('RETURN')
      await s.click('Allow once')
      expect(confirm).toHaveBeenCalledTimes(1)
      await s.click('View')
      await s.click('Task Manager')
      await s.key('F7')
      await s.waitFor('SidePanel › Assistant › Prompt')
      await s.click('History', 1, 2)
      const focus = s.ui.renderer.currentFocusedRenderable
      expect(s.ui.renderer.currentFocusedEditor?.id).not.toBe(
        'assistant-prompt',
      )
      await act(async () => {
        if (outcome === 'accept') held.resolve()
        else held.reject(Error('Obsolete decision error'))
      })
      await s.frame()
      expect(s.store.getState().pathname).toBe('/task-manager')
      expect(s.ui.renderer.currentFocusedRenderable).toBe(focus)
      expect(s.screen()).not.toContain('Obsolete decision error')
      expect(confirm).toHaveBeenCalledTimes(1)
    } finally {
      held.resolve()
      await s.close()
    }
  })
}
