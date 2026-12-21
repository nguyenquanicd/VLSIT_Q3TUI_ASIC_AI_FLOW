import { expect, mock, spyOn, test } from 'bun:test'
import { RGBA } from '@opentui/core'
import type { PropsWithChildren } from 'react'
import { act, useState } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import { createMockLauncher } from '../../src/api/mock'
import { tickets } from '../../src/api/mock/conversations'
import { seed } from '../../src/api/mock/execution'
import { need, State } from '../../src/api/mock/state'
import type { AgentActivity } from '../../src/api/tickets'
import { Input } from '../../src/tui/components/ui/input'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { clipboard } from '../../src/tui/features/shell/lib/clipboard'
import { resolutionAction } from '../../src/tui/features/tickets/utils/ticket'
import { useOverlayFocus } from '../../src/tui/hooks/use-focus-info'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from './render-tui'

async function renderShell(manifest = routeManifest, width = 92, height = 30) {
  const store = createNavigationStore('/')
  const ui = await renderTui(<RouterView store={store} manifest={manifest} />, {
    width,
    height,
    kittyKeyboard: true,
  })
  const frame = async () => {
    await act(async () => {
      await ui.renderOnce()
    })
  }
  await frame()
  async function click(label: string, offset = 1, firstRow = 0) {
    const rows = ui.captureCharFrame().split('\n')
    const y = rows.findIndex(
      (line, index) =>
        index >= firstRow &&
        (label === 'Assistant'
          ? line.trimEnd().endsWith(label) ||
            line.trimStart().startsWith('\uf00c Assistant')
          : line.includes(label)),
    )
    const row = rows[y]
    if (!row) throw Error(`Missing ${label} in ${ui.captureCharFrame()}`)
    const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
    await act(async () => {
      await ui.mockMouse.click(x + offset, y)
    })
    if (!ui.renderer.isDestroyed) await frame()
  }
  async function key(name: string, ctrl = false, shift = false) {
    await act(async () => {
      ui.mockInput.pressKey(name, { ctrl, shift })
    })
    await frame()
  }
  return {
    ui,
    store,
    click,
    key,
    frame,
    screen: () => ui.captureCharFrame(),
    close: () => act(() => ui.renderer.destroy()),
  }
}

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

function projectManifest(client: ProjectClient) {
  return {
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
}

test('title bar centers the project directory and reveals its full path', async () => {
  const path = '/home/user/projects/my-chip'
  const launcher = createMockLauncher('empty')
  await launcher.initializeProject(path)
  const client = await launcher.openProject(path)
  const manifest = projectManifest(client)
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

test('Cost shows both zero balances and labels them on separate tooltip lines', async () => {
  const s = await renderShell()
  try {
    expect(s.screen().split('\n')[0]).toEndWith(
      `${md.clock_outline} $0.00  ${cod.folder} $0.00 `,
    )
    await act(async () => {
      await s.ui.mockMouse.moveTo(89, 0)
    })
    await act(async () => {
      await Bun.sleep(400)
    })
    await act(async () => {
      await s.ui.renderOnce()
    })
    const rows = s.screen().split('\n')
    const session = rows.findIndex((row) => row.includes('Session $0.00'))
    expect(session).toBeGreaterThan(0)
    expect(rows[session + 1]).toContain('Project $0.00')
  } finally {
    s.close()
  }
})

test('Home restores a draft, keeps failed input and sends to the same Assistant without starting a flow', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const control = launcher.control()
  await client.assistant.saveDraft('uart')
  const s = await renderShell(projectManifest(client))
  try {
    const editor = () => s.ui.renderer.currentFocusedEditor
    expect(editor()?.plainText).toBe('uart')
    await s.key('END')
    await s.key('RETURN', false, true)
    await s.key('a')
    expect(await client.assistant.getDraft()).toBe('uart\na')
    control.rejectNext()
    await s.key('RETURN')
    expect(s.store.getState().pathname).toBe('/')
    expect(s.screen()).toContain('Simulated rejection')
    expect(editor()?.plainText).toBe('uart\na')
    expect(await client.assistant.getDraft()).toBe('uart\na')
    await s.key('RETURN')
    await s.frame()
    expect(s.store.getState().pathname).toBe('/execution')
    expect(await client.assistant.getDraft()).toBe('')
    const snapshot = await client.getSnapshot()
    expect(snapshot.hasExecutionHistory).toBe(false)
    const messages = await client.assistant.listMessages(
      snapshot.assistantSessionId,
    )
    expect(
      messages.items.filter((m) => m.role === 'user').map((m) => m.text),
    ).toEqual(['uart\na'])
    expect(s.screen()).toContain('  uart')
    expect(s.screen()).toContain('SidePanel › Assistant › Prompt')
    await act(async () => {
      control.respond('Ready', false)
    })
    await s.frame()
    expect(s.screen()).toContain('Ready')
    await act(async () => {
      control.respond(' now')
    })
    await s.frame()
    expect(s.screen()).toContain('Ready now')
    await s.click(cod.error)
    expect(s.screen()).toContain('No problems to display.')
    const sidebar = s.ui.renderer.root.findDescendantById('SidePanel')
    const bottom = s.ui.renderer.root.findDescendantById('BottomPanel')
    expect(sidebar).toBeDefined()
    expect(bottom).toBeDefined()
    if (!sidebar || !bottom) throw new Error('Missing execution panels')
    expect(bottom.screenX).toBeGreaterThanOrEqual(sidebar.width)
    const lines = s.screen().split('\n')
    expect(lines[sidebar.screenY]).toStartWith('  Flow Tree   Assistant')
    expect(lines[bottom.screenY]).toEndWith(`${cod.close}  `)
    const row = sidebar.screenY + 4
    const left = lines[row]?.indexOf('uart')
    expect(left).toBe(sidebar.width - 6)
    expect(lines[row + 1]?.indexOf('a')).toBe(left)
    expect(lines[row + 2]?.slice(0, sidebar.width).trim()).toBe('')
    expect(lines[row + 3]).toStartWith(' Ready now')
    await act(async () => {
      await s.ui.mockMouse.click(sidebar.width - 3, sidebar.screenY)
    })
    await s.frame()
    expect(s.ui.renderer.root.findDescendantById('SidePanel')).toBeUndefined()
    expect(s.screen()).toContain('No problems to display.')
    await s.key('F7')
    await s.frame()
    expect(s.screen()).toContain('Ready now')
  } finally {
    s.close()
    await client.close()
  }
})

test('Home restores a running turn and SidePanel steers, queues and stops it', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const session = await client.assistant.getSession()
  const first = await client.assistant.send({
    sessionId: session.id,
    message: 'initial',
    context: { workbench: 'home' },
  })
  const assistant = { ...client.assistant }
  const list = spyOn(assistant, 'listMessages')
  const s = await renderShell(
    projectManifest({ ...client, assistant }),
    112,
    32,
  )
  try {
    expect(s.screen()).toContain('Steer')
    await s.key('a')
    await s.key('RETURN')
    await s.frame()
    expect(s.store.getState().pathname).toBe('/execution')
    const calls = list.mock.calls.length
    await act(async () => {
      launcher.control().respond('abc', false)
      launcher.control().respond('def', false)
    })
    await s.frame()
    expect(s.screen()).toContain('abcdef')
    expect(list.mock.calls.length).toBe(calls)
    await s.key('b')
    await s.key('RETURN', true)
    const messages = async () =>
      (await client.assistant.listMessages(session.id)).items.filter(
        (m) => m.role === 'user',
      )
    const sent = await messages()
    expect(sent.map((m) => [m.text, m.delivery, m.state.status])).toEqual([
      ['initial', 'steer', 'running'],
      ['a', 'steer', 'running'],
      ['b', 'queue', 'queued'],
    ])
    expect(sent[1]?.turnId).toBe(first.turnId)
    const rows = s.screen().split('\n')
    const queued = rows.findIndex((line) => line.includes('Queued'))
    const width = s.ui.renderer.root.findDescendantById('SidePanel')?.width ?? 0
    expect(queued).toBeGreaterThan(0)
    expect(rows[queued]?.indexOf('Queued')).toBe(width - 7)
    expect(rows[queued - 1]?.indexOf('b')).toBe(width - 3)
    await s.key('c')
    await s.click('Stop ')
    expect((await messages()).map((m) => m.state.status)).toEqual([
      'stopped',
      'stopped',
      'running',
    ])
    expect(s.screen()).toContain('Steer')
    await s.click('Stop ')
    expect(s.screen()).toContain('Send')
    expect(s.screen()).not.toContain('Steer')
    expect(s.screen()).toContain('Stopped')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('c')
    await s.click('Send')
    await s.key('d')
    await s.click('Steer')
    await s.key('e')
    await s.click('Queue')
    expect(
      (await messages()).slice(-3).map((m) => [m.text, m.delivery]),
    ).toEqual([
      ['c', 'steer'],
      ['d', 'steer'],
      ['e', 'queue'],
    ])
  } finally {
    list.mockRestore()
    s.close()
    await client.close()
  }
})

test('Assistant wraps long user text inside a right-aligned bubble', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const message =
    'Which signals should I inspect first when debugging a framing error?'
  await client.assistant.saveDraft(message)
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.key('RETURN')
    await s.frame()
    const width = s.ui.renderer.root.findDescendantById('SidePanel')?.width ?? 0
    const rows = s
      .screen()
      .split('\n')
      .map((row) => row.slice(0, width))
    const first = rows.findIndex((row) => row.includes('Which'))
    const last = rows.findIndex((row) => row.includes('error?'))
    expect(first).toBeGreaterThan(0)
    expect(last).toBeGreaterThan(first)
    const wrapped = rows.slice(first, last + 1)
    expect(wrapped.map((row) => row.trim()).join(' ')).toBe(message)
    const left = width - 1 - Math.round((width - 2) * 0.85) + 1
    for (const row of wrapped) expect(row.search(/\S/)).toBe(left)
    expect(rows[first - 1]?.trim()).toMatch(/^\u2500+$/)
    expect(rows[last + 1]?.trim()).toBe('')
  } finally {
    s.close()
    await client.close()
  }
})

for (const choice of ['Cancel', 'Apply'] as const) {
  test(`Assistant previews a change on demand and handles ${choice} inline`, async () => {
    const launcher = createMockLauncher('empty')
    const client = await launcher.openProject('/demo')
    await client.assistant.saveDraft('Preview a UART step change')
    const assistant = { ...client.assistant }
    const preview = spyOn(assistant, 'getConfirmationDiff')
    const confirm = spyOn(assistant, 'confirm')
    const s = await renderShell(
      projectManifest({ ...client, assistant }),
      135,
      36,
    )
    try {
      await s.key('RETURN')
      await s.frame()
      expect(s.screen()).toContain('Read UART/STEP.md')
      expect(s.screen()).toContain('Validate configuration')
      expect(s.screen()).toContain('Update UART/STEP.md?')
      expect(preview.mock.calls.length).toBe(0)
      await s.click('View diff')
      await s.frame()
      expect(s.screen()).toContain('steps/UART/STEP.md')
      expect(s.screen()).toContain('-mode: manual')
      expect(s.screen()).toContain('+mode: auto')
      const rows = s.screen().split('\n')
      const path = rows.find((row) => row.includes('steps/UART/STEP.md'))
      const change = rows.find((row) => row.includes('+mode: auto'))
      expect(change?.indexOf('+mode: auto')).toBe(
        (path?.indexOf('steps/UART/STEP.md') ?? -1) + 1,
      )
      expect(preview.mock.calls.length).toBe(1)
      await s.key('ESCAPE')
      expect(s.screen()).not.toContain('steps/UART/STEP.md')
      expect(confirm.mock.calls.length).toBe(0)
      await s.click(choice)
      await s.frame()
      expect(confirm.mock.calls).toHaveLength(1)
      expect(confirm.mock.calls[0]?.[0]).toBe(preview.mock.calls[0]?.[0])
      expect(confirm.mock.calls[0]?.[1]).toBe(
        choice === 'Apply' ? 'confirm' : 'cancel',
      )
      expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
      expect(s.screen()).not.toContain('View diff')
      expect(s.screen()).toContain(
        choice === 'Apply'
          ? 'Applied the sample change.'
          : 'The step is unchanged.',
      )
      expect(s.screen()).not.toContain('Stopped')
      const session = await client.assistant.getSession()
      const reply = (
        await client.assistant.listMessages(session.id)
      ).items.find((m) => m.role === 'assistant')
      expect(reply?.operations?.at(-1)?.status).toBe(
        choice === 'Apply' ? 'completed' : 'cancelled',
      )
    } finally {
      preview.mockRestore()
      confirm.mockRestore()
      s.close()
      await client.close()
    }
  })
}

