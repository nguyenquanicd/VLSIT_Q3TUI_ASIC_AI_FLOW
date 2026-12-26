import { afterEach, expect, mock, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { StepRun } from '../../src/api/execution'
import type { ModelSend } from '../../src/server/runtime/models/types'
import {
  askQuestion,
  escalate,
  submitAnswer as recordAnswer,
  save,
} from '../../src/server/tickets/questions'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { q3 } from '../fixtures/agent'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openUartRepairProject } from '../fixtures/flows/uart/repair'
import { until } from '../integration/runtime-fixture'
import {
  disposeShell,
  openTicketProject,
  projectManifest,
  renderShell,
  replyToQuestion,
  trackShellProject,
} from './shell-fixture'

afterEach(disposeShell)

test('Group Chat opens a read-only feed and keeps the selected thread beside private Assistant', async () => {
  await using project = await openTicketProject('Verify register')
  const { client } = project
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
    await s.waitFor('All messages')
    expect(s.screen()).not.toContain('Send')
    await s.click('  Verify register', 3)
    await s.waitFor('Discuss')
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
    await s.waitFor('Review fanout again')
    await s.key('F7')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    expect(context).toEqual({ workbench: 'group_chat', ticketId })
    expect(s.screen()).toContain('Review fanout again')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat filters questions and opens a step ticket using the selected revision', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('Needs your reply')
    await s.waitFor(
      new RegExp(`^[^│\\n]* {2}UART parity +(?:${cod.bell_dot} +)?│`, 'm'),
    )
    expect(s.screen()).toContain('UART parity')
    await s.click('  UART parity', 3)
    await s.waitFor('Should the UART enable parity?')
    await s.click('New')
    await s.frame()
    await s.waitFor('Step  rtl.spec')
    await s.click(`Discuss ${cod.chevron_down}`)
    await s.click('Request Changes')
    await s.click('Describe the issue')
    for (const k of 'check') await s.key(k)
    await s.click('Create ticket')
    await s.waitFor('Create ticket', false)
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
  await using project = await openTicketProject('Open ticket')
  const { client } = project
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
    await s.waitFor('Open ticket')
    await s.click('New')
    await s.waitFor('Step  rtl.spec')
    await s.click('Describe the issue')
    for (const k of 'draft') await s.key(k)
    readOnly = true
    await s.click('Create ticket')
    await s.waitFor('Another client manages this project.')
    expect(s.screen()).toContain('draft')
    expect(create).not.toHaveBeenCalled()
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat uses the chosen worktree when a step ran more than once', async () => {
  await using project = await openUartRepairProject()
  const { client, original, replacement: repairRun } = project
  const existing = await client.tickets.createFeedback({
    context: {
      stepRunId: original.id,
      workId: original.workId,
      revision: original.revision,
    },
    target: { kind: 'step' },
    intent: 'discuss',
    content: 'Review the original checkout',
  })
  const worktreePrefix = (run: StepRun) => {
    const basename = run.worktree.split('/').at(-1)
    if (!basename) throw Error('Expected a worktree basename')
    return basename.slice(0, 8)
  }
  const originalPrefix = worktreePrefix(original)
  const repairPrefix = worktreePrefix(repairRun)
  expect(repairPrefix).not.toBe(originalPrefix)
  expect(repairRun.workId).not.toBe(original.workId)
  expect(repairRun.id).not.toBe(original.id)
  expect(repairRun.revision).not.toBe(original.revision)
  const opening = 'Recheck reset on the repair checkout'
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  Review the original checkout', 3)
    await s.waitFor(`User → rtl.spec · ${existing.context.revision}`)
    await s.click('New')
    await s.waitFor(/Step {2}(?:Select step|rtl\.spec)/)
    if (s.screen().includes('Select step')) {
      const triggerY = s
        .screen()
        .split('\n')
        .findIndex((row) => row.includes('Step  Select step'))
      await s.click('Select step')
      const focus = () => s.ui.renderer.currentFocusedRenderable
      if (focus()?.screenY === triggerY) await s.key('ARROW_DOWN')
      await s.waitFor(() => !!focus() && focus()?.screenY !== triggerY)
      const focusedStep = () => {
        const node = focus()
        if (!node) return false
        const row = s.screen().split('\n')[node.screenY] ?? ''
        return [...row.matchAll(/rtl\.spec/g)].some(({ index }) => {
          const x = Bun.stringWidth(row.slice(0, index))
          return x >= node.screenX && x < node.screenX + node.width
        })
      }
      for (let row = 0; row < 8 && !focusedStep(); row++)
        await s.key('ARROW_DOWN')
      expect(focusedStep()).toBe(true)
      await s.key('RETURN')
    }
    await s.waitFor(`Step  rtl.spec ${cod.chevron_down}`)
    await s.click('Select worktree')
    await s.waitFor(originalPrefix)
    await s.click(repairPrefix)
    await s.waitFor(`Revision ${repairRun.revision}`)
    await s.click('Describe the issue')
    for (const k of opening) await s.key(k)
    await s.click('Create ticket')
    await s.waitFor('Create ticket', false)
    const snapshot = await client.getSnapshot()
    const flow = snapshot.selectedFlow?.flow.key
    if (!flow) throw Error('Missing selected flow')
    const ticket = (await client.tickets.listTickets({ flow })).items.find(
      (t) => t.title === opening,
    )
    if (!ticket) throw Error('Expected a new ticket')
    const record = await client.tickets.getTicket(ticket.id)
    const run = await client.execution.getStepRun(record.context.stepRunId)
    expect(run.id).toBe(repairRun.id)
    expect(run.worktree).toBe(repairRun.worktree)
    expect(record.context.revision).toBe(run.revision)
    expect(record.context.workId).toBe(run.workId)
    expect(record.blocking).toBe(false)
    expect(record.recipient).toEqual({ type: 'step', stepId: 'rtl.spec' })
    const panel = s.ui.renderer.root.findDescendantById('MainPanel')
    if (!panel) throw Error('Missing Group Chat main panel')
    await s.waitFor((frame) => {
      const main = frame
        .split('\n')
        .slice(panel.screenY, panel.screenY + panel.height)
        .map((row) => row.split('│').slice(1).join('│'))
        .join('\n')
      return (
        main.includes(`User → rtl.spec · ${repairRun.revision}`) &&
        main.split(opening).length >= 3
      )
    })
    expect(
      (await client.tickets.listMessages({ ticketId: ticket.id })).items,
    ).toContainEqual(expect.objectContaining({ content: opening }))
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat replies with a completed mention and keeps the draft across F7', async () => {
  await using project = await openTicketProject('Verify register')
  const { client } = project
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
    await s.click('  Verify register', 3)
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
    await s.waitFor('Message or @mention')
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat feed replies to the original message with assigned and explicitly selected work', async () => {
  await using project = await openUartAuthoringProject(
    'published-repair',
    async () => ({
      text: '{"content":"Checked the assigned inputs."}',
      tokens: {},
    }),
  )
  const { client } = project
  const current = async () => (await client.getSnapshot()).execution
  const spec = (await current())?.steps['rtl.spec']?.currentRunId
  if (!spec) throw Error('Missing Specification run')
  const assigned = await client.execution.getStepRun(spec)
  await client.review.approve(
    (await client.review.getResult({ stepRunId: spec })).ref,
  )
  const stepId = 'rtl.generate'
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const signal = AbortSignal.timeout(5000)
  const timedOut = () => reject(Error('Missing Generation run'))
  const refresh = () => {
    void client.getSnapshot({ signal }).then(({ execution }) => {
      const run = execution?.steps[stepId]?.currentRunId
      if (run) resolve(run)
    }, reject)
  }
  const unsubscribe = client.subscribe((event) => {
    if (event.type === 'project.changed' && event.areas.includes('execution'))
      refresh()
  })
  signal.addEventListener('abort', timedOut, { once: true })
  let generation: string
  try {
    refresh()
    generation = await promise
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', timedOut)
  }
  const other = await client.execution.getStepRun(generation)
  const title = 'Compare the checkouts'
  const { id: discussionId } = await client.tickets.createFeedback({
    context: {
      stepRunId: spec,
      workId: assigned.workId,
      revision: assigned.revision,
    },
    target: { kind: 'step' },
    intent: 'discuss',
    content: title,
  })
  const discussion = await client.tickets.getTicket(discussionId)
  const opening = (
    await client.tickets.listMessages({ ticketId: discussionId })
  ).items[0]
  if (!opening) throw Error('Missing original discussion message')
  const runs = await client.execution.listStepRuns({
    executionId: discussion.executionId,
  })
  const otherName = other.worktree.split('/').at(-1)
  if (!otherName) throw Error('Missing alternate checkout name')
  expect(other.workId).not.toBe(discussion.context.workId)
  const send = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, sendMessage: send },
    }),
    150,
    44,
  )
  try {
    await s.click('Ask Assistant')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.id === 'assistant-prompt',
    )
    await s.key('p', true)
    await s.waitFor('Search commands')
    for (const key of 'group chat') await s.key(key)
    await s.waitFor('Group Chat')
    await s.key('RETURN')
    await s.waitFor('All messages')
    await s.click('Open ticket')
    await s.waitFor('Discuss')
    for (const override of [false, true]) {
      const content = `@${stepId} ${override ? 'compare' : 'check'}`
      await s.click('Reply')
      for (const key of content) await s.key(key)
      await s.waitFor(`@${stepId} ·`)
      expect(s.screen()).not.toContain('Select worktree')
      if (override) {
        await s.click(`@${stepId} ·`)
        await s.click(otherName.slice(0, 8))
        await s.waitFor(`@${stepId} · ${otherName}`)
      }
      await s.click('Send')
      await s.waitFor('Message or @mention')
      const workId = override ? other.workId : discussion.context.workId
      expect(send).toHaveBeenCalledTimes(override ? 2 : 1)
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ticketId: discussionId,
          replyTo: opening.id,
          content,
          mentions: [{ participant: { type: 'step', stepId }, workId }],
        }),
      )
      const thread = await client.tickets.listMessages({
        ticketId: discussionId,
      })
      expect(
        thread.items.find((message) => message.content === content),
      ).toMatchObject({
        ticketId: discussionId,
        replyTo: opening.id,
        mentions: [{ participant: { type: 'step', stepId }, workId }],
      })
    }
    expect(
      (await client.tickets.getTicket(discussionId)).feedback?.repairRunId,
    ).toBeUndefined()
    expect(
      (
        await client.execution.listStepRuns({
          executionId: discussion.executionId,
        })
      ).items.map(({ id }) => id),
    ).toEqual(runs.items.map(({ id }) => id))
  } finally {
    s.close()
  }
}, 15000)

