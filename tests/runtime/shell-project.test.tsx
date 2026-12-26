import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { act } from 'react'
import type {
  AssistantMessage,
  AssistantSubmission,
} from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'
import { createProjectSwitch } from '../../src/tui/features/project/lib/project-switch'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openLiveToolProject } from '../fixtures/flows/uart/live-tool'
import { openTestProject } from '../fixtures/project'
import { openSettingsProject } from '../fixtures/settings'
import {
  disposeShell,
  fixtureLauncher,
  openTicketProject,
  projectManifest,
  renderProjectSwitch,
  renderShell,
} from './shell-fixture'

afterEach(disposeShell)

test('File opens a canonical project with execution history and starts a new route history', async () => {
  await using first = await openTestProject()
  await using next = await openLiveToolProject()
  await next.c.execution.pause(next.id)
  const root = first.client.project.info.path
  const discover = mock(async (path: string) =>
    path.startsWith(root) ? first.client.project.info : next.c.project.info,
  )
  const open = mock(async () => next.c)
  const close = spyOn(first.client, 'close')
  const end = spyOn(first.client.project, 'endSession')
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({ discoverProject: discover, openProject: open }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    const original = owner.getView().store
    await s.click('View')
    await s.click('Task Manager')
    expect(original.getState().pathname).toBe('/task-manager')
    const raw = `${root}/link/../chip`
    for (const entered of ['link/../chip', raw]) {
      await s.click('File')
      await s.click('Open Project…')
      await s.path(entered)
      await s.key('RETURN')
      await s.waitFor('Titlebar › Menubar › File')
    }
    expect(discover.mock.calls).toEqual([[raw], [raw]])
    expect(open).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(owner.getView().store).toBe(original)
    expect(original.getState().pathname).toBe('/task-manager')

    await s.click('File')
    await s.click('Open Project…')
    await s.path('/chosen/child')
    await s.key('RETURN')
    await s.waitFor('By Flow')
    expect(discover).toHaveBeenCalledWith('/chosen/child')
    expect(open).toHaveBeenCalledWith(next.c.project.info.path)
    const switched = owner.getView()
    expect(switched.client).toBe(next.c)
    expect(switched.store).not.toBe(original)
    expect(switched.store.getState().entries).toEqual(['/execution'])
    expect(close).toHaveBeenCalledTimes(1)
    expect(end).not.toHaveBeenCalled()
  } finally {
    await s.close()
    close.mockRestore()
    end.mockRestore()
  }
})

test('File creates at the entered directory only after confirmation and opens Home', async () => {
  await using first = await openTestProject()
  await using next = await openTestProject()
  await next.client.assistant.saveDraft('Destination draft')
  const create = mock(async () => next.client.project.info)
  const open = mock(async () => next.client)
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({ createProject: create, openProject: open }),
  )
  const s = await renderProjectSwitch(owner, 72)
  try {
    await s.key('F10')
    await s.key('RETURN')
    await s.key('n')
    await s.key('RETURN')
    await s.waitFor('Project directory')
    await s.key('RETURN')
    expect(create).not.toHaveBeenCalled()
    await s.path('nested project')
    await s.key('ESCAPE')
    await s.waitFor('Titlebar › Menubar › File')
    expect(create).not.toHaveBeenCalled()
    await s.click('File')
    await s.click('New Project…')
    await s.path('nested project')
    await s.click('Create Project')
    await s.waitFor('Destination draft')
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(join(first.root, 'nested project'))
    expect(open).toHaveBeenCalledWith(next.root)
    expect(owner.getView().client).toBe(next.client)
    expect(owner.getView().store.getState().entries).toEqual(['/'])
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
  } finally {
    await s.close()
  }
})

