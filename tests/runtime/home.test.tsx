import { afterEach, test as bunTest, expect, mock } from 'bun:test'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import type { ProjectClient } from '../../src/api/client'
import type { ClientEvent } from '../../src/api/sync'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { projectRoutes } from '../../src/tui/start'
import { openTestProject } from '../fixtures/project'
import { openSettingsProject } from '../fixtures/settings'
import { renderTui } from './render-tui'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

const test = bunTest.skipIf(process.platform !== 'linux')
afterEach(disposeShell)

test('Home pairs model and reasoning, restores focus, and preserves a draft when a level is accepted or rejected', async () => {
  await using project = await openTestProject()
  const { client } = project
  const { id } = await client.assistant.getSession()
  const draft = 'Keep this Home draft'
  await client.assistant.saveDraft(draft)
  const model = 'fixture/chat'
  const variants = ['low', 'high']
  const getReasoning = mock<typeof client.assistant.getReasoning>(
    async (sessionId) => ({ sessionId, model, variants, variant: null }),
  )
  const setReasoning = mock<typeof client.assistant.setReasoning>(
    async ({ variant }) => {
      if (variant === 'high') throw Error('Level unavailable; select again.')
    },
  )
  const listModels = mock(async () => [])
  const send = mock<typeof client.assistant.send>(async () => {
    throw Error('Unexpected turn')
  })
  const uiClient = {
    ...client,
    connections: { ...client.connections, listModels },
    assistant: { ...client.assistant, getReasoning, setReasoning, send },
  }
  const s = await renderShell(projectManifest(uiClient), 75, 26)
  try {
    await s.waitFor(draft)
    const label = (variant: string) => `Reasoning: ${variant}`
    await s.waitFor(/fixture[^\n]*chat[^\n]*Reasoning: Default/)
    await s.key('TAB', false, true)
    await s.waitFor('Home › Assistant reasoning')
    const trigger = s.ui.renderer.currentFocusedRenderable
    await s.key('RETURN')
    await s.waitFor('Search reasoning levels')
    await s.waitFor('Assistant › Reasoning')
    const status = () => s.screen().split('\n')[25]
    expect(status()).toContain(md.arrow_up_down)
    await s.key('ESCAPE')
    await s.waitFor('Search reasoning levels', false)
    expect(s.ui.renderer.currentFocusedRenderable).toBe(trigger)
    expect(status()).toContain('Home › Assistant reasoning')
    expect(status()).not.toContain(md.arrow_up_down)
    expect(setReasoning).not.toHaveBeenCalled()

    await s.key('RETURN')
    await s.waitFor('Applies to the next turn.')
    await act(async () => s.ui.mockInput.pressArrow('down'))
    await s.key('RETURN')
    await s.waitFor(label('low'))
    expect(setReasoning.mock.calls).toEqual([
      [{ sessionId: id, model, variant: 'low' }],
    ])
    expect(s.ui.renderer.currentFocusedRenderable).toBe(trigger)

    await s.click(label('low'))
    await s.click('high')
    await s.waitFor('Level unavailable; select again.')
    expect(setReasoning.mock.calls.at(-1)).toEqual([
      { sessionId: id, model, variant: 'high' },
    ])
    expect(s.screen()).toContain(label('low'))
    await s.click(label('low'))
    await s.click('Default', 1, 3)
    await s.waitFor(label('Default'))
    expect(setReasoning.mock.calls.at(-1)).toEqual([
      { sessionId: id, model, variant: null },
    ])
    expect(await client.assistant.getDraft()).toBe(draft)
    expect(listModels).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(getReasoning).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})

test('Home refreshes reasoning after cold model discovery even if the selected model does not change', async () => {
  await using project = await openSettingsProject()
  const { client } = project
  let catalogReady = false
  const getReasoning = mock<typeof client.assistant.getReasoning>(
    async (sessionId) => ({
      sessionId,
      model: 'demo/uart',
      variants: catalogReady ? ['medium'] : [],
      variant: null,
    }),
  )
  const listModels = mock(async (id: string) => {
    if (id !== 'demo') return []
    catalogReady = true
    return ['demo/uart']
  })
  const s = await renderShell(
    projectManifest({
      ...client,
      connections: { ...client.connections, listModels },
      assistant: { ...client.assistant, getReasoning },
    }),
    80,
    32,
  )
  try {
    await s.waitFor(`uart ${cod.chevron_down}`)
    expect(getReasoning).toHaveBeenCalledTimes(1)
    await s.waitFor('Reasoning: Default')
    await s.click('Reasoning: Default')
    expect(s.screen()).not.toContain('Search reasoning levels')
    expect(listModels).not.toHaveBeenCalled()
    await s.click(`uart ${cod.chevron_down}`)
    await s.waitFor('Default (demo/uart)')
    await s.key('RETURN')
    await s.waitFor('Assistant › Model', false)
    await s.click('Reasoning: Default')
    await s.waitFor('medium')
    await s.key('ESCAPE')
    expect((await client.assistant.getSession()).modelOverride).toBeNull()
    expect(listModels.mock.calls.filter(([id]) => id === 'demo')).toHaveLength(
      1,
    )
  } finally {
    await s.close()
  }
})

test('Connection selection is tentative and cached models are usable before independent refreshes finish', async () => {
  await using project = await openSettingsProject(true)
  const { client } = project
  const late = Promise.withResolvers<string[]>()
  const draft = 'Keep draft while choosing an account'
  await client.assistant.saveDraft(draft)
  const cachedModels = mock<typeof client.assistant.cachedModels>(async (id) =>
    id === 'personal' ? ['personal/uart'] : [],
  )
  const listModels = mock<typeof client.connections.listModels>(async (id) =>
    id === 'demo' ? ['demo/uart'] : late.promise,
  )
  const authenticate = mock<typeof client.connections.authenticate>(
    async () => {
      throw Error('Unexpected authentication')
    },
  )
  const setModel = mock<typeof client.assistant.setModel>((value) =>
    client.assistant.setModel(value),
  )
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: { ...client.assistant, cachedModels, setModel },
      connections: { ...client.connections, listModels, authenticate },
    }),
    100,
    32,
  )
  try {
    await s.waitFor(draft)
    const demo = `demo ${cod.chevron_down}`
    const uart = `uart ${cod.chevron_down}`
    await s.click(demo)
    await s.waitFor('Search connections')
    expect(listModels).not.toHaveBeenCalled()
    await s.click('personal -')
    await s.waitFor('Models: personal')
    await s.waitFor('Refreshing personal')
    expect(s.screen()).toContain('uart')
    expect(listModels.mock.calls.map(([id]) => id)).toEqual(['personal'])
    expect(setModel).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.waitFor('Models: personal', false)
    await s.waitFor('Home › Assistant connection')
    expect(listModels.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect((await client.assistant.getSession()).modelOverride).toBeNull()

    await s.click(uart)
    await s.waitFor('Search connections or models')
    await s.waitFor(() =>
      listModels.mock.calls.some(([id]) => id === 'gateway'),
    )
    await s.waitFor('personal - ChatGPT')
    for (const key of 'personal/uart') await s.key(key)
    await s.key('RETURN')
    await s.waitFor('Assistant › Model', false)
    await s.waitFor(`personal ${cod.chevron_down}`)
    expect(setModel.mock.calls).toEqual([['personal/uart']])
    expect((await client.assistant.getSession()).modelOverride).toBe(
      'personal/uart',
    )

    await s.waitFor('Home › Assistant model')
    await s.key('TAB', false, true)
    await s.waitFor('Home › Assistant connection: personal')
    await s.key('RETURN')
    await s.waitFor('Search connections')
    await s.click('demo - OpenAI')
    await s.waitFor('Models: demo')
    await s.waitFor('Search models')
    expect((await client.assistant.getSession()).modelOverride).toBe(
      'personal/uart',
    )
    for (const key of 'uart') await s.key(key)
    await s.key('RETURN')
    await s.waitFor('Models: demo', false)
    await s.waitFor(demo)
    await act(async () => late.resolve(['gateway/obsolete']))
    expect(setModel.mock.calls).toEqual([['personal/uart'], ['demo/uart']])
    expect((await client.assistant.getSession()).modelOverride).toBe(
      'demo/uart',
    )
    expect(await client.assistant.getDraft()).toBe(draft)
    expect(authenticate).not.toHaveBeenCalled()
  } finally {
    late.resolve([])
    await s.close()
  }
})