test('Assistant requires a second confirmation for a destructive proposal', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const api = { ...client.assistant }
  await api.saveDraft('Preview a UART step change')
  const confirm = spyOn(api, 'confirm')
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...api,
        listMessages: async (id, page) => {
          const result = await api.listMessages(id, page)
          for (const m of result.items)
            if (m.state.status === 'confirmation') {
              Object.assign(m.state, {
                destructive: true,
                hasDiff: false,
                title: 'Replace execution?',
                description: 'Existing results will be replaced.',
                confirmLabel: 'Execute',
              })
            }
          return result
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).not.toContain('View diff')
    await s.click('Execute')
    await s.frame()
    expect(s.screen()).toContain('Confirm action')
    const rows = s.screen().split('\n')
    // Ignore the inline proposal visible behind the centered dialog.
    const title = rows.findIndex(
      (row) => row.lastIndexOf('Replace execution?') > 1,
    )
    expect(title).toBeGreaterThan(0)
    const left = rows[title]?.lastIndexOf('Replace execution?') ?? -1
    expect(
      rows[title + 2]?.lastIndexOf('Existing results will be replaced.'),
    ).toBe(left)
    // One blank row and the top of the Cancel focus ring precede the buttons.
    expect(rows[title + 5]?.slice(left)).toMatch(/Cancel\s+.*Execute/)
    await s.key('RETURN')
    await s.frame()
    expect(confirm.mock.calls.length).toBe(0)
    expect(s.screen()).not.toContain('Confirm action')
    await s.click('Execute')
    await s.frame()
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect(confirm.mock.calls.length).toBe(1)
    expect(confirm.mock.calls[0]?.[1]).toBe('confirm')
  } finally {
    confirm.mockRestore()
    s.close()
    await client.close()
  }
})

test('Assistant toolbar restores drafts, model and background replies by conversation', async () => {
  const l = createMockLauncher('flow-tree')
  const c = await l.openProject('/demo')
  const first = await c.assistant.getSession()
  await c.assistant.saveDraft('Inspect UART')
  const s = await renderShell(projectManifest(c), 135, 36)
  try {
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain(cod.history)
    await s.click('uart')
    await s.frame()
    expect(s.screen()).toContain('Search connections or models')
    for (const k of 'gateway') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect((await c.assistant.getSession()).modelOverride).toBe(
      'gateway/vendor/demo',
    )
    await s.key('F7')
    await s.key('a')
    l.control().rejectNext()
    await s.click(cod.add, 0)
    await s.frame()
    expect((await c.assistant.getSession()).id).toBe(first.id)
    expect(s.screen()).toContain('Simulated rejection')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('a')
    await s.click(cod.add, 0)
    await s.frame()
    const second = await c.assistant.getSession()
    expect(second.id).not.toBe(first.id)
    expect(second.modelOverride).toBeNull()
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('')
    await s.key('b')
    await act(async () => l.control().respond('Late reply', true, first.id))
    await s.frame()
    expect(s.screen()).not.toContain('Late reply')
    await s.click(cod.history, 0)
    await s.frame()
    expect(s.screen()).toContain('Search conversations')
    for (const k of 'inspect') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect((await c.assistant.getSession()).id).toBe(first.id)
    expect(s.screen()).toContain('Late reply')
    expect(s.screen()).toContain('vendor/demo')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('a')
    await s.click('vendor/demo')
    await s.frame()
    await s.click('Default (demo/uart)')
    await s.frame()
    expect((await c.assistant.getSession()).modelOverride).toBeNull()
    expect(await c.assistant.getDraft()).toBe('a')
    await s.click(cod.history, 0)
    await s.frame()
    await s.click('New conversation')
    await s.frame()
    expect((await c.assistant.getSession()).id).toBe(second.id)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('b')
  } finally {
    s.close()
    await c.close()
  }
})

test('Home handles /model and /new locally without submitting a model request', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const first = await c.assistant.getSession()
  await c.assistant.saveDraft('/model')
  const s = await renderShell(projectManifest(c), 110, 32)
  try {
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('Search connections or models')
    await s.click('demo-chat')
    await s.frame()
    expect((await c.assistant.getSession()).modelOverride).toBe(
      'personal/demo-chat',
    )
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('assistant-prompt')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('/new')
    })
    await s.frame()
    await s.key('RETURN')
    await s.frame()
    expect((await c.assistant.getSession()).id).not.toBe(first.id)
    expect((await c.assistant.listMessages(first.id)).items).toEqual([])
    expect(s.store.getState().pathname).toBe('/')
    await act(async () => {
      await c.assistant.switchSession(first.id)
    })
    expect(await c.assistant.getDraft()).toBe('')
  } finally {
    s.close()
    await c.close()
  }
})

test('Assistant keeps input literal and renders Markdown, tables and diagrams in replies', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  await client.assistant.saveDraft('**UART**')
  const s = await renderShell(projectManifest(client), 135, 52)
  try {
    await s.key('RETURN')
    await s.frame()
    const control = launcher.control()
    await act(async () =>
      control.respond(
        '## Report\n\n**Check**\n\n| Port | Rate |\n|---|---|\n| TX | 9600 |\n\n~~~verilog\nwire tx;\n~~~\n\n~~~mermaid\nflowchart LR\n A[Host] --> B[UART]\n',
        false,
      ),
    )
    await s.frame()
    expect(s.screen()).toContain('**UART**')
    expect(s.screen()).toContain('Report')
    expect(s.screen()).not.toContain('## Report')
    expect(s.screen()).not.toContain('**Check**')
    expect(s.screen()).toContain('TX \u2502 9600')
    expect(s.screen()).toContain('wire tx;')
    expect(s.screen()).toContain('flowchart LR')
    expect(s.screen()).not.toContain('Unable to render diagram')
    await act(async () =>
      control.respond(
        "~~~\n\n~~~wavedrom\n{signal:[{name:'uart_clk',wave:'p.'}]}\n~~~",
      ),
    )
    await s.frame()
    expect(s.screen()).toContain('Host')
    expect(s.screen()).not.toContain('flowchart LR')
    expect(s.screen()).toContain('uart_clk')
    expect(s.screen()).not.toContain('Unable to render diagram')
  } finally {
    s.close()
    await client.close()
  }
})

for (const action of ['retry', 'select_model', 'reconnect', 'wait'] as const) {
  test(`Held Assistant request offers the matching recovery action: ${action}`, async () => {
    const client = await createMockLauncher('flow-tree').openProject('/demo')
    const calls: string[] = []
    const c: ProjectClient = {
      ...client,
      connections: {
        ...client.connections,
        async retryRequest(id) {
          calls.push(id)
        },
      },
      assistant: {
        ...client.assistant,
        async listMessages(id, page) {
          const result = await client.assistant.listMessages(id, page)
          const reply = result.items.find((m) => m.role === 'assistant')
          if (reply)
            reply.state = {
              status: 'held',
              request: {
                requestId: 'original',
                connectionId: 'demo',
                model: 'demo/vendor/uart',
                reason: 'Provider unavailable.',
                action,
                ...(action === 'wait'
                  ? {
                      retryAt: '2030-01-02T00:05:00Z',
                      quotaResetAt: '2030-01-02T00:01:00Z',
                    }
                  : {}),
              },
            }
          return result
        },
      },
    }
    const s = await renderShell(projectManifest(c), 135, 40)
    try {
      await s.key('x')
      await s.key('RETURN')
      await s.frame()
      expect(s.screen()).toContain('Connection: demo')
      expect(s.screen()).toContain('Model: vendor/uart')
      if (action === 'wait') {
        expect(s.screen()).toContain('Quota resets:')
        expect(s.screen()).toContain('Next retry:')
        expect(s.screen()).not.toContain('Retry')
      } else if (action === 'retry') {
        await s.click('Retry')
        expect(calls).toEqual(['original'])
      } else if (action === 'select_model') {
        await s.click('Select model')
        await s.frame()
        expect(s.screen()).toContain('Search connections or models')
      } else {
        await s.click('Reconnect')
        await s.frame()
        expect(s.screen()).toContain('User / Connections / demo')
      }
    } finally {
      s.close()
      await client.close()
    }
  })
}

test('Assistant shows a held or failed reply even without any streamed text', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const api = client.assistant
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...api,
        listMessages: async (id, page) => {
          const result = await api.listMessages(id, page)
          const reply = result.items.find((m) => m.role === 'assistant')
          if (reply)
            result.items.push(
              {
                ...reply,
                id: 'hold',
                state: {
                  status: 'held',
                  request: {
                    requestId: 'r',
                    connectionId: 'c',
                    model: 'm',
                    action: 'select_model',
                    reason: 'Choose a model.',
                  },
                },
              },
              {
                ...reply,
                id: 'failure',
                state: { status: 'failed', reason: 'Cannot reach provider.' },
              },
            )
          return result
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.key('x')
    await s.key('RETURN')
    await s.frame()
    for (const label of [
      'Held',
      'Choose a model.',
      'Failed',
      'Cannot reach provider.',
    ])
      expect(s.screen()).toContain(label)
  } finally {
    s.close()
    await client.close()
  }
})

