import { afterEach, expect, mock, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { StepRun } from '../../src/api/execution'
import type { AgentActivity, Ticket } from '../../src/api/tickets'
import { resolutionAction } from '../../src/tui/features/tickets/utils/ticket'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { until } from '../integration/runtime-fixture'
import {
  disposeShell,
  projectManifest,
  renderShell,
  trackShellProject,
} from './shell-fixture'

afterEach(disposeShell)

async function resolutionFixture(
  intent: 'discuss' | 'request_changes',
  overrides?: (client: ProjectClient) => ProjectClient,
  affected = false,
) {
  const project = await openUartAuthoringProject(affected ? 'affected' : true)
  trackShellProject(project)
  const { client } = project
  const id = (await client.getSnapshot()).execution?.steps['rtl.spec']
    ?.currentRunId
  if (!id) throw Error('Missing run')
  const run = await client.execution.getStepRun(id)
  if (affected) {
    const result = await client.review.getResult({ stepRunId: id })
    await client.review.approve(result.ref)
    await until(() =>
      project.state.tools.live().some((call) => call.stepId === 'rtl.generate'),
    )
  }
  const ticket = await client.tickets.createFeedback({
    context: { stepRunId: id, workId: run.workId, revision: run.revision },
    target: { kind: 'step' },
    intent,
    content: 'Reset polarity',
  })
  const s = await renderShell(
    projectManifest(overrides?.(client) ?? client),
    overrides && !affected ? 78 : 120,
    overrides && !affected ? 23 : 32,
  )
  return {
    s,
    client,
    ticket,
    async open(action = 'Resolve') {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('  Reset polarity', 3)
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
    await s.waitFor('Checkout')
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
    await s.waitFor('Checkout')
    await s.click('Start repair')
    await s.waitFor('Preview repair', false)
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
    await s.waitFor('Group Chat › Resolve', false)
    await s.waitFor('Message or @mention', false)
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
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    undefined,
    true,
  )
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    for (const k of 'invert') await s.key(k)
    await s.click('Save and preview')
    await s.waitFor('Affected step')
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
    await s.waitFor('Preview repair', false)
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeTruthy()
  } finally {
    s.close()
    await client.close()
  }
})

for (const invalidation of ['reconnect', 'context'] as const) {
  test(`Group Chat drops a held feedback decision preflight after ${invalidation}`, async () => {
    const captured = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    let hold = false
    let changed = false
    const decide = mock(async () => {
      throw Error('Unexpected feedback write')
    })
    const { s, client, ticket, open } = await resolutionFixture(
      'discuss',
      (c) => ({
        ...c,
        subscribe(listener) {
          emit = listener
          return c.subscribe(listener)
        },
        tickets: {
          ...c.tickets,
          decideFeedback: decide,
          async getTicket(id, options) {
            const current = await c.tickets.getTicket(id, options)
            if (!options?.signal && hold) {
              hold = false
              captured.resolve()
              await release.promise
              return current
            }
            return changed
              ? {
                  ...current,
                  context: { ...current.context, workId: 'different-checkout' },
                }
              : current
          },
        },
      }),
    )
    try {
      await open()
      await s.click('Explain the decision')
      await s.key('x')
      hold = true
      await s.click('Close ticket')
      await captured.promise
      expect(s.screen()).toContain('Resolve ticket')
      if (invalidation === 'reconnect') {
        await act(async () =>
          emit({ type: 'connection.changed', state: 'reconnecting' }),
        )
        await s.waitFor('Reconnecting to project')
        await s.waitFor('Resolve ticket', false)
        await act(async () =>
          emit({ type: 'connection.changed', state: 'connected' }),
        )
      } else {
        changed = true
        const { revision } = await client.getSnapshot()
        await act(async () =>
          emit({ type: 'project.changed', revision, areas: ['tickets'] }),
        )
      }
      await s.waitFor('Resolve ticket', false)
      await act(async () => release.resolve())
      await s.frame()
      expect(decide).not.toHaveBeenCalled()
      expect(
        (await client.tickets.getTicket(ticket.id)).feedback?.decision,
      ).toBeUndefined()
    } finally {
      release.resolve()
      await s.close()
      await client.close()
    }
  })
}

