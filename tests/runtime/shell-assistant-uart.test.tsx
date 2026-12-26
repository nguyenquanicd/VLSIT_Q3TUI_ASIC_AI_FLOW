import { afterEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { act } from 'react'
import type { AssistantMessage } from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { projectRoutes } from '../../src/tui/start'
import { q3, replyingAgent } from '../fixtures/agent'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openTestProject } from '../fixtures/project'
import { definition } from '../fixtures/workflow'
import { disposeShell, renderShell } from './shell-fixture'

afterEach(disposeShell)

test.skipIf(process.platform !== 'linux')(
  'Private Assistant explains the selected UART ticket without changing shared state',
  async () => {
    const explanation = 'Check fanout before approval.'
    const request = 'Privately explain this ticket. Do not post a reply.'
    const title = 'Review UART fanout'
    const anchor = 'Check the receive register fanout.'
    let modelCalls = 0
    const answer: ModelSend = async () => {
      if (++modelCalls !== 1) throw Error('Unexpected offline model dispatch')
      return { text: explanation, tokens: {} }
    }
    await using project = await openUartAuthoringProject(true, answer)
    const { client } = project
    const snapshot = await client.getSnapshot()
    const executionId = snapshot.execution?.execution.id
    const stepRunId = snapshot.execution?.steps['rtl.spec']?.currentRunId
    const flow = snapshot.selectedFlow?.flow.key
    if (!executionId || !stepRunId || !flow)
      throw Error('Expected the waiting UART Specification result')
    const run = await client.execution.getStepRun(stepRunId)
    const { id: ticketId } = await client.tickets.createFeedback({
      context: { stepRunId, workId: run.workId, revision: run.revision },
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    const opening = (await client.tickets.listMessages({ ticketId })).items[0]
    if (!opening) throw Error('Missing the feedback ticket opening message')
    await client.tickets.sendMessage({
      ticketId,
      replyTo: opening.id,
      content: anchor,
      recipients: [],
    })

    const sharedState = async () => {
      const ticket = await client.tickets.getTicket(ticketId)
      const thread = await client.tickets.listMessages({ ticketId })
      const questionIds = new Set(ticket.openQuestions)
      for (const message of thread.items)
        if (message.questionId) questionIds.add(message.questionId)
      const questions = await Promise.all(
        Array.from(questionIds, (id) => client.tickets.getQuestion(id)),
      )
      return {
        ticket,
        thread,
        questions,
        resolution: await client.tickets.getResolution(ticketId),
        tickets: await client.tickets.listTickets({ flow }),
        feed: await client.tickets.listMessages({ flow }),
        review: await client.review.getResult({ stepRunId }),
        execution: await client.execution.getState(executionId),
        runs: await client.execution.listStepRuns({ executionId }),
        executions: await client.execution.listExecutions({ flow }),
      }
    }
    const before = await sharedState()
    expect(before.ticket.feedback).toMatchObject({
      intent: 'discuss',
      target: { kind: 'step' },
    })
    expect(before.thread.items.map((message) => message.content)).toContain(
      anchor,
    )
    expect(before.review.approval).toBeNull()
    expect(before.questions).toEqual([])
    expect(before.execution.execution.status).toBe('waiting')
    const session = await client.assistant.getSession()
    expect((await client.assistant.listMessages(session.id)).items).toEqual([])
    await client.assistant.saveDraft(request, session.id)
    const s = await renderShell(projectRoutes(client), 155, 40)
    try {
      await s.click('View')
      await s.click('Group Chat')
      await s.click(`  ${title}`, 3)
      await s.waitFor(anchor)
      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === request
      })
      await s.key('RETURN')
      await s.waitFor(explanation, true, 5000)

      const signal = AbortSignal.timeout(5000)
      let persisted: AssistantMessage[] = []
      while (!signal.aborted) {
        persisted = (
          await client.assistant.listMessages(session.id, {}, { signal })
        ).items
        if (
          persisted.some(
            (message) =>
              message.role === 'assistant' &&
              message.state.status === 'completed' &&
              message.text === explanation,
          )
        )
          break
        await s.frame()
      }
      const user = persisted.find((message) => message.role === 'user')
      const reply = persisted.find((message) => message.role === 'assistant')
      expect(persisted).toHaveLength(2)
      expect(user).toMatchObject({ sessionId: session.id, text: request })
      expect(user?.role === 'user' && user.context).toEqual({
        workbench: 'group_chat',
        ticketId,
      })
      expect(reply).toMatchObject({
        sessionId: session.id,
        turnId: user?.turnId,
        state: { status: 'completed' },
        text: explanation,
      })
      expect(modelCalls).toBe(1)
      await s.click('Tickets')
      await s.waitFor(explanation, false)
      expect(s.screen()).toContain(anchor)
      expect(s.screen()).not.toContain(request)
      expect(await sharedState()).toEqual(before)
    } finally {
      await s.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'Assistant Execute to Lint uses the scope and gates shown in the UART Execute dialog',
  async () => {
    const flow = { id: 'uart', source: { kind: 'project' } } as const
    const scope = { type: 'to', to: 'dv.lint' } as const
    const selected = {
      type: 'selected',
      stepIds: ['rtl.spec', 'rtl.generate', 'dv.lint'],
    } as const
    const request = 'Execute to Lint using the default gates.'
    const reply = 'Execution accepted.'
    const action = q3('q3_execute_flow', {
      flow,
      scope,
      mode: 'default',
      force: false,
    })
    let dispatches = 0
    const answer: ModelSend = async () => {
      if (++dispatches === 1) return { text: action, tokens: {} }
      if (dispatches === 2) return { text: reply, tokens: {} }
      throw Error('Unexpected offline model dispatch')
    }
    await using project = await openUartAuthoringProject('unstarted', answer)
    const { client } = project
    const preview = client.execution.preview
    let dialogPlan: Awaited<ReturnType<typeof preview>> | undefined
    const observed = spyOn(client.execution, 'preview').mockImplementation(
      async (request, options) => {
        const result = await preview(request, options)
        if (
          result.scope.type === 'selected' &&
          result.scope.stepIds.length === selected.stepIds.length &&
          result.scope.stepIds.every((id, i) => id === selected.stepIds[i])
        )
          dialogPlan = result
        return result
      },
    )
    const session = await client.assistant.getSession()
    await client.assistant.saveDraft(request, session.id)
    const listExecutions = () => client.execution.listExecutions({ flow })
    const assistantReply = async () =>
      (await client.assistant.listMessages(session.id)).items.find(
        (message) => message.role === 'assistant',
      )
    const s = await renderShell(projectRoutes(client), 155, 44)
    try {
      expect((await listExecutions()).items).toEqual([])
      await s.click('View')
      await s.click('Flow execution')
      await s.waitFor('By Flow')
      await s.key('p', true)
      await s.waitFor('Search commands')
      for (const key of 'execute') await s.key(key)
      await s.key('RETURN')
      const title = 'Execute — UART Design Flow · Default'
      await s.waitFor(title)
      await s.waitFor('Run 7 · Reuse 0 · Skipped 0 · Blocked 0')
      const triggerY = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes('To  All'))
      await s.click('To  All')
      if (s.ui.renderer.currentFocusedRenderable?.screenY === triggerY)
        await s.key('ARROW_DOWN')
      await s.waitFor(
        () => s.ui.renderer.currentFocusedRenderable?.screenY !== triggerY,
      )
      await s.key('l')
      await s.key('RETURN')
      await s.waitFor('To  Lint')
      await s.waitFor('Run 3 · Reuse 0 · Skipped 4 · Blocked 0')
      for (const name of ['Specification', 'RTL Generation', 'Lint'])
        await s.waitFor(new RegExp(`${name} +[^\\n]*Run +[^\\n]*Manual`))
      for (const name of [
        'Simulation',
        'Formal Verification',
        'Synthesis',
        'Timing Analysis',
      ])
        await s.waitFor(new RegExp(`${name} +[^\\n]*Skipped`))
      const plan = dialogPlan
      if (!plan) throw Error('Missing the selected preview for To Lint')
      expect(plan).toMatchObject({
        flow,
        scope: selected,
        mode: 'default',
        force: false,
        blockers: [],
      })
      expect(plan.steps.map(({ stepId }) => stepId)).toEqual([
        ...selected.stepIds,
      ])
      expect(plan.steps.every((step) => step.action === 'run')).toBe(true)
      expect(observed.mock.calls.map(([request]) => request)).toContainEqual(
        expect.objectContaining({
          flow: { ...flow, kind: 'flow' },
          scope: selected,
          mode: 'default',
          force: false,
        }),
      )
      await s.click('Cancel')
      await s.waitFor(title, false)
      expect((await listExecutions()).items).toEqual([])
      expect(dispatches).toBe(0)

      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === request
      })
      await s.key('RETURN')
      // The user asked to execute, so it starts without a confirmation.
      await s.waitFor(reply, true, 5000)
      await s.waitFor('Waiting 0/3', true, 5000)
      expect(s.screen()).not.toMatch(/Reject[^\n]*Allow once/)
      expect((await assistantReply())?.state).toMatchObject({
        status: 'completed',
      })
      const { items: executions } = await listExecutions()
      expect(executions).toHaveLength(1)
      const [execution] = executions
      if (!execution) throw Error('Missing accepted execution')
      const state = await client.execution.getState(execution.id)
      expect(state.execution).toMatchObject({
        flow,
        scope,
        mode: plan.mode,
        status: 'waiting',
        progress: { total: 3, waiting: 1, pending: 2 },
      })
      const gates = (steps: typeof state.delegation) =>
        steps.map(({ stepId, gate, approval, questions }) => ({
          stepId,
          gate,
          approval,
          questions,
        }))
      expect(gates(state.delegation)).toEqual(gates(plan.steps))
      expect(Object.keys(state.steps).sort()).toEqual(
        plan.steps.map(({ stepId }) => stepId).sort(),
      )
      expect(state.steps).toMatchObject({
        'rtl.spec': { status: 'waiting', reused: false },
        'rtl.generate': { status: 'pending', currentRunId: null },
        'dv.lint': { status: 'pending', currentRunId: null },
      })
      const { items: runs } = await client.execution.listStepRuns({
        executionId: execution.id,
      })
      expect(runs.map(({ stepId, status }) => ({ stepId, status }))).toEqual([
        { stepId: 'rtl.spec', status: 'waiting' },
      ])
      expect(dispatches).toBe(2)
    } finally {
      observed.mockRestore()
      await s.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Assistant keeps the real UART Lint binding through Simulation and starts a new Settings turn',
  async () => {
    const lintQuestion = 'What did this Lint result find?'
    const settingsQuestion = 'Where does this tool configuration come from?'
    const lintReply = 'Lint found no issues.'
    const settingsReply = 'Configured by the project.'
    const releaseLint = Promise.withResolvers<void>()
    const prompts: unknown[] = []
    const answer: ModelSend = async ({ prompt }) => {
      prompts.push(JSON.parse(prompt))
      if (prompts.length === 1) {
        await releaseLint.promise
        return { text: lintReply, tokens: {} }
      }
      if (prompts.length === 2) return { text: settingsReply, tokens: {} }
      throw Error('Unexpected offline model dispatch')
    }
    await using project = await openUartAuthoringProject('lint-context', answer)
    const { client } = project
    const simulatorRelease = join(project.home, 'release-simulator')
    const releaseSimulator = () => Bun.write(simulatorRelease, '')
    await client.settings.apply({
      layer: 'project',
      revision: (await client.settings.get('project')).revision,
      edits: [
        {
          op: 'set',
          path: ['tools', 'simulate', 'cmd'],
          value: `/bin/sh -c 'test -s lint.txt || exit 1; for i in $(seq 1 300); do if test -f "$1"; then echo Simulated > simulation.txt; exit; fi; sleep 0.05; done; exit 1' sh ${JSON.stringify(simulatorRelease)}`,
        },
      ],
    })
    const simulator = (await client.tools.check()).find(
      ({ tool }) => tool === 'simulate',
    )
    if (simulator?.status !== 'untrusted')
      throw Error('Expected the disposable simulator command to require trust')
    await client.workspace.trustExternalSource(
      simulator.source,
      simulator.revision,
    )
    const afterUpdate = async <T,>(
      label: string,
      read: (signal: AbortSignal) => Promise<T | undefined>,
    ): Promise<T> => {
      const signal = AbortSignal.timeout(5000)
      let changed = Promise.withResolvers<void>()
      const wake = () => changed.resolve()
      const unsubscribe = client.subscribe(wake)
      signal.addEventListener('abort', wake, { once: true })
      try {
        while (!signal.aborted) {
          changed = Promise.withResolvers<void>()
          const result = await read(signal)
          if (result !== undefined) return result
          await changed.promise
        }
        throw Error(`Timed out waiting for ${label}`)
      } finally {
        unsubscribe()
        signal.removeEventListener('abort', wake)
      }
    }
    const flow = { id: 'uart', source: { kind: 'project' } } as const
    const preview = await client.execution.preview({
      flow,
      scope: { type: 'to', to: 'dv.sim' },
    })
    expect(preview.blockers).toEqual([])
    const accepted = await client.execution.execute({ previewId: preview.id })
    if (accepted.outcome !== 'started') throw Error(JSON.stringify(accepted))
    const { executionId } = accepted
    const approval = (stepId: string) =>
      afterUpdate(`${stepId} approval`, async (signal) =>
        (await client.getSnapshot({ signal })).pendingApprovals.find(
          (item) => item.stepId === stepId && item.canApprove,
        ),
      )
    for (const stepId of ['rtl.spec', 'rtl.generate'])
      await client.review.approve((await approval(stepId)).ref)
    const { ref: lintRef } = await approval('dv.lint')
    const lint = await client.execution.getStepRun(lintRef.stepRunId)
    expect(lint).toMatchObject({ executionId, stepId: 'dv.lint' })
    const result = await client.review.getResult({ stepRunId: lint.id })
    expect(result.stepId).toBe('dv.lint')
    expect(result.ref.revision).toBeTruthy()
    const [output] = result.outputs
    if (!output) throw Error('Missing the real Lint output')
    expect(
      await client.artifacts.getFileContent({ ...output, path: 'lint.txt' }),
    ).toMatchObject({ encoding: 'utf8', content: 'Passed\n' })
    const lintContext = {
      workbench: 'execution',
      executionId,
      stepRunId: lint.id,
      revision: result.ref.revision,
    } as const
    const settingsContext = {
      workbench: 'settings',
      layer: 'project',
      setting: 'tools.spec',
    } as const
    const settings = await client.settings.get('project')
    const command = settings.fields.find(
      ({ path }) => path.join('.') === 'tools.spec.cmd',
    )
    expect(command?.effective?.source).toBe('project')
    const session = await client.assistant.getSession()
    const s = await renderShell(projectRoutes(client), 420, 44)
    const submit = async (text: string) => {
      await s.key('F7')
      await s.waitFor(() => {
        const editor = s.ui.renderer.currentFocusedEditor
        return editor?.id === 'assistant-prompt' && editor.plainText === text
      })
      await s.key('RETURN')
    }
    const messages = async (signal?: AbortSignal) =>
      (await client.assistant.listMessages(session.id, {}, { signal })).items
    const completed = (turnId: string, text: string) =>
      afterUpdate(`${text} completion`, async (signal) =>
        (await messages(signal)).find(
          (message) =>
            message.role === 'assistant' &&
            message.turnId === turnId &&
            message.state.status === 'completed' &&
            message.text === text,
        ),
      )
    try {
      await s.click('View')
      await s.click('Flow execution')
      await s.waitFor('Lint')
      await s.click('Lint')
      const expectLint = async () => {
        await s.waitFor('Verification / Lint')
        expect(
          (await client.getSnapshot()).execution?.steps['dv.lint']
            ?.currentRunId,
        ).toBe(lint.id)
        const { ref } = await client.review.getResult({ stepRunId: lint.id })
        await s.waitFor(
          ` · ${ref.stepRunId} · ${lint.worktree} · ${ref.revision}`,
        )
      }
      await expectLint()
      await s.waitFor('Simulation')
      await s.click(' Assistant ')
      await s.waitFor('Ask Assistant…')
      await expectLint()
      await s.click('Problems')
      await s.waitFor('No problems to display.')
      await expectLint()
      await s.click('Flow Tree')
      await s.waitFor('Simulation')
      await expectLint()
      expect(s.screen()).not.toContain(`${cod.play_circle} Simulation`)
      expect(
        (await client.getSnapshot()).execution?.steps['dv.sim']?.status,
      ).not.toBe('running')

      await act(async () => {
        await client.review.approve(lintRef)
      })
      await s.waitFor(`${cod.play_circle} Simulation`, true, 5000)
      const running = await client.getSnapshot()
      expect(running.execution).toMatchObject({
        execution: { id: executionId },
        steps: {
          'dv.lint': { currentRunId: lint.id },
          'dv.sim': { status: 'running' },
        },
      })
      await expectLint()
      await releaseSimulator()
      const { ref: simRef } = await approval('dv.sim')
      const simulation = await client.execution.getStepRun(simRef.stepRunId)
      expect(simulation).toMatchObject({ executionId, stepId: 'dv.sim' })
      expect(simulation.id).not.toBe(lint.id)
      expect(simulation.worktree).not.toBe(lint.worktree)
      await s.waitFor('Waiting 3/4', true, 5000)
      await client.assistant.saveDraft(lintQuestion, session.id)
      await submit(lintQuestion)
      await s.waitFor(() => prompts.length === 1, true, 5000)
      await s.click('Flow Tree')
      await s.click('Simulation')
      await s.waitFor('Verification / Simulation')
      await s.waitFor(simulation.workId.slice(0, 13))
      const pending = (await messages()).find(
        (message) => message.role === 'user' && message.text === lintQuestion,
      )
      if (pending?.role !== 'user') throw Error('Missing Lint submission')
      expect(pending.sessionId).toBe(session.id)
      expect(pending.state.status).toBe('running')
      expect(pending.context).toEqual(lintContext)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({
        user: lintQuestion,
        binding: {
          project: project.root,
          binding: lintContext,
          run: {
            id: lint.id,
            stepId: 'dv.lint',
            worktree: lint.worktree,
            revision: lint.revision,
          },
          result: { stepId: 'dv.lint', ref: result.ref },
        },
      })

      releaseLint.resolve()
      await completed(pending.turnId, lintReply)
      await s.key('F7')
      await s.waitFor(lintReply)
      expect(s.screen()).toContain('Verification / Simulation')
      await client.assistant.saveDraft(settingsQuestion, session.id)
      await s.click('Edit')
      await s.click('Settings')
      await s.click(`${cod.chevron_down} User`)
      await s.click('Project')
      await s.click('Tools')
      await s.click('spec')
      await s.waitFor('Project / Tools / spec')
      await submit(settingsQuestion)
      await s.waitFor(settingsReply, true, 5000)
      const entries = await messages()
      const next = entries.find(
        (message) =>
          message.role === 'user' && message.text === settingsQuestion,
      )
      if (next?.role !== 'user') throw Error('Missing Settings submission')
      await completed(next.turnId, settingsReply)
      expect(next.turnId).not.toBe(pending.turnId)
      expect(next.sessionId).toBe(session.id)
      expect(next.context).toEqual(settingsContext)
      expect(await client.assistant.getSession()).toEqual(session)
      expect(await messages()).toHaveLength(4)
      const original = (await messages()).find(
        (message) => message.id === pending.id,
      )
      expect(original).toMatchObject({
        turnId: pending.turnId,
        context: lintContext,
        state: { status: 'completed' },
      })
      expect(prompts).toHaveLength(2)
      const priorReply = { role: 'assistant', text: lintReply }
      expect(prompts[1]).toMatchObject({
        user: settingsQuestion,
        messages: expect.arrayContaining([priorReply]),
        binding: {
          project: project.root,
          binding: settingsContext,
          revision: settings.revision,
          fields: expect.arrayContaining([
            { path: ['tools', 'spec', 'cmd'], effective: command?.effective },
          ]),
        },
      })
    } finally {
      releaseLint.resolve()
      try {
        await releaseSimulator()
      } finally {
        await s.close()
      }
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'Reopening the project keeps Assistant history across flows until /new',
  async () => {
    const firstRequest = 'Summarize North'
    const firstReply = 'North is ready.'
    const secondRequest = 'Compare South with North'
    const secondReply = 'South is also ready.'
    const prompts: unknown[] = []
    // One agent across both servers, so the reopened one resumes its session.
    await using project = await openTestProject({
      agent: replyingAgent(async ({ prompt }) => {
        prompts.push(JSON.parse(prompt))
        if (prompts.length === 1) return { text: firstReply, tokens: {} }
        if (prompts.length === 2) return { text: secondReply, tokens: {} }
        throw Error('Unexpected offline model dispatch')
      }),
    })
    const { client } = project
    const source = { kind: 'project' } as const
    const north = { id: 'north', source } as const
    const south = { id: 'south', source } as const
    for (const [kind, id, body] of [
      ['step', 'lint', 'display_name: Lint'],
      ['stage', 'check', 'steps: [lint]'],
      ['flow', north.id, 'display_name: North Flow\nstages: [check]'],
      ['flow', south.id, 'display_name: South Flow\nstages: [check]'],
    ] as const)
      await client.workflow.createDefinition({
        key: { kind, id, source },
        content: definition(body),
      })
    await client.settings.apply({
      layer: 'user',
      revision: (await client.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { offline: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/offline' },
      ],
    })
    await client.workflow.selectFlow(north)
    const session = await client.assistant.getSession()
    const firstContext = { workbench: 'home', flow: north } as const
    const secondContext = { workbench: 'home', flow: south } as const
    const northSelection = { kind: 'flow', ...north } as const
    const southSelection = { kind: 'flow', ...south } as const
    const selectedFlow = async (c: ProjectClient) =>
      (await c.getSnapshot()).selectedFlow?.flow.key
    type Shell = Awaited<ReturnType<typeof renderShell>>
    const focusedText = (s: Shell) => {
      const editor = s.ui.renderer.currentFocusedEditor
      return editor?.id === 'assistant-prompt' ? editor.plainText : undefined
    }
    const submit = async (
      s: Shell,
      c: ProjectClient,
      request: string,
      reply: string,
    ) => {
      let completed = false
      const unsubscribe = c.subscribe((event) => {
        if (
          event.type === 'assistant.updated' &&
          event.turn.sessionId === session.id &&
          event.turn.state.status === 'completed'
        )
          completed = true
      })
      try {
        await s.waitFor(() => focusedText(s) === request)
        await s.key('RETURN')
        await s.waitFor(() => completed, true, 5000)
        await s.waitFor(reply, true, 5000)
        await s.waitFor(request)
        return (await c.assistant.listMessages(session.id)).items
      } finally {
        unsubscribe()
      }
    }
    const socket = project.socket
    const generation = project.state
    await client.assistant.saveDraft(firstRequest, session.id)
    const initial = await renderShell(projectRoutes(client), 155, 44)
    let before: AssistantMessage[]
    try {
      await initial.waitFor('North Flow')
      expect(await selectedFlow(client)).toEqual(northSelection)
      before = await submit(initial, client, firstRequest, firstReply)
      expect(before).toHaveLength(2)
      const user = before.find((message) => message.role === 'user')
      expect(user).toMatchObject({ sessionId: session.id, text: firstRequest })
      expect(user?.context).toEqual(firstContext)
      const reply = before.find((message) => message.role === 'assistant')
      expect(reply).toMatchObject({
        sessionId: session.id,
        turnId: user?.turnId,
        state: { status: 'completed' },
        text: firstReply,
      })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({
        user: firstRequest,
        messages: [],
        binding: { project: project.root, binding: firstContext },
      })
      await initial.click(`${cod.type_hierarchy} North Flow`)
      await initial.click('South Flow')
      await initial.waitFor(`${cod.type_hierarchy} South Flow`)
      expect(await selectedFlow(client)).toEqual(southSelection)
    } finally {
      await initial.close()
    }

    const reopened = await project.reopen()
    expect(project.socket).not.toBe(socket)
    expect(project.state).not.toBe(generation)
    expect(client.connectionState).toBe('disconnected')
    expect(reopened.info.id).not.toBe(client.info.id)
    expect((await reopened.getSnapshot()).project.path).toBe(project.root)
    expect(await selectedFlow(reopened)).toEqual(southSelection)
    expect(await reopened.assistant.getSession()).toEqual(session)
    expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
      before,
    )
    await reopened.assistant.saveDraft(secondRequest, session.id)
    const s = await renderShell(projectRoutes(reopened), 155, 44)
    try {
      await s.waitFor(`${cod.type_hierarchy} South Flow`)
      const continued = await submit(s, reopened, secondRequest, secondReply)
      expect(continued).toHaveLength(4)
      const earlierIds = new Set(before.map(({ id }) => id))
      expect(continued.filter(({ id }) => earlierIds.has(id))).toEqual(before)
      const next = continued.find(
        (message) => message.role === 'user' && message.text === secondRequest,
      )
      expect(next).toMatchObject({ sessionId: session.id })
      expect(next?.role === 'user' && next.context).toEqual(secondContext)
      const reply = continued.find((message) => message.text === secondReply)
      expect(reply).toMatchObject({
        role: 'assistant',
        sessionId: session.id,
        turnId: next?.turnId,
        state: { status: 'completed' },
      })
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toMatchObject({
        user: secondRequest,
        messages: [
          { role: 'user', text: firstRequest },
          { role: 'assistant', text: firstReply },
        ],
        binding: { project: project.root, binding: secondContext },
      })

      await s.key('F7')
      await s.waitFor(() => focusedText(s) === '')
      await act(async () => {
        await s.ui.mockInput.pasteBracketedText('/new')
      })
      await s.waitFor(() => focusedText(s) === '/new')
      await s.key('RETURN')
      await s.waitFor(secondReply, false)
      await s.waitFor(() => focusedText(s) === '')
      const fresh = await reopened.assistant.getSession()
      expect(fresh.id).not.toBe(session.id)
      expect((await reopened.assistant.listMessages(fresh.id)).items).toEqual(
        [],
      )
      expect(await reopened.assistant.getDraft()).toBe('')
      expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
        continued,
      )
      const conversations = (await reopened.assistant.listSessions()).items
      expect(conversations.map(({ id }) => id).sort()).toEqual(
        [session.id, fresh.id].sort(),
      )
      expect(prompts).toHaveLength(2)

      await s.click(cod.history, 0)
      await s.waitFor('Search conversations')
      for (const key of 'summarize') await s.key(key)
      await s.waitFor(firstRequest)
      await s.key('RETURN')
      await s.waitFor(firstReply)
      await s.waitFor(secondReply)
      expect(await reopened.assistant.getSession()).toEqual(session)
      expect((await reopened.assistant.listMessages(session.id)).items).toEqual(
        continued,
      )
      expect(await selectedFlow(reopened)).toEqual(southSelection)
      expect(prompts).toHaveLength(2)
    } finally {
      await s.close()
    }
  },
  45000,
)