test('Group Chat requires a worktree choice for an unresolved STEP mention', async () => {
  const reply = 'Checked the selected Specification checkout.'
  const dispatch = mock<ModelSend>(async () => ({
    text: JSON.stringify({ content: reply }),
    tokens: {},
  }))
  await using project = await openUartAuthoringProject(
    'published-repair',
    dispatch,
  )
  const { client, state } = project
  const started = (await client.getSnapshot()).execution
  const originalId = started?.steps['rtl.spec']?.currentRunId
  if (!originalId) throw Error('Missing original Specification run.')
  await client.review.approve(
    (await client.review.getResult({ stepRunId: originalId })).ref,
  )
  const original = await client.execution.getStepRun(originalId)
  await until(() =>
    state.tools.live().some((call) => call.stepId === 'rtl.generate'),
  )
  const context = (run: StepRun) => ({
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  })
  // Create the second Specification run through the real repair workflow.
  const seed = await client.tickets.createFeedback({
    context: context(original),
    target: { kind: 'step' },
    intent: 'discuss',
    content: 'Recheck the Specification',
  })
  await client.tickets.decideFeedback({
    ticketId: seed.id,
    context: context(original),
    outcome: 'repair',
    reason: 'Verify the revised Specification',
  })
  const preview = await client.review.previewRepair(seed.id)
  const repair = await client.review.confirmRepair({
    previewId: preview.id,
    affectedRuns: 'keep_running',
  })
  await until(() =>
    state.executions
      .get(repair.executionId)
      .runs.some(
        (run) => run.id === repair.stepRunId && run.status === 'waiting',
      ),
  )
  const replacement = await client.execution.getStepRun(repair.stepRunId)
  const executionId = original.executionId
  const stepId = original.stepId
  const runs = () => client.execution.listStepRuns({ executionId })
  const initialRuns = (await runs()).items
  const assigned = initialRuns.find((run) => run.stepId === 'rtl.generate')
  if (!assigned) throw Error('Missing assigned Generation worktree.')
  expect(replacement.executionId).toBe(executionId)
  expect(replacement.stepId).toBe(stepId)
  const choices = new Set([original.workId, replacement.workId])
  expect(choices.size).toBe(2)
  expect(choices.has(assigned.workId)).toBe(false)
  const title = 'Compare checkouts'
  const ticket = await client.tickets.createFeedback({
    context: context(assigned),
    target: { kind: 'step' },
    intent: 'discuss',
    content: title,
  })
  const messages = () => client.tickets.listMessages({ ticketId: ticket.id })
  const before = (await messages()).items
  const [opening] = before
  if (!opening) throw Error('Missing original ticket message.')
  const actor = { type: 'step', stepId } as const
  const send = mock(client.tickets.sendMessage)
  const calls = () =>
    state.usage
      .executionCalls(executionId)
      .filter(
        (call) =>
          call.owner === 'step' &&
          call.taskInvocationId.startsWith('discussion:'),
      )
  const priorCalls = calls()
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        sendMessage: send,
        async listParticipants(id, options) {
          const candidates = await client.tickets.listParticipants(id, options)
          if (id !== ticket.id) return candidates
          // Inject only the absence of a default in the client contract.
          // Both alternatives and the subsequent submit are real IPC.
          return candidates.map((candidate) =>
            candidate.participant.type === 'step' &&
            candidate.participant.stepId === stepId
              ? {
                  ...candidate,
                  worktrees: candidate.worktrees.filter((tree) =>
                    choices.has(tree.workId),
                  ),
                }
              : candidate,
          )
        },
      },
    }),
    150,
    44,
  )
  const prefix = (run: StepRun) => run.worktree.split('/').at(-1)?.slice(0, 8)
  const hasChoice = (frame: string, run: StepRun) =>
    frame
      .split('\n')
      .some(
        (row) =>
          row.includes(`${prefix(run)}`) &&
          row.includes(`· ${run.revision.slice(0, 10)}`),
      )
  const content = `@${stepId} compare the inputs`
  const trigger = `@${stepId} · Select worktree`
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.click(title)
    await s.waitFor('Discuss')
    await s.click('Reply')
    for (const key of content) await s.key(key)
    await s.waitFor(trigger)
    await s.key('RETURN')
    await s.click('Send')
    expect(
      s.ui.renderer.currentFocusedEditor?.plainText ?? s.screen(),
    ).toContain(content)
    expect(send).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect((await messages()).items).toEqual(before)
    expect(calls()).toEqual(priorCalls)
    await s.click(trigger)
    const selected = prefix(replacement)
    if (!selected) throw Error('Missing replacement checkout name.')
    expect(selected).not.toBe(prefix(original))
    await s.waitFor(
      (frame) => hasChoice(frame, original) && hasChoice(frame, replacement),
    )
    await s.click(selected)
    await s.waitFor(trigger, false)
    await s.waitFor(`@${stepId} · ${selected}`)
    expect(send).not.toHaveBeenCalled()
    await s.click('Send')
    await s.waitFor('Message or @mention')
    expect(send).toHaveBeenCalledTimes(1)
    const expected = {
      ticketId: ticket.id,
      replyTo: opening.id,
      content,
      mentions: [{ participant: actor, workId: replacement.workId }],
    }
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining(expected))
    const posted = (await messages()).items.find((m) => m.content === content)
    expect(posted).toMatchObject(expected)
    await s.waitFor(reply)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect((await messages()).items).toContainEqual(
      expect.objectContaining({
        ticketId: ticket.id,
        replyTo: posted?.id,
        sender: actor,
        content: reply,
        context: context(replacement),
      }),
    )
    expect(
      calls().filter((call) => !priorCalls.some(({ id }) => id === call.id)),
    ).toMatchObject([{ owner: 'step', stepId, stepRunId: replacement.id }])
    expect(
      (await client.tickets.getTicket(ticket.id)).feedback?.repairRunId,
    ).toBeUndefined()
    expect((await runs()).items.map(({ id }) => id)).toEqual(
      initialRuns.map(({ id }) => id),
    )
  } finally {
    await s.close()
  }
}, 20000)

