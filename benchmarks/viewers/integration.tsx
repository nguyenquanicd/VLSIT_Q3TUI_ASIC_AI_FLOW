import { readFileSync } from 'node:fs'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import { createMockLauncher } from '../../src/api/mock'
import type { ProjectClient } from '../../src/api/client'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from '../../tests/runtime/render-tui'

const launcher = createMockLauncher('flow-tree')
const project = await launcher.openProject('/demo')
const calls: string[] = []
const client: ProjectClient = {
  ...project,
  artifacts: {
    ...project.artifacts,
    getFileContent(request, options) {
      calls.push(request.path)
      return project.artifacts.getFileContent(request, options)
    },
  },
}
const store = createNavigationStore('/execution')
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
const ui = await renderTui(<RouterView store={store} manifest={manifest} />, {
  width: 110,
  height: 30,
  kittyKeyboard: true,
  nativeSceneVerify: false,
})
async function frame() {
  await act(async () => {
    await ui.renderOnce()
  })
}
function memory() {
  Bun.gc(true)
  return {
    rssMiB:
      Number(
        readFileSync('/proc/self/status', 'utf8').match(/VmRSS:\s+(\d+)/)?.[1],
      ) / 1024,
    heapMiB: process.memoryUsage().heapUsed / 1048576,
  }
}
async function click(label: string, expected: string) {
  const lines = ui.captureCharFrame().split('\n')
  const y = lines.findIndex((line) => line.includes(label))
  const line = lines[y]
  if (!line) throw Error('Missing ' + label)
  const x = Bun.stringWidth(line.slice(0, line.indexOf(label))) + 1
  const t = performance.now()
  await act(async () => {
    await ui.mockMouse.click(x, y)
  })
  await frame()
  if (!ui.captureCharFrame().includes(expected))
    throw Error('Missing ' + expected)
  return performance.now() - t
}
await frame()
await click('RTL Generation', 'Description')
const open = await click('Outputs', 'module uart')
const simulation = (await client.getSnapshot()).execution?.steps['dv.sim']
  ?.currentRunId
if (!simulation) throw Error('Missing unrelated run')
const before = calls.length
const t = performance.now()
await act(async () => {
  launcher.control().finishRun(simulation)
})
await frame()
if (!ui.captureCharFrame().includes('module uart'))
  throw Error('Selection changed')
const update = performance.now() - t
const unrelatedReads = calls.slice(before)
const samples = [memory()],
  durations = []
for (let i = 1; i <= Number(process.env.CYCLES ?? 20); i++) {
  const overview = await click('Overview', 'Description')
  const output = await click('Outputs', 'module uart')
  durations.push({ overview, output })
  if (i % 5 === 0) samples.push(memory())
}
act(() => ui.renderer.destroy())
await client.close()
console.log(
  JSON.stringify({
    kind: 'integration',
    open,
    update,
    unrelatedReads,
    samples,
    durations,
  }),
)
process.exit(0)
