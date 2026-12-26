import { expect } from 'bun:test'
import type { PropsWithChildren } from 'react'
import { act } from 'react'
import {
  createNavigationStore,
  type RouteManifest,
  RouterView,
} from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient, ProjectLauncher } from '../../src/api/client'
import { askQuestion } from '../../src/server/tickets/questions'
import type { ProjectSwitch } from '../../src/tui/features/project/lib/project-switch'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { ProjectWorkspace, projectRoutes } from '../../src/tui/start'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openTestProject } from '../fixtures/project'
import { renderTui } from './render-tui'

let shellProject: Awaited<ReturnType<typeof openTestProject>> | undefined
// A test that times out keeps running. Its screens are stopped here, or their
// act() calls would overlap and break the tests that follow.
const screens = new Set<() => Promise<void>>()
export async function disposeShell() {
  for (const stop of screens) await stop()
  screens.clear()
  const project = shellProject
  shellProject = undefined
  await project?.[Symbol.asyncDispose]()
}

export async function renderShell(
  manifest: RouteManifest = routeManifest,
  width = 92,
  height = 30,
  owner?: ProjectSwitch,
) {
  const useProjectServer =
    !owner && manifest.root.layout === routeManifest.root.layout
  if (useProjectServer) shellProject ??= await openTestProject()
  const routes =
    shellProject && useProjectServer
      ? { ...manifest, root: projectRoutes(shellProject.client).root }
      : manifest
  const store = createNavigationStore('/')
  const ui = await renderTui(
    owner ? (
      <ProjectWorkspace owner={owner} />
    ) : (
      <RouterView store={store} manifest={routes} />
    ),
    { width, height, kittyKeyboard: true },
  )
  let stopped = false
  let step = Promise.resolve()
  function drive(work: () => Promise<void>) {
    if (stopped) throw Error('The test that owns this screen has ended.')
    step = (async () => {
      await act(work)
    })()
    return step
  }
  const close = async () => {
    if (!ui.renderer.isDestroyed) await act(() => ui.renderer.destroy())
  }
  screens.add(async () => {
    stopped = true
    await step.catch(() => {})
    await close()
  })
  const frame = async () => {
    await drive(async () => {
      await Bun.sleep(15)
      await ui.renderOnce()
    })
  }
  await frame()
  async function click(label: string, offset = 1, firstRow = 0) {
    await waitFor(label)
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
    await drive(async () => {
      await ui.mockMouse.click(x + offset, y)
    })
    if (!ui.renderer.isDestroyed) await frame()
  }
  async function key(name: string, ctrl = false, shift = false) {
    await drive(async () => {
      ui.mockInput.pressKey(name, { ctrl, shift })
    })
    await frame()
  }
  async function waitFor(
    label: string | RegExp | ((frame: string) => boolean),
    present = true,
    timeout = 2000,
  ) {
    const deadline = performance.now() + timeout
    while (performance.now() < deadline) {
      try {
        const frameText = ui.captureCharFrame()
        const matches =
          typeof label === 'function'
            ? label(frameText)
            : typeof label === 'string'
              ? frameText.includes(label)
              : label.test(frameText)
        if (matches === present) return
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('OutputBusy'))
          throw error
      }
      await drive(async () => {
        await Bun.sleep(10)
      })
      await frame()
    }
    throw Error(
      `Expected ${label} to be ${present ? 'visible' : 'absent'} in ${ui.captureCharFrame()}`,
    )
  }
  return {
    ui,
    store,
    click,
    key,
    frame,
    waitFor,
    // A stopped screen has no buffer left to read for a failure message.
    screen: () => (stopped ? '(screen stopped)' : ui.captureCharFrame()),
    close,
  }
}

export function fixtureLauncher(
  overrides: Partial<ProjectLauncher>,
): ProjectLauncher {
  async function unexpected(): Promise<never> {
    throw Error('Unexpected launcher call')
  }
  return {
    createProject: unexpected,
    initializeProject: unexpected,
    discoverProject: unexpected,
    openProject: unexpected,
    ...overrides,
  }
}

export async function renderProjectSwitch(owner: ProjectSwitch, width = 105) {
  await owner.prepare()
  const s = await renderShell(routeManifest, width, 32, owner)
  return {
    ...s,
    async path(value: string) {
      expect(s.ui.renderer.currentFocusedEditor?.id).toBe('project-directory')
      await act(async () => {
        s.ui.renderer.currentFocusedEditor?.insertText(value)
      })
      await s.frame()
    },
    async close() {
      try {
        await s.close()
      } finally {
        await owner.close()
      }
    },
  }
}

export function projectManifest(client: ProjectClient) {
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

export async function openTicketProject(
  title: string,
  question = false,
  send?: Parameters<typeof openUartAuthoringProject>[1],
) {
  const project = await openUartAuthoringProject(true, send)
  const { client, state } = project
  try {
    const id = (await client.getSnapshot()).execution?.steps['rtl.spec']
      ?.currentRunId
    if (!id) throw Error('No Specification run')
    const run = await client.execution.getStepRun(id)
    const { id: ticketId } = await client.tickets.createFeedback({
      context: { stepRunId: id, workId: run.workId, revision: run.revision },
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    if (!question) return { ...project, ticketId, questionId: '' }
    const { recipient, requester } = await client.tickets.getTicket(ticketId)
    const { id: questionId } = askQuestion(state, ticketId, {
      asker: recipient,
      recipient: requester,
      content: 'Should the UART enable parity?',
      blocking: true,
    })
    return { ...project, ticketId, questionId }
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}

export async function replyToQuestion(
  s: Awaited<ReturnType<typeof renderShell>>,
) {
  await s.waitFor('Reply')
  const row = s
    .screen()
    .split('\n')
    .findLastIndex((line) => line.includes(`${cod.reply} Reply`))
  await s.click('Reply', 1, Math.max(0, row))
}

export function trackShellProject(project: NonNullable<typeof shellProject>) {
  shellProject = project
}
