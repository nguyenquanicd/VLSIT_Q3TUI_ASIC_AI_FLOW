import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { RGBA } from '@opentui/core'
import type { PropsWithChildren } from 'react'
import { act, useState } from 'react'
import {
  createNavigationStore,
  type RouteManifest,
  RouterView,
} from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type {
  AssistantMessage,
  AssistantSubmission,
} from '../../src/api/assistant'
import type { ProjectClient, ProjectLauncher } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import { ApiError } from '../../src/api/error'
import type { ExecutionSummary, StepRun } from '../../src/api/execution'
import type { AgentActivity, Ticket } from '../../src/api/tickets'
import type { LogChunk } from '../../src/api/tools'
import type { CallCost, UsageBreakdown, UsageCall } from '../../src/api/usage'
import type { ModelSend } from '../../src/server/runtime/models/types'
import {
  askQuestion,
  escalate,
  submitAnswer as recordAnswer,
  save,
} from '../../src/server/tickets/questions'
import { Input } from '../../src/tui/components/ui/input'
import { finishAssistantDrafts } from '../../src/tui/features/assistant/hooks/use-assistant-prompt'
import {
  createProjectSwitch,
  type ProjectSwitch,
} from '../../src/tui/features/project/lib/project-switch'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { clipboard } from '../../src/tui/features/shell/lib/clipboard'
import { resolutionAction } from '../../src/tui/features/tickets/utils/ticket'
import { useOverlayFocus } from '../../src/tui/hooks/use-focus-info'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { ProjectWorkspace, projectRoutes } from '../../src/tui/start'
import { q3, replyingAgent } from '../fixtures/agent'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import {
  openUartDetachProject,
  uartDetach,
} from '../fixtures/flows/uart/detach'
import { openLiveToolProject } from '../fixtures/flows/uart/live-tool'
import { openUartRepairProject } from '../fixtures/flows/uart/repair'
import { modelStream } from '../fixtures/model-stream'
import { openTestProject } from '../fixtures/project'
import {
  fixtureApiKeyProvider,
  fixtureModelCatalog,
  openSettingsProject,
} from '../fixtures/settings'
import { definition } from '../fixtures/workflow'
import { flow as chipFlow, setup, until } from '../integration/runtime-fixture'
import { renderTui } from './render-tui'

let shellProject: Awaited<ReturnType<typeof openTestProject>> | undefined
// A test that times out keeps running. Its screens are stopped here, or their
// act() calls would overlap and break the tests that follow.
const screens = new Set<() => Promise<void>>()
afterEach(async () => {
  for (const stop of screens) await stop()
  screens.clear()
  const project = shellProject
  shellProject = undefined
  await project?.[Symbol.asyncDispose]()
})

async function renderShell(
  manifest: RouteManifest = routeManifest,
  width = 92,
  height = 30,
  owner?: ProjectSwitch,
) {
  const useProjectServer =
    !owner && manifest.root.layout === routeManifest.root.layout
  if (useProjectServer) shellProject ??= await openTestProject()
  const routes =
    shellProject && useProjectServer
      ? { ...manifest, root: projectRoutes(shellProject.client).root }
      : manifest
  const store = createNavigationStore('/')
  const ui = await renderTui(
    owner ? (
      <ProjectWorkspace owner={owner} />
    ) : (
      <RouterView store={store} manifest={routes} />
    ),
    { width, height, kittyKeyboard: true },
  )
  let stopped = false
  let step = Promise.resolve()
  function drive(work: () => Promise<void>) {
    if (stopped) throw Error('The test that owns this screen has ended.')
    step = (async () => {
      await act(work)
    })()
    return step
  }
  const close = async () => {
    if (!ui.renderer.isDestroyed) await act(() => ui.renderer.destroy())
  }
  screens.add(async () => {
    stopped = true
    await step.catch(() => {})
    await close()
  })
  const frame = async () => {
    await drive(async () => {
      await Bun.sleep(15)
      await ui.renderOnce()
    })
  }
  await frame()
  async function click(label: string, offset = 1, firstRow = 0) {
    await waitFor(label)
    const rows = ui.captureCharFrame().split('\n')
    const y = rows.findIndex(
      (line, index) =>
        index >= firstRow &&
        (label === 'Assistant'
          ? line.trimEnd().endsWith(label) ||
            line.trimStart().startsWith('\uf00c Assistant')
          : line.includes(label)),
    )
    const row = rows[y]
    if (!row) throw Error(`Missing ${label} in ${ui.captureCharFrame()}`)
    const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
    await drive(async () => {
      await ui.mockMouse.click(x + offset, y)
    })
    if (!ui.renderer.isDestroyed) await frame()
  }
  async function key(name: string, ctrl = false, shift = false) {
    await drive(async () => {
      ui.mockInput.pressKey(name, { ctrl, shift })
    })
    await frame()
  }
  async function waitFor(
    label: string | RegExp | ((frame: string) => boolean),
    present = true,
    timeout = 2000,
  ) {
    const deadline = performance.now() + timeout
    while (performance.now() < deadline) {
      try {
        const frameText = ui.captureCharFrame()
        const matches =
          typeof label === 'function'
            ? label(frameText)
            : typeof label === 'string'
              ? frameText.includes(label)
              : label.test(frameText)
        if (matches === present) return
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('OutputBusy'))
          throw error
      }
      await drive(async () => {
        await Bun.sleep(10)
      })
      await frame()
    }
    throw Error(
      `Expected ${label} to be ${present ? 'visible' : 'absent'} in ${ui.captureCharFrame()}`,
    )
  }
  return {
    ui,
    store,
    click,
    key,
    frame,
    waitFor,
    // A stopped screen has no buffer left to read for a failure message.
    screen: () => (stopped ? '(screen stopped)' : ui.captureCharFrame()),
    close,
  }
}

function fixtureLauncher(overrides: Partial<ProjectLauncher>): ProjectLauncher {
  async function unexpected(): Promise<never> {
    throw Error('Unexpected launcher call')
  }
  return {
    createProject: unexpected,
    initializeProject: unexpected,
    discoverProject: unexpected,
    openProject: unexpected,
    ...overrides,
  }
}

async function renderProjectSwitch(owner: ProjectSwitch, width = 105) {
  await owner.prepare()
  const s = await renderShell(routeManifest, width, 32, owner)
  return {
    ...s,
    async path(value: string) {
      expect(s.ui.renderer.currentFocusedEditor?.id).toBe('project-directory')
      await act(async () => {
        s.ui.renderer.currentFocusedEditor?.insertText(value)
      })
      await s.frame()
    },
    async close() {
      try {
        await s.close()
      } finally {
        await owner.close()
      }
    },
  }
}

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

test('Assistant visibility is independent across workbenches', async () => {
  const s = await renderShell()
  try {
    await s.click('View')
    await s.click('Flow execution')
    expect(s.store.getState().pathname).toBe('/execution')
    await s.click('View')
    await s.click('Assistant')
    expect(s.store.getState().pathname).toBe('/execution')
    expect(s.screen()).toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Group Chat')
    expect(s.store.getState().pathname).toBe('/group-chat')
    expect(s.screen()).not.toContain('Ask Assistant…')
    await s.click('Edit')
    await s.click('Settings')
    expect(s.store.getState().pathname).toBe('/settings')
    expect(s.screen()).not.toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Flow execution')
    expect(s.screen()).toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Assistant')
    expect(s.screen()).not.toContain('Ask Assistant…')
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant…')
  } finally {
    s.close()
  }
})

test('F10 focuses File, arrows switch menus and About restores focus', async () => {
  const s = await renderShell()
  try {
    await s.key('F10')
    expect(s.screen()).toContain('Titlebar › Menubar › File')
    const first = s.ui.renderer.currentFocusedRenderable
    expect(first).toBeTruthy()
    await s.key('RETURN')
    expect(s.screen()).toContain('New Project')
    await s.key('ARROW_LEFT')
    expect(s.screen()).toContain('Titlebar › Menubar › Help')
    expect(s.screen()).toContain('Command Palette')
    expect(s.screen()).toContain(`${md.apple_keyboard_control}P`)
    expect(s.screen()).toContain(md.keyboard_f1)
    await s.click('About')
    expect(s.screen()).toContain('Version')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Version')
    const help = s.ui.renderer.currentFocusedRenderable
    expect(help).toBeTruthy()
    await s.key('F1')
    expect(s.screen()).toContain('Version')
    await s.key('ESCAPE')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(help)
  } finally {
    s.close()
  }
})

test('palette filters and opens a workbench from Home and Help', async () => {
  const s = await renderShell()
  try {
    await s.key('p', true)
    expect(s.screen()).toContain('Search commands')
    await s.key('f')
    await s.key('o')
    expect(s.screen()).toContain(md.keyboard_f7)
    await s.key('BACKSPACE')
    await s.key('BACKSPACE')
    for (const ch of 'task') await s.key(ch)
    expect(s.screen()).toContain('Task Manager')
    await s.key('RETURN')
    expect(s.store.getState().pathname).toBe('/task-manager')
    await s.click('Help')
    await s.click('Command Palette')
    expect(s.screen()).toContain('Search commands')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Search commands')
  } finally {
    s.close()
  }
})

test('Edit targets the field focused before opening the menu', async () => {
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => <Input autoFocus label="Test editor" />,
    })),
  })
  try {
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Missing editor')
    await s.key('a')
    expect(editor.plainText).toBe('a')
    await s.click('Edit')
    await s.click('Undo')
    expect(editor.plainText).toBe('')
    expect(s.ui.renderer.currentFocusedEditor).toBe(editor)
    await s.click('Edit')
    await s.click('Redo')
    expect(editor.plainText).toBe('a')
  } finally {
    s.close()
  }
})

test('Copy, Cut and Paste use the selection of the original editor', async () => {
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => <Input autoFocus label="Test editor" defaultValue="UART" />,
    })),
  })
  const write = spyOn(clipboard, 'writeText').mockResolvedValue(true)
  const read = spyOn(clipboard, 'readText').mockResolvedValue('SPI')
  try {
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Missing editor')
    write.mockResolvedValueOnce(false)
    act(() => editor.setSelection(0, 4))
    await s.click('Edit')
    await s.click('Cut')
    expect(editor.plainText).toBe('UART')
    for (const action of ['Copy', 'Cut']) {
      write.mockClear()
      act(() => editor.setSelection(0, 4))
      await s.click('Edit')
      await s.click(action)
      expect(write).toHaveBeenCalledWith('UART')
      expect(editor.plainText).toBe(action === 'Cut' ? '' : 'UART')
    }
    await s.click('Edit')
    await s.click('Paste')
    expect(editor.plainText).toBe('SPI')
  } finally {
    write.mockRestore()
    read.mockRestore()
    s.close()
  }
})

test('status bar uses the remaining space for hints and toggles Problems', async () => {
  const s = await renderShell()
  try {
    const row = s.screen().split('\n')[29] ?? ''
    expect(row).toStartWith(' ● Ready  ')
    expect(row).toEndWith(' ')
    expect(row).toContain(`${cod.error} 0 ${cod.warning} 0`)
    expect(row).toContain('Send')
    expect(row).toContain('New line')
    await s.click(cod.error)
    expect(s.screen()).toContain('No problems to display.')
    await s.click(cod.warning)
    expect(s.screen()).not.toContain('No problems to display.')
  } finally {
    s.close()
  }
})

function projectManifest(client: ProjectClient) {
  return {
    ...routeManifest,
    root: {
      ...routeManifest.root,
      layout: ({ children }: PropsWithChildren) => (
        <ThemeProvider theme="dark">
          <AppShell client={client}>{children}</AppShell>
        </ThemeProvider>
      ),
    },
  }
}

test('title bar centers the project directory and reveals its full path', async () => {
  const path = '/home/user/projects/my-chip'
  await using project = await openTestProject()
  const { client } = project
  const manifest = projectRoutes({
    ...client,
    project: { ...client.project, info: { ...client.project.info, path } },
  })
  for (const [width, expected] of [
    [120, path],
    [100, '…/projects/my-chip'],
    [88, 'my-chip'],
    [80, ''],
  ] as const) {
    const s = await renderShell(manifest, width)
    try {
      await act(async () => {
        await s.ui.renderOnce()
      })
      const row = s.screen().split('\n')[0] ?? ''
      const middle = row.slice(
        row.indexOf('Help') + 4,
        row.indexOf(md.file_cog_outline),
      )
      expect(middle.trim()).toBe(expected)
      if (expected)
        expect(
          Math.abs(middle.trimStart().length - middle.trimEnd().length),
        ).toBeLessThanOrEqual(1)
      expect(row).toContain('Default')
      expect(row).toEndWith('$0.00 ')
      expect(s.screen().split('\n')[29]).not.toContain('my-chip')
      if (width !== 100) continue
      const x = Bun.stringWidth(row.slice(0, row.indexOf('my-chip')))
      await act(async () => {
        await s.ui.mockMouse.moveTo(x + 1, 0)
      })
      await act(async () => {
        await Bun.sleep(400)
      })
      await act(async () => {
        await s.ui.renderOnce()
      })
      expect(s.screen()).toContain(path)
    } finally {
      s.close()
    }
  }
})

test('the active overlay owns hints and dismissing it restores the menu trigger', async () => {
  const s = await renderShell()
  const status = () => s.screen().split('\n')[29] ?? ''
  try {
    await s.key('F10')
    const trigger = status()
    expect(trigger).toContain(md.arrow_left_right)
    await s.key('RETURN')
    expect(status()).toContain(md.arrow_up_down)
    expect(status()).not.toContain(md.arrow_left_right)
    await s.key('ESCAPE')
    expect(status()).toBe(trigger)
    await s.key('p', true)
    expect(status()).toContain('Command Palette')
    expect(status()).toContain(md.arrow_up_down)
    await s.key('F1')
    expect(s.screen()).toContain('Version')
    expect(s.screen()).not.toContain('Search commands')
    await s.key('F7')
    expect(s.screen()).toContain('Version')
    expect(status()).toContain('About')
    expect(status()).toContain(md.keyboard_esc)
    await s.key('ESCAPE')
    expect(status()).toBe(trigger)
  } finally {
    s.close()
  }
})

test('palette F7 returns to the Home prompt without opening a sidebar', async () => {
  const s = await renderShell()
  try {
    await s.key('F10')
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await s.key('p', true)
    await s.key('F7')
    expect(s.screen()).not.toContain('Search commands')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await s.key('p', true)
    await s.key('F7')
    expect(s.screen()).not.toContain('Search commands')
    expect(s.screen()).toContain('Home › Assistant')
  } finally {
    s.close()
  }
})

test('narrow menus keep the active breadcrumb and first complete key hint', async () => {
  const s = await renderShell(routeManifest, 49)
  try {
    await s.key('F10')
    await s.key('RETURN')
    const row = s.screen().split('\n')[29] ?? ''
    expect(row).toContain('… › File')
    expect(row).toContain(md.arrow_up_down)
    expect(row).toContain(' Item')
    expect(row).not.toContain(md.keyboard_esc)
  } finally {
    s.close()
  }
})

test('palette scrolls the last command to the final content row without moving search', async () => {
  for (const height of [30, 14]) {
    const s = await renderShell(routeManifest, 92, height)
    try {
      await s.key('p', true)
      await s.key('ARROW_UP')
      const rows = s.screen().split('\n')
      const top = height === 30 ? 6 : 0
      expect(rows[top + 1]).toContain('Search commands')
      expect(rows[height - top - 2]).toContain('Quit')
    } finally {
      s.close()
    }
  }
})

test('title bar selectors keep stable focus names before and after their popups', async () => {
  const s = await renderShell()
  const status = () => s.screen().split('\n')[29] ?? ''
  try {
    await s.key('F10')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › CWD')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › Mode')
    await s.key('RETURN')
    await s.key('ARROW_DOWN')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    expect(s.screen().split('\n')[0]).toContain('Auto')
    expect(status()).toContain('Titlebar › Mode')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › Flow')
    await s.key('RETURN')
    expect(s.screen()).toContain('Manage Flows')
    expect(status()).toContain('Titlebar › Flow')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Manage Flows')
    expect(status()).toContain('Titlebar › Flow')
  } finally {
    s.close()
  }
})

test('Cost shows both zero balances and labels them on separate tooltip lines', async () => {
  const s = await renderShell()
  try {
    await s.waitFor(
      (screen) =>
        screen
          .split('\n')[0]
          ?.endsWith(`${md.clock_outline} $0.00  ${cod.folder} $0.00 `) ??
        false,
    )
    await act(async () => {
      await s.ui.mockMouse.moveTo(89, 0)
    })
    await act(async () => {
      await Bun.sleep(400)
    })
    await act(async () => {
      await s.ui.renderOnce()
    })
    const rows = s.screen().split('\n')
    const session = rows.findIndex((row) => row.includes('Session $0.00'))
    expect(session).toBeGreaterThan(0)
    expect(rows[session + 1]).toContain('Project $0.00')
  } finally {
    s.close()
  }
})

test('Cost keeps single USD charges and estimates readable across title widths', async () => {
  await using project = await openTestProject()
  const attempt = {
    id: 'single-usd-attempt',
    requestId: 'single-usd-request',
    sessionId: project.client.project.session.id,
    dispatchedAt: '2026-12-01T00:00:00.000Z',
    owner: 'assistant',
    connectionId: 'gateway',
    modelId: 'fixture/assistant',
    tokens: {},
  } as const
  const estimate: CallCost = {
    kind: 'estimated',
    amount: 0.018,
    basis: 'subscription_api',
    source: 'fixture API rates',
    rates: { currency: 'USD', input: 1, output: 4 },
  }
  const reported = (amount: number): CallCost => ({
    kind: 'reported',
    charge: { amount, currency: 'USD' },
  })
  for (const [cost, narrow, wide] of [
    [estimate, '~$0.018', '~USD 0.018'],
    [reported(0.018), '$0.018', 'USD 0.018'],
    [reported(12.34), '$12.34', 'USD 12.34'],
    [reported(1.25), '$1.25', 'USD 1.25'],
  ] as const) {
    project.state.usage.put({ ...attempt, cost })
    const s = await renderShell(projectManifest(project.client), 100, 22)
    try {
      const right = `${md.file_cog_outline} Default   ${cod.type_hierarchy} Flow`
      const wideCost = `${md.clock_outline} ${wide}  ${cod.folder} ${wide} `
      await s.waitFor((frame) => !!frame.split('\n')[0]?.endsWith(wideCost))
      expect(s.screen().split('\n')[0]).toContain(right)
      const widths = cost.kind === 'estimated' ? [74, 80, 83, 84, 89] : [74]
      for (const width of widths) {
        await act(async () => s.ui.resize(width, 22))
        await s.frame()
        const amount = width === 89 ? wide : narrow
        const expected =
          width >= 83
            ? `${md.clock_outline} ${amount}  ${cod.folder} ${amount} `
            : `${md.clock_outline}${amount} ${cod.folder}${amount} `
        await s.waitFor((frame) => !!frame.split('\n')[0]?.endsWith(expected))
        const title = s.screen().split('\n')[0] ?? ''
        if (width === 74)
          expect(title).toStartWith(' Q3Studio  File Edit View Help ')
        expect(title).toContain(right)
      }
    } finally {
      await s.close()
    }
  }
})

test('Cost reattaches to shared usage and loads scoped detail only when opened', async () => {
  await using project = await openTestProject()
  const sessionId = project.client.project.session.id
  const base = {
    sessionId,
    requestId: 'cost-fixture',
    dispatchedAt: '2026-12-01T00:00:00.000Z',
    tokens: { input: 10_000, output: 2_000 },
  }
  const step = {
    ...base,
    owner: 'step',
    flow: { id: 'chip', source: { kind: 'project' } },
    stepId: 'dv.sim',
    executionId: 'exec',
    stepRunId: 'run',
    taskInvocationId: 'invoke',
    connectionId: 'subscription',
    modelId: 'fixture/simulator',
  } as const
  const attempts: UsageCall[] = [
    {
      ...base,
      id: 'assistant',
      owner: 'assistant',
      connectionId: 'gateway',
      modelId: 'fixture/assistant',
      cost: { kind: 'reported', charge: { amount: 1.25, currency: 'EUR' } },
    },
    {
      ...step,
      id: 'subscription',
      cost: {
        kind: 'estimated',
        amount: 0.018,
        basis: 'subscription_api',
        source: 'fixture API rates',
        rates: { currency: 'USD', input: 1, output: 4 },
      },
    },
    { ...step, id: 'unknown', cost: { kind: 'unknown' } },
    {
      ...step,
      id: 'historical',
      sessionId: 'previous-session',
      flow: { id: 'chip', source: { kind: 'site', siteId: 'lab' } },
      cost: { kind: 'reported', charge: { amount: 3.5, currency: 'EUR' } },
    },
  ]
  for (const call of attempts) project.state.usage.put(call)
  const initialDetail = spyOn(project.client.usage, 'getBreakdown')
  const attached = await renderShell(projectManifest(project.client), 130, 42)
  try {
    await attached.waitFor((frame) => {
      const title = frame.split('\n')[0]
      return !!title?.includes('EUR 1.25 +1?') && title.includes('EUR 4.75 +1?')
    })
    expect(initialDetail).not.toHaveBeenCalled()
  } finally {
    await attached.close()
    await project.client.close()
  }

  const manager = await project.connect()
  const client = await project.connect()
  expect(client.project.session.id).toBe(sessionId)
  expect(client.info.access).toBe('read_only')
  const overview = await client.usage.getSummary()
  const projectBefore = await client.usage.getBreakdown('project')
  const obsolete = Promise.withResolvers<UsageBreakdown[]>()
  const sample = Promise.withResolvers<UsageBreakdown[]>()
  const trailing = Promise.withResolvers<UsageBreakdown[]>()
  let obsoleteSignal: AbortSignal | undefined
  let sampleSignal: AbortSignal | undefined
  const detail = mock(client.usage.getBreakdown)
    .mockImplementationOnce((_scope, options) => {
      obsoleteSignal = options?.signal
      return obsolete.promise
    })
    .mockRejectedValueOnce(Error('Temporary usage read failure'))
    .mockImplementationOnce(client.usage.getBreakdown)
    .mockImplementationOnce((_scope, options) => {
      sampleSignal = options?.signal
      return sample.promise
    })
    .mockImplementationOnce(() => trailing.promise)
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  let revision = (await client.getSnapshot()).revision
  const samples = (count: number) =>
    act(async () => {
      for (let i = 0; i < count; i++) {
        revision++
        for (const listener of listeners)
          listener({
            type: 'project.changed',
            revision,
            areas: ['execution', 'usage'],
          })
      }
    })
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        listeners.add(listener)
        const stop = client.subscribe(listener)
        return () => {
          listeners.delete(listener)
          stop()
        }
      },
      usage: { ...client.usage, getBreakdown: detail },
    }),
    130,
    42,
  )
  try {
    await s.waitFor('EUR 1.25 +1?')
    await s.click('Dismiss')
    expect(detail).not.toHaveBeenCalled()
    await s.click('EUR 1.25')
    await s.waitFor('Loading cost breakdown…')
    expect(detail.mock.calls.map(([scope]) => scope)).toEqual(['session'])
    await s.key('ESCAPE')
    await s.waitFor('Titlebar › Cost')
    const control = s.ui.renderer.currentFocusedRenderable
    expect(obsoleteSignal?.aborted).toBe(true)

    await s.key('F8')
    await s.waitFor('Cost breakdown unavailable.')
    await s.click('Retry')
    await s.waitFor('fixture/simulator')
    await act(async () => {
      obsolete.resolve([
        {
          owner: 'step',
          flow: step.flow,
          stepId: 'obsolete.step',
          totals: overview.session,
          models: [],
        },
      ])
    })
    await s.frame()
    const session = s.screen()
    expect(session).toContain('Session total')
    expect(session).toContain('Project total')
    expect(session).toContain('USD 0.018')
    expect(session).toContain('subscription estimates at API rates')
    expect(session).toContain('1 call with unknown cost')
    expect(session).toContain('gateway / fixture/assistant')
    expect(session).toContain('dv.sim · chip (project)')
    expect(session).not.toContain('obsolete.step')
    expect(session).not.toContain('dv.sim · chip (site: lab)')
    const charts = ['USD cost chart', 'EUR cost chart']
    const seen = new Set<string>()
    for (let i = 0; i <= 12; i++) {
      const frame = s.screen()
      for (const chart of charts) if (frame.includes(chart)) seen.add(chart)
      if (seen.size === charts.length || i === 12) break
      await act(async () => {
        await s.ui.mockMouse.scroll(65, 22, 'down')
      })
      await s.frame()
    }
    expect([...seen].sort()).toEqual([...charts].sort())
    await s.click('Project', 1, 3)
    await s.waitFor('Loading cost breakdown…')
    project.state.usage.put({
      ...base,
      id: 'late-charge',
      owner: 'assistant',
      connectionId: 'gateway',
      modelId: 'fixture/late',
      cost: { kind: 'reported', charge: { amount: 1, currency: 'EUR' } },
    })
    await samples(24)
    await s.waitFor('EUR 2.25 +1?')
    expect(detail).toHaveBeenCalledTimes(4)
    expect(sampleSignal?.aborted).toBe(false)
    await act(async () => sample.resolve(projectBefore))
    await s.waitFor('dv.sim · chip (site: lab)')
    expect(s.screen()).not.toContain('gateway / fixture/late')
    expect(detail.mock.calls.map(([scope]) => scope)).toEqual([
      'session',
      'session',
      'session',
      'project',
      'project',
    ])
    const projectAfter = await client.usage.getBreakdown('project')
    await act(async () => trailing.resolve(projectAfter))
    await s.waitFor('gateway / fixture/late')
    await act(async () => s.ui.resize(74, 22))
    await s.frame()
    expect(s.screen()).toContain('Cost')
    expect(s.screen()).toContain('Session total')
    expect(s.screen()).toContain('Close')
    await s.key('ESCAPE')
    await s.waitFor('Titlebar › Cost')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(control)
    expect(s.screen()).not.toContain('Session total')
    const narrowTitle = s.screen().split('\n')[0] ?? ''
    expect(narrowTitle).toContain(
      `${md.file_cog_outline} Default   ${cod.type_hierarchy} Flow`,
    )
    expect(narrowTitle).toEndWith(
      `${md.clock_outline}~2ccy? ${cod.folder}~2ccy? `,
    )

    await samples(1)
    await s.frame()
    expect(detail).toHaveBeenCalledTimes(5)
  } finally {
    obsolete.resolve([])
    sample.resolve([])
    trailing.resolve([])
    await s.close()
    await client.close()
    await manager.close()
  }
})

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
    const row = sidebar.screenY + 4
    const left = lines[row]?.indexOf('uart')
    expect(left).toBe(sidebar.width - 6)
    expect(lines[row + 1]?.indexOf('a')).toBe(left)
    expect(lines[row + 2]?.slice(0, sidebar.width).trim()).toBe('')
    expect(lines[row + 3]).toStartWith(' Ready now')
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
    expect(queued).toBeGreaterThan(0)
    expect(rows[queued]?.indexOf('Queued')).toBe(width - 7)
    expect(rows[queued - 1]?.indexOf('b')).toBe(width - 3)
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
    expect(first).toBeGreaterThan(0)
    expect(last).toBeGreaterThan(first)
    const wrapped = rows.slice(first, last + 1)
    expect(wrapped.map((row) => row.trim()).join(' ')).toBe(message)
    const left = width - 1 - Math.round((width - 2) * 0.85) + 1
    for (const row of wrapped) expect(row.search(/\S/)).toBe(left)
    expect(rows[first - 1]?.trim()).toMatch(/^\u2500+$/)
    expect(rows[last + 1]?.trim()).toBe('')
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