test('Group Chat queues a direct question, not a plain User mention, and shows the authorized Assistant answer', async () => {
  const notice = 'FYI @User: parity is under review.'
  const question = 'Should parity be enabled?'
  const answer = 'Enable even parity.'
  const queued = /│[^\n]*Needs your reply/
  let questionId: string | undefined
  let stepTurns = 0
  // One function answers Group Chat participants and the private Assistant.
  const reply: ModelSend = async ({ prompt }) => {
    const request = JSON.parse(prompt)
    const discussion = request.discussion
    const text = discussion?.application
      ? '{"content":"Parity clarified.","application":{"kind":"information"}}'
      : discussion?.actor === 'rtl.spec'
        ? JSON.stringify(
            ++stepTurns === 1
              ? { content: 'Consult @Assistant', mentions: ['Assistant'] }
              : {
                  content: question,
                  question: { to: 'User', blocking: false },
                },
          )
        : discussion?.actor === 'Assistant'
          ? JSON.stringify({ content: notice, mentions: ['User'] })
          : request.observations?.length
            ? 'Answer request handled.'
            : questionId
              ? q3('q3_answer_question', { questionId, content: answer })
              : 'Unexpected request before the question.'
    return { text, tokens: {} }
  }
  await using project = await openTicketProject(
    'Review parity routing',
    false,
    reply,
  )
  const { client, ticketId } = project
  const s = await renderShell(projectManifest(client), 150, 44)
  const title = 'Review parity routing'
  const ticketRow = new RegExp(`^[^│\\n]* {2}${title}[^│\\n]*│`, 'm')
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.click('Open ticket')
    await s.waitFor('Discuss')
    for (const message of ['consult', 'ask']) {
      await s.click('Message or @mention')
      for (const key of `@rtl.spec ${message}`) await s.key(key)
      await s.key('RETURN')
      if (message === 'consult') {
        await s.waitFor(notice, true, 5000)
        expect(await client.tickets.getTicket(ticketId)).toMatchObject({
          needsUserReply: false,
          openQuestions: [],
        })
        expect(s.screen()).not.toMatch(queued)
        await s.click('Needs your reply')
        await s.waitFor('No tickets need your reply.')
        expect(s.screen()).not.toMatch(ticketRow)
      }
    }
    await s.waitFor(question, true, 5000)
    await s.waitFor(queued)
    const originalThread = await client.tickets.getTicket(ticketId)
    expect(originalThread.needsUserReply).toBe(true)
    const [open] = originalThread.openQuestions
    if (!open) throw Error('Missing queued question')
    questionId = open
    const current = () => client.tickets.getQuestion(open)
    const pending = await current()
    expect(pending).toMatchObject({
      ticketId,
      status: 'open',
      content: question,
      asker: { type: 'step', stepId: 'rtl.spec' },
    })
    await s.click('All messages')
    await s.waitFor(ticketRow)
    await s.click(`  ${title}`, 3)
    await s.waitFor(`User → rtl.spec · ${originalThread.context.revision}`)
    await s.waitFor(notice)
    await s.waitFor(question)
    expect(
      (await client.tickets.listMessages({ ticketId })).items,
    ).toContainEqual(expect.objectContaining({ id: pending.messageId }))
    await s.key('F7')
    await s.click('Ask Assistant')
    for (const key of 'Answer the parity question') await s.key(key)
    await s.key('RETURN')
    // The user asked for this answer, so it is saved without a confirmation.
    await s.waitFor('Assistant answered', true, 5000)
    expect(s.screen()).not.toMatch(/Reject[^\n]*Allow once/)
    const saved = await current()
    expect(saved.answer).toMatchObject({
      author: { type: 'assistant' },
      authorization: { id: expect.any(String) },
      content: answer,
    })
    const messages = await client.tickets.listMessages({ ticketId })
    expect(
      messages.items.find(({ id }) => id === saved.messageId)?.answers,
    ).toContainEqual(saved.answer)
    await s.key('F7')
    await s.waitFor(/Assistant answered[^\n]*\n[^\n]*Enable even parity\./)
    expect(s.screen()).not.toMatch(queued)
  } finally {
    s.close()
  }
}, 20000)

