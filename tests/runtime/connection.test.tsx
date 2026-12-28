import { test as bunTest, expect, spyOn } from 'bun:test'
import { act, type PropsWithChildren } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import type { ClientEvent } from '../../src/api/sync'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { openTestProject } from '../fixtures/project'
import { setup, until } from '../integration/runtime-fixture'
import { renderTui } from './render-tui'

function showsWorktree(frame: string, path: string) {
  const rows = frame.split('\n')
  for (const [start, row] of rows.entries()) {
    const column = row.length - row.trimStart().length
    if (row[column] !== '/') continue
    let remaining = path
    for (const line of rows.slice(start)) {
      const content = line.trimStart()
      if (line.length - content.length !== column) break
      // The overview's scrollbar can share a row with the wrapped path.
      const fragment = content.replace(/ +█ *$/, '').trimEnd()
      if (!fragment || !remaining.startsWith(fragment)) break
      remaining = remaining.slice(fragment.length)
      if (!remaining) return true
    }
  }
  return false
}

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
      await Bun.sleep(15)
    })
    if (!ui.renderer.isDestroyed)
      await act(async () => {
        await ui.renderOnce()
      })
  }
  await frame()
  async function waitFor(
    label: string,
    matches = (frame: string) => frame.includes(label),
  ) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (matches(screen())) return
      await frame()
    }
    throw Error(`Missing ${label} in ${screen()}`)
  }
  async function click(label: string) {
    await waitFor(label)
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
    waitFor,
    ui,
    close: () =>
      act(() => {
        if (!ui.renderer.isDestroyed) ui.renderer.destroy()
      }),
  }
}

const test = bunTest.skipIf(process.platform !== 'linux')

bunTest('matches only the exact path across wrapped rows', () => {
  const path = '/tmp/project/.q3studio/state/worktrees/abcd-1234'
  const prefix = [
    '   /tmp/project/.                         █ ',
    '   q3studio/state/worktrees/              █ ',
    '   abcd-',
  ].join('\n')
  const wrapped = `${prefix}\n   1234`
  expect(showsWorktree(`   ${path}  `, path)).toBe(true)
  expect(showsWorktree(wrapped, path)).toBe(true)
  expect(showsWorktree('   worktrees/abcd-1234', path)).toBe(false)
  expect(showsWorktree(wrapped.replace('/tmp/', '/var/'), path)).toBe(false)
  expect(showsWorktree(`${prefix}\n\n   1234`, path)).toBe(false)
  expect(showsWorktree(`${prefix}\n    1234`, path)).toBe(false)
  expect(showsWorktree(`${wrapped}-extra`, path)).toBe(false)
})

test('observer gets a dismissible notice, no End Session and exits on manager closure', async () => {
  await using project = await openTestProject()
  const manager = project.client
  const observer = await project.connect()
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
  const project = await setup('/bin/sleep 60')
  try {
    await project.trust()
    const id = await project.start()
    const { c: client, observer } = project
    const sessionId = client.project.session.id
    const endRequest = { sessionId, pauseExecutionId: id }
    const [run] = project.state.executions.get(id).runs
    if (!run) throw Error('Missing reserved STEP run.')
    const runId = run.id
    const end = spyOn(client.project, 'endSession')
    const s = await render(client)
    try {
      const viewer = await render(observer, 110)
      try {
        await viewer.waitFor('Another client manages')
        await viewer.click('Dismiss')
        expect(viewer.screen()).not.toContain('Another client manages')
        await viewer.click('View')
        await viewer.click('Flow execution')
        await viewer.click(`${cod.play_circle} chip`)
        await viewer.waitFor('chip / chip')
        await viewer.waitFor(run.worktree, (frame) =>
          showsWorktree(frame, run.worktree),
        )
        await viewer.waitFor('Read only')
        expect(viewer.screen()).toContain(`${cod.play_circle} Running`)
        for (const command of ['execute', 'pause', 'resume', 'end session']) {
          await viewer.frame(() =>
            viewer.ui.mockInput.pressKey('p', { ctrl: true }),
          )
          await viewer.waitFor('Search commands')
          for (const key of command)
            await viewer.frame(() => viewer.ui.mockInput.pressKey(key))
          await viewer.waitFor('No matching commands')
          await viewer.frame(() => viewer.ui.mockInput.pressKey('ESCAPE'))
        }

        const expectStillRunning = async () => {
          expect(s.ui.renderer.isDestroyed).toBe(false)
          expect(viewer.ui.renderer.isDestroyed).toBe(false)
          for (const [client, access] of [
            [project.c, 'manager'],
            [observer, 'read_only'],
          ] as const) {
            expect(await client.getSnapshot()).toMatchObject({
              session: { id: sessionId },
              access,
              execution: {
                execution: { id, status: 'running' },
                steps: { 'chip.chip': { currentRunId: runId } },
              },
            })
          }
        }
        await s.click('File')
        await s.click('End Session')
        await s.waitFor('Pause and Exit')
        expect(s.screen().replace(/\s/g, '')).toContain(id)
        await s.click('Cancel')
        expect(end).not.toHaveBeenCalled()
        await expectStillRunning()
        await s.frame(() => s.ui.mockInput.pressKey('p', { ctrl: true }))
        await s.click('End Session')
        end.mockRejectedValueOnce(new ApiError('CONFLICT', 'Execution changed'))
        await s.click('Pause and Exit')
        expect(end.mock.calls).toEqual([[endRequest]])
        await s.waitFor('Execution changed')
        await expectStillRunning()
        await s.click('Close')
        await s.click('File')
        await s.click('End Session')
        await s.click('Pause and Exit')
        expect(end.mock.calls).toEqual([[endRequest], [endRequest]])
        await s.waitFor('Project session ended')
        await viewer.waitFor('Project session ended')
        await act(async () =>
          until(
            () => s.ui.renderer.isDestroyed && viewer.ui.renderer.isDestroyed,
          ),
        )
        expect(project.state.executions.get(id).state).toMatchObject({
          execution: { id, status: 'paused' },
          steps: { 'chip.chip': { currentRunId: runId } },
        })
      } finally {
        await viewer.close()
      }
    } finally {
      await s.close()
      end.mockRestore()
    }
  } finally {
    await project.close()
  }
}, 20000)

