import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { act, useState } from 'react'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import type { ExecutionSummary } from '../../src/api/execution'
import { connectProject } from '../../src/api/transport/project-client'
import { Input } from '../../src/tui/components/ui/input'
import { createProjectSwitch } from '../../src/tui/features/project/lib/project-switch'
import { clipboard } from '../../src/tui/features/shell/lib/clipboard'
import { useOverlayFocus } from '../../src/tui/hooks/use-focus-info'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { fa } from '../../src/tui/lib/ui/nerd-fonts/sets/fa'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { projectRoutes } from '../../src/tui/start'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openTestProject } from '../fixtures/project'
import { definition } from '../fixtures/workflow'
import { flow as chipFlow, setup, until } from '../integration/runtime-fixture'
import {
  disposeShell,
  fixtureLauncher,
  projectManifest,
  renderProjectSwitch,
  renderShell,
} from './shell-fixture'

afterEach(disposeShell)

test('Assistant visibility is independent across workbenches', async () => {
  const s = await renderShell()
  try {
    await s.click('View')
    await s.click('Flow execution')
    expect(s.store.getState().pathname).toBe('/execution')
    await s.click('View')
    await s.click('Assistant')
    expect(s.store.getState().pathname).toBe('/execution')
    expect(s.screen()).toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Group Chat')
    expect(s.store.getState().pathname).toBe('/group-chat')
    expect(s.screen()).not.toContain('Ask Assistant…')
    const radioRows = [
      `${fa.circle_o} Flow execution`,
      `${fa.circle_o} Flow Manager`,
      `${fa.circle_dot} Group Chat`,
      `${fa.circle_o} Task Manager`,
    ]
    await s.click('View')
    for (const row of radioRows) await s.waitFor(row)
    expect(s.screen()).not.toContain(`${fa.check} Assistant`)
    await s.click('Assistant')
    await s.waitFor('Ask Assistant…')
    expect(s.store.getState().pathname).toBe('/group-chat')
    await s.click('View')
    for (const row of radioRows) await s.waitFor(row)
    await s.waitFor(`${fa.check} Assistant`)
    await s.click(`${fa.check} Assistant`)
    await s.waitFor('Ask Assistant…', false)
    await s.click('Edit')
    await s.click('Settings')
    expect(s.store.getState().pathname).toBe('/settings')
    expect(s.screen()).not.toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Flow execution')
    expect(s.screen()).toContain('Ask Assistant…')
    await s.click('View')
    await s.click('Assistant')
    expect(s.screen()).not.toContain('Ask Assistant…')
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant…')
  } finally {
    s.close()
  }
})

test('F10 focuses File, arrows switch menus and About restores focus', async () => {
  const s = await renderShell()
  try {
    await s.key('F10')
    expect(s.screen()).toContain('Titlebar › Menubar › File')
    const first = s.ui.renderer.currentFocusedRenderable
    expect(first).toBeTruthy()
    await s.key('RETURN')
    expect(s.screen()).toContain('New Project')
    await s.key('ARROW_LEFT')
    expect(s.screen()).toContain('Titlebar › Menubar › Help')
    expect(s.screen()).toContain('Command Palette')
    expect(s.screen()).toContain(`${md.apple_keyboard_control}P`)
    expect(s.screen()).toContain(md.keyboard_f1)
    await s.click('About')
    expect(s.screen()).toContain('Version')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Version')
    const help = s.ui.renderer.currentFocusedRenderable
    expect(help).toBeTruthy()
    await s.key('F1')
    expect(s.screen()).toContain('Version')
    await s.key('ESCAPE')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(help)
  } finally {
    s.close()
  }
})

test('palette filters and opens a workbench from Home and Help', async () => {
  const s = await renderShell()
  try {
    await s.key('p', true)
    expect(s.screen()).toContain('Search commands')
    await s.key('f')
    await s.key('o')
    expect(s.screen()).toContain(md.keyboard_f7)
    await s.key('BACKSPACE')
    await s.key('BACKSPACE')
    for (const ch of 'task') await s.key(ch)
    expect(s.screen()).toContain('Task Manager')
    await s.key('RETURN')
    expect(s.store.getState().pathname).toBe('/task-manager')
    await s.click('Help')
    await s.click('Command Palette')
    expect(s.screen()).toContain('Search commands')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Search commands')
  } finally {
    s.close()
  }
})