test('Assistant follows streaming replies only while reading the bottom of a long conversation', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const { id: sessionId } = await client.assistant.getSession()
  const control = launcher.control()
  const turns = Number(process.env.Q3_CHAT_BENCH || 28)
  for (let i = 0; i < turns; i++) {
    await client.assistant.send({
      sessionId,
      message: `Review module ${i}`,
      context: { workbench: 'home' },
    })
    control.respond(
      '## UART ' +
        i +
        '\n\nCheck **baud rate** and parity.\n\n| Port | Rate |\n|---|---|\n| TX | 9600 |',
    )
  }
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.key('x')
    const start = performance.now()
    await s.key('RETURN')
    await s.frame()
    const opened = performance.now() - start
    const samples: number[] = []
    const n = process.env.Q3_CHAT_BENCH ? 80 : 4
    for (let i = 0; i < n; i++) {
      const before = performance.now()
      await act(async () => {
        control.respond(`line ${i}\n`, false)
      })
      await s.frame()
      samples.push(performance.now() - before)
    }
    if (process.env.Q3_CHAT_BENCH) {
      samples.sort((a, b) => a - b)
      console.log({ turns, opened, p50: samples[40], p95: samples[76] })
    }
    expect(s.screen()).toContain(`line ${n - 1}`)
    await act(async () => {
      for (let i = 0; i < 5; i++) await s.ui.mockMouse.scroll(8, 10, 'up')
    })
    await s.frame()
    const visible = () =>
      s
        .screen()
        .split('\n')
        .slice(5, 20)
        .map((line) => line.slice(0, 36))
    const before = visible()
    expect(
      before.some((row) => row.includes('UART') || row.includes('line ')),
    ).toBe(true)
    await act(async () => {
      control.respond(`${'more\n'.repeat(35)}final line`, false)
    })
    await s.frame()
    expect(visible()).toEqual(before)
    expect(s.screen()).not.toContain('final line')
    await act(async () => {
      for (let i = 0; i < 50; i++) await s.ui.mockMouse.scroll(8, 10, 'down')
    })
    await s.frame()
    await act(async () => {
      control.respond('\nresponse complete')
    })
    await s.frame()
    expect(s.screen()).toContain('response complete')
    if (!process.env.Q3_CHAT_BENCH) {
      for (let i = 0; i < 9; i++) {
        await act(async () => {
          for (let j = 0; j < 55; j++) await s.ui.mockMouse.scroll(8, 10, 'up')
        })
        await s.frame()
      }
      expect(s.screen()).toContain('Review module 0')
    }
  } finally {
    s.close()
    await client.close()
  }
}, 30000)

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
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const s = await renderShell(projectManifest(client), 65, 24)
  try {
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
      for (let i = 1; i <= 10; i++)
        launcher.control().problem({
          id: `missing-tool-${i}`,
          severity: 'error',
          code: 'missing',
          message: 'Not installed',
          affected: `Synth ${i}`,
          scope: {},
          target: { kind: 'tool', tool: 'synth' },
          actions: [],
        })
    })
    await s.frame()
    expect(s.screen()).toContain(`${cod.error} 10`)
    await s.click(cod.error)
    expect(s.screen()).toContain('Synth 1 — Not installed')
    await act(async () => {
      for (let i = 0; i < 12; i++) await s.ui.mockMouse.scroll(12, 19, 'down')
    })
    await s.frame()
    expect(s.screen()).toContain('Synth 10 — Not installed')
  } finally {
    s.close()
    await client.close()
  }
})

test('File Quit closes the renderer', async () => {
  const s = await renderShell()
  try {
    await s.click('File')
    expect(
      s
        .screen()
        .split('\n')
        .find((line) => line.includes('Quit')),
    ).toContain(`${md.apple_keyboard_control}C`)
    await s.click('Quit')
    expect(s.ui.renderer.isDestroyed).toBe(true)
  } finally {
    if (!s.ui.renderer.isDestroyed) s.close()
  }
})

test('Status bar keeps the selected flow history across workbenches and reopening', async () => {
  const launcher = createMockLauncher('active')
  const client = await launcher.openProject('/demo')
  const snapshot = await client.getSnapshot()
  const selected = snapshot.selectedFlow
  const current = snapshot.execution?.execution
  if (!selected || !current) throw Error('Missing flow')
  const completed = {
    ...current,
    status: 'completed' as const,
    progress: {
      ...current.progress,
      total: 3,
      completed: 3,
      running: 0,
      pending: 0,
    },
  }
  const other = {
    ...selected,
    flow: {
      ...selected.flow,
      key: {
        ...selected.flow.key,
        source: { kind: 'site' as const, siteId: 'shared' },
      },
    },
  }
  let selection = selected
  client.getSnapshot = async () => ({
    ...snapshot,
    selectedFlow: selection,
    execution: null,
  })
  client.execution.listExecutions = async ({ flow }) => ({
    items: flow.source.kind === 'project' ? [completed] : [],
  })
  const manifest = projectManifest(client)
  const s = await renderShell(manifest)
  const status = () => s.screen().split('\n')[29]
  try {
    expect(status()).toContain('Completed 3/3')
    await s.click('View')
    await s.click('Flow Manager')
    expect(status()).toContain('Completed 3/3')
    selection = other
    await act(async () => launcher.control().setConnection('connected'))
    await s.frame()
    expect(status()).toContain('Ready')
    selection = selected
    await act(async () => launcher.control().setConnection('connected'))
    await s.frame()
    expect(status()).toContain('Completed 3/3')
  } finally {
    s.close()
  }
  const reopened = await renderShell(manifest)
  try {
    expect(reopened.screen().split('\n')[29]).toContain('Completed 3/3')
  } finally {
    reopened.close()
  }
})
test('Status bar shows recorded progress and tooltip to observers', async () => {
  const launcher = createMockLauncher('active')
  await launcher.openProject('/demo')
  const client = await launcher.openProject('/demo')
  const s = await renderShell(projectManifest(client))
  try {
    expect(client.info.access).toBe('read_only')
    expect(s.screen().split('\n')[29]).toContain(`Running 2/7  ${cod.error}`)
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
    expect(s.screen()).toMatch(/Completed +2/)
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

test('F6 can wrap from Manage Flows to the first flow after delayed discovery', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const current = (await client.getSnapshot()).execution?.execution
  if (!current) throw Error('Expected a running flow')
  await client.execution.pause(current.id)
  await client.workflow.selectFlow({ source: { kind: 'user' }, id: 'quick' })
  const list = client.workflow.listFlows
  const late = Promise.withResolvers<void>()
  client.workflow.listFlows = async () => {
    await late.promise
    return list()
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    expect(s.screen().split('\n')[0]).toContain('Quick Check')
    await s.key('F6')
    expect(s.screen()).toContain('Loading flows')
    expect(s.screen()).toContain('Manage Flows')
    await act(async () => late.resolve())
    await s.frame()
    await s.frame()
    expect(s.screen()).toContain('project/uart')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen().split('\n')[0]).toContain('UART Design Flow')
    expect((await client.getSnapshot()).selectedFlow?.flow.key.id).toBe('uart')
  } finally {
    late.resolve()
    s.close()
  }
})

test('F6 refreshes flows and pauses only after confirming a switch', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const list = mock(client.workflow.listFlows)
  const pause = mock(client.execution.pause)
  const select = mock(client.workflow.selectFlow)
  client.workflow.listFlows = list
  client.execution.pause = pause
  client.workflow.selectFlow = select
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    expect(s.screen().split('\n')[0]).toContain('UART Design Flow')
    await s.key('F6')
    expect(s.screen()).toContain('Quick Check')
    expect(s.screen().indexOf('Manage Flows')).toBeGreaterThan(
      s.screen().indexOf('ASIC Signoff'),
    )
    await s.click('Quick Check')
    await s.click('Cancel')
    expect(pause).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    await s.click('UART Design Flow')
    expect(list).toHaveBeenCalledTimes(2)
    await s.click('Quick Check')
    await s.click('Pause and switch')
    await s.frame()
    expect(pause).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith({
      source: { kind: 'user' },
      id: 'quick',
    })
    expect(s.screen().split('\n')[0]).toContain('Quick Check')
    expect((await client.getSnapshot()).execution?.execution.status).toBe(
      'paused',
    )
  } finally {
    s.close()
  }
})

test('a pause conflict leaves the original flow selected and never attempts the switch', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const select = mock(client.workflow.selectFlow)
  client.workflow.selectFlow = select
  client.execution.pause = async () => {
    throw Error('Execution changed before pause')
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.key('F6')
    await s.click('Quick Check')
    await s.click('Pause and switch')
    expect(s.screen()).toContain('Execution changed before pause')
    await s.key('ESCAPE')
    expect(s.screen().split('\n')[0]).toContain('UART Design Flow')
    expect(select).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('read-only Flow selector keeps Manage Flows available without switching', async () => {
  const client =
    await createMockLauncher('review-read-only').openProject('/demo')
  const select = mock(client.workflow.selectFlow)
  const pause = mock(client.execution.pause)
  client.workflow.selectFlow = select
  client.execution.pause = pause
  const s = await renderShell(projectManifest(client), 122, 32)
  try {
    await s.key('F6')
    expect(s.screen()).toContain('Read-only')
    const check = mock(client.tools.check)
    client.tools.check = check
    await s.click('Check tools')
    expect(check).not.toHaveBeenCalled()
    await s.click('Quick Check')
    await s.click('Manage Flows')
    await s.frame()
    expect(s.screen()).toContain('uart/FLOW.md')
    expect(select).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('Flow Manager browses definitions without selecting another execution flow', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const before = (await client.getSnapshot()).selectedFlow
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('Project')
    expect(s.screen().split('\n').slice(1).join('\n')).not.toContain(
      `${cod.type_hierarchy} UART Design Flow`,
    )
    await s.key('ARROW_RIGHT')
    await s.key('ARROW_RIGHT')
    await s.key('ARROW_DOWN')
    await s.key('ARROW_DOWN')
    expect(s.screen()).toContain('quick/FLOW.md')
    await s.key('ARROW_LEFT')
    await s.key('RETURN')
    expect(s.screen()).not.toContain(`${cod.type_hierarchy} Quick Check`)
    await s.key('RETURN')
    await s.click('Quick Check')
    expect(s.screen()).toContain('quick/FLOW.md')
    await s.click('ASIC Signoff')
    expect(s.screen()).toContain('read-only')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    expect(s.screen()).toContain('sta/STEP.md')
    expect(s.screen()).not.toContain('Dependencies')
    await s.click(cod.close)
    expect(s.screen()).not.toContain('Sites / silicon')
    await s.click('View')
    await s.click('Explorer')
    expect(s.screen()).toContain('Sites / silicon')
    expect((await client.getSnapshot()).selectedFlow).toEqual(before)
  } finally {
    s.close()
  }
})

test('Flow Manager opens from the title bar with an empty project', async () => {
  const s = await renderShell(routeManifest, 90, 24)
  try {
    await s.click('Flow')
    await s.click('Manage Flows')
    await s.frame()
    expect(s.screen()).toContain('No flows found.')
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Select a definition.')
    await s.click('Problems')
    expect(s.screen()).toContain('No problems to display.')
    await s.click('Details')
    await s.click('Flows')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('No stages found.')
  } finally {
    s.close()
  }
})

test('Definition editor colors YAML, retains unsaved edits and protects site files', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    expect(s.screen()).toMatch(/1 +---/)
    await s.click('name: UART')
    const editor = () => s.ui.renderer.currentFocusedEditor
    const initial = editor()?.plainText
    expect(initial).toContain('name: UART')
    for (let i = 0; i < 80 && !editor()?.getLineHighlights(1).length; i++) {
      await act(async () => {
        await Bun.sleep(50)
      })
    }
    expect(editor()?.getLineHighlights(1).length).toBeGreaterThan(0)
    await s.frame()
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        (span) =>
          span.text.includes('display_name') &&
          span.fg.equals(RGBA.fromHex('#7aa2f7')),
      ),
    ).toBe(true)
    expect(
      spans.some(
        (span) =>
          span.text.includes('UART') && span.fg.equals(RGBA.fromHex('#9ece6a')),
      ),
    ).toBe(true)
    await s.key('x')
    const edited = editor()?.plainText
    expect(edited).not.toBe(initial)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('Quick Check')
    expect(s.screen()).not.toContain('* quick/FLOW.md')
    await s.click('UART Design Flow', 1, 1)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('stages:')
    expect(editor()?.plainText).toBe(edited)
    await s.click('ASIC Signoff')
    await s.click('name: ASIC')
    const locked = editor()?.plainText
    expect(locked).toContain('ASIC Signoff')
    await s.key('x')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('blocked')
    })
    await s.frame()
    expect(editor()?.plainText).toBe(locked)
  } finally {
    s.close()
  }
}, 20000)