test('Step Inspect opens the waiting invocation’s Group Chat ticket', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, questionId, ticketId } = project
  const list = client.execution.listInvocations
  client.execution.listInvocations = async (request, options) => {
    const page = await list(request, options)
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        status: 'waiting' as const,
        waitingQuestion: { questionId, ticketId },
      })),
    }
  }
  const s = await renderShell(projectManifest(client), 135, 40)
  try {
    await s.click('View')
    await s.click('Flow execution')
    await s.click('Specification')
    await s.waitFor('Waiting for answer')
    expect(s.screen().match(/Waiting for answer/g)).toHaveLength(1)
    await s.click('Log')
    await s.frame()
    expect(s.screen()).toContain('Task invocations')
    await s.click('Waiting for answer')
    await s.waitFor('Should the UART enable parity?')
    expect(s.screen()).toContain('Reply')
  } finally {
    s.close()
    await client.close()
  }
})

async function escalationFixture(actions?: ('extend' | 'verify')[]) {
  const project = await openTicketProject('UART parity')
  const { client, state, ticketId } = project
  trackShellProject(project)
  const question = escalate(state, ticketId, 'Repair limit reached')
  const thread = state.tickets.get(ticketId)
  if (!thread.ticket.escalation) throw Error('Expected escalation')
  thread.ticket.escalation.actions = actions
  thread.ticket.repairRounds = 5
  save(state, thread)
  let holdQuestion: (() => Promise<void>) | undefined
  let holdAnswer: (() => Promise<void>) | undefined
  let preflight: { snapshot: () => void; ticket: () => void } | undefined
  const submitAnswer = mock<typeof client.tickets.submitAnswer>(
    async (request) => {
      await holdAnswer?.()
      return request.intervention?.kind === 'verify'
        ? recordAnswer(state, request, undefined, () => {
            // This test checks which evidence the dialog submits, without a handback.
          })
        : client.tickets.submitAnswer(request)
    },
  )
  let observer = false
  let displayedWorkId: string | undefined
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        emit = listener
        return client.subscribe(listener)
      },
      async getSnapshot(options) {
        const view = await client.getSnapshot(options)
        if (!options?.signal) preflight?.snapshot()
        return observer ? { ...view, access: 'read_only' as const } : view
      },
      tickets: {
        ...client.tickets,
        submitAnswer,
        async getTicket(id, options) {
          const current = await client.tickets.getTicket(id, options)
          if (id === ticketId && !options?.signal) preflight?.ticket()
          return current
        },
        async getQuestion(id, options) {
          const current = await client.tickets.getQuestion(id, options)
          if (id === question.id && !options?.signal) await holdQuestion?.()
          return id === question.id && displayedWorkId
            ? {
                ...current,
                context: { ...current.context, workId: displayedWorkId },
              }
            : current
        },
      },
    }),
    90,
    26,
  )
  async function refresh() {
    const { revision } = await client.getSnapshot()
    await act(async () =>
      emit({ type: 'project.changed', revision, areas: ['tickets'] }),
    )
  }
  return {
    ...s,
    questionId: question.id,
    question: () => client.tickets.getQuestion(question.id),
    ticket: () => client.tickets.getTicket(ticketId),
    messages: () => client.tickets.listMessages({ ticketId }),
    submitAnswer,
    holdNextQuestion(read?: () => Promise<void>) {
      holdQuestion = read
    },
    observePreflight(snapshot: () => void, ticket: () => void) {
      preflight = { snapshot, ticket }
    },
    holdNextAnswer(read: () => Promise<void>) {
      holdAnswer = read
    },
    async connection(state: 'reconnecting' | 'connected') {
      await act(async () => emit({ type: 'connection.changed', state }))
    },
    async changeActions(actions: ('extend' | 'verify')[]) {
      const current = state.tickets.get(ticketId)
      if (!current.ticket.escalation) throw Error('Expected escalation')
      current.ticket.escalation.actions = actions
      save(state, current)
      await refresh()
    },
    async projectQuestionWorkId(workId: string) {
      displayedWorkId = workId
      await refresh()
    },
    revoke: () => {
      observer = true
    },
    async open() {
      await s.click('View')
      await s.click('Group Chat')
      await s.frame()
      await s.click('  UART parity', 3)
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
    expect((await s.ticket()).escalation).not.toBeNull()
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.click('Extend')
    expect(s.screen()).toContain('Additional attempts')
    for (const key of '101') await s.key(key)
    await s.click('Authorize')
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.key('BACKSPACE')
    await s.key('0')
    await s.key('RETURN')
    await s.waitFor('Additional attempts', false)
    expect(s.submitAnswer).toHaveBeenCalledTimes(1)
    expect((await s.ticket()).escalation).toBeNull()
    expect(s.submitAnswer.mock.calls[0]?.[0]).toMatchObject({
      questions: [{ questionId: s.questionId }],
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
      await s.waitFor('Full prior commit ID', false)
      expect(s.submitAnswer).toHaveBeenCalledTimes(1)
      expect((await s.ticket()).escalation).toBeNull()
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
    await replyToQuestion(s)
    await s.waitFor('Your guidance')
    expect(s.screen()).not.toContain('Add question')
    for (const key of 'retry') await s.key(key)
    await s.key('RETURN')
    await s.waitFor('Your guidance', false)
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
    await s.waitFor('Another client manages this project.')
    expect(s.submitAnswer).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('A held escalation intervention needs fresh confirmation after reconnect', async () => {
  const s = await escalationFixture(['extend'])
  const extendVisible = (frame: string) =>
    frame
      .split('\n')
      .some((line) => line.includes('│') && line.includes('Extend'))
  const captured = Promise.withResolvers<void>()
  const snapshot = Promise.withResolvers<void>()
  const ticket = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    await s.open()
    const original = await s.ticket()
    const { context, messageId } = await s.question()
    const before = await s.messages()
    s.observePreflight(snapshot.resolve, ticket.resolve)
    s.holdNextQuestion(() => {
      captured.resolve()
      return release.promise
    })
    await s.click('Extend')
    await s.key('2')
    await s.click('Authorize')
    await Promise.all([captured.promise, snapshot.promise, ticket.promise])
    await s.connection('reconnecting')
    await s.waitFor('Reconnecting to project')
    await s.waitFor('Additional attempts', false)
    await s.waitFor(extendVisible, false)
    await s.connection('connected')
    await s.waitFor('Reconnecting to project', false)
    await s.waitFor('Refreshing project', false)
    await act(async () => release.resolve())
    s.holdNextQuestion()
    await s.waitFor(extendVisible)
    expect(s.submitAnswer).not.toHaveBeenCalled()
    expect((await s.ticket()).escalation).toEqual(original.escalation)

    await s.click('Extend')
    await s.waitFor('Additional attempts')
    await s.key('2')
    await s.click('Authorize')
    await s.waitFor('Additional attempts', false)
    expect(s.submitAnswer.mock.calls).toEqual([
      [
        {
          questions: [
            {
              questionId: s.questionId,
              workId: context.workId,
              revision: context.revision,
            },
          ],
          content: 'Authorize 2 more attempts.',
          intervention: { kind: 'extend', attempts: 2 },
        },
      ],
    ])
    expect(await s.ticket()).toMatchObject({
      id: original.id,
      context: original.context,
      discussionTurns: original.discussionTurns,
      repairRounds: original.repairRounds,
      escalation: null,
    })
    expect(await s.question()).toMatchObject({
      context,
      messageId,
      answer: { author: { type: 'user' }, authorization: null },
    })
    expect((await s.messages()).items.map((message) => message.id)).toEqual(
      before.items.map((message) => message.id),
    )
  } finally {
    release.resolve()
    await s.close()
  }
})

test('A refreshed escalation withdraws an open intervention whose action changed', async () => {
  const s = await escalationFixture(['extend'])
  try {
    await s.open()
    await s.click('Extend')
    await s.waitFor('Additional attempts')
    await s.key('3')
    await s.changeActions(['verify'])
    await s.waitFor('Additional attempts', false)
    await s.waitFor('Extend', false)
    await s.waitFor('Group Chat › Message')
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
    await s.waitFor('Verify')
    expect(s.submitAnswer).not.toHaveBeenCalled()
    expect((await s.ticket()).escalation?.actions).toEqual(['verify'])
    await s.click('Verify')
    await s.waitFor('Full prior commit ID')
    await s.projectQuestionWorkId('replacement-worktree')
    await s.waitFor('Full prior commit ID', false)
    expect(s.submitAnswer).not.toHaveBeenCalled()
    await s.click('Verify')
    await s.waitFor('Full prior commit ID')
    await s.waitFor('replacement-worktree')
    await s.key('ESCAPE')
    expect(s.submitAnswer).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('A rejected escalation restores composer focus if its action is withdrawn', async () => {
  const s = await escalationFixture(['extend'])
  const response = Promise.withResolvers<void>()
  s.holdNextAnswer(() => response.promise)
  try {
    await s.open()
    await s.click('Extend')
    await s.key('2')
    await s.click('Authorize')
    await s.waitFor(() => s.submitAnswer.mock.calls.length === 1)
    await act(async () => response.reject(Error('Intervention rejected')))
    await s.waitFor('Intervention rejected')
    expect((await s.ticket()).escalation?.actions).toEqual(['extend'])
    expect(s.screen()).toContain('Additional attempts')

    await s.changeActions(['verify'])
    await s.waitFor('Additional attempts', false)
    await s.waitFor('Intervention rejected', false)
    await s.waitFor(/Group Chat › Message[^\n]*Send[^\n]*New line/)
    expect(s.ui.renderer.currentFocusedEditor?.id).toBe('ticket-composer')
    expect(s.screen()).not.toContain('Extend')
    await s.waitFor('Verify')
    expect(s.submitAnswer).toHaveBeenCalledTimes(1)
  } finally {
    response.resolve()
    await s.close()
  }
})

for (const outcome of ['success', 'failure'] as const) {
  test(`A late escalation ${outcome} leaves the reopened ticket draft alone`, async () => {
    const s = await escalationFixture(['extend'])
    const release = Promise.withResolvers<void>()
    s.holdNextAnswer(() => release.promise)
    try {
      await s.open()
      await s.click('Extend')
      await s.key('2')
      await s.click('Authorize')
      await s.waitFor(() => s.submitAnswer.mock.calls.length === 1)
      await s.connection('reconnecting')
      await s.waitFor('Additional attempts', false)
      await s.connection('connected')
      await s.waitFor('Reconnecting to project', false)
      await s.waitFor('Refreshing project', false)
      await s.click('View')
      await s.click('Task Manager')
      await s.open()
      await s.click('Message or @mention')
      const draft = 'Newer guidance'
      await act(async () =>
        s.ui.renderer.currentFocusedEditor?.insertText(draft),
      )
      await s.waitFor(draft)
      await act(async () => {
        if (outcome === 'success') release.resolve()
        else release.reject(Error('Obsolete intervention error'))
      })
      if (outcome === 'success') await s.waitFor('Authorize 2 more attempts.')
      else await s.frame()
      expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
      expect(s.screen()).not.toContain('Additional attempts')
      expect(s.screen()).not.toContain('Obsolete intervention error')
      expect(s.submitAnswer).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await s.close()
    }
  })
}

test('Group Chat answers an open user question through Reply', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, questionId } = project
  const s = await renderShell(projectManifest(client), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.frame()
    await s.click('  UART parity', 3)
    await s.frame()
    await replyToQuestion(s)
    await s.waitFor('Your answer')
    for (const k of 'yes') await s.key(k)
    await s.key('RETURN')
    await s.waitFor('User answered ·')
    expect((await client.tickets.getQuestion(questionId)).status).toBe(
      'answered',
    )
    await s.waitFor(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat counts only answer targets that require application', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const q = await client.tickets.getQuestion(project.questionId)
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
    await s.waitFor(`${cod.pie_chart} Applied 1/2`)
    expect(s.screen()).toContain(`${cod.pass} Applied`)
    expect(s.screen().match(/Applied/g)).toHaveLength(2)
    expect(s.screen()).not.toContain(`${cod.watch} Pending`)
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat preserves the answer when one selected revision changes', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client } = project
  const q = await client.tickets.getQuestion(project.questionId)
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  let changed = false
  let closed = false
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: {
        ...client.tickets,
        submitAnswer,
        sendMessage,
        async getTicket(id, options) {
          const ticket = await client.tickets.getTicket(id, options)
          return { ...ticket, openQuestions: [...ticket.openQuestions, 'q2'] }
        },
        async getQuestion(id, options) {
          if (id === q.id && closed) return { ...q, status: 'closed' }
          if (id !== 'q2') return client.tickets.getQuestion(id, options)
          return {
            ...q,
            id,
            content: 'Confirm baud rate?',
            context: {
              stepRunId: 'dv-run',
              workId: 'dv-worktree',
              revision: changed
                ? 'changed-dv-revision'
                : 'original-dv-revision',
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
    await s.click('  UART parity', 3)
    await s.frame()
    await replyToQuestion(s)
    await s.click('Add question')
    await s.frame()
    await s.click('Confirm baud rate')
    await s.frame()
    expect(s.screen()).toContain('Answering 2 questions')
    expect(s.screen()).toContain('Worktree dv-worktree')
    expect(s.screen()).toContain('Revision original-dv-revision')
    await s.click('Your answer')
    for (const k of 'yes') await s.key(k)
    changed = true
    await s.key('RETURN')
    await s.waitFor('A question changed')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(s.screen()).toContain('Answering 1 question')
    expect(s.screen()).toContain('Excluded: Confirm baud rate?')
    expect(s.screen()).toContain('Revision original-dv-revision')
    expect(s.screen()).toContain(`Worktree ${q.context.workId}`)
    expect(s.screen()).toContain(`Revision ${q.context.revision}`)
    expect(s.screen()).toContain('yes')
    closed = true
    await s.click('Confirm answer')
    await s.waitFor('No eligible questions remain.')
    expect(s.screen()).toContain('Excluded: Should the UART enable parity?')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe('yes')
    await s.key('RETURN')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  } finally {
    s.close()
    await client.close()
  }
})

test('Group Chat reviews an atomic answer conflict before confirming the open survivor', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, state, ticketId, questionId } = project
  const ticket = await client.tickets.getTicket(ticketId)
  const primary = await client.tickets.getQuestion(questionId)
  const related = await client.tickets.createFeedback({
    context: ticket.context,
    target: { kind: 'step' },
    intent: 'discuss',
    content: 'UART baud rate',
  })
  const other = askQuestion(state, related.id, {
    asker: ticket.recipient,
    recipient: ticket.requester,
    content: 'Confirm baud rate?',
    blocking: false,
  })
  const target = (q: typeof primary) => ({
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  })
  const draft = 'Use even parity and 115200.'
  const prior = 'Already decided: use 9600.'
  const late = 'Historical note, not a decision.'
  const submitAnswer = mock(client.tickets.submitAnswer).mockImplementationOnce(
    async (request) => {
      // Simulate a decision arriving after the UI preflight but before the
      // atomic request checks its selected questions.
      recordAnswer(state, { questions: [target(other)], content: prior })
      return client.tickets.submitAnswer(request)
    },
  )
  const sendMessage = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, submitAnswer, sendMessage },
    }),
    135,
    42,
  )
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.click('  UART parity', 3)
    async function replyTo(content: string) {
      await s.waitFor(content)
      const row = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes(content))
      await s.click('Reply', 1, row - 1)
    }
    await replyTo(primary.content)
    await s.click('Add question')
    await s.click(other.content)
    await s.waitFor('Answering 2 questions')
    await s.click('Your answer')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(draft)
    })
    await s.key('RETURN')
    await s.waitFor('Confirm answer')
    expect(s.screen()).toContain(
      `Excluded: ${other.content} · Already answered`,
    )
    expect(s.screen()).toContain(`Worktree ${primary.context.workId}`)
    expect(s.screen()).toContain(`Revision ${primary.context.revision}`)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    expect((await client.tickets.getQuestion(primary.id)).status).toBe('open')
    const settled = (await client.tickets.getQuestion(other.id)).answer
    expect(settled?.content).toBe(prior)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(primary), target(other)] }],
    ])
    expect(sendMessage).not.toHaveBeenCalled()

    await s.key('END')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText('!')
    })
    const revisedDraft = `${draft}!`
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(revisedDraft)
    await s.click('Confirm answer')
    await s.waitFor('Answering 1 question', false)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(primary), target(other)] }],
      [{ content: revisedDraft, questions: [target(primary)] }],
    ])
    expect((await client.tickets.getQuestion(primary.id)).answer?.content).toBe(
      revisedDraft,
    )
    await s.click('  UART baud rate', 3)
    await s.waitFor(prior)
    await replyTo(other.content)
    await s.waitFor(`Reply to rtl.spec · ${other.content}`)
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(late)
    })
    await s.key('RETURN')
    await s.waitFor('Reply to rtl.spec', false)
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      ticketId: related.id,
      replyTo: other.messageId,
      content: late,
    })
    const history = await client.tickets.listMessages({ ticketId: related.id })
    expect(history.items).toContainEqual(
      expect.objectContaining({ replyTo: other.messageId, content: late }),
    )
    expect(submitAnswer).toHaveBeenCalledTimes(2)
    expect((await client.tickets.getQuestion(other.id)).answer).toEqual(settled)
  } finally {
    await s.close()
    await client.close()
  }
})

