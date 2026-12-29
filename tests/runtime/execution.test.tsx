import { expect, mock, spyOn, test } from 'bun:test'
import {
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RGBA, TextAttributes } from '@opentui/core'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import type {
  BranchDecision,
  ExecuteRequest,
  ExecutionPreview,
  ExecutionSelection,
  ExecutionState,
  SelectiveStepPlan,
  StepModelState,
  StepRun,
  StepWebAccessState,
} from '../../src/api/execution'
import type { ResultRef, ReviewItem, StepResult } from '../../src/api/review'
import type { ConnectionInfo } from '../../src/api/settings'
import type { ClientEvent, ProjectSnapshot } from '../../src/api/sync'
import type { LogChunk, LogRead, ToolCall } from '../../src/api/tools'
import type { StepBranch } from '../../src/api/workflow'
import { ModelFailure } from '../../src/server/runtime/models/types'
import { executionDetails } from '../../src/tui/features/execution/lib/step-status'
import {
  codeWindow,
  indexCode,
} from '../../src/tui/features/execution/utils/code'
import {
  documentSections,
  markdownBlocks,
  renderMarkdown,
} from '../../src/tui/features/execution/utils/markdown'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { fa } from '../../src/tui/lib/ui/nerd-fonts/sets/fa'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { buttonStyles, themes } from '../../src/tui/lib/ui/styles'
import { projectRoutes } from '../../src/tui/start'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import {
  openUartDetachProject,
  uartDetach,
} from '../fixtures/flows/uart/detach'
import { openLiveToolProject } from '../fixtures/flows/uart/live-tool'
import { openUartRepairProject } from '../fixtures/flows/uart/repair'
import { openTestProject } from '../fixtures/project'
import { openSettingsProject } from '../fixtures/settings'
import { definition, seedAuthoringFlow } from '../fixtures/workflow'
import { flow as chipFlow, setup, until } from '../integration/runtime-fixture'
import { renderTui } from './render-tui'

test('Document headings preserve introductions, duplicate titles and fenced examples', () => {
  const parts = documentSections(
    'Intro\n\n# UART\n\n~~~md\n## Example\n~~~\n\nUART\n----\n\nEnd',
  )
  expect(parts.map((p) => [p.level, p.title])).toEqual([
    [0, ''],
    [1, 'UART'],
    [2, 'UART'],
  ])
  expect(parts[1]?.content).toContain('## Example')
  expect(parts[1]?.id).not.toBe(parts[2]?.id)
  expect(documentSections('Plain text')).toHaveLength(1)
})

test('Markdown preserves nested output data and styles inline code', () => {
  const { chunks } = renderMarkdown(
    '# Kết quả\n\n- **UART**\n  - `tx`\n\n~~~sv\nassign tx = data;\n~~~\n\n| Port | Bits |\n| --- | --- |\n| TX | 1 |',
    themes.dark,
  )
  const text = chunks.map((chunk) => chunk.text).join('')
  expect(text).toContain('Kết quả')
  expect(text).toContain('• UART\n  • tx')
  expect(text).toContain('assign tx = data;')
  expect(text).toContain('TX │ 1')
  expect(chunks.find((chunk) => chunk.text === 'tx')?.fg).toBeDefined()
})

test('Code colors survive a jump into a block comment', () => {
  const code = indexCode(
    [
      '"/*" // /*',
      'module uart;',
      '/*',
      ...Array(50).fill('module hidden;'),
      '*/ assign tx = 1;',
    ].join('\n'),
    'rtl.sv',
  )
  const first = codeWindow(code, 0, 2, themes.dark).chunks
  const last = codeWindow(code, 52, 2, themes.dark).chunks
  const keyword = first.find((c) => c.text === 'module')?.fg
  expect(keyword).toBeDefined()
  expect(last.find((c) => c.text === 'module hidden;')?.fg).toEqual(last[0]?.fg)
  expect(last.find((c) => c.text === 'assign')?.fg).toEqual(keyword)
  expect(last.map((c) => c.text).join('')).toBe(
    '53  module hidden;\n54  */ assign tx = 1;',
  )
})

const linux = test.skipIf(process.platform !== 'linux')

linux('Files scroll horizontally without wrapping long lines', async () => {
  const project = await setup(
    `/bin/sh -c 'printf "%s\\r\\n" "module ${'x'.repeat(55)} tail;" "endmodule" > uart.sv'`,
    '    cwd: .\n',
    `---
schema_version: 1
version: 1.0.0
description: Generate RTL.
display_name: RTL Generation
gate: manual
outputs:
  rtl: {paths: [uart.sv], view: {kind: files}}
tasks:
  - write:
      type: tool
      tool: lint
      write: [rtl]
---
`,
  )
  try {
    await project.trust()
    const id = await project.start()
    await until(
      () =>
        project.state.executions.get(id).state.execution.status !== 'running',
    )
    const { execution } = project.state.executions.get(id).state
    if (execution.status !== 'waiting')
      throw Error(`Expected a reviewable result: ${JSON.stringify(execution)}`)
    const s = await renderExecution(project.c, 24, 80)
    try {
      await s.waitFor('RTL Generation')
      await s.click('RTL Generation')
      await s.waitFor('Outputs')
      await s.click('Outputs')
      await s.waitFor('1  module')
      expect(s.screen()).toContain('2  endmodule')
      expect(s.screen()).not.toContain('tail;')
      await s.click('1  module')
      for (let i = 0; i < 35; i++) await s.key('ARROW_RIGHT')
      expect(s.screen()).toContain('tail;')
    } finally {
      await s.close()
    }
  } finally {
    await project.close()
  }
})

async function renderSpecification(
  height: number,
  width = 110,
  options: {
    observer?: boolean
    prepare?: (
      manager: ProjectClient,
      runId: string,
      displayed: ProjectClient,
    ) => Promise<void>
  } = {},
) {
  const fixture = new URL('../fixtures/flows/uart/spec.md', import.meta.url)
  return renderArtifactStep(
    `/bin/cp ${JSON.stringify(fixture.pathname)} spec.md`,
    'Specification',
    `
outputs:
  spec: {paths: [spec.md], view: {kind: sections, review: true}}
tasks:
  - document: {type: tool, tool: lint, write: [spec]}
`,
    height,
    width,
    { ...options, openOutputs: true },
  )
}

async function renderGeneration(
  height: number,
  width = 110,
  options: {
    rawReport?: boolean
    openOutputs?: boolean
    prepare?: (client: ProjectClient, runId: string) => Promise<void>
  } = {},
) {
  const script = new URL('../fixtures/flows/uart/generate.sh', import.meta.url)
  return renderArtifactStep(
    '/bin/sh ./generate.sh',
    'RTL Generation',
    `
model: demo/uart
outputs:
  generate:
    paths: [rtl/uart.sv, rtl/uart_tx.sv, rtl/uart_rx.sv]
    view: {kind: files, title: RTL Source}
  report:
    paths: [reports/report.md]
${options.rawReport ? '' : '    view: {kind: document, title: Generation Report}'}
  metrics:
    paths: [reports/metrics.json]
    view: {kind: table, title: RTL Metrics, rows: $.modules, id: module, columns: [module, inputs, outputs], review: true}
tasks:
  - generate: {type: tool, tool: lint, write: [generate, report, metrics]}
pass:
  - {kind: exists, artifact: generate}
`,
    height,
    width,
    { ...options, script },
  )
}

async function renderSynthesis(
  height: number,
  width: number,
  prepare?: (client: ProjectClient, runId: string) => Promise<void>,
) {
  const script = new URL(
    '../fixtures/flows/uart/synthesize.sh',
    import.meta.url,
  )
  return renderArtifactStep(
    '/bin/sh ./generate.sh',
    'Synthesis',
    `
outputs:
  synth:
    paths: [reports/synth.md]
    view: {kind: sections, title: Synthesis report, review: true}
  utilization:
    paths: [reports/utilization.json]
    view: {kind: table, title: Utilization, rows: $.modules, id: module, columns: [module, cells, registers], review: true}
  netlist:
    paths: [netlist/uart.v, netlist/empty.txt, netlist/uart.bin]
tasks:
  - synth: {type: tool, tool: lint, write: [synth, utilization, netlist]}
`,
    height,
    width,
    { script, prepare, openOutputs: true },
  )
}

async function renderArtifactStep(
  command: string,
  name: string,
  body: string,
  height: number,
  width: number,
  options: {
    observer?: boolean
    prepare?: (
      manager: ProjectClient,
      runId: string,
      displayed: ProjectClient,
    ) => Promise<void>
    openOutputs?: boolean
    script?: URL
  },
) {
  const project = await setup(
    command,
    '    cwd: .\n',
    `---
schema_version: 1
version: 1.0.0
description: Generate UART design evidence.
display_name: ${name}
gate: manual${body}
---
`,
  )
  try {
    if (options.script) {
      await Bun.write(
        join(project.root, 'generate.sh'),
        Bun.file(options.script),
      )
      project.git('add', 'generate.sh')
      project.git('commit', '-qm', 'Seed output tool')
    }
    await project.trust()
    const id = await project.start()
    await until(
      () =>
        project.state.executions.get(id).state.execution.status !== 'running',
    )
    if (
      options.script &&
      project.state.executions.get(id).state.execution.status === 'blocked'
    ) {
      await project.trust()
      await until(
        () =>
          project.state.executions.get(id).state.execution.status === 'waiting',
      )
    }
    const state = project.state.executions.get(id).state
    const { execution } = state
    if (execution.status !== 'waiting')
      throw Error(`Expected the ${name} gate: ${JSON.stringify(state)}`)
    const [run] = project.state.executions.get(id).runs
    if (!run) throw Error(`Missing ${name} run`)
    const client = options.observer ? project.observer : project.c
    await options.prepare?.(project.c, run.id, client)
    const getView = client.artifacts.getOutputView
    client.artifacts.getOutputView = (request, options) =>
      getView({ ...request, limit: 2 }, options)
    const s = await renderExecution(client, height, width)
    try {
      await s.click(name)
      await s.waitFor('Overview')
      const result = await client.review.getResult({ stepRunId: run.id })
      if (result.review.remaining) await s.waitFor('Outputs ')
      if (options.openOutputs) await s.click('Outputs')
    } catch (error) {
      await s.close()
      throw error
    }
    return {
      ...s,
      manager: project.c,
      run,
      close: async () => {
        try {
          await s.close()
        } finally {
          await project.close()
        }
      },
    }
  } catch (error) {
    await project.close()
    throw error
  }
}

async function renderExecution(
  client: ProjectClient,
  height = 24,
  width = 110,
) {
  const store = createNavigationStore('/execution')
  const manifest = projectRoutes(client)
  const ui = await renderTui(<RouterView manifest={manifest} store={store} />, {
    width,
    height,
    kittyKeyboard: true,
  })
  const frame = () =>
    act(async () => {
      await Bun.sleep(10)
      await ui.renderOnce()
    })
  await frame()
  const screen = () => ui.captureCharFrame()
  const control = (id: string) => ui.renderer.root.findDescendantById(id)
  const focusedControl = () => ui.renderer.currentFocusedRenderable
  async function waitForEnabled(id: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (control(id)?.focusable) return
      await frame()
    }
    throw Error(`${id} did not become enabled in ${screen()}`)
  }
  async function clickControl(id: string) {
    let geometry = 'not mounted'
    for (let attempt = 0; attempt < 100; attempt++) {
      await act(() => ui.renderOnce())
      let clicked = false
      await act(async () => {
        const node = control(id)
        if (!node) {
          geometry = 'not mounted'
          return
        }
        const { focusable, screenX, screenY, width, height } = node
        geometry = `focusable=${focusable}, bounds=${screenX},${screenY} ${width}x${height}`
        if (!focusable || width <= 0 || height <= 0) return
        clicked = true
        await ui.mockMouse.click(
          screenX + Math.floor(width / 2),
          screenY + Math.floor(height / 2),
          undefined,
          { delayMs: 0 },
        )
      })
      if (clicked) {
        await act(() => ui.renderOnce())
        return
      }
    }
    throw Error(
      `${id} did not become an enabled mouse target (${geometry}) in ${screen()}`,
    )
  }
  async function waitFor(
    label: string | RegExp | (() => boolean),
    present = true,
  ) {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const frameText = screen()
        const matches =
          typeof label === 'function'
            ? label()
            : typeof label === 'string'
              ? frameText.includes(label)
              : label.test(frameText)
        if (matches === present) return
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('OutputBusy'))
          throw error
      }
      await act(async () => {
        await Bun.sleep(10)
      })
      await frame()
    }
    throw Error(`Missing ${label} in ${screen()}`)
  }
  async function key(name: string, ctrl = false) {
    await act(async () => {
      ui.mockInput.pressKey(name, { ctrl })
    })
    await frame()
  }
  async function click(
    label: string,
    footer = false,
    dropdown = false,
    leftmost = false,
  ) {
    await waitFor(label)
    const lines = screen().split('\n')
    if (leftmost) {
      let point: { x: number; y: number } | undefined
      for (const [y, line] of lines.entries()) {
        const index = line.indexOf(label)
        if (index < 0) continue
        const x = Bun.stringWidth(line.slice(0, index))
        if (!point || x < point.x) point = { x, y }
      }
      if (!point) throw Error(screen())
      const { x, y } = point
      await act(async () => {
        await ui.mockMouse.click(x + Math.floor(Bun.stringWidth(label) / 2), y)
      })
      await frame()
      return
    }
    const y = footer
      ? lines.findIndex(
          (line) => line.includes(label) && line.includes('Request Changes'),
        )
      : lines.findIndex(
          (line) =>
            line.includes(label) &&
            (!dropdown || !/From {2}|To {2}| (?:Run|Reuse) +/.test(line)),
        )
    const line = lines[y]
    if (!line) throw Error(screen())
    const x = Bun.stringWidth(line.slice(0, line.indexOf(label)))
    await act(async () => {
      await ui.mockMouse.click(x + Math.floor(Bun.stringWidth(label) / 2), y)
    })
    await frame()
  }
  return {
    client,
    screen,
    waitFor,
    control,
    focusedControl,
    waitForEnabled,
    clickControl,
    spans: ui.captureSpans,
    scroll: async (x: number, y: number, direction: 'up' | 'down') => {
      await act(async () => {
        for (let i = 0; i < 10; i++) await ui.mockMouse.scroll(x, y, direction)
      })
      await frame()
    },
    hover: async (label: string) => {
      const lines = screen().split('\n')
      const y = lines.findIndex((line) => line.includes(label))
      const row = lines[y]
      if (!row) throw Error(screen())
      const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
      await act(async () => {
        await ui.mockMouse.moveTo(x + (Bun.stringWidth(label) > 1 ? 1 : 0), y)
      })
      await frame()
    },
    click,
    clickLeftmost: (label: string) => click(label, false, false, true),
    drag: async (from: string, to: string) => {
      const lines = screen().split('\n')
      const xy = (label: string): [number, number] => {
        const y = lines.findIndex((line) => line.includes(label))
        const row = lines[y]
        if (!row) throw Error(screen())
        return [Bun.stringWidth(row.slice(0, row.indexOf(label))), y]
      }
      const [x, y] = xy(from)
      const [end, bottom] = xy(to)
      await act(async () => {
        await ui.mockMouse.drag(x, y, end + to.length, bottom)
      })
      await frame()
    },
    type: async (text: string) => {
      await act(async () => {
        await ui.mockInput.typeText(text)
      })
      await frame()
    },
    key,
    frame,
    close: async () => {
      act(() => ui.renderer.destroy())
      await client.close()
    },
  }
}

linux(
  'An opening observer sees DV complete across an in-flight startup snapshot',
  async () => {
    await using project = await openUartDetachProject()
    const manager = project.client
    const { dv, lint } = uartDetach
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
    const preview = await manager.execution.preview({ flow: project.flow })
    const execution = await manager.execution.execute({ previewId: preview.id })
    expect(execution.outcome).toBe('started')
    const { executionId } = execution
    const running = await observe(
      'parallel DV and Lint work',
      async (signal) => {
        const snapshot = await manager.getSnapshot({ signal })
        return snapshot.execution?.steps[dv]?.status === 'running' &&
          snapshot.execution.steps[lint]?.status === 'waiting' &&
          snapshot.pendingTickets.some((ticket) => ticket.needsUserReply) &&
          snapshot.tools.some((call) => call.stepId === dv && call.lastLogAt)
          ? snapshot
          : undefined
      },
    )
    const dvRunId = running.execution?.steps[dv]?.currentRunId
    const lintRunId = running.execution?.steps[lint]?.currentRunId
    const [call] = running.tools
    const [ticket] = running.pendingTickets
    if (!dvRunId || !lintRunId || !call || !ticket)
      throw Error('Missing running DV or waiting Lint identities')
    const pid = await observe(
      'initial simulator marker',
      async () => (await project.framePid('initial')) ?? undefined,
    )
    expect(pid).toMatch(/^[1-9]\d*$/)
    for (const name of ['detached', 'following', 'answered'] as const) {
      await project.requestFrame(name)
      expect(
        await observe(
          `${name} simulator marker`,
          async () => (await project.framePid(name)) ?? undefined,
        ),
      ).toBe(pid)
    }

    const observer = await project.connect()
    const releaseResponse = new AbortController()
    const executionNotices: number[] = []
    let requested = false
    let held: ProjectSnapshot | undefined
    let refreshed: ProjectSnapshot | undefined
    let s: Awaited<ReturnType<typeof renderExecution>> | undefined
    const snapshot = observer.getSnapshot
    const subscribe = observer.subscribe
    // Gate only the first genuine snapshot at the observer's UI boundary.
    // The real IPC/SSE client remains active and the manager is not wrapped.
    observer.getSnapshot = async (options) => {
      const first = !requested
      requested = true
      const value = await snapshot(options)
      if (first) {
        held = value
        const signals = [releaseResponse.signal, AbortSignal.timeout(18000)]
        if (options?.signal) signals.push(options.signal)
        const gate = AbortSignal.any(signals)
        if (!gate.aborted)
          await new Promise<void>((resolve) => {
            gate.addEventListener('abort', () => resolve(), { once: true })
          })
        options?.signal?.throwIfAborted()
        if (!releaseResponse.signal.aborted)
          throw Error('Timed out holding the observer startup response')
      } else if (
        releaseResponse.signal.aborted &&
        value.execution?.steps[dv]?.status === 'completed'
      ) {
        refreshed ??= value
      }
      return value
    }
    observer.subscribe = (listener) =>
      subscribe((event) => {
        listener(event)
        if (
          !releaseResponse.signal.aborted &&
          event.type === 'project.changed' &&
          event.areas.includes('execution')
        )
          executionNotices.push(event.revision)
      })
    try {
      expect(observer.info.access).toBe('read_only')
      s = await renderExecution(observer, 36, 150)
      const stale = await observe('captured observer startup snapshot', () => {
        return held
      })
      expect(stale.session).toEqual(running.session)
      expect(stale.access).toBe('read_only')
      expect(stale.execution).toMatchObject({
        execution: { id: executionId, status: 'running' },
        steps: {
          [dv]: { currentRunId: dvRunId, status: 'running' },
          [lint]: { currentRunId: lintRunId, status: 'waiting' },
        },
      })
      expect(stale.tools).toMatchObject([{ id: call.id, status: 'running' }])
      expect(s.screen()).not.toContain('Simulation')

      const approvalFloor = await act(async () => {
        await project.release()
        const gated = await observe('DV manual result', async (signal) => {
          const current = await manager.getSnapshot({ signal })
          return current.pendingApprovals.some(
            ({ ref }) => ref.stepRunId === dvRunId,
          )
            ? current
            : undefined
        })
        expect(await manager.tools.getCall(call.id)).toMatchObject({
          status: 'completed',
          exitCode: 0,
        })
        const result = await manager.review.getResult({ stepRunId: dvRunId })
        expect(result).toMatchObject({
          stepId: dv,
          gate: 'manual',
          canApprove: true,
          ref: { stepRunId: dvRunId },
        })
        expect(
          gated.pendingApprovals.find(({ stepId }) => stepId === dv)?.ref,
        ).toEqual(result.ref)
        const beforeApproval = await manager.getSnapshot()
        await manager.review.approve(result.ref)
        return beforeApproval.revision
      })
      const current = await manager.execution.getState(executionId)
      expect(current.steps[dv]).toMatchObject({
        currentRunId: dvRunId,
        status: 'completed',
      })
      expect(current.steps[lint]).toMatchObject({
        currentRunId: lintRunId,
        status: 'waiting',
      })
      expect(approvalFloor).toBeGreaterThan(stale.revision)
      const notice = await observe('execution notice after DV approval', () =>
        executionNotices.find((revision) => revision > approvalFloor),
      )
      expect(s.screen()).not.toContain('Simulation')

      // Nothing triggers another mutation after this ACK. The buffered notice
      // must be sufficient to render the completed step on the first opening.
      await act(async () => releaseResponse.abort())
      await s.waitFor(`${cod.check} Simulation`)
      const fresh = await observe('fresh observer snapshot', () => refreshed)
      expect(fresh.revision).toBeGreaterThanOrEqual(notice)
      expect(fresh.session).toEqual(stale.session)
      expect(fresh.access).toBe('read_only')
      expect(fresh.execution).toMatchObject({
        execution: { id: executionId },
        steps: {
          [dv]: { currentRunId: dvRunId, status: 'completed' },
          [lint]: { currentRunId: lintRunId, status: 'waiting' },
        },
      })
      expect(fresh.pendingTickets).toMatchObject([
        { id: ticket.id, executionId, needsUserReply: true },
      ])
      await s.click(`${cod.check} Simulation`)
      await s.waitFor(/DV \/ Simulation[^\n]*\n[^\n]*Completed/)
      expect(await project.starts()).toEqual([pid])
      expect((await observer.tools.listHistory()).items).toMatchObject([
        {
          id: call.id,
          executionId,
          taskInvocationId: call.taskInvocationId,
          status: 'completed',
          retryOf: null,
        },
      ])
      expect(
        (await observer.execution.listInvocations({ stepRunId: dvRunId }))
          .items,
      ).toMatchObject([{ id: call.taskInvocationId, toolCallIds: [call.id] }])
    } finally {
      releaseResponse.abort()
      try {
        if (s) await s.close()
        else await observer.close()
      } finally {
        observer.getSnapshot = snapshot
        observer.subscribe = subscribe
      }
    }
  },
  45000,
)

