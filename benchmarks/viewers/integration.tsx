import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import type { ProjectClient } from '../../src/api/client'
import { projectRoutes } from '../../src/tui/start'
import { openTestProject } from '../../tests/fixtures/project'
import { definition } from '../../tests/fixtures/workflow'
import { renderTui } from '../../tests/runtime/render-tui'

const source = { kind: 'project' } as const
const flow = { source, id: 'viewer' } as const

async function seed(project: Awaited<ReturnType<typeof openTestProject>>) {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: project.root,
      env: {
        PATH: process.env.PATH,
        HOME: project.home,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
  git('init', '-qb', 'main')
  git(
    '-c',
    'user.name=Benchmark',
    '-c',
    'user.email=benchmark@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Seed benchmark project',
  )
  const { client, root } = project
  const done = join(root, 'simulation.done')
  const generate = `/bin/sh -c 'printf "%s\\n" "module uart;" "endmodule" > uart.sv'`
  const simulate = `/bin/sh -c 'while [ ! -f "$1" ]; do sleep 0.05; done' sh ${done}`
  await Bun.write(
    join(root, '.q3studio/config.yaml'),
    `execution: {max_parallel_worktrees: 2}
tools:
  generate: {cmd: ${JSON.stringify(generate)}, cwd: .}
  simulate: {cmd: ${JSON.stringify(simulate)}, cwd: .}
`,
  )
  for (const [kind, id, body] of [
    [
      'step',
      'generate',
      `display_name: RTL Generation
gate: manual
outputs:
  rtl: {paths: [uart.sv], view: {kind: document}}
tasks:
  - generate: {type: tool, tool: generate, write: [rtl]}`,
    ],
    [
      'step',
      'sim',
      `display_name: Simulation
gate: manual
tasks:
  - simulate: {type: tool, tool: simulate}`,
    ],
    ['stage', 'rtl', 'steps: [generate]'],
    ['stage', 'dv', 'steps: [sim]'],
    ['flow', flow.id, 'stages: [rtl, dv]'],
  ] as const) {
    await client.workflow.createDefinition({
      key: { kind, id, source },
      content: definition(body),
    })
  }
  await client.workflow.selectFlow(flow)
  for (const check of await client.tools.check()) {
    if (check.status !== 'untrusted')
      throw Error(`Unexpected tool status: ${check.status}`)
    await client.workspace.trustExternalSource(check.source, check.revision)
  }
  const preview = await client.execution.preview({ flow })
  const run = await client.execution.execute({ previewId: preview.id })
  const state = () => client.execution.getState(run.executionId)
  await until(async () => {
    const { steps } = await state()
    return (
      steps['rtl.generate']?.status === 'waiting' &&
      steps['dv.sim']?.status === 'running'
    )
  }, 'generation output and running simulation')
  return { done, state }
}

async function until(check: () => boolean | Promise<boolean>, message: string) {
  const end = Date.now() + 10000
  while (!(await check())) {
    if (Date.now() >= end) throw Error(`Timed out waiting for ${message}.`)
    await act(async () => {
      await Bun.sleep(20)
    })
  }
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
async function main() {
  await using project = await openTestProject()
  const run = await seed(project)
  const { client } = project
  const calls: string[] = []
  const getFileContent = client.artifacts.getFileContent
  const measured: ProjectClient = {
    ...client,
    artifacts: {
      ...client.artifacts,
      getFileContent(request, options) {
        calls.push(request.path)
        return getFileContent(request, options)
      },
    },
  }
  const ui = await renderTui(
    <RouterView
      store={createNavigationStore('/execution')}
      manifest={projectRoutes(measured)}
    />,
    { width: 110, height: 30, kittyKeyboard: true, nativeSceneVerify: false },
  )
  const screen = () => ui.captureCharFrame()
  const frame = () =>
    act(async () => {
      await ui.renderOnce()
    })
  const waitFor = (text: string) =>
    until(async () => {
      await frame()
      return screen().includes(text)
    }, text)
  async function click(label: string, expected: string) {
    await waitFor(label)
    const lines = screen().split('\n')
    const y = lines.findIndex((line) => line.includes(label))
    const line = lines[y]
    if (!line) throw Error('Missing ' + label)
    const x = Bun.stringWidth(line.slice(0, line.indexOf(label))) + 1
    const t = performance.now()
    await act(async () => {
      await ui.mockMouse.click(x, y)
    })
    await waitFor(expected)
    return performance.now() - t
  }

  try {
    await click('RTL Generation', 'Description')
    const open = await click('Outputs', 'module uart')
    const before = calls.length
    const start = performance.now()
    await act(async () => {
      await Bun.write(run.done, '')
      await until(
        async () => (await run.state()).steps['dv.sim']?.status === 'waiting',
        'simulation result',
      )
    })
    await frame()
    if (!screen().includes('module uart')) throw Error('Selection changed')
    const update = performance.now() - start
    const unrelatedReads = calls.slice(before)
    const samples = [memory()]
    const durations = []
    for (let i = 1; i <= Number(process.env.CYCLES ?? 20); i++) {
      const overview = await click('Overview', 'Description')
      const output = await click('Outputs', 'module uart')
      durations.push({ overview, output })
      if (i % 5 === 0) samples.push(memory())
    }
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
  } finally {
    act(() => ui.renderer.destroy())
  }
}

await main()
process.exit(0)