test('Definition editor previews unsaved content, saves explicitly and jumps to invalid YAML', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 160, 40)
  const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } } as const
  const saved = () => client.workflow.getDefinition(key)
  const original = await saved()
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected focused editor')
    const content =
      '---\ndisplay_name: Logic only\nstages: [rtl]\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.frame()
    expect(s.screen()).not.toContain('dv.lint')
    expect((await saved()).content).toBe(original.content)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    expect((await saved()).content).toBe(content)
    expect(s.screen()).not.toContain('* uart/FLOW.md')
    await act(async () => {
      editor.setText(
        '---\ndisplay_name: Broken\nstages: []\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n',
      )
    })
    await s.frame()
    await s.click('Save')
    expect(s.screen()).toContain('Invalid')
    expect(s.screen()).toContain('stages must NOT have fewer')
    expect((await saved()).content).toBe(content)
    await s.click('uart/FLOW.md:3')
    expect(s.ui.renderer.currentFocusedEditor?.logicalCursor.row).toBe(2)
    expect(editor.plainText).toContain('Broken')
  } finally {
    s.close()
  }
}, 20000)

test('Definition editor keeps edits made while Save is pending and uses the returned revision', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const write = client.workflow.saveDefinition
  const pending = Promise.withResolvers<void>()
  const writes: string[] = []
  client.workflow.saveDefinition = async (req) => {
    writes.push(req.content)
    await pending.promise
    return write(req)
  }
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    node.setCursor(1, 15)
    await s.key('x')
    const first = node.plainText
    await s.key('s', true)
    expect(writes).toEqual([first])
    await s.key('y')
    const second = node.plainText
    await act(async () => {
      pending.resolve()
      await Bun.sleep(5)
    })
    await s.frame()
    expect(node.plainText).toBe(second)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    expect(writes).toEqual([first, second])
    expect(s.screen()).not.toContain('* uart/FLOW.md')
  } finally {
    pending.resolve()
    s.close()
  }
}, 20000)

test('Definition editor completes a stage ID without losing focus or saving', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 140, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    await act(async () => {
      node.setText('---\nstages:\n  - rt\n---')
      node.setCursor(2, 6)
    })
    await s.key(' ', true)
    await s.frame()
    expect(s.screen()).toContain('rtl')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.key('TAB')
    await s.frame()
    expect(node.plainText).toBe('---\nstages:\n  - rtl\n---')
    await act(async () => {
      node.setText('---\n\n---')
      node.setCursor(1, 0)
    })
    for (const key of ['d', 's', 'c']) await s.key(key)
    await s.frame()
    expect(s.screen()).toContain('description:')
    await s.key('RETURN')
    expect(node.plainText).toBe('---\ndsc\n\n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.frame()
    expect(s.screen()).not.toContain('description:')
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndsc\n  \n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await act(async () => {
      node.setText('---\ndsc\n---')
      node.setCursor(1, 3)
    })
    await s.key(' ', true)
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndescription: \n---')
    await act(async () => {
      node.setText(
        '---\nstages:\n  - rtl:\n      overrides:\n        lint:\n          gate:\n---',
      )
      node.setCursor(5, 15)
    })
    await s.key(' ')
    await s.frame()
    expect(s.screen()).toContain('unattended')
    await s.key('ARROW_DOWN')
    await s.key('ESCAPE')
    await s.frame()
    expect(s.screen()).not.toContain('unattended')
    expect(node.plainText).toContain('gate: \n')
    await s.key(' ', true)
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('gate: auto\n')
    await act(async () => {
      node.setText(
        '---\nstages:\n  - dv:\n      drop: [formal]\n      overrides:\n        sim: {gate: auto}\n---',
      )
      node.setCursor(4, 16)
    })
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(8)
    expect(s.screen()).toContain('lint:')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(10)
    expect(s.screen()).toContain('run_after:')
    await s.key('ESCAPE')
    const padding = `# ${'x'.repeat(100)}\n`
    await act(async () => {
      node.setText(
        `---\nstages:\n  - dv:\n      overrides:\n        sim: {gate: manual}\n${padding.repeat(90)}      drop: [formal]\n---`,
      )
      node.setCursor(3, 16)
      await Bun.sleep(300)
    })
    await s.key('RETURN')
    for (let i = 0; i < 30 && !s.screen().includes('lint:'); i++) {
      await act(async () => {
        await Bun.sleep(20)
      })
      await s.frame()
    }
    expect(s.screen()).toContain('lint:')
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer New remains a draft until Save and supports confirmed deletion', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 160, 40)
  const exists = async () =>
    (await client.workflow.listDefinitions('flow')).some(
      (d) => d.key.id === 'sample',
    )
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('New')
    expect(s.screen()).toContain('New flow')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('sample')
    })
    await s.frame()
    await s.click('Open draft')
    await s.frame()
    expect(s.screen()).toContain('* sample/FLOW.md')
    expect(await exists()).toBe(false)
    await s.click('Quick Check')
    await s.click('sample')
    await s.frame()
    expect(s.screen()).toContain('schema_version')
    await s.click('Save')
    await s.frame()
    expect(await exists()).toBe(true)
    expect(s.screen()).not.toContain('* sample/FLOW.md')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Delete this definition')
    expect(await exists()).toBe(true)
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect(await exists()).toBe(false)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer duplicates site steps to User and reports dependents on Delete', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    await s.click(cod.ellipsis)
    expect(s.screen()).not.toContain('Delete')
    await s.click('Duplicate')
    await s.frame()
    expect(s.screen()).toContain('Duplicate step')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('my_sta')
    })
    await s.frame()
    await s.key('TAB')
    await s.key('ARROW_RIGHT')
    await s.frame()
    await s.click('my_sta')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('my_sta/STEP.md')
    expect(
      (await client.workflow.listDefinitions('step')).some(
        (d) => d.key.id === 'my_sta' && d.key.source.kind === 'user',
      ),
    ).toBe(true)
    await s.click('RTL Generation')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Referenced by')
    expect(s.screen()).toContain('project / stage / rtl')
    await s.key('ESCAPE')
    expect(s.screen()).toContain('generate/STEP.md')
  } finally {
    s.close()
  }
}, 20000)
test('Definition editor leaves project files read-only for observers', async () => {
  const launcher = createMockLauncher('flow-tree')
  await launcher.openProject('/demo')
  const observer = await launcher.openProject('/demo')
  const s = await renderShell(projectManifest(observer), 130, 32)
  try {
    expect(observer.info.access).toBe('read_only')
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    const original = editor?.plainText
    expect(original).toContain('name: UART')
    await s.key('BACKSPACE')
    await s.key('x')
    expect(editor?.plainText).toBe(original)
    expect(s.screen()).toContain(`${cod.lock} uart/FLOW.md`)
  } finally {
    s.close()
  }
})
test('Explorer scrolls to the active step and opens its source', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 110, 16)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Project')
    await s.key('ARROW_RIGHT')
    await s.key('END')
    await s.frame()
    expect(s.screen()).toContain(`${cod.symbol_method} Static Timing`)
    expect(s.screen()).toContain('sta/STEP.md')
    await s.key('RETURN')
    expect(s.screen().split('\n')[15]).toContain('Definition source')
  } finally {
    s.close()
  }
})

test('Flow Manager opens Assistant with the unsaved definition and restores Explorer', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected editor')
    const content = '---\ndisplay_name: Draft\nstages: []\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.frame()
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    await s.key('x')
    await s.key('RETURN')
    const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } }
    expect(context).toMatchObject({
      workbench: 'flow_manager',
      definition: key,
      draft: { key, content },
    })
    await s.click('Explorer')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('View')
    await s.click(' Assistant', 2, 5)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Flow Manager selects diagram nodes independently of the open definition', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Dependencies')
    expect(s.screen()).not.toContain(`Dependencies ${cod.chevron_down}`)
    expect(s.screen()).toContain('Verification')
    expect(s.screen()).toMatch(/Type +Flow.*\n.*Name +UART Design Flow/)
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('Quick Check')
    expect(s.screen()).toContain('Local Checks')
    expect(s.screen()).not.toContain('RTL Design')
    await s.click('ASIC Signoff')
    await s.click('closure.sta')
    expect(s.screen()).toContain('closure.sta')
    await s.click('Runner')
    await s.key('ARROW_DOWN')
    await s.click('Parameters')
    await s.key('ARROW_RIGHT')
    await s.key('ARROW_RIGHT')
    expect(s.screen()).toMatch(/corner +slow/)
    expect(s.screen()).toContain('signoff/FLOW.md')
    await s.click('Flows')
    await s.click('Stages')
    await s.frame()
    expect(s.screen()).toContain('Sequence')
    await s.click('RTL Design')
    expect(s.screen()).toContain('rtl/STAGE.md')
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +RTL Design/)
    await s.click(' generate ')
    expect(s.screen()).toMatch(/Instance +generate/)
    expect(s.screen()).toMatch(/Type +Step.*\n.*Name +generate/)
    await s.key('e')
    expect(s.screen()).toMatch(/Reason +Sequence/)
    expect(s.screen()).toMatch(
      /Type +Dependency.*\n.*Name +spec \u2192 generate/,
    )
    await s.click('Stages')
    await s.click('Steps')
    await s.frame()
    await s.click('RTL Generation')
    expect(s.screen()).toContain('generate/STEP.md')
    expect(s.screen()).toMatch(/Type +Step.*\n.*Name +RTL Generation/)
    expect(s.screen()).toContain('Task Flow')
    await s.click(' generate ')
    expect(s.screen()).toMatch(/Invocation +generate/)
    expect(s.screen()).toMatch(/Type +Task.*\n.*Name +generate/)
  } finally {
    s.close()
  }
})

test('Invalid flow keeps its source and ignores a late preview', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const original = client.workflow.previewFlow
  const late = Promise.withResolvers<void>()
  client.workflow.previewFlow = async (request) => {
    if (request.flow.id === 'quick') await late.promise
    if (request.flow.id === 'signoff')
      return {
        resolved: null,
        diagnostics: [
          {
            severity: 'error',
            code: 'UNKNOWN_STAGE',
            message: 'Missing stage',
          },
        ],
      }
    return original(request)
  }
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Quick Check')
    await s.click('ASIC Signoff')
    await act(async () => late.resolve())
    await s.frame()
    expect(s.screen()).toContain('Invalid')
    expect(s.screen()).toContain('Missing stage')
    expect(s.screen()).toContain('signoff/FLOW.md')
    expect(s.screen()).not.toContain('Local Checks')
  } finally {
    late.resolve()
    s.close()
  }
})