test('Home handles /model and /new locally without submitting a model request', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  c.connections.listModels = fixtureModelCatalog(c)
  const first = await c.assistant.getSession()
  await c.assistant.saveDraft('/model')
  const s = await renderShell(projectManifest(c), 110, 32)
  try {
    await s.waitFor('/model')
    await s.key('RETURN')
    await s.waitFor('Search connections or models')
    await s.click('demo-chat')
    await s.waitFor('Search connections or models', false)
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
  try {
    await s.waitFor('**UART**')
    await s.key('RETURN')
    const reply = await stream.next()
    await act(async () =>
      reply.push(
        '## Report\n\n**Check**\n\n| Port | Rate |\n|---|---|\n| TX | 9600 |\n\n~~~verilog\nwire tx;\n~~~\n\n~~~mermaid\nflowchart LR\n A[Host] --> B[UART]\n',
      ),
    )
    await s.waitFor('flowchart LR')
    expect(s.screen()).toContain('**UART**')
    expect(s.screen()).toContain('Report')
    expect(s.screen()).not.toContain('## Report')
    expect(s.screen()).not.toContain('**Check**')
    expect(s.screen()).toContain('TX \u2502 9600')
    expect(s.screen()).toContain('wire tx;')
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

test('Flow execution switches tabs and reopens either panel from View', async () => {
  const s = await renderShell(routeManifest, 80, 24)
  const panel = (id: string) => s.ui.renderer.root.findDescendantById(id)
  async function headerClick(id: string, label: string) {
    const box = panel(id)
    if (!box) throw new Error(`Missing ${id}`)
    const row = s.screen().split('\n')[box.screenY] ?? ''
    const start = row.indexOf(label)
    expect(start).toBeGreaterThanOrEqual(0)
    const x = Bun.stringWidth(row.slice(0, start))
    await act(async () => {
      await s.ui.mockMouse.click(x, box.screenY)
    })
    await s.frame()
  }
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.waitFor('No flow selected.')
    expect(s.screen()).toContain('No flow selected.')
    expect(s.screen()).toContain('Select a step to inspect.')
    expect(s.screen()).toContain('No activities yet.')
    expect(s.screen()).not.toContain('Ask Assistant…')
    const initialWidth = panel('SidePanel')?.width ?? 0
    await act(async () => {
      await s.ui.mockMouse.click(initialWidth, 8)
    })
    await s.key('ARROW_RIGHT')
    expect(panel('SidePanel')?.width).toBe(initialWidth + 1)
    await headerClick('SidePanel', 'Assistant')
    expect(s.screen()).toContain('Ask Assistant…')
    await headerClick('SidePanel', 'Flow Tree')
    expect(s.screen()).toContain('No flow selected.')
    await headerClick('BottomPanel', 'Problems')
    expect(s.screen()).toContain('No problems to display.')
    await headerClick('BottomPanel', 'Activities')
    expect(s.screen()).toContain('No activities yet.')
    await s.click(cod.warning)
    expect(s.screen()).toContain('No problems to display.')
    await s.click(cod.error)
    expect(panel('BottomPanel')).toBeUndefined()
    await s.click('View')
    await s.click('Activities')
    expect(s.screen()).toContain('No activities yet.')
    await headerClick('BottomPanel', cod.close)
    expect(panel('BottomPanel')).toBeUndefined()
    await s.click('View')
    await s.click('Problems')
    expect(s.screen()).toContain('No problems to display.')
    await headerClick('SidePanel', cod.close)
    expect(panel('SidePanel')).toBeUndefined()
    await s.click('View')
    await s.click('Flow Tree')
    expect(panel('SidePanel')?.width).toBe(initialWidth + 1)
    expect(s.screen()).toContain('No flow selected.')
    expect(s.screen()).toContain('No problems to display.')
  } finally {
    s.close()
  }
})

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

test('Home resizes Problems and remembers the split after closing the panel', async () => {
  const s = await renderShell()
  try {
    await s.click(cod.error)
    const header = () =>
      s
        .screen()
        .split('\n')
        .findIndex(
          (line) => line.includes('Problems') && line.includes(cod.close),
        )
    const start = header()
    expect(s.screen().split('\n')[start]).toStartWith('  Problems')
    expect(s.screen().split('\n')[start]).toEndWith(`${cod.close}  `)
    expect(start).toBeGreaterThan(16)
    expect(start).toBeLessThan(23)
    await act(async () => {
      await s.ui.mockMouse.click(40, start - 1)
    })
    await s.key('ARROW_UP')
    const moved = header()
    expect(moved).toBe(start - 1)
    await act(async () => {
      await s.ui.mockMouse.click(89, moved)
    })
    await s.frame()
    expect(header()).toBe(-1)
    await s.click(cod.warning)
    expect(header()).toBe(moved)
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
  } finally {
    s.close()
  }
})

test('compact Home preserves a draft across navigation and shows reported problems', async () => {
  await using project = await openTestProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 65, 24)
  try {
    await act(async () => {
      await client.assistant.getSession()
    })
    expect(s.screen()).toContain('Q3 Studio VLSIT')
    await s.key('x')
    await s.click('Edit')
    await s.click('Settings')
    await s.key('p', true)
    await s.key('RETURN')
    await s.frame()
    expect(s.store.getState().pathname).toBe('/')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('x')
    await act(async () => {
      const source = { kind: 'project' } as const
      for (let i = 1; i <= 10; i++) {
        await client.workflow.createDefinition({
          key: { source, kind: 'step', id: `synth-${i}` },
          content: definition(
            `display_name: Synth ${i}\ntasks:\n  - run: {type: tool, tool: synth-${i}}`,
          ),
        })
      }
      await client.workflow.createDefinition({
        key: { source, kind: 'stage', id: 'impl' },
        content: definition(
          `steps: [${Array.from({ length: 10 }, (_, i) => `synth-${i + 1}`).join(', ')}]`,
        ),
      })
      await client.workflow.createDefinition({
        key: { source, kind: 'flow', id: 'chip' },
        content: definition('stages: [impl]'),
      })
      await client.workflow.selectFlow({ source, id: 'chip' })
    })
    await s.waitFor(`${cod.error} 11`)
    await s.click(cod.error)
    await s.waitFor('synth-1')
    await act(async () => {
      for (let i = 0; i < 12; i++) await s.ui.mockMouse.scroll(12, 19, 'down')
    })
    await s.frame()
    expect(s.screen()).toContain('synth-9')
  } finally {
    s.close()
    await client.close()
  }
})

test('File Quit closes the renderer', async () => {
  const s = await renderShell()
  try {
    await s.click('File')
    expect(
      s
        .screen()
        .split('\n')
        .find((line) => line.includes('Quit')),
    ).toContain(`${md.apple_keyboard_control}C`)
    await s.click('Quit')
    expect(s.ui.renderer.isDestroyed).toBe(true)
  } finally {
    if (!s.ui.renderer.isDestroyed) s.close()
  }
})

test.skipIf(process.platform !== 'linux')(
  'File Quit keeps session settings and cost, while End Session resets only session state',
  async () => {
    let dispatches = 0
    const charge = { amount: 1.25, currency: 'USD' }
    await using project = await openTestProject({
      restartAfterEnd: true,
      send: async () => {
        if (++dispatches !== 1) throw Error('Unexpected offline dispatch')
        return {
          text: '# UART review\nFixture result.',
          tokens: { input: 30, output: 8 },
          charge,
        }
      },
    })
    const firstClient = project.client
    const oldSocket = project.socket
    const { session, info } = firstClient.project
    const loops = ['execution', 'max_step_loops'] as const
    const parallel = ['execution', 'max_parallel_worktrees'] as const
    const findField = (
      view: Awaited<ReturnType<ProjectClient['settings']['get']>>,
      [, name]: typeof loops | typeof parallel,
    ) =>
      view.fields.find(
        (field) => field.path[0] === 'execution' && field.path[1] === name,
      )
    const defaults = findField(
      await firstClient.settings.get('session'),
      parallel,
    )
    expect(defaults?.effective?.source).toBe('defaults')

    for (const [layer, value] of [
      ['project', 7],
      ['session', 3],
    ] as const) {
      await firstClient.settings.apply({
        layer,
        revision: (await firstClient.settings.get(layer)).revision,
        edits: [{ op: 'set', path: [...loops], value }],
      })
    }
    await firstClient.settings.apply({
      layer: 'user',
      revision: (await firstClient.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { uart: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
      ],
    })
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        {
          cwd: project.root,
          env: {
            PATH: process.env.PATH,
            HOME: project.home,
            GIT_CONFIG_NOSYSTEM: '1',
          },
        },
      )
    git('init', '-qb', 'main')
    git('commit', '--allow-empty', '-qm', 'Base')
    const flow = { id: 'uart-session', source: { kind: 'project' } } as const
    for (const [kind, id, body, prompt] of [
      [
        'step',
        'lint',
        `gate: manual
model: demo/uart
outputs: {report: {paths: [report.md]}}
tasks:
  - report:
      type: llm
      output_format: markdown
      write:
        - report: {from: response}
pass:
  - {kind: exists, artifact: report}`,
        '<!-- report -->\nReport the fixture UART lint result.\n<!-- /report -->\n',
      ],
      [
        'stage',
        'review',
        'steps: [lint]',
        '<!-- SYSTEM PROMPT -->\nCheck the UART design.\n<!-- /SYSTEM PROMPT -->\n',
      ],
      ['flow', flow.id, 'stages: [review]', ''],
    ] as const) {
      await firstClient.workflow.createDefinition({
        key: { kind, id, source: flow.source },
        content: definition(body) + prompt,
      })
    }
    await firstClient.workflow.selectFlow(flow)
    const preview = await firstClient.execution.preview({ flow })
    const started = await firstClient.execution.execute({
      previewId: preview.id,
    })
    expect(started.outcome).toBe('started')
    const { executionId } = started

    async function observe<T>(
      description: string,
      read: (signal: AbortSignal) => T | undefined | Promise<T | undefined>,
    ) {
      const signal = AbortSignal.timeout(8000)
      while (!signal.aborted) {
        const value = await read(signal)
        if (value !== undefined) return value
        await Bun.sleep(25)
      }
      throw Error(`Timed out waiting for ${description}`)
    }
    const waiting = await observe(
      'charged STEP at its manual gate',
      async (signal) => {
        const snapshot = await firstClient.getSnapshot({ signal })
        return snapshot.execution?.execution.status === 'waiting' &&
          snapshot.pendingApprovals.some(
            (approval) => approval.gate === 'manual',
          )
          ? snapshot
          : undefined
      },
    )
    expect(waiting.execution?.execution.id).toBe(executionId)
    const originalUsage = await firstClient.usage.getSummary()
    const { items: calls } = await firstClient.usage.listCalls({
      scope: 'session',
    })
    expect(calls).toMatchObject([
      {
        owner: 'step',
        executionId,
        sessionId: session.id,
        cost: { kind: 'reported', charge },
      },
    ])
    expect(originalUsage.session).toEqual(originalUsage.project)

    const mount = (client: ProjectClient) =>
      renderProjectSwitch(
        createProjectSwitch(client, fixtureLauncher({}), finishAssistantDrafts),
        145,
      )
    type Shell = Awaited<ReturnType<typeof mount>>
    const waitForCost = (s: Shell, amount: string) =>
      s.waitFor((frame) =>
        Boolean(
          frame
            .split('\n')[0]
            ?.endsWith(
              `${md.clock_outline} ${amount}  ${cod.folder} USD 1.25 `,
            ),
        ),
      )
    async function checkSetting(s: Shell, inheritedFrom: string) {
      await s.key('p', true)
      await s.waitFor('Search commands')
      for (const key of 'settings') await s.key(key)
      await s.waitFor(/(?:^|[│ \t])Settings[ \t]*(?:│|$)/m)
      await s.key('RETURN')
      await s.waitFor('User / Execution')
      await s.waitFor('Maximum step loops')
      await s.waitFor(inheritedFrom)
    }

    const first = await mount(firstClient)
    try {
      await waitForCost(first, 'USD 1.25')
      await checkSetting(first, 'Overridden by This session · 3')
      await first.click('File')
      await first.click('Quit')
      expect(first.ui.renderer.isDestroyed).toBe(true)
    } finally {
      await first.close()
    }
    expect(firstClient.connectionState).toBe('disconnected')
    await expect(project.reopenAfterEnd()).rejects.toThrow(
      'Reopen requires an observed End Session.',
    )

    const manager = await project.connect()
    const end = spyOn(manager.project, 'endSession')
    const ended: string[] = []
    const unsubscribe = manager.subscribe((event) => {
      if (event.type === 'session.ended') ended.push(event.sessionId)
    })
    try {
      const reopened = await mount(manager)
      try {
        expect(project.socket).toBe(oldSocket)
        expect(manager.info.access).toBe('manager')
        expect(manager.info.id).not.toBe(firstClient.info.id)
        expect(manager.project.session).toEqual(session)
        expect(manager.project.info).toEqual(info)
        expect((await manager.getSnapshot()).execution).toMatchObject({
          execution: { id: executionId, status: 'waiting' },
        })
        expect(
          findField(await manager.settings.get('session'), loops),
        ).toMatchObject({
          value: 3,
          effective: { source: 'session', value: 3 },
        })
        expect(await manager.usage.getSummary()).toEqual(originalUsage)
        expect(
          (await manager.usage.listCalls({ scope: 'session' })).items,
        ).toEqual(calls)
        await waitForCost(reopened, 'USD 1.25')
        await checkSetting(reopened, 'Overridden by This session · 3')

        async function confirmation() {
          await reopened.click('File')
          await reopened.click('End Session')
          await reopened.waitFor('Pause and Exit')
          const frame = reopened.screen().replace(/[\s│]/g, '')
          expect(frame).toContain(`Pauseexecution${executionId}`)
        }
        await confirmation()
        await reopened.click('Cancel')
        await reopened.waitFor('Pause and Exit', false)
        expect(end).not.toHaveBeenCalled()
        expect(ended).toEqual([])
        expect(manager.connectionState).toBe('connected')
        expect(await manager.getSnapshot()).toMatchObject({
          session,
          access: 'manager',
          execution: { execution: { id: executionId, status: 'waiting' } },
        })

        await confirmation()
        await reopened.click('Pause and Exit')
        await reopened.waitFor('Project session ended')
        await observe(
          'old renderer teardown',
          () => reopened.ui.renderer.isDestroyed || undefined,
        )
        expect(end).toHaveBeenCalledTimes(1)
        expect(end).toHaveBeenCalledWith({
          sessionId: session.id,
          pauseExecutionId: executionId,
        })
        expect(ended).toEqual([session.id])
        expect(manager.connectionState).toBe('disconnected')
        await expect(manager.getSnapshot()).rejects.toMatchObject({
          code: 'UNAVAILABLE',
        })
      } finally {
        await reopened.close()
      }
    } finally {
      unsubscribe()
      end.mockRestore()
    }

    const fresh = await project.reopenAfterEnd()
    const last = await mount(fresh)
    try {
      expect(project.socket).not.toBe(oldSocket)
      expect(fresh.project.info).toEqual(info)
      expect(fresh.project.session.id).not.toBe(session.id)
      expect(fresh.info.access).toBe('manager')
      // Dropping the override can make the paused execution stale on reopening.
      const previousExecution = await fresh.execution.getState(executionId)
      expect(['paused', 'stale']).toContain(previousExecution.execution.status)
      const settings = await fresh.settings.get('session')
      const field = findField(settings, loops)
      expect(field?.value).toBeUndefined()
      expect(field?.effective).toEqual({ source: 'project', value: 7 })
      expect(findField(settings, parallel)).toEqual(defaults)
      expect(await fresh.usage.getSummary()).toEqual({
        session: { byCurrency: [], unknownCalls: 0 },
        project: originalUsage.project,
      })
      expect((await fresh.usage.listCalls({ scope: 'session' })).items).toEqual(
        [],
      )
      expect((await fresh.usage.listCalls({ scope: 'project' })).items).toEqual(
        calls,
      )
      await waitForCost(last, '$0.00')
      await checkSetting(last, 'Overridden by Project · 7')
      expect(last.screen()).not.toContain('Overridden by This session')
      expect(dispatches).toBe(1)
    } finally {
      await last.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Group Chat authorizes an execution budget increase only from its current blocking ticket',
  async () => {
    let calls = 0
    const project = await setup(
      '/bin/true',
      '    cwd: .\nexecution:\n  llm_budget: {amount: 2, currency: USD}\n',
      `---
schema_version: 1
version: "1.0.0"
description: Budgeted review
gate: manual
model: team/vendor/model
tasks:
  - inspect: {type: llm, output_format: text}
  - check: {type: llm, output_format: text}
  - finish: {type: llm, output_format: text}
---
<!-- inspect -->
Inspect.
<!-- /inspect -->
<!-- check -->
Check.
<!-- /check -->
<!-- finish -->
Finish.
<!-- /finish -->
`,
      false,
      '',
      async () => {
        calls++
        return {
          text: 'Reviewed.',
          tokens: {},
          ...(calls === 2 ? { charge: { amount: 3, currency: 'USD' } } : {}),
        }
      },
    )
    const { c, observer } = project
    try {
      const home = join(project.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      const executionId = await project.start()
      await until(
        () =>
          project.state.executions.get(executionId).state.execution.status ===
          'waiting',
      )
      const scope = { owner: 'execution', executionId } as const
      const initial = await c.usage.getBudget(scope)
      if (initial?.owner !== 'execution' || !initial.held)
        throw Error('Expected a held execution.')
      const { ticketId } = initial
      expect(initial).toMatchObject({ spent: 3, incomplete: true })
      const chooseTicket = async (
        shell: Awaited<ReturnType<typeof renderShell>>,
      ) => {
        await shell.click('View')
        await shell.click('Group Chat')
        await shell.click('Execution budget reached')
        await shell.waitFor('Recorded spend: 3 USD')
      }

      const viewer = await renderShell(projectManifest(observer), 105, 28)
      try {
        await chooseTicket(viewer)
        await viewer.waitFor('Read only')
        expect(viewer.screen()).not.toMatch(/Increase Budget|Decide Later/)
      } finally {
        await viewer.close()
      }

      const releasing = Promise.withResolvers<void>()
      const writes = mock<typeof c.usage.increaseBudget>(async (request) => {
        if (request.newLimit === 4) await releasing.promise
        return c.usage.increaseBudget(request)
      })
      const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
      const s = await renderShell(
        projectManifest({
          ...c,
          usage: { ...c.usage, increaseBudget: writes },
          subscribe(listener) {
            listeners.add(listener)
            const remove = c.subscribe(listener)
            return () => {
              listeners.delete(listener)
              remove()
            }
          },
        }),
        94,
        25,
      )
      const control = (id: string) => s.ui.renderer.root.findDescendantById(id)
      const clickControl = async (id: string) => {
        await s.waitFor(() => (control(id)?.width ?? 0) > 0)
        const node = control(id)
        if (!node) throw Error(`Missing ${id}.`)
        await act(async () =>
          s.ui.mockMouse.click(node.screenX + 1, node.screenY),
        )
        await s.frame()
      }
      const open = async () => {
        await clickControl('open-execution-budget')
        await s.waitFor('New total limit (USD)')
      }
      const enter = async (value: string) => {
        await clickControl('execution-budget-total')
        expect(s.ui.renderer.currentFocusedEditor?.id).toBe(
          'execution-budget-total',
        )
        for (const char of value) await s.key(char)
      }
      const connection = async (state: 'connected' | 'reconnecting') => {
        await act(async () => {
          for (const listener of listeners)
            listener({ type: 'connection.changed', state })
        })
      }
      const request = (revision: string, newLimit: number) => ({
        executionId,
        ticketId,
        revision,
        newLimit,
      })
      try {
        await chooseTicket(s)
        await s.waitFor('Current limit: 2 USD')
        await s.waitFor('Recorded spend is incomplete.')
        expect(control('ticket-composer')).toBeUndefined()
        await open()
        await act(async () => s.ui.resize(64, 22))
        await s.frame()
        expect(s.screen()).toContain('New total limit (USD)')
        await s.waitFor((screen) =>
          screen
            .split('\n')
            .some(
              (row) =>
                row.includes('Decide Later') && row.includes('Increase Budget'),
            ),
        )
        await enter('2')
        await s.waitFor('Enter a higher total budget.')
        await clickControl('submit-execution-budget')
        expect(writes).not.toHaveBeenCalled()
        await clickControl('defer-execution-budget')
        await s.waitFor('New total limit (USD)', false)
        expect(await c.usage.getBudget(scope)).toEqual(initial)

        await open()
        await s.key('ESCAPE')
        await s.waitFor('New total limit (USD)', false)
        expect(s.ui.renderer.currentFocusedRenderable?.id).toBe(
          'open-execution-budget',
        )
        await act(async () => s.ui.resize(94, 25))
        await s.frame()
        await open()
        await enter('3')
        await s.key('RETURN')
        expect(writes).not.toHaveBeenCalled()
        await connection('reconnecting')
        await s.waitFor('New total limit (USD)', false)
        expect(writes).not.toHaveBeenCalled()
        await connection('connected')
        await open()
        await enter('3')

        // A real update while the form is open must not silently replace its revision.
        const concurrent = await c.usage.increaseBudget(
          request(initial.revision, 2.5),
        )
        expect(concurrent.held).toBe(true)
        await clickControl('submit-execution-budget')
        await s.waitFor('Execution budget changed.')
        expect(writes.mock.calls).toEqual([[request(initial.revision, 3)]])
        expect(await c.usage.getBudget(scope)).toEqual(concurrent)
        await clickControl('defer-execution-budget')
        await s.waitFor('Current limit: 2.5 USD')

        await open()
        await enter('3')
        await clickControl('submit-execution-budget')
        await s.waitFor('New total limit (USD)', false)
        await s.waitFor('Current limit: 3 USD')
        const equal = await c.usage.getBudget(scope)
        expect(equal).toMatchObject({ held: true, ticketId })
        expect((await c.tickets.getTicket(ticketId)).status).toBe('open')
        expect(calls).toBe(2)
        if (!equal) throw Error('Expected a revised budget.')

        await open()
        await enter('4')
        await clickControl('submit-execution-budget')
        await clickControl('submit-execution-budget')
        expect(writes).toHaveBeenCalledTimes(3)
        releasing.resolve()
        await s.waitFor(() => !!control('open-execution-budget'), false)
        expect(writes.mock.calls).toEqual([
          [request(initial.revision, 3)],
          [request(concurrent.revision, 3)],
          [request(equal.revision, 4)],
        ])
        expect(await c.usage.getBudget(scope)).toMatchObject({
          held: false,
          limit: { amount: 4, currency: 'USD' },
        })
        expect((await c.tickets.getTicket(ticketId)).status).toBe('done')
      } finally {
        releasing.resolve()
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'Status bar keeps the selected flow history across workbenches and reopening',
  async () => {
    const project = await setup('/bin/true', '    cwd: .\n')
    const client = project.c
    try {
      await project.trust()
      const id = await project.start()
      await until(
        () =>
          project.state.executions.get(id).state.execution.status === 'waiting',
      )
      const [run] = project.state.executions.get(id).runs
      if (!run) throw Error('No run to approve')
      const result = await client.review.getResult({ stepRunId: run.id })
      await client.review.approve(result.ref)
      await until(
        () =>
          project.state.executions.get(id).state.execution.status ===
          'completed',
      )
      const other = { source: { kind: 'project' }, id: 'other' } as const
      await client.workflow.createDefinition({
        key: { ...other, kind: 'flow' },
        content: definition('stages: [chip]'),
      })
      const manifest = projectRoutes(client)
      const s = await renderShell(manifest)
      try {
        await s.waitFor('Completed 1/1')
        await s.click('View')
        await s.click('Flow Manager')
        expect(s.screen().split('\n')[29]).toContain('Completed 1/1')
        await act(async () => {
          await client.workflow.selectFlow(other)
        })
        await s.waitFor('● Ready')
        await act(async () => {
          await client.workflow.selectFlow(chipFlow)
        })
        await s.waitFor('Completed 1/1')
      } finally {
        s.close()
      }
      const reopened = await renderShell(manifest)
      try {
        await reopened.waitFor('Completed 1/1')
      } finally {
        reopened.close()
      }
    } finally {
      await project.close()
    }
  },
)

test('Status bar only shows history for the selected flow source while lookups settle', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const initial = await client.getSnapshot()
  const execution = initial.execution
  if (!initial.selectedFlow || !execution) throw Error('Missing UART execution')
  await client.execution.pause(execution.execution.id)
  const projectFlow = initial.selectedFlow.flow.key
  const userFlow = { id: projectFlow.id, source: { kind: 'user' } } as const
  await client.workflow.createDefinition({
    key: { ...userFlow, kind: 'flow' },
    content: definition('stages: [checks]').replace(
      '---\n',
      '---\ndisplay_name: Local UART\n',
    ),
  })
  const projectRun: ExecutionSummary = {
    ...execution.execution,
    status: 'completed',
    finishedAt: initial.session.startedAt,
    progress: {
      ...execution.execution.progress,
      completed: 7,
      pending: 0,
      waiting: 0,
    },
  }
  const userRun: ExecutionSummary = {
    ...projectRun,
    id: 'fixture-local-execution',
    flow: userFlow,
    mode: 'manual',
    scope: { type: 'to', to: 'checks.syntax' },
    status: 'failed',
    reason: 'Fixture step failed.',
    progress: {
      ...projectRun.progress,
      total: 3,
      completed: 1,
      failed: 1,
      skipped: 1,
    },
  }
  type History = Awaited<
    ReturnType<ProjectClient['execution']['listExecutions']>
  >
  const history = () => Promise.withResolvers<History>()
  const initialRead = Promise.withResolvers<void>()
  let next = history()
  const list = mock(() => next.promise)
  const uiClient: ProjectClient = {
    ...client,
    async getSnapshot(options) {
      await initialRead.promise
      const snapshot = await client.getSnapshot(options)
      return { ...snapshot, execution: { ...execution, execution: projectRun } }
    },
    execution: { ...client.execution, listExecutions: list },
  }
  const s = await renderShell(projectRoutes(uiClient), 120, 32)
  const bar = () => s.screen().split('\n')[31]
  async function select(flow: FlowKey) {
    await act(async () => {
      await client.workflow.selectFlow(flow)
    })
  }
  async function loadLocal() {
    await select(userFlow)
    await s.waitFor(/^ Q3Studio .*Local UART/)
    await s.waitFor(/^ ● Loading…/m)
    expect(bar()).toContain('Loading…')
    expect(bar()).not.toContain('Completed')
    expect(bar()).not.toContain('Ready')
    expect(s.screen()).not.toMatch(/Status +Completed/)
    expect(list).toHaveBeenLastCalledWith({
      flow: expect.objectContaining(userFlow),
      limit: 1,
    })
  }
  try {
    expect(bar()).toContain('Loading…')
    expect(bar()).not.toContain('Ready')
    await act(async () => initialRead.resolve())
    await s.waitFor('Completed 7/7')
    await act(async () => {
      await s.ui.mockMouse.moveTo(4, 31)
    })
    await s.waitFor(/Status +Completed/)
    for (const outcome of ['success', 'failure'] as const) {
      const obsolete = next
      await loadLocal()
      await select(projectFlow)
      await s.waitFor('Completed 7/7')
      await act(async () => {
        if (outcome === 'success') obsolete.resolve({ items: [userRun] })
        else obsolete.reject(Error('Obsolete history failure'))
      })
      await s.frame()
      expect(bar()).toContain('Completed 7/7')
      next = history()
    }
    await loadLocal()
    await act(async () => next.reject(Error('History unavailable')))
    await s.waitFor('Unavailable')
    expect(bar()).toContain('Unavailable')
    await select(projectFlow)
    await s.waitFor('Completed 7/7')

    next = history()
    await loadLocal()
    await act(async () => next.resolve({ items: [] }))
    await s.waitFor('● Ready')
    await select(projectFlow)
    await s.waitFor('Completed 7/7')

    next = history()
    await loadLocal()
    await act(async () => next.resolve({ items: [userRun] }))
    await s.waitFor('Failed 1/3')
    await s.key('F7')
    await s.key('TAB')
    await s.waitFor('Statusbar › Execution status')
    await s.waitFor('Fixture step failed.')
    for (const detail of [
      /Mode +Manual/,
      /Scope +To checks\.syntax/,
      /Completed +1/,
      /Failed +1/,
      /Skipped +1/,
      /Total +3/,
    ])
      expect(s.screen()).toMatch(detail)
    expect(s.screen()).not.toMatch(/Pending +0/)
    await s.key('TAB', false, true)
    await s.waitFor('Fixture step failed.', false)
    next = history()
    await s.click('View')
    await s.click('Task Manager')
    expect(bar()).toContain('Failed 1/3')
    await act(async () => next.resolve({ items: [userRun] }))
  } finally {
    initialRead.resolve()
    next.resolve({ items: [] })
    s.close()
  }
  const reopened = await renderShell(projectRoutes(uiClient), 120, 32)
  try {
    await reopened.waitFor('Failed 1/3')
  } finally {
    reopened.close()
  }
})

test('Status bar shows recorded progress and tooltip to observers', async () => {
  await using project = await openUartAuthoringProject(true)
  const client = await project.connect()
  const s = await renderShell(projectManifest(client))
  try {
    expect(client.info.access).toBe('read_only')
    await s.waitFor('Waiting 0/7')
    await act(async () => {
      await s.ui.mockMouse.moveTo(4, 29)
    })
    await act(async () => {
      await Bun.sleep(400)
    })
    await s.frame()
    expect(s.screen()).toContain('UART Design Flow')
    expect(s.screen()).toMatch(/Mode +Default/)
    expect(s.screen()).toMatch(/Scope +All/)
    expect(s.screen()).toMatch(/Waiting +1/)
    expect(s.screen()).toMatch(/Total +7/)
    await act(async () => {
      await s.ui.mockMouse.moveTo(1, 1)
    })
    await s.frame()
    expect(s.screen()).not.toContain('UART Design Flow')
    expect(s.screen()).toContain(`\u250c${'\u2500'.repeat(76)}`)
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
  } finally {
    s.close()
  }
})

test('F6 can wrap from Manage Flows to the first flow after delayed discovery', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  await client.workflow.selectFlow({ source: { kind: 'user' }, id: 'quick' })
  const list = client.workflow.listFlows
  const late = Promise.withResolvers<void>()
  client.workflow.listFlows = async () => {
    await late.promise
    return list()
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.waitFor(/^.*Quick Check/)
    await s.key('F6')
    expect(s.screen()).toContain('Loading flows')
    expect(s.screen()).toContain('Manage Flows')
    await act(async () => late.resolve())
    await s.waitFor('project/uart')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor(/^.*ASIC Signoff/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key.id).toBe(
      'signoff',
    )
  } finally {
    late.resolve()
    s.close()
  }
})

test('F6 refreshes flows and pauses only after confirming a switch', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const list = mock(client.workflow.listFlows)
  const pause = mock(client.execution.pause)
  const select = mock(client.workflow.selectFlow)
  client.workflow.listFlows = list
  client.execution.pause = pause
  client.workflow.selectFlow = select
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.waitFor(/^.*UART Design Flow/)
    await s.key('F6')
    await s.waitFor('Quick Check')
    expect(s.screen().indexOf('Manage Flows')).toBeGreaterThan(
      s.screen().indexOf('ASIC Signoff'),
    )
    await s.click('Quick Check')
    await s.click('Cancel')
    expect(pause).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    await s.click('UART Design Flow')
    expect(list).toHaveBeenCalledTimes(2)
    await s.click('Quick Check')
    await s.click('Pause and switch')
    await s.waitFor(/^.*Quick Check/)
    expect(pause).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith({
      source: { kind: 'user' },
      id: 'quick',
    })
    expect((await client.getSnapshot()).execution?.execution.status).toBe(
      'paused',
    )
  } finally {
    s.close()
  }
})

test('a pause conflict leaves the original flow selected and never attempts the switch', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const select = mock(client.workflow.selectFlow)
  client.workflow.selectFlow = select
  client.execution.pause = async () => {
    throw Error('Execution changed before pause')
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.key('F6')
    await s.click('Quick Check')
    await s.click('Pause and switch')
    await s.waitFor('Execution changed before pause')
    await s.key('ESCAPE')
    expect(s.screen().split('\n')[0]).toContain('UART Design Flow')
    expect(select).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('read-only Flow selector keeps Manage Flows available without switching', async () => {
  await using project = await openUartAuthoringProject()
  const client = await project.connect()
  const select = mock(client.workflow.selectFlow)
  const pause = mock(client.execution.pause)
  client.workflow.selectFlow = select
  client.execution.pause = pause
  const s = await renderShell(projectManifest(client), 122, 32)
  try {
    await s.key('F6')
    await s.waitFor('Read-only')
    const check = mock(client.tools.check)
    client.tools.check = check
    await s.click('Check tools')
    expect(check).not.toHaveBeenCalled()
    await s.click('Quick Check')
    await s.click('Manage Flows')
    await s.waitFor('uart/FLOW.md')
    expect(select).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('Flow Manager browses definitions without selecting another execution flow', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const before = (await client.getSnapshot()).selectedFlow
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('uart/FLOW.md')
    await s.click(`${cod.chevron_down} Project`)
    expect(s.screen().split('\n').slice(1).join('\n')).not.toContain(
      `${cod.type_hierarchy} UART Design Flow`,
    )
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    await s.key('ARROW_LEFT')
    await s.key('RETURN')
    expect(s.screen()).not.toContain(`${cod.type_hierarchy} Quick Check`)
    await s.key('RETURN')
    await s.click('Quick Check')
    expect(s.screen()).toContain('quick/FLOW.md')
    await s.click('ASIC Signoff')
    await s.waitFor('read-only')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    await s.waitFor('sta/STEP.md')
    expect(s.screen()).not.toContain('Dependencies')
    await s.click(cod.close)
    expect(s.screen()).not.toContain('Sites / silicon')
    await s.click('View')
    await s.click('Explorer')
    expect(s.screen()).toContain('Sites / Project / silicon')
    expect((await client.getSnapshot()).selectedFlow).toEqual(before)
  } finally {
    s.close()
  }
})

test('Flow Manager opens from the title bar with an empty project', async () => {
  const s = await renderShell(routeManifest, 90, 24)
  try {
    await s.click('Flow')
    await s.waitFor('No flows found.')
    await s.click('Manage Flows')
    await s.waitFor('Select a definition.')
    expect(s.screen()).toContain('No flows found.')
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Select a definition.')
    await s.click('Problems')
    expect(s.screen()).toContain('No problems to display.')
    await s.click('Details')
    await s.click('Flows')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('No stages found.')
  } finally {
    s.close()
  }
})

test('Definition editor colors YAML, retains unsaved edits and protects site files', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('name: UART')
    expect(s.screen()).toMatch(/1 +---/)
    await s.click('name: UART')
    const editor = () => s.ui.renderer.currentFocusedEditor
    const initial = editor()?.plainText
    expect(initial).toContain('name: UART')
    for (let i = 0; i < 80 && !editor()?.getLineHighlights(1).length; i++) {
      await act(async () => {
        await Bun.sleep(50)
      })
    }
    expect(editor()?.getLineHighlights(1).length).toBeGreaterThan(0)
    await s.frame()
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        (span) =>
          span.text.includes('display_name') &&
          span.fg.equals(RGBA.fromHex('#7aa2f7')),
      ),
    ).toBe(true)
    expect(
      spans.some(
        (span) =>
          span.text.includes('UART') && span.fg.equals(RGBA.fromHex('#9ece6a')),
      ),
    ).toBe(true)
    await s.key('x')
    const edited = editor()?.plainText
    expect(edited).not.toBe(initial)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    expect(s.screen()).not.toContain('* quick/FLOW.md')
    await s.click('UART Design Flow', 1, 1)
    await s.waitFor('* uart/FLOW.md')
    await s.click('stages:')
    expect(editor()?.plainText).toBe(edited)
    await s.click('ASIC Signoff')
    await s.click('name: ASIC')
    const locked = editor()?.plainText
    expect(locked).toContain('ASIC Signoff')
    await s.key('x')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('blocked')
    })
    await s.frame()
    expect(editor()?.plainText).toBe(locked)
  } finally {
    s.close()
  }
}, 20000)