test('File shows project conflicts and partial creation failure without leaving the current project', async () => {
  await using first = await openTestProject()
  await using next = await openTestProject()
  const candidate = {
    ...next.client,
    getSnapshot: async () => {
      throw Error('Snapshot unavailable.')
    },
    close: mock(async () => next.client.close()),
  }
  const create = mock(async (path: string) => {
    if (path === `${first.root}/.`)
      throw Error('A project already exists here.')
    return next.client.project.info
  })
  const open = mock(async () => candidate)
  const discover = mock(async () => {
    throw Error('No project found in that directory.')
  })
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({
      createProject: create,
      discoverProject: discover,
      openProject: open,
    }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    await s.click('File')
    await s.click('Open Project…')
    await s.path('missing')
    await s.key('RETURN')
    await s.waitFor('No project found in that directory.')
    expect(open).not.toHaveBeenCalled()
    expect(owner.getView().client).toBe(first.client)
    await s.key('ESCAPE')
    await s.click('File')
    await s.click('New Project…')
    await s.path('.')
    await s.key('RETURN')
    await s.waitFor('A project already exists here.')
    expect(open).not.toHaveBeenCalled()
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('.')
    await s.key('ESCAPE')
    await s.click('File')
    await s.click('New Project…')
    await s.path('new')
    await s.key('RETURN')
    await s.waitFor('but could not open it')
    expect(s.screen()).toContain('Snapshot unavailable.')
    expect(candidate.close).toHaveBeenCalledTimes(1)
    expect(owner.getView().client).toBe(first.client)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('new')
  } finally {
    await s.close()
  }
})

test('Project switch closes a late attachment without mounting it after shutdown', async () => {
  await using first = await openTestProject()
  await using next = await openTestProject()
  const opened = Promise.withResolvers<void>()
  const attach = Promise.withResolvers<ProjectClient>()
  const close = spyOn(first.client, 'close')
  const lateClose = spyOn(next.client, 'close')
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({
      discoverProject: async () => next.client.project.info,
      openProject: () => {
        opened.resolve()
        return attach.promise
      },
    }),
  )
  try {
    await owner.prepare()
    const switching = owner.open('open', next.root)
    await opened.promise
    const closing = owner.close()
    attach.resolve(next.client)
    await switching
    await closing
    expect(owner.getView().client).toBe(first.client)
    expect(close).toHaveBeenCalledTimes(1)
    expect(lateClose).toHaveBeenCalledTimes(1)
  } finally {
    attach.resolve(next.client)
    await owner.close()
    close.mockRestore()
    lateClose.mockRestore()
  }
})

test('File waits for the latest Assistant autosave and never sends the draft', async () => {
  await using first = await openTestProject()
  await using next = await openTestProject()
  await next.client.assistant.saveDraft('Destination draft')
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const saves = first.client.assistant.saveDraft
  await saves('start')
  const send = spyOn(first.client.assistant, 'send')
  const create = mock(async () => next.client.project.info)
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({
      createProject: create,
      openProject: async () => next.client,
    }),
  )
  first.client.assistant.saveDraft = async (...args) => {
    if (args[0] === 'starta') throw Error('Save rejected')
    requested.resolve()
    await release.promise
    return saves(...args)
  }
  const observer = await first.connect()
  const s = await renderProjectSwitch(owner)
  try {
    await s.waitFor('start')
    await s.key('END')
    await s.key('a')
    await s.waitFor('Could not save draft.')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('An Assistant draft could not be saved.')
    expect(create).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('starta')
    await s.key('b')
    await requested.promise
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Working…')
    expect(create).not.toHaveBeenCalled()
    release.resolve()
    await s.waitFor('Destination draft')
    expect(owner.getView().client).toBe(next.client)
    expect(await observer.assistant.getDraft()).toBe('startab')
    expect(send).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await s.close()
    send.mockRestore()
  }
})