async function reloadableResolution() {
  const reload = {
    emit: (() => {}) as Parameters<ProjectClient['subscribe']>[0],
    fail: false,
    hold: undefined as Promise<void> | undefined,
    change: (ticket: Ticket) => ticket,
    loaded: () => {},
  }
  const fixture = await resolutionFixture('discuss', (c) => ({
    ...c,
    subscribe(listener) {
      reload.emit = listener
      return c.subscribe(listener)
    },
    tickets: {
      ...c.tickets,
      async getTicket(id, options) {
        await reload.hold
        if (reload.fail) throw Error('Read failed')
        return reload.change(await c.tickets.getTicket(id, options))
      },
      // The last read of a reload, so its result is about to be published.
      async getResolution(id, options) {
        const result = await c.tickets.getResolution(id, options)
        reload.loaded()
        return result
      },
    },
  }))
  const { s, client } = fixture
  await s.click('View')
  await s.click('Group Chat')
  await s.click('  Reset polarity', 3)
  const action = () =>
    s.ui.renderer.root.findDescendantById('ticket-resolution')
  await s.waitFor(() => (action()?.width ?? 0) > 0)
  const { revision } = await client.getSnapshot()
  const changed = () =>
    reload.emit({ type: 'project.changed', revision, areas: ['tickets'] })
  return { ...fixture, reload, action, changed }
}

for (const decision of ['unchanged', 'changed'] as const) {
  test(`Group Chat handles a press between a reload and its render when the decision is ${decision}`, async () => {
    const { s, client, reload, action, changed } = await reloadableResolution()
    try {
      const button = action()
      if (!button) throw Error('Missing the ticket action.')
      const loaded = Promise.withResolvers<void>()
      reload.loaded = loaded.resolve
      reload.change = (ticket) => ({
        ...ticket,
        title: 'Reloaded title',
        context:
          decision === 'changed'
            ? { ...ticket.context, workId: 'different-checkout' }
            : ticket.context,
      })
      // React holds the reload's update until this scope ends, so the press
      // lands after the ticket was published and before it is shown.
      await act(async () => {
        changed()
        await loaded.promise
        await Bun.sleep(20)
        await s.ui.renderOnce()
        expect(s.screen()).not.toContain('Reloaded title')
        await s.ui.mockMouse.click(button.screenX + 1, button.screenY)
      })
      await s.waitFor('Reloaded title')
      await s.frame()
      if (decision === 'unchanged') await s.waitFor('Resolve ticket')
      else expect(s.screen()).not.toContain('Resolve ticket')
    } finally {
      await s.close()
      await client.close()
    }
  })
}