test('Dependencies preserves the step and inspects separate constraints on one pair', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 170, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('dv.formal')
    const preview = s.screen().split('\n')
    const border = preview.findIndex((line) =>
      line.includes('\u256d\u2500 Verification'),
    )
    const rail = preview[border] ?? ''
    const crossing = rail.indexOf('\u2502', rail.indexOf('Verification'))
    expect(crossing).toBeGreaterThan(0)
    const xWire = Bun.stringWidth(rail.slice(0, crossing))
    await act(async () => {
      await s.ui.mockMouse.click(xWire, border)
    })
    await s.frame()
    expect(s.screen()).toContain('Artifact: generate')
    expect(s.screen()).toContain('RTL Generation (rtl.generate)')
    await s.click('Verification')
    expect(s.screen()).toMatch(/Definition +dv/)
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +Verification/)
    expect(s.screen()).toContain('3 items')
    await s.key('s')
    expect(s.screen()).toMatch(/Instance +dv.lint/)
    await s.key('s')
    expect(s.screen()).toMatch(/Definition +dv/)
    await s.click('\u2524 rtl.generate')
    const rows = s.screen().split('\n')
    const center = rows.findIndex((l) => l.includes('rtl.generate \u251c'))
    const line = rows[center] ?? ''
    const left = Bun.stringWidth(
      line.slice(0, line.indexOf('\u2524 rtl.generate')),
    )
    function cellsAt(y: number) {
      return (
        s.ui
          .captureSpans()
          .lines[y]?.spans.flatMap((span) =>
            Array(Bun.stringWidth(span.text)).fill(span),
          ) ?? []
      )
    }
    const active = cellsAt(center)[left + 2]
    const background = cellsAt(center)[left - 1]?.bg
    expect(active?.fg).toBeDefined()
    for (let y = center - 1; y <= center + 1; y++) {
      const cells = cellsAt(y)
      for (let col = left; col < left + 16; col++) {
        expect(cells[col]?.bg).toEqual(background)
        expect(cells[col]?.fg).toEqual(active.fg)
      }
    }
    const y = rows.findIndex((line) => line.includes('rtl.spec'))
    const row = rows[y] ?? ''
    const x = Bun.stringWidth(row.slice(0, row.indexOf('rtl.spec'))) + 4
    const idle = cellsAt(y + 2)[x]
    await act(async () => {
      await s.ui.mockMouse.moveTo(x, y + 2)
    })
    await s.frame()
    const hovered = cellsAt(y + 2)[x]
    expect(hovered.fg).not.toEqual(idle.fg)
    expect(hovered.fg).not.toEqual(active.fg)
    expect(hovered.bg).toEqual(background)
    await act(async () => {
      await s.ui.mockMouse.click(x, y + 2)
    })
    await s.frame()
    expect(s.screen()).toContain('Stage order')
    expect(cellsAt(y + 2)[x].fg).toEqual(active.fg)
    expect(cellsAt(y + 2)[x].bg).toEqual(background)
    await s.click('dv.sim')
    expect(s.screen()).toContain('dv.sim')
    await s.key('ARROW_UP')
    expect(s.screen()).toMatch(/Gate +Manual/)
    await s.key('e')
    expect(s.screen()).toContain('Artifact: spec')
    expect(s.screen()).toContain('Stage order')
    await s.click('\u2502 dv.lint')
    await s.key('e')
    await s.key('e')
    expect(s.screen()).toContain('Lint (dv.lint)')
    expect(s.screen()).toContain('Artifact: lint')
    expect(s.screen()).toContain('Reasons')
    await s.click(cod.screen_full)
    expect(s.screen()).toContain('Artifact: lint')
    await s.key('ESCAPE')
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('\u2502 dv.lint')
    expect(s.screen()).not.toContain('Artifact: lint')
    await s.click('Quick Check')
    expect(s.screen()).toContain('No dependencies.')
    expect(s.screen()).toContain('checks.syntax')
    expect(s.screen()).not.toContain('impl.synth')
  } finally {
    s.close()
  }
})

test('A short dependency viewport reveals the selected instance during navigation', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 116, 18)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.spec')
    for (let i = 0; i < 4; i++) await s.key('ARROW_DOWN')
    await s.frame()
    expect(s.screen()).toContain(' impl.timing ')
  } finally {
    s.close()
  }
})

test('Dependencies scrolls to reveal parallel nodes on narrow terminals', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 80, 30)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    expect(s.screen()).toContain(' rtl.spec ')
    await act(async () => {
      for (let i = 0; i < 7; i++) await s.ui.mockMouse.scroll(37, 8, 'down')
      for (let i = 0; i < 60; i++) await s.ui.mockMouse.scroll(37, 8, 'right')
    })
    await s.frame()
    expect(s.screen()).toContain('dv.formal')
  } finally {
    s.close()
  }
})

test('Details aligns wrapped fields and navigates nested groups', async () => {
  for (const width of [160, 84]) {
    const client = await createMockLauncher('flow-tree').openProject('/demo')
    const s = await renderShell(projectManifest(client), width, 52)
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.frame()
      await s.click('rtl.generate')
      await s.frame()
      const details = () => s.screen().split('\n').slice(37, -2).join('\n')
      expect(details()).toMatch(/Type +Step.*\n.*Name +RTL Generation/)
      expect(details()).toMatch(/Instance +rtl.generate/)
      expect(details()).toMatch(/Model +demo\/uart/)
      expect(details()).toContain('Source')
      const lines = s.screen().split('\n')
      const header = lines.findIndex(
        (l) => l.includes('Source') && l.includes('Project'),
      )
      const line = lines[header] ?? ''
      const x = Bun.stringWidth(line.slice(0, line.lastIndexOf('Project')))
      await act(async () => {
        await s.ui.mockMouse.moveTo(x + 1, header)
      })
      await act(async () => {
        await Bun.sleep(400)
      })
      await s.frame()
      await s.frame()
      expect(s.screen()).toContain('/demo/.q3studio/steps/generate/STEP.md')
      await s.click('Runner')
      await s.key('END')
      await s.frame()
      expect(details()).toContain('Checks')
      expect(details()).not.toContain('onFail')
      await s.key('ARROW_RIGHT')
      await s.key('ARROW_RIGHT')
      await s.frame()
      expect(details()).toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('ARROW_LEFT')
      expect(details()).not.toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('RETURN')
      expect(details()).not.toContain('[1]')
      await s.key('HOME')
      expect(details()).toContain('RTL Generation')
    } finally {
      s.close()
    }
  }
})

test('Settings edits one layer at a time and limits connections to User', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()

    expect(s.screen()).toContain('Overridden by This session')
    await s.click('  4  ', 2)
    expect(s.screen()).toContain(
      'How many worktrees can run at once in this project.',
    )
    expect(s.screen()).toContain('Overridden by This session')
    await s.click('Use inherited value')
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    expect(s.screen()).toContain('User / Execution')
    await s.click('View')
    await s.click('Assistant')
    expect(s.screen()).toContain('User *')
    await s.click('Apply')
    await s.frame()
    expect(s.screen()).toContain('Applied')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).toBeUndefined()
    await s.click('Connections')
    act(() => s.ui.mockInput.pressArrow('down'))
    await s.frame()
    await s.click('New connection')
    await s.click('API key')
    await s.key('x')
    expect(s.screen()).toContain('\u2022')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('Command')
  } finally {
    await s.close()
  }
})

test('Settings keeps ticket descriptions and budget errors visible across focus changes', async () => {
  const c = await createMockLauncher('empty').openProject('/demo')
  const s = await renderShell(projectManifest(c), 135, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tickets')
    await s.click('  6  ', 2)
    expect(s.screen()).toContain('Limit automated discussion turns per ticket.')
    expect(s.screen()).toContain('Inherited from Defaults')
    await s.click('Models')
    await s.click('Unset', 1, 10)
    await s.key('1')
    expect(s.screen()).toContain('Amount *')
    await s.click('Apply')
    await s.frame()
    function expectBudgetError() {
      const body = s.screen().split('\n').slice(0, -5).join('\n')
      expect(body).toContain('Currency (e.g. USD)')
      expect(body).toContain('Set both amount and currency')
    }
    expectBudgetError()
    await s.key('TAB')
    expectBudgetError()
  } finally {
    await s.close()
  }
})

test('Compact Settings validates edits and keeps the saved values on error', async () => {
  const c = await createMockLauncher('empty').openProject('/demo')
  const s = await renderShell(projectManifest(c), 65, 24)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()

    await s.click('This session')
    act(() => s.ui.mockInput.pressArrow('right'))
    await s.frame()
    expect(s.screen()).toContain('This session / Execution')
    await s.click('  2  ', 2)
    await s.key('0')
    await s.click('Apply')
    expect(s.screen()).toContain('must be >= 1')
    expect(
      (await c.settings.get('session')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).toBeUndefined()
    await s.click('Discard')
    await s.click('Models')
    expect(s.screen()).toContain('Default model')
  } finally {
    await s.close()
  }
})
test('Settings protects a draft when another project updates User', async () => {
  const l = createMockLauncher('empty')
  const c = await l.openProject('/demo')
  await l.initializeProject('/other')
  const other = await l.openProject('/other')
  const s = await renderShell(projectManifest(c))
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await act(async () => {
      await other.settings.apply({
        layer: 'user',
        revision: (await other.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 7,
          },
        ],
      })
    })
    await s.frame()
    expect(s.screen()).toContain('Settings changed')
    await s.click('Reload all')
    await s.frame()
    expect(s.screen()).not.toContain('Settings changed')
    expect(s.screen()).toContain('Use inherited value')
  } finally {
    await s.close()
  }
})

test('Settings creates a connection, assigns its model and configures a tool', async () => {
  const c = await createMockLauncher('active').openProject('/demo')
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('a')
    expect(s.screen()).not.toContain('Apply')
    expect(s.screen()).not.toContain('Model options')
    expect((await c.connections.list()).some((item) => item.id === 'a')).toBe(
      false,
    )
    await s.click('API key')
    await s.key('z')
    await s.key('RETURN')
    await s.frame()
    expect(
      (await c.connections.list()).find((item) => item.id === 'a')?.status,
    ).toBe('connected')
    expect(s.screen()).toContain('API key saved')
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.click('demo/uart')
    for (const k of ['a', '/', 'm']) await s.key(k)
    await s.click('Apply')
    await s.frame()
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('a/m')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Unset')
    await s.key('t')
    await s.click('Apply')
    await s.frame()
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[2] === 'cmd')
        ?.value,
    ).toBe('t')
  } finally {
    await s.close()
  }
})

test('Settings Assistant uses the selected scope and preserves pending edits', async () => {
  const client = await createMockLauncher('empty').openProject('/demo')
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('This session')
    await s.click('Tickets')
    await s.click('  6  ', 2)
    await s.key('9')
    await s.click('Settings   Assistant', 13)
    expect(s.screen()).toContain('Ask Assistant')
    await s.key('x')
    await s.key('RETURN')
    expect(context).toEqual({
      workbench: 'settings',
      layer: 'session',
      setting: 'tickets',
    })
    await s.click('Settings   Assistant')
    expect(s.screen()).toContain('This session *')
    expect(s.screen()).toContain('Discussion turns *')
    expect(s.screen()).toContain('This session / Tickets')
    await s.click('View')
    await s.click(' Assistant', 2, 5)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Subscription login retrieves a delayed private link, cancels and confirms removal without applying a settings draft', async () => {
  const c = await createMockLauncher('active').openProject('/demo')
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('b')
    await s.click('OpenAI')
    await s.click('ChatGPT')
    expect(s.screen()).not.toContain('API key')
    const list = c.connections.list
    let waiting = false
    c.connections.list = async () =>
      (await list()).map((c) =>
        waiting && c.id === 'b' ? { ...c, status: 'connecting' as const } : c,
      )
    c.connections.authenticate = async (req) => {
      expect(req.method).toBe('chatgpt')
      waiting = true
      const info = (await c.connections.list()).find(
        (c) => c.id === req.connectionId,
      )
      if (!info) throw Error('Missing saved connection')
      return info
    }
    c.connections.cancelAuthentication = async (id) => {
      expect(id).toBe('b')
      waiting = false
    }
    c.connections.reconnect = async (id) => {
      const info = (await c.connections.list()).find((item) => item.id === id)
      if (!info) throw Error('Missing saved connection')
      return {
        ...info,
        signIn: {
          url: 'https://auth.openai.com/example',
          instructions: 'Continue in browser',
        },
      }
    }
    await s.click('Sign in')
    await act(async () => {
      await Bun.sleep(550)
    })
    await s.frame()
    expect(s.screen()).toContain('Continue in browser')
    expect(s.screen()).toContain('https://auth.openai.com/example')
    await s.click('Cancel sign-in')
    await s.frame()
    expect(s.screen()).not.toContain('https://auth.openai.com/example')
    expect(
      (await c.connections.list()).find((item) => item.id === 'b')?.status,
    ).toBe('unauthenticated')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete connection "b"?')
    expect(s.screen()).toContain('Settings › Delete connection')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete connection "b"?')
    await s.key('RETURN')
    expect(s.screen()).toContain('Delete connection "b"?')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Settings › Delete connection')
    await s.key('RETURN')
    await s.click('Cancel')
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      true,
    )
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      false,
    )
    expect(s.screen()).not.toContain('Settings changed')
    await s.click('Execution')
    expect(s.screen()).toContain('Maximum parallel worktrees *')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).not.toBe(3)
  } finally {
    await s.close()
  }
})