test('Assistant drains a reserved Enter on the original project after leaving Home', async () => {
  await using first = await openSettingsProject(false, async () => ({
    text: 'Acknowledged.',
    tokens: {},
  }))
  await using next = await openTestProject()
  const { client } = first
  const sessionId = (await client.assistant.getSession()).id
  const message = 'Submit from Home'
  await client.assistant.saveDraft('Submit from', sessionId)
  await next.client.assistant.saveDraft('Destination draft')
  const saved = client.assistant.saveDraft
  const release = Promise.withResolvers<void>()
  let held = false
  client.assistant.saveDraft = async (text, id) => {
    if (text === message) {
      held = true
      await release.promise
    }
    await saved(text, id)
  }
  const send = spyOn(client.assistant, 'send')
  let originDraft: string | undefined
  const create = mock(async () => {
    originDraft = await client.assistant.getDraft()
    return next.client.project.info
  })
  const switcher = createProjectSwitch(
    client,
    fixtureLauncher({
      createProject: create,
      openProject: async () => next.client,
    }),
  )
  const s = await renderProjectSwitch(switcher)
  try {
    await s.waitFor('Submit from')
    await s.key('END')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(' Home')
    })
    await s.waitFor(() => held)
    await s.key('RETURN')
    await s.click('View')
    await s.click('Task Manager')
    await s.key('F7')
    await s.key('RETURN')
    expect(send).not.toHaveBeenCalled()
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Working…')
    expect(create).not.toHaveBeenCalled()
    await act(async () => release.resolve())
    await s.waitFor('Destination draft')
    expect(send.mock.calls).toEqual([
      [
        {
          sessionId,
          message,
          delivery: 'steer',
          context: { workbench: 'home', flow: undefined },
        },
      ],
    ])
    expect(originDraft).toBe('')
    expect(await next.client.assistant.getDraft()).toBe('Destination draft')
  } finally {
    release.resolve()
    await s.close()
  }
})

test('Assistant keeps a rejected pre-navigation request and restores its exact draft', async () => {
  await using project = await openTestProject()
  const { client } = project
  const sessionId = (await client.assistant.getSession()).id
  const message = 'Keep this draft after rejection'
  await client.assistant.saveDraft(message, sessionId)
  const snapshot = await client.getSnapshot()
  const held = Promise.withResolvers<typeof snapshot>()
  const read = spyOn(client, 'getSnapshot')
  const send = spyOn(client.assistant, 'send').mockRejectedValue(
    Error('Controlled send rejection'),
  )
  const s = await renderShell(projectManifest(client))
  try {
    await s.waitFor((frame) => frame.includes(message))
    read.mockClear()
    read.mockImplementationOnce(() => held.promise)
    await s.key('RETURN')
    expect(read).toHaveBeenCalledTimes(1)
    await s.click('View')
    await s.click('Task Manager')
    await s.key('F7')
    await s.key('RETURN')
    expect(send).not.toHaveBeenCalled()
    await act(async () => held.resolve(snapshot))
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.plainText === message,
    )
    expect(s.store.getState().pathname).toBe('/task-manager')
    expect(await client.assistant.getDraft()).toBe(message)
    expect(send.mock.calls).toEqual([
      [
        {
          sessionId,
          message,
          delivery: 'steer',
          context: { workbench: 'home', flow: undefined },
        },
      ],
    ])
  } finally {
    held.resolve(snapshot)
    await s.close()
  }
})