test('Edit targets the field focused before opening the menu', async () => {
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => <Input autoFocus label="Test editor" />,
    })),
  })
  try {
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Missing editor')
    await s.key('a')
    expect(editor.plainText).toBe('a')
    await s.click('Edit')
    await s.click('Undo')
    expect(editor.plainText).toBe('')
    expect(s.ui.renderer.currentFocusedEditor).toBe(editor)
    await s.click('Edit')
    await s.click('Redo')
    expect(editor.plainText).toBe('a')
  } finally {
    s.close()
  }
})

test('Copy, Cut and Paste use the selection of the original editor', async () => {
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => <Input autoFocus label="Test editor" defaultValue="UART" />,
    })),
  })
  const write = spyOn(clipboard, 'writeText').mockResolvedValue(true)
  const read = spyOn(clipboard, 'readText').mockResolvedValue('SPI')
  try {
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Missing editor')
    write.mockResolvedValueOnce(false)
    act(() => editor.setSelection(0, 4))
    await s.click('Edit')
    await s.click('Cut')
    expect(editor.plainText).toBe('UART')
    for (const action of ['Copy', 'Cut']) {
      write.mockClear()
      act(() => editor.setSelection(0, 4))
      await s.click('Edit')
      await s.click(action)
      expect(write).toHaveBeenCalledWith('UART')
      expect(editor.plainText).toBe(action === 'Cut' ? '' : 'UART')
    }
    await s.click('Edit')
    await s.click('Paste')
    expect(editor.plainText).toBe('SPI')
  } finally {
    write.mockRestore()
    read.mockRestore()
    s.close()
  }
})

test('status bar uses the remaining space for hints and toggles Problems', async () => {
  const s = await renderShell()
  try {
    const row = s.screen().split('\n')[29] ?? ''
    expect(row).toStartWith(' ● Ready  ')
    expect(row).toEndWith(' ')
    expect(row).toContain(`${cod.error} 0 ${cod.warning} 0`)
    expect(row).toContain('Send')
    expect(row).toContain('New line')
    await s.click(cod.error)
    expect(s.screen()).toContain('No problems to display.')
    await s.click(cod.warning)
    expect(s.screen()).not.toContain('No problems to display.')
  } finally {
    s.close()
  }
})

test('title bar centers the project directory and reveals its full path', async () => {
  const path = '/home/user/projects/my-chip'
  await using project = await openTestProject()
  const { client } = project
  const manifest = projectRoutes({
    ...client,
    project: { ...client.project, info: { ...client.project.info, path } },
  })
  for (const [width, expected] of [
    [120, path],
    [100, '…/projects/my-chip'],
    [88, 'my-chip'],
    [80, ''],
  ] as const) {
    const s = await renderShell(manifest, width)
    try {
      await act(async () => {
        await s.ui.renderOnce()
      })
      const row = s.screen().split('\n')[0] ?? ''
      const middle = row.slice(
        row.indexOf('Help') + 4,
        row.indexOf(md.file_cog_outline),
      )
      expect(middle.trim()).toBe(expected)
      if (expected)
        expect(
          Math.abs(middle.trimStart().length - middle.trimEnd().length),
        ).toBeLessThanOrEqual(1)
      expect(row).toContain('Default')
      expect(row).toEndWith('$0.00 ')
      expect(s.screen().split('\n')[29]).not.toContain('my-chip')
      if (width !== 100) continue
      const x = Bun.stringWidth(row.slice(0, row.indexOf('my-chip')))
      await act(async () => {
        await s.ui.mockMouse.moveTo(x + 1, 0)
      })
      await act(async () => {
        await Bun.sleep(400)
      })
      await act(async () => {
        await s.ui.renderOnce()
      })
      expect(s.screen()).toContain(path)
    } finally {
      s.close()
    }
  }
})

test('the active overlay owns hints and dismissing it restores the menu trigger', async () => {
  const s = await renderShell()
  const status = () => s.screen().split('\n')[29] ?? ''
  try {
    await s.key('F10')
    const trigger = status()
    expect(trigger).toContain(md.arrow_left_right)
    await s.key('RETURN')
    expect(status()).toContain(md.arrow_up_down)
    expect(status()).not.toContain(md.arrow_left_right)
    await s.key('ESCAPE')
    expect(status()).toBe(trigger)
    await s.key('p', true)
    expect(status()).toContain('Command Palette')
    expect(status()).toContain(md.arrow_up_down)
    await s.key('F1')
    expect(s.screen()).toContain('Version')
    expect(s.screen()).not.toContain('Search commands')
    await s.key('F7')
    expect(s.screen()).toContain('Version')
    expect(status()).toContain('About')
    expect(status()).toContain(md.keyboard_esc)
    await s.key('ESCAPE')
    expect(status()).toBe(trigger)
  } finally {
    s.close()
  }
})