test('A read-only Home follows same-model reasoning writes and reset, not draft changes', async () => {
  await using project = await openTestProject()
  const client = await project.connect()
  expect(client.info.access).toBe('read_only')
  const model = 'fixture/chat'
  let variant: string | null = 'low'
  let notice: string | undefined
  let draftEvent = false
  let revision = (await client.getSnapshot()).revision
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  const getReasoning = mock<typeof client.assistant.getReasoning>(
    async (sessionId) => ({
      sessionId,
      model,
      variants: notice ? [] : ['low', 'high'],
      variant,
      notice,
    }),
  )
  const observerWrite = mock<typeof client.assistant.setReasoning>(async () => {
    throw Error('Unexpected observer write')
  })
  const discover = mock(async () => [])
  const manager = {
    ...project.client.assistant,
    async setReasoning(input: Parameters<typeof observerWrite>[0]) {
      variant = input.variant
      const event: ClientEvent = {
        type: 'project.changed',
        revision: ++revision,
        areas: ['assistant', 'assistant_selection'],
      }
      for (const listener of listeners) listener(event)
    },
  }
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...client.assistant,
        getReasoning,
        setReasoning: observerWrite,
      },
      connections: { ...client.connections, listModels: discover },
      subscribe(listener) {
        listeners.add(listener)
        const off = client.subscribe((event) => {
          if (
            event.type === 'project.changed' &&
            event.areas.includes('assistant')
          )
            draftEvent = true
          listener(event)
        })
        return () => {
          listeners.delete(listener)
          off()
        }
      },
    }),
    80,
    26,
  )
  try {
    await s.waitFor('Reasoning: low')
    await s.click('Reasoning: low')
    expect(s.screen()).not.toContain('Search reasoning levels')
    const { id: sessionId } = await manager.getSession()
    await act(async () =>
      manager.setReasoning({ sessionId, model, variant: 'high' }),
    )
    await s.waitFor('Reasoning: high')
    const before = getReasoning.mock.calls.length
    await act(async () => manager.saveDraft('A manager draft', sessionId))
    await s.waitFor(() => draftEvent)
    await s.frame()
    expect(getReasoning).toHaveBeenCalledTimes(before)

    notice = 'Saved level removed. Using Default.'
    await act(async () =>
      manager.setReasoning({ sessionId, model, variant: null }),
    )
    await s.waitFor('Reasoning: Default')
    await s.waitFor(notice)
    expect(observerWrite).not.toHaveBeenCalled()
    expect(discover).not.toHaveBeenCalled()
  } finally {
    await s.close()
    await client.close()
  }
})