test('Assistant keeps the displayed Home flow through workflow notifications before RPC', async () => {
  for (const switchFlow of [false, true]) {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const sessionId = (await client.assistant.getSession()).id
    const message = 'Use the displayed flow context'
    await client.assistant.saveDraft(message, sessionId)
    const snapshot = await client.getSnapshot()
    const selected = snapshot.selectedFlow
    if (!selected) throw Error('Missing fixture flow')
    const flowA = { ...selected.flow, displayName: 'Flow A' }
    const flowB = {
      ...flowA,
      displayName: 'Flow B',
      key: { ...flowA.key, source: { kind: 'user' as const } },
    }
    let view = { ...snapshot, selectedFlow: { ...selected, flow: flowA } }
    const held = Promise.withResolvers<typeof view>()
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    const read = mock(async () => view)
    const send = mock(async (request: AssistantSubmission) => {
      await client.assistant.saveDraft('', request.sessionId)
      return {
        sessionId: request.sessionId,
        turnId: 'flow-question',
        state: { status: 'completed' as const },
      }
    })
    const s = await renderShell(
      projectManifest({
        ...client,
        getSnapshot: read,
        subscribe(listener) {
          emit = listener
          return client.subscribe(listener)
        },
        assistant: { ...client.assistant, send },
      }),
      135,
    )
    try {
      await s.waitFor('Flow A')
      await s.waitFor(message)
      read.mockClear()
      read.mockImplementationOnce(() => held.promise)
      await s.key('RETURN')
      expect(read).toHaveBeenCalledTimes(1)
      await s.click('View')
      await s.click('Task Manager')
      await s.key('F7')
      await s.key('RETURN')
      expect(send).not.toHaveBeenCalled()
      view = {
        ...view,
        revision: view.revision + 1,
        selectedFlow: { ...selected, flow: switchFlow ? flowB : flowA },
      }
      await act(async () => {
        emit({
          type: 'project.changed',
          revision: view.revision,
          areas: ['workflow'],
        })
      })
      expect(send).not.toHaveBeenCalled()
      await act(async () => held.resolve(view))
      await s.waitFor(switchFlow ? 'Flow B' : 'Flow A')
      await s.waitFor(() => send.mock.calls.length === 1)
      expect(send.mock.calls).toEqual([
        [
          {
            sessionId,
            message,
            delivery: 'steer',
            context: { workbench: 'home', flow: flowA.key },
          },
        ],
      ])
      expect(s.store.getState().pathname).toBe('/task-manager')
    } finally {
      held.resolve(view)
      await s.close()
    }
  }
})

test('Assistant does not dispatch a held Enter after connection or conversation changes', async () => {
  for (const change of ['reconnect', 'downgrade', 'conversation'] as const) {
    await using project = await openTestProject()
    const { client } = project
    const sessionId = (await client.assistant.getSession()).id
    const message = `Pending before ${change}`
    await client.assistant.saveDraft(message, sessionId)
    const snapshot = await client.getSnapshot()
    const held = Promise.withResolvers<typeof snapshot>()
    const read = spyOn(client, 'getSnapshot')
    const send = spyOn(client.assistant, 'send')
    const subscribe = client.subscribe
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    client.subscribe = (listener) => {
      emit = listener
      return subscribe(listener)
    }
    const s = await renderShell(projectManifest(client))
    try {
      await s.waitFor(message)
      read.mockClear()
      read.mockImplementationOnce(() => held.promise)
      await s.key('RETURN')
      expect(read).toHaveBeenCalledTimes(1)
      await s.click('View')
      await s.click('Task Manager')
      if (change !== 'conversation') {
        await act(async () => {
          emit({ type: 'connection.changed', state: 'reconnecting' })
        })
        await s.waitFor('Reconnecting to project')
        if (change === 'downgrade')
          read.mockResolvedValue({ ...snapshot, access: 'read_only' })
        await act(async () => {
          emit({ type: 'connection.changed', state: 'connected' })
        })
        await s.waitFor('Reconnecting to project', false)
        if (change === 'downgrade') await s.click('Dismiss')
      } else {
        await client.assistant.newSession()
        await client.assistant.saveDraft('Other conversation')
      }
      await act(async () => held.resolve(snapshot))
      await s.key('F7')
      const restored =
        change === 'conversation' ? 'Other conversation' : message
      await s.waitFor(
        () => s.ui.renderer.currentFocusedEditor?.plainText === restored,
      )
      expect(send).not.toHaveBeenCalled()
      if (change === 'conversation') {
        expect(await client.assistant.getDraft()).toBe('Other conversation')
        await client.assistant.switchSession(sessionId)
      }
      expect(await client.assistant.getDraft()).toBe(message)
    } finally {
      held.resolve(snapshot)
      await s.close()
    }
  }
})