test('palette F7 returns to the Home prompt without opening a sidebar', async () => {
  const s = await renderShell()
  try {
    await s.key('F10')
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await s.key('p', true)
    await s.key('F7')
    expect(s.screen()).not.toContain('Search commands')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await s.key('p', true)
    await s.key('F7')
    expect(s.screen()).not.toContain('Search commands')
    expect(s.screen()).toContain('Home › Assistant')
  } finally {
    s.close()
  }
})

test('narrow menus keep the active breadcrumb and first complete key hint', async () => {
  const s = await renderShell(routeManifest, 49)
  try {
    await s.key('F10')
    await s.key('RETURN')
    const row = s.screen().split('\n')[29] ?? ''
    expect(row).toContain('… › File')
    expect(row).toContain(md.arrow_up_down)
    expect(row).toContain(' Item')
    expect(row).not.toContain(md.keyboard_esc)
  } finally {
    s.close()
  }
})

test('palette scrolls the last command to the final content row without moving search', async () => {
  for (const height of [30, 14]) {
    const s = await renderShell(routeManifest, 92, height)
    try {
      await s.key('p', true)
      await s.key('ARROW_UP')
      const rows = s.screen().split('\n')
      const top = height === 30 ? 6 : 0
      expect(rows[top + 1]).toContain('Search commands')
      expect(rows[height - top - 2]).toContain('Quit')
    } finally {
      s.close()
    }
  }
})

test('title bar selectors keep stable focus names before and after their popups', async () => {
  const s = await renderShell()
  const status = () => s.screen().split('\n')[29] ?? ''
  try {
    await s.key('F10')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › CWD')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › Mode')
    await s.key('RETURN')
    await s.key('ARROW_DOWN')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    expect(s.screen().split('\n')[0]).toContain('Auto')
    expect(status()).toContain('Titlebar › Mode')
    await s.key('TAB')
    expect(status()).toContain('Titlebar › Flow')
    await s.key('RETURN')
    expect(s.screen()).toContain('Manage Flows')
    expect(status()).toContain('Titlebar › Flow')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Manage Flows')
    expect(status()).toContain('Titlebar › Flow')
  } finally {
    s.close()
  }
})

test('Flow execution switches tabs and reopens either panel from View', async () => {
  const s = await renderShell(routeManifest, 80, 24)
  const panel = (id: string) => s.ui.renderer.root.findDescendantById(id)
  async function headerClick(id: string, label: string) {
    const box = panel(id)
    if (!box) throw new Error(`Missing ${id}`)
    const row = s.screen().split('\n')[box.screenY] ?? ''
    const start = row.indexOf(label)
    expect(start).toBeGreaterThanOrEqual(0)
    const x = Bun.stringWidth(row.slice(0, start))
    await act(async () => {
      await s.ui.mockMouse.click(x, box.screenY)
    })
    await s.frame()
  }
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.waitFor('No flow selected.')
    expect(s.screen()).toContain('No flow selected.')
    expect(s.screen()).toContain('Select a step to inspect.')
    expect(s.screen()).toContain('No activities yet.')
    expect(s.screen()).not.toContain('Ask Assistant…')
    const initialWidth = panel('SidePanel')?.width ?? 0
    await act(async () => {
      await s.ui.mockMouse.click(initialWidth, 8)
    })
    await s.key('ARROW_RIGHT')
    expect(panel('SidePanel')?.width).toBe(initialWidth + 1)
    await headerClick('SidePanel', 'Assistant')
    expect(s.screen()).toContain('Ask Assistant…')
    await headerClick('SidePanel', 'Flow Tree')
    expect(s.screen()).toContain('No flow selected.')
    await headerClick('BottomPanel', 'Problems')
    expect(s.screen()).toContain('No problems to display.')
    await headerClick('BottomPanel', 'Activities')
    expect(s.screen()).toContain('No activities yet.')
    await s.click(cod.warning)
    expect(s.screen()).toContain('No problems to display.')
    await s.click(cod.error)
    expect(panel('BottomPanel')).toBeUndefined()
    await s.click('View')
    await s.click('Activities')
    expect(s.screen()).toContain('No activities yet.')
    await headerClick('BottomPanel', cod.close)
    expect(panel('BottomPanel')).toBeUndefined()
    await s.click('View')
    await s.click('Problems')
    expect(s.screen()).toContain('No problems to display.')
    await headerClick('SidePanel', cod.close)
    expect(panel('SidePanel')).toBeUndefined()
    await s.click('View')
    await s.click('Flow Tree')
    expect(panel('SidePanel')?.width).toBe(initialWidth + 1)
    expect(s.screen()).toContain('No flow selected.')
    expect(s.screen()).toContain('No problems to display.')
  } finally {
    s.close()
  }
})

