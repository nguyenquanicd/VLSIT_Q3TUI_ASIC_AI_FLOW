import { expect, test } from 'bun:test'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import type { ProblemDetails } from '../../src/api/problems'
import type { ClientEvent, ConnectionState } from '../../src/api/sync'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { projectRoutes } from '../../src/tui/start'
import { openTestProject } from '../fixtures/project'
import { seedAuthoringFlow } from '../fixtures/workflow'
import { renderTui } from './render-tui'

const diagnostic: ProblemDetails = {
  id: 'diagnostic',
  code: 'INVALID_SETTING',
  severity: 'error',
  scope: {},
  affected: 'Diagnostic target',
  message: 'Check this field',
  target: {
    kind: 'setting',
    layer: 'project',
    path: ['tickets', 'max_repair_rounds'],
  },
  actions: ['open_settings'],
}
async function setup(problem = diagnostic, width = 110) {
  const project = await openTestProject()
  try {
    return await renderProblems(project, problem, width)
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}

async function renderProblems(
  project: Awaited<ReturnType<typeof openTestProject>>,
  problem: ProblemDetails,
  width: number,
) {
  const { client } = project
  await seedAuthoringFlow(client.workflow)
  const settings = await client.settings.get('user')
  await client.settings.apply({
    layer: 'user',
    revision: settings.revision,
    edits: [
      { op: 'set', path: ['tools', 'sim', 'cmd'], value: 'simulator --top' },
      { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
      {
        op: 'set',
        path: ['llm', 'connections', 'demo'],
        value: { provider: 'openai', models: { uart: {} } },
      },
      {
        op: 'set',
        path: ['llm', 'connections', 'gateway'],
        value: {
          provider: 'openai-compatible',
          base_url: 'http://127.0.0.1:1',
        },
      },
    ],
  })

  // Feed precise diagnostic and reconnect messages to the UI. All unrelated
  // queries and navigation still use the real project client.
  let current = problem
  const counts = { errors: 1, warnings: 0 }
  const snapshot = client.getSnapshot
  client.getSnapshot = async (options) => ({
    ...(await snapshot(options)),
    problems: counts,
  })
  const initial = await client.getSnapshot()
  let revision = initial.revision
  const listeners = new Set<(event: ClientEvent) => void>()
  client.subscribe = (listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const emit = (event: ClientEvent) => {
    for (const listener of listeners) listener(event)
  }
  function showProblem(problem: ProblemDetails) {
    current = problem
    emit({ type: 'problems.updated', problem, counts, revision: ++revision })
  }
  const setConnection = (state: ConnectionState) =>
    emit({ type: 'connection.changed', state })
  client.problems.list = async () => ({ items: [current] })
  client.problems.get = async (id) => {
    if (id !== current.id) throw Error(`Unexpected diagnostic: ${id}`)
    return current
  }

  const store = createNavigationStore('/')
  const manifest = projectRoutes(client)
  const ui = await renderTui(<RouterView manifest={manifest} store={store} />, {
    width,
    height: 32,
    kittyKeyboard: true,
  })
  const screen = () => ui.captureCharFrame()
  async function frame() {
    await act(async () => {
      await Bun.sleep(20)
      await ui.renderOnce()
    })
  }
  async function waitFor(label: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (screen().includes(label)) return
      await frame()
    }
    throw Error(`Missing ${label} in ${screen()}`)
  }
  async function click(label: string) {
    await waitFor(label)
    const rows = screen().split('\n')
    const y = rows.findIndex((row) => row.includes(label))
    const row = rows[y]
    if (!row) throw Error(`Missing ${label} in ${screen()}`)
    const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
    await act(async () => {
      await ui.mockMouse.click(x + 1, y)
    })
    await frame()
  }
  async function open() {
    await click(cod.error)
    await click('Diagnostic target')
  }
  await frame()
  return {
    client,
    showProblem,
    setConnection,
    screen,
    click,
    open,
    frame,
    waitFor,
    ui,
    async close() {
      act(() => ui.renderer.destroy())
      await project[Symbol.asyncDispose]()
    },
  }
}

const linux = test.skipIf(process.platform !== 'linux')

linux('Open settings selects the reported layer and field', async () => {
  const s = await setup(diagnostic, 84)
  try {
    await s.open()
    await s.click('Open settings')
    await s.waitFor('Repair rounds')
    expect(s.screen()).toContain('Project / Tickets')
    expect(s.screen()).toContain('Repair rounds')
    expect(s.ui.renderer.currentFocusedEditor).toBeTruthy()
  } finally {
    await s.close()
  }
})

linux('tool navigation selects the layer providing the command', async () => {
  const s = await setup({
    ...diagnostic,
    target: { kind: 'tool', tool: 'sim' },
    actions: ['open_settings'],
  })
  try {
    await s.open()
    await s.click('Open settings')
    await s.waitFor('simulator --top')
    expect(s.screen()).toContain('User / Tools / sim')
    expect(s.screen()).toContain('simulator --top')
  } finally {
    await s.close()
  }
})

linux('Select model opens Models with the saved selection', async () => {
  const s = await setup({
    ...diagnostic,
    target: { kind: 'connection', connectionId: 'demo' },
    actions: ['select_model', 'open_settings'],
  })
  try {
    await s.open()
    await s.click('Select model')
    await s.waitFor('demo/uart')
    expect(s.screen()).toContain('User / Models')
    expect(s.screen()).toContain('demo/uart')
    await act(async () => {
      s.ui.mockInput.pressKey('TAB')
    })
    await s.frame()
    await act(async () => {
      s.ui.mockInput.pressKey('TAB', { shift: true })
    })
    await s.frame()
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('demo/uart')
  } finally {
    await s.close()
  }
})

linux(
  'Reconnect opens the specified connection without initiating sign-in',
  async () => {
    const s = await setup({
      ...diagnostic,
      target: { kind: 'connection', connectionId: 'gateway' },
      actions: ['reconnect', 'open_settings'],
    })
    try {
      let calls = 0
      s.client.connections.reconnect = async () => {
        calls++
        throw Error()
      }
      await s.open()
      await s.click('Reconnect')
      await s.waitFor('User / Connections / gateway')
      expect(s.screen()).toContain('User / Connections / gateway')
      expect(calls).toBe(0)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Open definition follows a flow diagnostic to the step source and exact cursor location',
  async () => {
    const s = await setup()
    try {
      const last = (await s.client.workflow.listDefinitions('step')).at(-1)
      const flow = (await s.client.workflow.listDefinitions('flow'))[0]
      if (!last || !flow) throw Error()
      const doc = await s.client.workflow.getDefinition(last.key)
      await act(async () =>
        s.showProblem({
          ...diagnostic,
          target: { kind: 'definition', definition: flow.key },
          location: { path: doc.path, line: 2, column: 4 },
          actions: ['open_definition'],
        }),
      )
      await s.frame()
      await s.open()
      await s.click('Open definition')
      await s.frame()
      const editor = s.ui.renderer.currentFocusedEditor
      expect(editor?.plainText).toBe(doc.content)
      expect(editor?.cursorOffset).toBe(doc.content.indexOf('\n') + 4)
      await act(async () =>
        s.showProblem({
          ...diagnostic,
          target: { kind: 'definition', definition: doc.key },
          location: { path: doc.path, line: 1, column: 2 },
          actions: ['open_definition'],
        }),
      )
      await s.frame()
      await s.click('Problems')
      await s.click('Diagnostic target')
      await s.click('Open definition')
      await s.frame()
      expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(1)
    } finally {
      await s.close()
    }
  },
)

linux(
  'reconnect refreshes actions in an open dialog and ignores old list responses',
  async () => {
    const s = await setup()
    try {
      await s.open()
      await s.waitFor('Open settings')
      const stale = Promise.withResolvers<{ items: ProblemDetails[] }>()
      const started = Promise.withResolvers<AbortSignal>()
      let phase: 'hold' | 'reconnecting' | 'connected' = 'hold'
      let oldSignal: AbortSignal | undefined
      let freshLists = 0
      const freshDetails: string[] = []
      s.client.problems.list = async (_filter, options) => {
        if (phase === 'hold' && !oldSignal) {
          if (!options?.signal) throw Error('Missing list abort signal')
          oldSignal = options.signal
          started.resolve(oldSignal)
          return stale.promise
        }
        if (phase === 'connected') freshLists++
        return { items: [diagnostic] }
      }
      s.client.problems.get = async (id) => {
        if (phase !== 'connected') return diagnostic
        freshDetails.push(id)
        return { ...diagnostic, actions: ['select_model'] }
      }
      await act(async () => {
        s.showProblem(diagnostic)
      })
      const signal = await started.promise
      expect(signal.aborted).toBe(false)
      await act(async () => {
        phase = 'reconnecting'
        s.setConnection('reconnecting')
      })
      await act(async () => {
        phase = 'connected'
        s.setConnection('connected')
      })
      await s.waitFor('Select model')
      expect(freshLists).toBeGreaterThan(0)
      expect(freshDetails).toContain(diagnostic.id)
      expect(signal.aborted).toBe(true)
      expect(s.screen()).not.toContain('Open settings')

      let staleRead = false
      await act(async () => {
        // Deliberately deliver the aborted request, and observe consumption
        // of its page rather than just resolution of the fixture promise.
        stale.resolve({
          get items() {
            staleRead = true
            return []
          },
        })
      })
      await s.frame()
      expect(staleRead).toBe(true)
      expect(s.screen()).toContain('Select model')
      expect(s.screen()).not.toContain('Open settings')
    } finally {
      await s.close()
    }
  },
)

linux(
  'stale details cannot redirect and a reconnect reloads current diagnostics',
  async () => {
    const s = await setup()
    try {
      await s.open()
      const get = s.client.problems.get
      s.client.problems.get = async (id) => ({
        ...(await get(id)),
        location: { path: 'changed', line: 3 },
      })
      await s.click('Open settings')
      expect(s.screen()).toContain('Problem changed')
      await s.click('Close')
      const list = s.client.problems.list
      s.client.problems.list = async () => ({ items: [] })
      await act(async () => {
        s.setConnection('reconnecting')
        s.setConnection('connected')
      })
      await s.frame()
      expect(s.screen()).toContain('No problems to display.')
      s.client.problems.list = list
    } finally {
      await s.close()
    }
  },
)