test('Assistant retains an explicit Settings context and Queue delivery before RPC', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const sessionId = (await client.assistant.getSession()).id
  const message = 'Queue a question about this tool'
  await client.assistant.saveDraft(message, sessionId)
  const snapshot = await client.getSnapshot()
  const held = Promise.withResolvers<typeof snapshot>()
  const read = spyOn(client, 'getSnapshot')
  const running: AssistantMessage = {
    id: 'running-message',
    turnId: 'running-turn',
    sessionId,
    role: 'assistant',
    text: 'Working on an earlier question.',
    state: { status: 'running' },
    createdAt: '2026-12-01T00:00:00.000Z',
  }
  const send = mock(async (request: AssistantSubmission) => {
    await client.assistant.saveDraft('', request.sessionId)
    return {
      sessionId: request.sessionId,
      turnId: 'queued-turn',
      state: { status: 'queued' as const },
    }
  })
  const s = await renderShell(
    projectManifest({
      ...client,
      getSnapshot: read,
      assistant: {
        ...client.assistant,
        async listMessages() {
          return { items: [running] }
        },
        send,
      },
    }),
    145,
    36,
  )
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Tools')
    await s.click('spec')
    await s.waitFor('Project / Tools / spec')
    await s.key('F7')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.plainText === message,
    )
    await s.waitFor('Queue')
    read.mockClear()
    read.mockImplementationOnce(() => held.promise)
    await s.key('RETURN', true)
    expect(read).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    await s.click('View')
    await s.click('Task Manager')
    expect(s.store.getState().pathname).toBe('/task-manager')
    expect(send).not.toHaveBeenCalled()
    await act(async () => held.resolve(snapshot))
    await s.waitFor(() => send.mock.calls.length === 1)
    expect(send.mock.calls).toEqual([
      [
        {
          sessionId,
          message,
          delivery: 'queue',
          context: {
            workbench: 'settings',
            layer: 'project',
            setting: 'tools.spec',
          },
        },
      ],
    ])
    expect(s.store.getState().pathname).toBe('/task-manager')
  } finally {
    held.resolve(snapshot)
    await s.close()
  }
})

test('A failed Assistant edit survives leaving Home and blocks File until saved', async () => {
  await using project = await openTestProject()
  const { client } = project
  const saveDraft = client.assistant.saveDraft
  const exact = 'Latest unsaved text'
  await saveDraft('z')
  let reject = true
  client.assistant.saveDraft = async (...args) => {
    if (reject) throw Error('Save rejected')
    return saveDraft(...args)
  }
  const create = mock(async () => {
    throw Error('Expected deliberate creation rejection.')
  })
  const owner = createProjectSwitch(
    client,
    fixtureLauncher({ createProject: create }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    await s.waitFor(/│ z +│/)
    await s.key('END')
    await s.key('BACKSPACE')
    await s.waitFor('Could not save draft.')
    await s.click('View')
    await s.click('Task Manager')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('An Assistant draft could not be saved.')
    expect(create).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.key('p', true)
    await s.click('Home')
    await s.waitFor('Could not save draft.')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(exact)
    })
    await s.frame()
    await s.click('View')
    await s.click('Task Manager')
    await s.key('p', true)
    await s.click('Home')
    await s.waitFor(exact)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(exact)
    expect(await client.assistant.getDraft()).toBe('z')
    reject = false
    await s.key('END')
    await s.key('x')
    await s.key('BACKSPACE')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Expected deliberate creation rejection.')
    expect(create).toHaveBeenCalledTimes(1)
    expect(await client.assistant.getDraft()).toBe(exact)
  } finally {
    await s.close()
  }
})

