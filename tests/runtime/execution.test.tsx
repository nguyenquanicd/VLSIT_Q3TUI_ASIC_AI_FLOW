import { expect, test } from 'bun:test'
import { RGBA } from '@opentui/core'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import { createMockLauncher } from '../../src/api/mock'
import {
  codeWindow,
  indexCode,
} from '../../src/tui/features/execution/utils/code'
import {
  documentSections,
  markdownBlocks,
  renderMarkdown,
} from '../../src/tui/features/execution/utils/markdown'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { buttonStyles, themes } from '../../src/tui/lib/ui/styles'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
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

test('Files scroll horizontally without wrapping long lines', async () => {
  const s = await renderTree(24, false, 80)
  try {
    s.client.artifacts.getFileContent = async () => ({
      encoding: 'utf8',
      content: `module ${'x'.repeat(55)} tail;\r\nendmodule\r\n`,
    })
    await s.click('RTL Generation')
    await s.click('Outputs')
    expect(s.screen()).toContain('1  module')
    expect(s.screen()).toContain('2  endmodule')
    expect(s.screen()).not.toContain('tail;')
    for (let n = 0; n < 5; n++) await s.key('TAB')
    for (let i = 0; i < 35; i++) await s.key('ARROW_RIGHT')
    expect(s.screen()).toContain('tail;')
  } finally {
    await s.close()
  }
})