test('Home resizes Problems and remembers the split after closing the panel', async () => {
  const s = await renderShell()
  try {
    await s.click(cod.error)
    const header = () =>
      s
        .screen()
        .split('\n')
        .findIndex(
          (line) => line.includes('Problems') && line.includes(cod.close),
        )
    const start = header()
    expect(s.screen().split('\n')[start]).toStartWith('  Problems')
    expect(s.screen().split('\n')[start]).toEndWith(`${cod.close}  `)
    expect(start).toBeGreaterThan(16)
    expect(start).toBeLessThan(23)
    await act(async () => {
      await s.ui.mockMouse.click(40, start - 1)
    })
    await s.key('ARROW_UP')
    const moved = header()
    expect(moved).toBe(start - 1)
    await act(async () => {
      await s.ui.mockMouse.click(89, moved)
    })
    await s.frame()
    expect(header()).toBe(-1)
    await s.click(cod.warning)
    expect(header()).toBe(moved)
    await s.key('F7')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
  } finally {
    s.close()
  }
})

test('compact Home preserves a draft across navigation and shows reported problems', async () => {
  await using project = await openTestProject()
  const { client, root } = project
  const s = await renderShell(projectManifest(client), 65, 24)
  try {
    await act(async () => {
      await client.assistant.getSession()
    })
    expect(s.screen()).toContain('Q3 Studio VLSIT')
    await s.key('x')
    await s.click('Edit')
    await s.click('Settings')
    await s.key('p', true)
    await s.key('RETURN')
    await s.frame()
    expect(s.store.getState().pathname).toBe('/')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('x')
    await act(async () => {
      await Bun.write(
        join(root, '.q3studio', 'config.yaml'),
        'execution:\n  unknown_option: 1\n',
      )
      const source = { kind: 'project' } as const
      for (let i = 1; i <= 10; i++) {
        await client.workflow.createDefinition({
          key: { source, kind: 'step', id: `synth-${i}` },
          content: definition(
            `display_name: Synth ${i}\ntasks:\n  - run: {type: tool, tool: synth-${i}}`,
          ),
        })
      }
      await client.workflow.createDefinition({
        key: { source, kind: 'stage', id: 'impl' },
        content: definition(
          `steps: [${Array.from({ length: 10 }, (_, i) => `synth-${i + 1}`).join(', ')}]`,
        ),
      })
      await client.workflow.createDefinition({
        key: { source, kind: 'flow', id: 'chip' },
        content: definition('stages: [impl]'),
      })
      await client.workflow.selectFlow({ source, id: 'chip' })
    })
    const counts = `${cod.error} 11 ${cod.warning} 1`
    await s.waitFor(
      (frame) =>
        frame.split('\n')[23]?.startsWith(` ● Ready  ${counts}`) ?? false,
    )
    const summary = (await client.getSnapshot()).problems
    expect(summary).toMatchObject({ errors: 11, warnings: 1 })
    const { items } = await client.problems.list({})
    expect(items.filter(({ severity }) => severity === 'error')).toHaveLength(
      summary.errors,
    )
    expect(items.filter(({ severity }) => severity === 'warning')).toEqual([
      expect.objectContaining({ affected: 'execution.unknown_option' }),
    ])
    await s.click(cod.error)
    await s.waitFor(`${cod.warning} execution.unknown_option`)
    await s.waitFor('synth-1')
    await act(async () => {
      for (let i = 0; i < 12; i++) await s.ui.mockMouse.scroll(12, 19, 'down')
    })
    await s.frame()
    expect(s.screen()).toContain('synth-9')
  } finally {
    s.close()
    await client.close()
  }
})