test('Group Chat reviews a settled cross-worktree selection before recording the intended answer', async () => {
  await using project = await openUartRepairProject()
  const { client, state, original, replacement } = project
  expect(original.workId).not.toBe(replacement.workId)
  expect(original.revision).not.toBe(replacement.revision)
  const context = (run: StepRun) => ({
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  })
  async function seed(run: StepRun, title: string, content: string) {
    const ticket = await client.tickets.createFeedback({
      context: context(run),
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    // Fixture setup seeds the agent's question; user decisions use real IPC.
    return askQuestion(state, ticket.id, {
      asker: ticket.recipient,
      recipient: ticket.requester,
      content,
      blocking: false,
    })
  }
  const intended = await seed(
    replacement,
    'Parity on the repair checkout',
    'Enable even parity in the repair?',
  )
  const settled = await seed(
    original,
    'Parity on the original checkout',
    'Enable even parity in the original?',
  )
  const target = (q: typeof intended) => ({
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  })
  const draft = 'Use even parity.'
  const prior = 'Keep parity disabled here.'
  const late = 'Historical parity note.'
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  const s = await renderShell(
    projectManifest({
      ...client,
      tickets: { ...client.tickets, submitAnswer, sendMessage },
    }),
    155,
    45,
  )
  try {
    await s.click('Ask Assistant')
    await s.waitFor(
      () => s.ui.renderer.currentFocusedEditor?.id === 'assistant-prompt',
    )
    await s.key('p', true)
    await s.waitFor('Search commands')
    for (const key of 'group chat') await s.key(key)
    await s.waitFor('Group Chat')
    await s.key('RETURN')
    await s.waitFor('All messages')
    async function replyTo(content: string) {
      await s.waitFor(content)
      const row = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes(content))
      await s.click('Reply', 1, row - 1)
    }
    await s.click('  Parity on the repair checkout', 3)
    await replyTo(intended.content)
    await s.waitFor(`Revision ${replacement.revision}`)
    expect(s.screen()).toContain(`Worktree ${replacement.workId}`)
    await s.click('Add question')
    await s.click(settled.content)
    await s.waitFor('Answering 2 questions')
    expect(s.screen()).toContain(`Worktree ${original.workId}`)
    expect(s.screen()).toContain(`Revision ${original.revision}`)
    const references = s
      .screen()
      .split('Answering 2 questions')[1]
      ?.split('Your answer')[0]
    if (!references) throw Error('Missing the two-question composer')
    for (const q of [intended, settled]) {
      const rows = references.split('\n')
      const first = rows.findIndex((row) =>
        row.includes(`rtl.spec · ${q.content}`),
      )
      expect(first).toBeGreaterThanOrEqual(0)
      expect(rows[first + 1]).toContain(`Worktree ${q.context.workId}`)
      expect(rows[first + 2]).toContain(`Revision ${q.context.revision}`)
    }
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    await s.click('Your answer')
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(draft)
    })
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    // One manager: this is a separate public IPC decision outside the UI wrapper.
    await act(async () => {
      await client.tickets.submitAnswer({
        questions: [target(settled)],
        content: prior,
      })
    })
    const closed = await client.tickets.getQuestion(settled.id)
    expect(closed).toMatchObject({
      status: 'answered',
      answer: {
        content: prior,
        targets: [expect.objectContaining(target(settled))],
      },
    })
    const open = await client.tickets.getQuestion(intended.id)
    expect(open.status).toBe('open')
    await s.key('RETURN')
    await s.waitFor('Confirm answer')
    expect(s.screen()).toContain(
      `Excluded: ${settled.content} · Already answered`,
    )
    expect(s.screen()).toContain('Answering 1 question')
    expect(s.screen()).toContain(`Worktree ${replacement.workId}`)
    expect(s.screen()).toContain(`Revision ${replacement.revision}`)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(await client.tickets.getQuestion(intended.id)).toEqual(open)
    expect(await client.tickets.getQuestion(settled.id)).toEqual(closed)

    await s.click('Confirm answer')
    await s.waitFor('Answering 1 question', false)
    expect(submitAnswer.mock.calls).toEqual([
      [{ content: draft, questions: [target(intended)] }],
    ])
    const saved = await client.tickets.getQuestion(intended.id)
    expect(saved).toMatchObject({
      status: 'answered',
      answer: {
        content: draft,
        targets: [expect.objectContaining(target(intended))],
      },
    })
    await s.click('  Parity on the original checkout', 3)
    await s.waitFor(prior)
    await replyTo(settled.content)
    await s.waitFor(`Reply to rtl.spec · ${settled.content}`)
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(late)
    })
    await s.key('RETURN')
    await s.waitFor('Reply to rtl.spec', false)
    await s.waitFor(late)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const history = await client.tickets.listMessages({
      ticketId: settled.ticketId,
    })
    expect(history.items).toContainEqual(
      expect.objectContaining({
        ticketId: settled.ticketId,
        replyTo: settled.messageId,
        content: late,
      }),
    )
    expect(submitAnswer).toHaveBeenCalledTimes(1)
    expect(await client.tickets.getQuestion(settled.id)).toEqual(closed)
    expect(await client.tickets.getQuestion(intended.id)).toEqual(saved)
  } finally {
    s.close()
  }
}, 20000)

