import { expect, test } from 'bun:test'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import { createMockLauncher } from '../../src/api/mock'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from '../runtime/render-tui'

test('Sites restores only on request and confirms removal', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  await client.workflow.changeSite({
    action: 'install',
    scope: 'project',
    id: 'tools',
    source: '/repo/tools',
    version: 'main',
  })
  const list = client.workflow.listSites
  let missing = true
  const api = {
    ...client,
    workflow: {
      ...client.workflow,
      listSites: async () =>
        (await list()).map((row) =>
          row.id === 'tools' && missing
            ? { ...row, status: 'missing' as const }
            : row,
        ),
      changeSite: async (
        change: Parameters<typeof client.workflow.changeSite>[0],
      ) => {
        await client.workflow.changeSite(change)
        missing = false
      },
    },
  }
  const manifest = {
    ...routeManifest,
    root: {
      ...routeManifest.root,
      layout: ({ children }: PropsWithChildren) => (
        <ThemeProvider theme="dark">
          <AppShell client={api}>{children}</AppShell>
        </ThemeProvider>
      ),
    },
  }
  const ui = await renderTui(
    <RouterView store={createNavigationStore('/')} manifest={manifest} />,
    { width: 130, height: 32 },
  )
  const frame = async () => {
    await act(async () => {
      await ui.renderOnce()
    })
  }
  async function click(label: string) {
    await frame()
    const rows = ui.captureCharFrame().split('\n')
    const y = rows.findIndex((row) => row.includes(label))
    const line = rows[y]
    if (!line) throw new Error(`${label} missing in ${ui.captureCharFrame()}`)
    await act(async () => {
      await ui.mockMouse.click(
        Bun.stringWidth(line.slice(0, line.indexOf(label))) + 1,
        y,
      )
    })
    await frame()
  }
  try {
    await frame()
    expect(ui.captureCharFrame()).toContain('Restore All')
    expect(missing).toBe(true)
    await click('Restore All')
    expect(missing).toBe(false)
    await click('View')
    await click('Flow Manager')
    await click('Sites')
    await click('tools')
    await click('Uninstall')
    expect(ui.captureCharFrame()).toContain('Uninstall site')
    await click('Cancel')
    expect((await list()).some((row) => row.id === 'tools')).toBe(true)
    await click('Install')
    expect(ui.captureCharFrame()).toContain('Branch, tag or commit')
  } finally {
    await act(() => ui.renderer.destroy())
  }
})
