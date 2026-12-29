import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowKey } from '../../src/api/common'
import type { Answer, TicketResolution } from '../../src/api/tickets'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StoredResult } from '../../src/server/persistence/result-store'
import {
  type DiscussionWebCheckpoint,
  queueDiscussion,
  type Thread,
} from '../../src/server/persistence/ticket-store'

let root: string
let state: ProjectState
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const ref = { stepRunId: 'run', revision: 'v1' }
const context = { ...ref, workId: 'work' }
const item = { artifactId: 'spec', itemId: 'heading' }
const now = '2026-12-18T00:00:00.000Z'
const conflict = expect.objectContaining({ code: 'CONFLICT' })
const missing = expect.objectContaining({ code: 'NOT_FOUND' })
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-b8-ticket-'))
  state = ProjectState.open(root)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})
function reopen() {
  state.close()
  state = ProjectState.open(root)
}
function thread(id = 'ticket', key = flow): Thread {
  const messageId = `message-${id}`
  const questionId = `question-${id}`
  const asker = { type: 'step', stepId: 'dv.sim' } as const
  const recipient = { type: 'user' } as const
  const content = 'Which reset is required?'
  return {
    ticket: {
      id,
      flow: key,
      executionId: 'execution',
      context,
      title: 'Reset',
      description: content,
      requester: recipient,
      recipient: asker,
      status: 'open',
      blocking: true,
      needsUserReply: true,
      createdAt: now,
      updatedAt: now,
      queuedAt: null,
      evidence: [],
      openQuestions: [questionId],
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
      feedback: { intent: 'request_changes', target: { kind: 'step' } },
    },
    messages: [
      {
        id: messageId,
        questionId,
        ticketId: id,
        content,
        sender: asker,
        recipients: [recipient],
        mentions: [],
        answers: [],
        createdAt: now,
      },
    ],
    questions: [
      {
        id: questionId,
        ticketId: id,
        messageId,
        context,
        asker,
        recipient,
        content,
        blocking: true,
        evidence: [],
        status: 'open',
      },
    ],
    resolutions: [],
  }
}
function result(run = 'run', revision = 'v1'): StoredResult {
  const target = { stepRunId: run, revision }
  return {
    flow,
    workId: 'work',
    executionId: 'execution',
    inputs: {},
    evidence: [],
    checks: [],
    approvable: true,
    items: [
      {
        ...item,
        result: target,
        itemRevision: 'body',
        label: 'Reset',
        path: 'spec.md',
        tickets: [],
        confirmedAt: null,
      },
    ],
    result: {
      ref: target,
      stepId: 'dv.sim',
      gate: 'manual',
      outputs: [],
      approval: null,
      canApprove: false,
      blockingTickets: [],
      repairStarted: false,
      review: { total: 0, remaining: 0, byArtifact: [] },
    },
  }
}
function failedPass(run: string): TicketResolution {
  return {
    ticketId: 'ticket',
    summary: 'Check failed',
    evidence: [],
    answerIds: [],
    repair: null,
    verification: {
      context: { ...context, stepRunId: run },
      outcome: 'failed',
      evidence: [],
    },
    reopenReason: 'Reset is still wrong.',
  }
}

test('ticket and question lookup survive reopen with stable flow identity and creation order', () => {
  const site: FlowKey = { id: 'chip', source: { kind: 'site', siteId: 'one' } }
  const store = state.tickets
  store.put(thread())
  store.put(thread('site', site))
  store.put(
    thread('other', { id: 'chip', source: { kind: 'site', siteId: 'two' } }),
  )
  store.put(thread('user', { id: 'chip', source: { kind: 'user' } }))
  const changed = store.get('ticket')
  changed.ticket.status = 'in-progress'
  store.put(changed)
  reopen()
  expect(state.tickets.all().map((t) => t.ticket.id)).toEqual([
    'user',
    'other',
    'site',
    'ticket',
  ])
  expect(state.tickets.all(flow)).toEqual([changed])
  expect(
    state.tickets.all({ source: { siteId: 'one', kind: 'site' }, id: 'chip' }),
  ).toEqual([thread('site', site)])
  expect(state.tickets.question('question-ticket')).toEqual(changed)
  expect(() => state.tickets.get('unknown')).toThrow(missing)
  expect(() => state.tickets.question('unknown')).toThrow(missing)
  expect(() => state.tickets.put(thread('ticket', site))).toThrow(conflict)
})