test('Definition editor previews unsaved content, saves explicitly and jumps to invalid YAML', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } } as const
  const saved = () => client.workflow.getDefinition(key)
  const original = await saved()
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected focused editor')
    const content =
      '---\ndisplay_name: Logic only\nstages: [rtl]\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.waitFor(/Stages\s+\S*1 item/)
    expect(s.screen()).not.toContain('dv.lint')
    expect((await saved()).content).toBe(original.content)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    await s.waitFor(/│ uart\/FLOW\.md/)
    expect((await saved()).content).toBe(content)
    expect(s.screen()).not.toContain('* uart/FLOW.md')
    await act(async () => {
      editor.setText(
        '---\ndisplay_name: Broken\nstages: []\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n',
      )
    })
    await s.frame()
    await s.click('Save')
    await s.waitFor('Invalid')
    expect(s.screen()).toContain('stages must NOT have fewer')
    expect((await saved()).content).toBe(content)
    await s.click('uart/FLOW.md:3')
    expect(s.ui.renderer.currentFocusedEditor?.logicalCursor.row).toBe(2)
    expect(editor.plainText).toContain('Broken')
  } finally {
    s.close()
  }
}, 20000)

test('Inline flow diagnostics open the exact dirty step source and ignore superseded lookups', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const stepKey = {
    kind: 'step',
    id: 'generate',
    source: { kind: 'project' },
  } as const
  const flowKey = {
    kind: 'flow',
    id: 'uart',
    source: { kind: 'project' },
  } as const
  const step = await client.workflow.getDefinition(stepKey)
  const flow = await client.workflow.getDefinition(flowKey)
  const sibling = await client.workflow.createDefinition({
    key: { ...stepKey, source: { kind: 'user' } },
    content: definition('display_name: User Generator'),
  })
  const originalSelection = (await client.getSnapshot()).selectedFlow?.flow.key
  const stepDraft = step.content.replace('model: demo/uart', 'model: @invalid')
  const flowDraft = `${flow.content}\nDraft flow notes.\n`
  const editedFlowDraft = `${flowDraft}More unsaved notes.\n`
  const result = await client.workflow.previewFlow({
    flow: flowKey,
    drafts: [{ key: stepKey, content: stepDraft }],
  })
  const location = result.diagnostics.find(
    (diagnostic) => diagnostic.location?.path === step.path,
  )?.location
  if (!location?.line || !location.column)
    throw Error('Expected a referenced step diagnostic with coordinates')
  const expectedOffset =
    stepDraft
      .split('\n')
      .slice(0, location.line - 1)
      .join('\n').length +
    (location.line > 1 ? 1 : 0) +
    location.column -
    1
  const lateSuccess = Promise.withResolvers<typeof step>()
  const lateFailure = Promise.withResolvers<typeof step>()
  const get = client.workflow.getDefinition
  const reads: string[] = []
  let held: Promise<typeof step> | undefined
  client.workflow.getDefinition = (key) => {
    if (key.kind === stepKey.kind && key.id === stepKey.id && held) {
      expect(key).toEqual(stepKey)
      const pending = held
      held = undefined
      reads.push(key.source.kind)
      return pending
    }
    return get(key)
  }
  const saveDefinition = spyOn(client.workflow, 'saveDefinition')
  const createDefinition = spyOn(client.workflow, 'createDefinition')
  const selectFlow = spyOn(client.workflow, 'selectFlow')
  const s = await renderShell(projectManifest(client), 180, 50)
  const editor = () => s.ui.renderer.currentFocusedEditor
  async function edit(label: string, content: string) {
    await s.click(label)
    const node = editor()
    if (!node) throw Error(s.screen())
    await act(async () => node.setText(content))
  }
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('name: UART')
    await edit('name: UART', flowDraft)
    await s.waitFor('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('RTL Generation')
    await s.waitFor('model: demo/uart')
    await edit('model: demo/uart', stepDraft)
    await s.waitFor('* generate/STEP.md')
    await s.click('Problems')
    await s.click(`generate/STEP.md:${location.line}`)
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    const affected = `Project / generate/STEP.md:${location.line}`
    await s.waitFor(affected)

    await s.click('name: UART')
    const flowEditor = editor()
    if (!flowEditor) throw Error(s.screen())
    const rows = s.screen().split('\n')
    const y = rows.findIndex((row) => row.includes(affected))
    const row = rows[y]
    if (!row) throw Error(s.screen())
    const x = Bun.stringWidth(row.slice(0, row.indexOf(affected))) + 1
    await act(async () => {
      flowEditor.setText(editedFlowDraft)
      await s.ui.mockMouse.click(x, y)
    })
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.waitFor('The diagnostic source has changed.', false)
    await s.waitFor(affected)

    held = lateSuccess.promise
    await s.click(affected)
    expect(reads).toEqual(['project'])
    held = lateFailure.promise
    await s.click(affected)
    expect(reads).toEqual(['project', 'project'])
    await s.click(affected)
    await s.waitFor('* generate/STEP.md')
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)
    expect(s.screen()).toContain('Flow Manager › Definition source')
    await act(async () => {
      lateSuccess.resolve(step)
      lateFailure.reject(Error('Superseded source lookup'))
    })
    await s.frame()
    expect(s.screen()).not.toContain('Unable to open the diagnostic source.')
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)

    await s.click('User Generator')
    await s.waitFor('display_name: User Generator')
    await s.click('display_name: User Generator')
    expect(editor()?.plainText).toBe(sibling.content)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    await s.click('name: UART')
    expect(editor()?.plainText).toBe(editedFlowDraft)
    expect(await client.workflow.getDefinition(stepKey)).toEqual(step)
    expect(await client.workflow.getDefinition(flowKey)).toEqual(flow)
    expect(await client.workflow.getDefinition(sibling.key)).toEqual(sibling)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual(
      originalSelection,
    )
    expect(saveDefinition).not.toHaveBeenCalled()
    expect(createDefinition).not.toHaveBeenCalled()
    expect(selectFlow).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
}, 20000)

test('Inline diagnostics route to a new unsaved source before its first save', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = {
    kind: 'step',
    id: 'draft_target',
    source: { kind: 'project' },
  } as const
  const sibling = await client.workflow.createDefinition({
    key: { ...key, source: { kind: 'user' } },
    content: definition('display_name: Saved User Target'),
  })
  await client.workflow.createDefinition({
    key: { kind: 'stage', id: 'draft_stage', source: { kind: 'project' } },
    content: definition('steps: [draft_target]'),
  })
  await client.workflow.createDefinition({
    key: { kind: 'flow', id: 'draft_flow', source: { kind: 'project' } },
    content: definition(
      'display_name: Draft Routing Flow\nstages: [draft_stage]',
    ),
  })
  const content = '---\ndisplay_name: @invalid\n---\n'
  const exists = async () =>
    (await client.workflow.listDefinitions('step')).some(
      (item) => item.key.id === key.id && item.key.source.kind === 'project',
    )
  const s = await renderShell(projectManifest(client), 180, 50)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('New')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText(key.id)
    })
    await s.click('Open draft')
    await s.waitFor('* draft_target/STEP.md')
    await s.click('schema_version')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error(s.screen())
    await act(async () => editor.setText(content))
    await s.click('Problems')
    await s.click('draft_target/STEP.md:2')
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    await s.click('Steps')
    await s.click('Flows')
    await s.click('Draft Routing Flow')
    await s.click('Project / draft_target/STEP.md:2')
    await s.waitFor('* draft_target/STEP.md')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(content)
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    expect(await exists()).toBe(false)
    await s.click(cod.ellipsis)
    await s.click('Discard draft')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('* draft_target/STEP.md', false)
    await s.click('Saved User Target')
    await s.waitFor('display_name: Saved User Target')
    expect(await client.workflow.getDefinition(sibling.key)).toEqual(sibling)
    expect(await exists()).toBe(false)

    const persisted = await client.workflow.createDefinition({
      key,
      content: definition('display_name: Saved Project Target'),
    })
    await Bun.write(persisted.path, content)
    await s.click('Steps')
    await s.click('Flows')
    await s.click('Draft Routing Flow')
    await s.click('Project / draft_target/STEP.md:2')
    await s.waitFor('display_name: @invalid')
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    const stageKey = {
      kind: 'stage',
      id: 'draft_stage',
      source: { kind: 'project' },
    } as const
    const stage = await client.workflow.getDefinition(stageKey)
    await client.workflow.saveDefinition({
      key: stageKey,
      revision: stage.revision,
      content: definition('steps: [spec]'),
    })
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.waitFor('Delete this definition')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('display_name: @invalid', false)
    expect(await exists()).toBe(false)
    await s.click('Saved User Target')
    await s.waitFor('display_name: Saved User Target')
  } finally {
    s.close()
  }
}, 20000)

test('Inline diagnostics reject stale saved coordinates and validation against a different draft', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = {
    kind: 'step',
    id: 'generate',
    source: { kind: 'project' },
  } as const
  const step = await client.workflow.getDefinition(key)
  const invalid = step.content.replace('model: demo/uart', 'model: @invalid')
  await Bun.write(step.path, invalid)
  const s = await renderShell(projectManifest(client), 180, 50)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Problems')
    await s.waitFor('Project / generate/STEP.md:')
    await Bun.write(step.path, invalid.replace('@invalid', '@different'))
    await s.click('Project / generate/STEP.md:')
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('uart/FLOW.md')

    await s.click('Flows')
    await s.click('Steps')
    await s.click(`${cod.symbol_method} generate`)
    await s.click('model: @different')
    const stepEditor = s.ui.renderer.currentFocusedEditor
    if (!stepEditor) throw Error(s.screen())
    const repaired = `${step.content}\nUnsaved step repair.\n`
    await act(async () => stepEditor.setText(repaired))
    await s.waitFor('* generate/STEP.md')
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('rtl.generate')
    await s.click('name: UART')
    const flowEditor = s.ui.renderer.currentFocusedEditor
    if (!flowEditor) throw Error(s.screen())
    await act(async () =>
      flowEditor.setText(`${flowEditor.plainText}\nDraft notes.\n`),
    )
    await s.waitFor('* uart/FLOW.md')
    await s.click('Save')
    await s.click('Project / generate/STEP.md:')
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click(`${cod.symbol_method} generate`)
    await s.click('model: demo/uart')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(repaired)
    expect((await client.workflow.getDefinition(key)).content).toContain(
      'model: @different',
    )
  } finally {
    s.close()
  }
}, 20000)

test('Flow Manager refreshes the same site key and re-previews an open Project parent', async () => {
  await using project = await openUartAuthoringProject()
  const { client, root, home } = project
  const upstream = join(root, 'upstream')
  async function updateSite() {
    const site = (await client.workflow.listSites()).find(
      (item) => item.id === 'silicon' && item.scope === 'project',
    )
    if (!site) throw Error('Missing site fixture')
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qam',
        'Update site fixture',
      ],
      {
        cwd: upstream,
        env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
    await act(async () =>
      client.workflow.changeSite({
        action: 'update',
        scope: site.scope,
        id: site.id,
        commit: site.commit,
        version: 'main',
      }),
    )
  }
  const parent = await client.workflow.createDefinition({
    key: { kind: 'flow', id: 'site_parent', source: { kind: 'project' } },
    content: definition('display_name: Project Site Parent\nstages: [closure]'),
  })
  const selectedFlow = (await client.getSnapshot()).selectedFlow?.flow.key
  const key = {
    kind: 'step',
    id: 'sta',
    source: { kind: 'site', siteId: 'project:silicon' },
  } as const
  const original = await client.workflow.getDefinition(key)
  const s = await renderShell(projectManifest(client), 160, 42)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error(s.screen())
    const draft = `${editor.plainText}\nKeep unrelated draft.\n`
    await act(async () => editor.setText(draft))
    await s.waitFor('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('Static Timing')
    await s.waitFor('display_name: Static Timing')
    const replacement = original.content.replace(
      'Static Timing',
      'Timing Reloaded',
    )
    await Bun.write(join(upstream, 'steps/sta/STEP.md'), replacement)
    await updateSite()
    await s.waitFor('display_name: Timing Reloaded')
    expect(s.screen()).toContain('sta/STEP.md')
    await s.click('display_name: Timing Reloaded')
    await s.key('x')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(replacement)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    await s.click('name: UART')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)

    await s.click('Project Site Parent')
    await s.waitFor('closure.sta')
    await s.click('display_name: Project Site Parent')
    const parentEditor = s.ui.renderer.currentFocusedEditor
    if (!parentEditor) throw Error(s.screen())
    const parentDraft = `${parent.content}\nKeep the Project parent open.\n`
    await act(async () => parentEditor.setText(parentDraft))
    await s.waitFor('* site_parent/FLOW.md')
    const stagePath = join(upstream, 'stages/closure/STAGE.md')
    await Bun.write(
      stagePath,
      definition('display_name: Timing Closure\nsteps: [{sta: {as: retimed}}]'),
    )
    await updateSite()
    await s.waitFor('closure.retimed')
    expect(s.screen()).not.toContain('closure.sta')
    expect(s.ui.renderer.currentFocusedEditor).toBe(parentEditor)
    expect(parentEditor.plainText).toBe(parentDraft)

    const brokenStage = definition(
      'display_name: Timing Closure\nsteps: [missing_entry]',
    )
    await Bun.write(stagePath, brokenStage)
    await updateSite()
    await s.waitFor('Missing step: missing_entry.')
    expect(s.screen()).not.toContain('closure.retimed')
    expect(s.ui.renderer.currentFocusedEditor).toBe(parentEditor)
    await s.click('Problems')
    const location = 'Project / silicon / closure/STAGE.md:6'
    await s.waitFor((frame) =>
      frame
        .split('\n')
        .some(
          (row) =>
            row.includes(location) &&
            row.includes('Missing step: missing_entry.'),
        ),
    )
    expect(parentEditor.plainText).toBe(parentDraft)
    expect(await client.workflow.getDefinition(parent.key)).toEqual(parent)
    await s.click(location)
    await s.waitFor(
      () =>
        s.ui.renderer.currentFocusedEditor?.plainText === brokenStage &&
        s.ui.renderer.currentFocusedEditor.cursorOffset ===
          brokenStage.indexOf('steps:'),
    )
    await s.key('x')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(brokenStage)
    await s.click('Stages')
    await s.click('Flows')
    await s.click('Project Site Parent')
    await s.waitFor('* site_parent/FLOW.md')
    await s.click('display_name: Project Site Parent')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(parentDraft)
    const currentFlow = (await client.getSnapshot()).selectedFlow?.flow.key
    expect(currentFlow).toEqual(selectedFlow)
  } finally {
    s.close()
  }
}, 20000)

test('Definition editor keeps edits made while Save is pending and uses the returned revision', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const write = client.workflow.saveDefinition
  const pending = Promise.withResolvers<void>()
  const writes: string[] = []
  client.workflow.saveDefinition = async (req) => {
    writes.push(req.content)
    await pending.promise
    return write(req)
  }
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    node.setCursor(1, 15)
    await s.key('x')
    const first = node.plainText
    await s.key('s', true)
    await s.waitFor('Saving...')
    expect(writes).toEqual([first])
    await s.key('y')
    const second = node.plainText
    await act(async () => {
      pending.resolve()
      await Bun.sleep(5)
    })
    await s.waitFor(/│ \* uart\/FLOW\.md .* Save /)
    expect(node.plainText).toBe(second)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    await s.waitFor(/│ uart\/FLOW\.md/)
    expect(writes).toEqual([first, second])
    expect(s.screen()).not.toContain('* uart/FLOW.md')
  } finally {
    pending.resolve()
    s.close()
  }
}, 20000)

test('Definition editor completes a stage ID without losing focus or saving', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 140, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    await act(async () => {
      node.setText('---\nstages:\n  - rt\n---')
      node.setCursor(2, 6)
    })
    await s.key(' ', true)
    await s.waitFor('rtl')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.key('TAB')
    await s.frame()
    expect(node.plainText).toBe('---\nstages:\n  - rtl\n---')
    await act(async () => {
      node.setText('---\n\n---')
      node.setCursor(1, 0)
    })
    for (const key of ['d', 's', 'c']) await s.key(key)
    await s.frame()
    expect(s.screen()).toContain('description:')
    await s.key('RETURN')
    expect(node.plainText).toBe('---\ndsc\n\n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.frame()
    expect(s.screen()).not.toContain('description:')
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndsc\n  \n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await act(async () => {
      node.setText('---\ndsc\n---')
      node.setCursor(1, 3)
    })
    await s.key(' ', true)
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndescription: \n---')
    await act(async () => {
      node.setText(
        '---\nstages:\n  - rtl:\n      overrides:\n        lint:\n          gate:\n---',
      )
      node.setCursor(5, 15)
    })
    await s.key(' ')
    await s.frame()
    expect(s.screen()).toContain('unattended')
    await s.key('ARROW_DOWN')
    await s.key('ESCAPE')
    await s.frame()
    expect(s.screen()).not.toContain('unattended')
    expect(node.plainText).toContain('gate: \n')
    await s.key(' ', true)
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('gate: auto\n')
    await act(async () => {
      node.setText(
        '---\nstages:\n  - dv:\n      drop: [formal]\n      overrides:\n        sim: {gate: auto}\n---',
      )
      node.setCursor(4, 16)
    })
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(8)
    expect(s.screen()).toContain('lint:')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(10)
    expect(s.screen()).toContain('run_after:')
    await s.key('ESCAPE')
    const padding = `# ${'x'.repeat(100)}\n`
    await act(async () => {
      node.setText(
        `---\nstages:\n  - dv:\n      overrides:\n        sim: {gate: manual}\n${padding.repeat(90)}      drop: [formal]\n---`,
      )
      node.setCursor(3, 16)
      await Bun.sleep(300)
    })
    await s.key('RETURN')
    for (let i = 0; i < 30 && !s.screen().includes('lint:'); i++) {
      await act(async () => {
        await Bun.sleep(20)
      })
      await s.frame()
    }
    expect(s.screen()).toContain('lint:')
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer New remains a draft until Save and supports confirmed deletion', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  const exists = async () =>
    (await client.workflow.listDefinitions('flow')).some(
      (d) => d.key.id === 'sample',
    )
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('New')
    expect(s.screen()).toContain('New flow')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('sample')
    })
    await s.frame()
    await s.click('Open draft')
    await s.frame()
    expect(s.screen()).toContain('* sample/FLOW.md')
    expect(await exists()).toBe(false)
    await s.click('Quick Check')
    await s.click('sample')
    await s.frame()
    expect(s.screen()).toContain('schema_version')
    await s.click('Save')
    await s.frame()
    expect(await exists()).toBe(true)
    expect(s.screen()).not.toContain('* sample/FLOW.md')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Delete this definition')
    expect(await exists()).toBe(true)
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect(await exists()).toBe(false)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer duplicates site steps to User and reports dependents on Delete', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    await s.click(cod.ellipsis)
    expect(s.screen()).not.toContain('Delete')
    await s.click('Duplicate')
    await s.frame()
    expect(s.screen()).toContain('Duplicate step')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('my_sta')
    })
    await s.frame()
    await s.key('TAB')
    await s.key('ARROW_RIGHT')
    await s.frame()
    await s.click('my_sta')
    await s.key('RETURN')
    await s.waitFor('my_sta/STEP.md')
    expect(
      (await client.workflow.listDefinitions('step')).some(
        (d) => d.key.id === 'my_sta' && d.key.source.kind === 'user',
      ),
    ).toBe(true)
    await s.click('RTL Generation')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Referenced by')
    expect(s.screen()).toContain('project / stage / rtl')
    await s.key('ESCAPE')
    expect(s.screen()).toContain('generate/STEP.md')
  } finally {
    s.close()
  }
}, 20000)
test('Definition editor leaves project files read-only for observers', async () => {
  await using project = await openUartAuthoringProject()
  const observer = await project.connect()
  const s = await renderShell(projectManifest(observer), 130, 32)
  try {
    expect(observer.info.access).toBe('read_only')
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    const original = editor?.plainText
    expect(original).toContain('name: UART')
    await s.key('BACKSPACE')
    await s.key('x')
    expect(editor?.plainText).toBe(original)
    expect(s.screen()).toContain(`${cod.lock} uart/FLOW.md`)
  } finally {
    s.close()
  }
})
test('Explorer scrolls to the active step and opens its source', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 110, 16)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click(`${cod.chevron_down} Project`)
    await s.key('ARROW_RIGHT')
    await s.key('END')
    await s.frame()
    expect(s.screen()).toContain(`${cod.symbol_method} Static Timing`)
    await s.click('Static Timing')
    await s.waitFor('sta/STEP.md')
    expect(s.screen()).toContain('sta/STEP.md')
    await s.key('RETURN')
    expect(s.screen().split('\n')[15]).toContain('Definition source')
  } finally {
    s.close()
  }
})

test('Flow Manager opens Assistant with the unsaved definition and restores Explorer', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('Dependencies')
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected editor')
    const content = '---\ndisplay_name: Draft\nstages: []\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.frame()
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } }
    expect(context).toMatchObject({
      workbench: 'flow_manager',
      definition: key,
      draft: { key, content },
    })
    await s.click('Explorer')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('View')
    await s.click(' Assistant', 2, 5)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Flow Manager selects diagram nodes independently of the open definition', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('Dependencies')
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Dependencies')
    expect(s.screen()).not.toContain(`Dependencies ${cod.chevron_down}`)
    expect(s.screen()).toContain('Verification')
    expect(s.screen()).toMatch(/Type +Flow.*\n.*Name +UART Design Flow/)
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('Quick Check')
    await s.waitFor('Local Checks')
    expect(s.screen()).not.toContain('RTL Design')
    await s.click('ASIC Signoff')
    await s.click('closure.sta')
    expect(s.screen()).toContain('closure.sta')
    await s.click('Runner')
    await s.key('ARROW_DOWN')
    await s.click('Parameters')
    await s.key('ARROW_RIGHT')
    await s.key('ARROW_RIGHT')
    expect(s.screen()).toMatch(/corner +slow/)
    expect(s.screen()).toContain('signoff/FLOW.md')
    await s.click('Flows')
    await s.click('Stages')
    await s.waitFor('Sequence')
    await s.click('RTL Design')
    await s.waitFor('rtl/STAGE.md')
    await s.waitFor(/Type +Stage.*\n.*Name +RTL Design/)
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +RTL Design/)
    await s.click(' generate ')
    expect(s.screen()).toMatch(/Instance +generate/)
    expect(s.screen()).toMatch(/Type +Step.*\n.*Name +generate/)
    await s.key('e')
    expect(s.screen()).toMatch(/Reason +Sequence/)
    expect(s.screen()).toMatch(
      /Type +Dependency.*\n.*Name +spec \u2192 generate/,
    )
    await s.click('Stages')
    await s.click('Steps')
    await s.frame()
    await s.click('RTL Generation')
    await s.waitFor('generate/STEP.md')
    await s.waitFor(/Type +Step.*\n.*Name +RTL Generation/)
    await s.waitFor('Task Flow')
    await s.click(' generate ')
    expect(s.screen()).toMatch(/Invocation +generate/)
    expect(s.screen()).toMatch(/Type +Task.*\n.*Name +generate/)
  } finally {
    s.close()
  }
})

test('Invalid flow keeps its source and ignores a late preview', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const original = client.workflow.previewFlow
  const late = Promise.withResolvers<void>()
  client.workflow.previewFlow = async (request) => {
    if (request.flow.id === 'quick') await late.promise
    if (request.flow.id === 'signoff')
      return {
        resolved: null,
        diagnostics: [
          {
            severity: 'error',
            code: 'UNKNOWN_STAGE',
            message: 'Missing stage',
          },
        ],
      }
    return original(request)
  }
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Quick Check')
    await s.click('ASIC Signoff')
    await act(async () => late.resolve())
    await s.frame()
    expect(s.screen()).toContain('Invalid')
    expect(s.screen()).toContain('Missing stage')
    expect(s.screen()).toContain('signoff/FLOW.md')
    expect(s.screen()).not.toContain('Local Checks')
  } finally {
    late.resolve()
    s.close()
  }
})

