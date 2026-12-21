import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { Question, SubmitAnswerRequest } from '../../src/api/tickets'
import { delegation } from '../../src/server/assistant/delegation'
import { ProjectState } from '../../src/server/persistence/project-state'
import { mergeDecision } from '../../src/server/tickets/merge'
import { tickets } from '../../src/server/tickets/service'
import { targetHead } from '../../src/server/workspace/acceptance'

let root: string
let state: ProjectState
let head: string
const flow = { id: 'chip', source: { kind: 'project' } } as const
const time = '2026-12-18T00:00:00.000Z'
const grant = { kind: 'delegation', id: 'exec', revision: 'preview' }
const record = () => state.executions.get('exec')
const run = (id: string) => state.executions.run(id)
const thread = () => {
  const [item] = state.tickets.all(flow)
  if (!item) throw Error('Missing comparison')
  return item
}
function git(...args: string[]) {
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  )
}
function prepare(id: string, revision = `${id}-result`) {
  const source = run(id)
  const ref = { stepRunId: id, revision }
  state.results.put({
    flow,
    executionId: 'exec',
    workId: source.workId,
    items: [],
    checks: [],
    inputs: {},
    evidence: [],
    approvable: true,
    result: {
      ref,
      stepId: source.stepId,
      gate: 'unattended',
      outputs: [],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: null,
      canApprove: false,
      repairStarted: false,
    },
  })
  state.results.reserveApproval(ref, { actor: 'user', authorization: null })
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-merge-question-'))
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')
  head = targetHead(root, 'main')
  state = ProjectState.open(root)
  const runs = ['reader', 'writer'].map(
    (id): StepRun => ({
      id,
      executionId: 'exec',
      stepId: `chip.${id}`,
      workId: `work-${id}`,
      worktree: join(root, id),
      revision: head,
      status: 'waiting',
      freshness: 'fresh',
      startedAt: time,
      finishedAt: null,
    }),
  )
  const scope = { type: 'all' } as const
  state.executions.start({
    version: 0,
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    capacity: 2,
    activities: [],
    runs,
    flow: {
      key: flow,
      displayName: 'Chip',
      stages: [],
      artifacts: [],
      dependencies: [],
    },
    preview: {
      id: 'preview',
      flow,
      scope,
      mode: 'default',
      force: false,
      steps: [],
      blockers: [],
    },
    target: { branch: 'main', commit: head },
    state: {
      execution: {
        id: 'exec',
        flow,
        scope,
        mode: 'default',
        status: 'waiting',
        startedAt: time,
        finishedAt: null,
        progress: {
          total: 2,
          waiting: 2,
          running: 0,
          completed: 0,
          failed: 0,
          skipped: 0,
          blocked: 0,
          pending: 0,
          paused: 0,
        },
      },
      steps: Object.fromEntries(
        runs.map(
          (r) =>
            [
              r.stepId,
              {
                currentRunId: r.id,
                status: 'waiting',
                freshness: 'fresh',
                reused: false,
              },
            ] as const,
        ),
      ),
      delegation: [
        {
          stepId: 'chip.reader',
          gate: 'unattended',
          questions: true,
          approval: false,
        },
      ],
    },
  })
  prepare('reader')
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})
function decide(id = 'reader', others = ['writer']) {
  return mergeDecision(
    state,
    record(),
    run(id),
    state.results.get(id).result.ref,
    head,
    others.map(run),
  )
}
function question() {
  const q = thread().questions.at(-1)
  if (!q) throw Error('Missing question')
  return q
}
function request(q: Question, content: string): SubmitAnswerRequest {
  return {
    content,
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
  }
}
const answer = (q: Question, content: string) =>
  tickets(root, state).submitAnswer(request(q, content))