test.skipIf(process.platform !== 'linux')(
  'Status bar keeps the selected flow history across workbenches and reopening',
  async () => {
    const project = await setup('/bin/true', '    cwd: .\n')
    const client = project.c
    try {
      await project.trust()
      const other = { source: { kind: 'project' }, id: 'other' } as const
      await client.workflow.createDefinition({
        key: { ...other, kind: 'flow' },
        content: definition('display_name: Other flow\nstages: [chip]'),
      })
      const owner = createProjectSwitch(client, fixtureLauncher({}))
      const s = await renderProjectSwitch(owner, 130)
      const pathname = () => owner.getView().store.getState().pathname
      const goHome = async () => {
        await s.key('p', true)
        await s.click('Home')
        await s.waitFor('Ask Assistant…')
        expect(pathname()).toBe('/')
      }
      const completed = await (async () => {
        try {
          await s.waitFor('Ask Assistant…')
          expect(owner.getView().store.getState().entries).toEqual(['/'])
          expect(await client.getSnapshot()).toMatchObject({
            hasExecutionHistory: false,
            execution: null,
          })
          for (const [label, key] of [
            ['Other flow', other],
            ['chip', chipFlow],
          ] as const) {
            await s.key('F6')
            const row = `${label} · project/${key.id}`
            await s.waitFor(row)
            await s.click(row)
            await s.waitFor('Manage Flows', false)
            await s.waitFor(
              (frame) =>
                frame
                  .split('\n')[0]
                  ?.includes(`${cod.type_hierarchy} ${label} `) ?? false,
            )
            expect(pathname()).toBe('/')
            expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual(
              { ...key, kind: 'flow' },
            )
          }

          await s.click('View')
          await s.click('Flow Manager')
          await s.waitFor('chip/FLOW.md')
          expect(pathname()).toBe('/flow-manager')
          await goHome()
          await s.click('Edit')
          await s.click('Settings')
          await s.waitFor('Execution')
          expect(pathname()).toBe('/settings')
          await goHome()
          await s.click('View')
          await s.click('Task Manager')
          await s.waitFor('No active calls.')
          expect(pathname()).toBe('/task-manager')
          expect(await client.tools.listCalls()).toEqual([])
          await goHome()

          await s.key('p', true)
          await s.click('Execute')
          const confirm = () =>
            s.ui.renderer.root.findDescendantById('execute-confirm')
          await s.waitFor(() => confirm()?.focusable === true)
          expect(pathname()).toBe('/')
          expect(
            (await client.execution.listExecutions({ flow: chipFlow })).items,
          ).toEqual([])
          const button = confirm()
          if (!button) throw Error('Missing Execute confirmation')
          await act(async () => {
            await s.ui.mockMouse.click(button.screenX + 1, button.screenY)
          })
          await s.waitFor(() => pathname() === '/execution')
          await s.waitFor('By Flow')
          const { execution, hasExecutionHistory } = await client.getSnapshot()
          const id = execution?.execution.id
          if (!id) throw Error('Missing first execution')
          expect(hasExecutionHistory).toBe(true)
          expect(
            (await client.execution.listExecutions({ flow: chipFlow })).items,
          ).toMatchObject([{ id }])
          await until(
            () =>
              project.state.executions.get(id).state.execution.status ===
              'waiting',
          )
          const runId = (await client.execution.getState(id)).steps['chip.chip']
            ?.currentRunId
          if (!runId) throw Error('Missing first STEP run')
          const result = await client.review.getResult({ stepRunId: runId })
          await client.review.approve(result.ref)
          await s.waitFor('Completed 1/1')
          await s.click('View')
          await s.click('Flow Manager')
          expect(s.screen().trimEnd().split('\n').at(-1)).toContain(
            'Completed 1/1',
          )
          await act(async () => {
            await client.workflow.selectFlow(other)
          })
          await s.waitFor('● Ready')
          await act(async () => {
            await client.workflow.selectFlow(chipFlow)
          })
          await s.waitFor('Completed 1/1')
          return { id, runId }
        } finally {
          await s.close()
        }
      })()
      expect(client.connectionState).toBe('disconnected')
      const attached = await connectProject(join(project.root, 'test.sock'))
      try {
        expect(attached.info.access).toBe('manager')
        expect(attached.info.id).not.toBe(client.info.id)
        expect(attached.project.session.id).toBe(client.project.session.id)
        const next = createProjectSwitch(attached, fixtureLauncher({}))
        const reopened = await renderProjectSwitch(next, 130)
        try {
          expect(next.getView().store.getState().entries).toEqual([
            '/execution',
          ])
          await reopened.waitFor('By Flow')
          await reopened.waitFor('Completed 1/1')
          expect(await attached.execution.getState(completed.id)).toMatchObject(
            {
              execution: { id: completed.id, status: 'completed' },
              steps: { 'chip.chip': { currentRunId: completed.runId } },
            },
          )
          expect(
            (await attached.execution.listExecutions({ flow: chipFlow })).items,
          ).toMatchObject([{ id: completed.id, status: 'completed' }])
        } finally {
          await reopened.close()
        }
      } finally {
        await attached.close()
      }
    } finally {
      await project.close()
    }
  },
  20000,
)

