import { expect, test } from 'bun:test'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import { createMockLauncher } from '../../src/api/mock'
import type { ProblemDetails } from '../../src/api/problems'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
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
  const launcher = createMockLauncher('flow-tree')
  const client = await launcher.openProject('/demo')
  const control = launcher.control()
  control.problem(problem)
  const store = createNavigationStore('/')
  const manifest = {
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
  const ui = await renderTui(<RouterView manifest={manifest} store={store} />, {
    width,
    height: 32,
    kittyKeyboard: true,
  })
  const screen = () => ui.captureCharFrame()
  async function frame() {
    await act(async () => {
      await ui.renderOnce()
    })
  }
  async function click(label: string) {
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
    control,
    screen,
    click,
    open,
    frame,
    ui,
    async close() {
      act(() => ui.renderer.destroy())
      await client.close()
    },
  }
}

test('Open settings selects the reported layer and field', async () => {
  const s = await setup(diagnostic, 84)
  try {
    await s.open()
    await s.click('Open settings')
    expect(s.screen()).toContain('Project / Tickets')
    expect(s.screen()).toContain('Repair rounds')
    expect(s.ui.renderer.currentFocusedEditor).toBeTruthy()
  } finally {
    await s.close()
  }
})

test('tool navigation selects the layer providing the command', async () => {
  const s = await setup({
    ...diagnostic,
    target: { kind: 'tool', tool: 'sim' },
    actions: ['open_settings'],
  })
  try {
    await s.open()
    await s.click('Open settings')
    expect(s.screen()).toContain('User / Tools / sim')
    expect(s.screen()).toContain('simulator --top')
  } finally {
    await s.close()
  }
})

test('Select model opens Models with the saved selection', async () => {
  const s = await setup({
    ...diagnostic,
    target: { kind: 'connection', connectionId: 'demo' },
    actions: ['select_model', 'open_settings'],
  })
  try {
    await s.open()
    await s.click('Select model')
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

test('Reconnect opens the specified connection without initiating sign-in', async () => {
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
    expect(s.screen()).toContain('User / Connections / gateway')
    expect(calls).toBe(0)
  } finally {
    await s.close()
  }
})

test('Open definition follows a flow diagnostic to the step source and exact cursor location', async () => {
  const s = await setup()
  try {
    const last = (await s.client.workflow.listDefinitions('step')).at(-1)
    const flow = (await s.client.workflow.listDefinitions('flow'))[0]
    if (!last || !flow) throw Error()
    const doc = await s.client.workflow.getDefinition(last.key)
    await act(async () =>
      s.control.problem({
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
      s.control.problem({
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
})

test('reconnect refreshes actions in an open dialog and ignores old list responses', async () => {
  const s = await setup()
  try {
    await s.open()
    const stale = Promise.withResolvers<{ items: ProblemDetails[] }>()
    let calls = 0
    s.client.problems.list = async () =>
      ++calls === 1 ? stale.promise : { items: [diagnostic] }
    s.client.problems.get = async () => ({
      ...diagnostic,
      actions: ['select_model'],
    })
    await act(async () => {
      s.control.problem(diagnostic)
    })
    await act(async () => {
      s.control.setConnection('reconnecting')
      s.control.setConnection('connected')
    })
    await act(async () => stale.resolve({ items: [] }))
    await s.frame()
    expect(s.screen()).toContain('Select model')
    expect(s.screen()).not.toContain('Open settings')
  } finally {
    await s.close()
  }
})

test('stale details cannot redirect and a reconnect reloads current diagnostics', async () => {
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
      s.control.setConnection('reconnecting')
      s.control.setConnection('connected')
    })
    await s.frame()
    expect(s.screen()).toContain('No problems to display.')
    s.client.problems.list = list
  } finally {
    await s.close()
  }
})