test('Failed connection authentication leaves a retryable record and no visible key', async () => {
  const c = await createMockLauncher('active').openProject('/demo')
  const s = await renderShell(projectManifest(c), 85, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('x')
    const auth = c.connections.authenticate
    c.connections.authenticate = async () => {
      throw Error('private failure details')
    }
    await s.click('API key')
    for (const ch of 'xyz') await s.key(ch)
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('Connection saved.')
    expect(s.screen()).not.toContain('private failure details')
    expect(s.screen()).not.toContain('xyz')
    expect((await c.connections.list()).find((i) => i.id === 'x')?.status).toBe(
      'unauthenticated',
    )
    c.connections.authenticate = auth
    await s.click('API key')
    await s.key('y')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('API key saved')
  } finally {
    await s.close()
  }
})

test('Models groups by connection and keeps the complete selected reference until Apply', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Models')
    await s.frame()
    expect(s.screen()).not.toContain('vendor/demo')
    await s.click('Browse')
    await s.frame()
    expect(s.screen()).toContain('Search connections or models')
    expect(s.screen()).toContain('Settings \u203a Default model')
    for (const k of 'gateway') await s.key(k)
    expect(s.screen()).toContain('vendor/demo')
    expect(s.screen()).not.toContain('demo-chat')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('gateway/vendor/demo')
    const model = async () =>
      (await c.settings.get('user')).fields.find((f) => f.path[0] === 'llm')
        ?.value
    expect(await model()).toBe('demo/uart')
    await s.click('Apply')
    await s.frame()
    expect(await model()).toBe('gateway/vendor/demo')
    await s.click('Browse')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Search connections or models')
    await s.click('Browse')
    for (const k of 'chat') await s.key(k)
    await s.click('demo-chat')
    expect(s.screen()).toContain('personal/demo-chat')
    await s.click('Discard')
    expect(s.screen()).toContain('gateway/vendor/demo')
  } finally {
    await s.close()
  }
})
test('Models allows manual entry and retry after discovery fails', async () => {
  const c = await createMockLauncher('active').openProject('/demo')
  const list = c.connections.listModels
  let calls = 0
  c.connections.listModels = async () => {
    calls++
    throw Error('provider detail')
  }
  const s = await renderShell(projectManifest(c), 80, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    expect(calls).toBe(0)
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.frame()
    expect(s.screen()).toContain('Could not load models from demo.')
    expect(s.screen()).not.toContain('provider detail')
    await s.click('demo/uart')
    await s.key('x')
    await s.click('Use inherited value')
    expect(s.screen()).not.toContain('Default model *')
    expect(s.screen()).toContain('Inherited from User')
    await s.click('demo/uart')
    for (const k of 'demo/other') await s.key(k)
    expect(s.screen()).toContain('demo/other')
    c.connections.listModels = list
    await s.click('Retry')
    await s.frame()
    expect(s.screen()).not.toContain('Could not load')
    expect(s.screen()).toContain('demo/other')
    await s.click('Apply')
    await s.frame()
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('demo/other')
    await s.click('Use inherited value')
    expect(s.screen()).toContain('Default model *')
    await s.click('Apply')
    await s.frame()
    expect(s.screen()).toContain('Inherited from User')
  } finally {
    await s.close()
  }
})

test('Tools removes only local settings on Apply and keeps inherited values', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(c), 115, 54)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('SIM_MODE')
    expect(s.screen()).toContain('fast')
    expect(s.screen()).not.toContain('Setup script')
    await s.click('Advanced')
    expect(s.screen()).toContain('Setup script')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete "sim" from Project?')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete tool')
    await s.key('RETURN')
    await s.key('ESCAPE')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    const script = async () =>
      (await c.settings.get('project')).fields.find(
        (f) => f.path[1] === 'sim' && f.path[2] === 'setup_script',
      )
    expect((await script())?.value).toBeNull()
    expect(s.screen()).toContain('scripts/sim.sh')
    await s.click('Discard')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.click('  Apply  ', 3)
    await s.frame()
    expect((await script())?.value).toBeUndefined()
    expect((await script())?.inherited?.value).toBe('scripts/sim.sh')
    expect(s.screen()).not.toContain('Delete')
  } finally {
    await s.close()
  }
})

test('Check tools shows all outcomes from Flow and the palette without starting execution', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  let calls = 0
  c.tools.check = async () => {
    calls++
    return [
      { tool: 'lint', status: 'ready', stepIds: ['rtl.lint', 'rtl.build'] },
      { tool: 'verify', status: 'pending_worktree', stepIds: ['rtl.test'] },
      {
        tool: 'sim',
        status: 'blocked',
        reason: 'Missing simulator',
        stepIds: ['rtl.sim'],
      },
      {
        tool: 'syn',
        status: 'untrusted',
        source: 'setup.sh',
        revision: 'abc',
        stepIds: ['rtl.synth'],
      },
    ]
  }
  const execute = mock(c.execution.execute)
  c.execution.execute = execute
  const s = await renderShell(projectManifest(c), 115, 38)
  try {
    await s.key('F6')
    await s.frame()
    expect(s.screen().indexOf('Check tools')).toBeLessThan(
      s.screen().indexOf('Manage Flows'),
    )
    await s.click('Check tools')
    await s.frame()
    expect(calls).toBe(1)
    for (const label of [
      'Affected steps',
      'Ready',
      'rtl.lint, rtl.build',
      'Pending worktree',
      'Blocked',
      'Untrusted',
      'Missing simulator',
      'setup.sh',
    ])
      expect(s.screen()).toContain(label)
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Affected steps')
    await s.key('p', true)
    for (const k of 'check') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect(calls).toBe(2)
    expect(s.screen()).toContain('Affected steps')
    await s.click('Close')
    expect(s.screen()).not.toContain('Affected steps')
    expect(execute).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})
test('Tools discards an unsaved tool without losing a separate draft', async () => {
  const c = await createMockLauncher('active').openProject('/demo')
  const s = await renderShell(projectManifest(c), 90, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    expect(s.screen()).toContain('Tool ID')
    await s.click('Apply')
    await s.frame()
    const fields = (await c.settings.get('user')).fields
    expect(fields.some((f) => f.path[0] === 'tools' && f.path[1] === 't')).toBe(
      false,
    )
    expect(
      fields.find((f) => f.path[1] === 'max_parallel_worktrees')?.value,
    ).toBe(3)
  } finally {
    await s.close()
  }
})

test('Tool environment edits are scoped to one variable and reversible before Apply', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(c), 96, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tools')
    await s.click('sim')
    await s.click('Variable name')
    await s.key('x')
    await s.click(' Add')
    expect(s.screen()).toContain('x *')
    const rows = s.screen().split('\n')
    const row = rows.findIndex(
      (line) => line.includes('x *') && line.includes('Unset'),
    )
    expect(row).toBeGreaterThan(0)
    await s.click('Unset', 2, row)
    await s.key('a')
    await s.click('Apply')
    await s.frame()
    const local = async () =>
      (await c.settings.get('user')).fields.filter(
        (f) =>
          f.path[1] === 'sim' && f.path[2] === 'env' && f.value !== undefined,
      )
    expect((await local()).map((f) => f.value)).toContain('a')
    await s.click(cod.close, 0, row)
    await s.click('Discard')
    expect((await local()).length).toBe(2)
    await s.click(cod.close, 0, row)
    await s.click('Apply')
    await s.frame()
    expect((await local()).map((f) => f.value)).toEqual(['fast'])
  } finally {
    await s.close()
  }
})