test('Only an accepted Assistant send clears the matching failed draft', async () => {
  await using project = await openSettingsProject(false, async () => ({
    text: 'Acknowledged.',
    tokens: {},
  }))
  await using next = await openTestProject()
  await next.client.assistant.saveDraft('Destination draft')
  const { client } = project
  await client.assistant.saveDraft('Submit this')
  const send = client.assistant.send
  const create = mock(async () => next.client.project.info)
  let reject = true
  client.assistant.saveDraft = async () => {
    throw Error('Save rejected')
  }
  client.assistant.send = async (request) => {
    if (reject) throw Error('Submission rejected.')
    return send(request)
  }
  const owner = createProjectSwitch(
    client,
    fixtureLauncher({
      createProject: create,
      openProject: async () => next.client,
    }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    await s.waitFor('Submit this')
    const editor = s.ui.renderer.currentFocusedEditor
    expect(editor?.id).toBe('assistant-prompt')
    expect(editor?.plainText).toBe('Submit this')
    await s.key('END')
    await act(async () => {
      editor?.insertText(' draft')
    })
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(
      'Submit this draft',
    )
    await s.waitFor('Could not save draft.')
    await s.key('RETURN')
    await s.waitFor('Submission rejected.')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('An Assistant draft could not be saved.')
    expect(create).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(
      'Submit this draft',
    )
    reject = false
    await s.key('RETURN')
    await s.waitFor('SidePanel › Assistant › Prompt')
    const session = await client.assistant.getSession()
    const { items } = await client.assistant.listMessages(session.id)
    expect(
      items.filter((item) => item.role === 'user').map((item) => item.text),
    ).toEqual(['Submit this draft'])
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Destination draft')
    expect(owner.getView().client).toBe(next.client)
  } finally {
    await s.close()
  }
})

test('File waits for an already submitted Assistant request before switching', async () => {
  await using first = await openTestProject()
  await using next = await openTestProject()
  await next.client.assistant.saveDraft('Destination draft')
  await first.client.assistant.saveDraft('draft before switch')
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const create = mock(async () => next.client.project.info)
  first.client.assistant.send = async () => {
    started.resolve()
    await release.promise
    throw Error('Submission rejected.')
  }
  const owner = createProjectSwitch(
    first.client,
    fixtureLauncher({
      createProject: create,
      openProject: async () => next.client,
    }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    await s.waitFor('draft before switch')
    await s.key('RETURN')
    await started.promise
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Working…')
    expect(create).not.toHaveBeenCalled()
    release.resolve()
    await s.waitFor('Destination draft')
    expect(owner.getView().client).toBe(next.client)
  } finally {
    release.resolve()
    await s.close()
  }
})

test('File blocks changing project with an unsaved definition from another workbench', async () => {
  await using project = await openUartAuthoringProject()
  const create = mock(async () => project.client.project.info)
  const owner = createProjectSwitch(
    project.client,
    fixtureLauncher({ createProject: create }),
  )
  const s = await renderProjectSwitch(owner, 160)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('name: UART')
    await s.key('x')
    await s.waitFor('* uart/FLOW.md')
    await s.click('View')
    await s.click('Task Manager')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Save or discard unsaved definitions')
    expect(create).not.toHaveBeenCalled()
    expect(owner.getView().store.getState().pathname).toBe('/task-manager')
  } finally {
    await s.close()
  }
})

test('File blocks project creation with unapplied settings', async () => {
  await using project = await openSettingsProject(true)
  const create = mock(async () => project.client.project.info)
  const owner = createProjectSwitch(
    project.client,
    fixtureLauncher({ createProject: create }),
  )
  const s = await renderProjectSwitch(owner)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.waitFor('Overridden by This session')
    await s.click('  4  ', 2)
    await s.click('Use inherited value')
    await s.waitFor('User *')
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Apply or discard unapplied Settings changes')
    expect(create).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    expect(s.screen()).toContain('User *')
  } finally {
    await s.close()
  }
})

test('File blocks project creation without discarding an unsent Group Chat draft', async () => {
  await using project = await openTicketProject('Project switch ticket')
  const create = mock(async () => project.client.project.info)
  const owner = createProjectSwitch(
    project.client,
    fixtureLauncher({ createProject: create }),
  )
  const s = await renderProjectSwitch(owner, 135)
  try {
    expect(owner.getView().store.getState().pathname).toBe('/execution')
    await s.click('View')
    await s.click('Group Chat')
    await s.click('  Project switch ticket', 3)
    await s.click('Message or @mention')
    for (const key of 'draft') await s.key(key)
    await s.click('File')
    await s.click('New Project…')
    await s.path('other')
    await s.key('RETURN')
    await s.waitFor('Send or clear unsent Group Chat drafts')
    expect(create).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    expect(s.screen()).toContain('draft')
  } finally {
    await s.close()
  }
})