test('Status bar only shows history for the selected flow source while lookups settle', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const initial = await client.getSnapshot()
  const execution = initial.execution
  if (!initial.selectedFlow || !execution) throw Error('Missing UART execution')
  await client.execution.pause(execution.execution.id)
  const projectFlow = initial.selectedFlow.flow.key
  const userFlow = { id: projectFlow.id, source: { kind: 'user' } } as const
  await client.workflow.createDefinition({
    key: { ...userFlow, kind: 'flow' },
    content: definition('stages: [checks]').replace(
      '---\n',
      '---\ndisplay_name: Local UART\n',
    ),
  })
  const projectRun: ExecutionSummary = {
    ...execution.execution,
    status: 'completed',
    finishedAt: initial.session.startedAt,
    progress: {
      ...execution.execution.progress,
      completed: 7,
      pending: 0,
      waiting: 0,
    },
  }
  const userRun: ExecutionSummary = {
    ...projectRun,
    id: 'fixture-local-execution',
    flow: userFlow,
    mode: 'manual',
    scope: { type: 'to', to: 'checks.syntax' },
    status: 'failed',
    reason: 'Fixture step failed.',
    progress: {
      ...projectRun.progress,
      total: 3,
      completed: 1,
      failed: 1,
      skipped: 1,
    },
  }
  type History = Awaited<
    ReturnType<ProjectClient['execution']['listExecutions']>
  >
  const history = () => Promise.withResolvers<History>()
  const initialRead = Promise.withResolvers<void>()
  let next = history()
  const list = mock(() => next.promise)
  const uiClient: ProjectClient = {
    ...client,
    async getSnapshot(options) {
      await initialRead.promise
      const snapshot = await client.getSnapshot(options)
      return { ...snapshot, execution: { ...execution, execution: projectRun } }
    },
    execution: { ...client.execution, listExecutions: list },
  }
  const s = await renderShell(projectRoutes(uiClient), 120, 32)
  const bar = () => s.screen().split('\n')[31]
  async function select(flow: FlowKey) {
    await act(async () => {
      await client.workflow.selectFlow(flow)
    })
  }
  async function loadLocal() {
    await select(userFlow)
    await s.waitFor(/^ Q3Studio .*Local UART/)
    await s.waitFor(/^ ● Loading…/m)
    expect(bar()).toContain('Loading…')
    expect(bar()).not.toContain('Completed')
    expect(bar()).not.toContain('Ready')
    expect(s.screen()).not.toMatch(/Status +Completed/)
    expect(list).toHaveBeenLastCalledWith({
      flow: expect.objectContaining(userFlow),
      limit: 1,
    })
  }
  try {
    expect(bar()).toContain('Loading…')
    expect(bar()).not.toContain('Ready')
    await act(async () => initialRead.resolve())
    await s.waitFor('Completed 7/7')
    await act(async () => {
      await s.ui.mockMouse.moveTo(4, 31)
    })
    await s.waitFor(/Status +Completed/)
    for (const outcome of ['success', 'failure'] as const) {
      const obsolete = next
      await loadLocal()
      await select(projectFlow)
      await s.waitFor('Completed 7/7')
      await act(async () => {
        if (outcome === 'success') obsolete.resolve({ items: [userRun] })
        else obsolete.reject(Error('Obsolete history failure'))
      })
      await s.frame()
      expect(bar()).toContain('Completed 7/7')
      next = history()
    }
    await loadLocal()
    await act(async () => next.reject(Error('History unavailable')))
    await s.waitFor('Unavailable')
    expect(bar()).toContain('Unavailable')
    await select(projectFlow)
    await s.waitFor('Completed 7/7')

    next = history()
    await loadLocal()
    await act(async () => next.resolve({ items: [] }))
    await s.waitFor('● Ready')
    await select(projectFlow)
    await s.waitFor('Completed 7/7')

    next = history()
    await loadLocal()
    await act(async () => next.resolve({ items: [userRun] }))
    await s.waitFor('Failed 1/3')
    await s.key('F7')
    await s.key('TAB')
    await s.waitFor('Statusbar › Execution status')
    await s.waitFor('Fixture step failed.')
    for (const detail of [
      /Mode +Manual/,
      /Scope +To checks\.syntax/,
      /Completed +1/,
      /Failed +1/,
      /Skipped +1/,
      /Total +3/,
    ])
      expect(s.screen()).toMatch(detail)
    expect(s.screen()).not.toMatch(/Pending +0/)
    await s.key('TAB', false, true)
    await s.waitFor('Fixture step failed.', false)
    next = history()
    await s.click('View')
    await s.click('Task Manager')
    expect(bar()).toContain('Failed 1/3')
    await act(async () => next.resolve({ items: [userRun] }))
  } finally {
    initialRead.resolve()
    next.resolve({ items: [] })
    s.close()
  }
  const reopened = await renderShell(projectRoutes(uiClient), 120, 32)
  try {
    await reopened.waitFor('Failed 1/3')
  } finally {
    reopened.close()
  }
})