test('Dependencies preserves the step and inspects separate constraints on one pair', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 170, 57)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('dv.formal')
    const preview = s.screen().split('\n')
    const border = preview.findIndex((line) =>
      line.includes('\u256d\u2500 Verification'),
    )
    const rail = preview[border] ?? ''
    const crossing = rail.indexOf('\u2502', rail.indexOf('Verification'))
    expect(crossing).toBeGreaterThan(0)
    const xWire = Bun.stringWidth(rail.slice(0, crossing))
    await act(async () => {
      await s.ui.mockMouse.click(xWire, border)
    })
    await s.frame()
    expect(s.screen()).toContain('Artifact: generate')
    expect(s.screen()).toContain('RTL Generation (rtl.generate)')
    await s.click('Verification')
    expect(s.screen()).toMatch(/Definition +dv/)
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +Verification/)
    expect(s.screen()).toContain('3 items')
    await s.key('s')
    expect(s.screen()).toMatch(/Instance +dv.lint/)
    await s.key('s')
    expect(s.screen()).toMatch(/Definition +dv/)
    await s.click(' rtl.generate ')
    const rows = s.screen().split('\n')
    const center = rows.findIndex((l) => l.includes('rtl.generate \u251c'))
    const line = rows[center] ?? ''
    const left = Bun.stringWidth(line.slice(0, line.indexOf('│ rtl.generate ')))
    function cellsAt(y: number) {
      return (
        s.ui
          .captureSpans()
          .lines[y]?.spans.flatMap((span) =>
            Array(Bun.stringWidth(span.text)).fill(span),
          ) ?? []
      )
    }
    const active = cellsAt(center)[left + 2]
    const background = cellsAt(center)[left - 1]?.bg
    expect(active?.fg).toBeDefined()
    for (let y = center - 1; y <= center + 1; y++) {
      const cells = cellsAt(y)
      for (let col = left; col < left + 16; col++) {
        expect(cells[col]?.bg).toEqual(background)
        expect(cells[col]?.fg).toEqual(active.fg)
      }
    }
    const y = rows.findIndex((line) => line.includes('rtl.spec'))
    const row = rows[y] ?? ''
    const x = Bun.stringWidth(row.slice(0, row.indexOf('rtl.spec'))) + 4
    const idle = cellsAt(y + 2)[x]
    await act(async () => {
      await s.ui.mockMouse.moveTo(x, y + 2)
    })
    await s.frame()
    const hovered = cellsAt(y + 2)[x]
    expect(hovered.fg).not.toEqual(idle.fg)
    expect(hovered.fg).not.toEqual(active.fg)
    expect(hovered.bg).toEqual(background)
    await act(async () => {
      await s.ui.mockMouse.click(x, y + 2)
    })
    await s.frame()
    expect(s.screen()).toContain('Stage order')
    expect(cellsAt(y + 2)[x].fg).toEqual(active.fg)
    expect(cellsAt(y + 2)[x].bg).toEqual(background)
    await s.click('dv.sim')
    expect(s.screen()).toContain('dv.sim')
    await s.key('ARROW_UP')
    expect(s.screen()).toMatch(/Gate +Manual/)
    await s.click('rtl.spec')
    await s.key('e')
    expect(s.screen()).toContain('Artifact: spec')
    expect(s.screen()).toContain('Stage order')
    await s.click('dv.sim')
    for (let i = 0; i < 4 && !s.screen().includes('Artifact: lint'); i++)
      await s.key('e')
    expect(s.screen()).toContain('Lint (dv.lint)')
    expect(s.screen()).toContain('Artifact: lint')
    expect(s.screen()).toContain('Reasons')
    await s.click(cod.screen_full)
    expect(s.screen()).toContain('Artifact: lint')
    await s.key('ESCAPE')
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('dv.lint')
    expect(s.screen()).not.toContain('Artifact: lint')
    await s.click('Quick Check')
    await s.waitFor('No dependencies.')
    expect(s.screen()).toContain('checks.syntax')
    expect(s.screen()).not.toContain('impl.synth')
  } finally {
    s.close()
  }
})

test('A short dependency viewport reveals the selected instance during navigation', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 116, 18)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.spec')
    for (let i = 0; i < 7 && !s.screen().includes(' impl.timing '); i++)
      await s.key('ARROW_DOWN')
    await s.frame()
    expect(s.screen()).toContain(' impl.timing ')
  } finally {
    s.close()
  }
})

test('Dependencies scrolls to reveal parallel nodes on narrow terminals', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 80, 30)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor(' rtl.spec ')
    expect(s.screen()).toContain(' rtl.spec ')
    await act(async () => {
      for (let i = 0; i < 25; i++) await s.ui.mockMouse.scroll(37, 8, 'down')
      for (let i = 0; i < 30; i++) await s.ui.mockMouse.scroll(37, 8, 'right')
    })
    await s.frame()
    expect(s.screen()).toContain('dv.formal')
  } finally {
    s.close()
  }
})

test('Details aligns wrapped fields and navigates nested groups', async () => {
  for (const width of [160, 84]) {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const s = await renderShell(projectManifest(client), width, 52)
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.frame()
      await s.click('rtl.generate')
      await s.frame()
      const details = () => s.screen().split('\n').slice(37, -2).join('\n')
      expect(details()).toMatch(/Type +Step.*\n.*Name +RTL Generation/)
      expect(details()).toMatch(/Instance +rtl.generate/)
      expect(details()).toMatch(/Model +demo\/uart/)
      expect(details()).toContain('Source')
      const lines = s.screen().split('\n')
      const header = lines.findIndex(
        (l) => l.includes('Source') && l.includes('Project'),
      )
      const line = lines[header] ?? ''
      const x = Bun.stringWidth(line.slice(0, line.lastIndexOf('Project')))
      await act(async () => {
        await s.ui.mockMouse.moveTo(x + 1, header)
      })
      await act(async () => {
        await Bun.sleep(400)
      })
      await s.frame()
      await s.frame()
      expect(s.screen().replace(/[\s│█]/g, '')).toContain(
        `${project.root}/.q3studio/steps/generate/STEP.md`,
      )
      await s.click('Runner')
      await s.key('END')
      await s.frame()
      expect(details()).toContain('Checks')
      expect(details()).not.toContain('onFail')
      await s.key('ARROW_RIGHT')
      await s.key('ARROW_RIGHT')
      await s.frame()
      expect(details()).toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('ARROW_LEFT')
      expect(details()).not.toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('RETURN')
      expect(details()).not.toContain('[1]')
      await s.key('HOME')
      expect(details()).toContain('RTL Generation')
    } finally {
      s.close()
    }
  }
})

test('Settings edits one layer at a time and limits connections to User', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()

    await s.waitFor('Overridden by This session')
    await s.click('  4  ', 2)
    expect(s.screen()).toContain(
      'How many worktrees can run at once in this project.',
    )
    expect(s.screen()).toContain('Overridden by This session')
    await s.click('Use inherited value')
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    expect(s.screen()).toContain('User / Execution')
    await s.click('View')
    await s.click('Assistant')
    expect(s.screen()).toContain('User *')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).toBeUndefined()
    await s.click('Connections')
    act(() => s.ui.mockInput.pressArrow('down'))
    await s.frame()
    await s.click('New connection')
    await s.click('API key')
    await s.key('x')
    expect(s.screen()).toContain('\u2022')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('Command')
  } finally {
    await s.close()
  }
})

test('Settings refreshes all layers after removing an override without resaving or losing drafts', async () => {
  await using project = await openSettingsProject()
  const client = project.client
  const path = ['execution', 'max_parallel_worktrees'] as const
  for (const [layer, value] of [
    ['user', 2],
    ['project', 1],
    ['session', 4],
  ] as const) {
    await client.settings.apply({
      layer,
      revision: (await client.settings.get(layer)).revision,
      edits: [{ op: 'set', path: [...path], value }],
    })
  }
  const oldProject = await client.settings.get('project')
  const get = client.settings.get
  const apply = client.settings.apply
  const hold = Promise.withResolvers<typeof oldProject>()
  const mixed = Promise.withResolvers<typeof oldProject>()
  const heldRead = Promise.withResolvers<void>()
  const mixedRead = Promise.withResolvers<void>()
  const freshRead = Promise.withResolvers<void>()
  const requests: Parameters<typeof apply>[0][] = []
  let phase: 'initial' | 'held' | 'mixed' | 'fresh' = 'initial'
  let forwardEvents = true
  const uiClient: ProjectClient = {
    ...client,
    subscribe(listener) {
      return client.subscribe((event) => {
        if (forwardEvents) listener(event)
      })
    },
    settings: {
      ...client.settings,
      async apply(request) {
        requests.push(request)
        // This fixture drives post-commit reads through the ACK and Retry only.
        forwardEvents = false
        phase = 'held'
        return apply(request)
      },
      async get(layer, options) {
        if (layer === 'project') {
          if (phase === 'held') {
            heldRead.resolve()
            return hold.promise
          }
          if (phase === 'mixed') {
            mixedRead.resolve()
            return mixed.promise
          }
          if (phase === 'fresh') freshRead.resolve()
        }
        return get(layer, options)
      },
    },
  }
  const s = await renderShell(projectManifest(uiClient), 135, 42)
  async function chooseLayer(name: string, expanded = false) {
    const root = `${expanded ? cod.chevron_down : cod.chevron_right} ${name}${expanded ? ' *' : ''}`
    await s.waitFor(root)
    if (!expanded) await s.click(root)
    const row = s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes(`${cod.chevron_down} ${name}`))
    expect(row, s.screen()).toBeGreaterThanOrEqual(0)
    await s.click(`${cod.play} Execution`, 1, row + 1)
    await s.waitFor(`${name} / Execution`)
  }
  async function replace(value: string, next: string) {
    await s.click(`  ${value}  `, 2)
    await s.key('HOME')
    await s.key('DELETE')
    await s.key(next)
  }
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.waitFor('Overridden by This session · 4')
    await replace('2', '7')
    await s.waitFor('User *')
    await chooseLayer('Project')
    await replace('1', '3')
    await s.waitFor('Project *')
    await chooseLayer('This session')
    await s.click('Use inherited value')
    await s.click('Apply')
    await heldRead.promise
    await s.waitFor('Loading settings...')
    expect(s.screen()).not.toContain('Overridden by This session')
    expect(requests).toEqual([
      {
        layer: 'session',
        revision: oldProject.revision,
        edits: [{ op: 'remove', path: [...path] }],
      },
    ])

    // The operation committed; failed or mixed reads must not resubmit it.
    await act(async () => hold.reject(Error('Failed to read the saved views')))
    await s.waitFor('Unable to load settings. Retry.')
    phase = 'mixed'
    await s.click('Retry ')
    await mixedRead.promise
    await s.waitFor('Unable to load settings. Retry.', false)
    await act(async () => mixed.resolve(oldProject))
    await s.waitFor('Unable to load settings. Retry.')
    expect(s.screen()).not.toContain('Overridden by This session')
    phase = 'fresh'
    await s.click('Retry ')
    await freshRead.promise
    await s.waitFor('Inherited from Project')
    expect(requests).toHaveLength(1)

    await chooseLayer('User', true)
    await s.waitFor('Overridden by Project · 1')
    expect(s.screen()).toContain('  7  ')
    await s.click('Discard')
    expect(s.screen()).toContain('  2  ')
    await chooseLayer('Project', true)
    expect(s.screen()).toContain('  3  ')
    expect(s.screen()).not.toContain('Overridden by This session')
    await s.click('Discard')
    expect(s.screen()).toContain('  1  ')
    const views = await Promise.all([
      get('user'),
      get('project'),
      get('session'),
    ])
    expect(new Set(views.map(({ revision }) => revision)).size).toBe(1)
    expect(
      views.map(
        (view) => view.fields.find((field) => field.path[1] === path[1])?.value,
      ),
    ).toEqual([2, 1, undefined])
    expect(requests).toHaveLength(1)
  } finally {
    hold.resolve(oldProject)
    mixed.resolve(oldProject)
    await s.close()
  }
})

for (const siblingDraft of [false, true]) {
  test(`Settings recovers after external file restoration ${siblingDraft ? 'with' : 'without'} another layer draft`, async () => {
    await using project = await openSettingsProject()
    const client = project.client
    const path = ['execution', 'max_parallel_worktrees'] as const
    for (const [layer, value] of [
      ['user', 2],
      ['project', 1],
    ] as const) {
      await client.settings.apply({
        layer,
        revision: (await client.settings.get(layer)).revision,
        edits: [{ op: 'set', path: [...path], value }],
      })
    }
    const configPath = join(project.root, '.q3studio', 'config.yaml')
    const originalBytes = await Bun.file(configPath).bytes()
    const original = await client.settings.get('project')
    const get = client.settings.get
    const apply = client.settings.apply
    const writes: Parameters<typeof apply>[0][] = []
    let failReads = false
    const uiClient: ProjectClient = {
      ...client,
      settings: {
        ...client.settings,
        async apply(request) {
          writes.push(request)
          const saved = await apply(request)
          failReads = true
          return saved
        },
        async get(layer, options) {
          if (failReads && layer === 'project')
            throw Error('Unable to refresh after Apply')
          return get(layer, options)
        },
      },
    }
    const s = await renderShell(projectManifest(uiClient), 135, 42)
    async function replace(value: string, next: string) {
      await s.click(`  ${value}  `, 2)
      await s.key('HOME')
      await s.key('DELETE')
      await s.key(next)
    }
    try {
      await s.click('Edit')
      await s.click('Settings')
      await s.waitFor('Overridden by Project · 1')
      if (siblingDraft) {
        await replace('2', '7')
        await s.waitFor('User *')
      }
      await s.click(`${cod.chevron_right} Project`)
      await s.key('ARROW_RIGHT')
      await s.waitFor('Project / Execution')
      await replace('1', '3')
      await s.click('Apply')
      await s.waitFor('Unable to load settings. Retry.')
      expect((await get('project')).revision).not.toBe(original.revision)
      await Bun.write(configPath, originalBytes)
      expect((await get('project')).revision).toBe(original.revision)
      failReads = false
      await s.click('Retry ')
      if (siblingDraft) {
        await s.waitFor('Settings changed. Reload discards all drafts.')
        expect(s.screen()).toContain('User *')
        await s.click('Reload all')
      }
      await s.waitFor('Loading settings...', false)
      await s.waitFor('  1  ')
      expect(s.screen()).not.toContain('Settings changed.')
      expect(s.screen()).not.toContain('User *')
      expect(s.screen()).not.toContain('Unable to load settings.')
      expect(writes).toEqual([
        {
          layer: 'project',
          revision: original.revision,
          edits: [{ op: 'set', path: [...path], value: 3 }],
        },
      ])
      expect((await get('project')).revision).toBe(original.revision)
    } finally {
      await s.close()
    }
  })
}

test('Settings keeps ticket descriptions and budget errors visible across focus changes', async () => {
  const s = await renderShell(routeManifest, 135, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tickets')
    await s.waitFor('  6  ')
    await s.click('  6  ', 2)
    expect(s.screen()).toContain('Limit automated discussion turns per ticket.')
    expect(s.screen()).toContain('Inherited from Defaults')
    await s.click('Models')
    await s.click('Unset', 1, 10)
    await s.key('1')
    expect(s.screen()).toContain('Amount *')
    await s.click('Apply')
    await s.waitFor('Set both amount and currency')
    function expectBudgetError() {
      const body = s.screen().split('\n').slice(0, -5).join('\n')
      expect(body).toContain('Currency (e.g. USD)')
      expect(body).toContain('Set both amount and currency')
    }
    expectBudgetError()
    await s.key('TAB')
    expectBudgetError()
  } finally {
    await s.close()
  }
})

test('Compact Settings validates edits and keeps the saved values on error', async () => {
  await using project = await openTestProject()
  const c = project.client
  const s = await renderShell(projectRoutes(c), 65, 24)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()

    await s.click('This session')
    act(() => s.ui.mockInput.pressArrow('right'))
    await s.frame()
    expect(s.screen()).toContain('This session / Execution')
    await s.waitFor('  2  ')
    await s.click('  2  ', 2)
    await s.key('0')
    await s.click('Apply')
    await s.waitFor('must be >= 1')
    expect(
      (await c.settings.get('session')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).toBeUndefined()
    await s.click('Discard')
    await s.click('Models')
    await s.waitFor('Default model')
  } finally {
    await s.close()
  }
})
test('Settings protects a draft when another project updates User', async () => {
  await using project = await openTestProject()
  await using sibling = await openTestProject({ home: project.home })
  const other = sibling.client
  const s = await renderShell(projectRoutes(project.client))
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await act(async () => {
      await other.settings.apply({
        layer: 'user',
        revision: (await other.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 7,
          },
        ],
      })
    })
    await s.waitFor('Settings changed')
    await s.click('Reload all')
    await s.waitFor('Use inherited value')
    expect(s.screen()).not.toContain('Settings changed')
    expect(s.screen()).toContain('Use inherited value')
  } finally {
    await s.close()
  }
})

test('Settings creates a connection, assigns its model and configures a tool', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  c.connections.authenticate = fixtureApiKeyProvider(c)
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('a')
    expect(s.screen()).not.toContain('Apply')
    expect(s.screen()).not.toContain('Model options')
    expect((await c.connections.list()).some((item) => item.id === 'a')).toBe(
      false,
    )
    await s.click('API key')
    await s.key('z')
    await s.key('RETURN')
    await s.waitFor('API key saved')
    expect(
      (await c.connections.list()).find((item) => item.id === 'a')?.status,
    ).toBe('connected')
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.click('demo/uart')
    for (const k of ['a', '/', 'm']) await s.key(k)
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('a/m')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Unset')
    await s.key('t')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[2] === 'cmd')
        ?.value,
    ).toBe('t')
  } finally {
    await s.close()
  }
})

test('Settings Assistant uses the selected scope and preserves pending edits', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('This session')
    await s.click('Tickets')
    await s.click('  6  ', 2)
    await s.key('9')
    await s.click('Settings   Assistant', 13)
    expect(s.screen()).toContain('Ask Assistant')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    expect(context).toEqual({
      workbench: 'settings',
      layer: 'session',
      setting: 'tickets',
    })
    await s.click('Settings   Assistant')
    expect(s.screen()).toContain('This session *')
    expect(s.screen()).toContain('Discussion turns *')
    expect(s.screen()).toContain('This session / Tickets')
    await s.click('View')
    // The settings tree also has an Assistant row, above the menu item.
    await s.click(' Assistant', 2, 12)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Subscription login retrieves a delayed private link, cancels and confirms removal without applying a settings draft', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('b')
    await s.click('OpenAI')
    await s.click('ChatGPT')
    expect(s.screen()).not.toContain('API key')
    const list = c.connections.list
    let waiting = false
    c.connections.list = async () =>
      (await list()).map((c) =>
        waiting && c.id === 'b' ? { ...c, status: 'connecting' as const } : c,
      )
    c.connections.authenticate = async (req) => {
      expect(req.method).toBe('chatgpt')
      waiting = true
      const info = (await c.connections.list()).find(
        (c) => c.id === req.connectionId,
      )
      if (!info) throw Error('Missing saved connection')
      return info
    }
    c.connections.cancelAuthentication = async (id) => {
      expect(id).toBe('b')
      waiting = false
    }
    c.connections.reconnect = async (id) => {
      const info = (await c.connections.list()).find((item) => item.id === id)
      if (!info) throw Error('Missing saved connection')
      return {
        ...info,
        signIn: {
          url: 'https://auth.openai.com/example',
          instructions: 'Continue in browser',
        },
      }
    }
    await s.click('Sign in')
    await act(async () => {
      await Bun.sleep(550)
    })
    await s.frame()
    expect(s.screen()).toContain('Continue in browser')
    expect(s.screen()).toContain('https://auth.openai.com/example')
    await s.click('Cancel sign-in')
    await s.frame()
    expect(s.screen()).not.toContain('https://auth.openai.com/example')
    expect(
      (await c.connections.list()).find((item) => item.id === 'b')?.status,
    ).not.toBe('connecting')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete connection "b"?')
    expect(s.screen()).toContain('Settings › Delete connection')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete connection "b"?')
    await s.key('RETURN')
    expect(s.screen()).toContain('Delete connection "b"?')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Settings › Delete connection')
    await s.key('RETURN')
    await s.click('Cancel')
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      true,
    )
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Delete connection "b"?', false)
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      false,
    )
    expect(s.screen()).not.toContain('Settings changed')
    await s.click('Execution')
    expect(s.screen()).toContain('Maximum parallel worktrees *')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).not.toBe(3)
  } finally {
    await s.close()
  }
})

test('Failed connection authentication leaves a retryable record and no visible key', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const auth = fixtureApiKeyProvider(c)
  const s = await renderShell(projectManifest(c), 85, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('x')
    c.connections.authenticate = async () => {
      throw Error('private failure details')
    }
    await s.click('API key')
    for (const ch of 'xyz') await s.key(ch)
    await s.key('RETURN')
    await s.waitFor('Connection saved.')
    expect(s.screen()).not.toContain('private failure details')
    expect(s.screen()).not.toContain('xyz')
    expect((await c.connections.list()).find((i) => i.id === 'x')?.status).toBe(
      'unauthenticated',
    )
    c.connections.authenticate = auth
    await s.click('API key')
    await s.key('y')
    await s.key('RETURN')
    await s.waitFor('API key saved')
  } finally {
    await s.close()
  }
})

test('Models groups by connection and keeps the complete selected reference until Apply', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  c.connections.listModels = fixtureModelCatalog(c)
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Models')
    await s.frame()
    expect(s.screen()).not.toContain('vendor/demo')
    await s.click('Browse')
    await s.frame()
    expect(s.screen()).toContain('Search connections or models')
    expect(s.screen()).toContain('Settings \u203a Default model')
    for (const k of 'gateway') await s.key(k)
    await s.waitFor('vendor/demo')
    expect(s.screen()).not.toContain('demo-chat')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('gateway/vendor/demo')
    const model = async () =>
      (await c.settings.get('user')).fields.find((f) => f.path[0] === 'llm')
        ?.value
    expect(await model()).toBe('demo/uart')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(await model()).toBe('gateway/vendor/demo')
    await s.click('Browse')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Search connections or models')
    await s.click('Browse')
    for (const k of 'chat') await s.key(k)
    await s.click('demo-chat')
    expect(s.screen()).toContain('personal/demo-chat')
    await s.click('Discard')
    expect(s.screen()).toContain('gateway/vendor/demo')
  } finally {
    await s.close()
  }
})
test('Models allows manual entry and retry after discovery fails', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const list = fixtureModelCatalog(c)
  let calls = 0
  c.connections.listModels = async () => {
    calls++
    throw Error('provider detail')
  }
  const s = await renderShell(projectManifest(c), 80, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    expect(calls).toBe(0)
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.frame()
    await s.waitFor('Could not load models from demo.')
    expect(s.screen()).not.toContain('provider detail')
    await s.click('demo/uart')
    await s.key('x')
    await s.click('Use inherited value')
    expect(s.screen()).not.toContain('Default model *')
    expect(s.screen()).toContain('Inherited from User')
    await s.click('demo/uart')
    for (const k of 'demo/other') await s.key(k)
    expect(s.screen()).toContain('demo/other')
    c.connections.listModels = list
    await s.click('Retry')
    await s.waitFor('Could not load', false)
    expect(s.screen()).toContain('demo/other')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('demo/other')
    await s.click('Use inherited value')
    expect(s.screen()).toContain('Default model *')
    await s.click('Apply')
    await s.waitFor('Inherited from User')
  } finally {
    await s.close()
  }
})

test('Tools removes only local settings on Apply and keeps inherited values', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 115, 54)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('SIM_MODE')
    expect(s.screen()).toContain('fast')
    expect(s.screen()).not.toContain('Setup script')
    await s.click('Advanced')
    expect(s.screen()).toContain('Setup script')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete "sim" from Project?')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete tool')
    await s.key('RETURN')
    await s.key('ESCAPE')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    const script = async () =>
      (await c.settings.get('project')).fields.find(
        (f) => f.path[1] === 'sim' && f.path[2] === 'setup_script',
      )
    expect((await script())?.value).toBeNull()
    expect(s.screen()).toContain('scripts/sim.sh')
    await s.click('Discard')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.click('  Apply  ', 3)
    await s.waitFor('Applied')
    expect((await script())?.value).toBeUndefined()
    expect((await script())?.inherited?.value).toBe('scripts/sim.sh')
    expect(s.screen()).not.toContain('Delete')
  } finally {
    await s.close()
  }
})

test('Check tools shows all outcomes from Flow and the palette without starting execution', async () => {
  await using project = await openUartAuthoringProject()
  const c = project.client
  let calls = 0
  c.tools.check = async () => {
    calls++
    return [
      { tool: 'lint', status: 'ready', stepIds: ['rtl.lint', 'rtl.build'] },
      { tool: 'verify', status: 'pending_worktree', stepIds: ['rtl.test'] },
      {
        tool: 'sim',
        status: 'blocked',
        reason: 'Missing simulator',
        stepIds: ['rtl.sim'],
      },
      {
        tool: 'syn',
        status: 'untrusted',
        source: 'setup.sh',
        revision: 'abc',
        stepIds: ['rtl.synth'],
      },
    ]
  }
  const execute = mock(c.execution.execute)
  c.execution.execute = execute
  const s = await renderShell(projectManifest(c), 115, 38)
  try {
    await s.key('F6')
    await s.frame()
    expect(s.screen().indexOf('Check tools')).toBeLessThan(
      s.screen().indexOf('Manage Flows'),
    )
    await s.click('Check tools')
    await s.frame()
    expect(calls).toBe(1)
    for (const label of [
      'Affected steps',
      'Ready',
      'rtl.lint, rtl.build',
      'Pending worktree',
      'Blocked',
      'Untrusted',
      'Missing simulator',
      'setup.sh',
    ])
      expect(s.screen()).toContain(label)
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Affected steps')
    await s.key('p', true)
    for (const k of 'check') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect(calls).toBe(2)
    expect(s.screen()).toContain('Affected steps')
    await s.click('Close')
    expect(s.screen()).not.toContain('Affected steps')
    expect(execute).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})
test('Fresh Shell shows unresolved parameters only for active STEP declarations', async () => {
  await using project = await openTestProject()
  const { client } = project
  const source = { kind: 'project' } as const
  const active = { source, id: 'active' }
  const excluded = { source, id: 'excluded' }
  const parameter = '{{report_path}}'
  for (const [flow, name] of [
    [active, 'Active'],
    [excluded, 'Excluded'],
  ] as const) {
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'step' },
      content: definition(`params:
  enabled: {type: boolean, default: false}
  report_path: {type: string}
outputs:
  report:
    paths: ['${parameter}']
    when: 'enabled == true'`),
    })
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'stage' },
      content: definition(`steps: [${flow.id}]`),
    })
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'flow' },
      content: definition(`display_name: ${name}\nstages: [${flow.id}]`),
    })
  }
  const step = { ...active, kind: 'step' } as const
  const { path, content } = await client.workflow.getDefinition(step)
  // The disposable project intentionally has no Git working tree.
  const codes = async (flow: FlowKey) =>
    (await client.problems.list({ flow })).items.map(({ code }) => code)
  const initial = await renderShell(projectManifest(client), 160, 46)
  try {
    await initial.key('F6')
    await initial.click('Active')
    await initial.waitFor(/^.*Active/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...active,
      kind: 'flow',
    })
    expect(await codes(active)).toEqual(['GIT_REPOSITORY_MISSING'])
  } finally {
    initial.close()
  }

  // Edit the disposable project while unmounted; verify discovery on a fresh
  // mount, not UI authoring or automatic refresh of an already-open Shell.
  await Bun.write(path, content.replace('default: false', 'default: true'))
  const s = await renderShell(projectManifest(client), 160, 46)
  try {
    await s.waitFor(/^.*Active/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...active,
      kind: 'flow',
    })
    const message = `artifact parameter ${parameter} in active.active`
    const { items } = await client.problems.list({ flow: active })
    const problem = items.find(({ message: text }) => text.includes(message))
    if (!problem) throw Error('Missing active STEP artifact diagnostic')
    const detail = await client.problems.get(problem.id)
    expect(detail).toMatchObject({
      severity: 'error',
      scope: { flow: active },
      target: { kind: 'definition', definition: step },
      location: { path },
      actions: ['open_definition'],
    })
    await s.waitFor(`${cod.error} 2`)
    await s.click(cod.error)
    await s.waitFor(message)
    await s.click(message)
    await s.waitFor(path)
    await s.key('ESCAPE')

    await s.key('F6')
    await s.click('Excluded')
    await s.waitFor(/^.*Excluded/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...excluded,
      kind: 'flow',
    })
    await s.waitFor(`${cod.error} 1`)
    await s.waitFor(message, false)
    expect(await codes(excluded)).toEqual(['GIT_REPOSITORY_MISSING'])
    const resolved = await client.workflow.resolveFlow(excluded)
    expect(resolved.stages[0]?.steps[0]).toMatchObject({
      id: 'excluded.excluded',
      outputs: [],
    })
  } finally {
    s.close()
  }
})