test('web checkpoint CAS edits only the matching running STEP head', () => {
  const initial = thread()
  const head = {
    actor: { type: 'step', stepId: 'dv.sim' },
    messageId: 'message-ticket',
    status: 'running',
    context,
  } as const
  const tail = { ...head, status: 'pending' } as const
  initial.discussion = [head, tail]
  const store = state.tickets
  store.put(initial)
  const latest = store.get('ticket')
  latest.guidanceId = 'new-guidance'
  latest.allowance = { discussion: 4, repair: 1 }
  store.put(latest)
  const checkpoint: DiscussionWebCheckpoint = {
    phase: 'reply',
    invocationId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    scopeDigest: 'digest',
    history: [],
  }
  expect(
    store.withDiscussionWeb('ticket', head, (fresh) => {
      expect(fresh.guidanceId).toBe('new-guidance')
      return { value: 'saved', checkpoint }
    }),
  ).toBe('saved')
  expect(store.get('ticket')).toEqual({
    ...latest,
    discussion: [{ ...head, web: checkpoint }, tail],
  })
  const forbidden = () => {
    throw new Error('stale guard must not run')
  }
  expect(() => store.withDiscussionWeb('ticket', head, forbidden)).toThrow(
    conflict,
  )
  const replaced = store.get('ticket')
  replaced.discussion = [{ ...head, answerId: 'answer' }]
  store.put(replaced)
  expect(() => store.withDiscussionWeb('ticket', head, forbidden)).toThrow(
    conflict,
  )
  replaced.discussion = [{ ...head, status: 'pending' }]
  store.put(replaced)
  expect(() => store.withDiscussionWeb('ticket', head, forbidden)).toThrow(
    conflict,
  )
  expect(store.get('ticket')).toEqual(replaced)
})

test('duplicate entry IDs roll back their entire thread and index', () => {
  const store = state.tickets
  store.put(thread())
  for (const kind of ['questions', 'messages'] as const) {
    const other = thread('other')
    const entry = other[kind][0]
    if (!entry) throw new Error('Missing test entry')
    entry.id = kind === 'questions' ? 'question-ticket' : 'message-ticket'
    expect(() => store.put(other)).toThrow(conflict)
    expect(() => store.get('other')).toThrow(missing)
  }
  store.put(thread('other'))
  expect(store.question('question-other').ticket.id).toBe('other')
})

test('stale snapshots cannot erase messages, answers or resolution history', () => {
  const store = state.tickets
  store.put(thread())
  const stale = store.get('ticket')
  const peer = ProjectState.open(root)
  try {
    const latest = peer.tickets.question('question-ticket')
    const question = latest.questions[0]
    const message = latest.messages[0]
    if (!question || !message) throw new Error('Missing question')
    const answer: Answer = {
      id: 'answer',
      author: { type: 'user' },
      authorization: null,
      kind: 'decision',
      content: 'Active low',
      createdAt: now,
      targets: [
        {
          questionId: question.id,
          workId: 'work',
          revision: 'v1',
          application: 'pending',
        },
      ],
    }
    question.status = 'answered'
    question.answer = answer
    message.answers.push(answer)
    latest.ticket.openQuestions = []
    latest.resolutions.push(failedPass('first'))
    peer.tickets.put(latest)
    expect(() => store.put(stale)).toThrow(conflict)
    for (const target of answer.targets) target.application = 'applied'
    store.put(latest)
    const current = store.get('ticket')
    message.content = 'Replacement'
    expect(() => store.put(latest)).toThrow(conflict)
    const truncated = store.get('ticket')
    truncated.resolutions = []
    expect(() => store.put(truncated)).toThrow(conflict)
    expect(store.get('ticket')).toEqual(current)
  } finally {
    peer.close()
  }
})