test('Group Chat withholds the ticket action after a failed reload and until a reconnect has read again', async () => {
  const { s, client, reload, action, changed } = await reloadableResolution()
  try {
    reload.fail = true
    await act(async () => changed())
    await s.waitFor('Retry')
    expect(action()).toBeUndefined()

    reload.fail = false
    await act(async () => changed())
    await s.waitFor(() => !!action())

    const release = Promise.withResolvers<void>()
    reload.hold = release.promise
    await act(async () =>
      reload.emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor(() => !action())
    await act(async () =>
      reload.emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.frame()
    expect(action()).toBeUndefined()
    await act(async () => release.resolve())
    await s.waitFor(() => !!action())
  } finally {
    await s.close()
    await client.close()
  }
})

test(
  'Group Chat discards a held repair preview and requires a fresh affected choice after reconnect',
  heldRepairReconnect,
  // Includes isolated project setup, two reconnects and durable repair.
  15000,
)

async function heldRepairReconnect() {
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  let forwardEvents = true
  const held = Promise.withResolvers<void>()
  const heldRun = Promise.withResolvers<void>()
  let previewed = false
  let runRead = false
  let holdRun = false
  let finalStart = false
  let phase = 'initial decision'
  let previewSource: StepRun | undefined
  const freshSourceRequests: string[] = []
  let freshSource: StepRun | undefined
  let acknowledged:
    | Awaited<ReturnType<ProjectClient['review']['confirmRepair']>>
    | undefined
  let confirmationError: unknown
  let refreshedRepairRunId: string | undefined
  const plans: Awaited<ReturnType<ProjectClient['review']['previewRepair']>>[] =
    []
  const decisions: Parameters<ProjectClient['tickets']['decideFeedback']>[0][] =
    []
  const confirmations: Parameters<
    ProjectClient['review']['confirmRepair']
  >[0][] = []
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      subscribe(listener) {
        emit = listener
        return c.subscribe((event) => {
          if (forwardEvents) listener(event)
        })
      },
      tickets: {
        ...c.tickets,
        async getTicket(id, options) {
          const current = await c.tickets.getTicket(id, options)
          if (options?.signal && acknowledged && id === acknowledged.ticketId)
            refreshedRepairRunId = current.feedback?.repairRunId
          return current
        },
        decideFeedback(request) {
          decisions.push(request)
          return c.tickets.decideFeedback(request)
        },
      },
      execution: {
        ...c.execution,
        async getStepRun(id, options) {
          const fresh = finalStart && !options?.signal
          if (fresh) freshSourceRequests.push(id)
          const run = await c.execution.getStepRun(id, options)
          if (fresh) freshSource = run
          else if (!options?.signal && id === plans[2]?.result.stepRunId)
            previewSource = run
          if (
            holdRun &&
            !options?.signal &&
            id === plans[1]?.result.stepRunId
          ) {
            holdRun = false
            runRead = true
            await heldRun.promise
          }
          return run
        },
      },
      review: {
        ...c.review,
        async previewRepair(id) {
          const plan = await c.review.previewRepair(id)
          plans.push(plan)
          if (plans.length === 1) {
            previewed = true
            await held.promise
          }
          return plan
        },
        async confirmRepair(request) {
          confirmations.push(request)
          try {
            acknowledged = await c.review.confirmRepair(request)
            return acknowledged
          } catch (error) {
            confirmationError = error
            throw error
          }
        },
      },
    }),
    true,
  )
  const resolutionControl = () =>
    s.ui.renderer.root.findDescendantById('ticket-resolution')
  async function reconnect(dismissed: string) {
    // Use real snapshots for both synthetic reconnects. Do not resume a stream
    // with dropped metrics revisions mid-gesture; the final ACK drives reload.
    forwardEvents = false
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor('Reconnecting to project')
    await s.waitFor(dismissed, false)
    await s.waitFor('Start repair', false)
    await s.waitFor(() => !!resolutionControl(), false)
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await s.waitFor(() => !!resolutionControl())
    await s.waitFor('Preview repair')
  }
  const readyToPreview = () => resolutionControl()?.focusable === true
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await s.waitFor(() => previewed)
    await s.waitFor('Loading preview...')
    phase = 'held preview reconnect'
    await reconnect('Loading preview...')
    await act(async () => held.resolve())
    await s.waitFor('Preview repair')
    await s.waitFor(readyToPreview)
    expect(s.screen()).not.toContain('Start repair')
    expect(plans).toHaveLength(1)
    expect(confirmations).toEqual([])
    expect(decisions).toEqual([
      {
        ticketId: ticket.id,
        context: ticket.context,
        outcome: 'repair',
        reason: 'x',
      },
    ])
    expect((await client.tickets.getTicket(ticket.id)).feedback).toMatchObject({
      decision: decisions[0],
    })

    phase = 'held Stop preflight'
    await s.click('Preview repair')
    await s.waitFor('Choose action')
    await s.click('Choose action')
    await s.click('Stop')
    expect(s.screen()).toContain('Starting repair will stop the listed runs.')
    holdRun = true
    await s.click('Start repair')
    await s.waitFor(() => runRead)
    await reconnect('Starting repair will stop the listed runs.')
    await act(async () => heldRun.resolve())
    expect(confirmations).toEqual([])
    await s.waitFor('Preview repair')
    await s.waitFor(readyToPreview)
    phase = 'fresh preview and affected choice'
    await s.click('Preview repair')
    await s.waitFor('Choose action')
    expect(plans).toHaveLength(3)
    expect(new Set(plans.map((plan) => plan.id)).size).toBe(3)
    const freshPlan = plans[2]
    if (!freshPlan || !previewSource)
      throw Error('Missing third repair preview')
    const sourceIdentity = (run: StepRun) => ({
      id: run.id,
      stepId: run.stepId,
      executionId: run.executionId,
      workId: run.workId,
      worktree: run.worktree,
      revision: run.revision,
    })
    const source = sourceIdentity(previewSource)
    expect(source.id).toBe(freshPlan.result.stepRunId)
    await s.click('Start repair')
    expect(confirmations).toEqual([])
    await s.click('Choose action')
    await s.click('Keep running')
    await s.waitFor(`Keep running ${cod.chevron_down}`)
    expect(confirmations).toEqual([])
    expect(freshSourceRequests).toEqual([])
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeUndefined()

    phase = 'fresh source preflight'
    finalStart = true
    await s.click('Start repair')
    await s.waitFor(() => !!freshSource)
    if (!freshSource) throw Error('Missing fresh source run')
    expect(freshSourceRequests).toEqual([source.id])
    expect(sourceIdentity(freshSource)).toEqual(source)
    phase = 'fresh confirmation dispatch'
    await s.waitFor(() => confirmations.length > 0)
    expect(confirmations).toEqual([
      { previewId: freshPlan.id, affectedRuns: 'keep_running' },
    ])
    phase = 'repair acknowledgement'
    await s.waitFor(() => !!acknowledged || !!confirmationError)
    if (confirmationError) throw confirmationError
    const repair = acknowledged
    if (!repair) throw Error('Missing repair acknowledgement')
    expect(repair).toMatchObject({
      ticketId: ticket.id,
      original: freshPlan.result,
    })
    expect(repair.stepRunId).not.toBe(source.id)
    phase = 'durable repair and refreshed thread'
    await s.waitFor(() => refreshedRepairRunId === repair.stepRunId)
    await s.waitFor('Start repair', false)
    await s.waitFor('Preview repair', false)
    await s.waitFor('Message or @mention')
    expect(decisions).toHaveLength(1)
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBe(repair.stepRunId)
    expect(plans).toHaveLength(3)
    expect(confirmations).toHaveLength(1)
  } catch (cause) {
    throw Error(
      `Repair fixture failed during ${phase}; source reads: ${JSON.stringify(freshSourceRequests)}; confirmations: ${JSON.stringify(confirmations)}\n${s.screen()}`,
      { cause },
    )
  } finally {
    held.resolve()
    heldRun.resolve()
    await s.close()
    await client.close()
  }
}