test('Selecting a flow exposes tool readiness before real Check tools without launching tasks', async () => {
  await using project = await openTestProject()
  const { client, home } = project
  const source = { kind: 'project' } as const
  const flow = { source, id: 'check' }
  const name = 'Preflight'
  const setupMarker = join(home, 'simulate-setup-ran')
  const failureMarker = join(home, 'sibling-setup-ran')
  const taskMarker = join(home, 'simulate-task-ran')
  const siblingTask = join(home, 'sibling-task-ran')
  const simulator = join(home, 'q3-fixture-simulator')
  const readyScript = join(home, 'simulate-setup.sh')
  const failingScript = join(home, 'sibling-setup.sh')
  // Provision only the disposable definitions, scripts and trust through
  // fixture setup and public APIs. Flow selection and checking use the TUI.
  await Bun.write(
    readyScript,
    `: > ${JSON.stringify(setupMarker)}\nexport PATH=${JSON.stringify(home)}:$PATH\n`,
  )
  await Bun.write(
    failingScript,
    `: > ${JSON.stringify(failureMarker)}\nexit 7\n`,
  )
  await symlink('/bin/touch', simulator)
  for (const [kind, id, body] of [
    ['step', 'simulate', 'tasks:\n  - run: {type: tool, tool: simulate}'],
    ['step', 'check', 'tasks:\n  - run: {type: tool, tool: sibling}'],
    ['stage', 'dv', 'steps: [simulate, check]'],
    ['flow', flow.id, `display_name: ${name}\nstages: [dv]`],
  ] as const)
    await client.workflow.createDefinition({
      key: { source, kind, id },
      content: definition(body),
    })
  const s = await renderShell(projectManifest(client), 150, 44)
  try {
    await s.key('F6')
    await s.click(name)
    await s.waitFor(new RegExp(`${cod.error} [1-9]`))
    await s.click(cod.error)
    await s.waitFor('No command configured for tool simulate')
    const problems = async () => (await client.problems.list({ flow })).items
    expect(await problems()).toContainEqual(
      expect.objectContaining({
        code: 'TOOL_BLOCKED',
        target: { kind: 'tool', tool: 'simulate' },
        scope: { flow, stepIds: ['dv.simulate'] },
      }),
    )
    expect((await client.execution.listExecutions({ flow })).items).toEqual([])

    const configure = async (
      edits: Parameters<typeof client.settings.apply>[0]['edits'],
    ) =>
      client.settings.apply({
        layer: 'user',
        revision: (await client.settings.get('user')).revision,
        edits,
      })
    async function trust(path: string) {
      const problem = (await problems()).find(
        ({ target }) => target.kind === 'source' && target.source === path,
      )
      if (problem?.target.kind !== 'source')
        throw Error(`Missing fixture trust diagnostic for ${path}`)
      await client.workspace.trustExternalSource(path, problem.target.revision)
    }
    await act(async () => {
      // Pre-authorize the simulator by absolute path without running it.
      // The final binding resolves the same executable by name via setup PATH.
      await configure([
        {
          op: 'set',
          path: ['tools', 'simulate', 'cmd'],
          value: `${JSON.stringify(simulator)} ${JSON.stringify(taskMarker)}`,
        },
      ])
      await trust(simulator)
      await configure([
        {
          op: 'set',
          path: ['tools', 'simulate', 'cmd'],
          value: `q3-fixture-simulator ${JSON.stringify(taskMarker)}`,
        },
        {
          op: 'set',
          path: ['tools', 'simulate', 'setup_script'],
          value: 'simulate-setup.sh',
        },
        {
          op: 'set',
          path: ['tools', 'sibling', 'cmd'],
          value: `/bin/touch ${JSON.stringify(siblingTask)}`,
        },
        {
          op: 'set',
          path: ['tools', 'sibling', 'setup_script'],
          value: 'sibling-setup.sh',
        },
      ])
      await trust(readyScript)
      await trust(failingScript)
    })
    await s.waitFor(/simulate.*Executable check requires/)
    expect(await problems()).toContainEqual(
      expect.objectContaining({
        code: 'TOOL_UNCHECKED',
        target: { kind: 'tool', tool: 'simulate' },
        scope: { flow, stepIds: ['dv.simulate'] },
      }),
    )
    for (const path of [setupMarker, failureMarker, taskMarker, siblingTask])
      expect(await Bun.file(path).exists()).toBe(false)

    await s.key('F6')
    await s.click('Check tools')
    await s.waitFor(/simulate[^\n]*Ready[^\n]*dv\.simulate/)
    await s.waitFor(/sibling[^\n]*Blocked[^\n]*dv\.check/)
    await s.waitFor(/setup.*(?:failed|exited)/i)
    for (const path of [setupMarker, failureMarker])
      expect(await Bun.file(path).exists()).toBe(true)
    for (const path of [taskMarker, siblingTask])
      expect(await Bun.file(path).exists()).toBe(false)
    expect((await client.execution.listExecutions({ flow })).items).toEqual([])
    expect((await client.tools.listHistory()).items).toEqual([])
  } finally {
    s.close()
  }
}, 15000)

test('Tools discards an unsaved tool without losing a separate draft', async () => {
  await using project = await openTestProject()
  const c = project.client
  const s = await renderShell(projectManifest(c), 90, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    expect(s.screen()).toContain('Tool ID')
    await s.click('Apply')
    await s.waitFor('Applied')
    const fields = (await c.settings.get('user')).fields
    expect(fields.some((f) => f.path[0] === 'tools' && f.path[1] === 't')).toBe(
      false,
    )
    expect(
      fields.find((f) => f.path[1] === 'max_parallel_worktrees')?.value,
    ).toBe(3)
  } finally {
    await s.close()
  }
})

test('Tool environment edits are scoped to one variable and reversible before Apply', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 96, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tools')
    await s.click('sim')
    await s.click('Variable name')
    await s.key('x')
    await s.click(' Add')
    expect(s.screen()).toContain('x *')
    const rows = s.screen().split('\n')
    const row = rows.findIndex(
      (line) => line.includes('x *') && line.includes('Unset'),
    )
    expect(row).toBeGreaterThan(0)
    await s.click('Unset', 2, row)
    await s.key('a')
    await s.click('Apply')
    await s.waitFor('Applied')
    const local = async () =>
      (await c.settings.get('user')).fields.filter(
        (f) =>
          f.path[1] === 'sim' && f.path[2] === 'env' && f.value !== undefined,
      )
    expect((await local()).map((f) => f.value)).toContain('a')
    await s.click(cod.close, 0, row)
    await s.click('Discard')
    expect((await local()).length).toBe(2)
    await s.click(cod.close, 0, row)
    await s.click('Apply')
    await s.waitFor('Applied')
    expect((await local()).map((f) => f.value)).toEqual(['fast'])
  } finally {
    await s.close()
  }
})

test('Task Manager keeps call identity when sorting and loads history on demand', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [first] = await client.tools.listCalls()
  if (!first) throw Error('Expected an active tool')
  const other = {
    ...first,
    id: 'other',
    worktree: '/work/second',
    cpuCores: 0,
    ramBytes: null,
  }
  const history = mock(client.tools.listHistory)
  const log = mock(client.tools.readLog)
  const send = mock(client.assistant.send)
  const c: ProjectClient = {
    ...client,
    tools: {
      ...client.tools,
      listCalls: async () => [
        other,
        { ...first, worktree: '/work/first', cpuCores: 2 },
      ],
      listHistory: history,
      readLog: (id, ...args) =>
        id === 'other'
          ? Promise.resolve({
              text: 'Second worktree output',
              previous: null,
              next: '1',
            })
          : log(id, ...args),
      getCall: async (id) =>
        id === 'other'
          ? {
              ...(await client.tools.getCall(first.id)),
              ...other,
              diagnostics: [
                {
                  severity: 'warning',
                  file: 'alu.sv',
                  line: 5,
                  message: 'Unused input',
                },
              ],
            }
          : client.tools.getCall(id),
    },
    assistant: {
      ...client.assistant,
      send,
    },
  }
  const s = await renderShell(projectManifest(c), 146, 40)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor('second')
    expect(history).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(s.screen()).toContain('N/A')
    expect(s.screen()).toContain('0.00')
    await s.click('second')
    await s.waitFor('Second worktree output')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor(first.id)
    await s.key('ARROW_UP')
    await s.key('RETURN')
    await s.waitFor('Second worktree output')
    await s.click('CPU')
    const table = s.screen().split('CPU')[1] ?? ''
    expect(table).toContain('first')
    expect(table.indexOf('first')).toBeLessThan(table.indexOf('second'))
    expect(s.screen()).toContain('Second worktree output')
    await s.click('Details')
    await s.waitFor('/work/second')
    expect(s.screen()).toContain('warning: alu.sv: 5: Unused input')
    await act(async () => client.assistant.saveDraft('Inspect call'))
    await s.key('F7')
    await s.waitFor('Log time')
    await s.waitFor('Inspect call')
    const editor = () => s.ui.renderer.currentFocusedEditor
    expect(editor()?.id).toBe('assistant-prompt')
    expect(editor()?.plainText).toBe('Inspect call')
    await s.key('END')
    await s.key('x')
    expect(editor()?.plainText).toBe('Inspect callx')
    await s.key('RETURN')
    // The fixture-only call is visible in the TUI but absent from the server.
    await s.waitFor('Tool call not found.')
    expect(send).toHaveBeenCalledTimes(1)
    const request = send.mock.calls[0]?.[0]
    expect(request?.message).toBe('Inspect callx')
    expect(request?.context).toEqual({
      workbench: 'task_manager',
      toolCallId: 'other',
    })
    await s.click('History')
    await s.frame()
    expect(history).toHaveBeenCalledTimes(1)
    expect(s.screen()).not.toContain('/work/second')
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager shows license wait time and distinguishes unavailable from zero I/O', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [running] = await client.tools.listCalls()
  if (!running) throw Error('Expected a running simulation')
  const base = await client.tools.getCall(running.id)
  // Inject reported values via the client contract, not the host sampler.
  const waiting = {
    ...base,
    id: 'license-wait-call',
    worktree: '/work/waiting',
    waitReason: 'License wait',
    statusAt: '2026-12-25T10:11:12.000Z',
    lastLogAt: '2026-12-25T09:08:07.000Z',
    readBytesPerSecond: null,
    writeBytesPerSecond: 0,
  }
  const c: ProjectClient = {
    ...client,
    tools: {
      ...client.tools,
      listCalls: async () => [running, waiting],
      getCall: async (id) =>
        id === waiting.id ? waiting : client.tools.getCall(id),
      readLog: async (id, ...args) =>
        id === waiting.id
          ? { text: '', previous: null, next: '0' }
          : client.tools.readLog(id, ...args),
    },
  }
  const s = await renderShell(projectManifest(c), 146, 56)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor('License wait')
    const table = s.screen().split('\n')
    expect(table.find((row) => row.includes('Log time'))).toMatch(
      /\bRead\s+Write\s+Status\s+Updated\s+Log time\s*$/,
    )
    expect(table.find((row) => row.includes('waiting'))).toMatch(
      /\bwaiting\b.*\sN\/A\s+0B\/s\s+License wait\s+10:11:12\s+09:08:07\s*$/,
    )
    await s.click('waiting')
    await s.click('Details')
    await s.waitFor('Wait reason')
    const details = s.screen()
    expect(details).toMatch(/^\s*Call +license-wait-call *$/m)
    expect(details).toMatch(/^\s*Wait reason +License wait *$/m)
    expect(details).toMatch(/^ *Status at +2026-12-25T10:11:12\.000Z *$/m)
    expect(details).toMatch(/^ *Last log +2026-12-25T09:08:07\.000Z *$/m)
    expect(details).toMatch(/^ *Read +N\/A *$/m)
    expect(details).toMatch(/^ *Write +0B\/s *$/m)
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager confirms an interrupt and opens the new call after Retry', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [call] = await client.tools.listCalls()
  if (!call) throw Error('Expected a running simulation')
  const interrupt = spyOn(client.tools, 'interrupt')
  const retry = spyOn(client.tools, 'retry')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.frame()
    await s.click(call.stepId)
    await s.waitFor(call.id)
    await s.waitFor('UART loopback frame 640')
    await s.click('Interrupt')
    expect(s.screen()).toContain('Cancel')
    await s.key('RETURN')
    expect(interrupt).not.toHaveBeenCalled()
    expect((await client.tools.getCall(call.id)).status).toBe('running')
    await s.click('Interrupt')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Retry')
    expect(interrupt.mock.calls).toEqual([[call.id]])
    expect((await client.tools.getCall(call.id)).status).toBe('interrupted')
    expect(retry).not.toHaveBeenCalled()
    await s.click('Retry')
    await act(async () => {
      await until(() =>
        project.state.tools.calls().some((row) => row.retryOf === call.id),
      )
    })
    const next = (await client.tools.listCalls()).find(
      (c) => c.retryOf === call.id,
    )
    if (!next) throw Error('Missing retry')
    await s.waitFor(next.id)
    await s.waitFor('Tool calls')
    expect(retry.mock.calls).toEqual([[call.id]])
    expect(next.id).not.toBe(call.id)
    expect(next).toMatchObject({
      retryOf: call.id,
      executionId: call.executionId,
      taskInvocationId: call.taskInvocationId,
      tool: call.tool,
      worktree: call.worktree,
    })
    expect(s.screen()).not.toContain('UART loopback frame 640')
    await s.click('History')
    await s.waitFor(call.stepId)
    await s.click(call.stepId)
    await s.waitFor(call.id)
    await s.waitFor('UART loopback frame 640')
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager revokes History Retry after an external retry without changing the selected log', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [running] = await client.tools.listCalls()
  if (!running) throw Error('Expected a running simulation')
  const original = await client.tools.interrupt(running.id)
  const peer: typeof original = {
    ...original,
    id: 'history-peer',
    stepId: 'history.peer',
    worktree: '/work/history-peer',
    actions: [],
  }
  const history = mock(
    async (...args: Parameters<typeof client.tools.listHistory>) => {
      const page = await client.tools.listHistory(...args)
      return { ...page, items: [...page.items, peer] }
    },
  )
  const log = mock(client.tools.readLog)
  const uiRetry = mock(client.tools.retry)
  const staleSuccess = Promise.withResolvers<typeof original>()
  const staleFailure = Promise.withResolvers<typeof original>()
  let hold: Promise<typeof original> | undefined
  let held = 0
  let failCurrent = false
  const observed: (typeof original)[] = []
  const snapshot = await client.getSnapshot()
  const validation = Promise.withResolvers<typeof snapshot>()
  let holdValidation = false
  let validationHeld = false
  let detailReads = 0
  let validationReads = 0
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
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
    getSnapshot(options) {
      if (options?.signal) {
        validationReads++
        if (holdValidation) {
          holdValidation = false
          validationHeld = true
          return validation.promise
        }
      }
      return client.getSnapshot(options)
    },
    tools: {
      ...client.tools,
      listHistory: history,
      retry: uiRetry,
      getCall: async (id, options) => {
        if (id === peer.id) return peer
        if (id === original.id) detailReads++
        if (id === original.id && hold) {
          const reply = hold
          hold = undefined
          held++
          return reply
        }
        if (id === original.id && failCurrent)
          throw Error('Current read failed')
        const call = await client.tools.getCall(id, options)
        observed.push(call)
        return call
      },
      readLog: (id, ...args) =>
        id === peer.id
          ? Promise.resolve({
              text: 'Peer worktree history',
              previous: null,
              next: '1',
            })
          : log(id, ...args),
    },
  }
  const s = await renderShell(projectManifest(uiClient), 170, 40)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor(original.stepId)
    expect(history).not.toHaveBeenCalled()
    await s.click('History')
    await s.waitFor('history.peer')
    expect(history).toHaveBeenCalledTimes(1)

    hold = staleSuccess.promise
    await s.click(original.stepId)
    expect(held, s.screen()).toBe(1)
    await s.click('history.peer')
    await s.waitFor('Peer worktree history')
    await act(async () => staleSuccess.resolve(original))
    await s.frame()
    expect(s.screen()).not.toContain('Retry')
    expect(s.screen()).toContain('Peer worktree history')

    hold = staleFailure.promise
    await s.click(original.stepId)
    expect(held, s.screen()).toBe(2)
    await s.click('history.peer')
    await s.waitFor('Peer worktree history')
    await act(async () => staleFailure.reject(Error('Superseded read')))
    await s.frame()
    expect(s.screen()).not.toContain('Unable to inspect this call.')
    failCurrent = true
    await s.click(original.stepId)
    await s.waitFor('Unable to inspect this call.')
    await s.waitFor('UART loopback frame 640')
    expect(s.screen()).not.toContain('Retry')
    failCurrent = false
    await s.click(original.stepId)
    await s.waitFor('Retry')
    expect(s.screen()).toContain(original.id)
    expect(history).toHaveBeenCalledTimes(1)
    const tailReads = () =>
      log.mock.calls.filter(
        ([id, request]) => id === original.id && request?.tail,
      ).length
    const tailsBeforeRetry = tailReads()
    const focused = s.ui.renderer.currentFocusedRenderable
    const beforeDetails = detailReads
    const beforeValidation = validationReads
    const sample = () => {
      for (const listener of listeners)
        listener({
          type: 'project.changed',
          revision: snapshot.revision,
          areas: ['tools', 'execution', 'usage'],
        })
    }
    holdValidation = true
    await act(async () => sample())
    await s.waitFor(() => validationHeld)
    for (let i = 0; i < 16; i++) {
      await act(async () => sample())
      await s.frame()
      expect(s.screen()).toContain('Retry')
      expect(s.ui.renderer.currentFocusedRenderable).toBe(focused)
    }
    expect(detailReads - beforeDetails).toBe(1)
    expect(validationReads - beforeValidation).toBe(1)
    await act(async () => validation.resolve(snapshot))
    await s.waitFor(() => validationReads >= beforeValidation + 2)
    expect(detailReads - beforeDetails).toBeLessThanOrEqual(3)
    expect(validationReads - beforeValidation).toBeLessThanOrEqual(3)
    expect(s.screen()).toContain('Retry')
    let retry!: Awaited<ReturnType<typeof client.tools.retry>>
    await act(async () => {
      retry = await client.tools.retry(original.id)
    })
    expect(retry.id).not.toBe(original.id)
    expect(retry.retryOf).toBe(original.id)
    expect(retry.worktree).toBe(original.worktree)
    expect(retry.taskInvocationId).toBe(original.taskInvocationId)
    await s.waitFor(() =>
      observed.some((call) => call.id === original.id && !call.actions.length),
    )
    await s.waitFor('Retry', false)
    expect(s.screen()).toContain(original.id)
    expect(s.screen()).toContain('UART loopback frame 640')
    expect(s.screen()).not.toContain(retry.id)
    expect(s.ui.renderer.currentFocusedRenderable).toBe(focused)
    expect(tailReads()).toBe(tailsBeforeRetry)
    expect(history).toHaveBeenCalledTimes(1)
    expect(uiRetry).not.toHaveBeenCalled()
    expect((await client.tools.listCalls()).map(({ id }) => id)).toContain(
      retry.id,
    )
  } finally {
    s.close()
  }
}, 20000)

test('Group Chat opens a read-only feed and keeps the selected thread beside private Assistant', async () => {
  await using project = await openTicketProject('Verify register')
  const { client } = project
  let context: unknown
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...client.assistant,
        send(req) {
          context = req.context
          return client.assistant.send(req)
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor('All messages')
    expect(s.screen()).not.toContain('Send')
    await s.click('  Verify register', 3)
    await s.waitFor('Discuss')
    const flow = (await client.getSnapshot()).selectedFlow?.flow.key
    if (!flow) throw Error('Expected selected flow')
    const ticket = (await client.tickets.listTickets({ flow })).items.find(
      (t) => t.title.startsWith('Verify register'),
    )
    if (!ticket) throw Error('No ticket')
    const ticketId = ticket.id
    const first = (await client.tickets.listMessages({ ticketId })).items[0]
    await act(async () => {
      await client.tickets.sendMessage({
        ticketId,
        replyTo: first?.id,
        content: 'Review **fanout** again',
      })
    })
    await s.waitFor('Review fanout again')
    await s.key('F7')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    expect(context).toEqual({ workbench: 'group_chat', ticketId })
    expect(s.screen()).toContain('Review fanout again')
  } finally {
    s.close()
    await client.close()
  }
})

async function openTicketProject(
  title: string,
  question = false,
  send?: Parameters<typeof openUartAuthoringProject>[1],
) {
  const project = await openUartAuthoringProject(true, send)
  const { client, state } = project
  try {
    const id = (await client.getSnapshot()).execution?.steps['rtl.spec']
      ?.currentRunId
    if (!id) throw Error('No Specification run')
    const run = await client.execution.getStepRun(id)
    const { id: ticketId } = await client.tickets.createFeedback({
      context: { stepRunId: id, workId: run.workId, revision: run.revision },
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    if (!question) return { ...project, ticketId, questionId: '' }
    const { recipient, requester } = await client.tickets.getTicket(ticketId)
    const { id: questionId } = askQuestion(state, ticketId, {
      asker: recipient,
      recipient: requester,
      content: 'Should the UART enable parity?',
      blocking: true,
    })
    return { ...project, ticketId, questionId }
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}

test('Group Chat filters questions and opens a step ticket using the selected revision', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Needs your reply')
    await s.waitFor(
      new RegExp(`^[^│\\n]* {2}UART parity +(?:${cod.bell_dot} +)?│`, 'm'),
    )
    expect(s.screen()).toContain('UART parity')
    await s.click('  UART parity', 3)
    await s.waitFor('Should the UART enable parity?')
    await s.click('New')
    await s.frame()
    await s.waitFor('Step  rtl.spec')
    await s.click(`Discuss ${cod.chevron_down}`)
    await s.click('Request Changes')
    await s.click('Describe the issue')
    for (const k of 'check') await s.key(k)
    await s.click('Create ticket')
    await s.waitFor('Create ticket', false)
    expect(s.screen()).toContain('User → rtl.spec')
    const ticket = (await client.getSnapshot()).pendingTickets.find(
      (t) => t.title === 'check',
    )
    if (!ticket) throw Error('Expected created ticket')
    expect(ticket.blocking).toBe(true)
    expect((await client.tickets.getTicket(ticket.id)).feedback).toMatchObject({
      intent: 'request_changes',
      target: { kind: 'step' },
    })
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat retains the opening message if management access changes before submit', async () => {
  await using project = await openTicketProject('Open ticket')
  const { client } = project
  let readOnly = false
  const create = mock(client.tickets.createFeedback)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, createFeedback: create },
      async getSnapshot(options) {
        const view = await client.getSnapshot(options)
        return readOnly ? { ...view, access: 'read_only' as const } : view
      },
    }),
    110,
    34,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor('Open ticket')
    await s.click('New')
    await s.waitFor('Step  rtl.spec')
    await s.click('Describe the issue')
    for (const k of 'draft') await s.key(k)
    readOnly = true
    await s.click('Create ticket')
    await s.waitFor('Another client manages this project.')
    expect(s.screen()).toContain('draft')
    expect(create).not.toHaveBeenCalled()
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat uses the chosen worktree when a step ran more than once', async () => {
  await using project = await openTicketProject('Recheck parity')
  const { client, ticketId } = project
  const original = await client.tickets.getTicket(ticketId)
  await client.tickets.decideFeedback({
    ticketId,
    context: original.context,
    outcome: 'repair',
    reason: 'Recheck parity',
  })
  const plan = await client.review.previewRepair(ticketId)
  const repaired = await client.review.confirmRepair({ previewId: plan.id })
  const repairRun = await client.execution.getStepRun(repaired.stepRunId)
  const worktree = repairRun.worktree.split('/').at(-1)
  if (!worktree) throw Error('Expected repair worktree')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Open ticket')
    await s.waitFor('Discuss')
    await s.click('New')
    await s.frame()
    await s.waitFor('Step  rtl.spec')
    await s.click('Select worktree')
    await s.click(worktree.slice(0, 8))
    await s.click('Describe the issue')
    for (const k of 'reset') await s.key(k)
    await s.click('Create ticket')
    await s.waitFor('Create ticket', false)
    const snapshot = await client.getSnapshot()
    const flow = snapshot.selectedFlow?.flow.key
    if (!flow) throw Error('Missing selected flow')
    const ticket = (await client.tickets.listTickets({ flow })).items.find(
      (t) => t.title === 'reset',
    )
    if (!ticket) throw Error('Expected a new ticket')
    const record = await client.tickets.getTicket(ticket.id)
    const run = await client.execution.getStepRun(record.context.stepRunId)
    expect(run.id).toBe(repairRun.id)
    expect(run.worktree).toBe(repairRun.worktree)
    expect(record.context.revision).toBe(run.revision)
    expect(record.context.workId).toBe(run.workId)
    expect(record.blocking).toBe(false)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat replies with a completed mention and keeps the draft across F7', async () => {
  await using project = await openTicketProject('Verify register')
  const { client } = project
  const send = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, sendMessage: send },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  Verify register', 3)
    await s.frame()
    await s.click('Reply')
    expect(s.screen()).toContain('Type a reply')
    for (const k of '@Ass') await s.key(k)
    await s.key('RETURN')
    expect(send).not.toHaveBeenCalled()
    expect(s.screen()).toContain('@Assistant')
    for (const k of 'check') await s.key(k)
    expect(s.screen()).toContain('@Assistant check')
    await s.key('F7')
    await s.frame()
    await s.click('@Assistant')
    await s.key('RETURN')
    await s.frame()
    expect(send).toHaveBeenCalledTimes(1)
    const request = send.mock.calls[0]?.[0]
    expect(request?.replyTo).toBeTruthy()
    expect(request?.mentions?.[0]?.participant.type).toBe('assistant')
    await s.waitFor('Message or @mention')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat feed replies to the original message with assigned and explicitly selected work', async () => {
  await using project = await openUartAuthoringProject(
    'published-repair',
    async () => ({
      text: '{"content":"Checked the assigned inputs."}',
      tokens: {},
    }),
  )
  const { client } = project
  const current = async () => (await client.getSnapshot()).execution
  const spec = (await current())?.steps['rtl.spec']?.currentRunId
  if (!spec) throw Error('Missing Specification run')
  const assigned = await client.execution.getStepRun(spec)
  await client.review.approve(
    (await client.review.getResult({ stepRunId: spec })).ref,
  )
  const stepId = 'rtl.generate'
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const signal = AbortSignal.timeout(5000)
  const timedOut = () => reject(Error('Missing Generation run'))
  const refresh = () => {
    void client.getSnapshot({ signal }).then(({ execution }) => {
      const run = execution?.steps[stepId]?.currentRunId
      if (run) resolve(run)
    }, reject)
  }
  const unsubscribe = client.subscribe((event) => {
    if (event.type === 'project.changed' && event.areas.includes('execution'))
      refresh()
  })
  signal.addEventListener('abort', timedOut, { once: true })
  let generation: string
  try {
    refresh()
    generation = await promise
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', timedOut)
  }
  const other = await client.execution.getStepRun(generation)
  const title = 'Compare the checkouts'
  const { id: discussionId } = await client.tickets.createFeedback({
    context: {
      stepRunId: spec,
      workId: assigned.workId,
      revision: assigned.revision,
    },
    target: { kind: 'step' },
    intent: 'discuss',
    content: title,
  })
  const discussion = await client.tickets.getTicket(discussionId)
  const opening = (
    await client.tickets.listMessages({ ticketId: discussionId })
  ).items[0]
  if (!opening) throw Error('Missing original discussion message')
  const runs = await client.execution.listStepRuns({
    executionId: discussion.executionId,
  })
  const otherName = other.worktree.split('/').at(-1)
  if (!otherName) throw Error('Missing alternate checkout name')
  expect(other.workId).not.toBe(discussion.context.workId)
  const send = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, sendMessage: send },
    }),
    150,
    44,
  )
  try {
    await s.click('Ask Assistant')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.id === 'assistant-prompt',
    )
    await s.key('p', true)
    await s.waitFor('Search commands')
    for (const key of 'group chat') await s.key(key)
    await s.waitFor('Group Chat')
    await s.key('RETURN')
    await s.waitFor('All messages')
    await s.click('Open ticket')
    await s.waitFor('Discuss')
    for (const override of [false, true]) {
      const content = `@${stepId} ${override ? 'compare' : 'check'}`
      await s.click('Reply')
      for (const key of content) await s.key(key)
      await s.waitFor(`@${stepId} ·`)
      expect(s.screen()).not.toContain('Select worktree')
      if (override) {
        await s.click(`@${stepId} ·`)
        await s.click(otherName.slice(0, 8))
        await s.waitFor(`@${stepId} · ${otherName}`)
      }
      await s.click('Send')
      await s.waitFor('Message or @mention')
      const workId = override ? other.workId : discussion.context.workId
      expect(send).toHaveBeenCalledTimes(override ? 2 : 1)
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ticketId: discussionId,
          replyTo: opening.id,
          content,
          mentions: [{ participant: { type: 'step', stepId }, workId }],
        }),
      )
      const thread = await client.tickets.listMessages({
        ticketId: discussionId,
      })
      expect(
        thread.items.find((message) => message.content === content),
      ).toMatchObject({
        ticketId: discussionId,
        replyTo: opening.id,
        mentions: [{ participant: { type: 'step', stepId }, workId }],
      })
    }
    expect(
      (await client.tickets.getTicket(discussionId)).feedback?.repairRunId,
    ).toBeUndefined()
    expect(
      (
        await client.execution.listStepRuns({
          executionId: discussion.executionId,
        })
      ).items.map(({ id }) => id),
    ).toEqual(runs.items.map(({ id }) => id))
  } finally {
    s.close()
  }
}, 15000)

test('Group Chat queues a direct question, not a plain User mention, and shows the authorized Assistant answer', async () => {
  const notice = 'FYI @User: parity is under review.'
  const question = 'Should parity be enabled?'
  const answer = 'Enable even parity.'
  const queued = /│[^\n]*Needs your reply/
  let questionId: string | undefined
  let stepTurns = 0
  // One function answers Group Chat participants and the private Assistant.
  const reply: ModelSend = async ({ prompt }) => {
    const request = JSON.parse(prompt)
    const discussion = request.discussion
    const text = discussion?.application
      ? '{"content":"Parity clarified.","application":{"kind":"information"}}'
      : discussion?.actor === 'rtl.spec'
        ? JSON.stringify(
            ++stepTurns === 1
              ? { content: 'Consult @Assistant', mentions: ['Assistant'] }
              : {
                  content: question,
                  question: { to: 'User', blocking: false },
                },
          )
        : discussion?.actor === 'Assistant'
          ? JSON.stringify({ content: notice, mentions: ['User'] })
          : request.observations?.length
            ? 'Answer request handled.'
            : questionId
              ? q3('q3_answer_question', { questionId, content: answer })
              : 'Unexpected request before the question.'
    return { text, tokens: {} }
  }
  await using project = await openTicketProject(
    'Review parity routing',
    false,
    reply,
  )
  const { client, ticketId } = project
  const s = await renderShell(projectManifest(client), 150, 44)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.click('Open ticket')
    await s.waitFor('Discuss')
    for (const message of ['consult', 'ask']) {
      await s.click('Message or @mention')
      for (const key of `@rtl.spec ${message}`) await s.key(key)
      await s.key('RETURN')
      if (message === 'consult') {
        await s.waitFor(notice, true, 5000)
        expect(
          (await client.tickets.getTicket(ticketId)).openQuestions,
        ).toEqual([])
        expect(s.screen()).not.toMatch(queued)
      }
    }
    await s.waitFor(question, true, 5000)
    await s.waitFor(queued)
    const [open] = (await client.tickets.getTicket(ticketId)).openQuestions
    if (!open) throw Error('Missing queued question')
    questionId = open
    const current = () => client.tickets.getQuestion(open)
    expect(await current()).toMatchObject({
      status: 'open',
      asker: { type: 'step', stepId: 'rtl.spec' },
    })
    await s.key('F7')
    await s.click('Ask Assistant')
    for (const key of 'Answer the parity question') await s.key(key)
    await s.key('RETURN')
    // The user asked for this answer, so it is saved without a confirmation.
    await s.waitFor('Assistant answered', true, 5000)
    expect(s.screen()).not.toMatch(/Reject[^\n]*Allow once/)
    const saved = await current()
    expect(saved.answer).toMatchObject({
      author: { type: 'assistant' },
      authorization: { id: expect.any(String) },
      content: answer,
    })
    const messages = await client.tickets.listMessages({ ticketId })
    expect(
      messages.items.find(({ id }) => id === saved.messageId)?.answers,
    ).toContainEqual(saved.answer)
    await s.key('F7')
    await s.waitFor(/Assistant answered[^\n]*\n[^\n]*Enable even parity\./)
    expect(s.screen()).not.toMatch(queued)
  } finally {
    s.close()
  }
}, 20000)

