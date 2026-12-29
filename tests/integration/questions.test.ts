import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DetailRef, FlowKey } from '../../src/api/common'
import type { StepRun } from '../../src/api/execution'
import type {
  Participant,
  Question,
  SubmitAnswerRequest,
  TicketContext,
} from '../../src/api/tickets'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  askDuringTask,
  askQuestion,
  escalate,
  escalateDiscussion,
  markApplied,
  markInformational,
  recordDiscussionTurn,
  save,
  submitAnswer,
  verifyRepair,
} from '../../src/server/tickets/questions'

let root: string
let state: ProjectState
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const time = '2026-12-18T00:00:00.000Z'
const step = (id: string): Participant => ({
  type: 'step',
  stepId: `chip.${id}`,
})
const user: Participant = { type: 'user' }
function run(id: string, stepId = 'dv', workId = 'work'): StepRun {
  return {
    id,
    executionId: 'exec',
    workId,
    stepId: `chip.${stepId}`,
    revision: 'base',
    worktree: join(root, workId),
    startedAt: time,
    finishedAt: null,
    status: 'waiting',
    freshness: 'fresh',
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-questions-'))
  state = ProjectState.open(root)
  const steps: ExecutionRecord['state']['steps'] = {}
  for (const id of ['dv', 'rtl', 'lint'])
    steps[`chip.${id}`] = {
      currentRunId: id,
      status: 'waiting',
      freshness: 'fresh',
      reused: false,
    }
  state.executions.start({
    version: 0,
    state: {
      execution: {
        id: 'exec',
        flow,
        mode: 'default',
        scope: { type: 'all' },
        status: 'paused',
        startedAt: time,
        finishedAt: null,
        progress: {
          total: 3,
          completed: 0,
          running: 0,
          waiting: 3,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps,
      delegation: [],
    },
    flow: {
      key: flow,
      displayName: 'Chip',
      stages: [],
      artifacts: [],
      dependencies: [{ from: 'chip.rtl', to: 'chip.dv', reason: 'run_after' }],
    },
    target: { branch: 'main', commit: 'base' },
    preview: {
      id: 'plan',
      mode: 'default',
      flow,
      scope: { type: 'all' },
      force: false,
      steps: [],
      blockers: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    capacity: 2,
    settings: [
      ['turns', { path: ['tickets', 'max_discussion_turns'], value: 2 }],
      ['rounds', { path: ['tickets', 'max_repair_rounds'], value: 2 }],
    ],
    runs: [
      run('dv'),
      run('lint', 'lint', 'other'),
      run('rtl', 'rtl'),
      run('first'),
      run('second'),
      run('third'),
    ],
    activities: [],
  })
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function thread(
  id: string,
  requester: Participant = user,
  stepId = 'dv',
  evidence: DetailRef[] = [{ kind: 'artifact', id: 'rtl', revision: 'source' }],
  sourceId = stepId,
) {
  const source = state.executions.run(sourceId)
  const context: TicketContext = {
    stepRunId: source.id,
    workId: source.workId,
    revision: source.revision,
  }
  state.tickets.put({
    ticket: {
      id,
      title: 'Reset',
      description: 'Verify reset',
      requester,
      recipient: step(stepId),
      blocking: true,
      status: 'in-progress',
      context,
      flow,
      executionId: 'exec',
      createdAt: time,
      updatedAt: time,
      queuedAt: time,
      discussionTurns: 0,
      repairRounds: 0,
      openQuestions: [],
      needsUserReply: false,
      escalation: null,
      evidence,
    },
    messages: [],
    questions: [],
    resolutions: [],
  })
}
function result(id: string, revision = `${id}-result`, passed = true) {
  const r = state.executions.run(id)
  state.results.put({
    flow,
    executionId: r.executionId,
    workId: r.workId,
    items: [],
    checks: [],
    evidence: [],
    inputs: {},
    approvable: passed,
    result: {
      ref: { stepRunId: id, revision },
      stepId: r.stepId,
      gate: 'manual',
      outputs: [{ flow, artifactId: 'rtl', revision }],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: null,
      repairStarted: false,
      canApprove: false,
    },
  })
  return r
}
function target(q: Question) {
  return {
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  }
}
function question(id: string) {
  const q = state.tickets.get(id).questions.at(-1)
  if (!q) throw new Error('Expected question')
  return q
}
const input = {
  asker: step('dv'),
  recipient: user,
  content: 'Which reset?',
  blocking: true,
}

test('routing checks active recipients, dependency and cross-thread wait cycles', () => {
  thread('a')
  thread('b')
  expect(() =>
    askQuestion(state, 'a', { ...input, recipient: step('absent') }),
  ).toThrow()
  expect(() =>
    askQuestion(state, 'a', {
      ...input,
      asker: step('rtl'),
      recipient: step('dv'),
    }),
  ).toThrow()
  askQuestion(state, 'a', { ...input, recipient: step('lint') })
  expect(() =>
    askQuestion(state, 'b', {
      ...input,
      asker: step('lint'),
      recipient: step('dv'),
    }),
  ).toThrow()
  const q = askQuestion(state, 'b', {
    ...input,
    asker: step('lint'),
    recipient: step('dv'),
    blocking: false,
  })
  expect(() =>
    submitAnswer(state, { content: 'yes', questions: [target(q)] }),
  ).toThrow()
  expect(state.tickets.get('b').ticket.needsUserReply).toBe(false)
})

test('a settled question invalidates the shared selection without answering its open sibling', () => {
  thread('a')
  const first = askQuestion(state, 'a', input)
  const second = askQuestion(state, 'a', {
    ...input,
    content: 'Which clock?',
    blocking: false,
  })
  const questions = [target(second), target(first)] as const
  const answer = submitAnswer(state, {
    content: 'Active low',
    questions: [target(first)],
  })
  const partial = state.tickets.get('a')
  expect(partial.ticket.openQuestions).toEqual([second.id])
  expect(partial.ticket.needsUserReply).toBe(true)
  expect(partial.messages[0]?.answers).toEqual([answer])
  expect(partial.messages[1]?.answers).toEqual([])
  expect(() =>
    submitAnswer(state, { content: 'Both', questions: [...questions] }),
  ).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(state.tickets.get('a')).toEqual(partial)
  const remaining = submitAnswer(state, {
    content: 'System clock',
    questions: [target(second)],
  })
  const complete = state.tickets.get('a')
  expect(complete.ticket.openQuestions).toEqual([])
  expect(complete.ticket.needsUserReply).toBe(false)
  expect(complete.messages.map((m) => m.answers)).toEqual([
    [answer],
    [remaining],
  ])
})

test('grouped decisions validate every target, preserve one ID and track applications separately', () => {
  thread('a')
  thread('b', user, 'lint')
  const a = askQuestion(state, 'a', {
    ...input,
    options: ['high', 'low'],
    defaultOption: 'low',
  })
  const b = askQuestion(state, 'b', { ...input, asker: step('lint') })
  const c = askQuestion(state, 'a', { ...input, blocking: false })
  for (const bad of [
    target(a),
    { ...target(b), revision: 'other' },
    { ...target(b), workId: 'other-work' },
  ]) {
    expect(() =>
      submitAnswer(state, { content: 'low', questions: [target(a), bad] }),
    ).toThrow()
  }
  expect(state.tickets.get('a').questions[0]?.status).toBe('open')
  const answer = submitAnswer(state, {
    content: 'low',
    questions: [target(a), target(b), target(c)],
  })
  expect(answer.author).toEqual(user)
  expect(state.tickets.get('a').ticket.openQuestions).toEqual([])
  expect(state.tickets.get('b').messages[0]?.answers[0]?.id).toBe(answer.id)
  expect(() =>
    submitAnswer(state, { content: 'late', questions: [target(b)] }),
  ).toThrow()
  markInformational(state, c.id)
  expect(() => markInformational(state, c.id)).toThrow()
  result('lint', 'applied')
  expect(() =>
    markApplied(state, b.id, [
      { kind: 'result', id: 'lint', revision: 'stale' },
    ]),
  ).toThrow()
  markApplied(state, b.id, [
    { kind: 'result', id: 'lint', revision: 'applied' },
  ])
  for (const id of ['a', 'b']) {
    const t = state.tickets.get(id)
    expect(t.ticket.needsUserReply).toBe(false)
    for (const q of t.questions)
      expect(q.answer?.targets.map((t) => t.application)).toEqual([
        'pending',
        'applied',
        'not_required',
      ])
    expect(t.messages[0]?.answers[0]?.targets[1]?.application).toBe('applied')
  }
  expect(state.executions.get('exec').state.execution.status).toBe('paused')
})

test('configured discussion limit escalates once and retains counters after direction', () => {
  thread('a')
  recordDiscussionTurn(state, 'a')
  expect(state.tickets.get('a').ticket.escalation).toBeNull()
  recordDiscussionTurn(state, 'a')
  const q = question('a')
  expect(q.blocking).toBe(true)
  expect(escalate(state, 'a', 'No progress').id).toBe(q.id)
  expect(() => recordDiscussionTurn(state, 'a')).toThrow()
  submitAnswer(state, { content: 'Try another pass', questions: [target(q)] })
  expect(state.tickets.get('a').ticket).toMatchObject({
    discussionTurns: 2,
    repairRounds: 0,
    escalation: null,
    needsUserReply: false,
  })
})

test('direction on a superseded STEP report does not requeue its open investigation', () => {
  const historical = [
    { kind: 'step_ticket', id: 'reporter', revision: 'base' },
    { kind: 'result', id: 'dv', revision: 'original-result' },
  ]
  result('dv', 'original-result')
  thread('a', step('dv'), 'rtl', historical, 'dv')
  const issue = askQuestion(state, 'a', {
    asker: step('dv'),
    recipient: step('rtl'),
    content: 'Investigate the reported result.',
    blocking: true,
  })
  expect(state.tickets.get('a').discussion?.[0]?.messageId).toBe(
    issue.messageId,
  )
  result('dv', 'replacement-result')
  const q = state.tickets.atomic(() => {
    const current = state.tickets.get('a')
    delete current.discussion
    const q = escalateDiscussion(
      state,
      current,
      issue.context,
      'The original request cannot finish.',
    )
    save(state, current)
    return q
  })
  expect(q.evidence).toEqual([
    ...historical,
    { kind: 'result', id: 'dv', revision: 'replacement-result' },
  ])
  const additionalEvidence = {
    kind: 'artifact',
    id: 'rtl',
    revision: 'more-evidence',
  }
  const latest = state.tickets.get('a')
  latest.ticket.evidence.push(additionalEvidence)
  state.tickets.put(latest)
  const request: SubmitAnswerRequest = {
    content: 'Record this for a separate review.',
    questions: [target(q)],
  }
  expect(() =>
    submitAnswer(state, request, { kind: 'delegation', id: 'fixture' }),
  ).toThrow('requires a user decision')
  expect(() =>
    submitAnswer(state, {
      ...request,
      intervention: { kind: 'extend', attempts: 1 },
    }),
  ).toThrow()
  expect(() =>
    submitAnswer(state, { ...request, intervention: { kind: 'verify' } }),
  ).toThrow()
  expect(submitAnswer(state, request).targets[0]?.application).toBe(
    'not_required',
  )
  const saved = state.tickets.get('a')
  expect(saved.discussion).toBeUndefined()
  expect(saved.guidanceId).toBeUndefined()
  expect(saved.allowance).toBeUndefined()
  expect(saved.questions[0]).toEqual(issue)
  expect(saved.ticket).toMatchObject({
    context: issue.context,
    evidence: [...historical, additionalEvidence],
    escalation: null,
    discussionTurns: 0,
    repairRounds: 0,
  })
})

test('user acceptance uses the exact verified result, releases its blocker and never approves a gate', () => {
  thread('a')
  verifyRepair(state, 'a', result('first'), true)
  const q = question('a')
  expect(q.context.revision).toBe('first-result')
  expect(q.options).toEqual(['Accept', 'Reopen'])
  expect(state.results.get('first').result.blockingTickets).toEqual(['a'])
  expect(() =>
    submitAnswer(state, { questions: [target(q)], content: 'ok' }),
  ).toThrow()
  submitAnswer(state, { questions: [target(q)], content: 'Accept' })
  expect(state.tickets.get('a').ticket).toMatchObject({
    status: 'done',
    repairRounds: 1,
    needsUserReply: false,
  })
  expect(state.results.get('first').result).toMatchObject({
    blockingTickets: [],
    approval: null,
  })
})

test('a changed result rolls back all grouped acceptance side effects', () => {
  thread('a')
  thread('b')
  verifyRepair(state, 'a', result('first'), true)
  verifyRepair(state, 'b', result('second'), true)
  result('second', 'revised')
  expect(() =>
    submitAnswer(state, {
      content: 'Accept',
      questions: [target(question('a')), target(question('b'))],
    }),
  ).toThrow()
  expect(question('a').status).toBe('open')
  expect(state.results.get('first').result.blockingTickets).toEqual(['a'])
})

test('reopening preserves blockers and failed verification escalates at the repair limit', () => {
  thread('a')
  verifyRepair(state, 'a', result('first'), true)
  submitAnswer(state, { content: 'Reopen', questions: [target(question('a'))] })
  expect(state.tickets.get('a').ticket.status).toBe('re-open')
  expect(state.results.get('first').result.blockingTickets).toEqual(['a'])
  verifyRepair(
    state,
    'a',
    result('second', 'failed', false),
    false,
    'Reset still fails',
  )
  const history = state.tickets.get('a')
  expect(history.ticket).toMatchObject({
    status: 're-open',
    repairRounds: 2,
    discussionTurns: 0,
    needsUserReply: true,
  })
  expect(history.resolutions.map((r) => r.verification?.outcome)).toEqual([
    'passed',
    'failed',
  ])
  expect(history.resolutions[1]?.reopenReason).toBe('Reset still fails')
  expect(question('a').context.revision).toBe('failed')
  expect(() => verifyRepair(state, 'a', run('second'), false)).toThrow()
})

test('a replaced result invalidates a runtime question while preserving its evidence', () => {
  thread('a')
  result('dv', 'r1')
  const q = askQuestion(state, 'a', {
    ...input,
    evidence: [{ kind: 'result', id: 'dv', revision: 'r1' }],
  })
  result('dv', 'r2')
  expect(() =>
    submitAnswer(state, { content: 'low', questions: [target(q)] }),
  ).toThrow()
  expect(question('a')).toEqual(q)
})

test('non-blocking feedback can reopen and accept a second pass without changing the original selection', () => {
  thread('a')
  const initial = state.tickets.get('a')
  const { ticket } = initial
  ticket.blocking = false
  ticket.feedback = {
    intent: 'discuss',
    target: { kind: 'step' },
    selection: { kind: 'text', text: 'Original reset' },
    decision: {
      ticketId: 'a',
      context: ticket.context,
      outcome: 'repair',
      reason: 'Change reset',
    },
    repairRunId: 'first',
  }
  state.tickets.put(initial)
  verifyRepair(state, 'a', result('first'), true)
  expect(question('a').blocking).toBe(false)
  expect(state.results.get('first').result.blockingTickets).toEqual([])
  submitAnswer(state, { content: 'Reopen', questions: [target(question('a'))] })
  const next = state.tickets.get('a')
  if (!next.ticket.feedback) throw new Error('Missing feedback')
  next.ticket.feedback.repairRunId = 'second'
  next.ticket.status = 'in-progress'
  state.tickets.put(next)
  verifyRepair(state, 'a', result('second'), true)
  submitAnswer(state, { content: 'Accept', questions: [target(question('a'))] })
  const saved = state.tickets.get('a')
  expect(saved.ticket.feedback?.selection).toEqual(ticket.feedback.selection)
  expect(saved.ticket).toMatchObject({
    status: 'done',
    repairRounds: 2,
    escalation: null,
  })
  expect(
    saved.resolutions.map((r) => r.verification?.context.stepRunId),
  ).toEqual(['first', 'second'])
  expect(saved.resolutions[0]?.reopenReason).toBeTruthy()
})

test('verified step handback records the repair and closes without a user gate decision', () => {
  thread('a', step('dv'))
  const t = state.tickets.get('a')
  t.ticket.recipient = step('rtl')
  t.ticket.status = 'resolved'
  const record = state.executions.get('exec')
  record.repairs = {
    rtl: {
      ticketId: 'a',
      original: { stepRunId: 'dv', revision: 'source' },
      stopped: [],
      kept: [],
      verifier: 'first',
    },
  }
  state.executions.save(record)
  result('rtl')
  t.resolutions.push({
    ticketId: 'a',
    answerIds: [],
    summary: 'Reset fixed',
    evidence: [],
    repair: {
      artifactId: 'rtl',
      assignedTo: 'chip.rtl',
      handback: true,
      context: t.ticket.context,
    },
    verification: {
      context: { stepRunId: 'rtl', workId: 'work', revision: 'rtl-result' },
      outcome: 'pending',
      evidence: [{ kind: 'result', id: 'rtl', revision: 'rtl-result' }],
    },
  })
  state.tickets.put(t)
  expect(() =>
    verifyRepair(state, 'a', state.executions.run('rtl'), true),
  ).toThrow()
  verifyRepair(state, 'a', result('first'), true)
  const saved = state.tickets.get('a')
  expect(saved.ticket.status).toBe('done')
  expect(saved.resolutions[0]?.repair).toMatchObject({
    handback: true,
    assignedTo: 'chip.rtl',
    artifactId: 'rtl',
  })
  expect(saved.questions).toEqual([])
  expect(saved.resolutions).toHaveLength(1)
  expect(saved.resolutions[0]?.verification?.context.revision).toBe(
    'first-result',
  )
  expect(saved.resolutions[0]?.verification?.evidence.map((e) => e.id)).toEqual(
    ['rtl', 'first'],
  )
  expect(state.results.get('rtl').result.approval).toBeNull()
})

test('model questions isolate tickets by invocation and avoid a separate classifier', () => {
  const record = state.executions.get('exec')
  const current = record.state.steps['chip.dv']
  if (!current) throw Error('Missing step')
  current.status = 'running'
  state.executions.save(record)
  const run = state.executions.run('dv')
  const request = { recipient: user, content: 'Which reset?', blocking: true }
  const first = askDuringTask(state, run, 'initial', request)
  expect(() =>
    askDuringTask(state, run, 'other', request, first.ticketId),
  ).toThrow()
  expect(() =>
    askDuringTask(state, run, 'initial', { ...request, recipient: step('dv') }),
  ).toThrow()
  expect(() =>
    askDuringTask(state, run, 'initial', {
      ...request,
      recipient: step('absent'),
    }),
  ).toThrow()
  const answer = submitAnswer(state, {
    questions: [target(first)],
    content: 'Active low.',
  })
  expect(answer.targets[0]?.application).toBe('not_required')
  expect(state.tickets.pendingDiscussions()).toEqual([])
  const next = askDuringTask(
    state,
    run,
    'initial',
    { ...request, blocking: false, content: 'Also synchronous?' },
    first.ticketId,
  )
  expect(next.ticketId).toBe(first.ticketId)
  expect(state.tickets.get(first.ticketId).questions).toHaveLength(2)
  expect(state.tickets.all()).toHaveLength(1)
})
