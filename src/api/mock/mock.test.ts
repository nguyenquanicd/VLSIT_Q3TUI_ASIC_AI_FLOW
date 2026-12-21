import { expect, test } from 'bun:test'
import type { ClientEvent } from '../sync'
import { tickets } from './conversations'
import { seed } from './execution'
import { markdownSection } from './fixtures/uart'
import { createMockLauncher } from './index'
import { connections } from './settings'
import { need, State } from './state'

test('Quota waits and manual retries stay on the invocation without changing Problems', async () => {
  const s = new State('/demo', 'empty')
  s.tasks.push({
    id: 'inv',
    taskId: 'generate',
    declarationId: null,
    stepRunId: 'run',
    type: 'llm',
    startedAt: '2026-12-13T08:00:00Z',
    finishedAt: null,
    status: 'waiting',
    toolCallIds: [],
    heldRequest: {
      requestId: 'request',
      connectionId: 'demo',
      model: 'demo/uart',
      reason: 'Quota reached',
      action: 'wait',
    },
  })
  const task = need(s.tasks[0])
  const api = connections(s)
  await expect(api.retryRequest('request')).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  expect(s.counts).toEqual({ errors: 0, warnings: 0 })
  need(task.heldRequest).action = 'retry'
  await api.retryRequest('request')
  expect(task.heldRequest).toBeUndefined()
  expect(task.status).toBe('running')
  expect(s.counts).toEqual({ errors: 0, warnings: 0 })
})

test('Section identity survives a rename while its revision tracks title and direct content', () => {
  const initial = markdownSection({
    id: 'uart-tx',
    title: 'Transmitter',
    level: 2,
    content: 'Hold TX high.',
  })
  const renamed = markdownSection({ ...initial, title: 'UART transmitter' })
  expect(renamed.id).toBe(initial.id)
  expect(renamed.revision).not.toBe(initial.revision)
  expect(markdownSection({ ...initial, level: 3 }).revision).toBe(
    initial.revision,
  )
  expect(
    markdownSection({ ...initial, content: 'Drive TX low.' }).revision,
  ).not.toBe(initial.revision)
})

test('Markdown groups span pages without adding review items', async () => {
  const client = await createMockLauncher('flow-tree').openProject('/demo')
  const stepRunId = need(
    (await client.getSnapshot()).execution?.steps['rtl.spec']?.currentRunId,
  )
  const result = await client.review.getResult({ stepRunId })
  const artifact = need(result.outputs.find((o) => o.artifactId === 'spec'))
  const read = async (cursor?: string) => {
    const view = await client.artifacts.getOutputView({
      ...artifact,
      stepRunId,
      limit: 3,
      cursor,
    })
    if (view.kind !== 'sections') throw Error('Expected sections')
    return view.sections
  }
  const first = await read()
  const group = need(first.items[2])
  expect(group).toMatchObject({
    title: 'Control signals',
    level: 1,
    content: '',
  })
  const second = await read(need(first.nextCursor))
  expect(second.items[0]).toMatchObject({ title: 'Reset', level: 2 })
  const review = await client.review.getReviewItems({ result: result.ref })
  expect(review.items).toHaveLength(6)
  expect(review.items.some((i) => i.itemId === group.id)).toBe(false)
  const frame = need(first.items[0])
  const item = need(review.items.find((i) => i.itemId === frame.id))
  expect(item).toMatchObject({
    itemId: 'frame-format',
    label: 'Frame format',
    itemRevision: frame.revision,
  })
  expect(item.tickets).toHaveLength(1)
  const file = await client.artifacts.getFileContent({
    ...artifact,
    path: item.path,
  })
  expect(file.content).toContain(
    '<!-- section: frame-format -->\n# Frame format',
  )
  expect(file.content).not.toContain(group.id)
})