test('Status bar shows recorded progress and tooltip to observers', async () => {
  await using project = await openUartAuthoringProject(true)
  const client = await project.connect()
  const s = await renderShell(projectManifest(client))
  try {
    expect(client.info.access).toBe('read_only')
    await s.waitFor('Waiting 0/7')
    await act(async () => {
      await s.ui.mockMouse.moveTo(4, 29)
    })
    await act(async () => {
      await Bun.sleep(400)
    })
    await s.frame()
    expect(s.screen()).toContain('UART Design Flow')
    expect(s.screen()).toMatch(/Mode +Default/)
    expect(s.screen()).toMatch(/Scope +All/)
    expect(s.screen()).toMatch(/Waiting +1/)
    expect(s.screen()).toMatch(/Total +7/)
    await act(async () => {
      await s.ui.mockMouse.moveTo(1, 1)
    })
    await s.frame()
    expect(s.screen()).not.toContain('UART Design Flow')
    expect(s.screen()).toContain(`\u250c${'\u2500'.repeat(76)}`)
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
  } finally {
    s.close()
  }
})

const shared = { path: ['Shared dialog'], hints: [] }

function OverlayProbe({
  register,
}: {
  register: (change: (n: number) => void) => void
}) {
  const [state, setState] = useState(0)
  register(setState)
  useOverlayFocus(
    state === 0
      ? shared
      : state === 1
        ? { path: ['Parent changed'], hints: [] }
        : null,
  )
  useOverlayFocus(state === 3 ? null : shared)
  return <text>Focus test</text>
}
test('overlapping dialogs keep their own breadcrumb when a covered dialog updates or closes', async () => {
  let change!: (state: number) => void
  const s = await renderShell({
    ...routeManifest,
    routes: routeManifest.routes.map((route) => ({
      ...route,
      page: () => (
        <OverlayProbe
          register={(set) => {
            change = set
          }}
        />
      ),
    })),
  })
  try {
    for (const state of [0, 1, 2, 3]) {
      await act(async () => change(state))
      await s.frame()
      const row = s.screen().split('\n')[29]
      expect(row).toContain(state === 3 ? 'Home' : 'Shared dialog')
    }
  } finally {
    await s.close()
  }
})

test('resizing the open palette keeps the search and Escape restores the editor', async () => {
  const s = await renderShell()
  try {
    await s.key('p', true)
    await s.key('a')
    for (const [width, height] of [
      [54, 22],
      [116, 32],
    ] as const) {
      await act(async () => {
        s.ui.resize(width, height)
      })
      await s.frame()
      expect(s.screen()).toContain('About')
      expect(s.screen().split('\n')[height - 1]).toContain('Command Palette')
    }
    await s.key('ESCAPE')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    expect(s.screen()).not.toContain('Command Palette')
  } finally {
    await s.close()
  }
})
