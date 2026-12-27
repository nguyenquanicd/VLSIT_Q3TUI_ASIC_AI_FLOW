import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TicketApi } from '../../src/api/tickets'
import type { ResolvedArtifact } from '../../src/api/workflow'
import { capture, readBlob } from '../../src/server/artifacts/evidence'
import { buildView } from '../../src/server/artifacts/views'
import { ProjectState } from '../../src/server/persistence/project-state'
import { askQuestion } from '../../src/server/tickets/questions'
import { createStepTicket, tickets } from '../../src/server/tickets/service'

const key = { id: 'chip', source: { kind: 'project' as const } }
const context = { stepRunId: 'run', workId: 'work', revision: 'base' }
const request = {
  context,
  target: { kind: 'step' as const },
  intent: 'discuss' as const,
  content: 'Check timing',
}
const step = { type: 'step', stepId: 'stage.edit' } as const
const conflict = expect.objectContaining({ code: 'CONFLICT' })
const invalid = expect.objectContaining({ code: 'VALIDATION_ERROR' })
const path = 'report.json'
let root: string, state: ProjectState, api: TicketApi

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-ticket-service-'))
  state = ProjectState.open(root)
  api = tickets(root, state)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function setup(review = true) {
  const artifact: ResolvedArtifact = {
    id: 'report',
    paths: [path],
    excludes: [],
    source: { kind: 'output', stepId: step.stepId, mode: 'create' },
    consumers: [],
    modifiers: [],
    view: { kind: 'table', id: 'name', rows: '$', columns: ['name'], review },
  }
  const scope = { type: 'all' as const }
  state.executions.start({
    flow: {
      key,
      displayName: 'Chip',
      stages: [],
      artifacts: [artifact],
      dependencies: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    target: { branch: 'main', commit: 'base' },
    activities: [],
    capacity: 1,
    version: 0,
    preview: {
      flow: key,
      id: 'p',
      mode: 'default',
      scope,
      force: false,
      steps: [],
      blockers: [],
    },
    state: {
      execution: {
        id: 'exec',
        status: 'waiting',
        mode: 'default',
        flow: key,
        scope,
        startedAt: 'now',
        finishedAt: null,
        progress: {
          total: 1,
          waiting: 1,
          running: 0,
          skipped: 0,
          completed: 0,
          pending: 0,
          paused: 0,
          failed: 0,
          blocked: 0,
        },
      },
      steps: {
        'stage.edit': {
          status: 'waiting',
          currentRunId: 'run',
          freshness: 'fresh',
          reused: false,
        },
      },
      delegation: [],
    },
    runs: [
      {
        id: 'run',
        executionId: 'exec',
        workId: 'work',
        worktree: root,
        stepId: step.stepId,
        revision: context.revision,
        status: 'waiting',
        startedAt: 'now',
        finishedAt: null,
        freshness: 'fresh',
      },
    ],
  })
  writeFileSync(join(root, path), '[{"name":"clk"}]\n')
  const evidence = capture(root, root, artifact)
  const { view, items } = buildView(artifact, evidence.files, (p) =>
    readBlob(root, evidence.hashes[p] ?? ''),
  )
  const row = view.kind === 'table' && view.rows.items[0]
  if (!row) throw Error('Missing fixture row')
  const ref = { stepRunId: 'run', revision: 'reviewed' }
  state.results.put({
    flow: key,
    executionId: 'exec',
    workId: 'work',
    approvable: true,
    inputs: {},
    checks: [],
    items: items.map((item) => ({ ...item, result: ref })),
    evidence: [evidence],
    result: {
      ref,
      stepId: step.stepId,
      gate: 'manual',
      outputs: [
        { flow: key, artifactId: artifact.id, revision: evidence.revision },
      ],
      approval: null,
      canApprove: false,
      repairStarted: false,
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
    },
  })
  return {
    kind: 'output' as const,
    artifactId: artifact.id,
    artifactRevision: evidence.revision,
    path,
    item: { itemId: row.id, itemRevision: row.revision },
  }
}

test('blocking discussion pins the reviewed result and releases only that blocker', async () => {
  const target = setup()
  const selection = { kind: 'lines' as const, first: 1, last: 1 }
  const ticket = await api.createFeedback({
    ...request,
    target,
    blocking: true,
    selection,
  })
  const ticketId = ticket.id
  expect(ticket.context).toEqual(context)
  expect(ticket.evidence).toContainEqual({
    kind: 'result',
    id: 'run',
    revision: 'reviewed',
  })
  const old = state.results.get('run')
  expect(old.items[0]?.tickets).toEqual([ticketId])
  expect(old.result.blockingTickets).toEqual([ticketId])
  expect(await api.getResolution(ticketId)).toBeNull()
  old.result.ref.revision = 'next'
  old.result.blockingTickets = ['other']
  state.results.put(old)
  const decision = {
    ticketId,
    context,
    outcome: 'no_change' as const,
    reason: 'Timing is within limits',
  }
  await expect(
    api.decideFeedback({
      ...decision,
      context: { ...context, revision: 'reviewed' },
    }),
  ).rejects.toEqual(conflict)
  expect((await api.decideFeedback(decision)).status).toBe('done')
  expect(state.results.get('run', 'reviewed').result.blockingTickets).toEqual(
    [],
  )
  expect(state.results.get('run').result.blockingTickets).toEqual(['other'])
  expect((await api.getResolution(ticketId))?.summary).toBe(decision.reason)
  expect((await api.getTicket(ticketId)).feedback?.selection).toEqual(selection)
  expect(
    (await api.listMessages({ ticketId })).items.map((m) => m.content),
  ).toEqual([request.content, decision.reason])
})

test('feedback without item review validates stored rows and line bounds against immutable evidence', async () => {
  const target = setup(false)
  writeFileSync(join(root, path), 'changed\nmore\n')
  for (const stale of [
    { ...target, path: 'other' },
    { ...target, artifactRevision: 'old' },
    { ...target, item: { ...target.item, itemRevision: 'bad' } },
  ]) {
    await expect(
      api.createFeedback({ ...request, target: stale }),
    ).rejects.toEqual(conflict)
  }
  await expect(
    api.createFeedback({
      ...request,
      target,
      selection: { kind: 'lines', first: 1, last: 2 },
    }),
  ).rejects.toEqual(invalid)
  await expect(
    api.createFeedback({
      ...request,
      context: { ...context, workId: 'other' },
    }),
  ).rejects.toEqual(conflict)
  expect(state.tickets.all()).toHaveLength(0)
  const t = await api.createFeedback({
    ...request,
    target,
    intent: 'request_changes',
    blocking: false,
  })
  expect(t.blocking).toBe(false)
  expect(state.results.get('run').result.canApprove).toBe(true)
})

test('repair decision leaves dispatch to preview and preserves a failed pass on re-open', async () => {
  setup()
  const { id: ticketId, blocking } = await api.createFeedback({
    ...request,
    intent: 'request_changes',
  })
  expect(blocking).toBe(true)
  const decision = {
    ticketId,
    context,
    outcome: 'repair' as const,
    reason: 'Fix clock',
  }
  const ticket = await api.decideFeedback(decision)
  expect(ticket.status).toBe('in-progress')
  expect(ticket.feedback?.repairRunId).toBeUndefined()
  expect(state.results.get('run').result).toMatchObject({
    repairStarted: false,
    blockingTickets: [ticketId],
  })
  const thread = state.tickets.get(ticketId)
  if (!thread.ticket.feedback) throw Error()
  thread.ticket.feedback.repairRunId = 'pass'
  thread.ticket.status = 're-open'
  thread.ticket.repairRounds = 1
  thread.resolutions.push({
    ticketId,
    answerIds: [],
    summary: 'Failed',
    repair: null,
    evidence: [],
    verification: {
      context: { ...context, stepRunId: 'pass' },
      outcome: 'failed',
      evidence: [],
    },
  })
  state.tickets.put(thread)
  await expect(
    api.decideFeedback({ ...decision, reason: 'Again' }),
  ).rejects.toEqual(conflict)
  expect(state.tickets.get(ticketId)).toEqual(thread)
})

test('log feedback binds the invocation and tool call to the displayed run', async () => {
  setup()
  for (const id of ['local', 'foreign'])
    state.tools.putInvocation({
      id,
      stepRunId: id === 'local' ? 'run' : 'other',
      toolCallIds: [],
      taskId: 'task',
      declarationId: null,
      type: 'tool',
      status: 'running',
      startedAt: 'now',
      finishedAt: null,
    })
  state.tools.putCall({
    id: 'call',
    retryOf: null,
    executionId: 'exec',
    taskInvocationId: 'local',
    stepId: step.stepId,
    tool: 'check',
    worktree: root,
    cpuCores: null,
    ramBytes: null,
    readBytesPerSecond: null,
    writeBytesPerSecond: null,
    status: 'running',
    statusAt: 'now',
    lastLogAt: null,
    progress: null,
    waitReason: null,
    actions: [],
    startedAt: 'now',
    endedAt: null,
    exitCode: null,
    errors: null,
    warnings: null,
  })
  const target = {
    kind: 'log' as const,
    invocationId: 'local',
    toolCallId: 'call',
  }
  await expect(
    api.createFeedback({
      ...request,
      target: { ...target, invocationId: 'foreign' },
    }),
  ).rejects.toEqual(conflict)
  await expect(
    api.createFeedback({
      ...request,
      target: { ...target, toolCallId: 'other' },
    }),
  ).rejects.toEqual(conflict)
  expect(
    (await api.createFeedback({ ...request, target })).feedback?.target,
  ).toEqual(target)
})

test('thread replies, worktree mentions, feed and pagination stay scoped', async () => {
  setup()
  const { id: ticketId, blocking } = await api.createFeedback(request)
  expect(blocking).toBe(false)
  const second = await api.createFeedback(request)
  const first = (await api.listMessages({ ticketId })).items[0]
  const reply = { ticketId, replyTo: first?.id, content: 'Follow up' }
  await expect(
    api.sendMessage({ ...reply, ticketId: second.id }),
  ).rejects.toEqual(invalid)
  await expect(
    api.sendMessage({
      ...reply,
      mentions: [{ participant: step, workId: 'unknown' }],
    }),
  ).rejects.toEqual(conflict)
  await expect(
    api.sendMessage({
      ...reply,
      recipients: [{ type: 'step', stepId: 'stage.other' }],
    }),
  ).rejects.toEqual(conflict)
  expect(await api.listParticipants(ticketId)).toContainEqual({
    participant: step,
    worktrees: [{ workId: 'work', path: root, revision: 'base' }],
  })
  // Ensure the reply is newer even when both tickets were created in one millisecond.
  if (Date.now() <= Date.parse(second.updatedAt)) await Bun.sleep(2)
  const message = await api.sendMessage({
    ...reply,
    mentions: [{ participant: step }],
  })
  expect(message.mentions).toEqual([{ participant: step, workId: 'work' }])
  expect(message.sender.type).toBe('user')
  expect((await api.getTicket(ticketId)).feedback?.decision).toBeUndefined()
  const page = await api.listMessages({ ticketId, limit: 1 })
  expect(
    (await api.listMessages({ ticketId, cursor: page.nextCursor })).items,
  ).toEqual([message])
  expect((await api.listMessages({ flow: key })).items).toHaveLength(3)
  const recent = await api.listTickets({ flow: key, status: 'open', limit: 1 })
  expect(recent.items.map((t) => t.id)).toEqual([ticketId])
  expect(recent.nextCursor).toBe(ticketId)
  const remaining = await api.listTickets({
    flow: key,
    status: 'open',
    cursor: recent.nextCursor,
  })
  expect(remaining.items.map((t) => t.id)).toEqual([second.id])
  expect(remaining.nextCursor).toBeUndefined()
  expect(
    (await api.listTickets({ flow: { ...key, id: 'other' } })).items,
  ).toHaveLength(0)
})

async function mentionFixture(assigned: 'present' | 'missing') {
  setup()
  const ticket = await api.createFeedback(request)
  const record = state.executions.get(ticket.executionId)
  const original = state.executions.run(ticket.context.stepRunId)
  const alternatives = ['a', 'b'].map((suffix) => ({
    ...original,
    id: `alternate-run-${suffix}`,
    workId: `alternate-work-${suffix}`,
    worktree: join(root, `alternate-work-${suffix}`),
    revision: `alternate-revision-${suffix}`,
  }))
  const [choice, latest] = alternatives
  const current = record.state.steps[step.stepId]
  if (!choice || !latest || !current)
    throw Error('Missing fixture run or STEP.')
  current.currentRunId = latest.id
  // This deliberately seeds an unresolved assignment at the service boundary,
  // not a public operation that removes the original run or rewrites a ticket.
  record.runs = [...alternatives, ...(assigned === 'present' ? [original] : [])]
  state.executions.save(record)
  expect(await api.listParticipants(ticket.id)).toContainEqual({
    participant: step,
    worktrees: [
      ...(assigned === 'present'
        ? [
            {
              workId: ticket.context.workId,
              path: original.worktree,
              revision: ticket.context.revision,
            },
          ]
        : []),
      ...alternatives.map(({ worktree, workId, revision }) => ({
        workId,
        path: worktree,
        revision,
      })),
    ],
  })
  const { id: stepRunId, workId, revision } = choice
  return { ticket, selected: { stepRunId, workId, revision } }
}

test('a STEP mention prefers the assigned Work and a valid override is per message', async () => {
  const { ticket, selected } = await mentionFixture('present')
  const reply = { ticketId: ticket.id, content: 'Review the result.' }
  const mention = { participant: step }
  const implicit = await api.sendMessage({ ...reply, mentions: [mention] })
  const explicit = await api.sendMessage({
    ...reply,
    mentions: [{ ...mention, workId: selected.workId }],
  })
  const next = await api.sendMessage({ ...reply, mentions: [mention] })
  expect(implicit.mentions).toEqual([{ ...mention, workId: context.workId }])
  expect(explicit.mentions).toEqual([{ ...mention, workId: selected.workId }])
  expect(next.mentions).toEqual(implicit.mentions)
  const thread = state.tickets.get(ticket.id)
  expect(thread.discussion).toEqual(
    [implicit, explicit, next].map((message) => ({
      messageId: message.id,
      actor: step,
      context: message.id === explicit.id ? selected : ticket.context,
      status: 'pending',
    })),
  )
  expect(thread.ticket.context).toEqual(ticket.context)
  expect(thread.ticket.evidence).toEqual(ticket.evidence)
})

test('an unresolved STEP mention with two Works requires a valid explicit choice before publication', async () => {
  const { ticket, selected } = await mentionFixture('missing')
  const reply = { ticketId: ticket.id, content: 'Review the selected Work.' }
  const mention = { participant: step }
  const priorThreads = state.tickets.all()
  const priorExecution = state.executions.get(ticket.executionId)
  const priorResult = state.results.get(ticket.context.stepRunId)
  const selectWork = expect.objectContaining({
    code: 'CONFLICT',
    message: 'Select an available worktree.',
  })
  for (const invalidMention of [
    mention,
    { ...mention, workId: ticket.context.workId },
    { ...mention, workId: 'unknown' },
  ]) {
    await expect(
      api.sendMessage({
        ...reply,
        mentions: [{ participant: { type: 'assistant' } }, invalidMention],
      }),
    ).rejects.toEqual(selectWork)
    expect(state.tickets.all()).toEqual(priorThreads)
    expect(state.tickets.pendingDiscussions()).toEqual([])
    expect(state.executions.get(ticket.executionId)).toEqual(priorExecution)
    expect(state.results.get(ticket.context.stepRunId)).toEqual(priorResult)
  }

  const posted = await api.sendMessage({
    ...reply,
    mentions: [{ ...mention, workId: selected.workId }],
  })
  expect(posted.mentions).toEqual([{ ...mention, workId: selected.workId }])
  const thread = state.tickets.get(ticket.id)
  expect(thread.discussion).toEqual([
    {
      messageId: posted.id,
      actor: step,
      context: selected,
      status: 'pending',
    },
  ])
  expect(thread.messages).toHaveLength(2)
  expect(thread.ticket.context).toEqual(ticket.context)
  expect(thread.ticket.evidence).toEqual(ticket.evidence)
})

test('failure after linking rolls back the ticket, message, blocker and item together', async () => {
  const target = setup()
  const link = state.results.link.bind(state.results)
  const failure = spyOn(state.results, 'link').mockImplementation((...args) => {
    link(...args)
    throw new Error('Link interrupted')
  })
  try {
    await expect(
      api.createFeedback({ ...request, target, blocking: true }),
    ).rejects.toThrow('Link interrupted')
  } finally {
    failure.mockRestore()
  }
  expect(state.tickets.all()).toEqual([])
  const data = state.results.get('run')
  expect(data.items[0]?.tickets).toEqual([])
  expect(data.result.blockingTickets).toEqual([])
})

test('questions use the shared answer operation and needsUserReply filter', async () => {
  setup()
  const { id } = await api.createFeedback(request)
  const q = askQuestion(state, id, {
    asker: step,
    recipient: { type: 'user' },
    content: 'Proceed?',
    blocking: true,
  })
  expect(
    (await api.listTickets({ flow: key, needsUserReply: true })).items[0]?.id,
  ).toBe(id)
  const answer = await api.submitAnswer({
    questions: [{ questionId: q.id, workId: 'work', revision: 'base' }],
    content: 'Yes',
  })
  expect((await api.getQuestion(q.id)).answer?.id).toBe(answer.id)
  expect(
    (await api.listTickets({ flow: key, needsUserReply: true })).items,
  ).toHaveLength(0)
})

test('step reports cannot be filed from an inactive run or a foreign invocation', () => {
  setup()
  const run = state.executions.run('run')
  const report = {
    recipient: 'stage.other' as const,
    title: 'Mismatch',
    content: 'Review report',
    artifacts: [],
    blocking: true,
  }
  expect(() => createStepTicket(state, run, 'missing', report)).toThrow(
    'not active',
  )
  expect(state.tickets.all()).toEqual([])
})
