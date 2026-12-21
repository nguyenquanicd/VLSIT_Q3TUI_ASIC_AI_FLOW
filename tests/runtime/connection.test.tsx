import { expect, spyOn, test } from 'bun:test'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import { createMockLauncher } from '../../src/api/mock'
import type { ClientEvent } from '../../src/api/sync'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from './render-tui'

async function render(client: ProjectClient, width = 94) {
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
  const ui = await renderTui(
    <RouterView store={createNavigationStore('/')} manifest={manifest} />,
    { width, height: 30, kittyKeyboard: true },
  )
  const screen = () => ui.captureCharFrame()
  async function frame(action: () => void = () => {}) {
    await act(async () => {
      action()
    })
    if (!ui.renderer.isDestroyed)
      await act(async () => {
        await ui.renderOnce()
      })
  }
  await frame()
  async function click(label: string) {
    const rows = screen().split('\n')
    const y = rows.findIndex((line) => line.includes(label))
    const row = rows[y]
    if (!row) throw Error(`Missing ${label} in ${screen()}`)
    await act(async () => {
      await ui.mockMouse.click(
        Bun.stringWidth(row.slice(0, row.indexOf(label))) + 1,
        y,
      )
    })
    await frame()
  }
  return {
    screen,
    frame,
    click,
    ui,
    close: () =>
      act(() => {
        if (!ui.renderer.isDestroyed) ui.renderer.destroy()
      }),
  }
}

test('observer gets a dismissible notice, no End Session and exits on manager closure', async () => {
  const launcher = createMockLauncher('empty')
  const manager = await launcher.openProject('/demo')
  const observer = await launcher.openProject('/demo')
  const s = await render(observer, 64)
  try {
    expect(s.screen()).toContain('Another client manages')
    await s.click('Dismiss')
    expect(s.screen()).not.toContain('Another client manages')
    await s.frame(() => s.ui.mockInput.pressKey('p', { ctrl: true }))
    expect(s.screen()).toContain('Search commands')
    expect(s.screen()).not.toContain('End Session')
    await act(async () =>
      manager.project.endSession({ sessionId: manager.project.session.id }),
    )
    await s.frame()
    expect(s.screen()).toContain('Project session ended')
    await act(async () => {
      await Bun.sleep(1650)
    })
    expect(s.ui.renderer.isDestroyed).toBe(true)
  } finally {
    await s.close()
  }
})

test('End Session confirms the exact execution, supports cancellation and keeps a rejected pause open', async () => {
  const launcher = createMockLauncher('active')
  const client = await launcher.openProject('/demo')
  const end = spyOn(client.project, 'endSession')
  const id = (await client.getSnapshot()).execution?.execution.id
  if (!id) throw Error('Missing active execution')
  const s = await render(client)
  try {
    await s.click('File')
    await s.click('End Session')
    expect(s.screen()).toContain(id)
    await s.click('Cancel')
    expect(end).not.toHaveBeenCalled()
    expect((await client.getSnapshot()).execution?.execution.status).toBe(
      'running',
    )
    await s.frame(() => s.ui.mockInput.pressKey('p', { ctrl: true }))
    await s.click('End Session')
    launcher.control().rejectNext()
    await s.click('Pause and Exit')
    expect(end).toHaveBeenCalledWith({
      sessionId: client.project.session.id,
      pauseExecutionId: id,
    })
    expect(s.screen()).toContain('Simulated rejection')
    await s.click('Close')
    await s.click('File')
    await s.click('End Session')
    await s.click('Pause and Exit')
    expect(s.screen()).toContain('Project session ended')
  } finally {
    await s.close()
  }
})

test('Quit closes the renderer without requesting a session end', async () => {
  const client = await createMockLauncher('active').openProject('/demo')
  const end = spyOn(client.project, 'endSession')
  const s = await render(client)
  try {
    await s.click('File')
    await s.click('Quit')
    expect(s.ui.renderer.isDestroyed).toBe(true)
    expect(end).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('a change during startup retries a stale snapshot without another event', async () => {
  const client = await createMockLauncher('empty').openProject('/demo')
  const initial = await client.getSnapshot()
  const first = Promise.withResolvers<typeof initial>()
  const reads = spyOn(client, 'getSnapshot')
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue({ ...initial, revision: 2 })
  let emit: (event: ClientEvent) => void = () => {}
  client.subscribe = (listener) => {
    emit = listener
    return () => {}
  }
  const s = await render(client)
  try {
    expect(reads).toHaveBeenCalledTimes(1)
    await s.frame(() => {
      emit({ type: 'project.changed', areas: ['execution'], revision: 1 })
      emit({ type: 'project.changed', areas: ['settings'], revision: 2 })
      first.resolve({ ...initial, revision: 0 })
    })
    expect(reads).toHaveBeenCalledTimes(2)
    expect(s.screen()).toContain('Ready')
  } finally {
    await s.close()
  }
})

test('failed resync is retryable and restored access governs manager actions', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  const initial = await client.getSnapshot()
  const s = await render(client)
  try {
    const control = launcher.control()
    await s.frame(() => control.setConnection('reconnecting'))
    spyOn(client, 'getSnapshot')
      .mockRejectedValueOnce(Error('Unavailable'))
      .mockResolvedValue({ ...initial, access: 'read_only' })
    await s.frame(() => control.setConnection('connected'))
    expect(s.screen()).toContain('Could not refresh project')
    await s.click('Retry')
    expect(s.screen()).toContain('Read-only project')
    await s.click('Dismiss')
    await s.click('File')
    expect(s.screen()).toContain('Quit')
    expect(s.screen()).not.toContain('End Session')
  } finally {
    await s.close()
  }
})

test('a missed detail event and restored connections refresh summaries and open details', async () => {
  const launcher = createMockLauncher('empty')
  const client = await launcher.openProject('/demo')
  let emit: (event: ClientEvent) => void = () => {}
  const subscribe = client.subscribe
  client.subscribe = (listener) => {
    emit = listener
    return subscribe(listener)
  }
  const reads = spyOn(client, 'getSnapshot')
  const problemsApi = { ...client.problems }
  const problems = spyOn(problemsApi, 'list')
  const s = await render({
    ...client,
    problems: problemsApi,
    get connectionState() {
      return client.connectionState
    },
  })
  try {
    reads.mockClear()
    problems.mockClear()
    await s.frame(() =>
      emit({ type: 'tools.log_available', toolCallId: 'call', revision: 3 }),
    )
    expect(reads).toHaveBeenCalledTimes(1)
    expect(problems).toHaveBeenCalled()
    const control = launcher.control()
    await s.frame(() => control.setConnection('disconnected'))
    expect(s.screen()).toContain('Disconnected')
    await s.frame(() => control.setConnection('reconnecting'))
    expect(s.screen()).toContain('Reconnecting')
    reads.mockClear()
    await s.frame(() => control.setConnection('connected'))
    expect(s.screen()).not.toContain('Reconnecting')
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})