test('only a persisted reopen with the previous repair in history permits another repair', () => {
  const store = state.tickets
  const row = thread()
  const feedback = row.ticket.feedback
  if (!feedback) throw new Error('Missing feedback')
  feedback.decision = {
    ticketId: 'ticket',
    context,
    outcome: 'repair',
    reason: 'Fix reset',
  }
  feedback.repairRunId = 'first'
  row.ticket.status = 'in-progress'
  store.put(row)
  row.ticket.status = 're-open'
  row.resolutions.push(failedPass('first'))
  feedback.repairRunId = 'second'
  expect(() => store.put(row)).toThrow(conflict)
  feedback.repairRunId = 'first'
  row.resolutions = []
  store.put(row)
  feedback.repairRunId = 'second'
  expect(() => store.put(row)).toThrow(conflict)
  feedback.repairRunId = 'first'
  row.resolutions.push(failedPass('first'))
  store.put(row)
  feedback.repairRunId = 'second'
  row.ticket.status = 'in-progress'
  store.put(row)
  feedback.decision.reason = 'Replacement'
  expect(() => store.put(row)).toThrow(conflict)
  reopen()
  const saved = state.tickets.get('ticket')
  expect(saved.ticket.feedback).toMatchObject({
    repairRunId: 'second',
    decision: { reason: 'Fix reset' },
  })
  expect(saved.resolutions).toEqual([failedPass('first')])
})

test('thread and result links commit or roll back together independently of item confirmation', () => {
  const { results, tickets } = state
  const initial = result()
  results.put(initial)
  expect(() =>
    tickets.atomic(() => {
      tickets.put(thread())
      results.link(ref, 'ticket', true, item)
      throw new Error('rollback')
    }),
  ).toThrow('rollback')
  expect(tickets.all()).toEqual([])
  expect(results.get('run').items[0]?.tickets).toEqual([])
  expect(results.get('run').result.blockingTickets).toEqual([])
  expect(
    tickets.atomic(() => {
      tickets.put(thread())
      results.link(ref, 'ticket', true, item)
      return 'saved'
    }),
  ).toBe('saved')
  results.link(ref, 'ticket', true, item)
  results.put(initial)
  const confirmed = results.confirmItem({
    ...item,
    result: ref,
    itemRevision: 'body',
  })
  expect(confirmed.tickets).toEqual(['ticket'])
  expect(confirmed.confirmedAt).toBeString()
  expect(results.confirmAll(ref).blockingTickets).toEqual(['ticket'])
  const stale = results.get('run')
  expect(stale.result.canApprove).toBe(false)
  results.link(ref, 'ticket', false)
  results.put(stale)
  reopen()
  const saved = state.results.get('run')
  expect(saved.result.canApprove).toBe(true)
  expect(saved.result.blockingTickets).toEqual([])
  expect(saved.items[0]).toEqual(confirmed)
  expect(state.eventRevision).toBe(0)
})

test('historical merged approvals survive blocker changes and repairs including failed attempts', () => {
  const { results } = state
  results.put(result())
  results.confirmAll(ref)
  const approval = results.approve(ref, 'merged')
  results.put(result('run', 'v2'))
  results.link(ref, 'ticket', true, item)
  results.startRepair(ref)
  results.link(ref, 'ticket', false)
  const failed = result('failed')
  failed.approvable = false
  results.put(failed)
  results.original(failed.result.ref, ref)
  results.startRepair(failed.result.ref)
  results.put(failed)
  expect(() =>
    results.original(failed.result.ref, { ...ref, revision: 'v2' }),
  ).toThrow(conflict)
  reopen()
  expect(state.results.get('run', 'v1')).toMatchObject({
    commit: 'merged',
    result: { approval, blockingTickets: [], repairStarted: true },
  })
  expect(state.results.get('run').result.repairStarted).toBe(false)
  expect(state.results.get('failed').result).toMatchObject({
    canApprove: false,
    originalResult: ref,
    repairStarted: true,
  })
})

test('discussion queue survives restart and never derives new jobs from history', () => {
  const row = thread()
  const message = row.messages[0]
  if (!message) throw Error('Expected initial message')
  message.mentions = [
    { participant: { type: 'assistant' } },
    { participant: { type: 'assistant' } },
    { participant: { type: 'user' } },
  ]
  state.tickets.put(row)
  reopen()
  expect(state.tickets.pendingDiscussions()).toEqual([])
  const next = { ...message, id: 'mention', questionId: undefined }
  row.messages.push(next)
  queueDiscussion(row, next)
  state.tickets.put(row)
  reopen()
  expect(state.tickets.pendingDiscussions()).toEqual(['ticket'])
  const saved = state.tickets.get('ticket')
  expect(saved.discussion).toEqual([
    { actor: { type: 'assistant' }, messageId: 'mention', status: 'pending' },
  ])
  saved.discussion = []
  state.tickets.put(saved)
  reopen()
  expect(state.tickets.pendingDiscussions()).toEqual([])
})