async function renderTree(
  height = 24,
  beforeExecution = false,
  width = 110,
  hideReportView = false,
  scenario:
    | 'flow-tree'
    | 'stale'
    | 'failed'
    | 'review-blocked'
    | 'review-read-only'
    | 'review-error' = 'flow-tree',
  runCase?: 'waiting' | 'reused' | 'update',
) {
  const launcher = createMockLauncher(scenario)
  const project = await launcher.openProject('/demo')
  if (runCase === 'reused') {
    const snapshot = await project.getSnapshot()
    const step = snapshot.execution?.steps['rtl.generate']
    if (!step?.currentRunId) throw Error('Expected RTL generation')
    step.reused = true
    step.status = 'skipped'
    project.getSnapshot = async () => snapshot
    const list = project.execution.listStepRuns
    project.execution.listStepRuns = async (input, options) => {
      const page = await list(input, options)
      return {
        ...page,
        items: page.items.filter((run) => run.id !== step.currentRunId),
      }
    }
  }
  if (runCase === 'waiting') {
    const list = project.execution.listStepRuns
    project.execution.listStepRuns = async (input, options) => {
      const page = await list(input, options)
      return {
        ...page,
        items: page.items.map((run) => ({
          ...run,
          status: 'waiting' as const,
          revision: 'git-checkout',
        })),
      }
    }
  }
  const activities = project.execution.listActivities
  project.execution.listActivities = (request) =>
    activities({ ...request, limit: 2 })
  // Exercise the cursor boundary even with the small UART fixture.
  const getView = project.artifacts.getOutputView
  project.artifacts.getOutputView = (request, options) =>
    getView({ ...request, limit: 2 }, options)
  const client = hideReportView
    ? {
        ...project,
        execution: {
          ...project.execution,
          getResolvedFlow: async (id: string) => {
            const flow = await project.execution.getResolvedFlow(id)
            const report = flow.artifacts.find((a) => a.id === 'report')
            if (report) delete report.view
            return flow
          },
        },
      }
    : project
  if (runCase === 'update') {
    client.execution.getDefinitionUpdate = async (flow) => {
      const resolved = await client.workflow.resolveFlow(flow)
      return {
        flow,
        revision: 'changed',
        affectedSteps: resolved.stages
          .flatMap((stage) => stage.steps.map((step) => step.id))
          .slice(0, 1),
      }
    }
  }
  if (beforeExecution) {
    const snapshot = await client.getSnapshot()
    client.getSnapshot = async () => ({
      ...snapshot,
      execution: null,
      hasExecutionHistory: false,
    })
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
  const ui = await renderTui(<RouterView manifest={manifest} store={store} />, {
    width,
    height,
    kittyKeyboard: true,
  })
  const frame = () =>
    act(async () => {
      await ui.renderOnce()
    })
  await frame()
  const screen = () => ui.captureCharFrame()
  async function key(name: string, ctrl = false) {
    await act(async () => {
      ui.mockInput.pressKey(name, { ctrl })
    })
    await frame()
  }
  async function click(label: string, footer = false, dropdown = false) {
    const lines = screen().split('\n')
    const y = footer
      ? lines.findIndex(
          (line) => line.includes(label) && line.includes('Request Changes'),
        )
      : lines.findIndex(
          (line) =>
            line.includes(label) && (!dropdown || !line.includes('From  ')),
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
    control: launcher.control(),
    screen,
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
test('Flow Tree roves across stages, reveals steps and restores the selected run after updates', async () => {
  const s = await renderTree()
  try {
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
    expect(s.screen()).not.toContain('Specification')
    await s.key('RETURN')
    expect(s.screen()).toContain('Specification')
    await s.key('ARROW_RIGHT')
    expect(s.screen()).toContain('RTL Design / Specification')
    await s.key('END')
    expect(s.screen()).toContain('Implementation / Timing Analysis')
    await s.key('HOME')
    expect(s.screen()).toContain('Toggle')
    await s.click('Simulation')
    const id = (await s.client.getSnapshot()).execution?.steps['dv.sim']
      ?.currentRunId
    if (!id) throw Error('Missing simulation')
    await act(async () => {
      s.control.finishRun(id)
    })
    await s.frame()
    expect(s.screen()).toContain('Verification / Simulation')
    expect(s.screen()).toContain('Waiting')
    await s.key('RETURN')
    expect(s.screen()).toContain('Step Inspect')
  } finally {
    await s.close()
  }
})
test('Reused output is inspected via the original run outside this execution', async () => {
  const s = await renderTree(40, false, 120, false, 'flow-tree', 'reused')
  try {
    await s.click('RTL Generation')
    await s.click('Outputs')
    expect(s.screen()).toContain('module uart')
  } finally {
    await s.close()
  }
})

test('A waiting run uses the result revision for output review and gate approval', async () => {
  const s = await renderTree(48, false, 120, false, 'flow-tree', 'waiting')
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    expect(s.screen()).toContain('Area budget')
    await s.click('Approve All')
    expect(s.screen()).not.toContain('at git-checkout')
    await s.click('Approve items')
    await s.click('Approve Step')
    expect(s.screen()).toContain('Approved')
  } finally {
    await s.close()
  }
})

test('Step approval stays separated and right-aligned in narrow and wide panels', async () => {
  for (const width of [80, 140]) {
    const s = await renderTree(35, false, width)
    try {
      for (const step of ['RTL Generation', 'Timing Analysis']) {
        await s.click(step)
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
})

test('Step Inspect shows resolved details and reads tabs for the displayed run', async () => {
  const s = await renderTree(35)
  try {
    await s.click('RTL Generation')
    const lines = s.screen().split('\n')
    const header = lines.findIndex((line) =>
      line.includes('RTL Design / RTL Generation'),
    )
    expect(lines[header]).toContain('generate/STEP.md)')
    expect(lines[header + 1]).toContain('Completed')
    expect(lines[header + 2]?.split('│')[1]?.trim()).toBe('')
    expect(lines[header + 3]).toContain('Overview')
    expect(lines[header + 4]?.split('│')[1]?.trim()).toMatch(/^─+$/)
    expect(lines[header + 5]).toContain('Description')
    expect(lines[header + 3]).toContain('Outputs')
    expect(s.screen()).not.toContain('RTL Source')
    expect(s.screen()).toContain('Description')
    expect(s.screen()).toContain('rtl.spec')
    expect(s.screen()).toContain('reports/spec.md')
    expect(s.screen()).toContain('rtl/uart.sv')
    await s.click('Outputs')
    expect(s.screen()).toContain('rtl/uart.sv')
    expect(s.screen()).toContain('module uart')
    expect(s.screen()).toMatch(/Outputs .3./)
    await s.key('ARROW_RIGHT')
    expect(s.screen()).toContain('Run history')
    await s.click('Outputs')
    await s.click('rtl/uart.sv')
    expect(s.screen()).toContain('RTL Source')
    expect(s.screen()).toContain('Generation Report')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    expect(s.screen()).toContain('rtl/uart_tx.sv')
    expect(s.screen()).toContain('module uart_tx')
    await s.click('rtl/uart_tx.sv')
    await s.click('reports/report.md')
    expect(s.screen()).toContain('reports/report.md')
    expect(s.screen()).toContain('UART report')
    expect(s.screen()).not.toContain('# UART report')
    expect(s.screen()).not.toContain('module uart')
    await s.click('Log')
    expect(s.screen()).toContain('Run history')
    expect(s.screen()).toContain('/demo/work/rtl')
    expect(s.screen()).toContain('generate')
  } finally {
    await s.close()
  }
})
test('Overview opens a file without a declared view in Outputs', async () => {
  const s = await renderTree(60, false, 110, true)
  try {
    await s.click('RTL Generation')
    expect(s.screen()).toContain('demo/uart')
    expect(s.screen()).toContain('Finished')
    expect(s.screen()).toContain('generate exists')
    expect(s.screen()).toContain('passed')
    expect(s.screen()).not.toContain('Status')
    await s.click('reports/report.md')
    expect(s.screen()).toContain('# UART report')
    expect(s.screen()).not.toContain('generate exists')
    expect(s.screen()).toContain('Step Inspect › Outputs')
    await s.click('reports/report.md')
    expect(s.screen()).toContain('rtl/uart.sv')
  } finally {
    await s.close()
  }
})
test('Enter opens the focused Overview file in Outputs', async () => {
  const s = await renderTree(24, false, 80)
  try {
    await s.click('RTL Generation')
    await s.key('RETURN')
    await s.key('TAB')
    await s.key('TAB')
    await s.key('RETURN')
    const lines = s.screen().split('\n')
    const index = lines.findIndex((line) => line.includes('rtl/uart_tx.sv'))
    const toolbar = lines[index]
    expect(lines[index + 1]?.split('│')[1]?.trim()).toBe('')
    expect(lines[index + 2]).toContain('module uart_tx')
    expect(toolbar).toContain(`Pending  ${cod.chevron_left}  `)
    expect(toolbar).toContain(`/3`)
    expect(toolbar).toContain(cod.chevron_right)
    expect(s.screen()).toContain('Step Inspect › Outputs')
  } finally {
    await s.close()
  }
})
test('Review in Outputs advances across pages and keeps the gate separate', async () => {
  const s = await renderTree(44)
  try {
    const get = s.client.review.getReviewItems
    s.client.review.getReviewItems = (r) => get({ ...r, limit: 2 })
    await s.click('RTL Generation')
    await s.click('Outputs')
    expect(s.screen()).not.toContain(' Review ')
    const lines = s.screen().split('\n')
    const toolbar = lines.find((line) => line.includes('rtl/uart.sv'))
    expect(toolbar).toContain(`Pending only  ${cod.chevron_left}  `)
    expect(toolbar).toContain('\u2013/3')
    expect(toolbar).toContain(cod.chevron_right)
    const footer = lines.findIndex((line) => line.includes('Request Changes'))
    expect(lines[footer - 1]).toMatch(/\u2500{20}/)
    await s.click(cod.chevron_right)
    expect(s.screen()).toContain('reports/metrics.json')
    await s.click('Approve ', true)
    expect(s.screen()).toContain('2/3')
    await s.click('Approve ', true)
    expect(s.screen()).toMatch(new RegExp(`${cod.circle} +uart_rx +1 +1`))
    expect(s.screen()).toContain('3/3')
    await s.click('Approve ', true)
    expect(s.screen()).not.toContain('Approve All')
    expect(s.screen()).toContain('3/3')
    expect(s.screen()).toContain('Approve Step')
    await s.click('Approve Step')
    expect(s.screen()).toContain('Approved')
  } finally {
    await s.close()
  }
})

test('Pending only follows sections to later rows and Approve All covers all artifacts', async () => {
  const s = await renderTree(48, false, 120)
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    expect(s.screen()).toContain('/35')
    expect(s.screen()).toContain('Area budget')
    expect(s.screen()).toContain('1/35')
    await s.click(cod.chevron_right)
    expect(s.screen()).toContain('2/35')
    await s.click('Pending only')
    expect(s.screen()).not.toContain('Area budget')
    expect(s.screen()).toContain('1/5')
    expect(s.screen()).toContain('Clock constraints')
    await s.click(cod.chevron_left)
    await s.frame()
    expect(s.screen()).toContain('uart_bank_31')
    expect(s.screen()).not.toContain('uart_bank_00')
    await s.click('Approve All')
    expect(s.screen()).toContain('5 pending items')
    await s.click('Cancel')
    expect(s.screen()).toContain('5/5')
    await s.click('Approve All')
    await s.click('Approve items')
    expect(s.screen()).toContain('35/35')
    expect(s.screen()).toContain('Approve Step')
  } finally {
    await s.close()
  }
})

test('Read-only review shows progress without writing', async () => {
  const s = await renderTree(44, false, 110, false, 'review-read-only')
  try {
    await s.click('RTL Generation')
    await s.click('Outputs')
    await s.click(cod.chevron_right)
    expect(s.screen()).toContain('1/3')
    expect(s.screen()).toContain('Read only')
    expect(s.screen()).not.toContain('Approve')
    expect(s.screen()).not.toContain('Discuss')
    await s.click('Specification')
    expect(s.screen()).toContain('Approved')
  } finally {
    await s.close()
  }
})

test('An outdated item remains pending and offers reload', async () => {
  const s = await renderTree(44, false, 110, false, 'review-error')
  try {
    await s.click('RTL Generation')
    await s.click('Outputs')
    await s.click(cod.chevron_right)
    await s.click('Approve ', true)
    expect(s.screen()).toContain('Review changed')
    expect(s.screen()).toContain('1/3')
    await s.click('Reload')
    expect(s.screen()).not.toContain('Review changed')
  } finally {
    await s.close()
  }
})

test('Feedback creates a linked thread without starting a repair', async () => {
  const s = await renderTree(44)
  try {
    await s.click('RTL Generation')
    await s.click('Outputs')
    await s.drag('module uart', 'assign tx')
    await s.click('Request Changes')
    expect(s.screen()).toContain('1-2')
    expect(s.screen()).toContain('Blocking')
    await s.click('Your feedback')
    await s.type('Check the reset')
    await s.click('Create ticket')
    const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
    if (!id) throw Error(s.screen())
    await s.click(id)
    expect(s.screen()).toContain('Back')
    expect(s.screen()).toContain('Check the reset')
    expect(s.screen()).toContain('Lines 1-2')
    expect(s.screen()).toContain('Blocking')
    await s.click('Back')
    expect(s.screen()).toContain('Flow Tree')
  } finally {
    await s.close()
  }
})

test('A document selection is preserved when Discuss takes focus', async () => {
  const s = await renderTree(40)
  try {
    await s.click('RTL Generation')
    await s.click('reports/report.md')
    await s.drag('8N1', 'baud')
    await s.click('Discuss')
    await s.click('Your feedback')
    await s.type('Please clarify')
    await s.click('Create ticket')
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
})

test('Selected section text and the blocking override reach the ticket', async () => {
  const s = await renderTree(44)
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    await s.click('Clock constraints')
    await s.drag('Clock clk', '100 MHz')
    await s.click('Discuss')
    expect(s.screen()).not.toContain('clock-constraints')
    await s.click('Blocking')
    await s.click('Your feedback')
    await s.type('Verify divider')
    await s.click('Create ticket')
    const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
    if (!id) throw Error(s.screen())
    const t = await s.client.tickets.getTicket(id)
    expect(t.feedback?.target).toMatchObject({
      kind: 'output',
      item: { itemId: 'clock-constraints' },
    })
    expect(t.feedback?.selection).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Clock'),
    })
  } finally {
    await s.close()
  }
})

test('Problems counts only readiness issues and keeps lint warnings in Activities', async () => {
  const s = await renderTree(58, false, 140)
  try {
    expect((await s.client.getSnapshot()).problems).toEqual({
      errors: 1,
      warnings: 0,
    })
    await s.click('Problems')
    expect(s.screen()).not.toContain('Unused signal tx_debug')
    await s.click('External source requires trust')
    await s.frame()
    expect(s.screen()).toContain('/demo/.q3studio/tools/formal.ts')
    expect(s.screen()).toContain('Revision demo-7')
    expect(s.screen()).toContain('dv.formal')
    await s.click('Deny')
    await s.frame()
    expect(s.screen()).toContain('Source denied')
    await s.click('Source denied')
    await s.frame()
    await s.click('Trust')
    await s.frame()
    expect(s.screen()).not.toContain('Source denied')
    expect(s.screen()).toContain('No problems to display.')
    expect((await s.client.getSnapshot()).problems).toEqual({
      errors: 0,
      warnings: 0,
    })
    await s.click('Activities')
    expect(s.screen()).toContain('Timed out waiting for reset')
    await s.click('Unused signal tx_debug')
    await s.frame()
    expect(s.screen()).toContain('Warning: unused signal tx_debug')
  } finally {
    await s.close()
  }
})
test('Problems prevents trust after a source change and hides decisions for observers', async () => {
  for (const scenario of ['flow-tree', 'review-read-only'] as const) {
    const s = await renderTree(40, false, 130, false, scenario)
    try {
      await s.click('Problems')
      await s.click('External source requires trust')
      await s.frame()
      expect(s.screen()).toContain('Revision demo-7')
      if (scenario === 'flow-tree') {
        const problem = await s.client.problems.get('formal-source')
        if (problem.target.kind !== 'source') throw Error('Missing source')
        problem.target.revision = 'demo-8'
        await act(async () => s.control.problem(problem))
        await s.frame()
        expect(s.screen()).toContain('Problem changed')
      }
      expect(s.screen()).not.toContain('Trust')
      expect(s.screen()).not.toContain('Deny')
      await s.key('ESCAPE')
      expect(s.screen()).toContain('External source requires trust')
    } finally {
      await s.close()
    }
  }
})
test('Activities opens the exact failed call and records approval without losing history', async () => {
  const s = await renderTree(58, false, 140)
  try {
    await s.frame()
    const lines = s.screen().split('\n')
    const header = lines.find(
      (line) => line.includes('Worktree') && line.includes('Message'),
    )
    const failed = lines.find((line) =>
      line.includes('Timed out waiting for reset'),
    )
    if (!header || !failed) throw Error(s.screen())
    expect(failed).toMatch(
      /08:00:00 +. +repair +Simulation +Timed out waiting for reset/,
    )
    expect(failed).toContain(cod.error)
    for (const [label, value] of [
      ['Time', '08:00:00'],
      ['Worktree', 'repair'],
      ['Step', 'Simulation'],
      ['Message', 'Timed out'],
    ] as const) {
      expect(Bun.stringWidth(failed.slice(0, failed.indexOf(value)))).toBe(
        Bun.stringWidth(header.slice(0, header.indexOf(label))),
      )
    }
    const original = s.screen().match(/rtl +RTL Generation +Completed/)?.[0]
    if (!original) throw Error(s.screen())
    await s.hover(original)
    await act(async () => {
      await Bun.sleep(400)
    })
    await s.frame()
    expect(s.screen()).toContain('/demo/work/rtl')
    await s.hover(original.slice(original.indexOf('RTL')))
    await s.click(original)
    await s.frame()
    expect(s.screen()).toContain('RTL Design / RTL Generation')
    expect(s.screen()).toContain('Completed · stale')
    expect(s.screen()).toContain('Run history')
    expect(s.screen()).not.toContain('Approve Step')
    await s.click('Timed out waiting for reset')
    await s.frame()
    expect(s.screen()).toContain('Timeout waiting for reset')
    expect(s.screen()).not.toContain('frame 640 passed')
    expect(s.screen()).toContain('Call 1')
    expect(s.screen()).toContain('Back')
    expect(s.screen()).not.toContain('Tool log')
    await s.click('Call 1')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('UART loopback frame 640 passed')
    await s.click('Back')
    expect(s.screen()).toContain('Run history')
    await s.click('Timed out waiting for reset')
    await s.frame()
    expect(s.screen()).toContain('Timeout waiting for reset')
    await s.click('Timing Analysis')
    await s.click('Approve Step')
    await s.frame()
    expect(s.screen()).toContain('Result approved')
    expect(s.screen()).toContain('Timed out waiting for reset')
    await s.click('Result approved')
    await s.frame()
    expect(s.screen()).toContain('Run history')
    expect(s.screen()).toContain('/demo/work/repair')
    expect(s.screen()).toContain('Implementation / Timing Analysis')
  } finally {
    await s.close()
  }
})
test('Activities keeps column headers visible when navigating a short panel', async () => {
  const s = await renderTree(24, false, 80)
  try {
    await s.frame()
    const header = () =>
      s
        .screen()
        .split('\n')
        .find((line) => line.includes('Worktree') && line.includes('Message'))
    const initial = header()
    if (!initial) throw Error(s.screen())
    expect(initial).toMatch(/Time +Worktree +Step +Message/)
    expect(s.screen()).toContain('08:00:00')
    const y = s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes('08:00:00'))
    await s.scroll(44, y, 'up')
    expect(s.screen().split('\n')[y]).toContain('rtl')
    expect(header()).toBe(initial)
    await s.scroll(44, y, 'down')
    expect(s.screen().split('\n')[y]).toContain('repair')
    expect(header()).toBe(initial)
  } finally {
    await s.close()
  }
})
test('Run history targets the selected invocation without replacing the reviewed result', async () => {
  const s = await renderTree(40, false, 140)
  try {
    const execution = (await s.client.getSnapshot()).execution
    if (!execution) throw Error('Missing execution')
    const runs = await s.client.execution.listStepRuns({
      executionId: execution.execution.id,
      stepId: 'rtl.generate',
    })
    const old = runs.items.find((r) => r.worktree === '/demo/work/rtl')
    if (!old) throw Error('Missing original run')
    const [task] = (
      await s.client.execution.listInvocations({ stepRunId: old.id })
    ).items
    if (!task) throw Error('Missing original invocation')
    await s.click('RTL Generation')
    await s.click('Log')
    await s.click(`${old.id} ·`)
    await s.frame()
    expect(s.screen()).toContain(`› ${old.id}`)
    expect(s.screen()).toContain('Completed · stale')
    expect(s.screen()).not.toContain('Approve Step')
    await s.click('generate - completed')
    await s.click('Discuss')
    await s.click('Your feedback')
    await s.type('Check original generation')
    await s.click('Create ticket')
    const id = s.screen().match(/ticket-\d+/)?.[0]
    if (!id) throw Error(s.screen())
    const ticket = await s.client.tickets.getTicket(id)
    expect(ticket.context).toMatchObject({
      stepRunId: old.id,
      revision: old.revision,
      workId: old.workId,
    })
    expect(ticket.feedback?.target).toMatchObject({
      kind: 'log',
      invocationId: task.id,
    })
    await s.click('Back')
    await s.click('Outputs')
    expect(s.screen()).toContain('/demo/work/repair')
    expect(s.screen()).toContain('module uart')
  } finally {
    await s.close()
  }
})
test('Switching runs ignores late invocations and opens the historical tool call', async () => {
  const s = await renderTree(35, false, 135)
  const pending = Promise.withResolvers<void>()
  try {
    const execution = (await s.client.getSnapshot()).execution
    if (!execution) throw Error('Missing execution')
    const api = s.client.execution
    const runs = await api.listStepRuns({
      executionId: execution.execution.id,
      stepId: 'rtl.generate',
    })
    const old = runs.items.find((r) => r.worktree === '/demo/work/rtl')
    const current = runs.items.find((r) => r.worktree === '/demo/work/repair')
    const simulation = (
      await api.listStepRuns({
        executionId: execution.execution.id,
        stepId: 'dv.sim',
      })
    ).items[0]
    if (!old || !current || !simulation) throw Error('Missing runs')
    // Give the old generation invocation a tool call with a known log.
    const tool = (await api.listInvocations({ stepRunId: simulation.id }))
      .items[0]
    if (!tool) throw Error('Missing tool invocation')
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
          type: 'tool' as const,
          toolCallIds: tool.toolCallIds,
        })),
      }
    }
    await s.click('RTL Generation')
    await s.click('Log')
    await s.click(`${old.id} ·`)
    expect(requested).toBe(true)
    expect(s.screen()).toContain('Loading…')
    expect(s.screen()).not.toContain('No invocations.')
    expect(s.screen()).not.toContain('generate - completed')
    await s.click(`${current.id} ·`)
    await act(async () => {
      pending.resolve()
    })
    await s.frame()
    expect(s.screen()).toContain('generate - completed')
    expect(s.screen()).not.toContain('legacy - completed')
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain(`› ${old.id}`)
    await s.click('legacy - completed')
    await s.frame()
    expect(s.screen()).toContain('UART loopback frame 640 passed')
    await s.click('Back')
    expect(s.screen()).toContain(`› ${old.id}`)
  } finally {
    pending.resolve()
    await s.close()
  }
})
test('Log follows one call across reconnects and keeps older pages separate', async () => {
  const s = await renderTree(24, false, 80)
  try {
    const reads: string[] = []
    const read = s.client.tools.readLog
    s.client.tools.readLog = async (id, request) => {
      reads.push(id)
      return read(id, request)
    }
    await s.click('Simulation')
    await s.click('Log')
    expect(reads).toHaveLength(0)
    await s.click('sim - running')
    await s.frame()
    expect(s.screen()).toContain('UART loopback frame 640 passed')
    const lines = s.screen().split('\n')
    const back = lines.findIndex((line) => line.includes('Back'))
    expect(lines[back]).toContain('Running')
    expect(lines[back + 2]).toContain('UART loopback frame')
    expect(s.screen()).not.toContain('Load more')
    const call = reads[0]
    if (!call) throw Error('Expected a log read')
    expect(s.screen()).not.toContain(call)
    await s.key('HOME')
    const up = `${cod.arrow_up} Load more`
    const top = s.screen().split('\n')
    const first = top.findIndex((line) => line.includes(up)) + 2
    expect(top[first]).toContain('UART loopback frame 441 passed')
    await s.click(up)
    await s.frame()
    expect(s.screen().split('\n')[first]).toContain(
      'UART loopback frame 441 passed',
    )
    await s.key('HOME')
    await s.click(up)
    await s.frame()
    await s.key('HOME')
    await s.click(up)
    await s.frame()
    await s.key('HOME')
    expect(s.screen()).toContain('Starting sim')
    expect(s.screen()).not.toContain(up)
    await act(async () => {
      s.control.appendLog(call, 'Live frame')
    })
    await s.frame()
    expect(s.screen()).toContain('Starting sim')
    await s.key('END')
    const bottom = s.screen().split('\n')
    const down = `${cod.arrow_down} Load more`
    const more = bottom.findIndex((line) => line.includes(down))
    expect(bottom[more - 2]).toContain('UART loopback frame 240 passed')
    expect(bottom[more + 1]).toContain('Go to latest')
    await s.click(down)
    await s.frame()
    await s.key('END')
    expect(s.screen()).toContain('UART loopback frame 440 passed')
    await s.click('Go to latest')
    await s.frame()
    expect(s.screen()).toContain('Live frame')
    await act(async () => {
      s.control.setConnection('reconnecting')
      s.control.appendLog(call, 'Missed frame')
      s.control.setConnection('connected')
    })
    await s.frame()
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
    expect(s.screen()).toContain('Failed')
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
})

test('Unreviewed outputs show empty and binary states and Log feedback targets an invocation', async () => {
  const s = await renderTree(52, false, 120)
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    await s.click('reports/synth.md')
    await s.click('netlist/empty.txt')
    expect(s.screen()).toContain('No output data.')
    await s.click('netlist/empty.txt')
    await s.key('END')
    await s.key('RETURN')
    expect(s.screen()).toContain('Binary file.')
    await s.click('Simulation')
    await s.click('Log')
    await s.click('sim - running')
    await s.click('Request Changes')
    await s.click('Your feedback')
    await s.type('Check invocation')
    await s.click('Create ticket')
    const id = (await s.client.getSnapshot()).pendingTickets[0]?.id
    if (!id) throw Error(s.screen())
    expect((await s.client.tickets.getTicket(id)).feedback?.target.kind).toBe(
      'log',
    )
  } finally {
    await s.close()
  }
})
test('Row clicks preserve the feedback target and a blocking ticket holds the manual gate', async () => {
  const s = await renderTree(40, false, 110, false, 'review-blocked')
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    await s.click('reports/synth.md')
    expect(s.screen()).toMatch(/Utilization .3./)
    await s.click('reports/utilization.json')
    await s.click('uart_bank_02')
    await s.click('Discuss')
    expect(s.screen()).toContain('uart_bank_02')
    await s.click('Cancel')
    await s.click('Approve All')
    await s.click('Approve items')
    await s.click('Approve Step')
    expect(s.screen()).not.toContain('Approved')
    await s.click('Timing Analysis')
    await s.click('Approve Step')
    expect(s.screen()).toContain('Approved')
  } finally {
    await s.close()
  }
})
test('Unfiltered navigation scrolls a late pending row into a short viewport', async () => {
  const s = await renderTree(28, false, 90)
  try {
    await s.click('Synthesis')
    await s.click('Outputs')
    await s.click(cod.chevron_left)
    await s.frame()
    expect(s.screen()).toContain('uart_bank_31')
    expect(s.screen()).toContain('module')
  } finally {
    await s.close()
  }
})
test('Table keeps headers aligned across vertical and horizontal jumps', async () => {
  const s = await renderTree(24, false, 80)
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
    await s.click('RTL Generation')
    await s.click('Outputs')
    await s.click('rtl/uart.sv')
    await s.key('END')
    await s.key('RETURN')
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
})
test('TOC shares Flow Tree hover and selection colors without breaking the footer', async () => {
  const s = await renderTree(24, false, 80)
  try {
    await s.click('Specification')
    await s.click('Outputs')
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
    await s.hover('Simulation')
    const hover = background('Simulation')
    expect(hover).not.toEqual(idle)
    await s.hover('Baud rate')
    expect(background('Baud rate')).toEqual(hover)
    expect(background('Frame format')).toEqual(background('Specification'))
    expect(s.screen()).toContain('1/6')
  } finally {
    await s.close()
  }
})