test('Task Manager keeps call identity when sorting and loads history on demand', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const [first] = await client.tools.listCalls()
  if (!first) throw Error('Expected an active tool')
  const other = {
    ...first,
    id: 'other',
    worktree: '/work/second',
    cpuCores: 0,
    ramBytes: null,
  }
  const history = mock(client.tools.listHistory)
  const log = mock(client.tools.readLog)
  let context: unknown
  const c: ProjectClient = {
    ...client,
    tools: {
      ...client.tools,
      listCalls: async () => [
        other,
        { ...first, worktree: '/work/first', cpuCores: 2 },
      ],
      listHistory: history,
      readLog: (id, ...args) =>
        id === 'other'
          ? Promise.resolve({
              text: 'Second worktree output',
              previous: null,
              next: '1',
            })
          : log(id, ...args),
      getCall: async (id) =>
        id === 'other'
          ? {
              ...(await client.tools.getCall(first.id)),
              ...other,
              diagnostics: [
                {
                  severity: 'warning',
                  file: 'alu.sv',
                  line: 5,
                  message: 'Unused input',
                },
              ],
            }
          : client.tools.getCall(id),
    },
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 146, 40)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.frame()
    expect(history).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(s.screen()).toContain('N/A')
    expect(s.screen()).toContain('0.00')
    await s.click('second')
    expect(s.screen()).toContain('Second worktree output')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    expect(s.screen()).toContain(first.id)
    await s.key('ARROW_UP')
    await s.key('RETURN')
    expect(s.screen()).toContain('Second worktree output')
    await s.click('CPU')
    const table = s.screen().split('CPU')[1] ?? ''
    expect(table).toContain('first')
    expect(table.indexOf('first')).toBeLessThan(table.indexOf('second'))
    expect(s.screen()).toContain('Second worktree output')
    await s.click('Details')
    expect(s.screen()).toContain('/work/second')
    expect(s.screen()).toContain('warning: alu.sv: 5: Unused input')
    await s.key('F7')
    expect(s.screen()).toContain('Log time')
    await s.key('x')
    await s.key('RETURN')
    expect(context).toEqual({ workbench: 'task_manager', toolCallId: 'other' })
    await s.click('History')
    await s.frame()
    expect(history).toHaveBeenCalledTimes(1)
    expect(s.screen()).not.toContain('/work/second')
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager confirms an interrupt and opens the new call after Retry', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const call = (await client.tools.listCalls()).find(
    (c) => c.stepId === 'dv.sim',
  )
  if (!call) throw Error('Expected a running simulation')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.frame()
    await s.click(call.stepId)
    await s.frame()
    expect(s.screen()).toContain('UART loopback frame 640')
    await s.click('Interrupt')
    expect(s.screen()).toContain('Cancel')
    await s.key('RETURN')
    expect((await client.tools.getCall(call.id)).status).toBe('running')
    await s.click('Interrupt')
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect((await client.tools.getCall(call.id)).status).toBe('interrupted')
    await s.click('Retry')
    await s.frame()
    const next = (await client.tools.listCalls()).find(
      (c) => c.retryOf === call.id,
    )
    if (!next) throw Error('Missing retry')
    expect(s.screen()).toContain(next.id)
    expect(s.screen()).toContain('Tool calls')
    expect(s.screen()).not.toContain('UART loopback frame 640')
    await s.click('History')
    await s.click(call.stepId)
    await s.frame()
    expect(s.screen()).toContain('UART loopback frame 640')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat opens a read-only feed and keeps the selected thread beside private Assistant', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  let context: unknown
  const s = await renderShell(
    projectManifest({
      ...client,
      assistant: {
        ...client.assistant,
        send(req) {
          context = req.context
          return client.assistant.send(req)
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    expect(s.screen()).toContain('All messages')
    expect(s.screen()).not.toContain('Send')
    await s.click('Verify register')
    await s.frame()
    expect(s.screen()).toContain('Discuss')
    const flow = (await client.getSnapshot()).selectedFlow?.flow.key
    if (!flow) throw Error('Expected selected flow')
    const ticket = (await client.tickets.listTickets({ flow })).items.find(
      (t) => t.title.startsWith('Verify register'),
    )
    if (!ticket) throw Error('No ticket')
    const ticketId = ticket.id
    const first = (await client.tickets.listMessages({ ticketId })).items[0]
    await act(async () => {
      await client.tickets.sendMessage({
        ticketId,
        replyTo: first?.id,
        content: 'Review **fanout** again',
      })
    })
    await s.frame()
    expect(s.screen()).toContain('Review fanout again')
    await s.key('F7')
    await s.key('x')
    await s.key('RETURN')
    expect(context).toEqual({ workbench: 'group_chat', ticketId })
    expect(s.screen()).toContain('Review fanout again')
  } finally {
    s.close()
    await client.close()
  }
})
test('Group Chat filters questions and opens a step ticket using the selected revision', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Needs your reply')
    expect(s.screen()).toContain('UART parity')
    await s.click('UART parity')
    await s.frame()
    expect(s.screen()).toContain('Should the UART enable parity?')
    await s.click('New')
    await s.frame()
    await s.click('Select step')
    await s.click('rtl.spec')
    await s.click('Discuss')
    await s.click('Request Changes')
    await s.click('Describe the issue')
    for (const k of 'check') await s.key(k)
    await s.click('Create ticket')
    await s.frame()
    expect(s.screen()).not.toContain('Create ticket')
    expect(s.screen()).toContain('check')
    expect(s.screen()).toContain('User → rtl.spec')
    const ticket = (await client.getSnapshot()).pendingTickets.find(
      (t) => t.title === 'check',
    )
    if (!ticket) throw Error('Expected created ticket')
    expect(ticket.blocking).toBe(true)
    expect((await client.tickets.getTicket(ticket.id)).feedback).toMatchObject({
      intent: 'request_changes',
      target: { kind: 'step' },
    })
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat retains the opening message if management access changes before submit', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  let readOnly = false
  const create = mock(client.tickets.createFeedback)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, createFeedback: create },
      async getSnapshot(options) {
        const view = await client.getSnapshot(options)
        return readOnly ? { ...view, access: 'read_only' as const } : view
      },
    }),
    110,
    34,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('New')
    await s.click('Select step')
    await s.click('rtl.spec')
    await s.click('Describe the issue')
    for (const k of 'draft') await s.key(k)
    readOnly = true
    await s.click('Create ticket')
    expect(s.screen()).toContain('Another client manages this project.')
    expect(s.screen()).toContain('draft')
    expect(create).not.toHaveBeenCalled()
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat uses the chosen worktree when a step ran more than once', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Open ticket')
    expect(s.screen()).toContain('Discuss')
    await s.click('New')
    await s.frame()
    await s.click('Select step')
    await s.click('rtl.generate')
    expect(s.screen()).toContain('Select worktree')
    await s.click('Select worktree')
    await s.click('repair ')
    await s.click('Describe the issue')
    for (const k of 'reset') await s.key(k)
    await s.click('Create ticket')
    await s.frame()
    const snapshot = await client.getSnapshot()
    const flow = snapshot.selectedFlow?.flow.key
    if (!flow) throw Error('Missing selected flow')
    const ticket = (await client.tickets.listTickets({ flow })).items.find(
      (t) => t.title === 'reset',
    )
    if (!ticket) throw Error('Expected a new ticket')
    const record = await client.tickets.getTicket(ticket.id)
    const run = await client.execution.getStepRun(record.context.stepRunId)
    expect(run.worktree).toEndWith('/repair')
    expect(record.context.revision).toBe(run.revision)
    expect(record.context.workId).toBe(run.workId)
    expect(record.blocking).toBe(false)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat replies with a completed mention and keeps the draft across F7', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const send = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, sendMessage: send },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Verify register')
    await s.frame()
    await s.click('Reply')
    expect(s.screen()).toContain('Type a reply')
    for (const k of '@Ass') await s.key(k)
    await s.key('RETURN')
    expect(send).not.toHaveBeenCalled()
    expect(s.screen()).toContain('@Assistant')
    for (const k of 'check') await s.key(k)
    expect(s.screen()).toContain('@Assistant check')
    await s.key('F7')
    await s.frame()
    await s.click('@Assistant')
    await s.key('RETURN')
    await s.frame()
    expect(send).toHaveBeenCalledTimes(1)
    const request = send.mock.calls[0]?.[0]
    expect(request?.replyTo).toBeTruthy()
    expect(request?.mentions?.[0]?.participant.type).toBe('assistant')
    expect(s.screen()).toContain('Message or @mention')
  } finally {
    s.close()
    await client.close()
  }
})

test('Step Inspect opens the waiting invocation’s Group Chat ticket', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const list = client.execution.listInvocations
  client.execution.listInvocations = async (request, options) => {
    const page = await list(request, options)
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        status: 'waiting' as const,
        waitingQuestion: { questionId: 'q1', ticketId: 'parity' },
      })),
    }
  }
  const s = await renderShell(projectManifest(client), 135, 40)
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.click('RTL Generation')
    await s.frame()
    expect(s.screen().match(/Waiting for answer/g)).toHaveLength(1)
    await s.click('Log')
    await s.frame()
    expect(s.screen()).toContain('Task invocations')
    await s.click('Waiting for answer')
    await s.frame()
    expect(s.screen()).toContain('Should the UART enable parity?')
    expect(s.screen()).toContain('Reply')
  } finally {
    s.close()
    await client.close()
  }
})

async function escalationFixture(actions?: ('extend' | 'verify')[]) {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const state = new State('/demo', 'waiting')
  seed(state)
  const api = tickets(state)
  const ticket = need(state.tickets[0])
  ticket.escalation = {
    questionId: 'q1',
    reason: 'Repair limit reached',
    evidence: [],
    actions,
  }
  const submitAnswer = mock(api.submitAnswer)
  let observer = false
  const s = await renderShell(
    projectManifest({
      ...client,
      async getSnapshot(options) {
        const view = await client.getSnapshot(options)
        return observer ? { ...view, access: 'read_only' as const } : view
      },
      tickets: { ...api, submitAnswer },
    }),
    90,
    26,
  )
  return {
    ...s,
    ticket,
    submitAnswer,
    revoke: () => {
      observer = true
    },
    async open() {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('UART parity')
      await s.frame()
    },
    async close() {
      s.close()
      await client.close()
    },
  }
}

test('Escalation leaves work waiting on dismissal and bounds extra attempts', async () => {
  const s = await escalationFixture(['extend', 'verify'])
  try {
    await s.open()
    await s.click('Verify')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Verify worktree')
    await s.click('Extend')
    await s.click('Leave waiting')
    expect(s.ticket.escalation).not.toBeNull()
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.click('Extend')
    expect(s.screen()).toContain('Additional attempts')
    for (const key of '101') await s.key(key)
    await s.click('Authorize')
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.key('BACKSPACE')
    await s.key('0')
    await s.key('RETURN')
    await s.frame()
    expect(s.submitAnswer).toHaveBeenCalledTimes(1)
    expect(s.ticket.escalation).toBeNull()
    expect(s.submitAnswer.mock.calls[0]?.[0]).toMatchObject({
      questions: [{ questionId: 'q1' }],
      content: 'Authorize 100 more attempts.',
      intervention: { kind: 'extend', attempts: 100 },
    })
  } finally {
    await s.close()
  }
})

for (const commit of [undefined, 'a'.repeat(40)]) {
  test(`Escalation verifies the ${commit ? 'full prior commit' : 'edited worktree'}`, async () => {
    const s = await escalationFixture(['verify'])
    try {
      await s.open()
      expect(s.screen()).not.toContain('Extend')
      await s.click('Verify')
      expect(s.screen()).toContain('Full prior commit ID')
      if (commit) {
        await s.key('a')
        await s.click('Verify commit')
        expect(s.submitAnswer).not.toHaveBeenCalled()
        for (const key of commit.slice(1)) await s.key(key)
      }
      await s.click(commit ? 'Verify commit' : 'Verify worktree')
      await s.frame()
      expect(s.submitAnswer).toHaveBeenCalledTimes(1)
      expect(s.ticket.escalation).toBeNull()
      const request = s.submitAnswer.mock.calls[0]?.[0]
      expect(request?.content.trim()).toBeTruthy()
      expect(request?.questions).toHaveLength(1)
      expect(request?.intervention).toEqual(
        commit ? { kind: 'verify', commit } : { kind: 'verify' },
      )
    } finally {
      await s.close()
    }
  })
}

test('Escalation without actions accepts only plain guidance through Reply', async () => {
  const s = await escalationFixture()
  try {
    await s.open()
    expect(s.screen()).not.toContain('Extend')
    expect(s.screen()).not.toContain('Verify')
    await s.click('Reply')
    expect(s.screen()).toContain('Your guidance')
    expect(s.screen()).not.toContain('Add question')
    for (const key of 'retry') await s.key(key)
    await s.key('RETURN')
    await s.frame()
    expect(s.submitAnswer.mock.calls[0]?.[0].content).toBe('retry')
    expect(s.submitAnswer.mock.calls[0]?.[0].intervention).toBeUndefined()
  } finally {
    await s.close()
  }
})