test('Wait compares an already prepared result once and holds the losing side until publication', async () => {
  prepare('writer')
  expect(decide()).toBe('hold')
  const first = question()
  expect(first.options).toEqual(['Merge current', 'Wait'])
  expect(first.content).toContain(head)
  expect(decide('writer', [])).toBe('hold')
  const reply = await answer(first, 'Wait')
  expect(reply.author).toEqual({ type: 'user' })
  expect(reply.targets[0]?.application).toBe('not_required')
  state.close()
  state = ProjectState.open(root)
  expect(decide()).toBe('hold')
  expect(decide()).toBe('hold')
  expect(thread().questions).toHaveLength(2)
  const next = question()
  expect(next.ticketId).toBe(first.ticketId)
  expect(next.content).toContain('writer-result')
  expect(await tickets(root, state).getTicket(first.ticketId)).toMatchObject({
    description: next.content,
    evidence: next.evidence,
    openQuestions: [next.id],
  })
  expect(thread().messages[1]?.replyTo).toBe(first.messageId)
  await answer(next, 'Merge chip.writer (writer)')
  expect(decide()).toBe('hold')
  expect(decide('writer', [])).toBe('merge')
  expect(decide()).toBe('hold')
  state.results.approve(state.results.get('writer').result.ref, 'published')
  expect(decide('reader', [])).toBe('merge')
  expect(thread().ticket.status).toBe('done')
  expect(state.tickets.all()).toHaveLength(1)
})

test('a wait survives repeated scans and produces a follow-up when competing work stops', async () => {
  expect(decide()).toBe('hold')
  const first = question()
  await answer(first, 'Wait')
  expect(decide()).toBe('hold')
  expect(thread().questions).toHaveLength(1)
  const execution = record()
  const writer = execution.runs.find((r) => r.id === 'writer')
  if (!writer) throw Error('Missing writer')
  writer.status = 'failed'
  state.executions.save(execution)
  expect(decide('reader', [])).toBe('hold')
  const next = question()
  expect(next.ticketId).toBe(first.ticketId)
  expect(next.content).toContain('stopped')
  expect(next.options).toEqual(['Merge current'])
  await answer(next, 'Merge current')
  expect(decide('reader', [])).toBe('merge')
})

test('Wait asks again when another run produces its result and rejects an obsolete result context', async () => {
  decide()
  const first = question()
  await answer(first, 'Wait')
  prepare('writer')
  expect(decide('writer', [])).toBe('hold')
  const next = question()
  expect(next.ticketId).toBe(first.ticketId)
  expect(next.options).toContain('Merge chip.writer (writer)')
  const stale = request(next, 'Merge current')
  stale.questions[0].revision = 'stale'
  await expect(tickets(root, state).submitAnswer(stale)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  prepare('reader', 'new-reader')
  await expect(answer(next, 'Merge current')).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(decide()).toBe('hold')
  expect(question().context.revision).toBe('new-reader')
})

test('stale target, competing revision and replayed answers cannot authorize publication', async () => {
  decide()
  const original = question()
  await expect(answer(original, 'yes')).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  })
  prepare('writer')
  await expect(answer(original, 'Merge current')).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(decide()).toBe('hold')
  expect(thread().questions[0]?.status).toBe('closed')
  const changed = question()
  git('commit', '--allow-empty', '-qm', 'advance')
  await expect(answer(changed, 'Merge current')).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  head = targetHead(root, 'main')
  expect(decide()).toBe('hold')
  const latest = question()
  await answer(latest, 'Merge current')
  await expect(answer(latest, 'Merge current')).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(decide('writer', [])).toBe('hold')
  expect(decide()).toBe('merge')
  prepare('writer', 'replaced')
  expect(decide()).toBe('hold')
})

test('only the recorded unattended question delegation can answer a merge comparison', async () => {
  decide()
  const q = question()
  const execution = record()
  execution.state.delegation = [
    { stepId: 'chip.reader', gate: 'auto', approval: true, questions: false },
  ]
  state.executions.save(execution)
  await expect(
    tickets(root, state, grant).submitAnswer(request(q, 'Merge current')),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  execution.state.delegation = [
    {
      stepId: 'chip.reader',
      gate: 'unattended',
      approval: false,
      questions: true,
    },
  ]
  state.executions.save(execution)
  await expect(
    tickets(root, state, { ...grant, revision: 'other' }).submitAnswer(
      request(q, 'Merge current'),
    ),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  const worker = delegation(
    state,
    async () =>
      JSON.stringify({ decision: 'answer', content: 'Merge current' }),
    {
      answer: (req, authorization) =>
        tickets(root, state, authorization).submitAnswer(req),
      approve: async () => {
        throw Error('Unexpected approval')
      },
    },
    () => {},
    () => {},
  )
  try {
    worker.scan()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(question().answer).toMatchObject({
      author: { type: 'assistant' },
      authorization: grant,
    })
    expect(decide()).toBe('merge')
  } finally {
    await worker.close()
  }
})
