import { test as bunTest, expect } from 'bun:test'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { projectRoutes } from '../../src/tui/start'
import { openTestProject } from '../fixtures/project'
import { renderTui } from './render-tui'

const test = bunTest.skipIf(process.platform !== 'linux')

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