test('root layout reserves a bar and a blank row above and below the page', async () => {
  await using project = await openTestProject()
  const routes = projectRoutes(project.client)
  const setup = await renderTui(
    <RouterView
      store={createNavigationStore('/')}
      manifest={{
        ...routes,
        routes: routes.routes.map((route) => ({
          ...route,
          page: () => (
            <box flexGrow={1} justifyContent="space-between">
              <text>First</text>
              <text>Last</text>
            </box>
          ),
        })),
      }}
    />,
    { width: 16, height: 8 },
  )
  try {
    await act(async () => {
      await setup.renderOnce()
    })
    const rows = setup
      .captureCharFrame()
      .split('\n')
      .map((row) => row.trim())
    expect(rows[0]).toStartWith('Q3Studio')
    expect(rows.slice(1, 8)).toEqual([
      '',
      'First',
      '',
      '',
      'Last',
      '',
      '● Ready Home',
    ])
  } finally {
    act(() => setup.renderer.destroy())
  }
})

test('Home keeps a blank row inside each edge of the prompt focus ring', async () => {
  await using project = await openTestProject()
  const routes = projectRoutes(project.client)
  for (const [width, lines] of [
    [80, 4],
    [60, 2],
  ] as const) {
    const ui = await renderTui(
      <RouterView manifest={routes} store={createNavigationStore('/')} />,
      { width, height: 24, kittyKeyboard: true },
    )
    try {
      await act(async () => {
        await ui.renderOnce()
      })
      const editor = ui.renderer.currentFocusedEditor
      if (!editor) throw new Error('Expected Home prompt focus')
      expect(editor.height).toBe(lines)
      const rows = ui.captureCharFrame().split('\n')
      const y = editor.screenY
      expect(rows[y - 2]?.trim()).toMatch(/^┌─+┐$/)
      expect(rows[y - 1]?.trim()).toMatch(/^│ +│$/)
      expect(rows[y]).toContain('Ask Assistant…')
      expect(rows[y + lines]?.trim()).toMatch(/^│ +│$/)
      expect(rows[y + lines + 1]?.trim()).toMatch(/^└─+┘$/)
    } finally {
      act(() => ui.renderer.destroy())
    }
  }
})