linux(
  'Flow Tree roves across stages, reveals steps and restores the selected run after updates',
  async () => {
    await using project = await openUartAuthoringProject(true)
    const { client } = project
    const s = await renderExecution(client)
    try {
      await s.waitFor('Specification')
      const lines = s.screen().split('\n')
      const group = lines.findIndex((line) => line.includes('By Flow'))
      expect(lines[group]).toStartWith(`  ${cod.type_hierarchy} By Flow`)
      expect(lines[group + 1]?.split('│')[0]?.trim()).toBe('')
      expect(lines[group + 2]).toContain('RTL Design')
      await s.click('Specification')
      expect(s.screen()).toContain('RTL Design / Specification')
      expect(s.screen()).toContain('Navigate')
      await s.key('ARROW_DOWN')
      expect(s.screen()).toContain('RTL Design / RTL Generation')
      await s.key('ARROW_LEFT')
      expect(s.screen()).toContain('Toggle')
      await s.key('ARROW_LEFT')
      const tree = () =>
        s
          .screen()
          .split('\n')
          .map((line) => line.split('│')[0])
          .join('\n')
      expect(tree()).not.toContain('Specification')
      await s.key('RETURN')
      expect(tree()).toContain('Specification')
      await s.key('ARROW_RIGHT')
      expect(s.screen()).toContain('RTL Design / Specification')
      await s.key('END')
      expect(s.screen()).toContain('Implementation / Timing Analysis')
      await s.key('HOME')
      expect(s.screen()).toContain('Toggle')
      await s.click('RTL Generation')
      const id = (await client.getSnapshot()).execution?.steps['rtl.spec']
        ?.currentRunId
      if (!id) throw Error('Missing Specification run')
      await act(async () => {
        const { ref } = await client.review.getResult({ stepRunId: id })
        await client.review.approve(ref)
      })
      await s.waitFor('Awaiting gate approval')
      expect(s.screen()).toContain('RTL Design / RTL Generation')
      await s.key('RETURN')
      expect(s.screen()).toContain('Step Inspect')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Reused output is inspected via the original run outside this execution',
  async () => {
    const s = await renderGeneration(40, 120, {
      openOutputs: true,
      prepare: async (client, stepRunId) => {
        const { ref } = await client.review.getResult({ stepRunId })
        await client.review.confirmAll(ref)
        await client.review.approve(
          (await client.review.getResult({ stepRunId })).ref,
        )
        const run = await client.execution.getStepRun(stepRunId)
        const preview = await client.execution.preview({ flow: chipFlow })
        expect(preview.steps[0]?.action).toBe('reuse')
        const { executionId } = await client.execution.execute({
          previewId: preview.id,
        })
        expect(executionId).not.toBe(run.executionId)
        expect(
          (await client.execution.listStepRuns({ executionId })).items,
        ).toEqual([])
        expect(
          (await client.execution.getState(executionId)).steps[run.stepId],
        ).toMatchObject({
          reused: true,
          currentRunId: stepRunId,
        })
      },
    })
    try {
      await s.waitFor('module uart')
      expect(s.screen()).toContain('Approved')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Delegated approval can be deferred and reopened, then reviewed before explicit approval',
  async () => {
    const reason = 'Assistant approval failed for this result.'
    let fallback = false
    let emit!: ReturnType<typeof withClientEvents>
    const requests: ResultRef[] = []
    const s = await renderSpecification(42, 135, {
      prepare: async (client, runId) => {
        emit = withClientEvents(client)
        const { approve, confirmAll, getResult } = client.review
        const listStepRuns = client.execution.listStepRuns
        client.execution.listStepRuns = async (request, options) => {
          const page = await listStepRuns(request, options)
          const run = page.items.find((item) => item.id === runId)
          return run
            ? {
                ...page,
                items: [
                  ...page.items,
                  { ...run, id: 'previous-run', status: 'completed' },
                ],
              }
            : page
        }
        const result = await getResult({ stepRunId: runId })
        await confirmAll(result.ref)
        client.review.getResult = async (request, options) => {
          const result = await getResult(request, options)
          return {
            ...result,
            gate: 'auto',
            ...(fallback && !result.approval
              ? { delegatedReview: { reason } }
              : {}),
          }
        }
        client.review.approve = (ref) => {
          requests.push(ref)
          return approve(ref)
        }
      },
    })
    try {
      await s.waitFor('Frame format')
      expect(s.control('approve-step')).toBeUndefined()
      expect(s.screen()).not.toContain('Delegated approval needs review')
      const snapshot = await s.client.getSnapshot()
      const refresh = () =>
        act(async () =>
          emit({
            type: 'project.changed',
            areas: ['execution', 'review', 'artifacts'],
            revision: snapshot.revision,
          }),
        )
      fallback = true
      await refresh()
      await s.waitFor('Delegated approval needs review')
      await s.waitFor(reason)
      const exact = await s.client.review.getResult({ stepRunId: s.run.id })
      expect(exact.ref.revision).not.toBe(s.run.revision)
      // The default Enter action defers; it does not open evidence or write.
      await s.key('RETURN')
      await s.waitFor('Delegated approval needs review', false)
      await refresh()
      await s.waitForEnabled('approve-step')
      expect(s.screen()).not.toContain('Delegated approval needs review')
      expect(requests).toEqual([])

      await s.click('View')
      await s.click('Task Manager')
      await s.waitFor('No active calls.')
      await s.click('View')
      await s.click('Flow execution')
      await s.click('Specification')
      await s.waitFor('Delegated approval needs review')
      await s.click('Review and approve')
      await s.waitFor('Step Inspect › Outputs')
      await s.waitFor('Frame format')
      expect(requests).toEqual([])
      await s.click('Log')
      await s.waitFor('Run history')
      await s.waitForEnabled('approve-step')
      await s.click('previous-run')
      expect(s.control('approve-step')).toBeUndefined()
      expect(s.screen()).not.toContain('Delegated approval needs review')
      expect(requests).toEqual([])
      await s.click('Outputs')
      await s.waitForEnabled('approve-step')
      await s.click('Approve Step')
      await s.waitFor('Approved')
      expect(requests).toEqual([exact.ref])
      expect(
        (await s.client.review.getResult({ stepRunId: s.run.id })).approval,
      ).toMatchObject({
        result: exact.ref,
        actor: 'user',
        authorization: null,
      })
    } finally {
      await s.close()
    }
  },
)

linux(
  'Read-only inspection shows the delegated reason without a decision prompt',
  async () => {
    const s = await renderSpecification(42, 135, {
      observer: true,
      prepare: async (_manager, _run, displayed) => {
        const getResult = displayed.review.getResult
        displayed.review.getResult = async (request, options) => ({
          ...(await getResult(request, options)),
          gate: 'unattended',
          delegatedReview: { reason: 'Assistant needs review.' },
        })
      },
    })
    try {
      await s.waitFor('Assistant needs review.')
      expect(s.screen()).not.toContain('Delegated approval needs review')
      expect(s.control('approve-step')).toBeUndefined()
    } finally {
      await s.close()
    }
  },
)

linux(
  'A delegated review never retargets to a replacement revision after reconnect',
  async () => {
    const reason = 'Assistant approval failed for revision A.'
    let emit!: ReturnType<typeof withClientEvents>
    const release = Promise.withResolvers<void>()
    const captured = Promise.withResolvers<void>()
    const replacementRead = Promise.withResolvers<void>()
    let fallback = false
    let hold = false
    let replaced = false
    const requests: ResultRef[] = []
    const s = await renderSpecification(42, 135, {
      prepare: async (client) => {
        const { approve, getResult } = client.review
        emit = withClientEvents(client)
        client.review.getResult = async (request, options) => {
          const result = await getResult(request, options)
          if (replaced) {
            replacementRead.resolve()
            return {
              ...result,
              gate: 'unattended',
              ref: { ...result.ref, revision: 'replacement-result' },
            }
          }
          if (hold) {
            hold = false
            captured.resolve()
            await release.promise
          }
          return {
            ...result,
            gate: 'unattended',
            ...(fallback ? { delegatedReview: { reason } } : {}),
          }
        }
        client.review.approve = (ref) => {
          requests.push(ref)
          return approve(ref)
        }
      },
    })
    try {
      await s.waitFor('Frame format')
      const { revision } = await s.client.getSnapshot()
      const refresh = () =>
        act(async () =>
          emit({ type: 'project.changed', areas: ['artifacts'], revision }),
        )
      fallback = true
      await refresh()
      await s.waitFor('Delegated approval needs review')
      await s.key('ESCAPE')
      await s.waitFor('Delegated approval needs review', false)
      expect(requests).toEqual([])
      await s.click('View')
      await s.click('Task Manager')
      await s.click('View')
      await s.click('Flow execution')
      await s.click('Specification')
      await s.click('Review and approve')
      await s.waitFor('Step Inspect › Outputs')
      await s.waitFor('Frame format')
      hold = true
      await refresh()
      await captured.promise
      await act(async () =>
        emit({ type: 'connection.changed', state: 'reconnecting' }),
      )
      await s.waitFor('Reconnecting to project')
      expect(s.control('approve-step')?.focusable).not.toBe(true)
      replaced = true
      await act(async () =>
        emit({ type: 'connection.changed', state: 'connected' }),
      )
      await replacementRead.promise
      await s.waitFor('The delegated result changed.')
      await act(async () => release.resolve())
      await s.frame()
      expect(s.screen()).not.toContain(reason)
      expect(s.screen()).not.toContain('Delegated approval needs review')
      expect(s.control('approve-step')).toBeUndefined()
      expect(requests).toEqual([])
    } finally {
      release.resolve()
      await s.close()
    }
  },
)

linux(
  'A waiting run uses the result revision for output review and gate approval',
  async () => {
    let emit!: ReturnType<typeof withClientEvents>
    const submitted = Promise.withResolvers<ResultRef>()
    const persist = Promise.withResolvers<void>()
    const persisted = Promise.withResolvers<StepResult>()
    const ack = Promise.withResolvers<void>()
    const oldReads = (['review', 'artifacts'] as const).map((area) => ({
      area,
      captured: Promise.withResolvers<StepResult>(),
      release: Promise.withResolvers<void>(),
    }))
    const gateRequests: ResultRef[] = []
    let holdRead: (typeof oldReads)[number] | undefined
    let suppressReviewEvents = false
    const s = await renderSpecification(48, 120, {
      prepare: async (client) => {
        const subscribe = client.subscribe
        client.subscribe = (listener) =>
          subscribe((event) => {
            if (
              suppressReviewEvents &&
              event.type === 'project.changed' &&
              event.areas.includes('review')
            )
              return
            listener(event)
          })
        emit = withClientEvents(client)
        const { approve, confirmAll, getResult } = client.review
        client.review.confirmAll = async (ref) => {
          submitted.resolve(ref)
          await persist.promise
          const next = await confirmAll(ref)
          persisted.resolve(next)
          await ack.promise
          return next
        }
        client.review.getResult = async (request, options) => {
          const hold = holdRead
          holdRead = undefined
          const snapshot = await getResult(request, options)
          if (!hold) return snapshot
          hold.captured.resolve(snapshot)
          await hold.release.promise
          return snapshot
        }
        client.review.approve = (ref) => {
          gateRequests.push(ref)
          return approve(ref)
        }
      },
    })
    try {
      const result = await s.client.review.getResult({ stepRunId: s.run.id })
      let { revision } = await s.client.getSnapshot()
      expect(result.ref.revision).not.toBe(s.run.revision)
      await s.waitFor('Frame format')
      await s.click('Approve All')
      expect(s.screen()).not.toContain(`at ${s.run.revision}`)
      await s.click('Approve items')
      await s.waitFor('Approve items', false)
      await s.waitFor('Step Inspect › Outputs')
      const outputsFocus = s.focusedControl()
      expect(outputsFocus).not.toBeNull()
      expect(outputsFocus?.id).not.toBe('approve-all')
      expect(await submitted.promise).toEqual(result.ref)
      suppressReviewEvents = true
      for (const read of oldReads) {
        holdRead = read
        await act(async () => {
          revision++
          emit({
            type: 'project.changed',
            areas: [read.area],
            revision,
          })
        })
        const old = await read.captured.promise
        expect(old.ref).toEqual(result.ref)
        expect(old.review.remaining).toBe(result.review.remaining)
        expect(old.review.remaining).toBeGreaterThan(0)
      }
      await act(async () => {
        persist.resolve()
        expect((await persisted.promise).review.remaining).toBe(0)
      })
      expect(
        (await s.client.review.getResult({ stepRunId: s.run.id })).review
          .remaining,
      ).toBe(0)
      expect(s.control('approve-step')?.focusable === true).toBe(false)
      await act(async () => {
        ack.resolve()
      })
      await s.waitForEnabled('approve-step')
      await act(async () => {
        for (const read of oldReads) read.release.resolve()
      })
      await s.frame()
      expect(s.screen()).not.toMatch(/Outputs .\d+./)
      expect(s.control('approve-all')).toBeUndefined()
      expect(s.focusedControl()).toBe(outputsFocus)
      expect(s.screen()).toContain('Step Inspect › Outputs')
      expect(s.screen()).not.toContain('Step Inspect › Approve All')
      expect(s.control('approve-step')?.focusable).toBe(true)
      suppressReviewEvents = false
      await s.click('Approve Step')
      expect(gateRequests).toEqual([result.ref])
      await s.waitFor('Approved')
    } finally {
      persist.resolve()
      ack.resolve()
      for (const read of oldReads) read.release.resolve()
      await s.close()
    }
  },
)

linux(
  'Step approval stays separated and right-aligned in narrow and wide panels',
  async () => {
    for (const width of [80, 140]) {
      const s = await renderSpecification(35, width)
      try {
        for (const tab of ['Overview', 'Outputs']) {
          await s.click(tab)
          const line = s
            .screen()
            .split('\n')
            .find((row) => row.includes('Approve Step'))
          expect(line).toMatch(/ {2,}Approve Step {2}$/)
        }
      } finally {
        await s.close()
      }
    }
  },
)

linux(
  'Step Inspect shows resolved details and reads tabs for the displayed run',
  async () => {
    const s = await renderGeneration(46, 140)
    try {
      await s.waitFor('generate · rtl/uart.sv')
      const lines = s.screen().split('\n')
      const header = lines.findIndex((line) =>
        line.includes('chip / RTL Generation'),
      )
      expect(lines[header]).toContain('chip/STEP.md)')
      expect(lines[header + 1]).toContain('Waiting')
      expect(lines[header + 2]?.split('│')[1]?.trim()).toBe('')
      expect(lines[header + 3]).toContain('Overview')
      expect(lines[header + 4]?.split('│')[1]?.trim()).toMatch(/^─+$/)
      expect(lines[header + 5]).toContain('Description')
      expect(lines[header + 3]).toContain('Outputs')
      expect(s.screen()).not.toContain('RTL Source')
      expect(s.screen()).toContain('Description')
      expect(s.screen()).toContain('Dependencies')
      expect(s.screen()).toContain('Inputs')
      expect(s.screen()).toContain('rtl/uart.sv')
      await s.click('Outputs')
      expect(s.screen()).toContain('rtl/uart.sv')
      await s.waitFor('module uart')
      expect(s.screen()).toMatch(/Outputs .3./)
      await s.key('ARROW_RIGHT')
      await s.waitFor('Run history')
      await s.click('Outputs')
      await s.click('rtl/uart.sv')
      expect(s.screen()).toContain('RTL Source')
      expect(s.screen()).toContain('Generation Report')
      await s.key('ARROW_DOWN')
      await s.key('RETURN')
      await s.waitFor('module uart_rx')
      await s.click('rtl/uart_rx.sv')
      await s.click('reports/report.md')
      expect(s.screen()).toContain('reports/report.md')
      await s.waitFor('UART report')
      expect(s.screen()).not.toContain('# UART report')
      expect(s.screen()).not.toContain('module uart')
      await s.click('Log')
      expect(s.screen()).toContain('Run history')
      await s.waitFor(s.run.id)
      await s.waitFor('generate - completed')
    } finally {
      await s.close()
    }
  },
)
linux('Overview opens a file without a declared view in Outputs', async () => {
  const s = await renderGeneration(60, 110, { rawReport: true })
  try {
    await s.waitFor('passed')
    expect(s.screen()).toContain('demo/uart')
    expect(s.screen()).toContain('Started')
    expect(s.screen()).toContain('generate · tool · Completed')
    expect(s.screen()).toContain('generate exists')
    expect(s.screen()).toContain('passed')
    expect(s.screen()).not.toContain('Status')
    // Move off the Flow Tree hover anchor before activating the Overview row.
    await s.hover('Configuration')
    await s.waitFor(/^[ \t]*Waiting · missing[ \t]*$/m, false)
    await s.waitFor('report · reports/report.md')
    await s.waitFor('metrics · reports/metrics.json')
    await s.click('reports/report.md')
    await s.waitFor('# UART report')
    expect(s.screen()).not.toContain('generate exists')
    expect(s.screen()).toContain('Step Inspect › Outputs')
    expect(s.screen()).toContain(`reports/report.md ${cod.chevron_down}`)
    await s.click('reports/report.md')
    expect(s.screen()).toContain('rtl/uart.sv')
    await s.key('ESCAPE')
    await s.click('Overview')
    await s.waitFor('metrics · reports/metrics.json')
    await s.click('reports/metrics.json')
    await s.waitFor('uart_tx')
    expect(s.screen()).toMatch(/module +inputs +outputs/)
    expect(s.screen()).not.toContain('# UART report')
    expect(s.screen()).toContain(`reports/metrics.json ${cod.chevron_down}`)
  } finally {
    await s.close()
  }
})
linux(
  'Step Inspect shows empty versus missing JSON check evidence',
  async () => {
    const project = await setup(
      `/bin/sh -c 'printf "\\173\\"errors\\":[]\\175\\n" > empty.json; printf "\\173\\175\\n" > missing.json'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Inspect lint check evidence.
display_name: JSON lint evidence
gate: manual
outputs:
  empty_errors: {paths: [empty.json]}
  missing_errors: {paths: [missing.json]}
tasks:
  - lint: {type: tool, tool: lint, write: [empty_errors, missing_errors]}
pass:
  - {kind: json, artifact: empty_errors, select: '$.errors', measure: length, operator: eq, value: 0}
  - {kind: json, artifact: missing_errors, select: '$.errors', measure: length, operator: eq, value: 0}
---
`,
    )
    try {
      const { c } = project
      await project.trust()
      const executionId = await project.start()
      await until(
        () =>
          project.state.executions.get(executionId).state.execution.status ===
          'failed',
      )
      const { items: runs } = await c.execution.listStepRuns({ executionId })
      expect(runs).toHaveLength(1)
      const [run] = runs
      if (!run) throw Error('Missing JSON check run')
      const result = await c.review.getResult({ stepRunId: run.id })
      expect(run.stepId).toBe('chip.chip')
      expect(result.ref.stepRunId).toBe(run.id)
      expect(result.canApprove).toBe(false)
      expect(await c.review.getChecks(result.ref)).toMatchObject([
        {
          check: { kind: 'json', artifact: 'empty_errors', select: '$.errors' },
          status: 'passed',
        },
        {
          check: {
            kind: 'json',
            artifact: 'missing_errors',
            select: '$.errors',
          },
          status: 'failed',
          reason: 'Missing evidence.',
        },
      ])
      const reads = spyOn(c.review, 'getChecks')
      const s = await renderExecution(c, 62, 155)
      try {
        await s.click(`${cod.error} JSON lint evidence`)
        await s.waitFor('empty_errors · $.errors · length eq 0 · passed')
        await s.waitFor(
          'missing_errors · $.errors · length eq 0 · failed · Missing evidence.',
        )
        expect(s.screen()).toContain('Overview')
        expect(reads.mock.calls.map(([ref]) => ref)).toContainEqual(result.ref)
      } finally {
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
)

linux(
  'Step Inspect opens the tool invocation chosen as a model successor',
  async () => {
    const log = 'Successor lint command ran'
    const report = 'Successor lint report is ready.'
    const project = await setup(
      `/bin/sh -c 'echo "${log}"; echo "${report}" > report.md'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Choose and run a Lint successor.
display_name: Successor evidence
gate: manual
outputs:
  report: {paths: [report.md], view: {kind: document}}
tasks:
  - assess: {type: llm, output_format: text}
  - lint: {type: tool, tool: lint, write: [report]}
run:
  - assess: {next: [lint]}
  - lint
pass:
  - {kind: tool, call: lint, select: $.exit_code, operator: eq, value: 0}
---
<!-- assess -->
Choose the next declared task for the lint report.
<!-- /assess -->
`,
      false,
      '',
      async () => ({
        text: '{"response":"Run the configured lint task.","next":"lint"}',
        tokens: {},
      }),
    )
    try {
      const { c } = project
      await c.settings.apply({
        layer: 'user',
        revision: (await c.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['llm', 'connections', 'demo'],
            value: { provider: 'openai', models: { lint: {} } },
          },
          { op: 'set', path: ['llm', 'model'], value: 'demo/lint' },
        ],
      })
      await project.trust()
      const executionId = await project.start()
      await until(
        () =>
          project.state.executions.get(executionId).state.execution.status !==
          'running',
      )
      const { items: runs } = await c.execution.listStepRuns({ executionId })
      expect(runs).toHaveLength(1)
      const [run] = runs
      if (!run) throw Error('Missing successor run')
      expect(run).toMatchObject({ stepId: 'chip.chip', status: 'waiting' })
      const { items: invocations } = await c.execution.listInvocations({
        stepRunId: run.id,
      })
      expect(invocations.map(({ taskId, status }) => [taskId, status])).toEqual(
        [
          ['assess', 'completed'],
          ['lint', 'completed'],
        ],
      )
      const [model, lint] = invocations
      const callId = lint?.toolCallIds[0]
      if (!model || !lint || !callId)
        throw Error('Missing successor invocation')
      expect(model.toolCallIds).toEqual([])
      expect(lint.toolCallIds).toEqual([callId])
      expect(model.id).not.toBe(lint.id)
      expect((await c.tools.listHistory()).items).toMatchObject([
        {
          id: callId,
          taskInvocationId: lint.id,
          executionId,
          worktree: run.worktree,
          tool: 'lint',
          status: 'completed',
        },
      ])
      const result = await c.review.getResult({ stepRunId: run.id })
      expect(result).toMatchObject({
        ref: { stepRunId: run.id },
        canApprove: true,
        outputs: [{ artifactId: 'report' }],
      })
      expect(await c.review.getChecks(result.ref)).toMatchObject([
        { status: 'passed', evidence: [{ kind: 'tool_call', id: callId }] },
      ])
      const reads = spyOn(c.tools, 'readLog')
      const s = await renderExecution(c, 58, 155)
      try {
        await s.click('Successor evidence')
        await s.click('Log')
        await s.waitFor(run.id)
        await s.waitFor('assess - completed')
        await s.click('lint - completed')
        await s.waitFor(log)
        expect([...new Set(reads.mock.calls.map(([id]) => id))]).toEqual([
          callId,
        ])
        await s.click('Outputs')
        await s.waitFor('report.md')
        await s.waitFor(report)
        expect(s.screen()).not.toContain(log)
      } finally {
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
)

linux('Enter opens the focused Overview file in Outputs', async () => {
  const s = await renderGeneration(45, 80)
  try {
    await s.key('RETURN')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('module uart')
    const lines = s.screen().split('\n')
    const index = lines.findIndex((line) => line.includes('rtl/uart.sv'))
    const toolbar = lines[index]
    expect(lines[index + 1]?.split('│')[1]?.trim()).toBe('')
    expect(lines[index + 2]).toContain('module uart')
    expect(toolbar).toContain(`Pending  ${cod.chevron_left}  `)
    expect(toolbar).toContain(`/3`)
    expect(toolbar).toContain(cod.chevron_right)
    expect(s.screen()).toContain('Step Inspect › Outputs')
  } finally {
    await s.close()
  }
})
linux(
  'Review in Outputs advances across pages and keeps the gate separate',
  async () => {
    let loaded = false
    const s = await renderGeneration(44, 110, {
      prepare: async (client) => {
        const get = client.review.getReviewItems
        client.review.getReviewItems = async (request) => {
          const page = await get({ ...request, limit: 2 })
          if (!page.nextCursor) loaded = true
          return page
        }
      },
    })
    try {
      const confirm = spyOn(s.client.review, 'confirmItem')
      const approve = spyOn(s.client.review, 'approve')
      const { ref } = await s.client.review.getResult({ stepRunId: s.run.id })
      async function pending() {
        const result = await s.client.review.getResult({ stepRunId: s.run.id })
        expect(result.ref).toEqual(ref)
        expect(result.approval).toBeNull()
        const items: ReviewItem[] = []
        let cursor: string | undefined
        do {
          const page = await s.client.review.getReviewItems({
            result: ref,
            pendingOnly: true,
            cursor,
          })
          items.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        expect(result.review.remaining).toBe(items.length)
        return items
      }
      const pendingRow = (label: string) =>
        new RegExp(`${cod.circle} +${label} +[12] +1`)
      async function waitForItem(position: number, label: string) {
        await s.waitFor(
          new RegExp(`reports/metrics\\.json[^\\n]*\\b${position}/3\\b`),
        )
        await s.waitFor(pendingRow(label))
        await s.waitForEnabled('approve-item')
        expect(s.control('approve-step')?.focusable).not.toBe(true)
      }
      await s.click('Outputs')
      await s.waitFor('module uart')
      await act(async () => {
        await until(() => loaded)
      })
      expect(s.screen()).not.toContain(' Review ')
      const lines = s.screen().split('\n')
      const toolbar = lines.find((line) => line.includes('rtl/uart.sv'))
      expect(toolbar).toContain(`Pending only  ${cod.chevron_left}  `)
      expect(toolbar).toContain('\u2013/3')
      expect(toolbar).toContain(cod.chevron_right)
      const footer = lines.findIndex((line) => line.includes('Request Changes'))
      expect(lines[footer - 1]).toMatch(/\u2500{20}/)
      const initial = await pending()
      expect(initial.map((item) => item.label)).toEqual([
        'uart',
        'uart_tx',
        'uart_rx',
      ])
      const requests: Parameters<typeof s.client.review.confirmItem>[0][] = []
      async function approveItem(index: number) {
        const item = initial[index]
        if (!item) throw Error(`Missing review item ${index}`)
        await waitForItem(index + 1, item.label)
        if (index === 1) {
          expect(s.screen()).toContain('Load more')
          expect(s.screen()).not.toContain('uart_rx')
        }
        await s.click('Approve ', true)
        requests.push({
          result: ref,
          artifactId: item.artifactId,
          itemId: item.itemId,
          itemRevision: item.itemRevision,
        })
        expect(confirm.mock.calls).toEqual(requests.map((request) => [request]))
        const dispatch = confirm.mock.results[index]
        if (dispatch?.type !== 'return')
          throw Error(`Review dispatch ${index} did not return`)
        await act(async () => {
          await dispatch.value
        })
        const remaining = initial.slice(index + 1).map((row) => row.itemId)
        expect((await pending()).map((row) => row.itemId)).toEqual(remaining)
      }

      await s.click(cod.chevron_right)
      await approveItem(0)
      await approveItem(1)
      await waitForItem(3, 'uart_rx')
      expect(s.screen()).not.toContain('Load more')
      expect(s.screen()).toMatch(new RegExp(`${cod.circle} +uart_rx +1 +1`))
      await s.click('uart_rx')
      await approveItem(2)
      await s.waitFor('Outputs ', false)
      expect(s.screen()).toMatch(/reports\/metrics\.json.*\/3/)
      expect(approve).not.toHaveBeenCalled()
      await s.waitForEnabled('approve-step')
      await s.click('Approve Step')
      await s.waitFor('Approved')
      expect(approve.mock.calls).toEqual([[ref]])
      expect(
        (await s.client.review.getResult({ stepRunId: s.run.id })).approval,
      ).toMatchObject({ result: ref, actor: 'user' })
    } finally {
      await s.close()
    }
  },
)

linux(
  'Pending only follows sections to later rows and Approve All covers all artifacts',
  async () => {
    const s = await renderSynthesis(48, 120, async (client, stepRunId) => {
      const { ref } = await client.review.getResult({ stepRunId })
      const { items } = await client.review.getReviewItems({
        result: ref,
        limit: 100,
      })
      const pending = [
        'clock-constraints',
        'reset-fanout',
        'uart_bank_01',
        'uart_bank_02',
        'uart_bank_31',
      ]
      for (const item of items)
        if (!pending.includes(item.itemId))
          await client.review.confirmItem(item)
    })
    try {
      await s.waitFor('Area budget')
      expect(s.screen()).toContain('1/35')
      await s.click(cod.chevron_right)
      await s.waitFor('2/35')
      await s.click('Pending only')
      expect(s.screen()).not.toContain('Area budget')
      await s.waitFor('1/5')
      expect(s.screen()).toContain('Clock constraints')
      await s.click(cod.chevron_left)
      await s.waitFor('uart_bank_31')
      expect(s.screen()).not.toContain('uart_bank_00')
      await s.click('Approve All')
      await s.waitFor('5 pending items')
      await s.click('Cancel')
      expect(s.screen()).toContain('5/5')
      await s.click(cod.chevron_right)
      await s.waitFor(/reports\/synth\.md[^\n]*\b1\/5\b/)
      await s.click(cod.chevron_right)
      await s.waitFor(/reports\/synth\.md[^\n]*\b2\/5\b/)
      await s.click(cod.chevron_right)
      await s.waitFor(/reports\/utilization\.json[^\n]*\b3\/5\b/)
      await s.waitFor(new RegExp(`${cod.circle} +uart_bank_01\\b`))
      await s.click(cod.chevron_right)
      await s.waitFor('4/5')
      await s.click(cod.chevron_right)
      await s.waitFor('5/5')
      await s.waitFor('uart_bank_31')
      await s.click('Approve All')
      await s.click('Approve items')
      await s.waitFor('35/35')
      expect(
        (await s.client.review.getResult({ stepRunId: s.run.id })).review
          .remaining,
      ).toBe(0)
      await s.waitFor('Approve Step')
    } finally {
      await s.close()
    }
  },
)

async function approveStepFromInspect(
  s: Awaited<ReturnType<typeof renderExecution>>,
  ref: ResultRef,
) {
  const approve = s.client.review.approve
  const response = Promise.withResolvers<Awaited<ReturnType<typeof approve>>>()
  const timeout = AbortSignal.timeout(5000)
  const abort = () =>
    response.reject(Error(`Approve Step did not complete in ${s.screen()}`))
  timeout.addEventListener('abort', abort, { once: true })
  s.client.review.approve = (submitted) => {
    const operation = approve(submitted)
    void operation.then(response.resolve, response.reject)
    return operation
  }
  try {
    expect(s.screen()).toContain('Approve Step')
    await s.clickControl('approve-step')
    const approved = await response.promise
    expect(approved).toMatchObject({ actor: 'user', result: ref })
    await s.waitFor('Approved')
  } finally {
    s.client.review.approve = approve
    timeout.removeEventListener('abort', abort)
  }
}

linux(
  'Filtered Approve All confirms unloaded output rows before explicit publication',
  async () => {
    const pending = [
      'synth:clock-constraints',
      'synth:reset-fanout',
      'utilization:uart_bank_01',
      'utilization:uart_bank_02',
      'utilization:uart_bank_31',
    ]
    const key = ({ artifactId, itemId }: ReviewItem) =>
      `${artifactId}:${itemId}`
    const viewReads = new Set<string>()
    const s = await renderSynthesis(48, 120, async (client, stepRunId) => {
      const { ref } = await client.review.getResult({ stepRunId })
      // Preload review metadata only to prepare the fixture; it is not a view read.
      const page = await client.review.getReviewItems({
        result: ref,
        limit: 100,
      })
      expect(page.nextCursor).toBeUndefined()
      expect(page.items).toHaveLength(35)
      for (const item of page.items)
        if (!pending.includes(key(item))) await client.review.confirmItem(item)
      const getView = client.artifacts.getOutputView
      client.artifacts.getOutputView = async (request, options) => {
        const view = await getView(request, options)
        viewReads.add(request.artifactId)
        return view
      }
    })
    try {
      const result = () => s.client.review.getResult({ stepRunId: s.run.id })
      const items = async () => {
        const { ref } = await result()
        return (
          await s.client.review.getReviewItems({ result: ref, limit: 100 })
        ).items
      }
      const statuses = (rows: ReviewItem[]) =>
        rows
          .map((item) => [key(item), item.confirmedAt !== null] as const)
          .sort()
      const target = (path: string) =>
        Bun.file(join(s.client.project.info.path, path))
      const outputPaths = ['reports/synth.md', 'reports/utilization.json']

      await s.waitFor('Area budget')
      await s.click(cod.chevron_right)
      await s.waitFor('2/35')
      await s.click('Pending only')
      await s.waitFor('1/5')
      await s.waitFor('Clock constraints')
      const before = await items()
      expect(
        before
          .filter((i) => i.confirmedAt === null)
          .map(key)
          .sort(),
      ).toEqual(pending)
      await s.click('Approve All')
      await s.waitFor('5 pending items')
      await s.click('Cancel')
      expect(statuses(await items())).toEqual(statuses(before))
      expect(s.screen()).toContain('1/5')

      await s.click('Approve All')
      await s.waitFor('5 pending items')
      expect([...viewReads]).toEqual(['synth'])
      expect(s.screen()).not.toContain('uart_bank_31')
      await s.click('Approve items')
      await s.waitForEnabled('approve-step')
      expect(statuses(await items())).toEqual(
        statuses(before).map(([id]) => [id, true]),
      )
      const ready = await result()
      expect(ready).toMatchObject({
        gate: 'manual',
        review: { remaining: 0 },
        approval: null,
        canApprove: true,
      })
      const bytes = await Promise.all(
        outputPaths.map((path) => Bun.file(join(s.run.worktree, path)).text()),
      )
      for (const path of outputPaths)
        expect(await target(path).exists()).toBe(false)

      await approveStepFromInspect(s, ready.ref)
      expect((await result()).approval?.actor).toBe('user')
      expect(
        await Promise.all(outputPaths.map((path) => target(path).text())),
      ).toEqual(bytes)
    } finally {
      await s.close()
    }
  },
)

linux(
  'A zero-pending discussion clears over IPC without approving the manual gate',
  async () => {
    const s = await renderSpecification(44)
    try {
      const result = () => s.client.review.getResult({ stepRunId: s.run.id })
      await s.click('Baud rate')
      await s.waitFor('115200 baud')
      await s.click('Approve All')
      await s.click('Approve items')
      await s.waitFor('Outputs ', false)
      expect(await result()).toMatchObject({
        review: { remaining: 0 },
        approval: null,
        canApprove: true,
      })
      await s.click('Discuss')
      await s.click('Blocking')
      await s.click('Your feedback')
      await s.type('Explain the selected baud rate')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const [id] = (await result()).blockingTickets
      if (!id) throw Error('Missing blocking discussion')
      const ticket = await s.client.tickets.getTicket(id)
      expect(ticket.feedback?.intent).toBe('discuss')

      const blocked = await result()
      expect(blocked).toMatchObject({
        review: { remaining: 0 },
        approval: null,
        blockingTickets: [id],
        canApprove: false,
      })
      await expect(s.client.review.approve(blocked.ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })

      // Step Inspect does not mount the Group Chat Resolve dialog. Accept the
      // explanation through the real client, then observe the gate in the UI.
      const reason = 'The selected baud rate is correct; no edit is needed.'
      await act(async () => {
        await s.client.tickets.decideFeedback({
          ticketId: id,
          context: ticket.context,
          outcome: 'no_change',
          reason,
        })
      })
      await s.waitForEnabled('approve-step')
      expect(await s.client.tickets.getTicket(id)).toMatchObject({
        status: 'done',
        feedback: { decision: { outcome: 'no_change', reason } },
      })
      const ready = await result()
      expect(ready).toMatchObject({
        review: { remaining: 0 },
        approval: null,
        blockingTickets: [],
        canApprove: true,
      })
      expect(s.screen()).not.toContain('Approved')
      await approveStepFromInspect(s, ready.ref)
      expect((await result()).approval?.actor).toBe('user')
    } finally {
      await s.close()
    }
  },
  15000,
)

linux('Read-only review shows progress without writing', async () => {
  const s = await renderSpecification(44, 110, { observer: true })
  try {
    await s.waitFor('1/6')
    await s.waitFor('Read only')
    expect(s.screen()).not.toContain('Approve')
    expect(s.screen()).not.toContain('Discuss')
    await act(async () => {
      const { ref } = await s.manager.review.getResult({ stepRunId: s.run.id })
      await s.manager.review.confirmAll(ref)
      const { ref: current } = await s.manager.review.getResult({
        stepRunId: s.run.id,
      })
      await s.manager.review.approve(current)
    })
    await s.waitFor('Approved')
  } finally {
    await s.close()
  }
})

linux('An outdated item remains pending and offers reload', async () => {
  const s = await renderSpecification(44, 110, {
    prepare: async (client) => {
      const confirmItem = client.review.confirmItem
      client.review.confirmItem = (item) =>
        confirmItem({ ...item, itemRevision: 'outdated' })
    },
  })
  try {
    await s.waitFor('1/6')
    await s.click('Approve ', true)
    await s.waitFor('Review changed')
    expect(s.screen()).toContain('1/6')
    await s.click('Reload')
    expect(s.screen()).not.toContain('Review changed')
  } finally {
    await s.close()
  }
})

linux(
  'Feedback creates a linked thread without starting a repair',
  async () => {
    const s = await renderGeneration(44, 110, { openOutputs: true })
    try {
      const result = await s.client.review.getResult({ stepRunId: s.run.id })
      const output = result.outputs.find(
        ({ artifactId }) => artifactId === 'generate',
      )
      if (!output) throw Error('Missing generated RTL output')
      const tickets = () => s.client.tickets.listTickets({ flow: output.flow })
      const before = (await tickets()).items
      const checked = new RegExp(`${fa.check} +Blocking`)
      await s.waitFor('assign tx')
      await s.drag('module uart', 'assign tx')
      await s.click('Discuss', true)
      await s.waitFor('Your feedback')
      expect(s.screen()).toMatch(/RTL Generation · rtl\/uart\.sv/)
      expect(s.screen()).toMatch(/1-2/)
      expect(s.screen()).not.toMatch(checked)
      await s.click('Cancel')
      await s.waitFor('Your feedback', false)
      expect((await tickets()).items).toEqual(before)
      await s.drag('module uart', 'assign tx')
      await s.click('Request Changes')
      await s.waitFor('Your feedback')
      expect(s.screen()).toMatch(/RTL Generation · rtl\/uart\.sv/)
      expect(s.screen()).toMatch(/1-2/)
      expect(s.screen()).toMatch(checked)
      await s.click('Your feedback')
      await s.type('Check the reset')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
      if (!id) throw Error(s.screen())
      const ticket = await s.client.tickets.getTicket(id)
      expect(ticket).toMatchObject({
        blocking: true,
        feedback: {
          intent: 'request_changes',
          target: {
            kind: 'output',
            path: 'rtl/uart.sv',
            artifactId: output.artifactId,
            artifactRevision: output.revision,
          },
          selection: { kind: 'lines', first: 1, last: 2 },
        },
      })
      expect(ticket.feedback?.repairRunId).toBeUndefined()
      await s.click(id)
      expect(s.screen()).toContain('Back')
      await s.waitFor('Check the reset')
      expect(s.screen()).toContain('Lines 1-2')
      expect(s.screen()).toContain('Blocking')
      await s.click('Back')
      expect(s.screen()).toContain('Flow Tree')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Selected RTL lines can request nonblocking changes and close without repair',
  async () => {
    const path = 'rtl/uart.sv'
    const text = 'Explain the transmitter wiring'
    const s = await renderGeneration(44, 110, { openOutputs: true })
    try {
      const result = () => s.client.review.getResult({ stepRunId: s.run.id })
      const before = await result()
      const output = before.outputs.find(
        ({ artifactId }) => artifactId === 'generate',
      )
      if (!output) throw Error('Missing generated RTL output')
      const read = () => s.client.artifacts.getFileContent({ ...output, path })
      const bytes = await read()
      const runs = () =>
        s.client.execution.listStepRuns({ executionId: s.run.executionId })
      const originalRuns = await runs()

      await s.waitFor('assign tx')
      await s.drag('module uart', 'assign tx')
      await s.click('Request Changes')
      expect(s.screen()).toContain('1-2')
      await s.click('Blocking')
      await s.click('Your feedback')
      await s.type(text)
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const { items } = await s.client.tickets.listTickets({
        flow: output.flow,
      })
      const entry = items.find(({ title }) => title === text)
      if (!entry) throw Error('Missing selected-line ticket')
      const ticket = await s.client.tickets.getTicket(entry.id)
      const anchor = {
        intent: 'request_changes',
        target: {
          kind: 'output',
          artifactId: 'generate',
          artifactRevision: output.revision,
          path,
        },
        selection: { kind: 'lines', first: 1, last: 2 },
      }
      expect(ticket).toMatchObject({
        blocking: false,
        context: {
          stepRunId: s.run.id,
          workId: s.run.workId,
          revision: s.run.revision,
        },
        feedback: anchor,
      })
      expect(ticket.evidence).toContainEqual({
        kind: 'result',
        id: s.run.id,
        revision: before.ref.revision,
      })
      expect((await result()).blockingTickets).not.toContain(ticket.id)
      await s.click(ticket.id)
      await s.waitFor(text)
      expect(s.screen()).toContain('Lines 1-2')

      // Resolve through the public client; Step Inspect displays the thread.
      const reason = 'The wiring is intentional; no change is needed.'
      await act(async () => {
        await s.client.tickets.decideFeedback({
          ticketId: ticket.id,
          context: ticket.context,
          outcome: 'no_change',
          reason,
        })
      })
      const closed = await s.client.tickets.getTicket(ticket.id)
      expect(closed).toMatchObject({
        status: 'done',
        blocking: false,
        feedback: { ...anchor, decision: { outcome: 'no_change', reason } },
      })
      expect(closed.feedback?.repairRunId).toBeUndefined()
      expect(await result()).toMatchObject({
        ref: before.ref,
        outputs: before.outputs,
        approval: before.approval,
        repairStarted: false,
      })
      expect(await read()).toEqual(bytes)
      expect((await runs()).items).toEqual(originalRuns.items)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Blocking Discuss opens the original Synthesis table-row ticket',
  async () => {
    const itemId = 'uart_bank_02'
    const path = 'reports/utilization.json'
    const text = 'Explain this utilization row'
    const s = await renderSynthesis(46, 135)
    try {
      const current = () => s.client.review.getResult({ stepRunId: s.run.id })
      const { ref, outputs } = await current()
      const output = outputs.find(
        ({ artifactId }) => artifactId === 'utilization',
      )
      const { items } = await s.client.review.getReviewItems({
        result: ref,
        artifactId: 'utilization',
        limit: 100,
      })
      const row = items.find((item) => item.itemId === itemId)
      if (!output || !row) throw Error('Missing table-row evidence')

      await s.click('reports/synth.md')
      await s.click(path)
      await s.click('Load more')
      await s.click(itemId)
      await s.click('Discuss')
      await s.click('Blocking')
      await s.click('Your feedback')
      await s.type(text)
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const [id] = (await current()).blockingTickets
      if (!id) throw Error('Missing blocking discussion')
      const ticket = await s.client.tickets.getTicket(id)
      expect(ticket).toMatchObject({
        blocking: true,
        context: {
          stepRunId: s.run.id,
          workId: s.run.workId,
          revision: s.run.revision,
        },
        feedback: {
          intent: 'discuss',
          target: {
            kind: 'output',
            artifactId: 'utilization',
            artifactRevision: output.revision,
            path,
            item: { itemId, itemRevision: row.itemRevision },
          },
        },
      })
      expect(ticket.evidence).toContainEqual({
        kind: 'result',
        id: s.run.id,
        revision: ref.revision,
      })
      expect(ticket.feedback?.repairRunId).toBeUndefined()
      await s.click(id)
      await s.waitFor(text)
      expect(s.screen()).toContain('Back')
      expect(s.screen()).toContain('Blocking')
      expect(s.screen()).toContain(itemId)
    } finally {
      await s.close()
    }
  },
)

linux(
  'A document selection is preserved when Discuss takes focus',
  async () => {
    const s = await renderGeneration(40)
    try {
      await s.waitFor('generate · rtl/uart.sv')
      // Overview initially renders the same path as plain declaration text.
      // The underlined file is the interactive row after output metadata loads.
      await s.hover('Overview')
      await s.waitFor(function reportLinkIsVisible() {
        return s
          .spans()
          .lines.some(({ spans }) =>
            spans.some(
              ({ text, attributes }) =>
                text.includes('reports/report.md') &&
                (attributes & TextAttributes.UNDERLINE) !== 0,
            ),
          )
      })
      await s.click('reports/report.md')
      await s.waitFor('8N1')
      await s.drag('8N1', 'baud')
      await s.click('Discuss')
      await s.click('Your feedback')
      await s.type('Please clarify')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const flow = (await s.client.getSnapshot()).execution?.execution.flow
      if (!flow) throw Error('No execution')
      const tickets = await s.client.tickets.listTickets({ flow })
      const id = tickets.items.find((t) => t.title === 'Please clarify')?.id
      if (!id) throw Error(s.screen())
      const t = await s.client.tickets.getTicket(id)
      expect(t.blocking).toBe(false)
      expect(t.feedback?.selection).toMatchObject({
        kind: 'text',
        text: expect.stringContaining('8N1'),
      })
    } finally {
      await s.close()
    }
  },
)

linux(
  'A source selection stays on its original revision across live output refreshes',
  async () => {
    let emit!: ReturnType<typeof withClientEvents>
    const s = await renderGeneration(48, 135, {
      openOutputs: true,
      prepare: async (client) => {
        emit = withClientEvents(client)
      },
    })
    try {
      await s.waitFor('assign tx')
      const { review, artifacts, tickets } = s.client
      const { outputs } = await review.getResult({ stepRunId: s.run.id })
      const original = outputs.find(
        (output) => output.artifactId === 'generate',
      )
      if (!original) throw Error('Missing source output')
      const getResult = review.getResult
      const getRevision = artifacts.getRevision
      const getFileContent = artifacts.getFileContent
      const create = tickets.createFeedback
      const requests: Parameters<typeof create>[0][] = []
      const readC = Promise.withResolvers<void>()
      let revision = original.revision
      let ticketId: string | undefined
      review.getResult = async (request) => {
        const result = await getResult(request)
        return {
          ...result,
          outputs: result.outputs.map((output) =>
            output.artifactId === 'generate' ? { ...output, revision } : output,
          ),
        }
      }
      artifacts.getRevision = async (request) => {
        if (request.artifactId !== 'generate') return getRevision(request)
        const data = await getRevision({
          ...request,
          revision: original.revision,
        })
        return { ...data, revision: request.revision }
      }
      artifacts.getFileContent = async (request) => {
        if (
          request.artifactId !== 'generate' ||
          request.revision === original.revision
        )
          return getFileContent(request)
        if (request.revision === 'source_c') readC.resolve()
        return {
          encoding: 'utf8',
          content: `module ${request.revision};\nassign tx = 1;\nendmodule\n`,
        }
      }
      tickets.createFeedback = async (request) => {
        requests.push(request)
        const ticket = await create(request)
        ticketId = ticket.id
        return ticket
      }
      const refresh = (next: string) =>
        act(async () => {
          revision = next
          emit({ type: 'connection.changed', state: 'connected' })
        })
      await s.drag('module uart', 'assign tx')
      await refresh('source_b')
      await s.waitFor('module source_b')
      await s.click('Request Changes', true)
      const wrapped = original.revision.split('').join('(?:[ \\t]*\\n[ \\t]*)?')
      const originalLabel = new RegExp(
        `^[ \\t]*Artifact revision:[ \\t]*(?:\\n[ \\t]*)?${wrapped}(?=[ \\t\\n]|$)`,
        'm',
      )
      await s.waitFor(originalLabel)
      await s.waitFor('1-2')
      await refresh('source_c')
      await readC.promise
      await s.frame()
      expect(s.screen()).toMatch(originalLabel)
      expect(s.screen()).toContain('1-2')
      await s.click('Your feedback')
      await s.type('Review the original source range')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      if (!ticketId) throw Error('Missing original feedback ticket')
      await s.waitFor(ticketId)
      await s.waitFor('module source_c')
      expect(requests).toEqual([
        {
          intent: 'request_changes',
          blocking: true,
          content: 'Review the original source range',
          context: {
            stepRunId: s.run.id,
            workId: s.run.workId,
            revision: s.run.revision,
          },
          target: {
            kind: 'output',
            artifactId: 'generate',
            artifactRevision: original.revision,
            path: 'rtl/uart.sv',
          },
          selection: { kind: 'lines', first: 1, last: 2 },
        },
      ])

      await s.drag('module source_c', 'assign tx = 1')
      await s.click('Discuss', true)
      await s.waitFor('Artifact revision: source_c')
      await s.click('Your feedback')
      await s.type('Do not retarget this draft')
      await s.click('Create ticket')
      await s.waitFor('Unable to create ticket')
      expect(requests).toHaveLength(2)
      expect(requests[1]).toMatchObject({
        blocking: false,
        target: { artifactRevision: 'source_c', path: 'rtl/uart.sv' },
        selection: { kind: 'lines', first: 1, last: 2 },
      })
      expect(s.screen()).toContain('Do not retarget this draft')
      expect(s.screen()).toContain('Artifact revision: source_c')
      expect(s.screen()).toContain('1-2')
      await s.key('ESCAPE')
      await s.waitFor('Create ticket', false)
      await s.click('rtl/uart.sv')
      await s.click('reports/report.md')
      await s.waitFor('8N1')
      await s.click('reports/report.md')
      await s.click('rtl/uart.sv')
      await s.waitFor('module source_c')
      await s.drag('assign tx = 1', 'endmodule')
      await s.click('Discuss', true)
      await s.waitFor('Artifact revision: source_c')
      await s.waitFor('2-3')
      expect(requests).toHaveLength(2)
      await s.key('ESCAPE')
      await s.waitFor('Create ticket', false)
      await s.click(ticketId)
      await s.waitFor('Review the original source range')
      expect(s.screen()).toContain('Lines 1-2')
    } finally {
      await s.close()
    }
  },
)

linux.each(['passive', 'reselect', 'direct drag'] as const)(
  'Feedback keeps the correct rendered section after %s',
  async (mode) => {
    let emit!: ReturnType<typeof withClientEvents>
    const s = await renderSpecification(48, 135, {
      prepare: async (client) => {
        emit = withClientEvents(client)
      },
    })
    try {
      await s.waitFor('1/6')
      const { review, artifacts, tickets } = s.client
      const result = await review.getResult({ stepRunId: s.run.id })
      const original = result.outputs.find(
        (output) => output.artifactId === 'spec',
      )
      const { items } = await review.getReviewItems({ result: result.ref })
      const item = items.find((row) => row.itemId === 'baud-rate')
      if (!original || !item) throw Error('Missing baud-rate evidence')
      const { getResult, getReviewItems } = review
      const { getRevision, getOutputView } = artifacts
      const create = tickets.createFeedback
      const requests: Parameters<typeof create>[0][] = []
      let replaced = false
      let originalTicket: Awaited<ReturnType<typeof create>> | undefined
      const replacement = {
        revision: 'spec-b',
        itemRevision: 'baud-item-b',
        label: 'Baud timing B',
      }
      review.getResult = async (request) => {
        const next = await getResult(request)
        return replaced
          ? {
              ...next,
              outputs: next.outputs.map((output) =>
                output.artifactId === original.artifactId
                  ? { ...output, revision: replacement.revision }
                  : output,
              ),
            }
          : next
      }
      review.getReviewItems = async (request) => {
        const page = await getReviewItems(request)
        return replaced
          ? {
              ...page,
              items: page.items.map((row) =>
                row.artifactId === original.artifactId &&
                row.itemId === item.itemId
                  ? {
                      ...row,
                      itemRevision: replacement.itemRevision,
                      label: replacement.label,
                    }
                  : row,
              ),
            }
          : page
      }
      artifacts.getRevision = async (request) => {
        if (request.revision !== replacement.revision)
          return getRevision(request)
        const data = await getRevision({
          ...request,
          revision: original.revision,
        })
        return { ...data, revision: request.revision }
      }
      artifacts.getOutputView = async (request) => {
        if (request.revision !== replacement.revision)
          return getOutputView(request)
        const view = await getOutputView({
          ...request,
          revision: original.revision,
        })
        if (view.kind !== 'sections') return view
        return {
          ...view,
          sections: {
            ...view.sections,
            items: view.sections.items.map((section) =>
              section.id === item.itemId
                ? {
                    ...section,
                    revision: replacement.itemRevision,
                    title: replacement.label,
                    content:
                      'Initial timing note.\n\n```mermaid\nflowchart LR\nA --> B\n```\n\nUpdated UART clocks.',
                  }
                : section,
            ),
          },
        }
      }
      tickets.createFeedback = async (request) => {
        requests.push(request)
        if (mode === 'direct drag')
          return {
            id: 'replacement-feedback',
            title: request.content,
            status: 'open',
            requester: { type: 'user' },
            recipient: { type: 'step', stepId: s.run.stepId },
            blocking: request.blocking ?? false,
            needsUserReply: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            flow: original.flow,
            executionId: s.run.executionId,
            context: request.context,
            description: request.content,
            evidence: [],
            openQuestions: [],
            queuedAt: null,
            discussionTurns: 0,
            repairRounds: 0,
            escalation: null,
            feedback: {
              intent: request.intent,
              target: request.target,
              selection: request.selection,
            },
          }
        const ticket = await create(request)
        originalTicket = ticket
        return ticket
      }
      const refresh = () =>
        act(async () => {
          replaced = true
          emit({ type: 'connection.changed', state: 'connected' })
        })
      const context = {
        stepRunId: s.run.id,
        workId: s.run.workId,
        revision: s.run.revision,
      }
      const target = {
        kind: 'output' as const,
        artifactId: original.artifactId,
        artifactRevision: original.revision,
        path: item.path,
        item: { itemId: item.itemId, itemRevision: item.itemRevision },
      }

      await s.clickLeftmost('Baud rate')
      await s.waitFor('115200 baud')
      if (mode === 'passive') {
        await refresh()
        await s.waitFor('Updated UART clocks.')
        await s.click('Discuss', true)
        await s.waitFor('Specification · spec.md · Baud rate')
        const wrapped = original.revision
          .split('')
          .join('(?:[ \\t]*\\n[ \\t]*)?')
        await s.waitFor(
          new RegExp(
            `^[ \\t]*Artifact revision:[ \\t]*(?:\\n[ \\t]*)?${wrapped}(?=[ \\t\\n]|$)`,
            'm',
          ),
        )
        await s.type('Discuss the original section')
        await s.click('Create ticket')
        await s.waitFor('Create ticket', false)
        if (!originalTicket) throw Error('Missing accepted original ticket')
        await s.waitFor(originalTicket.id)
        expect(requests).toEqual([
          {
            context,
            target,
            intent: 'discuss',
            blocking: false,
            content: 'Discuss the original section',
            selection: undefined,
          },
        ])
        await s.click(originalTicket.id)
        await s.waitFor('Discuss the original section')
        return
      }

      if (mode === 'reselect') {
        await s.drag('Transmit and receive', '115200')
        await s.click('Discuss', true)
        await s.waitFor(/^[ \t]+Transmit and receive at 115200/m)
        await s.key('ESCAPE')
        await s.waitFor('Create ticket', false)
        await refresh()
        await s.waitFor('Updated UART clocks.')
        await s.clickLeftmost(replacement.label)
        await s.waitFor('Step Inspect › Outputs › Contents')
        await s.click('Discuss', true)
        await s.waitFor(`Specification · spec.md · ${replacement.label}`)
        await s.waitFor('Artifact revision: spec-b')
        expect(s.screen()).not.toContain('Transmit and receive')
        await s.type('Discuss the current section')
        await s.click('Create ticket')
        await s.waitFor('Unable to create ticket')
        expect(requests).toHaveLength(1)
        expect(requests[0]).toEqual({
          context,
          target: {
            ...target,
            artifactRevision: replacement.revision,
            item: {
              itemId: item.itemId,
              itemRevision: replacement.itemRevision,
            },
          },
          intent: 'discuss',
          blocking: false,
          content: 'Discuss the current section',
          selection: undefined,
        })
        return
      }
      await refresh()
      await s.waitFor('Updated UART clocks.')
      await s.drag('Updated UART clocks.', 'Updated UART clocks.')
      await s.click('Discuss', true)
      await s.waitFor(`Specification · spec.md · ${replacement.label}`)
      await s.waitFor('Artifact revision: spec-b')
      await s.waitFor(/^[ \t]+Updated UART clocks\./m)
      // The replacement exists only in the client fixture; acknowledge it there.
      await s.type('Discuss the selected replacement text')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      await s.waitFor('replacement-feedback')
      expect(requests).toHaveLength(1)
      expect(requests[0]).toEqual({
        context,
        target: {
          ...target,
          artifactRevision: replacement.revision,
          item: {
            itemId: item.itemId,
            itemRevision: replacement.itemRevision,
          },
        },
        intent: 'discuss',
        blocking: false,
        content: 'Discuss the selected replacement text',
        selection: { kind: 'text', text: 'Updated UART clocks.' },
      })
      await s.click('Discuss', true)
      await s.waitFor(`Specification · spec.md · ${replacement.label}`)
      await s.waitFor('Artifact revision: spec-b')
      expect(s.screen()).not.toMatch(/^[ \t]+Updated UART clocks\./m)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Selected section text and the blocking override reach the ticket',
  async () => {
    const s = await renderSpecification(44)
    try {
      await s.click('Baud rate')
      await s.waitFor('115200 baud')
      await s.drag('Transmit and receive', '115200')
      await s.click('Discuss')
      expect(s.screen()).not.toContain('baud-rate')
      await s.click('Blocking')
      await s.click('Your feedback')
      await s.type('Verify baud rate')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
      if (!id) throw Error(s.screen())
      const t = await s.client.tickets.getTicket(id)
      expect(t.feedback?.target).toMatchObject({
        kind: 'output',
        item: { itemId: 'baud-rate' },
      })
      expect(t.feedback?.selection).toMatchObject({
        kind: 'text',
        text: expect.stringContaining('Transmit'),
      })
      expect(t.blocking).toBe(true)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Execution Problems identifies only the STEP with an unconfigured flow model override',
  async () => {
    // Use the disposable demo model from the settings fixture. No model work
    // is started, and the missing connection is named only in the FLOW.
    await using project = await openSettingsProject()
    const { client } = project
    const source = { kind: 'project' } as const
    const flow = { source, id: 'review' }
    const flowKey = { ...flow, kind: 'flow' } as const
    const affected = 'review.inspect'
    const unavailable = 'unset_gateway'
    const message = 'The selected model or connection is unavailable.'
    for (const id of ['inspect', 'sibling']) {
      await client.workflow.createDefinition({
        key: { source, kind: 'step', id },
        content: `${definition(`gate: manual
model: demo/uart
tasks:
  - analyze: {type: llm, output_format: text}`)}<!-- analyze -->
Inspect the fixture.
<!-- /analyze -->
`,
      })
    }
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'stage' },
      content: `${definition('steps: [inspect, sibling]')}<!-- SYSTEM PROMPT -->
Review the fixture.
<!-- /SYSTEM PROMPT -->
`,
    })
    await client.workflow.createDefinition({
      key: flowKey,
      content: definition('stages: [review]'),
    })
    await client.workflow.selectFlow(flow)
    const models = async () =>
      (await client.workflow.resolveFlow(flow)).stages
        .flatMap(({ steps }) => steps)
        .map(({ id, model }) => [id, model])
    expect(await models()).toEqual([
      [affected, 'demo/uart'],
      ['review.sibling', 'demo/uart'],
    ])
    const connectionProblems = async () =>
      (await client.problems.list({ flow })).items.filter(
        ({ code }) => code === 'CONNECTION_UNAVAILABLE',
      )
    expect(await connectionProblems()).toEqual([])
    await client.workflow.saveDefinition({
      key: flowKey,
      revision: (await client.workflow.getDefinition(flowKey)).revision,
      content: definition(`stages:
  - review:
      overrides:
        inspect: {model: ${unavailable}/vendor/model}`),
    })
    expect(await models()).toEqual([
      [affected, `${unavailable}/vendor/model`],
      ['review.sibling', 'demo/uart'],
    ])

    const s = await renderExecution(client, 46, 150)
    try {
      await s.click('Problems')
      const row = `${affected} — ${message}`
      await s.waitFor(row)
      await s.waitFor(`review.sibling — ${message}`, false)
      const problems = await connectionProblems()
      expect(problems).toHaveLength(1)
      const [problem] = problems
      if (!problem) throw Error('Missing model override diagnostic')
      // The row identifies the STEP; the connection identifier is in IPC.
      expect(await client.problems.get(problem.id)).toMatchObject({
        affected,
        message,
        scope: { flow, stepIds: [affected] },
        target: { kind: 'connection', connectionId: unavailable },
        actions: ['select_model', 'open_settings'],
      })
      await s.click(row)
      await s.waitFor('Select model')
      expect(s.screen()).toContain('Open settings')
      expect(s.screen()).not.toContain('Reconnect')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Problems counts only readiness issues and keeps lint warnings in Activities',
  async () => {
    const project = await setup(
      '/bin/echo warning',
      '    cwd: .\n    parse: lint-log\n',
    )
    const { c: client } = project
    let s: Awaited<ReturnType<typeof renderExecution>> | undefined
    try {
      const addon = join(project.root, '.q3studio/steps/chip/addons.ts')
      const marker = (version: string) =>
        Bun.file(join(project.root, `loaded-${version}`))
      const writeAddon = (version: string, warning: string) =>
        Bun.write(
          addon,
          `
await Bun.write(${JSON.stringify(marker(version).name)}, 'loaded')
export default {
  parsers: {
    async 'lint-log'({ diagnostic }) {
      diagnostic({ severity: 'warning', message: ${JSON.stringify(warning)} })
    }
  }
}
`,
        )
      const warning = 'Unused signal tx_debug'
      await writeAddon('v1', 'Old lint warning')
      const clean = { ...chipFlow, id: 'clean' }
      for (const [kind, content] of [
        ['step', 'inputs: []'],
        ['stage', 'steps: [clean]'],
        ['flow', 'display_name: Clean flow\nstages: [clean]'],
      ] as const)
        await client.workflow.createDefinition({
          key: { ...clean, kind },
          content: definition(content),
        })
      await client.workflow.selectFlow(clean)
      s = await renderExecution(client, 58, 160)
      await s.waitFor(`${cod.type_hierarchy} Clean flow`)
      expect((await client.problems.list({ flow: clean })).items).toEqual([])
      await s.key('F6')
      await s.click('chip · project/chip')
      await s.waitFor('Manage Flows', false)
      await s.waitFor(`${cod.type_hierarchy} chip`)
      expect((await client.getSnapshot()).selectedFlow?.flow.key).toMatchObject(
        chipFlow,
      )
      await s.click('Problems')
      expect(s.screen()).not.toContain(warning)
      const problems = async () =>
        (await client.problems.list({ flow: chipFlow })).items
      const addonBlocker = async () => {
        const problem = (await problems()).find(
          ({ target }) => target.kind === 'source' && target.source === addon,
        )
        if (problem?.target.kind !== 'source')
          throw Error('Expected a required addon trust blocker')
        expect(problem).toMatchObject({
          severity: 'error',
          code: 'SOURCE_UNTRUSTED',
          scope: { flow: chipFlow, stepIds: ['chip.chip'] },
          target: { source: addon, stepIds: ['chip.chip'] },
        })
        return problem.target
      }
      const check = await addonBlocker()
      // The list can elide the basename under a longer temporary root.
      const sourceRow = `${cod.error} ${join(project.root, '.q3studio')}/`
      await s.click(sourceRow)
      await s.waitFor(check.revision)
      expect(s.screen()).toContain(basename(check.source))
      expect(s.screen()).toContain('chip.chip')
      await s.click('Deny')
      await s.waitFor(check.revision, false)
      expect((await client.tools.check())[0]?.status).not.toBe('ready')
      await s.click(sourceRow)
      await s.waitFor(check.revision)
      await s.click('Trust  ')
      await s.waitFor(check.revision, false)
      expect((await problems()).map(({ target }) => target)).not.toContainEqual(
        check,
      )
      expect(await marker('v1').exists()).toBe(false)
      await act(async () => {
        await writeAddon('v2', warning)
        await client.getSnapshot()
      })
      const updated = await addonBlocker()
      expect(updated.revision).not.toBe(check.revision)
      await expect(
        client.workspace.trustExternalSource(check.source, check.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await s.click(sourceRow)
      await s.waitFor(updated.revision)
      expect(s.screen()).toContain('addons.ts')
      expect(s.screen()).toContain('chip.chip')
      await s.key('ESCAPE')

      const preview = await client.execution.preview({
        flow: chipFlow,
        force: true,
      })
      expect(preview.force).toBe(true)
      const blocked = await client.execution.execute({ previewId: preview.id })
      expect(blocked.outcome).toBe('started')
      await s.waitFor(/Blocked \d\/\d/)
      expect(
        await client.execution.getState(blocked.executionId),
      ).toMatchObject({
        execution: { status: 'blocked' },
        steps: {
          'chip.chip': {
            status: 'blocked',
            reason: `Trust required for ${addon}`,
          },
        },
      })
      expect(await client.tools.listCalls()).toEqual([])
      expect((await client.tools.listHistory()).items).toEqual([])
      expect(await marker('v2').exists()).toBe(false)
      await client.execution.pause(blocked.executionId)
      await s.click(sourceRow)
      await s.waitFor(updated.revision)
      await s.click('Trust  ')
      await s.waitFor(updated.revision, false)
      await act(async () => {
        for (let i = 0; i < 4; i++) {
          const issue = (await problems()).find(
            ({ target }) => target.kind === 'source',
          )
          if (issue?.target.kind !== 'source') break
          const { source, revision } = issue.target
          if (source === addon) throw Error('Addon trust was not applied')
          await client.workspace.trustExternalSource(source, revision)
        }
      })
      expect(await marker('v2').exists()).toBe(false)
      const id = await project.start()
      await s.waitFor('No problems to display.')
      expect((await client.getSnapshot()).problems.warnings).toBe(0)
      await s.click('Activities')
      await s.waitFor('lint completed')
      await s.click('lint completed')
      const [call] = (await client.tools.listHistory()).items
      if (!call) throw Error('Missing lint call')
      expect(call).toMatchObject({ executionId: id, status: 'completed' })
      expect(await marker('v1').exists()).toBe(false)
      expect(await marker('v2').text()).toBe('loaded')
      expect((await client.tools.getCall(call.id)).diagnostics).toEqual([
        expect.objectContaining({
          severity: 'warning',
          message: warning,
        }),
      ])
    } finally {
      await s?.close()
      await project.close()
    }
  },
  20000,
)
for (const role of ['manager', 'read_only'] as const) {
  linux(
    role === 'manager'
      ? 'Problems withdraws stale manager trust controls and requires reopening the new revision'
      : 'Problems lets observers inspect a source without trust or deny controls',
    async () => {
      const project = await setup('/bin/true', '    setup_script: env.sh\n')
      let s: Awaited<ReturnType<typeof renderExecution>> | undefined
      try {
        await Bun.write(project.script, '# Initial setup\n')
        await project.trust()
        const client = role === 'manager' ? project.c : project.observer
        expect(client.info.access).toBe(role)
        expect((await client.getSnapshot()).access).toBe(role)
        const [check] = await project.c.tools.check()
        if (check?.status !== 'untrusted')
          throw Error('Expected an untrusted setup script')
        const { items } = await client.problems.list()
        const original = items.find(
          (item) =>
            item.target.kind === 'source' &&
            item.target.source === check.source &&
            item.target.revision === check.revision,
        )
        if (!original) throw Error('Missing initial source diagnostic')
        s = await renderExecution(client, 40, 140)
        if (role === 'read_only') {
          await s.waitFor('Read-only project')
          await s.click('Dismiss')
        }
        await s.waitFor('By Flow')
        await s.click('Problems')
        const sourceRow = `${cod.error} ${join(project.root, '.q3studio')}/`
        await s.click(sourceRow)
        await s.waitFor('Affected steps: chip.chip')
        expect(s.screen()).toContain(check.revision)
        expect(s.screen()).toContain('env.sh')
        if (role === 'manager') {
          expect(s.screen()).toMatch(/Close\s+Trust\s+Deny/)
          await act(async () => {
            await Bun.write(project.script, '# Updated setup\n')
            // The snapshot publishes the real Problems diff for the edited source.
            await client.getSnapshot()
          })
          await s.waitFor('Affected steps:', false)
          await s.waitFor(check.revision, false)
          expect(s.screen()).not.toMatch(/Close\s+Trust|Close\s+Deny/)
          await expect(client.problems.get(original.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
          })
          await expect(
            client.workspace.trustExternalSource(check.source, check.revision),
          ).rejects.toMatchObject({ code: 'CONFLICT' })
          await expect(
            client.workspace.denyExternalSource(check.source, check.revision),
          ).rejects.toMatchObject({ code: 'CONFLICT' })
          const [updated] = await client.tools.check()
          if (updated?.status !== 'untrusted')
            throw Error('Expected the updated source to remain untrusted')
          expect(updated.source).toBe(check.source)
          expect(updated.revision).not.toBe(check.revision)
          await s.click(sourceRow)
          await s.waitFor(updated.revision)
          expect(s.screen()).toMatch(/Close\s+Trust\s+Deny/)
        } else {
          expect(s.screen()).not.toMatch(/Close\s+Trust|Close\s+Deny/)
          await expect(
            client.workspace.trustExternalSource(check.source, check.revision),
          ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          await expect(
            client.workspace.denyExternalSource(check.source, check.revision),
          ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          const [unchanged] = await project.c.tools.check()
          expect(unchanged).toMatchObject({
            status: 'untrusted',
            source: check.source,
            revision: check.revision,
          })
        }
        await s.key('ESCAPE')
        await s.waitFor('Affected steps:', false)
        await s.waitFor(sourceRow)
      } finally {
        await s?.close()
        await project.close()
      }
    },
  )
}
linux(
  'Step Inspect identifies an unresolved tool call and its worktree',
  async () => {
    const marker = `G48-${crypto.randomUUID()}`
    const releaseName = `.${marker}-release`
    // No descendants or command-template braces; the worker has a hard deadline.
    const workerCode = [
      'const fs = require("node:fs");',
      `const release = "${releaseName}";`,
      `console.log("${marker} " + process.pid);`,
      'const deadline = Date.now() + 20000;',
      'const poll = () => fs.existsSync(release) ? fs.unlinkSync(release)',
      ': Date.now() >= deadline ? process.exit(1) : setTimeout(poll, 25);',
      'poll();',
    ].join(' ')
    const step = (name: string) =>
      definition(`display_name: ${name}
gate: manual
tasks:
  - verify: {type: tool, tool: lint}`)
    const project = await setup(
      `${JSON.stringify(process.execPath)} -e '${workerCode}'`,
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      step('Held worker'),
      step('Independent worker'),
    )
    const client = project.c
    const released = new Set<string>()
    function proc(pid: number) {
      try {
        const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const [state, parent, ...fields] = text
          .slice(text.lastIndexOf(')') + 2)
          .trimEnd()
          .split(' ')
        const ticks = fields[17]
        if (!state || !parent || !ticks || !/^\d+$/.test(ticks))
          throw Error('Invalid fixture process status')
        return { pid, state, parent: Number(parent), ticks }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    }
    const validPid = (pid: unknown): pid is number =>
      typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1
    const live = (process: ReturnType<typeof proc>) =>
      !!process && !['Z', 'X', 'x'].includes(process.state)
    const argv = (pid: number) =>
      readFileSync(`/proc/${pid}/cmdline`, 'utf8').slice(0, -1).split('\0')
    const supervisorPath = fileURLToPath(
      new URL('../../src/server/runtime/tools/supervisor.ts', import.meta.url),
    )
    function owned(call: ToolCall, log: string) {
      const path = relative(realpathSync(project.root), call.worktree)
      if (
        !path ||
        isAbsolute(path) ||
        path === '..' ||
        path.startsWith('../') ||
        realpathSync(call.worktree) !== call.worktree ||
        !/^[\w-]+$/.test(call.executionId) ||
        !/^[\w-]+$/.test(call.id)
      )
        throw Error('Invalid disposable call location')
      const directory = join(
        project.root,
        '.q3studio',
        'state',
        'executions',
        call.executionId,
        'tools',
        call.id,
      )
      const record = JSON.parse(
        readFileSync(join(directory, 'supervisor.json'), 'utf8'),
      )
      const workerPid = Number(log.slice(marker.length + 1).trim())
      if (
        record.directory !== directory ||
        record.executionId !== call.executionId ||
        record.callId !== call.id ||
        record.worktree !== call.worktree ||
        !validPid(record.pid) ||
        !validPid(workerPid) ||
        log !== `${marker} ${workerPid}\n`
      )
        throw Error('Fixture supervisor does not own the observed call')
      const supervisor = proc(record.pid)
      const worker = proc(workerPid)
      const bootId = readFileSync(
        '/proc/sys/kernel/random/boot_id',
        'utf8',
      ).trim()
      if (
        !supervisor ||
        !live(supervisor) ||
        supervisor.parent !== process.pid ||
        record.start !== `${bootId}/${supervisor.ticks}` ||
        JSON.stringify(argv(supervisor.pid)) !==
          JSON.stringify([process.execPath, supervisorPath]) ||
        !worker ||
        !live(worker) ||
        worker.parent !== supervisor.pid ||
        JSON.stringify(argv(worker.pid)) !==
          JSON.stringify([process.execPath, '-e', workerCode]) ||
        readlinkSync(`/proc/${worker.pid}/cwd`) !== call.worktree
      )
        throw Error('Cannot verify live fixture supervisor and worker identity')
      return { supervisor, worker, worktree: call.worktree }
    }
    function release(worktree: string) {
      if (released.has(worktree)) return
      writeFileSync(join(worktree, releaseName), '', { flag: 'wx' })
      released.add(worktree)
    }
    async function observe<T>(
      description: string,
      read: (signal: AbortSignal) => Promise<T | undefined>,
    ) {
      const signal = AbortSignal.timeout(5000)
      while (!signal.aborted) {
        const value = await read(signal).catch((error) => {
          if (!signal.aborted) throw error
          return undefined
        })
        if (value !== undefined) return value
        await Bun.sleep(25)
      }
      throw Error(`Timed out waiting for ${description}`)
    }
    async function describeCalls(id: string) {
      const signal = AbortSignal.timeout(1000)
      const [snapshot, active, history] = await Promise.all([
        client.getSnapshot({ signal }).catch(() => undefined),
        client.tools.listCalls({ signal }).catch(() => []),
        client.tools
          .listHistory({ limit: 4 }, { signal })
          .catch(() => undefined),
      ])
      const steps = Object.entries(snapshot?.execution?.steps ?? {}).map(
        ([step, { status, reason }]) => ({
          step,
          status,
          reason: reason?.slice(0, 200),
        }),
      )
      const calls = new Map(
        [...active, ...(history?.items ?? [])]
          .filter((call) => call.executionId === id)
          .map((call) => [call.id, call]),
      )
      const excerpts = await Promise.all(
        [...calls.values()].map(async ({ id, stepId, status }) => ({
          stepId,
          status,
          log: await client.tools
            .readLog(id, { tail: 160 }, { signal })
            .then(({ text }) => text.slice(-160))
            .catch(() => '(unavailable)'),
        })),
      )
      return JSON.stringify({ steps, calls: excerpts })
    }
    const workers: ReturnType<typeof owned>[] = []
    async function releaseAndWait() {
      const releases = await Promise.allSettled(
        workers.map(async ({ worktree }) => release(worktree)),
      )
      await until(() =>
        workers.every(({ worker, supervisor }) =>
          [worker, supervisor].every((identity) => {
            const current = proc(identity.pid)
            return !live(current) || current?.ticks !== identity.ticks
          }),
        ),
      )
      for (const result of releases)
        if (result.status === 'rejected') throw result.reason
    }
    try {
      await project.trust()
      const [check, ...unexpected] = await client.tools.check()
      expect(unexpected).toEqual([])
      if (check?.status === 'untrusted') {
        const revision = Bun.CryptoHasher.hash(
          'sha256',
          readFileSync(process.execPath),
          'hex',
        )
        expect(check).toMatchObject({
          tool: 'lint',
          source: process.execPath,
          revision,
        })
        await client.workspace.trustExternalSource(process.execPath, revision)
      }
      expect(await client.tools.check()).toMatchObject([
        {
          tool: 'lint',
          status: 'ready',
          stepIds: expect.arrayContaining(['chip.chip', 'verify.verify']),
        },
      ])
      const id = await project.start()
      const active = await observe(
        'both logged fixture calls',
        async (signal) => {
          const calls = (await client.tools.listCalls({ signal })).filter(
            (call) =>
              call.executionId === id &&
              call.status === 'running' &&
              call.lastLogAt,
          )
          const held = calls.find((call) => call.stepId === 'chip.chip')
          const peer = calls.find((call) => call.stepId === 'verify.verify')
          return held && peer ? { held, peer } : undefined
        },
      ).catch(async (cause) => {
        throw Error(`Expected both fixture calls: ${await describeCalls(id)}`, {
          cause,
        })
      })
      const { held, peer } = active
      expect(peer.worktree).not.toBe(held.worktree)
      const heldLog = (await client.tools.readLog(held.id)).text
      const peerLog = (await client.tools.readLog(peer.id)).text
      expect(heldLog).not.toBe(peerLog)
      workers.push(owned(peer, peerLog))
      // No async boundary between the final ownership checks and this signal.
      const target = owned(held, heldLog)
      workers.push(target)
      const current = proc(target.supervisor.pid)
      if (
        !live(current) ||
        current?.parent !== process.pid ||
        current.ticks !== target.supervisor.ticks
      )
        throw Error('Fixture supervisor changed before fault injection')
      process.kill(target.supervisor.pid, 'SIGKILL')
      const reason = `Cannot confirm termination of tool call ${held.id} in ${held.worktree}. Writes are blocked.`
      const heldRunId = await observe(
        'the real unresolved hold',
        async (signal) => {
          const call = await client.tools.getCall(held.id, { signal })
          const { steps } = await client.execution.getState(id, { signal })
          const step = steps[held.stepId]
          return call.status === 'unresolved' && step?.reason === reason
            ? (step.currentRunId ?? undefined)
            : undefined
        },
      )
      const s = await renderExecution(client, 42, 420)
      const logs = spyOn(client.tools, 'readLog')
      try {
        await s.click('Held worker', false, false, true)
        await s.waitFor('Overview')
        await s.waitFor(reason)
        await s.click('Log')
        await s.waitFor('Task invocations')
        await s.click('verify - blocked')
        await s.waitFor(heldLog.trimEnd())
        expect(s.screen()).not.toContain(peerLog.trimEnd())
        expect([...new Set(logs.mock.calls.map(([call]) => call))]).toEqual([
          held.id,
        ])
        expect((await client.tools.getCall(peer.id)).status).toBe('running')
        await act(async () => {
          release(peer.worktree)
          await observe('the independent manual gate', async (signal) => {
            const { steps } = await client.execution.getState(id, { signal })
            const peerStep = steps[peer.stepId]
            return peerStep?.status === 'waiting'
              ? (peerStep.currentRunId ?? undefined)
              : undefined
          })
        })
        expect(await client.tools.getCall(held.id)).toMatchObject({
          id: held.id,
          executionId: id,
          taskInvocationId: held.taskInvocationId,
          worktree: held.worktree,
          status: 'unresolved',
          waitReason: reason,
          actions: [],
        })
        expect(await client.tools.getCall(peer.id)).toMatchObject({
          id: peer.id,
          worktree: peer.worktree,
          status: 'completed',
        })
        const invocations = await client.execution.listInvocations({
          stepRunId: heldRunId,
        })
        expect(invocations.items).toMatchObject([
          { id: held.taskInvocationId, toolCallIds: [held.id] },
        ])
        const [active, history] = await Promise.all([
          client.tools.listCalls(),
          client.tools.listHistory(),
        ])
        const calls = [...active, ...history.items].filter(
          (call) => call.executionId === id,
        )
        expect(calls.filter((call) => call.retryOf === held.id)).toEqual([])
      } finally {
        logs.mockRestore()
        await s.close()
      }
    } finally {
      try {
        await releaseAndWait()
      } finally {
        await project.close()
      }
    }
  },
  40000,
)
linux(
  'Activities opens the exact failed call and records approval without losing history',
  async () => {
    const partial = 'Partial report: reset was not verified.'
    const path = 'report.md'
    const failedProject = await setup(
      `/bin/sh -c 'echo "${partial}" > ${path}; echo "Failure before publication"; exit 1'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Write a partial report before failing.
gate: manual
outputs:
  report: {paths: [report.md], view: {kind: document}}
tasks:
  - verify: {type: tool, tool: lint, write: [report]}
---
`,
    )
    try {
      await failedProject.trust()
      const id = await failedProject.start()
      await until(
        () =>
          failedProject.state.executions.get(id).state.execution.status ===
          'failed',
      )
      const client = failedProject.c
      const calls = await client.tools.listHistory()
      const call = calls.items.find(
        (call) => call.executionId === id && call.status === 'failed',
      )
      if (!call) throw Error('Missing failed tool call')
      const { items } = await client.execution.listActivities({
        executionId: id,
      })
      const activity = items.find(
        (entry) =>
          entry.toolCallId === call.id && entry.message === 'lint failed 1',
      )
      if (!activity?.stepRunId) throw Error('Missing failed call activity')
      const run = await client.execution.getStepRun(activity.stepRunId)
      const result = await client.review.getResult({ stepRunId: run.id })
      const [output] = result.outputs
      if (!output) throw Error('Missing retained failed output')
      expect(run.status).toBe('failed')
      expect(result).toMatchObject({
        ref: { stepRunId: run.id },
        approval: null,
        canApprove: false,
      })
      const evidence = await client.artifacts.getRevision({
        ...output,
        context: { kind: 'worktree', workId: run.workId },
      })
      expect(evidence).toMatchObject({
        ...output,
        stepRunId: run.id,
        workId: run.workId,
        origin: 'failed_attempt',
        usable: false,
      })
      expect(
        (await client.artifacts.getFileContent({ ...output, path })).content,
      ).toBe(`${partial}\n`)
      const s = await renderExecution(client, 40, 140)
      try {
        // Wait for the measured table and its worktree/step cells before
        // targeting the tool-call row by screen coordinates.
        await s.waitFor(/Time +Worktree {2,}Step +Message/)
        await s.waitFor(/\d{2}:\d{2}:\d{2} +\S+ +\S+ +chip +lint failed 1\b/)
        const inspected: string[] = []
        const reads: string[] = []
        const getCall = client.tools.getCall
        const readLog = client.tools.readLog
        client.tools.getCall = (...args) => {
          inspected.push(args[0])
          return getCall(...args)
        }
        client.tools.readLog = (...args) => {
          reads.push(args[0])
          return readLog(...args)
        }
        await s.click(activity.message)
        await s.waitFor('Failure before publication').catch((cause) => {
          throw Error(
            `Expected log for ${call.id}; getCall: ${JSON.stringify(inspected)}, readLog: ${JSON.stringify(reads)}`,
            { cause },
          )
        })
        expect([...new Set(inspected)]).toEqual([call.id])
        expect([...new Set(reads)]).toEqual([call.id])
        expect(s.screen()).not.toContain('Approved')
        await s.click('Back')
        await s.waitFor('Outputs')
        await s.click('Outputs')
        await s.waitFor(partial)
        expect(s.screen()).toContain(path)
        expect(s.screen()).toContain('Failed')
        // The label remains as a tooltip trigger, not an approval control.
        expect(s.control('approve-step')).toBeUndefined()
        expect(s.screen()).not.toContain('Approved')
        expect((await client.review.getResult(result.ref)).approval).toBeNull()
        expect(await Bun.file(join(failedProject.root, path)).exists()).toBe(
          false,
        )

        const configure = async (
          edits: Extract<
            Parameters<typeof client.settings.apply>[0],
            { layer: 'project' | 'session' }
          >['edits'],
        ) =>
          client.settings.apply({
            layer: 'project',
            revision: (await client.settings.get('project')).revision,
            edits,
          })
        const problems = async () =>
          (await client.problems.list({ flow: chipFlow })).items
        await act(async () => {
          await configure([{ op: 'remove', path: ['tools', 'lint', 'cmd'] }])
        })
        await s.click('Problems')
        const configurationError = 'No command configured for tool lint'
        await s.waitFor(configurationError)
        const issue = (await problems()).find(
          ({ code, target }) =>
            code === 'TOOL_BLOCKED' &&
            target.kind === 'tool' &&
            target.tool === 'lint',
        )
        if (!issue) throw Error('Missing lint configuration blocker')
        expect(issue).toMatchObject({
          code: 'TOOL_BLOCKED',
          severity: 'error',
          message: configurationError,
          scope: { flow: chipFlow, stepIds: ['chip.chip'] },
        })
        const setupMarker = Bun.file(join(failedProject.root, 'checked-lint'))
        await act(async () => {
          await Bun.write(
            failedProject.script,
            `: > ${JSON.stringify(setupMarker.name)}\n`,
          )
          await configure([
            { op: 'set', path: ['tools', 'lint', 'cmd'], value: '/bin/true' },
            {
              op: 'set',
              path: ['tools', 'lint', 'setup_script'],
              value: 'env.sh',
            },
          ])
          for (let i = 0; i < 4; i++) {
            const trust = (await client.problems.list({ flow: chipFlow })).items
              .map(({ target }) => target)
              .find(({ kind }) => kind === 'source')
            if (trust?.kind !== 'source') break
            await client.workspace.trustExternalSource(
              trust.source,
              trust.revision,
            )
          }
        })
        const unchecked = {
          code: 'TOOL_UNCHECKED',
          severity: 'info',
          message:
            'Executable check requires the prepared environment or worktree.',
          scope: { flow: chipFlow, stepIds: ['chip.chip'] },
          target: { kind: 'tool', tool: 'lint' },
        }
        const expectNoBlocker = async () => {
          await s.waitFor(configurationError, false)
          await s.waitFor(`${cod.error} 0 ${cod.warning} 0`)
          await expect(client.problems.get(issue.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
          })
          expect((await client.getSnapshot()).problems).toMatchObject({
            errors: 0,
            warnings: 0,
          })
        }
        await expectNoBlocker()
        await s.waitFor(unchecked.message)
        expect(await problems()).toMatchObject([unchecked])
        expect(await setupMarker.exists()).toBe(false)
        await s.key('F6')
        await s.click('Check tools')
        const ready = /lint[^\n]*Ready[^\n]*chip\.chip/
        await s.waitFor(ready)
        expect(await setupMarker.exists()).toBe(true)
        await s.key('ESCAPE')
        await s.waitFor(ready, false)
        await expectNoBlocker()
        // Passive Problems inspection can still report the unchecked environment.
        const remaining = await problems()
        if (remaining.length) {
          expect(remaining).toMatchObject([unchecked])
          await s.waitFor(unchecked.message)
        } else {
          await s.waitFor('No problems to display.')
        }

        await s.click('Activities')
        await s.waitFor(activity.message)
        expect(
          (await client.execution.listActivities({ executionId: id })).items,
        ).toEqual(expect.arrayContaining(items))
        expect((await client.tools.listHistory()).items).toEqual(calls.items)
        expect(await client.tools.listCalls()).toEqual([])
        expect(
          (await client.execution.listExecutions({ flow: chipFlow })).items,
        ).toMatchObject([{ id, status: 'failed' }])
      } finally {
        await s.close()
      }
    } finally {
      await failedProject.close()
    }
    await using project = await openSimulationLogProject()
    const s = await renderExecution(project.c, 58, 165)
    try {
      const records = await s.client.execution.listActivities({
        executionId: project.run.executionId,
      })
      const activity = records.items.find(
        (entry) => entry.toolCallId === project.failed.id,
      )
      if (!activity) throw Error(JSON.stringify(records.items))
      await s.waitFor(activity.message)
      const lines = s.screen().split('\n')
      const header = lines.find(
        (line) => line.includes('Worktree') && line.includes('Message'),
      )
      const failed = lines.find((line) => line.includes(activity.message))
      if (!header || !failed) throw Error(s.screen())
      expect(failed).toMatch(/\d{2}:\d{2}:\d{2} +. +\S+ +Simulation /u)
      for (const [label, value] of [
        ['Step', 'Simulation'],
        ['Message', activity.message],
      ] as const) {
        expect(Bun.stringWidth(failed.slice(0, failed.indexOf(value)))).toBe(
          Bun.stringWidth(header.slice(0, header.indexOf(label))),
        )
      }
      await s.click(activity.message)
      await s.waitFor('Timeout waiting for reset')
      expect(s.screen()).not.toContain('frame 640 passed')
      expect(s.screen()).toContain('Call 1')
      expect(s.screen()).toContain('Back')
      expect(s.screen()).not.toContain('Tool log')
      await s.click('Call 1')
      await s.key('ARROW_DOWN')
      await s.key('RETURN')
      await s.waitFor('UART loopback frame 640 passed')
      await s.click('Back')
      expect(s.screen()).toContain('Run history')
      await s.click(activity.message)
      await s.waitFor('Timeout waiting for reset')
      await act(async () => {
        await Bun.write(join(project.run.worktree, 'live'), '')
        await Bun.write(join(project.run.worktree, 'missed'), '')
        await until(
          () =>
            project.state.executions.get(project.run.executionId).state
              .execution.status === 'waiting',
        )
      })
      await s.click('Simulation')
      await s.click('Approve Step')
      await s.waitFor('Step approved.')
      expect(s.screen()).toContain(activity.message)
      await s.click('Step approved.')
      await s.frame()
      expect(s.screen()).toContain('Run history')
      expect(s.screen()).toContain('chip / Simulation')
    } finally {
      await s.close()
    }
  },
  20000,
)
linux(
  'Activities shows only the selected flow source and ignores superseded details',
  async () => {
    async function failedRun(label: string) {
      const project = await setup(
        `/bin/sh -c 'echo "${label} log"; exit 1'`,
        '    cwd: .\n',
      )
      try {
        await project.trust()
        const id = await project.start()
        await until(
          () =>
            project.state.executions.get(id).state.execution.status ===
            'failed',
        )
        const client = project.c
        const snapshot = await client.getSnapshot()
        const { execution: state } = snapshot
        const runs = await client.execution.listStepRuns({ executionId: id })
        const { items } = await client.execution.listActivities({
          executionId: id,
        })
        const entry = items.find((item) => item.message === 'lint failed 1')
        const callId = entry?.toolCallId
        if (!state || !snapshot.selectedFlow || !entry?.stepRunId || !callId)
          throw Error('Missing failed execution evidence')
        const activity = { ...entry, message: `${label} failure` }
        return {
          client,
          close: project.close,
          snapshot,
          selected: snapshot.selectedFlow,
          state,
          id,
          runs,
          activity,
          callId,
        }
      } catch (error) {
        await project.close()
        throw error
      }
    }
    const a = await failedRun('Project source')
    try {
      const b = await failedRun('User source')
      try {
        const key = {
          ...a.selected.flow.key,
          source: { kind: 'user' },
        } as const
        const summary = { ...b.state.execution, flow: key }
        const snapshotB = {
          ...a.snapshot,
          hasExecutionHistory: true,
          selectedFlow: {
            ...b.selected,
            flow: { ...b.selected.flow, key },
          },
        }
        type History = Awaited<
          ReturnType<ProjectClient['execution']['listExecutions']>
        >
        const bySource = Promise.withResolvers<History>()
        const reconnect = Promise.withResolvers<History>()
        const oldSnapshot = Promise.withResolvers<typeof a.snapshot>()
        const oldCall =
          Promise.withResolvers<
            Awaited<ReturnType<ProjectClient['tools']['getCall']>>
          >()
        const oldInvocations =
          Promise.withResolvers<
            Awaited<ReturnType<ProjectClient['execution']['listInvocations']>>
          >()
        let selected = a.snapshot
        let holdSnapshot = false
        let snapshotHeld = false
        let holdCall = false
        let callHeld = false
        let holdInvocations = false
        let invocationsHeld = false
        let failCurrent = false
        let historyPage = bySource.promise
        const historyRequests: Parameters<
          ProjectClient['execution']['listExecutions']
        >[0][] = []
        const rejectedCalls: string[] = []
        const reads: string[] = []
        const client: ProjectClient = {
          ...a.client,
          async getSnapshot() {
            if (holdSnapshot) {
              snapshotHeld = true
              return oldSnapshot.promise
            }
            return selected
          },
          execution: {
            ...a.client.execution,
            async listExecutions(request) {
              if (request.flow.source.kind !== 'user')
                return a.client.execution.listExecutions(request)
              historyRequests.push(request)
              return historyPage
            },
            async getState(id) {
              return id === b.id
                ? { ...b.state, execution: summary }
                : a.client.execution.getState(id)
            },
            async getResolvedFlow(id) {
              if (id !== b.id) return a.client.execution.getResolvedFlow(id)
              return { ...(await b.client.execution.getResolvedFlow(id)), key }
            },
            async listStepRuns(request) {
              return request.executionId === b.id
                ? b.runs
                : a.client.execution.listStepRuns(request)
            },
            async listActivities(request) {
              return {
                items:
                  request.executionId === a.id
                    ? [a.activity]
                    : request.executionId === b.id
                      ? [
                          {
                            ...b.activity,
                            id: `${b.activity.id}-lookup`,
                            stepRunId: undefined,
                            message: 'User invocation lookup',
                          },
                          b.activity,
                        ]
                      : [],
              }
            },
            async listInvocations(request) {
              if (request.stepRunId !== b.activity.stepRunId)
                return a.client.execution.listInvocations(request)
              if (holdInvocations) {
                holdInvocations = false
                invocationsHeld = true
                return oldInvocations.promise
              }
              return b.client.execution.listInvocations(request)
            },
          },
          tools: {
            ...a.client.tools,
            async getCall(id) {
              if (id === a.callId && holdCall) {
                callHeld = true
                return oldCall.promise
              }
              if (failCurrent) {
                rejectedCalls.push(id)
                throw Error('Current call unavailable')
              }
              return (id === b.callId ? b.client : a.client).tools.getCall(id)
            },
            async readLog(id, request) {
              reads.push(id)
              return (id === b.callId ? b.client : a.client).tools.readLog(
                id,
                request,
              )
            },
          },
        }
        const emit = withClientEvents(client)
        const s = await renderExecution(client, 58, 160)
        try {
          await s.waitFor(/Time +Worktree {2,}Step +Message/)
          await s.waitFor(
            /\d{2}:\d{2}:\d{2} +\S+ +\S+ +chip +Project source failure\b/,
          )
          holdCall = true
          await s.click('Project source failure')
          expect(callHeld, s.screen()).toBe(true)
          await act(async () => {
            holdSnapshot = true
            emit({
              type: 'project.changed',
              revision: a.snapshot.revision,
              areas: ['workflow'],
            })
          })
          expect(snapshotHeld).toBe(true)
          await act(async () => {
            selected = snapshotB
            holdSnapshot = false
            emit({ type: 'connection.changed', state: 'reconnecting' })
            emit({ type: 'connection.changed', state: 'connected' })
          })
          await s.waitFor('Loading flow…')
          await s.waitFor('Project source failure', false)
          expect(historyRequests).toContainEqual({ flow: key, limit: 1 })
          expect(s.screen()).not.toContain('No activities yet.')
          await act(async () => {
            oldSnapshot.resolve(a.snapshot)
            oldCall.resolve(await a.client.tools.getCall(a.callId))
          })
          await s.frame()
          expect(s.screen()).not.toContain('Project source failure')
          expect(s.screen()).not.toContain('Activity details unavailable.')
          expect(reads).toEqual([])

          await act(async () => bySource.resolve({ items: [summary] }))
          await s.waitFor(/Time +Worktree {2,}Step +Message/)
          await s.waitFor(
            /\d{2}:\d{2}:\d{2} +\S+ +\S+ +chip +User source failure\b/,
          )
          failCurrent = true
          await s.click('User source failure')
          expect(rejectedCalls).toEqual([b.callId])
          await s.waitFor('Activity details unavailable.')
          failCurrent = false
          holdInvocations = true
          await s.click('User invocation lookup')
          expect(invocationsHeld).toBe(true)
          await s.click('User source failure')
          await s.waitFor('User source log')
          await act(async () => {
            oldInvocations.reject(Error('Superseded invocation lookup'))
          })
          await s.frame()
          expect(s.screen()).not.toContain('Activity details unavailable.')
          expect(s.screen()).not.toContain('Project source log')
          expect([...new Set(reads)]).toEqual([b.callId])

          const focused = s.focusedControl()
          expect(focused).toBeTruthy()
          const requestsBeforeReconnect = historyRequests.length
          await act(async () => {
            historyPage = reconnect.promise
            emit({ type: 'connection.changed', state: 'reconnecting' })
            emit({ type: 'connection.changed', state: 'connected' })
          })
          await s.frame()
          expect(historyRequests.length).toBeGreaterThan(
            requestsBeforeReconnect,
          )
          expect(s.screen()).toContain('User source failure')
          expect(s.screen()).toContain('User source log')
          expect(s.focusedControl()).toBe(focused)
          await act(async () => reconnect.resolve({ items: [summary] }))
          await s.frame()
          expect(s.screen()).toContain('User source log')
          expect(s.screen()).not.toContain('Project source failure')
          expect(s.focusedControl()).toBe(focused)
        } finally {
          await s.close()
        }
      } finally {
        await b.close()
      }
    } finally {
      await a.close()
    }
  },
)
linux(
  'Activities keeps column headers visible when navigating a short panel',
  async () => {
    await using project = await openLiveToolProject()
    const client = project.c
    for (let i = 0; i < 3; i++) {
      await client.execution.pause(project.id)
      await client.execution.resume(project.id)
    }
    const s = await renderExecution(client, 24, 80)
    try {
      // The header can render at minimum widths before the worktree and step
      // columns expand beyond the single inter-column gap.
      await s.waitFor(/Time +Worktree {2,}Step {2,}Message/)
      const header = () =>
        s
          .screen()
          .split('\n')
          .find((line) => line.includes('Worktree') && line.includes('Message'))
      const initial = header()
      if (!initial) throw Error(s.screen())
      expect(initial).toMatch(/Time +Worktree +Step +Message/)
      const y = s.screen().split('\n').indexOf(initial) + 2
      const first = s.screen().split('\n')[y]
      expect(first).toMatch(/\d{2}:\d{2}:\d{2}/)
      await s.scroll(44, y, 'up')
      expect(header()).toBe(initial)
      const top = s.screen().split('\n')[y]
      await s.scroll(44, y, 'down')
      expect(s.screen().split('\n')[y]).not.toBe(top)
      expect(header()).toBe(initial)
    } finally {
      await s.close()
    }
  },
)
function branchEvidenceFixture(
  client: ProjectClient,
  { original, replacement }: Awaited<ReturnType<typeof openUartRepairProject>>,
) {
  const options: StepBranch[] = [
    { target: 'rtl.spec', when: 'parameters.score < 3', returning: true },
    { target: '$end', reason: 'Score reached target' },
  ]
  const returned: BranchDecision = {
    target: 'rtl.spec',
    when: 'parameters.score < 3',
    returning: true,
    reason: 'Improve score',
    actual: { 'parameters.score': 0 },
    loop: { count: 5, limit: 5 },
    feedback: ['return-report'],
  }
  const finished: BranchDecision = {
    target: '$end',
    reason: 'Score reached target',
    actual: { 'parameters.score': 3 },
  }
  const getFlow = client.execution.getResolvedFlow
  const listRuns = client.execution.listStepRuns
  const getSnapshot = client.getSnapshot
  client.execution.getResolvedFlow = async (id) => {
    const flow = await getFlow(id)
    return {
      ...flow,
      stages: flow.stages.map((stage) => ({
        ...stage,
        steps: stage.steps.map((step) =>
          step.id === replacement.stepId ? { ...step, next: options } : step,
        ),
      })),
    }
  }
  client.execution.listStepRuns = async (request) => {
    const page = await listRuns(request)
    return {
      ...page,
      items: page.items.map((run) =>
        run.id === original.id
          ? { ...run, branch: returned, feedback: ['old-input'] }
          : run.id === replacement.id
            ? { ...run, branch: finished, feedback: ['bound-report'] }
            : run,
      ),
    }
  }
  client.getSnapshot = async (request) => {
    const snapshot = await getSnapshot(request)
    const execution = snapshot.execution
    if (!execution) return snapshot
    return {
      ...snapshot,
      execution: {
        ...execution,
        steps: {
          ...execution.steps,
          'dv.lint': {
            status: 'skipped',
            freshness: 'missing',
            currentRunId: null,
            reused: false,
            reason: 'Not on selected branch',
          },
        },
      },
    }
  }
  return finished
}

linux(
  'Branch decision appears before keyboard approval and cannot use an older run projection',
  async () => {
    await using project = await openUartRepairProject()
    const { client, replacement } = project
    const decision = branchEvidenceFixture(client, project)
    // This journey presents a fixed result and advances it with one synthetic
    // review event. Real background changes can replace the run snapshot and
    // temporarily disable the button while the same result is re-read.
    const subscribe = client.subscribe
    client.subscribe = (listener) =>
      subscribe((event) => {
        if (event.type !== 'project.changed') listener(event)
      })
    const emit = withClientEvents(client)
    const getResult = client.review.getResult
    const current = await getResult({ stepRunId: replacement.id })
    let ready = false
    client.review.getResult = async (request) =>
      request.stepRunId === replacement.id
        ? { ...current, branch: ready ? decision : undefined }
        : getResult(request)
    const approve = spyOn(client.review, 'approve').mockRejectedValue(
      Error('Result changed'),
    )
    const s = await renderExecution(client, 36, 80)
    try {
      await s.click('Lint')
      await s.waitFor('Skipped: Not on selected branch')
      expect(s.screen()).toMatch(/Lint +Skipped/)
      expect(s.control('approve-step')).toBeUndefined()
      await s.click('Specification')
      await s.waitFor('Approve Step')
      await s.waitFor('No decision recorded.')
      expect(s.screen()).not.toContain('Chosen: $end')
      expect(s.control('approve-step')).toBeUndefined()
      expect(approve).not.toHaveBeenCalled()

      ready = true
      await act(async () => {
        emit({ type: 'project.changed', areas: ['review'], revision: 1 })
      })
      await s.waitFor('Actual: parameters.score = 3')
      await s.waitForEnabled('approve-step')
      const screen = s.screen()
      expect(screen).toContain('Chosen: $end')
      expect(screen).toContain('Reason: Score reached target')
      expect(screen).toContain('Bound feedback: bound-report')
      const spans = s.spans().lines.flatMap((line) => line.spans)
      const chosen = spans.find(({ text }) => text.includes('Otherwise → $end'))
      const other = spans.find(({ text }) => text.includes('score < 3'))
      expect(chosen?.fg).toEqual(RGBA.fromHex(themes.dark.foreground))
      expect(other?.fg).toEqual(RGBA.fromHex(themes.dark.mutedForeground))

      await s.key('RETURN') // Flow Tree → Step Inspect scroll area.
      await s.waitFor('Step Inspect')
      const approval = s.control('approve-step')
      if (!approval?.focusable) throw Error('Expected enabled step approval')
      await act(async () => {
        approval.focus()
      })
      expect(s.focusedControl()).toBe(approval)
      await s.key('RETURN')
      expect(approve.mock.calls).toEqual([[current.ref]])
      await s.waitFor('Review changed or unavailable.')
      expect(approve.mock.calls).toEqual([[current.ref]])
      expect(s.screen()).toContain('Chosen: $end')
      expect(s.screen()).not.toContain('Approved')
    } finally {
      await s.close()
      approve.mockRestore()
    }
  },
  12000,
)

linux(
  'Read-only run history shows the selected return and only its bound feedback',
  async () => {
    await using project = await openUartRepairProject()
    const { original, replacement } = project
    const client = await project.connect()
    const decision = branchEvidenceFixture(client, project)
    const read = client.review.getResult
    client.review.getResult = async (request) => {
      const result = await read(request)
      return request.stepRunId === replacement.id
        ? { ...result, branch: decision }
        : result
    }
    expect(client.info.access).toBe('read_only')
    const s = await renderExecution(client, 38, 92)
    try {
      await s.click('Specification')
      await s.waitFor('Chosen: $end')
      await s.click('Log')
      await s.waitFor('Run history')
      await s.clickControl(`run-history-${original.id}`)
      await s.waitFor(`› ${original.id.slice(0, 8)}`)
      await s.waitFor('Return: 5 / 5')
      expect(s.screen()).toContain('Chosen: rtl.spec')
      expect(s.screen()).toContain('Actual: parameters.score = 0')
      expect(s.screen()).toContain('Return feedback: return-report')
      expect(s.screen()).toContain('Bound feedback: old-input')
      expect(s.screen()).not.toContain('bound-report')
      expect(s.screen()).not.toContain('Chosen: $end')
      expect(s.screen()).toContain('Read only')
      expect(s.screen()).not.toContain('Approve Step')
      expect(s.screen()).not.toContain('Request Changes')
      await s.click('Overview')
      await s.waitFor('Bound feedback: bound-report')
      expect(s.screen()).toContain('Chosen: $end')
      expect(s.screen()).not.toContain('old-input')
    } finally {
      await s.close()
    }
  },
  12000,
)

linux(
  'Run history targets the selected invocation without replacing the reviewed result',
  async () => {
    await using project = await openUartRepairProject()
    const { original: old, replacement } = project
    const s = await renderExecution(project.client, 42, 420)
    try {
      expect(replacement.worktree).not.toBe(old.worktree)
      const result = (stepRunId: string) =>
        s.client.review.getResult({ stepRunId })
      const originalApproval = (await result(old.id)).approval
      expect(originalApproval).toMatchObject({ result: { stepRunId: old.id } })
      const [task] = (
        await s.client.execution.listInvocations({ stepRunId: old.id })
      ).items
      if (!task) throw Error('Missing original invocation')
      await s.click('Specification')
      await s.waitFor('Overview')
      await s.click('Log')
      await s.click(`${old.id} ·`)
      await s.waitFor(`› ${old.id}`)
      expect(s.screen()).toContain('Completed')
      expect(s.screen()).not.toContain('Approve Step')
      await s.click('spec - completed')
      await s.click('Discuss')
      await s.click('Your feedback')
      await s.type('Check original generation')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const { items } = await s.client.tickets.listTickets({
        flow: (await s.client.execution.getState(old.executionId)).execution
          .flow,
      })
      const entry = items.find(
        (item) => item.title === 'Check original generation',
      )
      if (!entry) throw Error(s.screen())
      const ticket = await s.client.tickets.getTicket(entry.id)
      expect(ticket.context).toMatchObject({
        stepRunId: old.id,
        revision: old.revision,
        workId: old.workId,
      })
      expect(ticket.feedback?.target).toMatchObject({
        kind: 'log',
        invocationId: task.id,
      })
      await s.click('Outputs')
      await s.waitFor('spec.md')
      expect(s.screen()).toContain('Waiting')
      expect(
        (await s.client.getSnapshot()).execution?.steps['rtl.spec']
          ?.currentRunId,
      ).toBe(replacement.id)
      const current = await result(replacement.id)
      expect(current.approval).toBeNull()
      expect(current.ref).toMatchObject({ stepRunId: replacement.id })
      await s.waitFor(
        ` · ${current.ref.stepRunId} · ${replacement.worktree} · ${current.ref.revision}`,
      )
      await s.waitForEnabled('approve-step')
      const approve = spyOn(s.client.review, 'approve')
      try {
        await s.clickControl('approve-step')
        expect(approve.mock.calls).toEqual([[current.ref]])
        const dispatched = approve.mock.results[0]
        if (dispatched?.type !== 'return')
          throw Error('Approval did not return a response')
        await act(async () => {
          await dispatched.value
        })
        await s.waitFor('Approved')
        expect((await result(replacement.id)).approval).toMatchObject({
          actor: 'user',
          result: current.ref,
        })
        expect((await result(old.id)).approval).toEqual(originalApproval)
      } finally {
        approve.mockRestore()
      }
    } finally {
      await s.close()
    }
  },
  12000,
)
linux(
  'Log feedback keeps exact historical text across reconnect and clears it on call switch',
  async () => {
    await using project = await openUartRepairProject()
    const { client, original, replacement } = project
    const list = client.execution.listInvocations
    const [invocation] = (await list({ stepRunId: original.id })).items
    const [replacementInvocation] = (await list({ stepRunId: replacement.id }))
      .items
    const callId = invocation?.toolCallIds.at(-1)
    const otherCallId = replacementInvocation?.toolCallIds.at(-1)
    if (!invocation || !callId || !otherCallId || callId === otherCallId)
      throw Error('Missing distinct historical and replacement calls')
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    let forwardEvents = true
    const subscribe = client.subscribe
    client.subscribe = (listener) => {
      emit = listener
      return subscribe((event) => {
        if (forwardEvents) listener(event)
      })
    }
    const read = client.tools.readLog
    const held = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const snippet = 'Specification generated'
    const inset = '[ \\t]*(?:│[ \\t]*)?'
    const preview = (id: string) =>
      new RegExp(
        `^${inset}Tool call: ${id}[ \\t]*\\n(?:${inset}\\n)*${inset}Specification generated[ \\t]*$`,
        'm',
      )
    let append = false
    let hold = false
    let initialCursor: string | undefined
    const appendReads: { id: string; after: string }[] = []
    // Keep the real historical call and ticket path. Give the chooser a
    // second call through the client fixture only; never submit against it.
    client.execution.listInvocations = async (request) => {
      const page = await list(request)
      return {
        ...page,
        items: page.items.map((task) =>
          task.id === invocation.id
            ? { ...task, toolCallIds: [otherCallId, callId] }
            : task,
        ),
      }
    }
    client.tools.readLog = async (id, request, options) => {
      if (id === otherCallId)
        return {
          text: 'Replacement call output\n',
          previous: null,
          next: 'replacement-tail',
        }
      if (id === callId && request?.after !== undefined) {
        if (hold) {
          hold = false
          entered.resolve()
          await held.promise
          return {
            text: 'Obsolete historical update\n',
            previous: null,
            next: 'obsolete-tail',
          }
        }
        if (append) {
          append = false
          appendReads.push({ id, after: request.after })
          return {
            text: 'Historical call append\n',
            previous: null,
            next: 'historical-append',
          }
        }
        if (request.after === 'historical-append')
          return { text: '', previous: null, next: request.after }
      }
      const page = await read(id, request, options)
      if (id === callId && request?.tail !== undefined)
        initialCursor ??= page.next
      return page
    }
    const create = client.tickets.createFeedback
    const requests: Parameters<typeof create>[0][] = []
    let createdId: string | undefined
    client.tickets.createFeedback = async (request) => {
      requests.push(request)
      const ticket = await create(request)
      createdId = ticket.id
      return ticket
    }
    const s = await renderExecution(client, 48, 165)
    try {
      await s.click('Specification')
      await s.waitFor('Overview')
      await s.click('Log')
      await s.click(`${original.id} ·`)
      await s.waitFor(`› ${original.id}`)
      await s.click('spec - completed')
      await s.waitFor(snippet)
      await s.drag(snippet, snippet)
      const cursor = initialCursor
      if (cursor === undefined) throw Error('Missing the historical log cursor')
      // The live generator still emits metrics during the synthetic interruption.
      forwardEvents = false
      await act(async () => {
        emit({ type: 'connection.changed', state: 'reconnecting' })
      })
      await s.waitFor('Reconnecting to project')
      append = true
      await act(async () => {
        emit({ type: 'connection.changed', state: 'connected' })
      })
      await s.waitFor('Reconnecting to project', false)
      await s.waitFor('Refreshing project', false)
      await s.waitFor('Historical call append')
      await s.waitFor(` · ${original.id} ·`)
      await s.waitFor('Call 2')
      expect(appendReads).toEqual([{ id: callId, after: cursor }])
      expect(s.screen().match(/Historical call append/g)).toHaveLength(1)
      forwardEvents = true
      await s.click('Discuss', true)
      await s.waitFor(`Tool call: ${callId}`)
      await s.waitFor(preview(callId))
      await s.key('ESCAPE')
      await s.waitFor('Create ticket', false)

      hold = true
      const { revision } = await client.getSnapshot()
      await act(async () => {
        emit({ type: 'tools.log_available', toolCallId: callId, revision })
      })
      await entered.promise
      await s.click('Call 2')
      await s.click('Call 1')
      await s.waitFor('Replacement call output')
      await act(async () => {
        held.resolve()
      })
      await s.frame()
      expect(s.screen()).not.toContain('Obsolete historical update')
      await s.click('Discuss', true)
      await s.waitFor(`Tool call: ${otherCallId}`)
      expect(s.screen()).not.toMatch(preview(otherCallId))
      expect(requests).toHaveLength(0)
      await s.key('ESCAPE')
      await s.waitFor('Create ticket', false)

      await s.click('Call 1')
      await s.click('Call 2')
      await s.waitFor(snippet)
      await s.drag(snippet, snippet)
      await s.click('Discuss', true)
      await s.waitFor(invocation.id)
      await s.waitFor(`Git revision: ${original.revision}`)
      await s.waitFor(`Tool call: ${callId}`)
      await s.waitFor(preview(callId))
      await s.type('Check this historical log excerpt')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      expect(requests).toEqual([
        {
          context: {
            stepRunId: original.id,
            workId: original.workId,
            revision: original.revision,
          },
          target: {
            kind: 'log',
            invocationId: invocation.id,
            toolCallId: callId,
          },
          intent: 'discuss',
          blocking: false,
          content: 'Check this historical log excerpt',
          selection: { kind: 'text', text: snippet },
        },
      ])
      if (!createdId) throw Error('Missing accepted log ticket')
      const ticket = await client.tickets.getTicket(createdId)
      expect(ticket.feedback?.selection).toEqual({
        kind: 'text',
        text: snippet,
      })
      await s.click(createdId)
      await s.waitFor('Check this historical log excerpt')
      expect(s.screen()).toContain(snippet)
    } finally {
      held.resolve()
      await s.close()
    }
  },
)

linux(
  'Switching runs ignores late invocations and opens the historical tool call',
  async () => {
    await using project = await openUartRepairProject()
    const { original: old, replacement: current } = project
    const s = await renderExecution(project.client, 40, 165)
    const pending = Promise.withResolvers<void>()
    try {
      const api = s.client.execution
      const list = api.listInvocations
      let requested = false
      api.listInvocations = async (request) => {
        const page = await list(request)
        if (request.stepRunId !== old.id) return page
        requested = true
        await pending.promise
        return {
          ...page,
          items: page.items.map((t) => ({
            ...t,
            taskId: 'legacy',
          })),
        }
      }
      await s.click('Specification')
      await s.waitFor('Overview')
      await s.click('Log')
      await s.click(`${old.id} ·`)
      await act(async () => {
        await until(() => requested)
      })
      expect(requested).toBe(true)
      expect(s.screen()).toContain('Loading…')
      expect(s.screen()).not.toContain('No invocations.')
      expect(s.screen()).not.toContain('spec - completed')
      await s.click(`${current.id} ·`)
      await act(async () => {
        pending.resolve()
      })
      await s.waitFor('spec - completed')
      expect(s.screen()).not.toContain('legacy - completed')
      await s.click(`${old.id} ·`)
      await s.waitFor(`› ${old.id}`)
      await s.click('legacy - completed')
      await s.waitFor('Specification generated')
      await s.click('Back')
      expect(s.screen()).toContain(`› ${old.id}`)
    } finally {
      pending.resolve()
      await s.close()
    }
  },
)
async function openSimulationLogProject() {
  const project = await setup(
    `/bin/sh -c 'if [ ! -e attempt ]; then touch attempt; echo "Timeout waiting for reset"; exec sleep 60; fi; echo "Starting sim"; for i in $(seq 1 640); do echo "UART loopback frame $i passed"; done; while [ ! -e live ]; do sleep 0.02; done; echo "Live frame"; while [ ! -e missed ]; do sleep 0.02; done; echo "Missed frame"'`,
    '    cwd: .\n',
    `---
schema_version: 1
version: 1.0.0
description: Run the UART simulation.
display_name: Simulation
gate: manual
tasks:
  - sim: {type: tool, tool: lint}
---
`,
  )
  try {
    await project.trust()
    const id = await project.start()
    await until(() => Boolean(project.state.tools.live()[0]?.lastLogAt))
    const [first] = await project.c.tools.listCalls()
    const [run] = project.state.executions.get(id).runs
    if (!first || !run) throw Error('Missing live simulation')
    const failed = await project.c.tools.interrupt(first.id)
    const retry = await project.c.tools.retry(failed.id)
    await until(() => Boolean(project.state.tools.live()[0]?.lastLogAt))
    return {
      ...project,
      failed,
      retry,
      run,
      [Symbol.asyncDispose]: project.close,
    }
  } catch (error) {
    await project.close()
    throw error
  }
}

linux(
  'The selected simulator log resumes its cursor after a real SSE interruption',
  async () => {
    await using project = await openUartDetachProject()
    const manager = project.client
    const { dv, lint, frame } = uartDetach
    async function observe<T>(
      description: string,
      read: (signal: AbortSignal) => T | undefined | Promise<T | undefined>,
      timeout = 8000,
    ) {
      const signal = AbortSignal.timeout(timeout)
      while (!signal.aborted) {
        const value = await read(signal)
        if (value !== undefined) return value
        await Bun.sleep(20)
      }
      throw Error(`Timed out waiting for ${description}`)
    }
    const { id } = await manager.execution.preview({ flow: project.flow })
    const start = await manager.execution.execute({ previewId: id })
    expect(start.outcome).toBe('started')
    const { executionId } = start
    const running = await observe(
      'live simulator and waiting Lint',
      async (signal) => {
        const snapshot = await manager.getSnapshot({ signal })
        return snapshot.execution?.steps[dv]?.status === 'running' &&
          snapshot.execution.steps[lint]?.status === 'waiting' &&
          snapshot.tools.some((call) => call.stepId === dv && call.lastLogAt)
          ? snapshot
          : undefined
      },
    )
    const runId = running.execution?.steps[dv]?.currentRunId
    const lintRunId = running.execution?.steps[lint]?.currentRunId
    const [call] = running.tools
    if (!runId || !lintRunId || !call) throw Error('Missing active UART work')
    const run = await manager.execution.getStepRun(runId)
    const pid = await observe(
      'initial simulator PID',
      async () => (await project.framePid('initial')) ?? undefined,
    )
    expect(pid).toMatch(/^[1-9]\d*$/)

    // The manager is already attached. Intercept only observer stream requests
    // to this fixture socket, leaving all RPCs and handshake data untouched.
    const fetch = Bun.fetch
    const allowReconnect = new AbortController()
    const stream: { cut?: () => Promise<void> } = {}
    let attempts = 0
    async function observeFetch(...args: Parameters<typeof fetch>) {
      const [input, init] = args
      if (
        input !== 'http://localhost/events' ||
        !init ||
        !('unix' in init) ||
        init.unix !== project.socket
      )
        return fetch(...args)
      if (++attempts > 1) {
        const signals = [allowReconnect.signal]
        if (init.signal) signals.push(init.signal)
        const gate = AbortSignal.any(signals)
        if (!gate.aborted)
          await new Promise<void>((resolve) => {
            gate.addEventListener('abort', () => resolve(), { once: true })
          })
        init.signal?.throwIfAborted()
        return fetch(...args)
      }
      const response = await fetch(...args)
      if (!response.body) return response
      const reader = response.body.getReader()
      let closed = false
      async function stop() {
        closed = true
        await reader.cancel().catch(() => {})
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream.cut = async () => {
            if (closed) return
            const cancellation = stop()
            controller.close()
            await cancellation
          }
        },
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (closed) return
            if (!done) controller.enqueue(value)
            else {
              closed = true
              controller.close()
            }
          } catch (error) {
            if (!closed) {
              closed = true
              controller.error(error)
            }
          }
        },
        cancel: stop,
      })
      return new Response(body, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      })
    }
    const watch = spyOn(Bun, 'fetch').mockImplementation(
      Object.assign(observeFetch, { preconnect: fetch.preconnect }),
    )
    let observer: ProjectClient | undefined
    let s: Awaited<ReturnType<typeof renderExecution>> | undefined
    let restoreObserver = () => {}
    let stopManager = () => {}
    try {
      const client = await project.connect()
      observer = client
      expect(client.info.access).toBe('read_only')
      const originalObserver = client.info.id
      const states: string[] = []
      const reads: { id: string; request?: LogRead; chunk?: LogChunk }[] = []
      let restored: ProjectSnapshot | undefined
      const snapshot = client.getSnapshot
      const readLog = client.tools.readLog
      const stopObserver = client.subscribe((event) => {
        if (event.type === 'connection.changed') states.push(event.state)
      })
      restoreObserver = () => {
        stopObserver()
        client.getSnapshot = snapshot
        client.tools.readLog = readLog
      }
      client.getSnapshot = async (options) => {
        const value = await snapshot(options)
        if (states.at(-1) === 'connected') restored ??= value
        return value
      }
      client.tools.readLog = async (id, request, options) => {
        const read: (typeof reads)[number] = { id, request }
        reads.push(read)
        const chunk = await readLog(id, request, options)
        read.chunk = chunk
        return chunk
      }
      s = await renderExecution(client, 36, 150)
      await s.click('Simulation')
      await s.click('Log')
      expect(reads).toHaveLength(0)
      await s.click('simulate - running')
      await s.waitFor(frame.initial)
      expect(reads[0]).toMatchObject({ id: call.id, request: { tail: 200 } })
      expect(reads[0]?.chunk?.text).toContain(frame.initial)
      const savedNext = await observe('accepted initial log cursor', () =>
        reads.every((read) => !!read.chunk)
          ? reads.at(-1)?.chunk?.next
          : undefined,
      )
      const readCount = reads.length
      expect(attempts).toBe(1)
      if (!stream.cut) throw Error('Missing original observer stream')
      await act(stream.cut)
      await s.waitFor('Reconnecting to project')
      expect(states).toEqual(['reconnecting'])
      await observe(
        'replacement handshake at the fetch gate',
        () => (attempts === 2 ? true : undefined),
        1800,
      )

      const revisions: number[] = []
      stopManager = manager.subscribe((event) => {
        if (
          event.type === 'tools.log_available' &&
          event.toolCallId === call.id
        )
          revisions.push(event.revision)
      })
      const { revision: floor } = await manager.getSnapshot({
        signal: AbortSignal.timeout(800),
      })
      await project.requestFrame('detached')
      const missedNotice = await observe(
        'manager log notice for the missed frame',
        () => revisions.find((revision) => revision > floor),
        1800,
      )
      const missed = await manager.tools.readLog(
        call.id,
        { after: savedNext },
        { signal: AbortSignal.timeout(800) },
      )
      expect(missed.text).toContain(frame.detached)
      expect(manager.connectionState).toBe('connected')
      expect(client.connectionState).toBe('reconnecting')
      expect(reads).toHaveLength(readCount)
      expect(s.screen()).not.toContain(frame.detached)

      await act(async () => allowReconnect.abort())
      await s.waitFor(frame.detached)
      await s.waitFor('Reconnecting to project', false)
      await s.waitFor('Refreshing project', false)
      expect(states).toEqual(['reconnecting', 'connected'])
      expect(attempts).toBe(2)
      expect(client.info.id).not.toBe(originalObserver)
      const fresh = await observe('restored real observer snapshot', () => {
        return restored
      })
      expect(fresh.revision).toBeGreaterThanOrEqual(missedNotice)
      expect(fresh.session).toEqual(running.session)
      expect(fresh.access).toBe('read_only')
      expect(fresh.execution).toMatchObject({
        execution: { id: executionId, status: 'running' },
        steps: {
          [dv]: { currentRunId: runId, status: 'running' },
          [lint]: { currentRunId: lintRunId, status: 'waiting' },
        },
      })
      expect(fresh.tools).toMatchObject([
        {
          id: call.id,
          taskInvocationId: call.taskInvocationId,
          status: 'running',
        },
      ])
      expect(reads[readCount]).toMatchObject({
        id: call.id,
        request: { after: savedNext },
        chunk: missed,
      })
      expect(s.screen().split(frame.initial)).toHaveLength(2)
      expect(s.screen().split(frame.detached)).toHaveLength(2)
      expect(s.screen()).toContain(`${cod.arrow_left} Back`)

      // Only now produce later output: it must extend the resumed log.
      await act(async () => project.requestFrame('following'))
      await s.waitFor(frame.following)
      expect(s.screen().split(frame.detached)).toHaveLength(2)
      expect(s.screen().split(frame.following)).toHaveLength(2)
      expect(
        reads.find((read) => read.chunk?.text.includes(frame.following)),
      ).toMatchObject({ id: call.id, request: { after: missed.next } })
      expect(
        reads
          .slice(1)
          .every((read) => read.id === call.id && read.request?.after),
      ).toBe(true)
      for (const name of ['detached', 'following'] as const)
        expect(
          await observe(
            `${name} simulator PID`,
            async () => (await project.framePid(name)) ?? undefined,
          ),
        ).toBe(pid)
      expect(await project.starts()).toEqual([pid])
      expect(await client.execution.getStepRun(runId)).toEqual(run)
      expect(
        (await client.execution.listInvocations({ stepRunId: runId })).items,
      ).toMatchObject([{ id: call.taskInvocationId, toolCallIds: [call.id] }])
      expect(await client.tools.listCalls()).toMatchObject([
        { id: call.id, executionId, retryOf: null, status: 'running' },
      ])
      expect((await client.tools.listHistory()).items).toHaveLength(0)
    } finally {
      stopManager()
      try {
        if (s) await s.close()
        else await observer?.close()
      } finally {
        allowReconnect.abort()
        restoreObserver()
        watch.mockRestore()
        await stream.cut?.()
      }
    }
  },
  45000,
)

linux(
  'Log follows one call across reconnects and keeps older pages separate',
  async () => {
    await using project = await openSimulationLogProject()
    const emit = withClientEvents(project.c)
    const s = await renderExecution(project.c, 24, 80)
    try {
      const reads: string[] = []
      const read = s.client.tools.readLog
      s.client.tools.readLog = async (id, request) => {
        reads.push(id)
        return read(id, request)
      }
      await s.click('Simulation')
      await s.waitFor('Overview')
      await s.click('Log')
      expect(reads).toHaveLength(0)
      await s.click('sim - running')
      await s.waitFor('UART loopback frame 640 passed')
      const lines = s.screen().split('\n')
      const back = lines.findIndex((line) => line.includes('Back'))
      expect(lines[back]).toContain('Running')
      expect(lines[back + 2]).toContain('UART loopback frame')
      expect(s.screen()).not.toContain('Load more')
      const call = reads[0]
      if (!call) throw Error('Expected a log read')
      expect(call).toBe(project.retry.id)
      expect(s.screen()).not.toContain(call)
      await s.key('HOME')
      const up = `${cod.arrow_up} Load more`
      const top = s.screen().split('\n')
      const first = top.findIndex((line) => line.includes(up)) + 2
      expect(top[first]).toContain('UART loopback frame 441 passed')
      await s.click(up)
      // Prepending moves the paging control out of view while retaining the
      // current page's position. Let that layout settle before pressing Home.
      await s.waitFor(up, false)
      expect(s.screen().split('\n')[first]).toContain(
        'UART loopback frame 441 passed',
      )
      await s.key('HOME')
      expect(s.screen().split('\n')[first]).toContain(
        'UART loopback frame 241 passed',
      )
      await s.click(up)
      await s.waitFor(up, false)
      await s.key('HOME')
      expect(s.screen().split('\n')[first]).toContain(
        'UART loopback frame 41 passed',
      )
      await s.click(up)
      await s.waitFor(up, false)
      await s.key('HOME')
      await s.waitFor('Starting sim')
      expect(s.screen()).not.toContain(up)
      await act(async () => {
        await Bun.write(join(project.run.worktree, 'live'), '')
      })
      await s.waitFor('Starting sim')
      await s.key('END')
      const bottom = s.screen().split('\n')
      const down = `${cod.arrow_down} Load more`
      const more = bottom.findIndex((line) => line.includes(down))
      expect(bottom[more - 2]).toContain('UART loopback frame 240 passed')
      expect(bottom[more + 1]).toContain('Go to latest')
      await s.click(down)
      await s.waitFor(down, false)
      await s.key('END')
      expect(s.screen()).toContain('UART loopback frame 440 passed')
      await s.click('Go to latest')
      await s.waitFor('Live frame')
      await act(async () => {
        emit({ type: 'connection.changed', state: 'reconnecting' })
        await Bun.write(join(project.run.worktree, 'missed'), '')
        emit({ type: 'connection.changed', state: 'connected' })
      })
      await s.waitFor('Missed frame')
      expect(s.screen().match(/Missed frame/g)).toHaveLength(1)
      expect(s.screen()).toContain('Live frame')
      expect(s.screen()).toContain(`${cod.arrow_left} Back`)
      expect(s.screen()).not.toContain('Call 1')
      await s.click('Call 2')
      expect(s.screen()).toContain('Call 1')
      await s.key('HOME')
      await s.key('RETURN')
      await s.frame()
      expect(s.screen()).toContain('Timeout waiting for reset')
      expect(s.screen()).toContain('interrupted')
      expect(s.screen()).not.toContain('Live frame')
      await s.click('Call 1')
      await s.click('Call 2')
      await s.frame()
      expect(s.screen()).toContain('Missed frame')
      await s.click('Back')
      expect(s.screen()).toContain('Task invocations')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Unreviewed outputs show empty and binary states and Log feedback targets an invocation',
  async () => {
    const s = await renderSynthesis(52, 120)
    try {
      await s.waitFor('Area budget')
      await s.click('reports/synth.md')
      await s.click('netlist/empty.txt')
      await s.waitFor('No output data.')
      await s.click('netlist/empty.txt')
      await s.click('netlist/uart.bin')
      await s.waitFor('Binary file.')
      await s.click('Log')
      await s.click('synth - completed')
      await s.waitFor('UART synthesis report generated')
      await s.click('Request Changes')
      await s.click('Your feedback')
      await s.type('Check invocation')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
      if (!id) throw Error(s.screen())
      const invocations = await s.client.execution.listInvocations({
        stepRunId: s.run.id,
      })
      const [invocation] = invocations.items
      expect(invocation).toBeDefined()
      expect(
        (await s.client.tickets.getTicket(id)).feedback?.target,
      ).toMatchObject({
        kind: 'log',
        invocationId: invocation?.id,
      })
    } finally {
      await s.close()
    }
  },
)
linux(
  'Row clicks preserve the feedback target and a blocking ticket holds the manual gate',
  async () => {
    const s = await renderSynthesis(46, 135)
    try {
      await s.waitFor('Area budget')
      await s.click('reports/synth.md')
      expect(s.screen()).toMatch(/Utilization .*32/)
      await s.click('reports/utilization.json')
      await s.click('Load more')
      await s.click('uart_bank_02')
      await s.click('Request Changes')
      await s.click('Your feedback')
      await s.type('Confirm the register count')
      await s.click('Create ticket')
      await s.waitFor('Create ticket', false)
      const [entry] = (await s.client.getSnapshot()).pendingTickets
      if (!entry) throw Error('Missing blocking ticket')
      const ticket = await s.client.tickets.getTicket(entry.id)
      expect(ticket.blocking).toBe(true)
      expect(ticket.feedback?.target).toMatchObject({
        kind: 'output',
        item: { itemId: 'uart_bank_02' },
      })
      await s.waitForEnabled('approve-all')
      await s.click('Approve All', true)
      await s.waitForEnabled('confirm-approve-all')
      await s.click('Approve items')
      await s.waitFor('Outputs ', false)
      expect(
        (await s.client.review.getResult({ stepRunId: s.run.id })).canApprove,
      ).toBe(false)
      expect(s.screen()).not.toContain('Approved')
      const { ref } = await s.client.review.getResult({ stepRunId: s.run.id })
      await expect(s.client.review.approve(ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
    } finally {
      await s.close()
    }
  },
)
linux(
  'Unfiltered navigation scrolls a late pending row into a short viewport',
  async () => {
    const s = await renderSynthesis(28, 90)
    try {
      await s.waitFor('Area budget')
      await s.click(cod.chevron_left)
      await s.waitFor('uart_bank_31')
      expect(s.screen()).toContain('module')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Table keeps headers aligned across vertical and horizontal jumps',
  async () => {
    const s = await renderGeneration(24, 80, { openOutputs: true })
    try {
      s.client.artifacts.getOutputView = async (r) => ({
        kind: 'table',
        title: 'Metrics',
        columns: ['instance', 'path', 'ticks'],
        rows: {
          items: Array.from({ length: 10000 }, (_, i) => ({
            id: String(i),
            revision: r.revision,
            values: {
              ticks: 10000 + i,
              path: 'x'.repeat(44),
              instance: `cell_${i}`,
            },
          })),
        },
      })
      await s.click('rtl/uart.sv')
      await s.key('END')
      await s.key('RETURN')
      await s.waitFor('cell_0')
      const position = (label: string) => {
        const lines = s.screen().split('\n')
        const y = lines.findIndex((line) => line.includes(label))
        const line = lines[y]
        if (!line) throw Error(s.screen())
        return { y, x: Bun.stringWidth(line.slice(0, line.indexOf(label))) }
      }
      const header = position('instance')
      expect(position('cell_0').x).toBe(header.x)
      expect(s.screen()).not.toContain('ticks')
      for (let n = 0; n < 4; n++) await s.key('TAB')
      await s.key('END')
      expect(s.screen()).toContain('cell_9999')
      expect(position('instance')).toEqual(header)
      expect(position('cell_9999').x).toBe(header.x)
      expect(s.screen()).not.toContain('cell_0')
      for (let i = 0; i < 35; i++) await s.key('ARROW_RIGHT')
      expect(s.screen()).toContain('ticks')
      expect(position('ticks')).toEqual({ y: header.y, x: position('19999').x })
      await s.key('HOME')
      expect(s.screen()).toContain('10000')
    } finally {
      await s.close()
    }
  },
)
linux(
  'TOC shares Flow Tree hover and selection colors without breaking the footer',
  async () => {
    const s = await renderSpecification(24, 80)
    try {
      await s.waitFor('Baud rate')
      const lines = s.screen().split('\n')
      const footer = lines.findIndex((line) => line.includes('Request Changes'))
      expect(lines[footer - 1]).toMatch(/\u2500{45}/)
      function background(label: string) {
        const span = s
          .spans()
          .lines.slice(6)
          .flatMap((line) => line.spans)
          .find((span) => span.text.includes(label))
        if (!span) throw Error(label)
        return span.bg
      }
      expect(background('Frame format')).toEqual(background('Specification'))
      const idle = background('Baud rate')
      await s.hover(' chip')
      const hover = background(' chip')
      expect(hover).not.toEqual(idle)
      await s.hover('Baud rate')
      expect(background('Baud rate')).toEqual(hover)
      expect(background('Frame format')).toEqual(background('Specification'))
      expect(s.screen()).toContain('1/6')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Markdown TOC navigates headings, collapses groups and focuses the reader',
  async () => {
    const s = await renderGeneration(44, 140)
    try {
      // The joined declaration is visible before the resolved file controls.
      await s.waitFor('generate · rtl/uart_rx.sv')
      await s.waitFor('report · reports/report.md')
      await s.click('reports/report.md')
      await s.waitFor('Step Inspect › Outputs')
      await s.waitFor('8N1')
      expect(s.screen()).not.toContain('Frame serialization')
      await s.click('Generated modules')
      expect(s.screen()).toContain('Frame serialization')
      expect(s.screen()).not.toContain('8N1')
      await s.key('ARROW_LEFT')
      expect(s.screen()).toContain('8N1')
      await s.key('ARROW_LEFT')
      expect(s.screen()).not.toContain('Generated modules')
      await s.key('ARROW_RIGHT')
      await s.key('ARROW_DOWN')
      expect(s.screen()).toContain('Frame serialization')
      await s.key('RETURN')
      expect(s.screen()).toContain('Step Inspect \u203a Outputs')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Review navigation reveals a collapsed section and clears previous text feedback',
  async () => {
    const s = await renderSpecification(46, 140)
    try {
      await s.click('Control signals')
      expect(s.screen()).not.toContain('Transmit handshake')
      await s.click('Baud rate')
      await s.drag('Transmit and receive', '115200')
      await s.click(cod.chevron_right)
      await s.waitFor('3/6')
      expect(s.screen()).toContain('Transmit handshake')
      expect(s.screen()).toContain('Hold TX high')
      await s.click('Discuss')
      expect(s.screen()).toContain('Your feedback')
      expect(s.screen()).not.toContain('115200')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Specification supports review of a multi-page Markdown document',
  async () => {
    let ticketId = ''
    const s = await renderSpecification(45, 110, {
      prepare: async (client, stepRunId) => {
        const run = await client.execution.getStepRun(stepRunId)
        const { ref, outputs } = await client.review.getResult({ stepRunId })
        const { items } = await client.review.getReviewItems({ result: ref })
        for (const label of ['Baud rate', 'Transmit handshake']) {
          const item = items.find((entry) => entry.label === label)
          if (!item) throw Error(`Missing ${label} review item`)
          await client.review.confirmItem(item)
        }
        const first = items.find((entry) => entry.label === 'Frame format')
        const artifact = outputs[0]
        if (!first || !artifact) throw Error('Missing Specification evidence')
        const ticket = await client.tickets.createFeedback({
          context: { stepRunId, workId: run.workId, revision: run.revision },
          target: {
            kind: 'output',
            artifactId: artifact.artifactId,
            artifactRevision: artifact.revision,
            path: first.path,
            item: { itemId: first.itemId, itemRevision: first.itemRevision },
          },
          intent: 'discuss',
          content: 'Check the frame format',
        })
        ticketId = ticket.id
      },
    })
    try {
      await s.waitFor('Frame format')
      expect(s.screen()).toMatch(/Outputs .4./)
      expect(s.screen()).toContain(`${cod.circle} Frame format`)
      if (!s.screen().includes('Baud rate')) {
        await s.click('Frame format')
        await s.key('ARROW_RIGHT')
      }
      expect(s.screen()).toContain(`${cod.check} Baud rate`)
      await s.click('Frame format')
      expect(s.screen()).toContain('1/6')
      expect(ticketId).toBeTruthy()
      expect(s.screen()).toContain(ticketId)
      await s.click('Approve  ')
      await s.waitFor('3/6')
      expect(s.screen()).toContain('Hold TX high')
      await s.click('Pending only')
      await s.waitFor('1/3')
      expect(s.screen()).not.toContain('Baud rate')
      await s.click(cod.chevron_right)
      await s.waitFor('Invalid stop bit')
      expect(s.screen()).toContain('Invalid stop bit')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Outputs pages through sections and table rows in declared order',
  async () => {
    const document = await renderSpecification(62, 80)
    try {
      await document.waitFor('8 data bits, no')
      expect(document.screen()).toContain(`${cod.circle} Frame format`)
      expect(document.screen()).not.toContain('115200 baud')
      expect(document.screen()).not.toContain('Load more')
      await document.click('Baud rate')
      await document.waitFor('115200 baud')
      expect(document.screen()).not.toContain('8 data bits')
      await document.click('Reset')
      await document.waitFor('Hold TX high')
    } finally {
      await document.close()
    }
    const s = await renderGeneration(62, 80, { openOutputs: true })
    try {
      await s.click('rtl/uart.sv')
      await s.key('END')
      expect(s.screen()).toContain('reports/metrics.json')
      await s.key('RETURN')
      await s.waitFor('uart_tx')
      expect(s.screen()).toMatch(/module +inputs +outputs/)
      expect(s.screen()).toMatch(/uart_tx +1 +1/)
      expect(s.screen()).not.toContain('uart_rx')
      await s.click('Load more')
      await s.waitFor('uart_rx')
      expect(s.screen()).toMatch(/uart +2 +1/)
      expect(s.screen()).not.toContain('Load more')
      const rowBackground = () =>
        s
          .spans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.includes('uart_rx'))?.bg
      const initial = rowBackground()
      expect(initial).toBeDefined()
      await s.click('uart_rx')
      await s.frame()
      expect(s.screen()).toContain('3/3')
      expect(s.screen()).toMatch(new RegExp(`${cod.circle} +uart_rx +1 +1`))
      expect(rowBackground()).not.toEqual(initial)
      await act(async () => {
        await s.client.assistant.saveDraft('Unrelated draft')
      })
      await s.frame()
      expect(s.screen()).toContain('reports/metrics.json')
      expect(s.screen()).toMatch(/uart_rx +1 +1/)
      expect(s.screen()).not.toContain('Load more')
    } finally {
      await s.close()
    }
  },
)
linux('Single artifact dropdown omits the group label', async () => {
  const s = await renderSpecification(24)
  try {
    await s.click('spec.md')
    expect(s.screen().split('spec.md').length).toBe(3)
    expect(
      s
        .screen()
        .split('\n')
        .some((line) => line.split('│').some((cell) => cell.trim() === 'spec')),
    ).toBe(false)
  } finally {
    await s.close()
  }
})
linux(
  'Step Inspect keeps the header and tabs visible while scrolling at 80 columns',
  async () => {
    const s = await renderGeneration(24, 80)
    try {
      await s.key('RETURN')
      await s.waitFor('Step Inspect')
      await s.waitFor('Description')
      await s.key('END')

      await s.waitFor('Checks')
      expect(s.screen()).toContain('chip / RTL Generation')
      expect(s.screen()).toContain('Overview')
      expect(s.screen()).not.toContain('Description')
    } finally {
      await s.close()
    }
  },
)
function withClientEvents(client: ProjectClient) {
  const subscribers = new Set<(event: ClientEvent) => void>()
  const subscribe = client.subscribe
  client.subscribe = (listener) => {
    subscribers.add(listener)
    const unsubscribe = subscribe(listener)
    return () => {
      subscribers.delete(listener)
      unsubscribe()
    }
  }
  return (event: ClientEvent) => {
    for (const subscriber of subscribers) subscriber(event)
  }
}

const modelStep: StepModelState['stepId'] = 'rtl.spec draft'
const otherModelStep: StepModelState['stepId'] = 'rtl.generate'

async function stepModelFixture(web?: StepWebAccessState['status']) {
  const project = await openUartAuthoringProject()
  const { client } = project
  const snapshot = await client.getSnapshot()
  if (!snapshot.selectedFlow) throw Error('Expected a selected fixture flow')
  const resolved = await client.workflow.resolveFlow(
    snapshot.selectedFlow.flow.key,
  )
  const flow = {
    ...resolved,
    stages: resolved.stages.map((stage) => ({
      ...stage,
      steps: stage.steps.map((step) =>
        step.id === 'rtl.spec' || step.id === otherModelStep
          ? {
              ...step,
              id: step.id === 'rtl.spec' ? modelStep : step.id,
              internetAccess: web !== undefined && step.id === 'rtl.spec',
              tasks: [
                {
                  id: 'design',
                  type: 'llm' as const,
                  outputFormat: 'text' as const,
                  read: [],
                  write: [],
                  arguments: {},
                  assets: [],
                  skills: [],
                },
              ],
            }
          : step,
      ),
    })),
  }
  const execution: ExecutionState = {
    execution: {
      id: 'fixture-execution',
      flow: flow.key,
      mode: 'default',
      scope: { type: 'all' },
      status: 'paused',
      startedAt: '2026-01-01T00:00:00Z',
      finishedAt: null,
      progress: {
        total: 2,
        blocked: 0,
        completed: 0,
        failed: 0,
        paused: 1,
        pending: 1,
        running: 0,
        skipped: 0,
        waiting: 0,
      },
    },
    steps: {},
    delegation: [],
  }
  const data = {
    execution,
    access: 'manager' as ProjectSnapshot['access'],
    connection: 'connected' as ProjectClient['connectionState'],
    selection: {
      model: 'demo/original',
      variant: 'high',
    } as StepModelState['selection'],
    editable: true,
    catalogUnavailable: false,
    selectedFlow: snapshot.selectedFlow as ProjectSnapshot['selectedFlow'],
    historical: false,
    web,
  }
  const emit = withClientEvents(client)
  let revision = snapshot.revision
  const update = () =>
    emit({
      type: 'project.changed',
      areas: ['execution'],
      revision: ++revision,
    })
  const connections: ConnectionInfo[] = ['demo', 'lab'].map((id) => ({
    id,
    provider: 'openai',
    method: 'api_key',
    status: 'connected',
  }))
  const list = mock<typeof client.connections.list>(async () => {
    if (data.catalogUnavailable) throw Error('Catalog unavailable')
    return connections
  })
  const listModels = mock<typeof client.connections.listModels>(async (id) =>
    id === 'lab' ? ['lab/vendor/alternate'] : ['demo/original', 'demo/plain'],
  )
  const getStepModel = mock<typeof client.execution.getStepModel>(
    async (target) => ({
      ...target,
      capturedModel:
        target.stepId === modelStep ? 'demo/workflow' : 'demo/other',
      selection: target.stepId === modelStep ? data.selection : null,
      editable: data.editable && data.access === 'manager',
    }),
  )
  const getStepModelVariants = mock<
    typeof client.execution.getStepModelVariants
  >(async ({ model }) =>
    model === 'lab/vendor/alternate'
      ? ['deep']
      : model === 'demo/original'
        ? ['high']
        : [],
  )
  const setStepModel = mock<typeof client.execution.setStepModel>(
    async (request) => {
      data.selection = request.selection
      update()
    },
  )
  const getStepWebAccess = mock<typeof client.execution.getStepWebAccess>(
    async (target) => ({
      ...target,
      status: data.web ?? 'offline',
      editable:
        data.access === 'manager' &&
        !data.historical &&
        data.web === 'confirmation-required',
    }),
  )
  const decideStepWebAccess = mock<typeof client.execution.decideStepWebAccess>(
    async ({ decision }) => {
      data.web = decision === 'allow' ? 'allowed' : 'offline'
      update()
    },
  )
  const unexpected = mock(async () => {
    throw Error(
      'Selecting a STEP model must not control execution or Assistant',
    )
  })
  const fixture: ProjectClient = {
    ...client,
    get info() {
      return { ...client.info, access: data.access }
    },
    get connectionState() {
      return data.connection
    },
    getSnapshot: async () => ({
      ...snapshot,
      access: data.access,
      hasExecutionHistory: true,
      selectedFlow: data.selectedFlow,
      execution: data.historical ? null : structuredClone(data.execution),
    }),
    connections: {
      ...client.connections,
      list,
      listModels,
      retryRequest: unexpected,
    },
    assistant: {
      ...client.assistant,
      cachedModels: async () => [],
      setModel: unexpected,
      setReasoning: unexpected,
      newSession: unexpected,
    },
    execution: {
      ...client.execution,
      listExecutions: async () => ({ items: [data.execution.execution] }),
      getState: async () => structuredClone(data.execution),
      getResolvedFlow: async () => flow,
      listStepRuns: async () => ({ items: [] }),
      listActivities: async () => ({ items: [] }),
      getStepModel,
      getStepModelVariants,
      setStepModel,
      getStepWebAccess,
      decideStepWebAccess,
      execute: unexpected,
      resume: unexpected,
    },
  }
  return {
    client: fixture,
    data,
    emit,
    update,
    list,
    listModels,
    getStepModel,
    getStepModelVariants,
    setStepModel,
    getStepWebAccess,
    decideStepWebAccess,
    unexpected,
    [Symbol.asyncDispose]: () => project[Symbol.asyncDispose](),
  }
}

for (const [width, decision] of [
  [65, 'offline'],
  [115, 'allow'],
] as const) {
  const title = `STEP Internet consent chooses ${decision} at ${width} columns`
  linux(title, async () => {
    await using fixture = await stepModelFixture('confirmation-required')
    const s = await renderExecution(fixture.client, 40, width)
    try {
      await s.clickLeftmost('Specification')
      await s.waitFor('Confirmation required')
      await s.waitForEnabled('step-web-offline')
      await s.waitForEnabled('step-web-allow')
      const offline = s.control('step-web-offline')
      const allow = s.control('step-web-allow')
      expect(offline?.width).toBeGreaterThanOrEqual('Continue offline'.length)
      expect(allow?.width).toBeGreaterThanOrEqual('Allow for this STEP'.length)
      if (width === 65)
        expect(offline?.screenY).toBeLessThan(allow?.screenY ?? 0)
      else expect(offline?.screenY).toBe(allow?.screenY)
      await s.key('RETURN') // Flow Tree → Step Inspect, not a consent action.
      expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()
      await s.click('Log')
      await s.waitFor('Run history')
      await s.key('ESCAPE')
      await s.click('Overview')
      await s.waitForEnabled('step-web-offline')
      expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()
      if (decision === 'offline') {
        for (
          let i = 0;
          i < 4 && s.focusedControl()?.id !== 'step-web-offline';
          i++
        )
          await s.key('TAB')
        expect(s.focusedControl()?.id).toBe('step-web-offline')
        expect(s.screen().trimEnd().split('\n').at(-1)).toContain('Select')
        await s.key('RETURN')
      } else {
        await s.waitFor('provider after a rate limit')
        await s.clickControl('step-web-allow')
      }
      await s.waitFor(
        decision === 'offline' ? 'Offline for this execution' : 'Allowed',
      )
      expect(s.control('step-web-offline')).toBeUndefined()
      expect(s.control('step-web-allow')).toBeUndefined()
      expect(fixture.decideStepWebAccess.mock.calls).toEqual([
        [{ executionId: 'fixture-execution', stepId: modelStep, decision }],
      ])
      await act(async () => fixture.update()) // Resume/progress-style refresh.
      expect(s.control('step-web-allow')).toBeUndefined()
      expect(fixture.unexpected).not.toHaveBeenCalled()
    } finally {
      await s.close()
    }
  })
}

linux('STEP Internet consent is read-only in history', async () => {
  await using fixture = await stepModelFixture('confirmation-required')
  fixture.data.access = 'read_only'
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Confirmation required')
    expect(s.control('step-web-allow')).toBeUndefined()
    await s.key('RETURN')
    expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()

    await act(async () => {
      fixture.data.access = 'manager'
      fixture.data.historical = true
      fixture.data.execution.execution.status = 'completed'
      fixture.update()
    })
    await s.waitFor('Select a step to inspect.')
    await s.clickLeftmost('Specification')
    await s.waitFor('Confirmation required')
    expect(s.control('step-web-offline')).toBeUndefined()
    await s.clickLeftmost('RTL Generation')
    await s.waitFor('RTL Design / RTL Generation')
    expect(s.screen()).not.toContain('STEP Internet permission')
    expect(
      fixture.getStepWebAccess.mock.calls.every(
        ([target]) => target.stepId === modelStep,
      ),
    ).toBe(true)
    expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

linux('STEP Internet consent uses the reused run capture', async () => {
  await using fixture = await stepModelFixture('allowed')
  const run: StepRun = {
    id: 'reused-run',
    executionId: 'earlier-execution',
    stepId: modelStep,
    workId: 'earlier-work',
    worktree: '/fixture/work',
    status: 'completed',
    freshness: 'fresh',
    revision: 'earlier-revision',
    startedAt: '2026-01-01T00:00:00Z',
    finishedAt: '2026-01-01T00:00:01Z',
  }
  const captured = fixture.client.execution.getResolvedFlow
  fixture.client.execution.getResolvedFlow = async (id, options) => {
    const flow = await captured(id, options)
    if (id === run.executionId) return flow
    return {
      ...flow,
      stages: flow.stages.map((stage) => ({
        ...stage,
        steps: stage.steps.map((step) => ({ ...step, internetAccess: false })),
      })),
    }
  }
  const undeclaredRun = {
    ...run,
    id: 'undeclared-run',
    executionId: 'undeclared-execution',
  }
  fixture.client.execution.getStepRun = async (id) =>
    id === run.id ? run : undeclaredRun
  fixture.client.execution.listInvocations = async () => ({ items: [] })
  fixture.data.execution.steps[modelStep] = {
    status: 'completed',
    freshness: 'fresh',
    currentRunId: run.id,
    reused: true,
  }
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('STEP Internet permission · Allowed')
    expect(s.control('step-web-allow')).toBeUndefined()
    expect(s.control('step-web-offline')).toBeUndefined()
    expect(fixture.getStepWebAccess.mock.calls[0]?.[0]).toEqual({
      executionId: run.executionId,
      stepId: modelStep,
    })
    fixture.getStepWebAccess.mockImplementation(async (target) => ({
      ...target,
      status: 'confirmation-required',
      editable: true,
    }))
    await act(async () => fixture.update())
    await s.waitFor('Confirmation required')
    expect(s.control('step-web-allow')).toBeUndefined()
    expect(s.control('step-web-offline')).toBeUndefined()
    expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()

    await act(async () => {
      fixture.data.execution.steps[modelStep] = {
        status: 'completed',
        freshness: 'fresh',
        currentRunId: undeclaredRun.id,
        reused: true,
      }
      fixture.update()
    })
    await s.waitFor(undeclaredRun.id)
    await s.waitFor('STEP Internet permission', false)
    const reads = fixture.getStepWebAccess.mock.calls.length
    for (let i = 0; i < 2; i++) {
      await act(async () => fixture.update())
      await s.frame()
      expect(s.screen()).not.toContain('STEP Internet permission')
      expect(fixture.getStepWebAccess).toHaveBeenCalledTimes(reads)
    }
    expect(
      fixture.getStepWebAccess.mock.calls.every(
        ([target]) => target.executionId === run.executionId,
      ),
    ).toBe(true)
  } finally {
    await s.close()
  }
})

linux('STEP Internet consent ignores obsolete replies', async () => {
  await using fixture = await stepModelFixture('confirmation-required')
  const read = Promise.withResolvers<StepWebAccessState>()
  const write = Promise.withResolvers<void>()
  fixture.getStepWebAccess.mockImplementationOnce(() => read.promise)
  fixture.decideStepWebAccess.mockImplementationOnce(() => write.promise)
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Checking STEP Internet permission')
    const [target, options] = fixture.getStepWebAccess.mock.calls[0] ?? []
    if (!target) throw Error('Expected a consent read')
    await s.clickLeftmost('RTL Generation')
    expect(options?.signal?.aborted).toBe(true)
    await act(async () =>
      read.resolve({ ...target, status: 'allowed', editable: false }),
    )
    expect(s.screen()).not.toContain('STEP Internet permission')

    await s.clickLeftmost('Specification')
    await s.clickControl('step-web-offline')
    await s.waitFor('Saving Internet decision')
    expect(s.control('step-web-allow')?.focusable).toBe(false)
    await s.clickLeftmost('RTL Generation')
    await s.clickLeftmost('Specification')
    await s.waitFor('Checking STEP Internet permission')
    expect(s.control('step-web-allow')).toBeUndefined()
    await act(async () => write.reject(Error('Obsolete write failed')))
    await s.waitForEnabled('step-web-allow')
    expect(s.screen()).not.toContain('Unable to save the decision')
    expect(fixture.decideStepWebAccess).toHaveBeenCalledTimes(1)
    expect(fixture.unexpected).not.toHaveBeenCalled()
  } finally {
    read.resolve({
      executionId: 'fixture-execution',
      stepId: modelStep,
      status: 'allowed',
      editable: false,
    })
    write.resolve()
    await s.close()
  }
})

linux('STEP Internet consent reloads failed reads and conflicts', async () => {
  await using fixture = await stepModelFixture('confirmation-required')
  fixture.getStepWebAccess.mockImplementationOnce(async (target) => ({
    ...target,
    executionId: 'different-execution',
    status: 'confirmation-required',
    editable: true,
  }))
  fixture.decideStepWebAccess.mockImplementationOnce(async () => {
    fixture.data.web = 'allowed'
    throw new ApiError('CONFLICT', 'Changed elsewhere')
  })
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Unable to load STEP Internet permission.')
    expect(s.control('step-web-allow')).toBeUndefined()
    await s.clickControl('step-web-reload')
    await s.waitForEnabled('step-web-allow')

    await s.click('Overview')
    for (let i = 0; i < 4 && s.focusedControl()?.id !== 'step-web-offline'; i++)
      await s.key('TAB')
    const offline = s.control('step-web-offline')
    if (!offline) throw Error('Expected the offline choice')
    expect(s.focusedControl()).toBe(offline)
    const footer = () => s.screen().trimEnd().split('\n').at(-1)
    expect(footer()).toContain('Select')

    const beginRefresh = async () => {
      const refresh = Promise.withResolvers<StepWebAccessState>()
      fixture.getStepWebAccess.mockImplementationOnce(() => refresh.promise)
      await act(async () => fixture.update())
      await s.waitFor('Checking STEP Internet permission')
      return async () => {
        await act(async () =>
          refresh.resolve({
            executionId: 'fixture-execution',
            stepId: modelStep,
            status: 'confirmation-required',
            editable: true,
          }),
        )
        await s.waitFor('Checking STEP Internet permission', false)
      }
    }

    const finishRefresh = await beginRefresh()
    expect(s.focusedControl()).toBe(offline)
    expect(footer()).not.toContain('Select')
    await s.key('RETURN')
    await s.clickControl('step-web-offline')
    expect(fixture.decideStepWebAccess).not.toHaveBeenCalled()
    await finishRefresh()
    expect(s.focusedControl()).toBe(offline)
    expect(footer()).toContain('Select')

    const finishNextRefresh = await beginRefresh()
    await s.key('TAB')
    expect(s.focusedControl()?.id).toBe('step-web-allow')
    await s.key('TAB')
    const moved = s.focusedControl()
    expect(moved?.id).toBe('step-model-connections')
    await finishNextRefresh()
    expect(s.focusedControl()).toBe(moved)

    await s.clickControl('step-web-offline')
    await s.waitFor('The decision is no longer current.')
    await s.waitFor('Allowed')
    expect(s.control('step-web-offline')).toBeUndefined()
    expect(fixture.decideStepWebAccess).toHaveBeenCalledTimes(1)
    expect(fixture.unexpected).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

linux('STEP model picker edits one STEP', async () => {
  await using fixture = await stepModelFixture()
  const s = await renderExecution(fixture.client, 38, 65)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Override for this execution only')
    await s.waitFor('Connection: demo')
    await s.waitFor('Model: original')
    await s.waitFor('Reasoning: high')
    await s.waitForEnabled('step-model-connections')
    await s.key('RETURN') // Flow Tree → Step Inspect.
    await s.key('TAB')
    expect(s.focusedControl()?.id).toBe('step-model-connections')
    await s.key('RETURN')
    await s.waitFor('Search connections')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor('STEP models: lab')
    await s.waitFor('vendor/alternate')
    expect(s.screen()).not.toContain('demo/plain')
    expect(s.screen().trimEnd().split('\n').at(-1)).toContain(
      'Overview › Model',
    )
    expect(fixture.listModels.mock.calls.map(([id]) => id)).toEqual(['lab'])
    expect(fixture.setStepModel).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.waitFor('STEP models: lab', false)
    expect(s.focusedControl()?.id).toBe('step-model-connections')
    expect(s.screen().trimEnd().split('\n').at(-1)).not.toContain(
      'Overview › Model',
    )

    await s.clickControl('step-model-connections')
    await s.click('lab - OpenAI')
    await s.click('vendor/alternate')
    await s.waitFor('Connection: lab')
    await s.waitFor('Model: vendor/alternate')
    await s.waitFor('Reasoning: Default')
    expect(s.focusedControl()?.id).toBe('step-model-connections')
    const target = {
      executionId: 'fixture-execution',
      stepId: modelStep,
    } as const
    const selected = { model: 'lab/vendor/alternate', variant: null }
    expect(fixture.setStepModel.mock.calls).toEqual([
      [
        {
          ...target,
          selection: selected,
          expected: { model: 'demo/original', variant: 'high' },
        },
      ],
    ])
    await s.waitForEnabled('step-model-reasoning')
    await s.clickControl('step-model-reasoning')
    await s.waitFor('Search reasoning levels')
    await s.waitFor('deep')
    expect(s.screen()).not.toMatch(/^\s*│?\s*(?:\S )?high\s*│?\s*$/m)
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor('Reasoning: deep')
    const withReason = { ...selected, variant: 'deep' }
    expect(fixture.setStepModel.mock.calls[1]).toEqual([
      { ...target, selection: withReason, expected: selected },
    ])
    expect(
      fixture.getStepModelVariants.mock.calls.map(([request]) => request),
    ).toContainEqual({ ...target, model: 'lab/vendor/alternate' })
    await s.clickControl('step-model-reasoning')
    await s.click('Default')
    await s.waitFor('Reasoning: Default')
    expect(fixture.setStepModel.mock.calls[2]).toEqual([
      { ...target, selection: selected, expected: withReason },
    ])

    fixture.data.catalogUnavailable = true
    await s.clickControl('step-model-all')
    await s.waitFor('Unable to load connections.')
    await s.key('ESCAPE')
    await s.clickControl('step-model-reset')
    await s.waitFor('Captured workflow model')
    await s.waitFor('Model: workflow')
    await s.waitFor('Checking reasoning levels…', false)
    expect(s.control('step-model-reasoning')?.focusable).toBe(false)
    expect(s.control('step-model-reset')).toBeUndefined()
    expect(s.focusedControl()?.id).toBe('step-model-all')
    expect(fixture.setStepModel.mock.calls.slice(3)).toEqual([
      [{ ...target, selection: null, expected: selected }],
    ])
    expect(fixture.unexpected).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

linux('STEP model keeps focus during refresh', async () => {
  await using fixture = await stepModelFixture()
  const s = await renderExecution(fixture.client, 38, 100)
  const first = Promise.withResolvers<StepModelState>()
  const second = Promise.withResolvers<StepModelState>()
  const unchanged = await fixture.client.execution.getStepModel({
    executionId: 'fixture-execution',
    stepId: modelStep,
  })
  try {
    await s.clickLeftmost('Specification')
    await s.waitForEnabled('step-model-reasoning')
    await s.key('RETURN')
    await s.key('TAB')
    await s.key('TAB')
    const model = s.focusedControl()
    expect(model?.id).toBe('step-model-all')

    fixture.getStepModel.mockImplementationOnce(() => first.promise)
    await act(async () => fixture.update())
    await s.waitFor('Refreshing STEP model…')
    expect(s.focusedControl()).toBe(model)
    await s.key('RETURN')
    expect(s.focusedControl()).toBe(model)
    expect(s.screen()).not.toContain('Search models')
    expect(fixture.list).not.toHaveBeenCalled()
    expect(fixture.setStepModel).not.toHaveBeenCalled()

    await act(async () => first.resolve(unchanged))
    await s.waitFor('Refreshing STEP model…', false)
    expect(s.focusedControl()).toBe(model)
    await s.key('RETURN')
    await s.waitFor('Search models')
    await s.key('ESCAPE')
    expect(s.focusedControl()).toBe(model)

    fixture.getStepModel.mockImplementationOnce(() => second.promise)
    await act(async () => fixture.update())
    await s.waitFor('Refreshing STEP model…')
    await s.key('TAB')
    expect(s.focusedControl()?.id).toBe('step-model-reasoning')
    await s.key('TAB')
    const reset = s.focusedControl()
    expect(reset?.id).toBe('step-model-reset')
    await s.key('RETURN')
    expect(fixture.setStepModel).not.toHaveBeenCalled()
    await act(async () => second.resolve(unchanged))
    await s.waitFor('Refreshing STEP model…', false)
    expect(s.focusedControl()).toBe(reset)
    await s.key('RETURN')
    await s.waitFor('Captured workflow model')
    expect(fixture.setStepModel).toHaveBeenCalledTimes(1)
  } finally {
    first.resolve(unchanged)
    second.resolve(unchanged)
    await s.close()
  }
})

for (const width of [65, 115]) {
  linux(`STEP model search hints at ${width} columns`, async () => {
    await using fixture = await stepModelFixture()
    const s = await renderExecution(fixture.client, 38, width)
    const status = () => s.screen().trimEnd().split('\n').at(-1) ?? ''
    try {
      await s.clickLeftmost('Specification')
      for (const [id, label, search, empty] of [
        [
          'connections',
          'Connection',
          'Search connections',
          'No matching connections.',
        ],
        ['all', 'Model', 'Search models', 'No matching models.'],
        [
          'reasoning',
          'Reasoning',
          'Search reasoning levels',
          'No matching reasoning levels.',
        ],
      ] as const) {
        await s.clickControl(`step-model-${id}`)
        await s.waitFor(search)
        await s.waitFor(() => status().includes('Item'))
        if (width > 65) expect(status()).toContain('Select')
        for (const key of 'zzz') await s.key(key)
        await s.waitFor(empty)
        expect(status()).toContain(label)
        expect(status()).toContain('Close')
        expect(status()).not.toMatch(/\b(Item|Select)\b/)
        await s.key('RETURN')
        expect(s.screen()).toContain(empty)
        expect(fixture.setStepModel).not.toHaveBeenCalled()
        for (const _ of 'zzz') await s.key('BACKSPACE')
        await s.waitFor(() => status().includes('Item'))
        if (width > 65) expect(status()).toContain('Select')
        await s.key('ESCAPE')
        await s.waitFor(search, false)
        expect(status()).not.toContain('Overview ›')
        expect(s.focusedControl()?.id).toBe(`step-model-${id}`)
      }
    } finally {
      await s.close()
    }
  })
}

linux('STEP model read-only views', async () => {
  await using fixture = await stepModelFixture()
  fixture.data.access = 'read_only'
  const s = await renderExecution(fixture.client, 36, 110)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Reasoning: high')
    await s.waitFor('Read only')
    expect(s.control('step-model-all')).toBeUndefined()
    expect(s.control('step-model-reset')).toBeUndefined()

    await act(async () => {
      fixture.data.access = 'manager'
      fixture.data.editable = false
      fixture.data.historical = true
      fixture.data.selection = { model: 'demo/historical', variant: null }
      fixture.data.execution.execution.status = 'completed'
      fixture.update()
    })
    await s.waitFor('Select a step to inspect.')
    await s.clickLeftmost('Specification')
    await s.waitFor('Model: historical')
    await s.waitFor('Read only')
    await s.click('Model: historical')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Search models')
    expect(s.control('step-model-reasoning')).toBeUndefined()
    await s.clickLeftmost('Lint')
    await s.waitFor('Verification / Lint')
    expect(s.screen()).not.toContain('STEP model')
    expect(fixture.getStepModelVariants).not.toHaveBeenCalled()
    expect(fixture.list).not.toHaveBeenCalled()
    expect(fixture.setStepModel).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

linux('STEP model ignores stale replies and writes', async () => {
  await using fixture = await stepModelFixture()
  const firstRead = Promise.withResolvers<StepModelState>()
  let delayed = true
  fixture.getStepModel.mockImplementation(async (target) => {
    if (delayed && target.stepId === modelStep) return firstRead.promise
    return {
      ...target,
      capturedModel: 'demo/workflow',
      selection: fixture.data.selection,
      editable: true,
    }
  })
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.waitFor('Loading step model selection')
    expect(s.control('step-model-all')).toBeUndefined()
    const read = fixture.getStepModel.mock.calls[0]
    expect(read?.[0]).toEqual({
      executionId: 'fixture-execution',
      stepId: modelStep,
    })
    await s.clickLeftmost('RTL Generation')
    await s.waitFor('Reasoning: high')
    expect(read?.[1]?.signal?.aborted).toBe(true)
    await act(async () => {
      firstRead.resolve({
        executionId: 'fixture-execution',
        stepId: modelStep,
        capturedModel: 'obsolete/first',
        selection: null,
        editable: true,
      })
    })
    expect(s.screen()).not.toContain('obsolete')

    fixture.setStepModel.mockImplementationOnce(async () => {
      fixture.data.selection = { model: 'demo/conflicting', variant: null }
      throw new ApiError('CONFLICT', 'Changed elsewhere')
    })
    await s.clickControl('step-model-reset')
    await s.waitFor('Step model selection changed.')
    await s.waitFor('Model: conflicting')
    expect(fixture.setStepModel.mock.calls).toEqual([
      [
        {
          executionId: 'fixture-execution',
          stepId: otherModelStep,
          selection: null,
          expected: { model: 'demo/original', variant: 'high' },
        },
      ],
    ])
    expect(fixture.unexpected).not.toHaveBeenCalled()

    const variants = Promise.withResolvers<string[]>()
    fixture.getStepModelVariants.mockImplementationOnce(() => variants.promise)
    await act(async () => {
      delayed = false
      fixture.data.execution.execution.id = 'replacement-execution'
      fixture.update()
    })
    await s.waitFor('Select a step to inspect.')
    await s.clickLeftmost('Specification')
    await s.waitFor('Model: conflicting')
    await s.waitFor('Checking reasoning levels')
    const variantRead = fixture.getStepModelVariants.mock.calls.at(-1)
    expect(variantRead?.[0]).toEqual({
      executionId: 'replacement-execution',
      stepId: modelStep,
      model: 'demo/conflicting',
    })
    await act(async () => {
      fixture.data.connection = 'reconnecting'
      fixture.emit({ type: 'connection.changed', state: 'reconnecting' })
      variants.resolve(['late-level'])
    })
    await s.waitFor(/Step model selection unavailable while\s+disconnected\./)
    expect(variantRead?.[1]?.signal?.aborted).toBe(true)
    expect(s.control('step-model-all')?.focusable).toBe(false)
    expect(s.control('step-model-reset')?.focusable).toBe(false)
    expect(s.screen()).not.toContain('late-level')
    expect(fixture.setStepModel).toHaveBeenCalledTimes(1)
    fixture.getStepModel.mockRejectedValueOnce(Error('Read failed'))
    await act(async () => {
      fixture.data.connection = 'connected'
      fixture.emit({ type: 'connection.changed', state: 'connected' })
    })
    await s.waitFor('Unable to load step model selection.')
    expect(s.control('step-model-all')?.focusable).toBe(false)
    await s.click('Reload STEP model')
    await s.waitForEnabled('step-model-all')
    expect(s.screen()).toContain('Model: conflicting')
  } finally {
    await s.close()
  }
})

linux('STEP model picker expires on scope changes', async () => {
  await using fixture = await stepModelFixture()
  const catalog = Promise.withResolvers<string[]>()
  const write = Promise.withResolvers<void>()
  fixture.listModels.mockImplementation(() => catalog.promise)
  fixture.setStepModel.mockImplementationOnce(() => write.promise)
  const s = await renderExecution(fixture.client, 40, 115)
  try {
    await s.clickLeftmost('Specification')
    await s.clickControl('step-model-all')
    await s.waitFor('Refreshing lab…')
    expect(s.screen().trimEnd().split('\n').at(-1)).not.toMatch(
      /\b(Item|Select)\b/,
    )
    const selectedFlow = fixture.data.selectedFlow
    await act(async () => {
      fixture.data.selectedFlow = null
      fixture.emit({
        type: 'project.changed',
        areas: ['workflow'],
        revision: 1,
      })
    })
    await s.waitFor('No flow selected.')
    await s.waitFor('Search models', false)
    expect(
      fixture.listModels.mock.calls.map(
        ([, options]) => options?.signal?.aborted,
      ),
    ).toEqual([true, true])
    await act(async () => {
      catalog.resolve(['lab/late'])
      fixture.data.selectedFlow = selectedFlow
      fixture.emit({
        type: 'project.changed',
        areas: ['workflow'],
        revision: 2,
      })
    })
    await s.clickLeftmost('Specification')
    await s.waitFor('Model: original')
    expect(s.screen()).not.toContain('lab/late')
    expect(fixture.setStepModel).not.toHaveBeenCalled()

    await s.clickControl('step-model-reset')
    await s.waitFor('Saving STEP model')
    await s.clickLeftmost('RTL Generation')
    await s.waitFor('Model: other')
    await act(async () => write.reject(Error('Obsolete write failed')))
    expect(s.screen()).not.toContain('Obsolete write failed')
    expect(s.screen()).toContain('Model: other')
    expect(fixture.setStepModel.mock.calls).toEqual([
      [
        {
          executionId: 'fixture-execution',
          stepId: modelStep,
          selection: null,
          expected: { model: 'demo/original', variant: 'high' },
        },
      ],
    ])
  } finally {
    catalog.resolve([])
    write.resolve()
    await s.close()
  }
})

linux(
  'Approve All requires a fresh decision when the review scope changes',
  async () => {
    let emit!: ReturnType<typeof withClientEvents>
    const s = await renderSpecification(48, 120, {
      prepare: async (client) => {
        emit = withClientEvents(client)
      },
    })
    try {
      await s.waitFor('1/6')
      const getResult = s.client.review.getResult
      const getItems = s.client.review.getReviewItems
      const original = await getResult({ stepRunId: s.run.id })
      const refreshed = (revision: string, remaining: number): StepResult => ({
        ...original,
        ref: { ...original.ref, revision },
        review: { ...original.review, remaining },
      })
      const read = Promise.withResolvers<StepResult>()
      let result: StepResult | Promise<StepResult> = read.promise
      let unavailable = false
      s.client.review.getResult = async () => {
        if (unavailable) throw Error('Review read failed')
        return result
      }
      s.client.review.getReviewItems = async (request) => {
        const page = await getItems({ ...request, result: original.ref })
        return {
          ...page,
          items: page.items.map((item) => ({
            ...item,
            result: request.result,
          })),
        }
      }
      const requests: ResultRef[] = []
      const approval = Promise.withResolvers<StepResult>()
      s.client.review.confirmAll = (ref) => {
        requests.push(ref)
        return approval.promise
      }
      let { revision } = await s.client.getSnapshot()
      const notify = (area: 'review' | 'artifacts' = 'review') =>
        act(async () => {
          revision++
          emit({ type: 'project.changed', areas: [area], revision })
        })

      await s.click('Approve All', true)
      await s.waitFor('Approve all 6 pending items')
      await notify('artifacts')
      await s.waitFor('Refreshing review scope')
      await s.click('Approve items')
      expect(requests).toEqual([])
      result = refreshed('review-b', 6)
      await notify()
      await s.waitFor('Now 6 pending items')
      await s.waitFor('review-b')
      await act(async () => {
        read.reject(new ApiError('NOT_FOUND', 'Old inspection result missing.'))
      })
      await s.frame()
      expect(s.screen()).toContain('review-b')
      await s.click('Approve items')
      expect(requests).toEqual([])
      await s.key('ESCAPE')
      await s.waitFor('Approve items', false)

      await s.click('Approve All', true)
      await s.waitFor('Approve all 6 pending items')
      await s.waitFor('review-b')
      result = refreshed('review-b', 5)
      await notify()
      await s.waitFor('Now 5 pending items')
      await s.click('Approve items')
      expect(requests).toEqual([])
      await s.click('Cancel')

      await s.click('Approve All', true)
      await s.waitFor('Approve all 5 pending items')
      await s.waitFor('review-b')
      await s.click('Approve items')
      expect(requests).toEqual([{ stepRunId: s.run.id, revision: 'review-b' }])
      await s.click('Pending only')
      const movedFocus = s.focusedControl()
      expect(movedFocus).not.toBeNull()
      expect(s.screen()).toContain('Step Inspect › Pending only')

      result = refreshed('review-c', 4)
      await notify()
      await s.waitFor(/Outputs .4./)
      result = refreshed('review-c', 3)
      await act(async () => {
        approval.resolve(refreshed('review-b', 0))
      })
      await s.waitFor(/Outputs .3./)
      expect(s.focusedControl()).toBe(movedFocus)
      expect(s.screen()).toContain('Step Inspect › Pending only')
      await s.click('Approve All', true)
      await s.waitFor('Approve all 3 pending items')
      await s.waitFor('review-c')
      result = refreshed('review-c', 0)
      await notify()
      await s.waitFor('Now 0 pending items')
      expect(s.control('approve-all')).toBeUndefined()
      await s.click('Cancel')
      await s.waitFor('Step Inspect › Outputs')
      expect(s.screen()).not.toContain('Step Inspect › Approve All')

      result = refreshed('review-c', 3)
      await notify()
      await s.waitForEnabled('approve-all')
      await s.click('Approve All', true)
      await s.waitFor('Approve all 3 pending items')
      unavailable = true
      await notify()
      await s.waitFor('Review scope unavailable.')
      await s.click('Approve items')
      await s.click('Cancel')
      await s.waitFor('Step Inspect › Outputs')
      expect(s.screen()).not.toContain('Step Inspect › Approve All')
      expect(requests).toHaveLength(1)
      expect((await s.client.execution.getStepRun(s.run.id)).status).toBe(
        'waiting',
      )
    } finally {
      await s.close()
    }
  },
)

linux(
  'Unrelated updates preserve the open output, scroll and focus until its revision changes',
  async () => {
    let emit!: ReturnType<typeof withClientEvents>
    const s = await renderGeneration(24, 110, {
      prepare: async (client) => {
        emit = withClientEvents(client)
      },
    })
    try {
      const reads: string[] = []
      const getResult = s.client.review.getResult
      let revision = ''
      let resultReads = 0
      s.client.review.getResult = async (request) => {
        resultReads++
        const result = await getResult(request)
        if (revision)
          for (const output of result.outputs)
            if (output.artifactId === 'generate') output.revision = revision
        return result
      }
      const getRevision = s.client.artifacts.getRevision
      let original = ''
      s.client.artifacts.getRevision = async (request) => {
        if (request.artifactId !== 'generate') return getRevision(request)
        if (!original) original = request.revision
        const data = await getRevision({ ...request, revision: original })
        return { ...data, revision: request.revision }
      }
      s.client.artifacts.getFileContent = async (request) => {
        reads.push(request.revision)
        return {
          encoding: 'utf8',
          content: Array.from(
            { length: 80 },
            (_, i) => `line ${i} at ${request.revision}`,
          ).join('\n'),
        }
      }
      await s.click('Outputs')
      await s.waitFor('line 0 at')
      expect(reads).toEqual([original])
      const before = resultReads
      await s.click('line 0 at')
      await s.key('END')
      expect(s.screen()).toContain('80  line 79 at')
      expect(s.screen()).not.toContain('line 0 at')
      await act(async () => {
        await s.client.assistant.saveDraft('Unrelated draft')
      })
      await s.frame()
      expect(resultReads).toBe(before)
      expect(reads).toEqual([original])
      expect(s.screen()).toContain('line 79 at')
      await s.key('HOME')
      expect(s.screen()).toContain('line 0 at')
      await act(async () => {
        emit({ type: 'connection.changed', state: 'connected' })
      })
      await act(async () => {
        await until(() => resultReads > before)
      })
      await s.frame()
      expect(resultReads).toBeGreaterThan(before)
      expect(reads).toEqual([original])
      revision = 'new-revision'
      await act(async () => {
        emit({ type: 'connection.changed', state: 'connected' })
      })
      await s.waitFor('line 0 at new-revision')
      expect(reads).toEqual([original, revision])
      expect(s.screen()).toContain('line 0 at new-revision')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Before execution the flow is browsable without worktree groups',
  async () => {
    await using project = await openTestProject()
    const { workflow } = project.client
    await seedAuthoringFlow(workflow)
    const source = { kind: 'project' } as const
    await workflow.selectFlow({ id: 'uart', source })
    const step = { kind: 'step', id: 'spec', source } as const
    const doc = await workflow.getDefinition(step)
    await workflow.saveDefinition({
      key: step,
      revision: doc.revision,
      content: doc.content.replace(
        'description:',
        'display_name: Specification\ndescription:',
      ),
    })
    const s = await renderExecution(project.client)
    try {
      await s.waitFor('Specification')
      await s.click('Specification')
      expect(s.screen()).toContain('Pending')
      await s.key('g')
      expect(s.screen()).toContain('By Flow')
      expect(s.screen()).not.toContain('By Worktree')
      expect(s.screen()).not.toContain(cod.question)
    } finally {
      await s.close()
    }
  },
)
linux(
  'A short panel scrolls the focused row into view and supports mouse grouping',
  async () => {
    await using project = await openUartAuthoringProject(true)
    const s = await renderExecution(project.client, 14)
    try {
      await s.waitFor('Specification')
      const runId = (await s.client.getSnapshot()).execution?.steps['rtl.spec']
        ?.currentRunId
      if (!runId) throw Error('Missing Specification run')
      const run = await s.client.execution.getStepRun(runId)
      expect(s.screen()).not.toContain('Timing Analysis')
      await s.click('Specification')
      await s.key('END')
      expect(s.screen()).toContain('Timing Analysis')
      expect(s.screen()).not.toContain('Specification')
      await s.key('HOME')
      expect(s.screen()).toContain('Specification')
      await s.click('By Flow')
      await s.click('By Worktree')
      await s.waitFor(run.workId.slice(0, 8))
      expect(s.screen()).toContain('By Worktree')
    } finally {
      await s.close()
    }
  },
)
linux(
  'Worktree grouping distinguishes runs, freshness and Assistant context',
  async () => {
    await using project = await openUartRepairProject()
    const { original, replacement } = project
    const { ref } = await project.client.review.getResult({
      stepRunId: original.id,
    })
    expect(ref.stepRunId).toBe(original.id)
    expect(ref.revision).not.toBe(original.revision)
    const s = await renderExecution(project.client, 46, 170)
    try {
      await s.click('Specification')
      await s.waitFor(replacement.workId.slice(0, 8))
      await s.key('g')
      expect(s.screen()).toContain('By Worktree')
      await s.waitFor(original.workId)
      await s.waitFor(replacement.workId.slice(0, 8))
      await s.click(`${cod.check} Specification`)
      await s.waitFor(original.workId.slice(0, 8))
      await s.waitFor(`Completed · ${original.freshness}`)
      await s.waitFor('Approved')

      const draft = 'Inspect the original'
      const request = `${draft} run`
      const session = await s.client.assistant.getSession()
      await s.client.assistant.saveDraft(draft, session.id)
      const focusedText = () => {
        const editor = s.focusedControl()
        return editor?.id === 'assistant-prompt' && 'plainText' in editor
          ? editor.plainText
          : undefined
      }
      await s.key('F7')
      await s.waitFor('Assistant › Prompt')
      await s.waitFor(draft)
      expect(focusedText()).toBe(draft)
      await s.key('END')
      await s.type(' run')
      expect(focusedText()).toBe(request)
      await s.key('RETURN')
      await s.waitFor('Fixture reply.')
      await s.waitFor(request)
      const { items } = await s.client.assistant.listMessages(session.id)
      const user = items.find((message) => message.role === 'user')
      expect(user).toMatchObject({ sessionId: session.id, text: request })
      expect(user?.context).toEqual({
        workbench: 'execution',
        executionId: original.executionId,
        stepRunId: original.id,
        revision: ref.revision,
      })
    } finally {
      await s.close()
    }
  },
)

linux(
  'Frame format expands its UART waveform without changing review selection',
  async () => {
    const s = await renderSpecification(45)
    try {
      await s.waitFor('baud_clk')
      await s.click(cod.screen_full)
      await s.frame()
      expect(s.screen()).toContain('Waveform')
      expect(s.screen()).toContain('0xA5')
      await s.key('ESCAPE')
      await s.frame()
      expect(s.screen()).toContain('1/6')
      expect(s.screen()).toContain(cod.screen_full)
    } finally {
      await s.close()
    }
  },
)

test('WaveDrom preserves surrounding Markdown and falls back for unsupported timing', () => {
  const blocks = markdownBlocks(
    "Before\n\n```wavedrom\n{signal:[{name:'clk',wave:'p.',period:2}]}\n```\n\nAfter",
    themes.dark,
  )
  const text = blocks
    .map((block) =>
      'text' in block
        ? block.text.chunks.map((chunk) => chunk.text).join('')
        : '',
    )
    .join('')
  expect(text).toMatch(/Before.*After/s)
  expect(blocks[1]).toMatchObject({
    diagram: {
      kind: 'failure',
      source: expect.stringContaining('period:2'),
      contribute: true,
    },
  })
})

test('Markdown renders Mermaid and keeps failed routes as complete source', () => {
  const source =
    'block\ncolumns 6\nA B C D E F G H I J K L\nA --> L\nB --> K\nC --> J\nD --> I\nE --> H\nF --> G'
  const blocks = markdownBlocks(
    '~~~mermaid\nflowchart LR\n A[Host] --> B[UART]\n~~~\n\n~~~mermaid\n' +
      source +
      '\n~~~\n\nAfter',
    themes.dark,
  )
  expect(blocks[0]).toMatchObject({
    diagram: { kind: 'mermaid', art: expect.stringContaining('UART') },
  })
  expect(blocks[1]).toMatchObject({
    diagram: {
      kind: 'failure',
      source,
      diagnostic: expect.stringContaining('No clear path'),
      contribute: true,
    },
  })
  expect(blocks[2]).toHaveProperty('text')
})

linux(
  'Outputs shows the contribution placeholder and expands a Mermaid block',
  async () => {
    const s = await renderSpecification(52, 150)
    try {
      await s.click('Baud rate')
      await s.waitFor('sample_clk')
      expect(s.screen()).toContain('Contribute example')
      await s.click('Contribute example')
      expect(s.screen()).toContain('Unsupported signal options')
      await s.click('Reset')
      await s.frame()
      await s.click(cod.screen_full)
      await s.frame()
      expect(s.screen()).toContain('Mermaid')
      expect(s.screen()).toContain('▶ TX')
      await s.key('ESCAPE')
      await s.frame()
      expect(s.screen()).toContain('Hold TX high')
    } finally {
      await s.close()
    }
  },
)

linux(
  'Execution commands pause and resume the same execution from the palette',
  async () => {
    await using project = await openLiveToolProject()
    const s = await renderExecution(project.c)
    try {
      const initial = (await s.client.getSnapshot()).execution?.execution
      const fraction = `${initial?.progress.completed}/${initial?.progress.total}`
      await s.waitFor(`Running ${fraction}`)
      await s.key('p', true)
      await s.click('Pause')
      await s.waitFor(`Paused ${fraction}`)
      expect((await s.client.getSnapshot()).execution?.execution.status).toBe(
        'paused',
      )
      await s.key('p', true)
      await s.type('resume')
      await s.click('Resume')
      await s.waitFor(`Running ${fraction}`)
      expect((await s.client.getSnapshot()).execution?.execution).toMatchObject(
        {
          id: initial?.id,
          status: 'running',
        },
      )
    } finally {
      await s.close()
    }
  },
)
linux(
  'Execution hides Resume when the effective default model changes while paused',
  async () => {
    let modelRequests = 0
    const project = await setup(
      '/bin/sleep 60',
      '    cwd: .\n',
      `${definition(`gate: manual
tasks:
  - prepare: {type: tool, tool: lint}
  - assess: {type: llm, output_format: text}`)}<!-- assess -->
Assess the fixture.
<!-- /assess -->
`,
      false,
      '',
      async () => {
        modelRequests++
        throw Error('The preparation task must not reach model dispatch.')
      },
    )
    try {
      const { c } = project
      await c.settings.apply({
        layer: 'user',
        revision: (await c.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['llm', 'connections', 'demo'],
            value: { provider: 'openai', models: { first: {}, second: {} } },
          },
          { op: 'set', path: ['llm', 'model'], value: 'demo/first' },
        ],
      })
      expect(
        (await c.workflow.resolveFlow(chipFlow)).stages[0]?.steps[0]?.model,
      ).toBeNull()
      await project.trust()
      const executionId = await project.start()
      await until(() => project.state.tools.live().length === 1)
      await c.execution.pause(executionId)
      expect((await c.execution.getState(executionId)).execution).toMatchObject(
        {
          id: executionId,
          status: 'paused',
        },
      )
      const s = await renderExecution(c, 36, 140)
      try {
        await s.waitFor('Paused 0/1')
        await s.key('p', true)
        await s.type('resume')
        await s.waitFor('Resume')
        await s.key('ESCAPE')

        await act(async () => {
          await c.settings.apply({
            layer: 'user',
            revision: (await c.settings.get('user')).revision,
            edits: [
              { op: 'set', path: ['llm', 'model'], value: 'demo/second' },
            ],
          })
        })
        const reason = 'Settings changed: llm.model'
        await s.waitFor(`Stale - ${reason}`)
        expect((await c.getSnapshot()).execution?.execution).toMatchObject({
          id: executionId,
          status: 'stale',
          reason,
        })
        await s.key('p', true)
        await s.type('resume')
        await s.waitFor('No matching commands')
        expect(s.screen()).not.toContain('Resume')
        expect(modelRequests).toBe(0)
      } finally {
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
)

const uartSteps = [
  'rtl.spec',
  'rtl.generate',
  'dv.lint',
  'dv.sim',
  'dv.formal',
  'impl.synth',
  'impl.timing',
] as const

function selectiveFixture(client: ProjectClient) {
  let saved: ExecutionSelection | null = null
  let sequence = 0
  const preview = (request: ExecuteRequest): ExecutionPreview => {
    const scope = request.scope
    if (scope?.type !== 'selected') throw Error('Expected explicit selection')
    return {
      id: `plan-${++sequence}`,
      flow: request.flow,
      scope,
      mode: request.mode ?? 'default',
      force: !!request.force,
      blockers: [],
      steps: scope.stepIds.map((stepId) => ({
        stepId,
        action: 'run',
        gate: 'manual',
        approval: false,
        questions: false,
      })),
      selection: uartSteps.map((stepId) => ({
        stepId,
        action: scope.stepIds.includes(stepId) ? 'run' : 'skipped',
        artifacts: [],
      })),
    }
  }
  client.execution.getSelection = async () => saved
  client.execution.saveSelection = async (selection) => {
    saved = selection
  }
  client.execution.preview = async (request) => preview(request)
  return { preview, saved: () => saved }
}

linux(
  'Selective execution ranges, stage tri-state and keyboard checkboxes edit exact choices',
  async () => {
    const s = await renderStaleUart(46, 96)
    try {
      const fixture = selectiveFixture(s.client)
      const previews = spyOn(s.client.execution, 'preview')
      await s.waitFor('Stale')
      await s.key('p', true)
      expect(s.screen()).not.toContain('Resume')
      await s.click('Execute')
      await s.waitFor('From  All')
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toMatch(/Specification +.*Run +.*Manual/)
      expect(s.screen()).toContain('To  All')
      expect(s.screen()).toContain('Force rerun')
      await s.clickControl('execute-stage-details:rtl')
      await s.waitFor(/Specification +.*Run/, false)
      await s.key('RETURN')
      await s.waitFor(/Specification +.*Run/)
      await s.clickControl('execute-step:rtl.spec')
      await s.waitFor('Run 6 · Reuse 0 · Skipped 1 · Blocked 0')
      expect(s.screen()).toMatch(new RegExp(`${fa.minus} +RTL Design`))
      await s.key(' ')
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toMatch(new RegExp(`${fa.check} +RTL Design`))
      await s.clickControl('execute-stage:rtl')
      await s.waitFor('Run 5 · Reuse 0 · Skipped 2 · Blocked 0')
      expect(fixture.saved()?.stepIds).toEqual(uartSteps.slice(2))
      async function choose(label: string, id: string) {
        const triggerY = s
          .screen()
          .split('\n')
          .findIndex((line) => line.includes(label))
        await s.click(label)
        if (s.focusedControl()?.screenY === triggerY) await s.key('ARROW_DOWN')
        await s.waitFor(() => s.focusedControl()?.screenY !== triggerY)
        const index = [
          'All',
          'Specification',
          'RTL Generation',
          'Lint',
          'Simulation',
          'Formal Verification',
          'Synthesis',
          'Timing Analysis',
        ].indexOf(id)
        expect(index).toBeGreaterThanOrEqual(0)
        await s.key('HOME')
        for (let i = 0; i < index; i++) await s.key('ARROW_DOWN')
        await s.key('RETURN')
        await s.waitFor(`${label.split('  ')[0]}  ${id}`)
        await s.waitFor('Loading preview...', false)
      }
      await choose('From  All', 'Formal Verification')
      await choose('To  All', 'RTL Generation')
      await s.waitFor('From follows To')
      expect(s.control('execute-confirm')?.focusable).toBe(false)
      await choose('From  Formal Verification', 'All')
      await choose('To  RTL Generation', 'All')
      await choose('From  All', 'Lint')
      await s.waitFor('Run 5 · Reuse 0 · Skipped 2 · Blocked 0')
      await choose('To  All', 'Lint')
      await s.waitFor('Run 1 · Reuse 0 · Skipped 6 · Blocked 0')
      expect(fixture.saved()?.stepIds).toEqual(['dv.lint'])
      await s.click('Force')
      expect(previews.mock.lastCall?.[0]).toMatchObject({
        force: true,
        scope: { type: 'selected', stepIds: ['dv.lint'] },
      })
      await s.clickControl('execute-deselect-all')
      await s.waitFor('Nothing can run or be reused.')
      expect(fixture.saved()?.stepIds).toEqual([])
      await s.key('ESCAPE')
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor('Run 0 · Reuse 0 · Skipped 7 · Blocked 0')
      expect(s.control('execute-confirm')?.focusable).toBe(false)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Execution commands respect cancellation and reject a replaced pause',
  async () => {
    await using project = await openLiveToolProject()
    const execute = spyOn(project.c.execution, 'execute')
    const s = await renderExecution(project.c, 30)
    const title = 'Execute — chip · Default'
    const warning =
      'This replaces the paused execution. Its history is preserved.'
    async function openPausedPreview() {
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor(title)
      await s.waitFor(warning)
      await s.waitFor('Run 1 · Reuse 0 · Skipped 0 · Blocked 0')
      await s.waitFor(/Simulation +.*Run +.*Manual/)
      await s.waitForEnabled('execute-confirm')
    }
    try {
      const id = (await s.client.getSnapshot()).execution?.execution.id
      if (!id) throw Error('Missing execution')
      await act(async () => s.client.execution.pause(id))
      await s.waitFor('Paused 0/1')
      await openPausedPreview()
      await s.click('Cancel')
      await s.waitFor(title, false)
      expect((await s.client.getSnapshot()).execution?.execution).toMatchObject(
        { id, status: 'paused' },
      )
      expect(execute).not.toHaveBeenCalled()
      await openPausedPreview()
      await act(async () => s.client.execution.resume(id))
      await s.waitFor('Running 0/1')
      expect((await s.client.getSnapshot()).execution?.execution).toMatchObject(
        { id, status: 'running' },
      )
      expect(s.screen()).toContain(title)
      expect(s.screen()).toContain(warning)
      await s.clickControl('execute-confirm')
      await s.waitFor(
        'Execution changed. Reopen Execute to review the current plan.',
      )
      expect(execute).not.toHaveBeenCalled()
      expect((await s.client.getSnapshot()).execution?.execution).toMatchObject(
        { id, status: 'running' },
      )
    } finally {
      await s.close()
    }
  },
)
linux('Execution commands are unavailable for an observer', async () => {
  await using project = await openLiveToolProject()
  const s = await renderExecution(project.observer, 32)
  try {
    await s.waitFor('Running 0/1')
    await s.waitFor('By Flow')
    expect(
      s
        .screen()
        .split('\n')
        .find((line) => line.includes('By Flow')),
    ).not.toContain(md.pause)
    await s.key('p', true)
    await s.type('pause')
    expect(s.screen()).toContain('No matching commands')
    await s.key('ESCAPE')
    await s.key('p', true)
    await s.type('execute')
    expect(s.screen()).toContain('No matching commands')
  } finally {
    await s.close()
  }
})
linux(
  'Execution shows a scheduled model retry in Activities and the held STEP',
  async () => {
    const retryAt = new Date(Date.now() + 60_000).toISOString()
    const reason = 'Model request rate limited.'
    const project = await setup(
      '/bin/true',
      '',
      `${definition(`gate: manual
display_name: Analyze evidence
tasks:
  - assess: {type: llm, output_format: text}`)}<!-- assess -->
Assess the fixture.
<!-- /assess -->
`,
      false,
      '',
      async () => {
        throw new ModelFailure('retry', retryAt)
      },
    )
    try {
      const { c } = project
      await c.settings.apply({
        layer: 'user',
        revision: (await c.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['llm', 'connections', 'demo'],
            value: { provider: 'openai', models: { 'vendor/model': {} } },
          },
          { op: 'set', path: ['llm', 'model'], value: 'demo/vendor/model' },
        ],
      })
      const executionId = await project.start()
      await until(() =>
        project.state.executions
          .get(executionId)
          .activities.some(({ message }) => message.startsWith(reason)),
      )
      const { items: runs } = await c.execution.listStepRuns({ executionId })
      const run = runs.find(({ stepId }) => stepId === 'chip.chip')
      if (!run) throw Error('Missing scheduled retry run')
      const { items: invocations } = await c.execution.listInvocations({
        stepRunId: run.id,
      })
      const [invocation] = invocations
      const request = invocation?.heldRequest
      if (!request) throw Error('Missing scheduled retry request')
      expect(invocations).toHaveLength(1)
      expect(invocation).toMatchObject({
        stepRunId: run.id,
        taskId: 'assess',
        status: 'waiting',
        heldRequest: {
          connectionId: 'demo',
          model: 'demo/vendor/model',
          reason,
          retryAt,
          action: 'wait',
        },
      })
      expect(request.quotaResetAt).toBeUndefined()
      const message = `${reason} demo/vendor/model, invocation ${invocation.id}, retry 1 of 3 at ${retryAt}`
      expect(
        (await c.execution.listActivities({ executionId })).items,
      ).toContainEqual(
        expect.objectContaining({
          executionId,
          stepId: run.stepId,
          stepRunId: run.id,
          message,
        }),
      )
      expect(
        (await c.usage.listCalls({ scope: 'project', executionId })).items,
      ).toMatchObject([
        { requestId: request.requestId, taskInvocationId: invocation.id },
      ])
      // Fit the full activity message, including the invocation and timestamp.
      const s = await renderExecution(c, 52, 285)
      try {
        await s.waitFor('Activities')
        const activityRow = () =>
          s
            .screen()
            .split('\n')
            .find((row) => row.includes(message))
        // The message can fit before the measured STEP column expands.
        await s.waitFor(function retryRowHasFullStepLabel() {
          return activityRow()?.includes('Analyze evidence') === true
        })
        expect(activityRow()).toContain('Analyze evidence')
        await s.click('Analyze evidence', false, false, true)
        await s.waitFor(`assess / ${invocation.id}`)
        await s.waitFor(`Scheduled retry: ${retryAt}`)
        expect(s.screen()).not.toContain('Quota reset:')
        expect(s.screen()).not.toMatch(/\bRetry\b/)
      } finally {
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
)

linux(
  'Execution commands show held requests with separate quota and retry times',
  async () => {
    await using project = await openLiveToolProject()
    const s = await renderExecution(project.c, 40)
    try {
      const list = s.client.execution.listInvocations
      const retried: string[] = []
      s.client.connections.retryRequest = async (id) => {
        retried.push(id)
        if (retried.length === 1) throw Error('Fixture retry was rejected')
      }
      s.client.execution.listInvocations = async (request, options) => {
        const page = await list(request, options)
        for (const task of page.items)
          task.heldRequest = {
            requestId: 'request-17',
            connectionId: 'demo',
            model: 'uart',
            reason: 'Quota reached',
            action: 'retry',
            quotaResetAt: '08:45',
            retryAt: '09:00',
          }
        return page
      }
      await s.waitFor('Running 0/1')
      await s.click('Simulation')
      await s.waitFor('Quota reset: 08:45')
      expect(s.screen()).toContain('Scheduled retry: 09:00')
      await s.click('Retry')
      await s.waitFor('Fixture retry was rejected')
      expect(retried).toEqual(['request-17'])
      await s.click('Retry')
      await s.waitFor('Fixture retry was rejected', false)
      expect(retried).toEqual(['request-17', 'request-17'])
    } finally {
      await s.close()
    }
  },
)

linux(
  'Held STEP Reconnect opens only its User connection without starting sign-in',
  async () => {
    await using project = await openLiveToolProject()
    const { c: manager, observer } = project
    const connectionId = 'step-sign-in'
    await manager.settings.apply({
      layer: 'user',
      revision: (await manager.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', connectionId],
          value: { provider: 'openai', models: { uart: {} } },
        },
      ],
    })
    const attempted: string[] = []
    for (const client of [observer, manager]) {
      const list = client.execution.listInvocations
      client.execution.listInvocations = async (request, options) => {
        const page = await list(request, options)
        return {
          ...page,
          items: page.items.map((task) => ({
            ...task,
            heldRequest: {
              requestId: 'held-step-sign-in',
              connectionId,
              model: `${connectionId}/uart`,
              reason: 'Fixture session expired',
              action: 'reconnect',
            },
          })),
        }
      }
      client.connections.reconnect = async () => {
        attempted.push('reconnect')
        throw Error('Unexpected reconnect call')
      }
      client.connections.authenticate = async () => {
        attempted.push('authenticate')
        throw Error('Unexpected authentication call')
      }
      client.connections.retryRequest = async () => {
        attempted.push('retry')
        throw Error('Unexpected retry call')
      }

      const [call] = project.state.tools.live()
      if (!call) throw Error('Missing fixture tool invocation')
      const controlId = `step-recovery-${call.taskInvocationId}`
      const s = await renderExecution(client, 40, 150)
      try {
        await s.click('Simulation')
        await s.waitFor('Fixture session expired')
        if (client === observer) {
          expect(s.screen()).not.toContain('Reconnect')
          expect(s.control(controlId)).toBeUndefined()
        } else {
          await s.waitForEnabled(controlId)
          for (let i = 0; i < 20 && s.focusedControl()?.id !== controlId; i++)
            await s.key('TAB')
          expect(s.focusedControl()?.id).toBe(controlId)
          await s.key('RETURN')
          await s.waitFor(`User / Connections / ${connectionId}`)
          expect(s.screen()).not.toContain('User / Connections / demo')
        }
        expect(attempted).toEqual([])
      } finally {
        await s.close()
      }
    }
  },
)

linux(
  'Flow Tree controls share the group row and open the execution dialog',
  async () => {
    await using project = await openUartAuthoringProject(true)
    const s = await renderExecution(project.client, 24, 80)
    try {
      await s.waitFor('RTL Design')
      const row = () =>
        s
          .screen()
          .split('\n')
          .find((line) => line.includes('By Flow')) ?? ''
      const icon = (glyph: string) =>
        s
          .spans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.includes(glyph))
      expect(icon(md.pause)?.bg.equals(RGBA.fromHex(themes.dark.primary))).toBe(
        true,
      )
      expect(
        icon(md.pause)?.fg.equals(RGBA.fromHex(themes.dark.primaryForeground)),
      ).toBe(true)
      expect(row()).toContain(md.pause)
      await s.click(md.pause)
      await s.waitFor('Paused')
      expect(row()).toContain(md.reload)
      expect(row()).toContain(md.play)
      const groupLine = s.screen().split('\n').indexOf(row())
      const belowGroup = () =>
        s
          .screen()
          .split('\n')
          .slice(groupLine + 1)
          .join('\n')
      const stageLine = () =>
        s
          .screen()
          .split('\n')
          .findIndex((line) => line.includes('RTL Design'))
      expect(stageLine()).toBe(groupLine + 2)
      await s.hover(md.reload)
      await act(async () => {
        await Bun.sleep(400)
      })
      await s.frame()
      const active = buttonStyles(themes.dark, 'default', true)
      if (!active.background) throw Error('Missing primary button background')
      expect(icon(md.reload)?.bg.equals(RGBA.fromHex(active.background))).toBe(
        true,
      )
      expect(belowGroup()).toContain('New execution')
      expect(stageLine()).toBe(groupLine + 2)
      await s.click(md.reload)
      await s.waitFor('Force rerun')
      await s.key('ESCAPE')
      expect(s.screen()).not.toContain('New execution')
      await s.key('TAB')
      await act(async () => {
        await Bun.sleep(400)
      })
      await s.frame()
      expect(belowGroup()).toContain('Resume execution')
      await s.key('RETURN')
      await s.waitFor(md.pause)
    } finally {
      await s.close()
    }
  },
)

async function renderStaleUart(
  height: number,
  width: number,
  longSpec = false,
) {
  const project = await openUartAuthoringProject(true)
  const { client } = project
  try {
    const current = (await client.getSnapshot()).execution?.execution
    if (!current) throw Error('Missing UART execution')
    await client.execution.pause(current.id)
    await client.settings.apply({
      layer: 'session',
      revision: (await client.settings.get('session')).revision,
      edits: [
        { op: 'set', path: ['execution', 'max_parallel_worktrees'], value: 1 },
      ],
    })
    if (longSpec) {
      await client.settings.apply({
        layer: 'session',
        revision: (await client.settings.get('session')).revision,
        edits: [
          { op: 'set', path: ['tools', 'spec', 'cmd'], value: '/bin/sleep 60' },
        ],
      })
      for (const check of await client.tools.check()) {
        if (check.status === 'untrusted')
          await client.workspace.trustExternalSource(
            check.source,
            check.revision,
          )
      }
    }
    expect((await client.execution.getState(current.id)).execution.status).toBe(
      'stale',
    )
    const s = await renderExecution(client, height, width)
    return {
      ...s,
      close: async () => {
        try {
          await s.close()
        } finally {
          await project[Symbol.asyncDispose]()
        }
      },
    }
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}

linux(
  'Selective execution diagnostics show warnings below the tree and permit direct submit',
  async () => {
    const s = await renderStaleUart(48, 100)
    try {
      const fixture = selectiveFixture(s.client)
      let previewId = ''
      s.client.execution.preview = async (request) => {
        const result = fixture.preview(request)
        previewId = result.id
        result.blockers = [
          {
            severity: 'warning',
            code: 'TOOL_RESOURCE',
            message: 'dv.lint: a tool resource could not be captured.',
          },
        ]
        result.steps = result.steps.slice(0, 3).map((step, i) =>
          i === 0
            ? { ...step, action: 'reuse', reason: 'Current result' }
            : i === 1
              ? { ...step, gate: 'auto', approval: true, questions: false }
              : {
                  ...step,
                  gate: 'unattended',
                  approval: true,
                  questions: true,
                },
        )
        const details: SelectiveStepPlan[] = [
          { stepId: 'rtl.spec', action: 'reuse', artifacts: [] },
          {
            stepId: 'rtl.generate',
            action: 'run',
            artifacts: [
              {
                artifactId: 'spec',
                direction: 'input',
                status: 'stale',
                required: true,
                producer: 'rtl.spec',
              },
            ],
          },
          { stepId: 'dv.lint', action: 'run', artifacts: [] },
          {
            stepId: 'dv.sim',
            action: 'blocked',
            artifacts: [
              {
                artifactId: 'lint',
                direction: 'input',
                status: 'missing',
                required: true,
                producer: 'dv.lint',
              },
            ],
          },
        ]
        result.selection = [
          ...details,
          ...(result.selection ?? [])
            .slice(4)
            .map((row): SelectiveStepPlan => ({ ...row, action: 'blocked' })),
        ]
        return result
      }
      s.client.execution.execute = async () => ({
        outcome: 'started',
        executionId: 'selective-test',
      })
      const execute = spyOn(s.client.execution, 'execute')
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor('Run 2 · Reuse 1 · Skipped 0 · Blocked 4')
      const screen = s.screen()
      expect(screen).toContain('UART Design Flow')
      expect(screen).toMatch(/Specification +.*Reuse +.*Manual/)
      expect(screen).toMatch(/RTL Generation +.*Run +.*Auto · Approve/)
      expect(screen).toMatch(/Lint +.*Run +.*Unattended · Approve, Reply/)
      expect(screen).toMatch(new RegExp(`${fa.check} +Simulation +.*Blocked`))
      expect(screen).toContain('Input lint: Missing')
      expect(screen).toContain('Input spec: Stale')
      expect(screen).not.toContain('lint.txt')
      expect(screen.indexOf('Timing Analysis')).toBeLessThan(
        screen.indexOf('RTL Generation will use stale spec'),
      )
      expect(screen).toContain('Simulation is blocked: missing lint.')
      expect(screen).toContain(
        `${cod.warning} dv.lint: a tool resource could not be captured.`,
      )
      expect(screen.indexOf('Timing Analysis')).toBeLessThan(
        screen.indexOf('dv.lint: a tool resource'),
      )
      expect(screen).toContain('replaces the stale execution')
      await s.clickControl('execute-confirm')
      await s.waitFor('Execute — UART Design Flow', false)
      expect(execute.mock.calls).toEqual([[{ previewId }]])
    } finally {
      await s.close()
    }
  },
)

linux(
  'Selective execution diagnostics disable submit for request errors even with runnable steps',
  async () => {
    const s = await renderStaleUart(48, 100)
    try {
      const fixture = selectiveFixture(s.client)
      const reason = 'Execution cannot use the current target.'
      s.client.execution.preview = async (request) => ({
        ...fixture.preview(request),
        blockers: [
          {
            severity: 'warning',
            code: 'TOOL_RESOURCE',
            message: 'Tool resource unavailable.',
          },
          { severity: 'error', code: 'TARGET_CHANGED', message: reason },
        ],
      })
      const execute = spyOn(s.client.execution, 'execute')
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor(reason)
      expect(s.screen()).toContain('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toContain('Tool resource unavailable.')
      expect(s.control('execute-confirm')?.focusable).toBe(false)
      await s.click('  Execute  ')
      expect(s.screen()).toContain(reason)
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await s.close()
    }
  },
)

linux(
  'Selective execution ignores old previews and recovers from preview and save failures',
  async () => {
    const s = await renderStaleUart(46, 96)
    try {
      const fixture = selectiveFixture(s.client)
      const saved: string[][] = []
      const firstSave = Promise.withResolvers<void>()
      const oldPreview = Promise.withResolvers<ExecutionPreview>()
      let oldResult: ExecutionPreview | undefined
      let previewFailure = false
      await s.client.execution.saveSelection({
        flow: (await s.client.getSnapshot()).selectedFlow?.flow.key ?? chipFlow,
        stepIds: ['old.removed', 'rtl.spec'],
      })
      const persist = s.client.execution.saveSelection
      s.client.execution.saveSelection = async (choice) => {
        saved.push(choice.stepIds)
        if (saved.length === 1) await firstSave.promise
        if (saved.length === 2) throw Error('Preference storage unavailable')
        await persist(choice)
      }
      s.client.execution.preview = async (request) => {
        const result = fixture.preview(request)
        if (!oldResult) {
          oldResult = result
          return oldPreview.promise
        }
        if (previewFailure) throw Error('Preview request failed')
        return result
      }
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor(() => !!oldResult)
      expect(oldResult?.scope).toEqual({
        type: 'selected',
        stepIds: ['rtl.spec'],
      })
      await s.clickControl('execute-select-all')
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      await act(async () => {
        if (oldResult) oldPreview.resolve(oldResult)
      })
      expect(s.screen()).toContain('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      previewFailure = true
      await s.clickControl('execute-deselect-all')
      await s.waitFor('Preview request failed')
      expect(s.control('execute-confirm')?.focusable).toBe(false)
      expect(saved).toEqual([[...uartSteps]])
      await act(async () => firstSave.resolve())
      await s.waitFor(
        'Could not remember selection: Preference storage unavailable',
      )
      expect(saved).toEqual([[...uartSteps], []])
      previewFailure = false
      await s.click('Retry preview')
      await s.waitFor('Nothing can run or be reused.')
      await s.click('Retry saving choices')
      await s.waitFor('Preference storage unavailable', false)
      expect(fixture.saved()?.stepIds).toEqual([])
      expect(s.control('execute-confirm')?.focusable).toBe(false)
    } finally {
      await s.close()
    }
  },
)

linux(
  'Selective execution scrolls warnings and rows without moving dialog actions',
  async () => {
    const s = await renderStaleUart(24, 80)
    try {
      selectiveFixture(s.client)
      await s.key('p', true)
      await s.click('Execute')
      await s.waitFor(/Specification +.*Run/)
      const lines = s.screen().split('\n')
      const header = lines.findIndex(
        (line) =>
          line.includes('RTL Design') && line.includes(cod.chevron_down),
      )
      const footer = lines.findIndex((line) => line.includes('Cancel'))
      expect(header).toBeGreaterThan(0)
      expect(s.screen()).not.toContain(
        'Run 7 · Reuse 0 · Skipped 0 · Blocked 0',
      )
      await s.scroll(25, header + 2, 'down')
      await s.scroll(25, header + 2, 'down')
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toContain('Force rerun')
      expect(s.screen().split('\n')[footer]).toContain('Cancel')
      await s.clickControl('execute-step:impl.timing')
      await s.waitFor(/Timing Analysis +.*Skipped/)
      expect(s.screen().split('\n')[footer]).toContain('Cancel')
      await s.key('ESCAPE')
      await s.waitFor('Execute — UART Design Flow', false)
    } finally {
      await s.close()
    }
  },
)

linux(
  'TitleBar Mode controls the next preview and leaves resumed delegation intact',
  async () => {
    const s = await renderStaleUart(55, 110, true)
    try {
      await s.waitFor('Stale')
      await s.click('Default')
      if (!s.screen().includes('Unattended')) await s.key('RETURN')
      await s.click('Unattended')
      await s.click(md.reload)
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toMatch(
        /Specification +.*Run +.*Unattended · Approve, Reply/,
      )
      await s.click('  Execute  ')
      await s.waitFor('Running 0/7')
      const started = (await s.client.getSnapshot()).execution
      if (!started) throw Error('Missing selective execution')
      expect(started.execution.mode).toBe('unattended')
      expect(started.execution.scope.type).toBe('selected')
      expect(executionDetails('UART Design Flow', started.execution)).toContain(
        'Scope   Selected',
      )
      await s.click(md.pause)
      await s.waitFor('Paused 0/7')
      await s.click('Unattended')
      if (!s.screen().includes('Manual')) await s.key('RETURN')
      await s.click('Manual')
      await s.click(md.reload)
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      expect(s.screen()).toMatch(/Specification +.*Run +.*Manual/)
      await s.click('Cancel')
      await s.click(md.play)
      await s.waitFor('Running 0/7')
      const resumed = (await s.client.getSnapshot()).execution
      expect(resumed?.execution.id).toBe(started?.execution.id)
      expect(resumed?.execution.status).toBe('running')
      expect(resumed?.delegation).toEqual(started?.delegation)
      await s.click('Specification')
      await s.frame()
      expect(s.screen()).toMatch(/Gate .* unattended/)
    } finally {
      await s.close()
    }
  },
  15000,
)

linux(
  'Definition changes require a separate rerun confirmation and allow deferral',
  async () => {
    await using project = await openLiveToolProject()
    const { c: client, id } = project
    await client.execution.pause(id)
    const key = { ...chipFlow, kind: 'step' } as const
    const original = await client.workflow.getDefinition(key)
    await client.workflow.saveDefinition({
      key,
      revision: original.revision,
      content: original.content.replace('- sim:', '- loopback:'),
    })
    const update = await client.execution.getDefinitionUpdate(chipFlow)
    if (!update) throw Error('Missing definition update')
    expect(update.affectedSteps).toEqual(['chip.chip'])
    const s = await renderExecution(client, 24, 80)
    try {
      await s.waitFor('Flow definition changed')
      // The dialog opens with IDs while it resolves the affected step labels.
      const affected = /Stage +Step *\n +─+ *\n +\S[^\n]* +Simulation *$/m
      await s.waitFor(affected)
      const prompt = s.screen().split('\n')
      const stage = prompt.findIndex(
        (line) => line.includes('Stage') && line.includes('Step'),
      )
      expect(stage).toBe(
        prompt.findIndex((line) => line.includes('1 affected step')) + 2,
      )
      // Both one-row tables fit without a scrollbar.
      expect(prompt[stage + 1]).toContain('\u2500'.repeat(72))
      expect(prompt[stage + 2]).toContain('Simulation')
      const actions: string[] = []
      const resolve = client.execution.resolveDefinitionUpdate
      s.client.execution.resolveDefinitionUpdate = async (request) => {
        actions.push(request.action)
        expect(request.revision).toBe(update.revision)
        return resolve(request)
      }
      await s.click('Rerun')
      await s.waitFor('1 step')
      const preview = s.screen().split('\n')
      const header = preview.findIndex(
        (line) => line.includes('Action') && line.includes('Gate'),
      )
      expect(header).toBe(stage)
      expect(preview[header + 1]).toBe(prompt[stage + 1])
      expect(
        preview.findIndex((line) => line.includes('Cancel')) - header,
      ).toBe(prompt.findIndex((line) => line.includes('Later')) - stage)
      expect(s.screen()).not.toContain('Force rerun')
      await s.click('Cancel')
      await s.waitFor('Flow definition changed')
      await s.click('Later')
      await s.waitFor('Flow definition changed', false)
      expect(actions).toEqual(['rerun', 'later'])
    } finally {
      await s.close()
    }
  },
)