test('End Session discards old preflight and pause results across reconnects', async () => {
  const project = await setup('/bin/sleep 60')
  try {
    await project.trust()
    const id = await project.start()
    const client = project.c
    const running = await client.getSnapshot()
    const oldPreflight = Promise.withResolvers<typeof running>()
    const oldPause = Promise.withResolvers<void>()
    const end = spyOn(client.project, 'endSession').mockImplementation(
      () => oldPause.promise,
    )
    let access: typeof running.access = 'manager'
    let emit: (event: ClientEvent) => void = () => {}
    const source: ProjectClient = {
      ...client,
      async getSnapshot() {
        return { ...running, access }
      },
      subscribe(listener) {
        emit = listener
        return () => {}
      },
    }
    const reads = spyOn(source, 'getSnapshot')
    const s = await render(source)
    const connection = (state: 'reconnecting' | 'connected') =>
      s.frame(() => emit({ type: 'connection.changed', state }))
    try {
      await s.click('File')
      reads.mockClear()
      reads.mockImplementationOnce(() => oldPreflight.promise)
      await s.click('End Session')
      expect(reads).toHaveBeenCalledTimes(1)
      expect(s.screen()).not.toContain('Pause and Exit')
      expect(end).not.toHaveBeenCalled()

      await connection('reconnecting')
      await s.waitFor('Reconnecting to project')
      await connection('connected')
      await s.click('File')
      await s.click('End Session')
      await s.click('Pause and Exit')
      expect(end.mock.calls).toEqual([
        [{ sessionId: client.project.session.id, pauseExecutionId: id }],
      ])

      // The old snapshot settles while the new confirmation is sending.
      await s.frame(() => oldPreflight.resolve(running))
      expect(s.screen()).not.toContain('Project connection changed.')
      await s.click('Pause and Exit')
      expect(end).toHaveBeenCalledTimes(1)

      await connection('reconnecting')
      access = 'read_only'
      await connection('connected')
      await s.waitFor('Read-only project')
      await s.frame(() => oldPause.reject(Error('Obsolete pause failure')))
      expect(s.screen()).not.toContain('Obsolete pause failure')
      expect(s.screen()).not.toContain('End Session')
      expect(s.screen()).not.toContain('Pause and Exit')
      await s.click('Dismiss')
      expect(s.screen()).not.toContain('Another client manages')
      await s.click('View')
      await s.click('Flow execution')
      await s.waitFor('Flow Tree')
      await s.frame(() => s.ui.mockInput.pressKey('p', { ctrl: true }))
      await s.waitFor('Search commands')
      expect(s.screen()).not.toContain('End Session')
      expect(s.screen()).not.toContain('Pause')
      expect(s.screen()).not.toContain('Execute')
      expect(end).toHaveBeenCalledTimes(1)
      expect(s.ui.renderer.isDestroyed).toBe(false)
      expect((await client.getSnapshot()).execution?.execution.status).toBe(
        'running',
      )
    } finally {
      oldPreflight.resolve(running)
      oldPause.resolve()
      await s.close()
    }
  } finally {
    await project.close()
  }
})

test('Quit closes the renderer without requesting a session end', async () => {
  await using project = await openTestProject()
  const { client } = project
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
  await using project = await openTestProject()
  const { client } = project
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
  await using project = await openTestProject()
  const { client } = project
  const observer = await project.connect()
  const observerSnapshot = await observer.getSnapshot()
  let emit: (event: ClientEvent) => void = () => {}
  const subscribe = client.subscribe
  client.subscribe = (listener) => {
    emit = listener
    return subscribe(listener)
  }
  const s = await render(client)
  try {
    await s.frame(() =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    spyOn(client, 'getSnapshot')
      .mockRejectedValueOnce(Error('Unavailable'))
      .mockResolvedValue(observerSnapshot)
    await s.frame(() =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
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
  await using project = await openTestProject()
  const { client } = project
  const snapshot = await client.getSnapshot()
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
      emit({
        type: 'tools.log_available',
        toolCallId: 'call',
        revision: snapshot.revision + 3,
      }),
    )
    expect(reads).toHaveBeenCalledTimes(1)
    expect(problems).toHaveBeenCalled()
    await s.frame(() =>
      emit({ type: 'connection.changed', state: 'disconnected' }),
    )
    expect(s.screen()).toContain('Disconnected')
    await s.frame(() =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    expect(s.screen()).toContain('Reconnecting')
    reads.mockClear()
    await s.frame(() =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    expect(s.screen()).not.toContain('Reconnecting')
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})