test('project discovery, definition edits and reset', async () => {
  const launcher = createMockLauncher('empty')
  const c = await launcher.openProject('/demo/rtl')
  const snap = await c.getSnapshot()
  expect(snap.hasExecutionHistory).toBe(false)
  expect(snap.assistantSessionId).toBe((await c.assistant.getSession()).id)
  const key = { kind: 'flow', source: { kind: 'project' }, id: 'uart' } as const
  const source = key.source
  await c.workflow.createDefinition({
    key: { kind: 'step', source, id: 'draft' },
    content: await c.workflow.getDefinitionTemplate('step'),
  })
  await c.workflow.createDefinition({
    key: { kind: 'stage', source, id: 'design' },
    content: await c.workflow.getDefinitionTemplate('stage'),
  })
  const template = await c.workflow.getDefinitionTemplate('flow')
  const doc = await c.workflow.createDefinition({
    key,
    content: template.replace('---\n', '---\ndisplay_name: UART\n'),
  })
  await c.workflow.selectFlow(key)
  const edited = await c.workflow.saveDefinition({
    ...doc,
    key,
    content: template.replace('---\n', '---\ndisplay_name: UART IP\n'),
  })
  expect(edited.revision).not.toBe(doc.revision)
  await expect(
    c.workflow.saveDefinition({ ...doc, key }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  const plan = await c.execution.preview({ flow: key })
  expect((await c.execution.execute({ previewId: plan.id })).outcome).toBe(
    'started',
  )
  await launcher.initializeProject('/demo/rtl')
  expect((await launcher.discoverProject('/demo/rtl/src')).path).toBe(
    '/demo/rtl',
  )
  expect(
    await (await launcher.openProject('/demo/rtl')).workflow.listFlows(),
  ).toHaveLength(0)
  launcher.reset()
  expect(
    await (await launcher.openProject('/demo')).workflow.listFlows(),
  ).toHaveLength(0)
  await expect(c.getSnapshot()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

test('manager and observer share changes, including delayed events and session termination', async () => {
  const l = createMockLauncher()
  const a = await l.openProject('/demo'),
    b = await l.openProject('/demo')
  expect(b.info.access).toBe('read_only')
  const events: ClientEvent[] = []
  b.subscribe((e) => events.push(e))
  const snapshot = await a.getSnapshot()
  const id = need(snapshot.execution).execution.id
  await expect(b.execution.pause(id)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
  l.control().delayEvents()
  await a.execution.pause(id)
  expect(events).toHaveLength(0)
  expect((await b.execution.getState(id)).execution.status).toBe('paused')
  l.control().flushEvents()
  expect(events[0]?.type).toBe('project.changed')
  await a.execution.resume(id)
  await expect(
    a.project.endSession({ sessionId: snapshot.session.id }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  await a.project.endSession({
    sessionId: snapshot.session.id,
    pauseExecutionId: id,
  })
  expect(events.at(-1)?.type).toBe('session.ended')
  expect(b.connectionState).toBe('disconnected')
  const next = await l.openProject('/demo')
  expect(next.project.session.id).not.toBe(snapshot.session.id)
  expect((await next.usage.getSummary()).session.byCurrency).toHaveLength(0)
})

test('resume restarts paused calls but keeps explicit interrupts waiting', async () => {
  const l = createMockLauncher()
  const c = await l.openProject('/demo')
  const [a, b] = await c.tools.listCalls()
  if (!a || !b) throw Error('Expected two calls')
  await c.tools.interrupt(a.id)
  await c.execution.pause(b.executionId)
  await expect(c.tools.retry(a.id)).rejects.toMatchObject({ code: 'BLOCKED' })
  await c.execution.resume(b.executionId)
  const calls = await c.tools.listCalls()
  expect(calls.find((x) => x.id === a.id)?.status).toBe('interrupted')
  expect(calls.find((x) => x.retryOf === b.id)?.taskInvocationId).toBe(
    b.taskInvocationId,
  )
  expect((await c.tools.listHistory()).items.some((x) => x.id === b.id)).toBe(
    true,
  )
})

test('separate cursors, retry history and reconnect', async () => {
  const launcher = createMockLauncher()
  const c = await launcher.openProject('/demo')
  const calls = await c.tools.listCalls(),
    a = need(calls[0]),
    b = need(calls[1])
  const log = await c.tools.readLog(a.id, { tail: 1 })
  await expect(
    c.tools.readLog(b.id, { after: log.next }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  launcher.control().setConnection('reconnecting')
  launcher.control().appendLog(a.id, 'next')
  launcher.control().setConnection('connected')
  expect((await c.tools.readLog(a.id, { after: log.next })).text).toBe('next\n')
  await c.tools.interrupt(a.id)
  const attempt = await c.tools.retry(a.id)
  expect(attempt.retryOf).toBe(a.id)
  expect(attempt.taskInvocationId).toBe(a.taskInvocationId)
  expect((await c.tools.readLog(a.id)).text).toContain('next')
  expect((await c.tools.readLog(attempt.id)).text).not.toContain('next')
  launcher
    .control()
    .finishRun(
      need(
        (await c.execution.getState(a.executionId)).steps[a.stepId]
          ?.currentRunId,
      ),
    )
  expect((await c.tools.getCall(attempt.id)).status).toBe('completed')
})

test('only an offered intervention authorizes action on one escalation', async () => {
  for (const intervention of [
    undefined,
    { kind: 'extend', attempts: 100 },
    { kind: 'verify' },
    { kind: 'verify', commit: 'a'.repeat(64) },
  ] as const) {
    const state = new State('/demo', 'waiting')
    seed(state)
    const api = tickets(state)
    const ticket = need(state.tickets[0])
    const q = need(state.questions[0])
    const target = {
      questionId: q.id,
      workId: q.context.workId,
      revision: q.context.revision,
    }
    const request = {
      questions: [target] as [typeof target],
      content: 'Check reset again.',
    }
    ticket.escalation = {
      questionId: q.id,
      reason: 'Review needed',
      evidence: [],
    }
    const extend = { kind: 'extend', attempts: 1 } as const
    const invalid = { code: 'VALIDATION_ERROR' }
    await expect(
      api.submitAnswer({ ...request, intervention: extend }),
    ).rejects.toMatchObject(invalid)
    ticket.escalation.actions = ['extend', 'verify']
    for (const action of [
      { kind: 'extend', attempts: 101 },
      { kind: 'verify', commit: 'HEAD' },
    ] as const)
      await expect(
        api.submitAnswer({ ...request, intervention: action }),
      ).rejects.toMatchObject(invalid)
    await expect(
      api.submitAnswer({
        ...request,
        intervention: extend,
        questions: [target, { ...target, questionId: 'other' }],
      }),
    ).rejects.toMatchObject(invalid)
    expect(q.status).toBe('open')
    const answer = await api.submitAnswer({ ...request, intervention })
    expect(answer.intervention).toEqual(intervention)
    expect((await api.getQuestion(q.id)).answer).toEqual(answer)
    expect(ticket.escalation).toBeNull()
    expect(ticket.status).toBe('in-progress')
    expect(ticket.blocking).toBe(true)
  }
})

test('answer waiting ticket, inspect historical output, confirm item and approve exact revision', async () => {
  const c = await createMockLauncher('waiting').openProject('/demo')
  const snapshot = await c.getSnapshot()
  const ticket = await c.tickets.getTicket(need(snapshot.pendingTickets[0]).id)
  const q = await c.tickets.getQuestion(need(ticket.openQuestions[0]))
  await c.tickets.submitAnswer({
    content: 'No parity',
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
  })
  const ref = need(snapshot.pendingApprovals[0]).ref
  const item = need((await c.review.getReviewItems({ result: ref })).items[0])
  const output = need((await c.review.getResult(ref)).outputs[0])
  expect(
    (await c.artifacts.getOutputView({ ...output, stepRunId: ref.stepRunId }))
      .kind,
  ).toBe('document')
  await c.review.confirmItem(item)
  await expect(
    c.review.approve({ ...ref, revision: 'wrong' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  await c.review.approve(ref)
  expect((await c.getSnapshot()).pendingApprovals).toHaveLength(0)
})

test('failed, stale, disconnected and observer scenarios', async () => {
  const l = createMockLauncher('failed')
  const c = await l.openProject('/demo')
  expect((await c.problems.list()).items).toHaveLength(0)
  const snapshot = await c.getSnapshot()
  expect(snapshot.problems).toEqual({ errors: 0, warnings: 0 })
  const executionId = need(snapshot.execution).execution.id
  const events = await c.execution.listActivities({ executionId })
  const failed = need(events.items.find((a) => a.level === 'error'))
  expect(failed.message).toBe('UART width mismatch')
  expect((await c.tools.readLog(need(failed.toolCallId))).text).toContain(
    'width mismatch',
  )
  l.reset('stale')
  const stale = await l.openProject('/demo')
  await expect(
    stale.execution.resume(
      need((await stale.getSnapshot()).execution).execution.id,
    ),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  l.reset('disconnected')
  const offline = await l.openProject('/demo')
  await expect(offline.getSnapshot()).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  })
  l.reset('read-only')
  await expect(
    (await l.openProject('/demo')).assistant.saveDraft('x'),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
})

test('rejection preserves draft and manual streaming advances the queue', async () => {
  const l = createMockLauncher(),
    c = await l.openProject('/demo')
  const sessionId = (await c.assistant.getSession()).id
  const request = {
    sessionId,
    message: 'hello',
    context: { workbench: 'home' as const },
  }
  await c.assistant.saveDraft(request.message)
  l.control().rejectNext()
  await expect(c.assistant.send(request)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  expect(await c.assistant.getDraft()).toBe(request.message)
  await c.assistant.send(request)
  expect(await c.assistant.getDraft()).toBe('')
  const next = await c.assistant.send({ ...request, delivery: 'queue' })
  expect(next.state.status).toBe('queued')
  l.control().respond('first')
  await c.assistant.newSession()
  l.control().respond('second', true, sessionId)
  expect((await c.assistant.listMessages(sessionId)).items.at(-1)?.text).toBe(
    'second',
  )
})

test('invalid settings do not persist and the budget ticket requires a sufficient limit', async () => {
  const l = createMockLauncher(),
    c = await l.openProject('/demo')
  const before = await c.settings.get('project')
  await expect(
    c.settings.apply({
      layer: 'project',
      revision: before.revision,
      edits: [{ op: 'set', path: ['execution', 'max_step_loops'], value: 0 }],
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(await c.settings.get('project')).toEqual(before)
  expect(
    (await c.usage.getBreakdown('session'))[0]?.totals.byCurrency[0]?.amount,
  ).toBe(0.018)
  l.control().holdBudget()
  const ticket = need((await c.getSnapshot()).pendingTickets[0])
  const scope = { owner: 'execution' as const, executionId: ticket.executionId }
  const budget = need(await c.usage.getBudget(scope))
  const request = {
    executionId: scope.executionId,
    ticketId: ticket.id,
    revision: budget.revision,
    newLimit: 0.018,
  }
  const changed = await c.usage.increaseBudget(request)
  expect(changed.held).toBe(true)
  expect(
    (
      await c.usage.increaseBudget({
        ...request,
        revision: changed.revision,
        newLimit: 1,
      })
    ).held,
  ).toBe(false)
  expect((await c.tickets.getTicket(ticket.id)).status).toBe('resolved')
})