test('A late accepted feedback decision does not open a preview after leaving Group Chat', async () => {
  const persisted = Promise.withResolvers<void>()
  const acknowledgement = Promise.withResolvers<void>()
  let forwardEvents = true
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const preview = mock(async () => {
    throw Error('Unexpected repair preview')
  })
  const { s, client, ticket, open } = await resolutionFixture(
    'discuss',
    (c) => ({
      ...c,
      subscribe(listener) {
        emit = listener
        return c.subscribe((event) => {
          if (forwardEvents) listener(event)
        })
      },
      review: { ...c.review, previewRepair: preview },
      tickets: {
        ...c.tickets,
        async decideFeedback(request) {
          // Deliver the durable change through the reconnect snapshot instead.
          forwardEvents = false
          const updated = await c.tickets.decideFeedback(request)
          persisted.resolve()
          await acknowledgement.promise
          return updated
        },
      },
    }),
  )
  try {
    await open()
    await s.click('No change')
    await s.click('Repair')
    await s.click('Explain the decision')
    await s.key('x')
    await s.click('Save and preview')
    await persisted.promise
    await act(async () =>
      emit({ type: 'connection.changed', state: 'reconnecting' }),
    )
    await s.waitFor('Reconnecting to project')
    await s.waitFor('Save and preview', false)
    await act(async () =>
      emit({ type: 'connection.changed', state: 'connected' }),
    )
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await s.waitFor('Preview repair')
    const updated = await client.tickets.getTicket(ticket.id)
    expect(updated.feedback?.decision?.outcome).toBe('repair')
    expect(updated.feedback?.repairRunId).toBeUndefined()
    forwardEvents = true
    await s.click('View')
    await s.click('Task Manager')
    expect(s.store.getState().pathname).toBe('/task-manager')
    const focus = s.ui.renderer.currentFocusedRenderable
    await act(async () => acknowledgement.resolve())
    await s.frame()
    expect(s.store.getState().pathname).toBe('/task-manager')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(focus)
    expect(preview).not.toHaveBeenCalled()
    const settled = await client.tickets.getTicket(ticket.id)
    expect(settled.feedback?.decision?.outcome).toBe('repair')
    expect(settled.feedback?.repairRunId).toBeUndefined()
  } finally {
    acknowledgement.resolve()
    await s.close()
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
    await s.waitFor('Pause it')
    expect(s.screen()).not.toContain('Start repair')
    await s.frame()
    await s.click('Refresh preview')
    await s.waitFor('New execution')
    expect(s.screen()).toContain('manual')
    await s.click('Start repair')
    await s.waitFor('Repair plan changed')
    expect(s.screen()).not.toContain('Start repair')
    await s.frame()
    await s.click('Refresh preview')
    await s.waitFor('Repair plan changed', false)
    await act(async () => {
      await until(() => previews === 3)
    })
    await s.waitFor('New execution')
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
    await s.click('  Reset polarity', 3)
    await s.frame()
    await s.click('Message or @mention')
    for (const k of 'draft') await s.key(k)
    const actor = { type: 'assistant' } as const
    await update({ actor, status: 'pending', queued: 1 })
    await s.waitFor('Assistant is queued')
    expect(s.screen()).toContain('+1 queued')
    await update({
      actor: { type: 'step', stepId: 'rtl.generate' },
      status: 'running',
      queued: 2,
    })
    await s.waitFor('rtl.generate is responding')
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
    await s.waitFor('Assistant is waiting for budget')
    expect(s.screen()).not.toContain('+0 queued')
    await update({ actor, status: 'unavailable', queued: 0 })
    await s.waitFor('Assistant needs a model or connection')
    await update()
    await s.waitFor('needs a model or connection', false)
    expect(s.screen()).toContain('draft')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
  } finally {
    s.close()
    await client.close()
  }
})