test('Group Chat fences held replies and ticket pages across flow source changes', async () => {
  await using project = await openTicketProject('UART parity', true)
  const { client, state, ticketId, questionId } = project
  const ticket = await client.tickets.getTicket(ticketId)
  const question = await client.tickets.getQuestion(questionId)
  const other = askQuestion(state, ticketId, {
    asker: ticket.recipient,
    recipient: ticket.requester,
    content: 'Confirm baud rate?',
    blocking: true,
  })
  const otherQuestion = await client.tickets.getQuestion(other.id)
  const initial = await client.getSnapshot()
  const selected = initial.selectedFlow
  if (!selected) throw Error('Missing selected flow')
  const alternate = {
    ...selected,
    flow: {
      ...selected.flow,
      key: { ...selected.flow.key, source: { kind: 'user' as const } },
    },
  }
  const preflight = Promise.withResolvers<typeof question>()
  const failedPage = Promise.withResolvers<void>()
  const stalePage = Promise.withResolvers<void>()
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  const submitAnswer = mock(client.tickets.submitAnswer)
  const sendMessage = mock(client.tickets.sendMessage)
  let selectedFlow = selected
  let heldPreflight = false
  let alternateReads = 0
  let revision = initial.revision
  const uiClient: ProjectClient = {
    ...client,
    subscribe(listener) {
      listeners.add(listener)
      const stop = client.subscribe(listener)
      return () => {
        listeners.delete(listener)
        stop()
      }
    },
    async getSnapshot(options) {
      const snapshot = await client.getSnapshot(options)
      revision = Math.max(revision, snapshot.revision)
      return { ...snapshot, selectedFlow, revision }
    },
    tickets: {
      ...client.tickets,
      submitAnswer,
      sendMessage,
      async listTickets(request, options) {
        if (request?.flow?.source.kind === 'user') {
          const read = ++alternateReads
          await (read === 1 ? failedPage.promise : stalePage.promise)
          if (read === 1) throw Error('Alternate ticket page unavailable')
          return { items: [] }
        }
        return client.tickets.listTickets(request, options)
      },
      async getQuestion(id, options) {
        if (!options && id === questionId && !heldPreflight) {
          heldPreflight = true
          return preflight.promise
        }
        return client.tickets.getQuestion(id, options)
      },
    },
  }
  const changeFlow = (flow: typeof selected) =>
    act(async () => {
      selectedFlow = flow
      revision++
      for (const listener of listeners)
        listener({
          type: 'project.changed',
          revision,
          areas: ['workflow'],
        })
    })
  const s = await renderShell(projectManifest(uiClient), 135, 36)
  try {
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor('UART parity')
    await s.click('Needs your reply')
    await s.click('  UART parity', 3)
    await s.waitFor(question.content)
    const questionRow = s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes(question.content))
    await s.click('Reply', 1, questionRow - 1)
    await s.click('Add question')
    await s.click('Confirm baud rate')
    await s.waitFor('Answering 2 questions')
    await s.click('Your answer')
    const text = 'Use even parity and 115200.'
    await act(async () => {
      s.ui.renderer.currentFocusedEditor?.insertText(text)
    })
    await s.waitFor(text)
    await s.key('RETURN')
    await s.waitFor(() => heldPreflight)

    await changeFlow(alternate)
    await s.waitFor(() => alternateReads === 1)
    await s.waitFor('Loading conversations')
    expect(s.screen()).not.toContain('UART parity')
    expect(s.screen()).not.toContain('Answering 2 questions')
    expect(s.screen()).not.toContain(text)
    await s.key('RETURN')
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    await act(async () => failedPage.resolve())
    await s.waitFor('Unable to refresh Group Chat.')
    expect(s.screen()).not.toContain('UART parity')
    await s.click('Retry')
    await s.waitFor(() => alternateReads === 2)

    await changeFlow(selected)
    await s.waitFor('UART parity')
    await s.click('  UART parity', 3)
    await s.waitFor('Answering 2 questions')
    await act(async () => {
      stalePage.resolve()
      preflight.resolve(question)
    })
    await s.frame()
    expect(submitAnswer).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(s.screen()).toContain(question.content)
    expect(s.screen()).toContain(otherQuestion.content)
    expect(s.screen()).toContain(text)
    await s.click(text)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(text)
    await s.key('RETURN')
    await s.waitFor('User answered 2 questions ·')
    const target = (q: typeof question) => ({
      questionId: q.id,
      workId: q.context.workId,
      revision: q.context.revision,
    })
    expect(submitAnswer.mock.calls).toEqual([
      [
        {
          content: text,
          questions: [target(question), target(otherQuestion)],
        },
      ],
    ])
    expect((await client.tickets.getQuestion(questionId)).status).toBe(
      'answered',
    )
    expect((await client.tickets.getQuestion(other.id)).status).toBe('answered')
  } finally {
    preflight.resolve(question)
    failedPage.resolve()
    stalePage.resolve()
    await s.close()
    await client.close()
  }
})