test('Step Inspect opens the waiting invocation’s Group Chat ticket', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, questionId, ticketId } = project
  const list = client.execution.listInvocations
  client.execution.listInvocations = async (request, options) => {
    const page = await list(request, options)
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        status: 'waiting' as const,
        waitingQuestion: { questionId, ticketId },
      })),
    }
  }
  const s = await renderShell(projectManifest(client), 135, 40)
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.click('Specification')
    await s.waitFor('Waiting for answer')
    expect(s.screen().match(/Waiting for answer/g)).toHaveLength(1)
    await s.click('Log')
    await s.frame()
    expect(s.screen()).toContain('Task invocations')
    await s.click('Waiting for answer')
    await s.waitFor('Should the UART enable parity?')
    expect(s.screen()).toContain('Reply')
  } finally {
    s.close()
    await client.close()
  }
})

async function escalationFixture(actions?: ('extend' | 'verify')[]) {
  const project = await openTicketProject('UART parity')
  const { client, state, ticketId } = project
  shellProject = project
  const question = escalate(state, ticketId, 'Repair limit reached')
  const thread = state.tickets.get(ticketId)
  if (!thread.ticket.escalation) throw Error('Expected escalation')
  thread.ticket.escalation.actions = actions
  thread.ticket.repairRounds = 5
  save(state, thread)
  let holdQuestion: (() => Promise<void>) | undefined
  let holdAnswer: (() => Promise<void>) | undefined
  let preflight: { snapshot: () => void; ticket: () => void } | undefined
  const submitAnswer = mock<typeof client.tickets.submitAnswer>(
    async (request) => {
      await holdAnswer?.()
      return request.intervention?.kind === 'verify'
        ? recordAnswer(state, request, undefined, () => {
            // This test checks which evidence the dialog submits, without a handback.
          })
        : client.tickets.submitAnswer(request)
    },
  )
  let observer = false
  let displayedWorkId: string | undefined
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        emit = listener
        return client.subscribe(listener)
      },
      async getSnapshot(options) {
        const view = await client.getSnapshot(options)
        if (!options?.signal) preflight?.snapshot()
        return observer ? { ...view, access: 'read_only' as const } : view
      },
      tickets: {
        ...client.tickets,
        submitAnswer,
        async getTicket(id, options) {
          const current = await client.tickets.getTicket(id, options)
          if (id === ticketId && !options?.signal) preflight?.ticket()
          return current
        },
        async getQuestion(id, options) {
          const current = await client.tickets.getQuestion(id, options)
          if (id === question.id && !options?.signal) await holdQuestion?.()
          return id === question.id && displayedWorkId
            ? {
                ...current,
                context: { ...current.context, workId: displayedWorkId },
              }
            : current
        },
      },
    }),
    90,
    26,
  )
  async function refresh() {
    const { revision } = await client.getSnapshot()
    await act(async () =>
      emit({ type: 'project.changed', revision, areas: ['tickets'] }),
    )
  }
  return {
    ...s,
    questionId: question.id,
    question: () => client.tickets.getQuestion(question.id),
    ticket: () => client.tickets.getTicket(ticketId),
    messages: () => client.tickets.listMessages({ ticketId }),
    submitAnswer,
    holdNextQuestion(read?: () => Promise<void>) {
      holdQuestion = read
    },
    observePreflight(snapshot: () => void, ticket: () => void) {
      preflight = { snapshot, ticket }
    },
    holdNextAnswer(read: () => Promise<void>) {
      holdAnswer = read
    },
    async connection(state: 'reconnecting' | 'connected') {
      await act(async () => emit({ type: 'connection.changed', state }))
    },
    async changeActions(actions: ('extend' | 'verify')[]) {
      const current = state.tickets.get(ticketId)
      if (!current.ticket.escalation) throw Error('Expected escalation')
      current.ticket.escalation.actions = actions
      save(state, current)
      await refresh()
    },
    async projectQuestionWorkId(workId: string) {
      displayedWorkId = workId
      await refresh()
    },
    revoke: () => {
      observer = true
    },
    async open() {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('  UART parity', 3)
      await s.frame()
    },
    async close() {
      s.close()
      await client.close()
    },
  }
}

async function replyToQuestion(s: Awaited<ReturnType<typeof renderShell>>) {
  await s.waitFor('Reply')
  const row = s
    .screen()
    .split('\n')
    .findLastIndex((line) => line.includes(`${cod.reply} Reply`))
  await s.click('Reply', 1, Math.max(0, row))
}

test('Escalation leaves work waiting on dismissal and bounds extra attempts', async () => {
  const s = await escalationFixture(['extend', 'verify'])
  try {
    await s.open()
    await s.click('Verify')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Verify worktree')
    await s.click('Extend')
    await s.click('Leave waiting')
    expect((await s.ticket()).escalation).not.toBeNull()
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.click('Extend')
    expect(s.screen()).toContain('Additional attempts')
    for (const key of '101') await s.key(key)
    await s.click('Authorize')
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.key('BACKSPACE')
    await s.key('0')
    await s.key('RETURN')
    await s.waitFor('Additional attempts', false)
    expect(s.submitAnswer).toHaveBeenCalledTimes(1)
    expect((await s.ticket()).escalation).toBeNull()
    expect(s.submitAnswer.mock.calls[0]?.[0]).toMatchObject({
      questions: [{ questionId: s.questionId }],
      content: 'Authorize 100 more attempts.',
      intervention: { kind: 'extend', attempts: 100 },
    })
  } finally {
    await s.close()
  }
})

for (const commit of [undefined, 'a'.repeat(40)]) {
  test(`Escalation verifies the ${commit ? 'full prior commit' : 'edited worktree'}`, async () => {
    const s = await escalationFixture(['verify'])
    try {
      await s.open()
      expect(s.screen()).not.toContain('Extend')
      await s.click('Verify')
      expect(s.screen()).toContain('Full prior commit ID')
      if (commit) {
        await s.key('a')
        await s.click('Verify commit')
        expect(s.submitAnswer).not.toHaveBeenCalled()
        for (const key of commit.slice(1)) await s.key(key)
      }
      await s.click(commit ? 'Verify commit' : 'Verify worktree')
      await s.waitFor('Full prior commit ID', false)
      expect(s.submitAnswer).toHaveBeenCalledTimes(1)
      expect((await s.ticket()).escalation).toBeNull()
      const request = s.submitAnswer.mock.calls[0]?.[0]
      expect(request?.content.trim()).toBeTruthy()
      expect(request?.questions).toHaveLength(1)
      expect(request?.intervention).toEqual(
        commit ? { kind: 'verify', commit } : { kind: 'verify' },
      )
    } finally {
      await s.close()
    }
  })
}

test('Escalation without actions accepts only plain guidance through Reply', async () => {
  const s = await escalationFixture()
  try {
    await s.open()
    expect(s.screen()).not.toContain('Extend')
    expect(s.screen()).not.toContain('Verify')
    await replyToQuestion(s)
    await s.waitFor('Your guidance')
    expect(s.screen()).not.toContain('Add question')
    for (const key of 'retry') await s.key(key)
    await s.key('RETURN')
    await s.waitFor('Your guidance', false)
    expect(s.submitAnswer.mock.calls[0]?.[0].content).toBe('retry')
    expect(s.submitAnswer.mock.calls[0]?.[0].intervention).toBeUndefined()
  } finally {
    await s.close()
  }
})

test('Escalation rechecks manager access before verification', async () => {
  const s = await escalationFixture(['verify'])
  try {
    await s.open()
    await s.click('Verify')
    s.revoke()
    await s.click('Verify worktree')
    await s.waitFor('Another client manages this project.')
    expect(s.submitAnswer).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('A held escalation intervention needs fresh confirmation after reconnect', async () => {
  const s = await escalationFixture(['extend'])
  const extendVisible = (frame: string) =>
    frame
      .split('\n')
      .some((line) => line.includes('│') && line.includes('Extend'))
  const captured = Promise.withResolvers<void>()
  const snapshot = Promise.withResolvers<void>()
  const ticket = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    await s.open()
    const original = await s.ticket()
    const { context, messageId } = await s.question()
    const before = await s.messages()
    s.observePreflight(snapshot.resolve, ticket.resolve)
    s.holdNextQuestion(() => {
      captured.resolve()
      return release.promise
    })
    await s.click('Extend')
    await s.key('2')
    await s.click('Authorize')
    await Promise.all([captured.promise, snapshot.promise, ticket.promise])
    await s.connection('reconnecting')
    await s.waitFor('Reconnecting to project')
    await s.waitFor('Additional attempts', false)
    await s.waitFor(extendVisible, false)
    await s.connection('connected')
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await act(async () => release.resolve())
    s.holdNextQuestion()
    await s.waitFor(extendVisible)
    expect(s.submitAnswer).not.toHaveBeenCalled()
    expect((await s.ticket()).escalation).toEqual(original.escalation)

    await s.click('Extend')
    await s.waitFor('Additional attempts')
    await s.key('2')
    await s.click('Authorize')
    await s.waitFor('Additional attempts', false)
    expect(s.submitAnswer.mock.calls).toEqual([
      [
        {
          questions: [
            {
              questionId: s.questionId,
              workId: context.workId,
              revision: context.revision,
            },
          ],
          content: 'Authorize 2 more attempts.',
          intervention: { kind: 'extend', attempts: 2 },
        },
      ],
    ])
    expect(await s.ticket()).toMatchObject({
      id: original.id,
      context: original.context,
      discussionTurns: original.discussionTurns,
      repairRounds: original.repairRounds,
      escalation: null,
    })
    expect(await s.question()).toMatchObject({
      context,
      messageId,
      answer: { author: { type: 'user' }, authorization: null },
    })
    expect((await s.messages()).items.map((message) => message.id)).toEqual(
      before.items.map((message) => message.id),
    )
  } finally {
    release.resolve()
    await s.close()
  }
})

test('A refreshed escalation withdraws an open intervention whose action changed', async () => {
  const s = await escalationFixture(['extend'])
  try {
    await s.open()
    await s.click('Extend')
    await s.waitFor('Additional attempts')
    await s.key('3')
    await s.changeActions(['verify'])
    await s.waitFor('Additional attempts', false)
    await s.waitFor('Extend', false)
    await s.waitFor('Group Chat › Message')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
    await s.waitFor('Verify')
    expect(s.submitAnswer).not.toHaveBeenCalled()
    expect((await s.ticket()).escalation?.actions).toEqual(['verify'])
    await s.click('Verify')
    await s.waitFor('Full prior commit ID')
    await s.projectQuestionWorkId('replacement-worktree')
    await s.waitFor('Full prior commit ID', false)
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.click('Verify')
    await s.waitFor('Full prior commit ID')
    await s.waitFor('replacement-worktree')
    await s.key('ESCAPE')
    expect(s.submitAnswer).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('A rejected escalation restores composer focus if its action is withdrawn', async () => {
  const s = await escalationFixture(['extend'])
  const response = Promise.withResolvers<void>()
  s.holdNextAnswer(() => response.promise)
  try {
    await s.open()
    await s.click('Extend')
    await s.key('2')
    await s.click('Authorize')
    await s.waitFor(() => s.submitAnswer.mock.calls.length === 1)
    await act(async () => response.reject(Error('Intervention rejected')))
    await s.waitFor('Intervention rejected')
    expect((await s.ticket()).escalation?.actions).toEqual(['extend'])
    expect(s.screen()).toContain('Additional attempts')

    await s.changeActions(['verify'])
    await s.waitFor('Additional attempts', false)
    await s.waitFor('Intervention rejected', false)
    await s.waitFor(/Group Chat › Message[^\n]*Send[^\n]*New line/)
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
    expect(s.screen()).not.toContain('Extend')
    await s.waitFor('Verify')
    expect(s.submitAnswer).toHaveBeenCalledTimes(1)
  } finally {
    response.resolve()
    await s.close()
  }
})

for (const outcome of ['success', 'failure'] as const) {
  test(`A late escalation ${outcome} leaves the reopened ticket draft alone`, async () => {
    const s = await escalationFixture(['extend'])
    const release = Promise.withResolvers<void>()
    s.holdNextAnswer(() => release.promise)
    try {
      await s.open()
      await s.click('Extend')
      await s.key('2')
      await s.click('Authorize')
      await s.waitFor(() => s.submitAnswer.mock.calls.length === 1)
      await s.connection('reconnecting')
      await s.waitFor('Additional attempts', false)
      await s.connection('connected')
      await s.waitFor('Reconnecting to project', false)
      await s.waitFor('Refreshing project', false)
      await s.click('View')
      await s.click('Task Manager')
      await s.open()
      await s.click('Message or @mention')
      const draft = 'Newer guidance'
      await act(async () =>
        s.ui.renderer.currentFocusedEditor?.insertText(draft),
      )
      await s.waitFor(draft)
      await act(async () => {
        if (outcome === 'success') release.resolve()
        else release.reject(Error('Obsolete intervention error'))
      })
      if (outcome === 'success') await s.waitFor('Authorize 2 more attempts.')
      else await s.frame()
      expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
      expect(s.screen()).not.toContain('Additional attempts')
      expect(s.screen()).not.toContain('Obsolete intervention error')
      expect(s.submitAnswer).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await s.close()
    }
  })
}

test('Group Chat answers an open user question through Reply', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, questionId } = project
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  UART parity', 3)
    await s.frame()
    await replyToQuestion(s)
    await s.waitFor('Your answer')
    for (const k of 'yes') await s.key(k)
    await s.key('RETURN')
    await s.waitFor('User answered ·')
    expect((await client.tickets.getQuestion(questionId)).status).toBe(
      'answered',
    )
    await s.waitFor(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test.skipIf(process.platform !== 'linux')(
  'Reopening the TUI restores parallel UART work and answers Lint without restarting DV',
  async () => {
    await using project = await openUartDetachProject()
    const { dv, lint, frame, question: prompt } = uartDetach
    const answer = 'Use an active-low reset.'
    const reads: {
      id: string
      request: Parameters<ProjectClient['tools']['readLog']>[1]
      chunk?: LogChunk
    }[] = []
    function recordLogs(client: ProjectClient) {
      const readLog = client.tools.readLog
      client.tools.readLog = async (id, request, options) => {
        const entry: (typeof reads)[number] = { id, request }
        reads.push(entry)
        const chunk = await readLog(id, request, options)
        entry.chunk = chunk
        return chunk
      }
      return client
    }
    async function observe<T>(
      description: string,
      check: () => Promise<T | null | undefined>,
    ) {
      const deadline = performance.now() + 8000
      do {
        const value = await check()
        if (value != null) return value
        await Bun.sleep(25)
      } while (performance.now() < deadline)
      throw Error(`Timed out waiting for ${description}`)
    }
    async function view(
      s: Awaited<ReturnType<typeof renderShell>>,
      label: string,
    ) {
      await s.click('View')
      await s.click(label)
    }
    const client = recordLogs(project.client)
    const initial = await client.getSnapshot()
    expect(initial.access).toBe('manager')
    expect(initial.execution).toBeNull()
    expect(initial.hasExecutionHistory).toBe(false)

    const before = await (async () => {
      const first = await renderShell(projectRoutes(client), 150, 42)
      try {
        await view(first, 'Flow execution')
        await first.waitFor('Simulation')
        await first.key('p', true)
        await first.click('Execute')
        await first.waitFor('Run 2 · Reuse 0 · Skipped 0 · Blocked 0')
        for (const name of ['Simulation', 'Lint'])
          await first.waitFor(new RegExp(`${name} +[^\\n]*Run +[^\\n]*Manual`))
        const confirm = () =>
          first.ui.renderer.root.findDescendantById('execute-confirm')
        await first.waitFor(() => confirm()?.focusable === true)
        const button = confirm()
        if (!button) throw Error('Missing Execute confirmation')
        await act(async () => {
          await first.ui.mockMouse.click(button.screenX + 1, button.screenY)
        })

        const { execution, pendingTickets, tools } = await observe(
          'concurrent DV simulator output and Lint question',
          async () => {
            const snapshot = await client.getSnapshot()
            return snapshot.execution?.steps[dv]?.status === 'running' &&
              snapshot.execution.steps[lint]?.status === 'waiting' &&
              snapshot.pendingTickets.some((ticket) => ticket.needsUserReply) &&
              snapshot.tools.some(
                (call) => call.stepId === dv && call.lastLogAt,
              )
              ? snapshot
              : null
          },
        )
        const executionId = execution?.execution.id
        const dvRunId = execution?.steps[dv]?.currentRunId
        const lintRunId = execution?.steps[lint]?.currentRunId
        const [call] = tools
        const [pending] = pendingTickets
        if (
          !execution ||
          !executionId ||
          !dvRunId ||
          !lintRunId ||
          !call ||
          !pending
        )
          throw Error('Missing concurrent UART identities')
        expect(execution.execution.scope).toEqual({
          type: 'selected',
          stepIds: [dv, lint],
        })
        expect(Object.keys(execution.steps).sort()).toEqual([dv, lint].sort())
        const ticket = await client.tickets.getTicket(pending.id)
        const [questionId] = ticket.openQuestions
        if (!questionId) throw Error('No open Lint question')
        expect(ticket).toMatchObject({
          executionId,
          flow: project.flow,
          title: prompt,
          needsUserReply: true,
          openQuestions: [questionId],
        })
        const question = await client.tickets.getQuestion(questionId)
        const dvRun = await client.execution.getStepRun(dvRunId)
        const lintRun = await client.execution.getStepRun(lintRunId)
        const [invocation] = (
          await client.execution.listInvocations({ stepRunId: lintRunId })
        ).items
        const pid = await observe('simulator PID', () =>
          project.framePid('initial'),
        )
        expect(pid).toMatch(/^[1-9]\d*$/)
        expect(dvRun.workId).not.toBe(lintRun.workId)
        expect(call).toMatchObject({
          executionId,
          stepId: dv,
          tool: 'simulator',
          retryOf: null,
          status: 'running',
        })
        expect(question).toMatchObject({
          ticketId: ticket.id,
          content: prompt,
          status: 'open',
          blocking: true,
          asker: { type: 'step', stepId: lint },
          context: {
            stepRunId: lintRunId,
            workId: lintRun.workId,
            revision: lintRun.revision,
          },
        })
        if (!invocation) throw Error('Missing waiting Lint invocation')
        expect(invocation).toMatchObject({
          status: 'waiting',
          waitingQuestion: { questionId, ticketId: ticket.id },
        })
        expect(project.prompts).toHaveLength(1)
        expect(reads).toHaveLength(0)
        return { executionId, dvRun, lintRun, invocation, call, question, pid }
      } finally {
        try {
          await first.close()
        } finally {
          await client.close()
        }
      }
    })()

    // No renderer or client is attached while this frame is emitted.
    await project.requestFrame('detached')
    expect(
      await observe('detached frame', () => project.framePid('detached')),
    ).toBe(before.pid)
    expect(project.prompts).toHaveLength(1)
    const reopened = recordLogs(await project.connect())
    try {
      const s = await renderShell(projectRoutes(reopened), 150, 42)
      const { executionId, dvRun, lintRun, invocation, call, question, pid } =
        before
      async function sameRunningSimulator() {
        expect((await reopened.tools.listCalls()).map((row) => row.id)).toEqual(
          [call.id],
        )
        expect(await reopened.tools.getCall(call.id)).toMatchObject({
          executionId,
          taskInvocationId: call.taskInvocationId,
          retryOf: null,
          status: 'running',
        })
        expect(await reopened.execution.getStepRun(dvRun.id)).toEqual(dvRun)
        expect(
          (await reopened.execution.listInvocations({ stepRunId: dvRun.id }))
            .items,
        ).toMatchObject([
          {
            id: call.taskInvocationId,
            status: 'running',
            toolCallIds: [call.id],
          },
        ])
        expect(await project.starts()).toEqual([pid])
      }
      try {
        expect(reopened.info.id).not.toBe(client.info.id)
        expect(reopened.info.access).toBe('manager')
        const snapshot = await reopened.getSnapshot()
        expect(snapshot.session).toEqual(initial.session)
        expect(snapshot.execution).toMatchObject({
          execution: { id: executionId, flow: project.flow, status: 'running' },
          steps: {
            [dv]: { currentRunId: dvRun.id, status: 'running' },
            [lint]: { currentRunId: lintRun.id, status: 'waiting' },
          },
        })
        expect(snapshot.pendingTickets).toMatchObject([
          { id: question.ticketId, executionId, needsUserReply: true },
        ])
        expect(await reopened.tickets.getQuestion(question.id)).toEqual(
          question,
        )
        expect(
          (await reopened.execution.listInvocations({ stepRunId: lintRun.id }))
            .items,
        ).toEqual([invocation])
        await sameRunningSimulator()

        await view(s, 'Flow execution')
        await s.click('Simulation')
        await s.waitFor(/DV \/ Simulation[^\n]*\n[^\n]*Running/)
        await s.click('Lint')
        await s.waitFor('Waiting for answer')
        await view(s, 'Task Manager')
        await s.waitFor(/dv\.sim +simulator[^\n]*running/)
        expect(reads).toHaveLength(0)
        expect(s.screen()).not.toContain(frame.detached)
        await s.click(dv)
        await s.waitFor(frame.detached, true, 5000)
        expect(s.screen()).toContain(frame.initial)
        const tail = reads[0]?.chunk
        expect(reads[0]).toMatchObject({ id: call.id, request: { tail: 200 } })
        if (!tail) throw Error('Missing initial simulator tail')
        expect(tail.text).toContain(frame.detached)
        expect(tail.text).not.toContain('UART startup preamble')
        expect(tail.previous).toBeTruthy()

        await project.requestFrame('following')
        await s.waitFor(frame.following, true, 5000)
        expect(
          reads.find((read) => read.chunk?.text.includes(frame.following)),
        ).toMatchObject({ id: call.id, request: { after: tail.next } })

        await view(s, 'Group Chat')
        await s.click(`  ${prompt}`, 3)
        await replyToQuestion(s)
        await s.waitFor('Your answer')
        await act(async () => s.ui.mockInput.pasteBracketedText(answer))
        await s.key('RETURN')
        await s.waitFor('User answered ·', true, 5000)
        const accepted = await reopened.tickets.getQuestion(question.id)
        expect(accepted).toMatchObject({
          status: 'answered',
          ticketId: question.ticketId,
          context: question.context,
          answer: {
            author: { type: 'user' },
            content: answer,
            targets: [
              {
                questionId: question.id,
                workId: question.context.workId,
                revision: question.context.revision,
              },
            ],
          },
        })
        const lintApproval = await observe(
          'Lint continuation at its manual gate',
          async () =>
            (await reopened.getSnapshot()).pendingApprovals.find(
              (approval) => approval.ref.stepRunId === lintRun.id,
            ),
        )
        expect(lintApproval.gate).toBe('manual')
        expect(
          (await reopened.execution.listInvocations({ stepRunId: lintRun.id }))
            .items,
        ).toMatchObject([{ id: invocation.id, status: 'completed' }])
        expect(project.prompts).toHaveLength(2)
        expect(JSON.parse(project.prompts[1] ?? '{}').history).toMatchObject([
          { text: project.ask, feedback: { result: { answer } } },
        ])
        await sameRunningSimulator()

        await view(s, 'Task Manager')
        await s.waitFor(/dv\.sim +simulator[^\n]*running/)
        await s.click(dv)
        await s.waitFor(frame.following, true, 5000)
        await project.requestFrame('answered')
        await s.waitFor(frame.answered, true, 5000)
        expect(
          await observe('post-answer frame PID', () =>
            project.framePid('answered'),
          ),
        ).toBe(pid)
        await sameRunningSimulator()
        expect(reads.every((read) => read.id === call.id)).toBe(true)

        await project.release()
        const dvApproval = await observe(
          'DV result at its manual gate',
          async () =>
            (await reopened.getSnapshot()).pendingApprovals.find(
              (approval) => approval.ref.stepRunId === dvRun.id,
            ),
        )
        expect(dvApproval.gate).toBe('manual')
        expect(await reopened.tools.getCall(call.id)).toMatchObject({
          status: 'completed',
          exitCode: 0,
          retryOf: null,
        })
        expect(
          (await reopened.tools.listHistory()).items.map((c) => c.id),
        ).toEqual([call.id])
        expect(await project.starts()).toEqual([pid])
        expect(
          (await reopened.execution.listStepRuns({ executionId })).items
            .map((run) => run.id)
            .sort(),
        ).toEqual([dvRun.id, lintRun.id].sort())
      } finally {
        await s.close()
      }
    } finally {
      await reopened.close()
    }
  },
  60000,
)

test('Group Chat counts only answer targets that require application', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const q = await client.tickets.getQuestion(project.questionId)
  const answer = await client.tickets.submitAnswer({
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
    content: 'Use even parity',
  })
  const target = answer.targets[0]
  if (!target) throw Error('Missing answer target')
  const applied = { ...target, application: 'applied' as const }
  const skipped = {
    ...target,
    questionId: 'q2',
    application: 'not_required' as const,
  }
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        async listMessages(request, options) {
          const page = await client.tickets.listMessages(request, options)
          return {
            ...page,
            items: page.items.map((message) => ({
              ...message,
              answers: [
                {
                  ...answer,
                  targets: [applied, skipped, { ...target, questionId: 'q3' }],
                },
                { ...answer, id: 'complete', targets: [applied] },
                { ...answer, id: 'info', targets: [skipped] },
              ],
            })),
          }
        },
      },
    }),
    135,
    44,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor(`${cod.pie_chart} Applied 1/2`)
    expect(s.screen()).toContain(`${cod.pass} Applied`)
    expect(s.screen().match(/Applied/g)).toHaveLength(2)
    expect(s.screen()).not.toContain(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat preserves the answer when one selected revision changes', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const q = await client.tickets.getQuestion(project.questionId)
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  let changed = false
  let closed = false
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        submitAnswer,
        sendMessage,
        async getTicket(id, options) {
          const ticket = await client.tickets.getTicket(id, options)
          return { ...ticket, openQuestions: [...ticket.openQuestions, 'q2'] }
        },
        async getQuestion(id, options) {
          if (id === q.id && closed) return { ...q, status: 'closed' }
          if (id !== 'q2') return client.tickets.getQuestion(id, options)
          return {
            ...q,
            id,
            content: 'Confirm baud rate?',
            context: {
              stepRunId: 'dv-run',
              workId: 'dv-worktree',
              revision: changed
                ? 'changed-dv-revision'
                : 'original-dv-revision',
            },
          }
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  UART parity', 3)
    await s.frame()
    await replyToQuestion(s)
    await s.click('Add question')
    await s.frame()
    await s.click('Confirm baud rate')
    await s.frame()
    expect(s.screen()).toContain('Answering 2 questions')
    expect(s.screen()).toContain('Worktree dv-worktree')
    expect(s.screen()).toContain('Revision original-dv-revision')
    await s.click('Your answer')
    for (const k of 'yes') await s.key(k)
    changed = true
    await s.key('RETURN')
    await s.waitFor('A question changed')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(s.screen()).toContain('Answering 1 question')
    expect(s.screen()).toContain('Excluded: Confirm baud rate?')
    expect(s.screen()).toContain('Revision original-dv-revision')
    expect(s.screen()).toContain(`Worktree ${q.context.workId}`)
    expect(s.screen()).toContain(`Revision ${q.context.revision}`)
    expect(s.screen()).toContain('yes')
    closed = true
    await s.click('Confirm answer')
    await s.waitFor('No eligible questions remain.')
    expect(s.screen()).toContain('Excluded: Should the UART enable parity?')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('yes')
    await s.key('RETURN')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat reviews an atomic answer conflict before confirming the open survivor', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, state, ticketId, questionId } = project
  const ticket = await client.tickets.getTicket(ticketId)
  const primary = await client.tickets.getQuestion(questionId)
  const related = await client.tickets.createFeedback({
    context: ticket.context,
    target: { kind: 'step' },
    intent: 'discuss',
    content: 'UART baud rate',
  })
  const other = askQuestion(state, related.id, {
    asker: ticket.recipient,
    recipient: ticket.requester,
    content: 'Confirm baud rate?',
    blocking: false,
  })
  const target = (q: typeof primary) => ({
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  })
  const draft = 'Use even parity and 115200.'
  const prior = 'Already decided: use 9600.'
  const late = 'Historical note, not a decision.'
  const submitAnswer = mock(client.tickets.submitAnswer).mockImplementationOnce(
    async (request) => {
      // Simulate a decision arriving after the UI preflight but before the
      // atomic request checks its selected questions.
      recordAnswer(state, { questions: [target(other)], content: prior })
      return client.tickets.submitAnswer(request)
    },
  )
  const sendMessage = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, submitAnswer, sendMessage },
    }),
    135,
    42,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.click('  UART parity', 3)
    async function replyTo(content: string) {
      await s.waitFor(content)
      const row = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes(content))
      await s.click('Reply', 1, row - 1)
    }
    await replyTo(primary.content)
    await s.click('Add question')
    await s.click(other.content)
    await s.waitFor('Answering 2 questions')
    await s.click('Your answer')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(draft)
    })
    await s.key('RETURN')
    await s.waitFor('Confirm answer')
    expect(s.screen()).toContain(
      `Excluded: ${other.content} · Already answered`,
    )
    expect(s.screen()).toContain(`Worktree ${primary.context.workId}`)
    expect(s.screen()).toContain(`Revision ${primary.context.revision}`)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    expect((await client.tickets.getQuestion(primary.id)).status).toBe('open')
    const settled = (await client.tickets.getQuestion(other.id)).answer
    expect(settled?.content).toBe(prior)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(primary), target(other)] }],
    ])
    expect(sendMessage).not.toHaveBeenCalled()

    await s.key('END')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('!')
    })
    const revisedDraft = `${draft}!`
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(revisedDraft)
    await s.click('Confirm answer')
    await s.waitFor('Answering 1 question', false)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(primary), target(other)] }],
      [{ content: revisedDraft, questions: [target(primary)] }],
    ])
    expect((await client.tickets.getQuestion(primary.id)).answer?.content).toBe(
      revisedDraft,
    )
    await s.click('  UART baud rate', 3)
    await s.waitFor(prior)
    await replyTo(other.content)
    await s.waitFor(`Reply to rtl.spec · ${other.content}`)
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(late)
    })
    await s.key('RETURN')
    await s.waitFor('Reply to rtl.spec', false)
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      ticketId: related.id,
      replyTo: other.messageId,
      content: late,
    })
    const history = await client.tickets.listMessages({ ticketId: related.id })
    expect(history.items).toContainEqual(
      expect.objectContaining({ replyTo: other.messageId, content: late }),
    )
    expect(submitAnswer).toHaveBeenCalledTimes(2)
    expect((await client.tickets.getQuestion(other.id)).answer).toEqual(settled)
  } finally {
    await s.close()
    await client.close()
  }
})

