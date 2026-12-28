import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { LogChunk } from '../../src/api/tools'
import { finishAssistantDrafts } from '../../src/tui/features/assistant/hooks/use-assistant-prompt'
import { createProjectSwitch } from '../../src/tui/features/project/lib/project-switch'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { fa } from '../../src/tui/lib/ui/nerd-fonts/sets/fa'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { projectRoutes } from '../../src/tui/start'
import { replyingAgent } from '../fixtures/agent'
import {
  openUartDetachProject,
  uartDetach,
} from '../fixtures/flows/uart/detach'
import { openTestProject } from '../fixtures/project'
import { definition } from '../fixtures/workflow'
import { setup, until } from '../integration/runtime-fixture'
import {
  disposeShell,
  fixtureLauncher,
  projectManifest,
  renderProjectSwitch,
  renderShell,
  replyToQuestion,
} from './shell-fixture'

afterEach(disposeShell)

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

test.skipIf(process.platform !== 'linux')(
  'File Quit keeps session settings and cost, while End Session resets only session state',
  async () => {
    let dispatches = 0
    const charge = { amount: 1.25, currency: 'USD' }
    const assistantCharge = { amount: 0.75, currency: 'USD' }
    const assistantReply = 'Fixture Assistant reviewed the session.'
    let assistantDispatches = 0
    await using project = await openTestProject({
      restartAfterEnd: true,
      agent: replyingAgent(async () => {
        if (++assistantDispatches !== 1)
          throw Error('Unexpected offline Assistant dispatch')
        return {
          text: assistantReply,
          tokens: { input: 12, output: 4 },
          charge: assistantCharge,
        }
      }),
      send: async () => {
        if (++dispatches !== 1) throw Error('Unexpected offline dispatch')
        return {
          text: '# UART review\nFixture result.',
          tokens: { input: 30, output: 8 },
          charge,
        }
      },
    })
    const firstClient = project.client
    const oldSocket = project.socket
    const { session, info } = firstClient.project
    const loops = ['execution', 'max_step_loops'] as const
    const parallel = ['execution', 'max_parallel_worktrees'] as const
    const findField = (
      view: Awaited<ReturnType<ProjectClient['settings']['get']>>,
      [, name]: typeof loops | typeof parallel,
    ) =>
      view.fields.find(
        (field) => field.path[0] === 'execution' && field.path[1] === name,
      )
    const defaults = findField(
      await firstClient.settings.get('session'),
      parallel,
    )
    expect(defaults?.effective?.source).toBe('defaults')

    for (const [layer, value] of [
      ['project', 7],
      ['session', 3],
    ] as const) {
      await firstClient.settings.apply({
        layer,
        revision: (await firstClient.settings.get(layer)).revision,
        edits: [{ op: 'set', path: [...loops], value }],
      })
    }
    await firstClient.settings.apply({
      layer: 'user',
      revision: (await firstClient.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { uart: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
      ],
    })
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        {
          cwd: project.root,
          env: {
            PATH: process.env.PATH,
            HOME: project.home,
            GIT_CONFIG_NOSYSTEM: '1',
          },
        },
      )
    git('init', '-qb', 'main')
    git('commit', '--allow-empty', '-qm', 'Base')
    const flow = { id: 'uart-session', source: { kind: 'project' } } as const
    for (const [kind, id, body, prompt] of [
      [
        'step',
        'lint',
        `gate: manual
model: demo/uart
outputs: {report: {paths: [report.md]}}
tasks:
  - report:
      type: llm
      output_format: markdown
      write:
        - report: {from: response}
pass:
  - {kind: exists, artifact: report}`,
        '<!-- report -->\nReport the fixture UART lint result.\n<!-- /report -->\n',
      ],
      [
        'stage',
        'review',
        'steps: [lint]',
        '<!-- SYSTEM PROMPT -->\nCheck the UART design.\n<!-- /SYSTEM PROMPT -->\n',
      ],
      ['flow', flow.id, 'stages: [review]', ''],
    ] as const) {
      await firstClient.workflow.createDefinition({
        key: { kind, id, source: flow.source },
        content: definition(body) + prompt,
      })
    }
    await firstClient.workflow.selectFlow(flow)
    const { assistantSessionId } = await firstClient.getSnapshot()
    const draft = 'Review this session'
    const prompt = `${draft}.`
    await firstClient.assistant.saveDraft(draft)
    const home = await renderShell(projectManifest(firstClient), 145, 32)
    try {
      await home.waitFor(
        (frame) =>
          frame.includes(draft) &&
          home.ui.renderer.currentFocusedEditor?.id === 'assistant-prompt' &&
          home.ui.renderer.currentFocusedEditor.plainText === draft,
      )
      expect(home.store.getState().pathname).toBe('/')
      await home.key('END')
      await home.key('.')
      await home.waitFor(prompt)
      expect(home.ui.renderer.currentFocusedEditor?.plainText).toBe(prompt)
      expect(await firstClient.assistant.getDraft()).toBe(prompt)
      await home.key('RETURN')
      await home.waitFor(assistantReply)
      expect(assistantDispatches).toBe(1)
      expect(await firstClient.getSnapshot()).toMatchObject({
        assistantSessionId,
        hasExecutionHistory: false,
      })
      expect(
        (await firstClient.assistant.listMessages(assistantSessionId)).items,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'user', text: prompt }),
        ]),
      )
      expect(await firstClient.assistant.getDraft()).toBe('')
    } finally {
      await home.close()
    }
    const preview = await firstClient.execution.preview({ flow })
    const started = await firstClient.execution.execute({
      previewId: preview.id,
    })
    expect(started.outcome).toBe('started')
    const { executionId } = started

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
    const waiting = await observe(
      'charged STEP at its manual gate',
      async (signal) => {
        const snapshot = await firstClient.getSnapshot({ signal })
        return snapshot.execution?.execution.status === 'waiting' &&
          snapshot.pendingApprovals.some(
            (approval) => approval.gate === 'manual',
          )
          ? snapshot
          : undefined
      },
    )
    expect(waiting.execution?.execution.id).toBe(executionId)
    const originalUsage = await firstClient.usage.getSummary()
    const { items: calls } = await firstClient.usage.listCalls({
      scope: 'session',
    })
    expect(calls).toMatchObject([
      {
        owner: 'step',
        executionId,
        sessionId: session.id,
        cost: { kind: 'reported', charge },
      },
      {
        owner: 'assistant',
        sessionId: session.id,
        cost: { kind: 'reported', charge: assistantCharge },
      },
    ])
    expect(originalUsage.session).toEqual(originalUsage.project)
    expect(originalUsage.session).toMatchObject({
      byCurrency: [{ amount: 2, currency: 'USD' }],
      unknownCalls: 0,
    })

    const mount = (client: ProjectClient) =>
      renderProjectSwitch(
        createProjectSwitch(client, fixtureLauncher({}), finishAssistantDrafts),
        145,
      )
    type Shell = Awaited<ReturnType<typeof mount>>
    const waitForCost = (s: Shell, amount: string) =>
      s.waitFor((frame) =>
        Boolean(
          frame
            .split('\n')[0]
            ?.endsWith(
              `${md.clock_outline} ${amount}  ${cod.folder} USD 2.00 `,
            ),
        ),
      )
    async function checkSetting(s: Shell, inheritedFrom: string) {
      await s.key('p', true)
      await s.waitFor('Search commands')
      for (const key of 'settings') await s.key(key)
      await s.waitFor(/(?:^|[│ \t])Settings[ \t]*(?:│|$)/m)
      await s.key('RETURN')
      await s.waitFor('User / Execution')
      await s.waitFor('Maximum step loops')
      await s.waitFor(inheritedFrom)
    }

    const first = await mount(firstClient)
    try {
      await waitForCost(first, 'USD 2.00')
      await checkSetting(first, 'Overridden by This session · 3')
      await first.click('File')
      await first.click('Quit')
      expect(first.ui.renderer.isDestroyed).toBe(true)
    } finally {
      await first.close()
    }
    expect(firstClient.connectionState).toBe('disconnected')
    await expect(project.reopenAfterEnd()).rejects.toThrow(
      'Reopen requires an observed End Session.',
    )

    const manager = await project.connect()
    const end = spyOn(manager.project, 'endSession')
    const ended: string[] = []
    const unsubscribe = manager.subscribe((event) => {
      if (event.type === 'session.ended') ended.push(event.sessionId)
    })
    try {
      const reopened = await mount(manager)
      try {
        expect(project.socket).toBe(oldSocket)
        expect(manager.info.access).toBe('manager')
        expect(manager.info.id).not.toBe(firstClient.info.id)
        expect(manager.project.session).toEqual(session)
        expect(manager.project.info).toEqual(info)
        expect((await manager.getSnapshot()).execution).toMatchObject({
          execution: { id: executionId, status: 'waiting' },
        })
        expect(
          findField(await manager.settings.get('session'), loops),
        ).toMatchObject({
          value: 3,
          effective: { source: 'session', value: 3 },
        })
        expect(await manager.usage.getSummary()).toEqual(originalUsage)
        expect(
          (await manager.usage.listCalls({ scope: 'session' })).items,
        ).toEqual(calls)
        await waitForCost(reopened, 'USD 2.00')
        await reopened.key('F8')
        await reopened.waitFor((frame) => {
          const rows = frame.split('\n')
          const amountBelow = (label: string, amount: string) =>
            rows.some(
              (row, i) => row.includes(label) && rows[i + 1]?.includes(amount),
            )
          return (
            amountBelow('Session total', 'USD 2.00') &&
            amountBelow('Assistant', 'USD 0.75') &&
            amountBelow('review.lint · uart-session (project)', 'USD 1.25')
          )
        })
        await reopened.key('ESCAPE')
        await checkSetting(reopened, 'Overridden by This session · 3')

        async function confirmation() {
          await reopened.click('File')
          await reopened.click('End Session')
          await reopened.waitFor('Pause and Exit')
          const rows = reopened.screen().split('\n')
          const title = rows.findIndex(
            (row) => row.includes('End Session') && row.includes(fa.xmark),
          )
          const footer = rows.findIndex((row) => row.includes('Pause and Exit'))
          expect(title).toBeGreaterThanOrEqual(0)
          expect(footer).toBeGreaterThan(title)
          const header = rows[title] ?? ''
          const left = Bun.stringWidth(header.split('End Session')[0] ?? '')
          const right = Bun.stringWidth(header.split(fa.xmark)[0] ?? '')
          expect(right).toBeGreaterThan(left)
          // Sample dialog cells only: the Settings scrollbar remains visible
          // outside the modal, even between rows of the same wrapped UUID.
          // The focused Cancel button can draw its top border above the footer.
          const prompt = rows
            .slice(title + 1, footer)
            .map((row) => Bun.sliceAnsi(row, left, right).trim())
            .filter((row) => row && !/^┌─+┐$/.test(row))
            .join(' ')
          const match = prompt.match(
            /^Pause execution ([a-f0-9 -]+) and close this session for all clients\?$/,
          )
          expect(match?.[1]?.replaceAll(' ', ''), prompt).toBe(executionId)
        }
        await confirmation()
        await reopened.click('Cancel')
        await reopened.waitFor('Pause and Exit', false)
        expect(end).not.toHaveBeenCalled()
        expect(ended).toEqual([])
        expect(manager.connectionState).toBe('connected')
        expect(await manager.getSnapshot()).toMatchObject({
          session,
          access: 'manager',
          execution: { execution: { id: executionId, status: 'waiting' } },
        })

        await confirmation()
        await reopened.click('Pause and Exit')
        await reopened.waitFor('Project session ended')
        await observe(
          'old renderer teardown',
          () => reopened.ui.renderer.isDestroyed || undefined,
        )
        expect(end).toHaveBeenCalledTimes(1)
        expect(end).toHaveBeenCalledWith({
          sessionId: session.id,
          pauseExecutionId: executionId,
        })
        expect(ended).toEqual([session.id])
        expect(manager.connectionState).toBe('disconnected')
        await expect(manager.getSnapshot()).rejects.toMatchObject({
          code: 'UNAVAILABLE',
        })
      } finally {
        await reopened.close()
      }
    } finally {
      unsubscribe()
      end.mockRestore()
    }

    const fresh = await project.reopenAfterEnd()
    const last = await mount(fresh)
    try {
      expect(project.socket).not.toBe(oldSocket)
      expect(fresh.project.info).toEqual(info)
      expect(fresh.project.session.id).not.toBe(session.id)
      expect(fresh.info.access).toBe('manager')
      // Dropping the override can make the paused execution stale on reopening.
      const previousExecution = await fresh.execution.getState(executionId)
      expect(['paused', 'stale']).toContain(previousExecution.execution.status)
      const settings = await fresh.settings.get('session')
      const field = findField(settings, loops)
      expect(field?.value).toBeUndefined()
      expect(field?.effective).toEqual({ source: 'project', value: 7 })
      expect(findField(settings, parallel)).toEqual(defaults)
      expect(await fresh.usage.getSummary()).toEqual({
        session: { byCurrency: [], unknownCalls: 0 },
        project: originalUsage.project,
      })
      expect((await fresh.usage.listCalls({ scope: 'session' })).items).toEqual(
        [],
      )
      expect((await fresh.usage.listCalls({ scope: 'project' })).items).toEqual(
        calls,
      )
      await waitForCost(last, '$0.00')
      await checkSetting(last, 'Overridden by Project · 7')
      expect(last.screen()).not.toContain('Overridden by This session')
      expect(dispatches).toBe(1)
      expect(assistantDispatches).toBe(1)
    } finally {
      await last.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Group Chat authorizes an execution budget increase only from its current blocking ticket',
  async () => {
    let calls = 0
    const project = await setup(
      '/bin/true',
      '    cwd: .\nexecution:\n  llm_budget: {amount: 2, currency: USD}\n',
      `---
schema_version: 1
version: "1.0.0"
description: Budgeted review
gate: manual
model: team/vendor/model
tasks:
  - inspect: {type: llm, output_format: text}
  - check: {type: llm, output_format: text}
  - finish: {type: llm, output_format: text}
---
<!-- inspect -->
Inspect.
<!-- /inspect -->
<!-- check -->
Check.
<!-- /check -->
<!-- finish -->
Finish.
<!-- /finish -->
`,
      false,
      '',
      async () => {
        calls++
        return {
          text: 'Reviewed.',
          tokens: {},
          ...(calls === 2 ? { charge: { amount: 3, currency: 'USD' } } : {}),
        }
      },
    )
    const { c, observer } = project
    try {
      const home = join(project.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      const executionId = await project.start()
      await until(
        () =>
          project.state.executions.get(executionId).state.execution.status ===
          'waiting',
      )
      const scope = { owner: 'execution', executionId } as const
      const initial = await c.usage.getBudget(scope)
      if (initial?.owner !== 'execution' || !initial.held)
        throw Error('Expected a held execution.')
      const { ticketId } = initial
      expect(initial).toMatchObject({ spent: 3, incomplete: true })
      const chooseTicket = async (
        shell: Awaited<ReturnType<typeof renderShell>>,
      ) => {
        await shell.click('View')
        await shell.click('Group Chat')
        await shell.click('Execution budget reached')
        await shell.waitFor('Recorded spend: 3 USD')
      }

      const viewer = await renderShell(projectManifest(observer), 105, 28)
      try {
        await chooseTicket(viewer)
        await viewer.waitFor('Read only')
        expect(viewer.screen()).not.toMatch(/Increase Budget|Decide Later/)
      } finally {
        await viewer.close()
      }

      const releasing = Promise.withResolvers<void>()
      const writes = mock<typeof c.usage.increaseBudget>(async (request) => {
        if (request.newLimit === 4) await releasing.promise
        return c.usage.increaseBudget(request)
      })
      const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
      const s = await renderShell(
        projectManifest({
          ...c,
          usage: { ...c.usage, increaseBudget: writes },
          subscribe(listener) {
            listeners.add(listener)
            const remove = c.subscribe(listener)
            return () => {
              listeners.delete(listener)
              remove()
            }
          },
        }),
        94,
        25,
      )
      const control = (id: string) => s.ui.renderer.root.findDescendantById(id)
      const clickControl = async (id: string) => {
        await s.waitFor(() => (control(id)?.width ?? 0) > 0)
        const node = control(id)
        if (!node) throw Error(`Missing ${id}.`)
        await act(async () =>
          s.ui.mockMouse.click(node.screenX + 1, node.screenY),
        )
        await s.frame()
      }
      const open = async () => {
        await clickControl('open-execution-budget')
        await s.waitFor('New total limit (USD)')
      }
      const enter = async (value: string) => {
        await clickControl('execution-budget-total')
        expect(s.ui.renderer.currentFocusedEditor?.id).toBe(
          'execution-budget-total',
        )
        for (const char of value) await s.key(char)
      }
      const connection = async (state: 'connected' | 'reconnecting') => {
        await act(async () => {
          for (const listener of listeners)
            listener({ type: 'connection.changed', state })
        })
      }
      const request = (revision: string, newLimit: number) => ({
        executionId,
        ticketId,
        revision,
        newLimit,
      })
      try {
        await chooseTicket(s)
        await s.waitFor('Current limit: 2 USD')
        await s.waitFor('Recorded spend is incomplete.')
        expect(control('ticket-composer')).toBeUndefined()
        await open()
        await act(async () => s.ui.resize(64, 22))
        await s.frame()
        expect(s.screen()).toContain('New total limit (USD)')
        await s.waitFor((screen) =>
          screen
            .split('\n')
            .some(
              (row) =>
                row.includes('Decide Later') && row.includes('Increase Budget'),
            ),
        )
        await enter('2')
        await s.waitFor('Enter a higher total budget.')
        await clickControl('submit-execution-budget')
        expect(writes).not.toHaveBeenCalled()
        await clickControl('defer-execution-budget')
        await s.waitFor('New total limit (USD)', false)
        expect(await c.usage.getBudget(scope)).toEqual(initial)

        await open()
        await s.key('ESCAPE')
        await s.waitFor('New total limit (USD)', false)
        expect(s.ui.renderer.currentFocusedRenderable?.id).toBe(
          'open-execution-budget',
        )
        await act(async () => s.ui.resize(94, 25))
        await s.frame()
        await open()
        await enter('3')
        await s.key('RETURN')
        expect(writes).not.toHaveBeenCalled()
        await connection('reconnecting')
        await s.waitFor('New total limit (USD)', false)
        expect(writes).not.toHaveBeenCalled()
        await connection('connected')
        await open()
        await enter('3')

        // A real update while the form is open must not silently replace its revision.
        const concurrent = await c.usage.increaseBudget(
          request(initial.revision, 2.5),
        )
        expect(concurrent.held).toBe(true)
        await clickControl('submit-execution-budget')
        await s.waitFor('Execution budget changed.')
        expect(writes.mock.calls).toEqual([[request(initial.revision, 3)]])
        expect(await c.usage.getBudget(scope)).toEqual(concurrent)
        await clickControl('defer-execution-budget')
        await s.waitFor('Current limit: 2.5 USD')

        await open()
        await enter('3')
        await clickControl('submit-execution-budget')
        await s.waitFor('New total limit (USD)', false)
        await s.waitFor('Current limit: 3 USD')
        const equal = await c.usage.getBudget(scope)
        expect(equal).toMatchObject({ held: true, ticketId })
        expect((await c.tickets.getTicket(ticketId)).status).toBe('open')
        expect(calls).toBe(2)
        if (!equal) throw Error('Expected a revised budget.')

        await open()
        await enter('4')
        await clickControl('submit-execution-budget')
        await clickControl('submit-execution-budget')
        expect(writes).toHaveBeenCalledTimes(3)
        releasing.resolve()
        await s.waitFor(() => !!control('open-execution-budget'), false)
        expect(writes.mock.calls).toEqual([
          [request(initial.revision, 3)],
          [request(concurrent.revision, 3)],
          [request(equal.revision, 4)],
        ])
        expect(await c.usage.getBudget(scope)).toMatchObject({
          held: false,
          limit: { amount: 4, currency: 'USD' },
        })
        expect((await c.tickets.getTicket(ticketId)).status).toBe('done')
      } finally {
        releasing.resolve()
        await s.close()
      }
    } finally {
      await project.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'Reopening the TUI restores parallel UART work and answers Lint without restarting DV',
  async () => {
    await using project = await openUartDetachProject()
    const { dv, lint, frame, question: prompt } = uartDetach
    const answer = 'Use an active-low reset.'
    const reads: {
      id: string
      request: Parameters<ProjectClient['tools']['readLog']>[1]
      chunk?: LogChunk
    }[] = []
    function recordLogs(client: ProjectClient) {
      const readLog = client.tools.readLog
      client.tools.readLog = async (id, request, options) => {
        const entry: (typeof reads)[number] = { id, request }
        reads.push(entry)
        const chunk = await readLog(id, request, options)
        entry.chunk = chunk
        return chunk
      }
      return client
    }
    async function observe<T>(
      description: string,
      check: () => Promise<T | null | undefined>,
    ) {
      const deadline = performance.now() + 8000
      do {
        const value = await check()
        if (value != null) return value
        await Bun.sleep(25)
      } while (performance.now() < deadline)
      throw Error(`Timed out waiting for ${description}`)
    }
    async function view(
      s: Awaited<ReturnType<typeof renderShell>>,
      label: string,
    ) {
      await s.click('View')
      await s.click(label)
    }
    const client = recordLogs(project.client)
    const initial = await client.getSnapshot()
    expect(initial.access).toBe('manager')
    expect(initial.execution).toBeNull()
    expect(initial.hasExecutionHistory).toBe(false)

    const before = await (async () => {
      const first = await renderShell(projectRoutes(client), 150, 42)
      try {
        await view(first, 'Flow execution')
        await first.waitFor('Simulation')
        await first.key('p', true)
        await first.click('Execute')
        await first.waitFor('Run 2 · Reuse 0 · Skipped 0 · Blocked 0')
        for (const name of ['Simulation', 'Lint'])
          await first.waitFor(new RegExp(`${name} +[^\\n]*Run +[^\\n]*Manual`))
        const confirm = () =>
          first.ui.renderer.root.findDescendantById('execute-confirm')
        await first.waitFor(() => confirm()?.focusable === true)
        const button = confirm()
        if (!button) throw Error('Missing Execute confirmation')
        await act(async () => {
          await first.ui.mockMouse.click(button.screenX + 1, button.screenY)
        })

        const { execution, pendingTickets, tools } = await observe(
          'concurrent DV simulator output and Lint question',
          async () => {
            const snapshot = await client.getSnapshot()
            return snapshot.execution?.steps[dv]?.status === 'running' &&
              snapshot.execution.steps[lint]?.status === 'waiting' &&
              snapshot.pendingTickets.some((ticket) => ticket.needsUserReply) &&
              snapshot.tools.some(
                (call) => call.stepId === dv && call.lastLogAt,
              )
              ? snapshot
              : null
          },
        )
        const executionId = execution?.execution.id
        const dvRunId = execution?.steps[dv]?.currentRunId
        const lintRunId = execution?.steps[lint]?.currentRunId
        const [call] = tools
        const [pending] = pendingTickets
        if (
          !execution ||
          !executionId ||
          !dvRunId ||
          !lintRunId ||
          !call ||
          !pending
        )
          throw Error('Missing concurrent UART identities')
        expect(execution.execution.scope).toEqual({
          type: 'selected',
          stepIds: [dv, lint],
        })
        expect(Object.keys(execution.steps).sort()).toEqual([dv, lint].sort())
        const ticket = await client.tickets.getTicket(pending.id)
        const [questionId] = ticket.openQuestions
        if (!questionId) throw Error('No open Lint question')
        expect(ticket).toMatchObject({
          executionId,
          flow: project.flow,
          title: prompt,
          needsUserReply: true,
          openQuestions: [questionId],
        })
        const question = await client.tickets.getQuestion(questionId)
        const dvRun = await client.execution.getStepRun(dvRunId)
        const lintRun = await client.execution.getStepRun(lintRunId)
        const [invocation] = (
          await client.execution.listInvocations({ stepRunId: lintRunId })
        ).items
        const pid = await observe('simulator PID', () =>
          project.framePid('initial'),
        )
        expect(pid).toMatch(/^[1-9]\d*$/)
        expect(dvRun.workId).not.toBe(lintRun.workId)
        expect(call).toMatchObject({
          executionId,
          stepId: dv,
          tool: 'simulator',
          retryOf: null,
          status: 'running',
        })
        expect(question).toMatchObject({
          ticketId: ticket.id,
          content: prompt,
          status: 'open',
          blocking: true,
          asker: { type: 'step', stepId: lint },
          context: {
            stepRunId: lintRunId,
            workId: lintRun.workId,
            revision: lintRun.revision,
          },
        })
        if (!invocation) throw Error('Missing waiting Lint invocation')
        expect(invocation).toMatchObject({
          status: 'waiting',
          waitingQuestion: { questionId, ticketId: ticket.id },
        })
        expect(project.prompts).toHaveLength(1)
        expect(reads).toHaveLength(0)
        return { executionId, dvRun, lintRun, invocation, call, question, pid }
      } finally {
        try {
          await first.close()
        } finally {
          await client.close()
        }
      }
    })()

    // No renderer or client is attached while this frame is emitted.
    await project.requestFrame('detached')
    expect(
      await observe('detached frame', () => project.framePid('detached')),
    ).toBe(before.pid)
    expect(project.prompts).toHaveLength(1)
    const reopened = recordLogs(await project.connect())
    try {
      const s = await renderShell(projectRoutes(reopened), 150, 42)
      const { executionId, dvRun, lintRun, invocation, call, question, pid } =
        before
      async function sameRunningSimulator() {
        expect((await reopened.tools.listCalls()).map((row) => row.id)).toEqual(
          [call.id],
        )
        expect(await reopened.tools.getCall(call.id)).toMatchObject({
          executionId,
          taskInvocationId: call.taskInvocationId,
          retryOf: null,
          status: 'running',
        })
        expect(await reopened.execution.getStepRun(dvRun.id)).toEqual(dvRun)
        expect(
          (await reopened.execution.listInvocations({ stepRunId: dvRun.id }))
            .items,
        ).toMatchObject([
          {
            id: call.taskInvocationId,
            status: 'running',
            toolCallIds: [call.id],
          },
        ])
        expect(await project.starts()).toEqual([pid])
      }
      try {
        expect(reopened.info.id).not.toBe(client.info.id)
        expect(reopened.info.access).toBe('manager')
        const snapshot = await reopened.getSnapshot()
        expect(snapshot.session).toEqual(initial.session)
        expect(snapshot.execution).toMatchObject({
          execution: { id: executionId, flow: project.flow, status: 'running' },
          steps: {
            [dv]: { currentRunId: dvRun.id, status: 'running' },
            [lint]: { currentRunId: lintRun.id, status: 'waiting' },
          },
        })
        expect(snapshot.pendingTickets).toMatchObject([
          { id: question.ticketId, executionId, needsUserReply: true },
        ])
        expect(await reopened.tickets.getQuestion(question.id)).toEqual(
          question,
        )
        expect(
          (await reopened.execution.listInvocations({ stepRunId: lintRun.id }))
            .items,
        ).toEqual([invocation])
        await sameRunningSimulator()

        await view(s, 'Flow execution')
        await s.click('Simulation')
        await s.waitFor(/DV \/ Simulation[^\n]*\n[^\n]*Running/)
        await s.click('Lint')
        await s.waitFor('Waiting for answer')
        await view(s, 'Task Manager')
        await s.waitFor(/dv\.sim +simulator[^\n]*running/)
        expect(reads).toHaveLength(0)
        expect(s.screen()).not.toContain(frame.detached)
        await s.click(dv)
        await s.waitFor(frame.detached, true, 5000)
        expect(s.screen()).toContain(frame.initial)
        const tail = reads[0]?.chunk
        expect(reads[0]).toMatchObject({ id: call.id, request: { tail: 200 } })
        if (!tail) throw Error('Missing initial simulator tail')
        expect(tail.text).toContain(frame.detached)
        expect(tail.text).not.toContain('UART startup preamble')
        expect(tail.previous).toBeTruthy()

        await project.requestFrame('following')
        await s.waitFor(frame.following, true, 5000)
        expect(
          reads.find((read) => read.chunk?.text.includes(frame.following)),
        ).toMatchObject({ id: call.id, request: { after: tail.next } })

        await view(s, 'Group Chat')
        await s.click(`  ${prompt}`, 3)
        await replyToQuestion(s)
        await s.waitFor('Your answer')
        await act(async () => s.ui.mockInput.pasteBracketedText(answer))
        await s.key('RETURN')
        await s.waitFor('User answered ·', true, 5000)
        const accepted = await reopened.tickets.getQuestion(question.id)
        expect(accepted).toMatchObject({
          status: 'answered',
          ticketId: question.ticketId,
          context: question.context,
          answer: {
            author: { type: 'user' },
            content: answer,
            targets: [
              {
                questionId: question.id,
                workId: question.context.workId,
                revision: question.context.revision,
              },
            ],
          },
        })
        const lintApproval = await observe(
          'Lint continuation at its manual gate',
          async () =>
            (await reopened.getSnapshot()).pendingApprovals.find(
              (approval) => approval.ref.stepRunId === lintRun.id,
            ),
        )
        expect(lintApproval.gate).toBe('manual')
        expect(
          (await reopened.execution.listInvocations({ stepRunId: lintRun.id }))
            .items,
        ).toMatchObject([{ id: invocation.id, status: 'completed' }])
        expect(project.prompts).toHaveLength(2)
        expect(JSON.parse(project.prompts[1] ?? '{}').history).toMatchObject([
          { text: project.ask, feedback: { result: { answer } } },
        ])
        await sameRunningSimulator()

        await view(s, 'Task Manager')
        await s.waitFor(/dv\.sim +simulator[^\n]*running/)
        await s.click(dv)
        await s.waitFor(frame.following, true, 5000)
        await project.requestFrame('answered')
        await s.waitFor(frame.answered, true, 5000)
        expect(
          await observe('post-answer frame PID', () =>
            project.framePid('answered'),
          ),
        ).toBe(pid)
        await sameRunningSimulator()
        expect(reads.every((read) => read.id === call.id)).toBe(true)

        await project.release()
        const dvApproval = await observe(
          'DV result at its manual gate',
          async () =>
            (await reopened.getSnapshot()).pendingApprovals.find(
              (approval) => approval.ref.stepRunId === dvRun.id,
            ),
        )
        expect(dvApproval.gate).toBe('manual')
        expect(await reopened.tools.getCall(call.id)).toMatchObject({
          status: 'completed',
          exitCode: 0,
          retryOf: null,
        })
        expect(
          (await reopened.tools.listHistory()).items.map((c) => c.id),
        ).toEqual([call.id])
        expect(await project.starts()).toEqual([pid])
        expect(
          (await reopened.execution.listStepRuns({ executionId })).items
            .map((run) => run.id)
            .sort(),
        ).toEqual([dvRun.id, lintRun.id].sort())
      } finally {
        await s.close()
      }
    } finally {
      await reopened.close()
    }
  },
  60000,
)