test('Escalation rechecks manager access before verification', async () => {
  const s = await escalationFixture(['verify'])
  try {
    await s.open()
    await s.click('Verify')
    s.revoke()
    await s.click('Verify worktree')
    await s.frame()
    expect(s.screen()).toContain('Another client manages this project.')
    expect(s.submitAnswer).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('Group Chat answers an open user question through Reply', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('UART parity')
    await s.frame()
    await s.click('Reply')
    expect(s.screen()).toContain('Your answer')
    for (const k of 'yes') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect((await client.tickets.getQuestion('q1')).status).toBe('answered')
    expect(s.screen()).toContain('User answered ·')
    expect(s.screen()).toContain(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat counts only answer targets that require application', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const q = await client.tickets.getQuestion('q1')
  const answer = await client.tickets.submitAnswer({
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
    content: 'Use even parity',
  })
  const target = answer.targets[0]
  if (!target) throw Error('Missing answer target')
  const applied = { ...target, application: 'applied' as const }
  const skipped = {
    ...target,
    questionId: 'q2',
    application: 'not_required' as const,
  }
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        async listMessages(request, options) {
          const page = await client.tickets.listMessages(request, options)
          return {
            ...page,
            items: page.items.map((message) => ({
              ...message,
              answers: [
                {
                  ...answer,
                  targets: [applied, skipped, { ...target, questionId: 'q3' }],
                },
                { ...answer, id: 'complete', targets: [applied] },
                { ...answer, id: 'info', targets: [skipped] },
              ],
            })),
          }
        },
      },
    }),
    135,
    44,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    expect(s.screen()).toContain(`${cod.pie_chart} Applied 1/2`)
    expect(s.screen()).toContain(`${cod.pass} Applied`)
    expect(s.screen().match(/Applied/g)).toHaveLength(2)
    expect(s.screen()).not.toContain(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat preserves the answer when one selected revision changes', async () => {
  const client = await createMockLauncher('waiting').openProject('/demo')
  const q = await client.tickets.getQuestion('q1')
  const submitAnswer = mock(client.tickets.submitAnswer)
  let changed = false
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        submitAnswer,
        async getTicket(id, options) {
          const ticket = await client.tickets.getTicket(id, options)
          return { ...ticket, openQuestions: [...ticket.openQuestions, 'q2'] }
        },
        async getQuestion(id, options) {
          if (id !== 'q2') return client.tickets.getQuestion(id, options)
          return {
            ...q,
            id,
            content: 'Confirm baud rate?',
            context: {
              ...q.context,
              revision: changed ? 'new' : q.context.revision,
            },
          }
        },
      },
    }),
    135,
    36,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('UART parity')
    await s.frame()
    await s.click('Reply')
    await s.click('Add question')
    await s.frame()
    await s.click('Confirm baud rate')
    await s.frame()
    expect(s.screen()).toContain('Answering 2 questions')
    await s.click('Your answer')
    for (const k of 'yes') await s.key(k)
    changed = true
    await s.key('RETURN')
    await s.frame()
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(s.screen()).toContain('A question changed')
    expect(s.screen()).toContain('Answering 1 question')
    expect(s.screen()).toContain('yes')
  } finally {
    s.close()
    await client.close()
  }
})

async function resolutionFixture(
  intent: 'discuss' | 'request_changes',
  overrides?: (client: ProjectClient) => ProjectClient,
) {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const id = (await client.getSnapshot()).execution?.steps['rtl.generate']
    ?.currentRunId
  if (!id) throw Error('Missing run')
  const run = await client.execution.getStepRun(id)
  const ticket = await client.tickets.createFeedback({
    context: { stepRunId: id, workId: run.workId, revision: run.revision },
    target: { kind: 'step' },
    intent,
    content: 'Reset polarity',
  })
  const s = await renderShell(
    projectManifest(overrides?.(client) ?? client),
    overrides ? 78 : 120,
    overrides ? 23 : 32,
  )
  return {
    s,
    client,
    ticket,
    async open(action = 'Resolve') {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('Reset polarity')
      await s.frame()
      await s.click(action)
      await s.frame()
    },
  }
}
test('Group Chat previews a manual checkout repair without feedback', async () => {
  const proposal = {
    artifactId: 'reset_rtl',
    recipient: 'rtl.spec',
    reason: 'Reset is active low',
    change: 'Invert reset input',
    mode: 'manual',
  } as const
  let runId: string | undefined
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      tickets: {
        ...c.tickets,
        async getTicket(id) {
          const t = await c.tickets.getTicket(id)
          return {
            ...t,
            feedback: undefined,
            proposal: { ...proposal, revision: t.context.revision, runId },
          }
        },
      },
      review: {
        ...c.review,
        async previewRepair(id) {
          const t = await c.tickets.getTicket(id)
          const { stepRunId, revision } = t.context
          return {
            id: 'checkout-plan',
            ticketId: id,
            source: 'invocation',
            result: { stepRunId, revision },
            affectedRuns: [],
            repair: { kind: 'active', executionId: t.executionId },
          }
        },
        async confirmRepair(request) {
          expect(request.previewId).toBe('checkout-plan')
          runId = 'repair-run'
          const { stepRunId, revision } = ticket.context
          return {
            ticketId: ticket.id,
            source: 'invocation',
            original: { stepRunId, revision },
            executionId: ticket.executionId,
            stepRunId: runId,
          }
        },
      },
    }),
  )
  try {
    const pending = { ...proposal, revision: ticket.context.revision }
    for (const mode of ['auto', 'unattended'] as const)
      expect(
        resolutionAction({
          ...ticket,
          feedback: undefined,
          proposal: { ...pending, mode },
        }),
      ).toBeUndefined()
    for (const status of ['resolved', 'done'] as const)
      expect(
        resolutionAction({
          ...ticket,
          feedback: undefined,
          proposal: pending,
          status,
        }),
      ).toBeUndefined()
    await open('Preview repair')
    const screen = s.screen()
    for (const value of [
      proposal.recipient,
      proposal.artifactId,
      proposal.reason,
      proposal.change,
      'Checkout',
      ticket.context.stepRunId,
      ticket.context.revision,
      'Start repair',
    ])
      expect(screen).toContain(value)
    await s.key('ESCAPE')
    expect(runId).toBeUndefined()
    await s.click('Preview repair')
    await s.frame()
    await s.click('Start repair')
    await s.frame()
    expect(runId).toBe('repair-run')
    expect(s.screen()).not.toContain('Preview repair')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat closes a change request only after an explicit reason', async () => {
  const { s, client, ticket, open } = await resolutionFixture('request_changes')
  try {
    await open()
    await s.click('Close ticket')
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.decision,
    ).toBeUndefined()
    await s.click('Explain the decision')
    for (const k of 'verified') await s.key(k)
    await s.click('Close ticket')
    await s.frame()
    expect((await client.tickets.getTicket(ticket.id)).status).toBe('done')
    expect(s.screen()).toContain('verified')
    expect(s.screen()).not.toContain('Message or @mention')
    expect(s.screen()).not.toContain('Group Chat › Resolve')
  } finally {
    s.close()
    await client.close()
  }
})
test('Group Chat saves the repair decision, then requires preview and affected run choice', async () => {
  const { s, client, ticket, open } = await resolutionFixture('discuss')
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    for (const k of 'invert') await s.key(k)
    await s.click('Save and preview')
    await s.frame()
    expect(s.screen()).toContain('Affected step')
    await s.key('ESCAPE')
    await s.frame()
    const saved = await client.tickets.getTicket(ticket.id)
    expect(saved.feedback?.decision?.outcome).toBe('repair')
    expect(saved.feedback?.repairRunId).toBeUndefined()
    expect(s.screen()).not.toContain('Start repair')
    await s.click('Preview repair')
    await s.frame()
    await s.click('Start repair')
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeUndefined()
    await s.click('Choose action')
    await s.click('Keep running')
    await s.click('Start repair')
    await s.frame()
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeTruthy()
    expect(s.screen()).not.toContain('Preview repair')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat refreshes blocked and stale previews without repeating the decision or confirming a different plan', async () => {
  let previews = 0
  let confirms = 0
  const { s, client, open } = await resolutionFixture('discuss', (c) => ({
    ...c,
    review: {
      ...c.review,
      async previewRepair(id) {
        const plan = await c.review.previewRepair(id)
        previews++
        return {
          ...plan,
          affectedRuns: [],
          repair:
            previews === 1
              ? { kind: 'blocked', executionId: 'busy', status: 'running' }
              : {
                  kind: 'new',
                  delegation: [
                    {
                      stepId: 'rtl.generate',
                      gate: 'manual',
                      approval: false,
                      questions: false,
                    },
                  ],
                },
        }
      },
      async confirmRepair() {
        confirms++
        throw Error('Repair plan changed')
      },
    },
  }))
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await s.frame()
    expect(s.screen()).toContain('Pause it')
    expect(s.screen()).not.toContain('Start repair')
    await s.click('Refresh preview')
    await s.frame()
    expect(s.screen()).toContain('New execution')
    expect(s.screen()).toContain('manual')
    await s.click('Start repair')
    await s.frame()
    expect(s.screen()).toContain('Repair plan changed')
    expect(s.screen()).not.toContain('Start repair')
    await s.click('Refresh preview')
    await s.frame()
    expect(s.screen()).toContain('Start repair')
    expect(confirms).toBe(1)
    expect(previews).toBe(3)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat updates agent activity in place and preserves the draft when the queue empties', async () => {
  let activity: AgentActivity | undefined
  const { s, client, ticket } = await resolutionFixture('discuss', (c) => ({
    ...c,
    tickets: {
      ...c.tickets,
      async listTickets(request, options) {
        const page = await c.tickets.listTickets(request, options)
        return {
          ...page,
          items: page.items.map((t) =>
            t.title === 'Reset polarity'
              ? { ...t, agentActivity: activity }
              : t,
          ),
        }
      },
      async getTicket(id, options) {
        return {
          ...(await c.tickets.getTicket(id, options)),
          agentActivity: activity,
        }
      },
    },
  }))
  async function update(next?: AgentActivity) {
    activity = next
    await act(async () => {
      await client.tickets.sendMessage({
        ticketId: ticket.id,
        content: 'Update',
      })
    })
    await s.frame()
  }
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Reset polarity')
    await s.frame()
    await s.click('Message or @mention')
    for (const k of 'draft') await s.key(k)
    const actor = { type: 'assistant' } as const
    await update({ actor, status: 'pending', queued: 1 })
    expect(s.screen()).toContain('Assistant is queued')
    expect(s.screen()).toContain('+1 queued')
    await update({
      actor: { type: 'step', stepId: 'rtl.generate' },
      status: 'running',
      queued: 2,
    })
    expect(s.screen()).toContain('rtl.generate is responding')
    expect(s.screen()).toContain('+2 queued')
    expect(
      s
        .screen()
        .split('\n')
        .find(
          (row) => row.includes('Reset polarity') && row.includes(cod.loading),
        ),
    ).toBeTruthy()
    await update({ actor, status: 'budget', queued: 0 })
    expect(s.screen()).toContain('Assistant is waiting for budget')
    expect(s.screen()).not.toContain('+0 queued')
    await update({ actor, status: 'unavailable', queued: 0 })
    expect(s.screen()).toContain('Assistant needs a model or connection')
    await update()
    expect(s.screen()).not.toContain('needs a model or connection')
    expect(s.screen()).toContain('draft')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
  } finally {
    s.close()
    await client.close()
  }
})

test('Gateway setup rejects credentials in URLs and keeps nested model identifiers', async () => {
  const client = await createMockLauncher('empty').openProject('/demo')
  const request = (base_url: string) => ({
    layer: 'user' as const,
    revision: '',
    edits: [
      {
        op: 'set' as const,
        path: ['llm', 'connections', 'gateway'] as [
          'llm',
          'connections',
          string,
        ],
        value: {
          provider: 'openai-compatible' as const,
          base_url,
          models: { 'vendor/model': {} },
        },
      },
    ],
  })
  const revision = (await client.settings.get('user')).revision
  const invalid = await client.settings.validate({
    ...request('https://name:private-value@example.invalid'),
    revision,
  })
  expect(invalid.diagnostics.some((issue) => issue.severity === 'error')).toBe(
    true,
  )
  expect(JSON.stringify(invalid.diagnostics)).not.toContain('private-value')
  await client.settings.apply({
    ...request('https://example.invalid/v1'),
    revision,
  })
  const s = await renderShell(projectManifest(client), 120, 38)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('gateway')
    await s.frame()
    expect(s.screen()).toContain('https://example.invalid/v1')
    expect(s.screen()).toContain('vendor/model')
    expect(s.screen()).toContain('API key')
    expect(s.screen()).not.toContain('Authentication is unavailable')
  } finally {
    await s.close()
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