test('Markdown TOC navigates headings, collapses groups and focuses the reader', async () => {
  const s = await renderTree(44, false, 140)
  try {
    await s.click('RTL Generation')
    await s.click('reports/report.md')
    expect(s.screen()).toContain('8N1')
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
})
test('Review navigation reveals a collapsed section and clears previous text feedback', async () => {
  const s = await renderTree(46, false, 140)
  try {
    await s.click('Specification')
    await s.click('Outputs')
    await s.click('Control signals')
    expect(s.screen()).not.toContain('Transmit handshake')
    await s.click('Baud rate')
    await s.drag('Transmit and receive', '115200')
    await s.click(cod.chevron_right)
    await s.frame()
    expect(s.screen()).toContain('3/6')
    expect(s.screen()).toContain('Transmit handshake')
    expect(s.screen()).toContain('Hold TX high')
    await s.click('Discuss')
    expect(s.screen()).toContain('Your feedback')
    expect(s.screen()).not.toContain('115200')
  } finally {
    await s.close()
  }
})

test('Specification supports review of a multi-page Markdown document', async () => {
  const s = await renderTree(45, false, 110)
  try {
    await s.click('Specification')
    await s.click('Outputs')
    expect(s.screen()).toMatch(/Outputs .4./)
    expect(s.screen()).toContain(`${cod.circle} Frame format`)
    expect(s.screen()).toContain(`${cod.check} Baud rate`)
    await s.click('Frame format')
    expect(s.screen()).toContain('1/6')
    expect(s.screen()).toMatch(/Request Changes +ticket-\d+/)
    await s.click('Approve ', true)
    await s.frame()
    expect(s.screen()).toContain('3/6')
    expect(s.screen()).toContain('Hold TX high')
    await s.click('Pending only')
    expect(s.screen()).toContain('1/3')
    expect(s.screen()).not.toContain('Baud rate')
    await s.click(cod.chevron_right)
    await s.frame()
    expect(s.screen()).toContain('Receive errors')
    expect(s.screen()).toContain('Invalid stop bit')
  } finally {
    await s.close()
  }
})
test('Outputs pages through sections and table rows in declared order', async () => {
  const s = await renderTree(62, false, 80)
  try {
    await s.click('Specification')
    await s.click('Outputs')
    expect(s.screen()).toContain(`${cod.circle} Frame format`)
    expect(s.screen()).toContain('8 data bits, no')
    expect(s.screen()).not.toContain('115200 baud')
    expect(s.screen()).not.toContain('Load more')
    await s.click('Baud rate')
    expect(s.screen()).toContain('115200 baud')
    expect(s.screen()).not.toContain('8 data bits')
    await s.click('Reset')
    expect(s.screen()).toContain('Hold TX high')
    await s.click('RTL Generation')
    await s.click('Outputs')
    await s.click('rtl/uart.sv')
    await s.key('END')
    expect(s.screen()).toContain('reports/metrics.json')
    await s.key('RETURN')
    expect(s.screen()).toMatch(/module +inputs +outputs/)
    expect(s.screen()).toMatch(/uart_tx +1 +1/)
    expect(s.screen()).not.toContain('uart_rx')
    await s.click('Load more')
    expect(s.screen()).toMatch(/uart_rx +1 +1/)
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
    const lint = (await s.client.getSnapshot()).execution?.steps['dv.lint']
      ?.currentRunId
    if (!lint) throw Error('Missing lint run')
    await act(async () => {
      s.control.finishRun(lint)
    })
    await s.frame()
    expect(s.screen()).toContain('reports/metrics.json')
    expect(s.screen()).toMatch(/uart_rx +1 +1/)
    expect(s.screen()).not.toContain('Load more')
  } finally {
    await s.close()
  }
})
test('Single artifact dropdown omits the group label', async () => {
  const s = await renderTree()
  try {
    await s.click('Specification')
    await s.click('Outputs')
    await s.click('reports/spec.md')
    expect(s.screen().split('reports/spec.md').length).toBe(3)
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
test('Step Inspect keeps the header and tabs visible while scrolling at 80 columns', async () => {
  const s = await renderTree(24, false, 80)
  try {
    await s.click('RTL Generation')
    await s.key('RETURN')
    expect(s.screen()).toContain('Step Inspect')
    expect(s.screen()).toContain('Description')
    await s.key('END')

    expect(s.screen()).toContain('Checks')
    expect(s.screen()).toContain('RTL Design / RTL Generation')
    expect(s.screen()).toContain('Overview')
    expect(s.screen()).not.toContain('Description')
  } finally {
    await s.close()
  }
})
test('Unrelated updates preserve the open output, scroll and focus until its revision changes', async () => {
  const s = await renderTree()
  try {
    const simulation = (await s.client.getSnapshot()).execution?.steps['dv.sim']
      ?.currentRunId
    if (!simulation) throw Error('Missing simulation')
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
    await s.click('RTL Generation')
    await s.click('Outputs')
    expect(reads).toEqual([original])
    const before = resultReads
    for (let n = 0; n < 5; n++) await s.key('TAB')
    await s.key('END')
    expect(s.screen()).toContain('80  line 79 at')
    expect(s.screen()).not.toContain('line 0 at')
    await act(async () => {
      s.control.finishRun(simulation)
    })
    await s.frame()
    expect(resultReads).toBe(before)
    expect(reads).toEqual([original])
    expect(s.screen()).toContain('line 79 at')
    await s.key('HOME')
    expect(s.screen()).toContain('line 0 at')
    await act(async () => {
      s.control.setConnection('connected')
    })
    await s.frame()
    expect(resultReads).toBeGreaterThan(before)
    expect(reads).toEqual([original])
    revision = 'new-revision'
    await act(async () => {
      s.control.setConnection('connected')
    })
    await s.frame()
    expect(reads).toEqual([original, revision])
    expect(s.screen()).toContain('line 0 at new-revision')
  } finally {
    await s.close()
  }
})
test('Before execution the flow is browsable without worktree groups', async () => {
  const s = await renderTree(24, true)
  try {
    await s.click('Specification')
    expect(s.screen()).toContain('Pending')
    await s.key('g')
    expect(s.screen()).toContain('By Flow')
    expect(s.screen()).not.toContain('By Worktree')
    expect(s.screen()).not.toContain(cod.question)
  } finally {
    await s.close()
  }
})
test('A short panel scrolls the focused row into view and supports mouse grouping', async () => {
  const s = await renderTree(14)
  try {
    expect(s.screen()).not.toContain('Timing Analysis')
    await s.click('Specification')
    await s.key('END')
    expect(s.screen()).toContain('Timing Analysis')
    expect(s.screen()).not.toContain('Specification')
    await s.key('HOME')
    expect(s.screen()).toContain('Specification')
    await s.click('By Flow')
    await s.click('By Worktree')
    expect(s.screen()).toContain('By Worktree')
    expect(s.screen()).toContain('repair')
  } finally {
    await s.close()
  }
})
test('Worktree grouping distinguishes runs, freshness and Assistant context', async () => {
  const s = await renderTree()
  try {
    await s.click('RTL Generation')
    expect(s.screen()).toContain('/demo/work/repair')
    await s.key('g')
    expect(s.screen()).toContain('By Worktree')
    expect(s.screen()).toContain(cod.history)
    expect(s.screen()).toContain('/demo/work/repair')
    await s.click(cod.history)
    expect(s.screen()).toContain('/demo/work/rtl')
    expect(s.screen()).toContain('Completed · stale')

    await s.key('F7')
    expect(s.screen()).toContain('Prompt')
    await s.key('a')
    await s.key('RETURN')
    const execution = (await s.client.getSnapshot()).execution
    if (!execution) throw Error('Missing execution')
    const runs = await s.client.execution.listStepRuns({
      executionId: execution.execution.id,
      stepId: 'rtl.generate',
    })
    const original = runs.items.find((run) => run.worktree === '/demo/work/rtl')
    expect(original).toBeDefined()
    const messages = await s.client.assistant.listMessages(
      (await s.client.getSnapshot()).assistantSessionId,
    )
    expect(
      messages.items.find((m) => m.role === 'user')?.context,
    ).toMatchObject({ stepRunId: original?.id, revision: original?.revision })
  } finally {
    await s.close()
  }
})

test('Frame format expands its UART waveform without changing review selection', async () => {
  const s = await renderTree(45, false, 110)
  try {
    await s.click('Specification')
    await s.click('Outputs')
    await s.frame()
    expect(s.screen()).toContain('baud_clk')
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
})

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

test('Outputs shows the contribution placeholder and expands a Mermaid block', async () => {
  const s = await renderTree(52, false, 150)
  try {
    await s.click('Specification')
    await s.click('Outputs')
    await s.click('Baud rate')
    await s.frame()
    expect(s.screen()).toContain('sample_clk')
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
})

test('Execution commands pause and resume the same execution from the palette', async () => {
  const s = await renderTree()
  try {
    const initial = (await s.client.getSnapshot()).execution?.execution
    const status = () => s.screen().split('\n')[23]
    const fraction = `${initial?.progress.completed}/${initial?.progress.total}`
    expect(status()).toContain(`Running ${fraction}`)
    await s.key('p', true)
    await s.click('Pause')
    await s.frame()
    expect((await s.client.getSnapshot()).execution?.execution.status).toBe(
      'paused',
    )
    expect(status()).toContain(`Paused ${fraction}`)
    await s.key('p', true)
    await s.type('resume')
    await s.click('Resume')
    await s.frame()
    expect(status()).toContain(`Running ${fraction}`)
    expect((await s.client.getSnapshot()).execution?.execution).toMatchObject({
      id: initial?.id,
      status: 'running',
    })
  } finally {
    await s.close()
  }
})
test('Execution commands show the stale reason and preview All, From and To before starting', async () => {
  const s = await renderTree(24, false, 80, false, 'stale')
  try {
    expect(s.screen()).toContain('Execution settings changed')
    await s.key('p', true)
    expect(s.screen()).not.toContain('Resume')
    await s.click('Execute')
    await s.frame()
    expect(s.screen()).toContain('From  All')
    expect(s.screen()).toMatch(/Specification +.*Run +.*Manual/)
    expect(s.screen()).toContain('To  All')
    expect(s.screen()).toContain('Force rerun')
    expect(s.screen()).toContain('0 reused')
    async function choose(label: string, id: string) {
      await s.click(label)
      await s.click(`  ${id} `, false, true)
      await s.frame()
    }
    await choose('From  All', 'Formal Verification')
    await choose('To  All', 'RTL Generation')
    expect(s.screen()).toContain('Force rerun')
    await choose('From  Formal Verification', 'All')
    await choose('To  RTL Generation', 'All')
    await choose('From  All', 'Lint')
    expect(s.screen()).toContain('From  Lint')
    expect(s.screen()).not.toMatch(/Specification +.*Run/)
    await choose('To  All', 'Specification')
    expect(s.screen()).toContain('Unknown or unreachable execution range')
    await choose('To  Specification', 'Lint')
    expect(s.screen()).toContain('To  Lint')
    expect(s.screen()).toContain('1 step')
    expect(s.screen()).not.toContain('Unknown or unreachable execution range')
    await choose('From  Lint', 'All')
    expect(s.screen()).toContain('From  All')
    const preview = s.client.execution.preview
    let forced = false
    s.client.execution.preview = async (request, options) => {
      forced = !!request.force
      return preview(request, options)
    }
    await s.click('Force')
    await s.frame()
    expect(forced).toBe(true)
    await s.click('  Execute  ')
    await s.frame()
    expect((await s.client.getSnapshot()).execution?.execution.scope).toEqual({
      type: 'to',
      to: 'dv.lint',
    })
    expect(s.screen()).not.toContain('Execution settings changed')
  } finally {
    await s.close()
  }
})

test('Execution commands respect cancellation and reject a replaced pause', async () => {
  const s = await renderTree(30)
  try {
    const id = (await s.client.getSnapshot()).execution?.execution.id
    if (!id) throw Error('Missing execution')
    await act(async () => s.client.execution.pause(id))
    await s.key('p', true)
    await s.click('Execute')
    await s.frame()
    await s.click('Cancel')
    expect((await s.client.getSnapshot()).execution?.execution.status).toBe(
      'paused',
    )
    await s.key('p', true)
    await s.click('Execute')
    await s.frame()
    await act(async () => s.client.execution.resume(id))
    await s.frame()
    await s.click('  Execute  ')
    await s.frame()
    expect(s.screen()).toContain('Execution changed')
    expect((await s.client.getSnapshot()).execution?.execution.id).toBe(id)
  } finally {
    await s.close()
  }
})
test('Execution commands are unavailable for an observer', async () => {
  const s = await renderTree(32, false, 110, false, 'review-read-only')
  try {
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
test('Execution commands show held requests with separate quota and retry times', async () => {
  const s = await renderTree(40)
  try {
    const list = s.client.execution.listInvocations
    let retried = ''
    s.client.connections.retryRequest = async (id) => {
      retried = id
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
    await s.click('Specification')
    await s.frame()
    expect(s.screen()).toContain('Quota reset: 08:45')
    expect(s.screen()).toContain('Scheduled retry: 09:00')
    await s.click('Retry')
    expect(retried).toBe('request-17')
  } finally {
    await s.close()
  }
})

test('Flow Tree controls share the group row and open the execution dialog', async () => {
  const s = await renderTree(24, false, 80)
  try {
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
    await s.frame()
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
    await s.frame()
    expect(s.screen()).toContain('Force rerun')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('New execution')
    await s.key('TAB')
    await act(async () => {
      await Bun.sleep(400)
    })
    await s.frame()
    expect(belowGroup()).toContain('Resume execution')
    await s.key('RETURN')
    await s.frame()
    expect(row()).toContain(md.pause)
  } finally {
    await s.close()
  }
})

test('Execution preview distinguishes reused results and delegated decisions', async () => {
  const s = await renderTree(30, false, 100, false, 'stale')
  try {
    const preview = s.client.execution.preview
    s.client.execution.preview = async (request, options) => {
      const result = await preview(request, options)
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
      return result
    }
    await s.key('p', true)
    await s.click('Execute')
    await s.frame()
    const screen = s.screen()
    expect(screen).toContain('UART Design Flow')
    expect(screen).toMatch(/3 steps .* 2 to run .* 1 reused/)
    expect(screen).toMatch(/Specification +.*Reuse +.*Manual/)
    expect(screen).toMatch(/RTL Generation +.*Run +.*Auto +Approve/)
    expect(screen).toMatch(/Lint +.*Run +.*Unattended +Approve, Reply/)
    expect(screen).toContain('Current result')
    expect(screen).toContain('replaces the stale execution')
    await s.click('Cancel')
  } finally {
    await s.close()
  }
})

test('Execution preview fills the available width and scrolls inside the dialog', async () => {
  const s = await renderTree(24, false, 80, false, 'stale')
  try {
    await s.key('p', true)
    await s.click('Execute')
    await s.frame()
    const lines = s.screen().split('\n')
    const header = lines.findIndex(
      (line) => line.includes('Action') && line.includes('Gate'),
    )
    const divider = lines[header + 1] ?? ''
    // The preview has 73 cells before its own one-cell padding on each side.
    expect(divider).toContain(` ${'\u2500'.repeat(71)} `)
    expect(s.screen()).not.toMatch(/Timing Analysis +.*Run/)
    await s.scroll(25, header + 2, 'down')
    expect(s.screen()).toMatch(/Timing Analysis +.*Run/)
    expect(s.screen()).toContain('Force rerun')
    expect(s.screen()).toContain('Cancel')
    await s.click('Timing Analysis')
    await s.key('HOME')
    expect(s.screen()).toMatch(/Specification +.*Run/)
    await s.key('END')
    expect(s.screen()).toMatch(/Timing Analysis +.*Run/)
  } finally {
    await s.close()
  }
})

test('TitleBar Mode controls the next preview and leaves resumed delegation intact', async () => {
  const s = await renderTree(55, false, 110, false, 'stale')
  try {
    await s.click('Default')
    await s.click('Unattended')
    await s.click(md.reload)
    await s.frame()
    expect(s.screen()).toMatch(
      /Specification +.*Run +.*Unattended +Approve, Reply/,
    )
    await s.click('  Execute  ')
    await s.frame()
    const started = (await s.client.getSnapshot()).execution
    expect(started?.execution.mode).toBe('unattended')
    await s.click(md.pause)
    await s.frame()
    await s.click('Unattended')
    await s.click('Manual')
    await s.click(md.reload)
    await s.frame()
    expect(s.screen()).toMatch(/Specification +.*Run +.*Manual/)
    await s.click('Cancel')
    await s.click(md.play)
    await s.frame()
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
})

test('Definition changes require a separate rerun confirmation and allow deferral', async () => {
  const s = await renderTree(24, false, 80, false, 'stale', 'update')
  try {
    await s.frame()
    expect(s.screen()).toContain('Flow definition changed')
    expect(s.screen()).toContain('Specification')
    const prompt = s.screen().split('\n')
    const stage = prompt.findIndex(
      (line) => line.includes('Stage') && line.includes('Step'),
    )
    expect(stage).toBe(
      prompt.findIndex((line) => line.includes('1 affected step')) + 2,
    )
    // Both one-row tables fit without a scrollbar.
    expect(prompt[stage + 1]).toContain('\u2500'.repeat(72))
    const actions: string[] = []
    s.client.execution.resolveDefinitionUpdate = async (request) => {
      actions.push(request.action)
      expect(request.revision).toBe('changed')
      if (request.action === 'later') return null
      const plan = await s.client.execution.preview({
        flow: request.flow,
        scope: { type: 'all' },
        force: false,
        mode: 'default',
      })
      return { ...plan, steps: plan.steps.slice(0, 1) }
    }
    await s.click('Rerun')
    await s.frame()
    expect(s.screen()).toContain('1 step')
    const preview = s.screen().split('\n')
    const header = preview.findIndex(
      (line) => line.includes('Action') && line.includes('Gate'),
    )
    expect(header).toBe(stage)
    expect(preview[header + 1]).toBe(prompt[stage + 1])
    expect(preview.findIndex((line) => line.includes('Cancel')) - header).toBe(
      prompt.findIndex((line) => line.includes('Later')) - stage,
    )
    expect(s.screen()).not.toContain('Force rerun')
    await s.click('Cancel')
    await s.frame()
    expect(s.screen()).toContain('Flow definition changed')
    await s.click('Later')
    await s.frame()
    expect(s.screen()).not.toContain('Flow definition changed')
    expect(actions).toEqual(['rerun', 'later'])
  } finally {
    await s.close()
  }
})