test('Home shows the title bar and opens the mode selector over the page', async () => {
  await using project = await openTestProject()
  const store = createNavigationStore('/')
  const setup = await renderTui(
    <RouterView manifest={projectRoutes(project.client)} store={store} />,
    {
      width: 80,
      height: 24,
      kittyKeyboard: true,
    },
  )
  try {
    await act(async () => {
      await setup.renderOnce()
    })
    const title = setup.captureCharFrame().split('\n')[0] ?? ''
    const left = ' Q3Studio   File   Edit   View   Help'
    const cost = `${md.clock_outline}$0.00 ${cod.folder}$0.00 `
    const right = `${md.file_cog_outline} Default   ${cod.type_hierarchy} Flow   ${cost}`
    expect(title).toBe(
      left + ' '.repeat(80 - Bun.stringWidth(left + right)) + right,
    )
    expect(setup.captureCharFrame()).toContain('VLSIT')
    expect(setup.captureCharFrame()).toContain('Ask Assistant…')
    expect(setup.captureCharFrame()).toContain('Home › Assistant')
    expect(setup.captureCharFrame()).toContain('New line')
    async function clickLabel(label: string) {
      const rows = setup.captureCharFrame().split('\n')
      const y = rows.findIndex((row) => row.includes(label))
      const row = rows[y]
      if (!row) throw new Error(`Missing label: ${label}`)
      const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
      await act(async () => {
        await setup.mockMouse.click(x + 1, y)
      })
      await act(async () => {
        await setup.renderOnce()
      })
    }
    await clickLabel('Default')
    const status = () => setup.captureCharFrame().split('\n')[23] ?? ''
    expect(status()).toContain('Titlebar › Mode')
    expect(status()).toContain(md.arrow_up_down)
    expect(setup.captureCharFrame()).toContain('Unattended')
    act(() => setup.mockInput.pressArrow('down'))
    act(() => setup.mockInput.pressArrow('down'))
    act(() => setup.mockInput.pressEnter())
    await act(async () => {
      await setup.renderOnce()
    })
    expect(setup.captureCharFrame().split('\n')[0]).toContain(
      `${md.robot_outline} Auto`,
    )
    expect(status()).not.toContain(md.arrow_up_down)
    await clickLabel('Auto')
    await clickLabel('Unattended')
    const longest = setup.captureCharFrame().split('\n')[0] ?? ''
    expect(longest).toContain(`${md.robot_industrial_outline} Unattended`)
    expect(longest).toEndWith(`${cod.type_hierarchy} Flow   ${cost}`)
    await clickLabel('File')
    expect(setup.captureCharFrame()).toContain('New Project')
    act(() => setup.mockInput.pressEscape())
    await act(async () => {
      await setup.renderOnce()
    })
    expect(setup.captureCharFrame()).not.toContain('New Project')
  } finally {
    act(() => setup.renderer.destroy())
  }
})