test('Group Chat reviews a settled cross-worktree selection before recording the intended answer', async () => {
  await using project = await openUartRepairProject()
  const { client, state, original, replacement } = project
  expect(original.workId).not.toBe(replacement.workId)
  expect(original.revision).not.toBe(replacement.revision)
  const context = (run: StepRun) => ({
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  })
  async function seed(run: StepRun, title: string, content: string) {
    const ticket = await client.tickets.createFeedback({
      context: context(run),
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    // Fixture setup seeds the agent's question; user decisions use real IPC.
    return askQuestion(state, ticket.id, {
      asker: ticket.recipient,
      recipient: ticket.requester,
      content,
      blocking: false,
    })
  }
  const intended = await seed(
    replacement,
    'Parity on the repair checkout',
    'Enable even parity in the repair?',
  )
  const settled = await seed(
    original,
    'Parity on the original checkout',
    'Enable even parity in the original?',
  )
  const target = (q: typeof intended) => ({
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  })
  const draft = 'Use even parity.'
  const prior = 'Keep parity disabled here.'
  const late = 'Historical parity note.'
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, submitAnswer, sendMessage },
    }),
    155,
    45,
  )
  try {
    await s.click('Ask Assistant')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.id === 'assistant-prompt',
    )
    await s.key('p', true)
    await s.waitFor('Search commands')
    for (const key of 'group chat') await s.key(key)
    await s.waitFor('Group Chat')
    await s.key('RETURN')
    await s.waitFor('All messages')
    async function replyTo(content: string) {
      await s.waitFor(content)
      const row = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes(content))
      await s.click('Reply', 1, row - 1)
    }
    await s.click('  Parity on the repair checkout', 3)
    await replyTo(intended.content)
    await s.waitFor(`Revision ${replacement.revision}`)
    expect(s.screen()).toContain(`Worktree ${replacement.workId}`)
    await s.click('Add question')
    await s.click(settled.content)
    await s.waitFor('Answering 2 questions')
    expect(s.screen()).toContain(`Worktree ${original.workId}`)
    expect(s.screen()).toContain(`Revision ${original.revision}`)
    await s.click('Your answer')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(draft)
    })
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    // One manager: this is a separate public IPC decision outside the UI wrapper.
    await act(async () => {
      await client.tickets.submitAnswer({
        questions: [target(settled)],
        content: prior,
      })
    })
    const closed = await client.tickets.getQuestion(settled.id)
    expect(closed).toMatchObject({
      status: 'answered',
      answer: {
        content: prior,
        targets: [expect.objectContaining(target(settled))],
      },
    })
    const open = await client.tickets.getQuestion(intended.id)
    expect(open.status).toBe('open')
    await s.key('RETURN')
    await s.waitFor('Confirm answer')
    expect(s.screen()).toContain(
      `Excluded: ${settled.content} · Already answered`,
    )
    expect(s.screen()).toContain('Answering 1 question')
    expect(s.screen()).toContain(`Worktree ${replacement.workId}`)
    expect(s.screen()).toContain(`Revision ${replacement.revision}`)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(await client.tickets.getQuestion(intended.id)).toEqual(open)
    expect(await client.tickets.getQuestion(settled.id)).toEqual(closed)

    await s.click('Confirm answer')
    await s.waitFor('Answering 1 question', false)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(intended)] }],
    ])
    const saved = await client.tickets.getQuestion(intended.id)
    expect(saved).toMatchObject({
      status: 'answered',
      answer: {
        content: draft,
        targets: [expect.objectContaining(target(intended))],
      },
    })
    await s.click('  Parity on the original checkout', 3)
    await s.waitFor(prior)
    await replyTo(settled.content)
    await s.waitFor(`Reply to rtl.spec · ${settled.content}`)
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(late)
    })
    await s.key('RETURN')
    await s.waitFor('Reply to rtl.spec', false)
    await s.waitFor(late)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const history = await client.tickets.listMessages({
      ticketId: settled.ticketId,
    })
    expect(history.items).toContainEqual(
      expect.objectContaining({
        ticketId: settled.ticketId,
        replyTo: settled.messageId,
        content: late,
      }),
    )
    expect(submitAnswer).toHaveBeenCalledTimes(1)
    expect(await client.tickets.getQuestion(settled.id)).toEqual(closed)
    expect(await client.tickets.getQuestion(intended.id)).toEqual(saved)
  } finally {
    s.close()
  }
}, 20000)

test('Group Chat fences held replies and ticket pages across flow source changes', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, state, ticketId, questionId } = project
  const ticket = await client.tickets.getTicket(ticketId)
  const question = await client.tickets.getQuestion(questionId)
  const other = askQuestion(state, ticketId, {
    asker: ticket.recipient,
    recipient: ticket.requester,
    content: 'Confirm baud rate?',
    blocking: true,
  })
  const otherQuestion = await client.tickets.getQuestion(other.id)
  const initial = await client.getSnapshot()
  const selected = initial.selectedFlow
  if (!selected) throw Error('Missing selected flow')
  const alternate = {
    ...selected,
    flow: {
      ...selected.flow,
      key: { ...selected.flow.key, source: { kind: 'user' as const } },
    },
  }
  const preflight = Promise.withResolvers<typeof question>()
  const failedPage = Promise.withResolvers<void>()
  const stalePage = Promise.withResolvers<void>()
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  let selectedFlow = selected
  let heldPreflight = false
  let alternateReads = 0
  let revision = initial.revision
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
    async getSnapshot(options) {
      const snapshot = await client.getSnapshot(options)
      revision = Math.max(revision, snapshot.revision)
      return { ...snapshot, selectedFlow, revision }
    },
    tickets: {
      ...client.tickets,
      submitAnswer,
      sendMessage,
      async listTickets(request, options) {
        if (request?.flow?.source.kind === 'user') {
          const read = ++alternateReads
          await (read === 1 ? failedPage.promise : stalePage.promise)
          if (read === 1) throw Error('Alternate ticket page unavailable')
          return { items: [] }
        }
        return client.tickets.listTickets(request, options)
      },
      async getQuestion(id, options) {
        if (!options && id === questionId && !heldPreflight) {
          heldPreflight = true
          return preflight.promise
        }
        return client.tickets.getQuestion(id, options)
      },
    },
  }
  const changeFlow = (flow: typeof selected) =>
    act(async () => {
      selectedFlow = flow
      revision++
      for (const listener of listeners)
        listener({
          type: 'project.changed',
          revision,
          areas: ['workflow'],
        })
    })
  const s = await renderShell(projectManifest(uiClient), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor('UART parity')
    await s.click('Needs your reply')
    await s.click('  UART parity', 3)
    await s.waitFor(question.content)
    const questionRow = s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes(question.content))
    await s.click('Reply', 1, questionRow - 1)
    await s.click('Add question')
    await s.click('Confirm baud rate')
    await s.waitFor('Answering 2 questions')
    await s.click('Your answer')
    const text = 'Use even parity and 115200.'
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(text)
    })
    await s.waitFor(text)
    await s.key('RETURN')
    await s.waitFor(() => heldPreflight)

    await changeFlow(alternate)
    await s.waitFor(() => alternateReads === 1)
    await s.waitFor('Loading conversations')
    expect(s.screen()).not.toContain('UART parity')
    expect(s.screen()).not.toContain('Answering 2 questions')
    expect(s.screen()).not.toContain(text)
    await s.key('RETURN')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    await act(async () => failedPage.resolve())
    await s.waitFor('Unable to refresh Group Chat.')
    expect(s.screen()).not.toContain('UART parity')
    await s.click('Retry')
    await s.waitFor(() => alternateReads === 2)

    await changeFlow(selected)
    await s.waitFor('UART parity')
    await s.click('  UART parity', 3)
    await s.waitFor('Answering 2 questions')
    await act(async () => {
      stalePage.resolve()
      preflight.resolve(question)
    })
    await s.frame()
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(s.screen()).toContain(question.content)
    expect(s.screen()).toContain(otherQuestion.content)
    expect(s.screen()).toContain(text)
    await s.click(text)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(text)
    await s.key('RETURN')
    await s.waitFor('User answered 2 questions ·')
    const target = (q: typeof question) => ({
      questionId: q.id,
      workId: q.context.workId,
      revision: q.context.revision,
    })
    expect(submitAnswer.mock.calls).toEqual([
      [
        {
          content: text,
          questions: [target(question), target(otherQuestion)],
        },
      ],
    ])
    expect((await client.tickets.getQuestion(questionId)).status).toBe(
      'answered',
    )
    expect((await client.tickets.getQuestion(other.id)).status).toBe('answered')
  } finally {
    preflight.resolve(question)
    failedPage.resolve()
    stalePage.resolve()
    await s.close()
    await client.close()
  }
})

async function resolutionFixture(
  intent: 'discuss' | 'request_changes',
  overrides?: (client: ProjectClient) => ProjectClient,
  affected = false,
) {
  const project = await openUartAuthoringProject(affected ? 'affected' : true)
  shellProject = project
  const { client } = project
  const id = (await client.getSnapshot()).execution?.steps['rtl.spec']
    ?.currentRunId
  if (!id) throw Error('Missing run')
  const run = await client.execution.getStepRun(id)
  if (affected) {
    const result = await client.review.getResult({ stepRunId: id })
    await client.review.approve(result.ref)
    await until(() =>
      project.state.tools.live().some((call) => call.stepId === 'rtl.generate'),
    )
  }
  const ticket = await client.tickets.createFeedback({
    context: { stepRunId: id, workId: run.workId, revision: run.revision },
    target: { kind: 'step' },
    intent,
    content: 'Reset polarity',
  })
  const s = await renderShell(
    projectManifest(overrides?.(client) ?? client),
    overrides && !affected ? 78 : 120,
    overrides && !affected ? 23 : 32,
  )
  return {
    s,
    client,
    ticket,
    async open(action = 'Resolve') {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('  Reset polarity', 3)
      await s.frame()
      await s.click(action)
      await s.frame()
    },
  }
}
test('Group Chat previews a manual checkout repair without feedback', async () => {
  const proposal = {
    artifactId: 'reset_rtl',
    recipient: 'rtl.spec',
    reason: 'Reset is active low',
    change: 'Invert reset input',
    mode: 'manual',
  } as const
  let runId: string | undefined
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      tickets: {
        ...c.tickets,
        async getTicket(id) {
          const t = await c.tickets.getTicket(id)
          return {
            ...t,
            feedback: undefined,
            proposal: { ...proposal, revision: t.context.revision, runId },
          }
        },
      },
      review: {
        ...c.review,
        async previewRepair(id) {
          const t = await c.tickets.getTicket(id)
          const { stepRunId, revision } = t.context
          return {
            id: 'checkout-plan',
            ticketId: id,
            source: 'invocation',
            result: { stepRunId, revision },
            affectedRuns: [],
            repair: { kind: 'active', executionId: t.executionId },
          }
        },
        async confirmRepair(request) {
          expect(request.previewId).toBe('checkout-plan')
          runId = 'repair-run'
          const { stepRunId, revision } = ticket.context
          return {
            ticketId: ticket.id,
            source: 'invocation',
            original: { stepRunId, revision },
            executionId: ticket.executionId,
            stepRunId: runId,
          }
        },
      },
    }),
  )
  try {
    const pending = { ...proposal, revision: ticket.context.revision }
    for (const mode of ['auto', 'unattended'] as const)
      expect(
        resolutionAction({
          ...ticket,
          feedback: undefined,
          proposal: { ...pending, mode },
        }),
      ).toBeUndefined()
    for (const status of ['resolved', 'done'] as const)
      expect(
        resolutionAction({
          ...ticket,
          feedback: undefined,
          proposal: pending,
          status,
        }),
      ).toBeUndefined()
    await open('Preview repair')
    await s.waitFor('Checkout')
    const screen = s.screen()
    for (const value of [
      proposal.recipient,
      proposal.artifactId,
      proposal.reason,
      proposal.change,
      'Checkout',
      ticket.context.stepRunId,
      ticket.context.revision,
      'Start repair',
    ])
      expect(screen).toContain(value)
    await s.key('ESCAPE')
    expect(runId).toBeUndefined()
    await s.click('Preview repair')
    await s.waitFor('Checkout')
    await s.click('Start repair')
    await s.waitFor('Preview repair', false)
    expect(runId).toBe('repair-run')
    expect(s.screen()).not.toContain('Preview repair')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat closes a change request only after an explicit reason', async () => {
  const { s, client, ticket, open } = await resolutionFixture('request_changes')
  try {
    await open()
    await s.click('Close ticket')
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.decision,
    ).toBeUndefined()
    await s.click('Explain the decision')
    for (const k of 'verified') await s.key(k)
    await s.click('Close ticket')
    await s.waitFor('Group Chat › Resolve', false)
    await s.waitFor('Message or @mention', false)
    expect((await client.tickets.getTicket(ticket.id)).status).toBe('done')
    expect(s.screen()).toContain('verified')
    expect(s.screen()).not.toContain('Message or @mention')
    expect(s.screen()).not.toContain('Group Chat › Resolve')
  } finally {
    s.close()
    await client.close()
  }
})
test('Group Chat saves the repair decision, then requires preview and affected run choice', async () => {
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    undefined,
    true,
  )
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    for (const k of 'invert') await s.key(k)
    await s.click('Save and preview')
    await s.waitFor('Affected step')
    await s.key('ESCAPE')
    await s.frame()
    const saved = await client.tickets.getTicket(ticket.id)
    expect(saved.feedback?.decision?.outcome).toBe('repair')
    expect(saved.feedback?.repairRunId).toBeUndefined()
    expect(s.screen()).not.toContain('Start repair')
    await s.click('Preview repair')
    await s.frame()
    await s.click('Start repair')
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeUndefined()
    await s.click('Choose action')
    await s.click('Keep running')
    await s.click('Start repair')
    await s.waitFor('Preview repair', false)
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeTruthy()
  } finally {
    s.close()
    await client.close()
  }
})

for (const invalidation of ['reconnect', 'context'] as const) {
  test(`Group Chat drops a held feedback decision preflight after ${invalidation}`, async () => {
    const captured = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    let hold = false
    let changed = false
    const decide = mock(async () => {
      throw Error('Unexpected feedback write')
    })
    const { s, client, ticket, open } = await resolutionFixture(
      'discuss',
      (c) => ({
        ...c,
        subscribe(listener) {
          emit = listener
          return c.subscribe(listener)
        },
        tickets: {
          ...c.tickets,
          decideFeedback: decide,
          async getTicket(id, options) {
            const current = await c.tickets.getTicket(id, options)
            if (!options?.signal && hold) {
              hold = false
              captured.resolve()
              await release.promise
              return current
            }
            return changed
              ? {
                  ...current,
                  context: { ...current.context, workId: 'different-checkout' },
                }
              : current
          },
        },
      }),
    )
    try {
      await open()
      await s.click('Explain the decision')
      await s.key('x')
      hold = true
      await s.click('Close ticket')
      await captured.promise
      expect(s.screen()).toContain('Resolve ticket')
      if (invalidation === 'reconnect') {
        await act(async () =>
          emit({ type: 'connection.changed', state: 'reconnecting' }),
        )
        await s.waitFor('Reconnecting to project')
        await s.waitFor('Resolve ticket', false)
        await act(async () =>
          emit({ type: 'connection.changed', state: 'connected' }),
        )
      } else {
        changed = true
        const { revision } = await client.getSnapshot()
        await act(async () =>
          emit({ type: 'project.changed', revision, areas: ['tickets'] }),
        )
      }
      await s.waitFor('Resolve ticket', false)
      await act(async () => release.resolve())
      await s.frame()
      expect(decide).not.toHaveBeenCalled()
      expect(
        (await client.tickets.getTicket(ticket.id)).feedback?.decision,
      ).toBeUndefined()
    } finally {
      release.resolve()
      await s.close()
      await client.close()
    }
  })
}

async function reloadableResolution() {
  const reload = {
    emit: (() => {}) as Parameters<ProjectClient['subscribe']>[0],
    fail: false,
    hold: undefined as Promise<void> | undefined,
    change: (ticket: Ticket) => ticket,
    loaded: () => {},
  }
  const fixture = await resolutionFixture('discuss', (c) => ({
    ...c,
    subscribe(listener) {
      reload.emit = listener
      return c.subscribe(listener)
    },
    tickets: {
      ...c.tickets,
      async getTicket(id, options) {
        await reload.hold
        if (reload.fail) throw Error('Read failed')
        return reload.change(await c.tickets.getTicket(id, options))
      },
      // The last read of a reload, so its result is about to be published.
      async getResolution(id, options) {
        const result = await c.tickets.getResolution(id, options)
        reload.loaded()
        return result
      },
    },
  }))
  const { s, client } = fixture
  await s.click('View')
  await s.click('Group Chat')
  await s.click('  Reset polarity', 3)
  const action = () =>
    s.ui.renderer.root.findDescendantById('ticket-resolution')
  await s.waitFor(() => (action()?.width ?? 0) > 0)
  const { revision } = await client.getSnapshot()
  const changed = () =>
    reload.emit({ type: 'project.changed', revision, areas: ['tickets'] })
  return { ...fixture, reload, action, changed }
}

for (const decision of ['unchanged', 'changed'] as const) {
  test(`Group Chat handles a press between a reload and its render when the decision is ${decision}`, async () => {
    const { s, client, reload, action, changed } = await reloadableResolution()
    try {
      const button = action()
      if (!button) throw Error('Missing the ticket action.')
      const loaded = Promise.withResolvers<void>()
      reload.loaded = loaded.resolve
      reload.change = (ticket) => ({
        ...ticket,
        title: 'Reloaded title',
        context:
          decision === 'changed'
            ? { ...ticket.context, workId: 'different-checkout' }
            : ticket.context,
      })
      // React holds the reload's update until this scope ends, so the press
      // lands after the ticket was published and before it is shown.
      await act(async () => {
        changed()
        await loaded.promise
        await Bun.sleep(20)
        await s.ui.renderOnce()
        expect(s.screen()).not.toContain('Reloaded title')
        await s.ui.mockMouse.click(button.screenX + 1, button.screenY)
      })
      await s.waitFor('Reloaded title')
      await s.frame()
      if (decision === 'unchanged') await s.waitFor('Resolve ticket')
      else expect(s.screen()).not.toContain('Resolve ticket')
    } finally {
      await s.close()
      await client.close()
    }
  })
}

test('Group Chat withholds the ticket action after a failed reload and until a reconnect has read again', async () => {
  const { s, client, reload, action, changed } = await reloadableResolution()
  try {
    reload.fail = true
    await act(async () => changed())
    await s.waitFor('Retry')
    expect(action()).toBeUndefined()

    reload.fail = false
    await act(async () => changed())
    await s.waitFor(() => !!action())

    const release = Promise.withResolvers<void>()
    reload.hold = release.promise
    await act(async () =>
      reload.emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor(() => !action())
    await act(async () =>
      reload.emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.frame()
    expect(action()).toBeUndefined()
    await act(async () => release.resolve())
    await s.waitFor(() => !!action())
  } finally {
    await s.close()
    await client.close()
  }
})

test('Group Chat discards a held repair preview and requires a fresh affected choice after reconnect', async () => {
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  let forwardEvents = true
  const held = Promise.withResolvers<void>()
  const heldRun = Promise.withResolvers<void>()
  let previewed = false
  let runRead = false
  let holdRun = false
  let finalStart = false
  let phase = 'initial decision'
  let previewSource: StepRun | undefined
  const freshSourceRequests: string[] = []
  let freshSource: StepRun | undefined
  let acknowledged:
    | Awaited<ReturnType<ProjectClient['review']['confirmRepair']>>
    | undefined
  let confirmationError: unknown
  let refreshedRepairRunId: string | undefined
  const plans: Awaited<ReturnType<ProjectClient['review']['previewRepair']>>[] =
    []
  const decisions: Parameters<ProjectClient['tickets']['decideFeedback']>[0][] =
    []
  const confirmations: Parameters<
    ProjectClient['review']['confirmRepair']
  >[0][] = []
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      subscribe(listener) {
        emit = listener
        return c.subscribe((event) => {
          if (forwardEvents) listener(event)
        })
      },
      tickets: {
        ...c.tickets,
        async getTicket(id, options) {
          const current = await c.tickets.getTicket(id, options)
          if (options?.signal && acknowledged && id === acknowledged.ticketId)
            refreshedRepairRunId = current.feedback?.repairRunId
          return current
        },
        decideFeedback(request) {
          decisions.push(request)
          return c.tickets.decideFeedback(request)
        },
      },
      execution: {
        ...c.execution,
        async getStepRun(id, options) {
          const fresh = finalStart && !options?.signal
          if (fresh) freshSourceRequests.push(id)
          const run = await c.execution.getStepRun(id, options)
          if (fresh) freshSource = run
          else if (!options?.signal && id === plans[2]?.result.stepRunId)
            previewSource = run
          if (
            holdRun &&
            !options?.signal &&
            id === plans[1]?.result.stepRunId
          ) {
            holdRun = false
            runRead = true
            await heldRun.promise
          }
          return run
        },
      },
      review: {
        ...c.review,
        async previewRepair(id) {
          const plan = await c.review.previewRepair(id)
          plans.push(plan)
          if (plans.length === 1) {
            previewed = true
            await held.promise
          }
          return plan
        },
        async confirmRepair(request) {
          confirmations.push(request)
          try {
            acknowledged = await c.review.confirmRepair(request)
            return acknowledged
          } catch (error) {
            confirmationError = error
            throw error
          }
        },
      },
    }),
    true,
  )
  const resolutionControl = () =>
    s.ui.renderer.root.findDescendantById('ticket-resolution')
  async function reconnect(dismissed: string) {
    // Use real snapshots for both synthetic reconnects. Do not resume a stream
    // with dropped metrics revisions mid-gesture; the final ACK drives reload.
    forwardEvents = false
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor('Reconnecting to project')
    await s.waitFor(dismissed, false)
    await s.waitFor('Start repair', false)
    await s.waitFor(() => !!resolutionControl(), false)
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await s.waitFor(() => !!resolutionControl())
    await s.waitFor('Preview repair')
  }
  const readyToPreview = () => resolutionControl()?.focusable === true
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await s.waitFor(() => previewed)
    await s.waitFor('Loading preview...')
    phase = 'held preview reconnect'
    await reconnect('Loading preview...')
    await act(async () => held.resolve())
    await s.waitFor('Preview repair')
    await s.waitFor(readyToPreview)
    expect(s.screen()).not.toContain('Start repair')
    expect(plans).toHaveLength(1)
    expect(confirmations).toEqual([])
    expect(decisions).toEqual([
      {
        ticketId: ticket.id,
        context: ticket.context,
        outcome: 'repair',
        reason: 'x',
      },
    ])
    expect((await client.tickets.getTicket(ticket.id)).feedback).toMatchObject({
      decision: decisions[0],
    })

    phase = 'held Stop preflight'
    await s.click('Preview repair')
    await s.waitFor('Choose action')
    await s.click('Choose action')
    await s.click('Stop')
    expect(s.screen()).toContain('Starting repair will stop the listed runs.')
    holdRun = true
    await s.click('Start repair')
    await s.waitFor(() => runRead)
    await reconnect('Starting repair will stop the listed runs.')
    await act(async () => heldRun.resolve())
    expect(confirmations).toEqual([])
    await s.waitFor('Preview repair')
    await s.waitFor(readyToPreview)
    phase = 'fresh preview and affected choice'
    await s.click('Preview repair')
    await s.waitFor('Choose action')
    expect(plans).toHaveLength(3)
    expect(new Set(plans.map((plan) => plan.id)).size).toBe(3)
    const freshPlan = plans[2]
    if (!freshPlan || !previewSource)
      throw Error('Missing third repair preview')
    const sourceIdentity = (run: StepRun) => ({
      id: run.id,
      stepId: run.stepId,
      executionId: run.executionId,
      workId: run.workId,
      worktree: run.worktree,
      revision: run.revision,
    })
    const source = sourceIdentity(previewSource)
    expect(source.id).toBe(freshPlan.result.stepRunId)
    await s.click('Start repair')
    expect(confirmations).toEqual([])
    await s.click('Choose action')
    await s.click('Keep running')
    await s.waitFor(`Keep running ${cod.chevron_down}`)
    expect(confirmations).toEqual([])
    expect(freshSourceRequests).toEqual([])
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeUndefined()

    phase = 'fresh source preflight'
    finalStart = true
    await s.click('Start repair')
    await s.waitFor(() => !!freshSource)
    if (!freshSource) throw Error('Missing fresh source run')
    expect(freshSourceRequests).toEqual([source.id])
    expect(sourceIdentity(freshSource)).toEqual(source)
    phase = 'fresh confirmation dispatch'
    await s.waitFor(() => confirmations.length > 0)
    expect(confirmations).toEqual([
      { previewId: freshPlan.id, affectedRuns: 'keep_running' },
    ])
    phase = 'repair acknowledgement'
    await s.waitFor(() => !!acknowledged || !!confirmationError)
    if (confirmationError) throw confirmationError
    const repair = acknowledged
    if (!repair) throw Error('Missing repair acknowledgement')
    expect(repair).toMatchObject({
      ticketId: ticket.id,
      original: freshPlan.result,
    })
    expect(repair.stepRunId).not.toBe(source.id)
    phase = 'durable repair and refreshed thread'
    await s.waitFor(() => refreshedRepairRunId === repair.stepRunId)
    await s.waitFor('Start repair', false)
    await s.waitFor('Preview repair', false)
    await s.waitFor('Message or @mention')
    expect(decisions).toHaveLength(1)
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBe(repair.stepRunId)
    expect(plans).toHaveLength(3)
    expect(confirmations).toHaveLength(1)
  } catch (cause) {
    throw Error(
      `Repair fixture failed during ${phase}; source reads: ${JSON.stringify(freshSourceRequests)}; confirmations: ${JSON.stringify(confirmations)}\n${s.screen()}`,
      { cause },
    )
  } finally {
    held.resolve()
    heldRun.resolve()
    await s.close()
    await client.close()
  }
})

test('A late accepted feedback decision does not open a preview after leaving Group Chat', async () => {
  const persisted = Promise.withResolvers<void>()
  const acknowledgement = Promise.withResolvers<void>()
  let forwardEvents = true
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const preview = mock(async () => {
    throw Error('Unexpected repair preview')
  })
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      subscribe(listener) {
        emit = listener
        return c.subscribe((event) => {
          if (forwardEvents) listener(event)
        })
      },
      review: { ...c.review, previewRepair: preview },
      tickets: {
        ...c.tickets,
        async decideFeedback(request) {
          // Deliver the durable change through the reconnect snapshot instead.
          forwardEvents = false
          const updated = await c.tickets.decideFeedback(request)
          persisted.resolve()
          await acknowledgement.promise
          return updated
        },
      },
    }),
  )
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await persisted.promise
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor('Reconnecting to project')
    await s.waitFor('Save and preview', false)
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await s.waitFor('Preview repair')
    const updated = await client.tickets.getTicket(ticket.id)
    expect(updated.feedback?.decision?.outcome).toBe('repair')
    expect(updated.feedback?.repairRunId).toBeUndefined()
    forwardEvents = true
    await s.click('View')
    await s.click('Task Manager')
    expect(s.store.getState().pathname).toBe('/task-manager')
    const focus = s.ui.renderer.currentFocusedRenderable
    await act(async () => acknowledgement.resolve())
    await s.frame()
    expect(s.store.getState().pathname).toBe('/task-manager')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(focus)
    expect(preview).not.toHaveBeenCalled()
    const settled = await client.tickets.getTicket(ticket.id)
    expect(settled.feedback?.decision?.outcome).toBe('repair')
    expect(settled.feedback?.repairRunId).toBeUndefined()
  } finally {
    acknowledgement.resolve()
    await s.close()
    await client.close()
  }
})

