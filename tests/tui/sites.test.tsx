import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { projectRoutes } from '../../src/tui/start'
import { setup } from '../integration/runtime-fixture'
import { renderTui } from '../runtime/render-tui'

const linux = test.skipIf(process.platform !== 'linux')

linux('Sites restores only on request and confirms removal', async () => {
  const project = await setup('true')
  try {
    const source = join(project.root, 'upstream')
    const step = join(source, 'steps', 'example')
    mkdirSync(step, { recursive: true })
    writeFileSync(
      join(step, 'STEP.md'),
      '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n',
    )
    project.git('-C', source, 'init', '-qb', 'main')
    project.git('-C', source, 'add', '.')
    project.git('-C', source, 'commit', '-qm', 'Seed site')
    await project.c.workflow.changeSite({
      action: 'install',
      scope: 'project',
      id: 'tools',
      source,
      version: 'main',
    })
    rmSync(join(project.root, '.q3studio/sites/tools'), { recursive: true })
    await verifySites(project.c)
  } finally {
    await project.close()
  }
})

async function verifySites(client: Awaited<ReturnType<typeof setup>>['c']) {
  const manifest = projectRoutes(client)
  const list = client.workflow.listSites
  const ui = await renderTui(
    <RouterView store={createNavigationStore('/')} manifest={manifest} />,
    { width: 130, height: 32 },
  )
  const frame = async () => {
    await act(async () => {
      await Bun.sleep(20)
      await ui.renderOnce()
    })
  }
  async function waitFor(condition: () => boolean) {
    for (let attempt = 0; attempt < 60; attempt++) {
      await frame()
      if (condition()) return
    }
    throw Error(ui.captureCharFrame())
  }
  const includes = (label: string) => ui.captureCharFrame().includes(label)
  async function click(label: string) {
    await waitFor(() => includes(label))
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
    await waitFor(() => includes('Restore All'))
    await act(async () => {
      expect((await list())[0]?.status).toBe('missing')
    })
    await click('Restore All')
    await waitFor(() => !includes('Restore All'))
    await act(async () => {
      expect((await list())[0]?.status).toBe('installed')
    })
    await click('View')
    await click('Flow Manager')
    await click('Sites')
    await click('tools')
    await click('Uninstall')
    expect(ui.captureCharFrame()).toContain('Uninstall site')
    await click('Cancel')
    await act(async () => {
      expect((await list()).some((row) => row.id === 'tools')).toBe(true)
    })
    await click('Install')
    expect(ui.captureCharFrame()).toContain('Branch, tag or commit')
  } finally {
    await act(() => ui.renderer.destroy())
  }
}