test('Group Chat refreshes blocked and stale previews without repeating the decision or confirming a different plan', async () => {
  let previews = 0
  let confirms = 0
  const { s, client, open } = await resolutionFixture('discuss', (c) => ({
    ...c,
    review: {
      ...c.review,
      async previewRepair(id) {
        const plan = await c.review.previewRepair(id)
        previews++
        return {
          ...plan,
          affectedRuns: [],
          repair:
            previews === 1
              ? { kind: 'blocked', executionId: 'busy', status: 'running' }
              : {
                  kind: 'new',
                  delegation: [
                    {
                      stepId: 'rtl.generate',
                      gate: 'manual',
                      approval: false,
                      questions: false,
                    },
                  ],
                },
        }
      },
      async confirmRepair() {
        confirms++
        throw Error('Repair plan changed')
      },
    },
  }))
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await s.waitFor('Pause it')
    expect(s.screen()).not.toContain('Start repair')
    await s.frame()
    await s.click('Refresh preview')
    await s.waitFor('New execution')
    expect(s.screen()).toContain('manual')
    await s.click('Start repair')
    await s.waitFor('Repair plan changed')
    expect(s.screen()).not.toContain('Start repair')
    await s.frame()
    await s.click('Refresh preview')
    await s.waitFor('Repair plan changed', false)
    await act(async () => {
      await until(() => previews === 3)
    })
    await s.waitFor('New execution')
    expect(s.screen()).toContain('Start repair')
    expect(confirms).toBe(1)
    expect(previews).toBe(3)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat updates agent activity in place and preserves the draft when the queue empties', async () => {
  let activity: AgentActivity | undefined
  const { s, client, ticket } = await resolutionFixture('discuss', (c) => ({
    ...c,
    tickets: {
      ...c.tickets,
      async listTickets(request, options) {
        const page = await c.tickets.listTickets(request, options)
        return {
          ...page,
          items: page.items.map((t) =>
            t.title === 'Reset polarity'
              ? { ...t, agentActivity: activity }
              : t,
          ),
        }
      },
      async getTicket(id, options) {
        return {
          ...(await c.tickets.getTicket(id, options)),
          agentActivity: activity,
        }
      },
    },
  }))
  async function update(next?: AgentActivity) {
    activity = next
    await act(async () => {
      await client.tickets.sendMessage({
        ticketId: ticket.id,
        content: 'Update',
      })
    })
    await s.frame()
  }
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  Reset polarity', 3)
    await s.frame()
    await s.click('Message or @mention')
    for (const k of 'draft') await s.key(k)
    const actor = { type: 'assistant' } as const
    await update({ actor, status: 'pending', queued: 1 })
    await s.waitFor('Assistant is queued')
    expect(s.screen()).toContain('+1 queued')
    await update({
      actor: { type: 'step', stepId: 'rtl.generate' },
      status: 'running',
      queued: 2,
    })
    await s.waitFor('rtl.generate is responding')
    expect(s.screen()).toContain('+2 queued')
    expect(
      s
        .screen()
        .split('\n')
        .find(
          (row) => row.includes('Reset polarity') && row.includes(cod.loading),
        ),
    ).toBeTruthy()
    await update({ actor, status: 'budget', queued: 0 })
    await s.waitFor('Assistant is waiting for budget')
    expect(s.screen()).not.toContain('+0 queued')
    await update({ actor, status: 'unavailable', queued: 0 })
    await s.waitFor('Assistant needs a model or connection')
    await update()
    await s.waitFor('needs a model or connection', false)
    expect(s.screen()).toContain('draft')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
  } finally {
    s.close()
    await client.close()
  }
})

test('Gateway setup rejects credentials in URLs and keeps nested model identifiers', async () => {
  await using project = await openTestProject()
  const { client } = project
  const request = (base_url: string) => ({
    layer: 'user' as const,
    revision: '',
    edits: [
      {
        op: 'set' as const,
        path: ['llm', 'connections', 'gateway'] as [
          'llm',
          'connections',
          string,
        ],
        value: {
          provider: 'openai-compatible' as const,
          base_url,
          models: { 'vendor/model': {} },
        },
      },
    ],
  })
  const revision = (await client.settings.get('user')).revision
  const invalid = await client.settings.validate({
    ...request('https://name:private-value@example.invalid'),
    revision,
  })
  expect(invalid.diagnostics.some((issue) => issue.severity === 'error')).toBe(
    true,
  )
  expect(JSON.stringify(invalid.diagnostics)).not.toContain('private-value')
  await client.settings.apply({
    ...request('https://example.invalid/v1'),
    revision,
  })
  const s = await renderShell(projectManifest(client), 120, 38)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.waitFor('gateway')
    await s.click('gateway')
    await s.waitFor('https://example.invalid/v1')
    await s.click('Advanced')
    await s.waitFor('vendor/model')
    expect(s.screen()).toContain('vendor/model')
    expect(s.screen()).toContain('API key')
    expect(s.screen()).not.toContain('Authentication is unavailable')
  } finally {
    await s.close()
  }
})

const shared = { path: ['Shared dialog'], hints: [] }

function OverlayProbe({
  register,
}: {
  register: (change: (n: number) => void) => void
}) {
  const [state, setState] = useState(0)
  register(setState)
  useOverlayFocus(
    state === 0
      ? shared
      : state === 1
        ? { path: ['Parent changed'], hints: [] }
        : null,
  )
  useOverlayFocus(state === 3 ? null : shared)
  return <text>Focus test</text>
}
test('overlapping dialogs keep their own breadcrumb when a covered dialog updates or closes', async () => {
  let change!: (state: number) => void
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => (
        <OverlayProbe
          register={(set) => {
            change = set
          }}
        />
      ),
    })),
  })
  try {
    for (const state of [0, 1, 2, 3]) {
      await act(async () => change(state))
      await s.frame()
      const row = s.screen().split('\n')[29]
      expect(row).toContain(state === 3 ? 'Home' : 'Shared dialog')
    }
  } finally {
    await s.close()
  }
})

test('resizing the open palette keeps the search and Escape restores the editor', async () => {
  const s = await renderShell()
  try {
    await s.key('p', true)
    await s.key('a')
    for (const [width, height] of [
      [54, 22],
      [116, 32],
    ] as const) {
      await act(async () => {
        s.ui.resize(width, height)
      })
      await s.frame()
      expect(s.screen()).toContain('About')
      expect(s.screen().split('\n')[height - 1]).toContain('Command Palette')
    }
    await s.key('ESCAPE')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    expect(s.screen()).not.toContain('Command Palette')
  } finally {
    await s.close()
  }
})

test.skipIf(process.platform !== 'linux')(
  'Private Assistant explains the selected UART ticket without changing shared state',
  async () => {
    const explanation = 'Check fanout before approval.'
    const request = 'Privately explain this ticket. Do not post a reply.'
    const title = 'Review UART fanout'
    const anchor = 'Check the receive register fanout.'
    let modelCalls = 0
    const answer: ModelSend = async () => {
      if (++modelCalls !== 1) throw Error('Unexpected offline model dispatch')
      return { text: explanation, tokens: {} }
    }
    await using project = await openUartAuthoringProject(true, answer)
    const { client } = project
    const snapshot = await client.getSnapshot()
    const executionId = snapshot.execution?.execution.id
    const stepRunId = snapshot.execution?.steps['rtl.spec']?.currentRunId
    const flow = snapshot.selectedFlow?.flow.key
    if (!executionId || !stepRunId || !flow)
      throw Error('Expected the waiting UART Specification result')
    const run = await client.execution.getStepRun(stepRunId)
    const { id: ticketId } = await client.tickets.createFeedback({
      context: { stepRunId, workId: run.workId, revision: run.revision },
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    const opening = (await client.tickets.listMessages({ ticketId })).items[0]
    if (!opening) throw Error('Missing the feedback ticket opening message')
    await client.tickets.sendMessage({
      ticketId,
      replyTo: opening.id,
      content: anchor,
      recipients: [],
    })

    const sharedState = async () => {
      const ticket = await client.tickets.getTicket(ticketId)
      const thread = await client.tickets.listMessages({ ticketId })
      const questionIds = new Set(ticket.openQuestions)
      for (const message of thread.items)
        if (message.questionId) questionIds.add(message.questionId)
      const questions = await Promise.all(
        Array.from(questionIds, (id) => client.tickets.getQuestion(id)),
      )
      return {
        ticket,
        thread,
        questions,
        resolution: await client.tickets.getResolution(ticketId),
        tickets: await client.tickets.listTickets({ flow }),
        feed: await client.tickets.listMessages({ flow }),
        review: await client.review.getResult({ stepRunId }),
        execution: await client.execution.getState(executionId),
        runs: await client.execution.listStepRuns({ executionId }),
        executions: await client.execution.listExecutions({ flow }),
      }
    }
    const before = await sharedState()
    expect(before.ticket.feedback).toMatchObject({
      intent: 'discuss',
      target: { kind: 'step' },
    })
    expect(before.thread.items.map((message) => message.content)).toContain(
      anchor,
    )
    expect(before.review.approval).toBeNull()
    expect(before.questions).toEqual([])
    expect(before.execution.execution.status).toBe('waiting')
    const session = await client.assistant.getSession()
    expect((await client.assistant.listMessages(session.id)).items).toEqual([])
    await client.assistant.saveDraft(request, session.id)
    const s = await renderShell(projectRoutes(client), 155, 40)
    try {
      await s.click('View')
      await s.click('Group Chat')
      await s.click(`  ${title}`, 3)
      await s.waitFor(anchor)
      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === request
      })
      await s.key('RETURN')
      await s.waitFor(explanation, true, 5000)

      const signal = AbortSignal.timeout(5000)
      let persisted: AssistantMessage[] = []
      while (!signal.aborted) {
        persisted = (
          await client.assistant.listMessages(session.id, {}, { signal })
        ).items
        if (
          persisted.some(
            (message) =>
              message.role === 'assistant' &&
              message.state.status === 'completed' &&
              message.text === explanation,
          )
        )
          break
        await s.frame()
      }
      const user = persisted.find((message) => message.role === 'user')
      const reply = persisted.find((message) => message.role === 'assistant')
      expect(persisted).toHaveLength(2)
      expect(user).toMatchObject({ sessionId: session.id, text: request })
      expect(user?.role === 'user' && user.context).toEqual({
        workbench: 'group_chat',
        ticketId,
      })
      expect(reply).toMatchObject({
        sessionId: session.id,
        turnId: user?.turnId,
        state: { status: 'completed' },
        text: explanation,
      })
      expect(modelCalls).toBe(1)
      await s.click('Tickets')
      await s.waitFor(explanation, false)
      expect(s.screen()).toContain(anchor)
      expect(s.screen()).not.toContain(request)
      expect(await sharedState()).toEqual(before)
    } finally {
      await s.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'Assistant Execute to Lint uses the scope and gates shown in the UART Execute dialog',
  async () => {
    const flow = { id: 'uart', source: { kind: 'project' } } as const
    const scope = { type: 'to', to: 'dv.lint' } as const
    const selected = {
      type: 'selected',
      stepIds: ['rtl.spec', 'rtl.generate', 'dv.lint'],
    } as const
    const request = 'Execute to Lint using the default gates.'
    const reply = 'Execution accepted.'
    const action = q3('q3_execute_flow', {
      flow,
      scope,
      mode: 'default',
      force: false,
    })
    let dispatches = 0
    const answer: ModelSend = async () => {
      if (++dispatches === 1) return { text: action, tokens: {} }
      if (dispatches === 2) return { text: reply, tokens: {} }
      throw Error('Unexpected offline model dispatch')
    }
    await using project = await openUartAuthoringProject('unstarted', answer)
    const { client } = project
    const preview = client.execution.preview
    let dialogPlan: Awaited<ReturnType<typeof preview>> | undefined
    const observed = spyOn(client.execution, 'preview').mockImplementation(
      async (request, options) => {
        const result = await preview(request, options)
        if (
          result.scope.type === 'selected' &&
          result.scope.stepIds.length === selected.stepIds.length &&
          result.scope.stepIds.every((id, i) => id === selected.stepIds[i])
        )
          dialogPlan = result
        return result
      },
    )
    const session = await client.assistant.getSession()
    await client.assistant.saveDraft(request, session.id)
    const listExecutions = () => client.execution.listExecutions({ flow })
    const assistantReply = async () =>
      (await client.assistant.listMessages(session.id)).items.find(
        (message) => message.role === 'assistant',
      )
    const s = await renderShell(projectRoutes(client), 155, 44)
    try {
      expect((await listExecutions()).items).toEqual([])
      await s.click('View')
      await s.click('Flow execution')
      await s.waitFor('By Flow')
      await s.key('p', true)
      await s.waitFor('Search commands')
      for (const key of 'execute') await s.key(key)
      await s.key('RETURN')
      const title = 'Execute — UART Design Flow · Default'
      await s.waitFor(title)
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      const triggerY = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes('To  All'))
      await s.click('To  All')
      if (s.ui.renderer.currentFocusedRenderable?.screenY === triggerY)
        await s.key('ARROW_DOWN')
      await s.waitFor(
        () => s.ui.renderer.currentFocusedRenderable?.screenY !== triggerY,
      )
      await s.key('l')
      await s.key('RETURN')
      await s.waitFor('To  Lint')
      await s.waitFor('Run 3 · Reuse 0 · Skipped 4 · Blocked 0')
      for (const name of ['Specification', 'RTL Generation', 'Lint'])
        await s.waitFor(new RegExp(`${name} +[^\\n]*Run +[^\\n]*Manual`))
      for (const name of [
        'Simulation',
        'Formal Verification',
        'Synthesis',
        'Timing Analysis',
      ])
        await s.waitFor(new RegExp(`${name} +[^\\n]*Skipped`))
      const plan = dialogPlan
      if (!plan) throw Error('Missing the selected preview for To Lint')
      expect(plan).toMatchObject({
        flow,
        scope: selected,
        mode: 'default',
        force: false,
        blockers: [],
      })
      expect(plan.steps.map(({ stepId }) => stepId)).toEqual([
        ...selected.stepIds,
      ])
      expect(plan.steps.every((step) => step.action === 'run')).toBe(true)
      expect(observed.mock.calls.map(([request]) => request)).toContainEqual(
        expect.objectContaining({
          flow: { ...flow, kind: 'flow' },
          scope: selected,
          mode: 'default',
          force: false,
        }),
      )
      await s.click('Cancel')
      await s.waitFor(title, false)
      expect((await listExecutions()).items).toEqual([])
      expect(dispatches).toBe(0)

      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === request
      })
      await s.key('RETURN')
      // The user asked to execute, so it starts without a confirmation.
      await s.waitFor(reply, true, 5000)
      await s.waitFor('Waiting 0/3', true, 5000)
      expect(s.screen()).not.toMatch(/Reject[^\n]*Allow once/)
      expect((await assistantReply())?.state).toMatchObject({
        status: 'completed',
      })
      const { items: executions } = await listExecutions()
      expect(executions).toHaveLength(1)
      const [execution] = executions
      if (!execution) throw Error('Missing accepted execution')
      const state = await client.execution.getState(execution.id)
      expect(state.execution).toMatchObject({
        flow,
        scope,
        mode: plan.mode,
        status: 'waiting',
        progress: { total: 3, waiting: 1, pending: 2 },
      })
      const gates = (steps: typeof state.delegation) =>
        steps.map(({ stepId, gate, approval, questions }) => ({
          stepId,
          gate,
          approval,
          questions,
        }))
      expect(gates(state.delegation)).toEqual(gates(plan.steps))
      expect(Object.keys(state.steps).sort()).toEqual(
        plan.steps.map(({ stepId }) => stepId).sort(),
      )
      expect(state.steps).toMatchObject({
        'rtl.spec': { status: 'waiting', reused: false },
        'rtl.generate': { status: 'pending', currentRunId: null },
        'dv.lint': { status: 'pending', currentRunId: null },
      })
      const { items: runs } = await client.execution.listStepRuns({
        executionId: execution.id,
      })
      expect(runs.map(({ stepId, status }) => ({ stepId, status }))).toEqual([
        { stepId: 'rtl.spec', status: 'waiting' },
      ])
      expect(dispatches).toBe(2)
    } finally {
      observed.mockRestore()
      await s.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Assistant keeps the real UART Lint binding through Simulation and starts a new Settings turn',
  async () => {
    const lintQuestion = 'What did this Lint result find?'
    const settingsQuestion = 'Where does this tool configuration come from?'
    const lintReply = 'Lint found no issues.'
    const settingsReply = 'Configured by the project.'
    const releaseLint = Promise.withResolvers<void>()
    const prompts: unknown[] = []
    const answer: ModelSend = async ({ prompt }) => {
      prompts.push(JSON.parse(prompt))
      if (prompts.length === 1) {
        await releaseLint.promise
        return { text: lintReply, tokens: {} }
      }
      if (prompts.length === 2) return { text: settingsReply, tokens: {} }
      throw Error('Unexpected offline model dispatch')
    }
    await using project = await openUartAuthoringProject('lint-context', answer)
    const { client } = project
    const afterUpdate = async <T,>(
      label: string,
      read: (signal: AbortSignal) => Promise<T | undefined>,
    ): Promise<T> => {
      const signal = AbortSignal.timeout(5000)
      let changed = Promise.withResolvers<void>()
      const wake = () => changed.resolve()
      const unsubscribe = client.subscribe(wake)
      signal.addEventListener('abort', wake, { once: true })
      try {
        while (!signal.aborted) {
          changed = Promise.withResolvers<void>()
          const result = await read(signal)
          if (result !== undefined) return result
          await changed.promise
        }
        throw Error(`Timed out waiting for ${label}`)
      } finally {
        unsubscribe()
        signal.removeEventListener('abort', wake)
      }
    }
    const flow = { id: 'uart', source: { kind: 'project' } } as const
    const preview = await client.execution.preview({
      flow,
      scope: { type: 'to', to: 'dv.sim' },
    })
    expect(preview.blockers).toEqual([])
    const accepted = await client.execution.execute({ previewId: preview.id })
    if (accepted.outcome !== 'started') throw Error(JSON.stringify(accepted))
    const { executionId } = accepted
    const approval = (stepId: string) =>
      afterUpdate(`${stepId} approval`, async (signal) =>
        (await client.getSnapshot({ signal })).pendingApprovals.find(
          (item) => item.stepId === stepId && item.canApprove,
        ),
      )
    for (const stepId of ['rtl.spec', 'rtl.generate'])
      await client.review.approve((await approval(stepId)).ref)
    const { ref: lintRef } = await approval('dv.lint')
    await client.review.approve(lintRef)
    const { ref: simRef } = await approval('dv.sim')
    const lint = await client.execution.getStepRun(lintRef.stepRunId)
    const simulation = await client.execution.getStepRun(simRef.stepRunId)
    expect(lint).toMatchObject({ executionId, stepId: 'dv.lint' })
    expect(simulation).toMatchObject({ executionId, stepId: 'dv.sim' })
    expect(simulation.id).not.toBe(lint.id)
    expect(simulation.worktree).not.toBe(lint.worktree)
    const result = await client.review.getResult({ stepRunId: lint.id })
    expect(result.stepId).toBe('dv.lint')
    expect(result.ref.revision).toBeTruthy()
    const [output] = result.outputs
    if (!output) throw Error('Missing the real Lint output')
    expect(
      await client.artifacts.getFileContent({ ...output, path: 'lint.txt' }),
    ).toMatchObject({ encoding: 'utf8', content: 'Passed\n' })
    const lintContext = {
      workbench: 'execution',
      executionId,
      stepRunId: lint.id,
      revision: result.ref.revision,
    } as const
    const settingsContext = {
      workbench: 'settings',
      layer: 'project',
      setting: 'tools.spec',
    } as const
    const settings = await client.settings.get('project')
    const command = settings.fields.find(
      ({ path }) => path.join('.') === 'tools.spec.cmd',
    )
    expect(command?.effective?.source).toBe('project')
    const session = await client.assistant.getSession()
    const s = await renderShell(projectRoutes(client), 155, 44)
    const submit = async (text: string) => {
      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === text
      })
      await s.key('RETURN')
    }
    const messages = async (signal?: AbortSignal) =>
      (await client.assistant.listMessages(session.id, {}, { signal })).items
    const completed = (turnId: string, text: string) =>
      afterUpdate(`${text} completion`, async (signal) =>
        (await messages(signal)).find(
          (message) =>
            message.role === 'assistant' &&
            message.turnId === turnId &&
            message.state.status === 'completed' &&
            message.text === text,
        ),
      )
    try {
      await s.waitFor('Waiting 3/4', true, 5000)
      await s.click('View')
      await s.click('Flow execution')
      await s.waitFor('Lint')
      await s.click('Lint')
      await s.waitFor('Verification / Lint')
      await s.waitFor(lint.id.slice(0, 13))
      await client.assistant.saveDraft(lintQuestion, session.id)
      await submit(lintQuestion)
      await s.waitFor(() => prompts.length === 1, true, 5000)
      await s.click('Flow Tree')
      await s.click('Simulation')
      await s.waitFor('Verification / Simulation')
      await s.waitFor(simulation.workId.slice(0, 13))
      const pending = (await messages()).find(
        (message) => message.role === 'user' && message.text === lintQuestion,
      )
      if (pending?.role !== 'user') throw Error('Missing Lint submission')
      expect(pending.sessionId).toBe(session.id)
      expect(pending.state.status).toBe('running')
      expect(pending.context).toEqual(lintContext)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({
        user: lintQuestion,
        binding: {
          project: project.root,
          binding: lintContext,
          run: {
            id: lint.id,
            stepId: 'dv.lint',
            worktree: lint.worktree,
            revision: lint.revision,
          },
          result: { stepId: 'dv.lint', ref: result.ref },
        },
      })

      releaseLint.resolve()
      await completed(pending.turnId, lintReply)
      await s.key('F7')
      await s.waitFor(lintReply)
      expect(s.screen()).toContain('Verification / Simulation')
      await client.assistant.saveDraft(settingsQuestion, session.id)
      await s.click('Edit')
      await s.click('Settings')
      await s.click(`${cod.chevron_down} User`)
      await s.click('Project')
      await s.click('Tools')
      await s.click('spec')
      await s.waitFor('Project / Tools / spec')
      await submit(settingsQuestion)
      await s.waitFor(settingsReply, true, 5000)
      const entries = await messages()
      const next = entries.find(
        (message) =>
          message.role === 'user' && message.text === settingsQuestion,
      )
      if (next?.role !== 'user') throw Error('Missing Settings submission')
      await completed(next.turnId, settingsReply)
      expect(next.turnId).not.toBe(pending.turnId)
      expect(next.sessionId).toBe(session.id)
      expect(next.context).toEqual(settingsContext)
      expect(await client.assistant.getSession()).toEqual(session)
      expect(await messages()).toHaveLength(4)
      const original = (await messages()).find(
        (message) => message.id === pending.id,
      )
      expect(original).toMatchObject({
        turnId: pending.turnId,
        context: lintContext,
        state: { status: 'completed' },
      })
      expect(prompts).toHaveLength(2)
      const priorReply = { role: 'assistant', text: lintReply }
      expect(prompts[1]).toMatchObject({
        user: settingsQuestion,
        messages: expect.arrayContaining([priorReply]),
        binding: {
          project: project.root,
          binding: settingsContext,
          revision: settings.revision,
          fields: expect.arrayContaining([
            { path: ['tools', 'spec', 'cmd'], effective: command?.effective },
          ]),
        },
      })
    } finally {
      releaseLint.resolve()
      await s.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Reopening the project keeps Assistant history across flows until /new',
  async () => {
    const firstRequest = 'Summarize North'
    const firstReply = 'North is ready.'
    const secondRequest = 'Compare South with North'
    const secondReply = 'South is also ready.'
    const prompts: unknown[] = []
    // One agent across both servers, so the reopened one resumes its session.
    await using project = await openTestProject({
      agent: replyingAgent(async ({ prompt }) => {
        prompts.push(JSON.parse(prompt))
        if (prompts.length === 1) return { text: firstReply, tokens: {} }
        if (prompts.length === 2) return { text: secondReply, tokens: {} }
        throw Error('Unexpected offline model dispatch')
      }),
    })
    const { client } = project
    const source = { kind: 'project' } as const
    const north = { id: 'north', source } as const
    const south = { id: 'south', source } as const
    for (const [kind, id, body] of [
      ['step', 'lint', 'display_name: Lint'],
      ['stage', 'check', 'steps: [lint]'],
      ['flow', north.id, 'display_name: North Flow\nstages: [check]'],
      ['flow', south.id, 'display_name: South Flow\nstages: [check]'],
    ] as const)
      await client.workflow.createDefinition({
        key: { kind, id, source },
        content: definition(body),
      })
    await client.settings.apply({
      layer: 'user',
      revision: (await client.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { offline: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/offline' },
      ],
    })
    await client.workflow.selectFlow(north)
    const session = await client.assistant.getSession()
    const firstContext = { workbench: 'home', flow: north } as const
    const secondContext = { workbench: 'home', flow: south } as const
    const northSelection = { kind: 'flow', ...north } as const
    const southSelection = { kind: 'flow', ...south } as const
    const selectedFlow = async (c: ProjectClient) =>
      (await c.getSnapshot()).selectedFlow?.flow.key
    type Shell = Awaited<ReturnType<typeof renderShell>>
    const focusedText = (s: Shell) => {
      const editor = s.ui.renderer.currentFocusedEditor
      return editor?.id === 'assistant-prompt' ? editor.plainText : undefined
    }
    const submit = async (
      s: Shell,
      c: ProjectClient,
      request: string,
      reply: string,
    ) => {
      let completed = false
      const unsubscribe = c.subscribe((event) => {
        if (
          event.type === 'assistant.updated' &&
          event.turn.sessionId === session.id &&
          event.turn.state.status === 'completed'
        )
          completed = true
      })
      try {
        await s.waitFor(() => focusedText(s) === request)
        await s.key('RETURN')
        await s.waitFor(() => completed, true, 5000)
        await s.waitFor(reply, true, 5000)
        await s.waitFor(request)
        return (await c.assistant.listMessages(session.id)).items
      } finally {
        unsubscribe()
      }
    }
    const socket = project.socket
    const generation = project.state
    await client.assistant.saveDraft(firstRequest, session.id)
    const initial = await renderShell(projectRoutes(client), 155, 44)
    let before: AssistantMessage[]
    try {
      await initial.waitFor('North Flow')
      expect(await selectedFlow(client)).toEqual(northSelection)
      before = await submit(initial, client, firstRequest, firstReply)
      expect(before).toHaveLength(2)
      const user = before.find((message) => message.role === 'user')
      expect(user).toMatchObject({ sessionId: session.id, text: firstRequest })
      expect(user?.context).toEqual(firstContext)
      const reply = before.find((message) => message.role === 'assistant')
      expect(reply).toMatchObject({
        sessionId: session.id,
        turnId: user?.turnId,
        state: { status: 'completed' },
        text: firstReply,
      })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({
        user: firstRequest,
        messages: [],
        binding: { project: project.root, binding: firstContext },
      })
      await initial.click(`${cod.type_hierarchy} North Flow`)
      await initial.click('South Flow')
      await initial.waitFor(`${cod.type_hierarchy} South Flow`)
      expect(await selectedFlow(client)).toEqual(southSelection)
    } finally {
      await initial.close()
    }

    const reopened = await project.reopen()
    expect(project.socket).not.toBe(socket)
    expect(project.state).not.toBe(generation)
    expect(client.connectionState).toBe('disconnected')
    expect(reopened.info.id).not.toBe(client.info.id)
    expect((await reopened.getSnapshot()).project.path).toBe(project.root)
    expect(await selectedFlow(reopened)).toEqual(southSelection)
    expect(await reopened.assistant.getSession()).toEqual(session)
    expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
      before,
    )
    await reopened.assistant.saveDraft(secondRequest, session.id)
    const s = await renderShell(projectRoutes(reopened), 155, 44)
    try {
      await s.waitFor(`${cod.type_hierarchy} South Flow`)
      const continued = await submit(s, reopened, secondRequest, secondReply)
      expect(continued).toHaveLength(4)
      const earlierIds = new Set(before.map(({ id }) => id))
      expect(continued.filter(({ id }) => earlierIds.has(id))).toEqual(before)
      const next = continued.find(
        (message) => message.role === 'user' && message.text === secondRequest,
      )
      expect(next).toMatchObject({ sessionId: session.id })
      expect(next?.role === 'user' && next.context).toEqual(secondContext)
      const reply = continued.find((message) => message.text === secondReply)
      expect(reply).toMatchObject({
        role: 'assistant',
        sessionId: session.id,
        turnId: next?.turnId,
        state: { status: 'completed' },
      })
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toMatchObject({
        user: secondRequest,
        messages: [
          { role: 'user', text: firstRequest },
          { role: 'assistant', text: firstReply },
        ],
        binding: { project: project.root, binding: secondContext },
      })

      await s.key('F7')
      await s.waitFor(() => focusedText(s) === '')
      await act(async () => {
        await s.ui.mockInput.pasteBracketedText('/new')
      })
      await s.waitFor(() => focusedText(s) === '/new')
      await s.key('RETURN')
      await s.waitFor(secondReply, false)
      await s.waitFor(() => focusedText(s) === '')
      const fresh = await reopened.assistant.getSession()
      expect(fresh.id).not.toBe(session.id)
      expect((await reopened.assistant.listMessages(fresh.id)).items).toEqual(
        [],
      )
      expect(await reopened.assistant.getDraft()).toBe('')
      expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
        continued,
      )
      const conversations = (await reopened.assistant.listSessions()).items
      expect(conversations.map(({ id }) => id).sort()).toEqual(
        [session.id, fresh.id].sort(),
      )
      expect(prompts).toHaveLength(2)

      await s.click(cod.history, 0)
      await s.waitFor('Search conversations')
      for (const key of 'summarize') await s.key(key)
      await s.waitFor(firstRequest)
      await s.key('RETURN')
      await s.waitFor(firstReply)
      await s.waitFor(secondReply)
      expect(await reopened.assistant.getSession()).toEqual(session)
      expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
        continued,
      )
      expect(await selectedFlow(reopened)).toEqual(southSelection)
      expect(prompts).toHaveLength(2)
    } finally {
      await s.close()
    }
  },
  45000,
)
