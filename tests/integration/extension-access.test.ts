import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { ResolvedStep } from '../../src/api/workflow'
import { fingerprint } from '../../src/server/artifacts/evidence'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import { artifactOperation } from '../../src/server/runtime/extensions/artifacts'
import { ticketOperation } from '../../src/server/runtime/extensions/tickets'
import { buildTicketContext } from '../../src/server/runtime/models/context'
import { submitAnswer } from '../../src/server/tickets/questions'

let root: string
let state: ProjectState
let record: ExecutionRecord
let run: StepRun
const key = { source: { kind: 'project' }, id: 'chip' } as const
const step: ResolvedStep = {
  id: 'chip.check',
  definition: { ...key, kind: 'step' },
  displayName: 'Check',
  path: 'STEP.md',
  parameters: {},
  inputs: [{ id: 'rtl', required: true, invalidateOnChange: true }],
  outputs: ['result'],
  modifies: [],
  gate: 'manual',
  model: null,
  tasks: [],
  taskFlow: { runner: 'extension' },
  checks: [],
}
const producer: ResolvedStep = {
  ...step,
  id: 'chip.source',
  inputs: [],
  outputs: ['rtl'],
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'q3-extension-')))
  state = ProjectState.open(root)
  const startedAt = new Date().toISOString()
  run = {
    id: 'run',
    executionId: 'exec',
    stepId: step.id,
    workId: 'work',
    worktree: root,
    revision: 'base',
    status: 'running',
    freshness: 'missing',
    startedAt,
    finishedAt: null,
  }
  const preview: ExecutionRecord['preview'] = {
    id: 'plan',
    mode: 'manual',
    flow: key,
    scope: { type: 'all' },
    force: false,
    steps: [],
    blockers: [],
  }
  record = {
    version: 0,
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    target: { branch: 'main', commit: 'base' },
    capacity: 2,
    preview,
    activities: [],
    runs: [run],
    inputs: { run: { rtl: 'snapshot' } },
    state: {
      execution: {
        id: 'exec',
        flow: key,
        mode: 'manual',
        scope: { type: 'all' },
        status: 'running',
        startedAt,
        finishedAt: null,
        progress: {
          total: 2,
          completed: 1,
          running: 1,
          waiting: 0,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps: {
        'chip.check': {
          currentRunId: 'run',
          status: 'running',
          freshness: 'missing',
          reused: false,
        },
        'chip.source': {
          currentRunId: null,
          status: 'completed',
          freshness: 'fresh',
          reused: false,
        },
      },
      delegation: [],
    },
    flow: {
      key,
      displayName: 'Chip',
      stages: [
        {
          id: 'chip',
          definition: { ...key, kind: 'stage' },
          displayName: 'Chip',
          parameters: {},
          steps: [producer, step],
        },
      ],
      dependencies: [
        {
          from: producer.id,
          to: step.id,
          reason: 'artifact',
          artifactId: 'rtl',
        },
      ],
      artifacts: [
        {
          id: 'rtl',
          paths: ['top.v'],
          excludes: [],
          source: { kind: 'output', stepId: producer.id, mode: 'create' },
          modifiers: [],
          consumers: [step.id],
        },
        {
          id: 'result',
          paths: ['out/**'],
          excludes: ['out/private'],
          source: { kind: 'output', stepId: step.id, mode: 'create' },
          modifiers: [],
          consumers: [],
        },
        {
          id: 'other',
          paths: ['out/shared'],
          excludes: [],
          source: { kind: 'supplied', writable: false },
          modifiers: [],
          consumers: [],
        },
      ],
    },
  }
  state.executions.start(record)
  record = state.executions.get('exec')
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

test('runner artifact selectors constrain reads, writes and removals', async () => {
  const call = (method: string, args: unknown[], write = true) =>
    artifactOperation(
      step,
      record.flow,
      run,
      `artifacts.${method}`,
      args,
      write,
    )
  writeFileSync(join(root, 'top.v'), 'source')
  expect(await call('text', ['rtl'], false)).toBe('source')
  await call('write', ['result', 'out/a', '{"ok":true}'])
  expect(await call('json', ['result'])).toEqual({ ok: true })
  await call('write', ['result', 'out/b', 'second'])
  expect(await call('files', ['result'])).toEqual(['out/a', 'out/b'])
  await expect(call('text', ['result'])).rejects.toThrow()
  await expect(call('files', ['other'])).rejects.toThrow()
  await expect(call('remove', ['result', 'out/b'], false)).rejects.toThrow()
  await expect(call('write', ['rtl', 'top.v', 'bad'])).rejects.toThrow()
  for (const name of [
    'out/../top.v',
    'out/private',
    'out/.env',
    'out/shared',
    'out/./a',
    'top.v',
  ])
    await expect(call('write', ['result', name, 'bad'])).rejects.toThrow()
  await call('remove', ['result', 'out/b'])
  linkSync(join(root, 'top.v'), join(root, 'out', 'linked'))
  await expect(call('remove', ['result', 'out/linked'])).rejects.toThrow()
  await expect(call('text', ['result', 'out/linked'])).rejects.toThrow()
  expect(readFileSync(join(root, 'top.v'), 'utf8')).toBe('source')
})

test('the extension output declaration adds read scope, not write ownership', async () => {
  const source = record.flow.artifacts.find(({ id }) => id === 'rtl')
  if (!source) throw Error('Missing artifact fixture.')
  source.source = { kind: 'supplied', writable: true }
  const selected = { ...step, inputs: [], outputs: ['rtl'] }
  const call = (scope: ResolvedStep, method: string, args: unknown[]) =>
    artifactOperation(
      scope,
      record.flow,
      run,
      `artifacts.${method}`,
      args,
      true,
    )
  writeFileSync(join(root, 'top.v'), 'provided')
  expect(await call(selected, 'files', ['rtl'])).toEqual(['top.v'])
  expect(await call(selected, 'text', ['rtl'])).toBe('provided')
  await expect(call(selected, 'text', ['other'])).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
  const modifier = { ...selected, modifies: ['rtl'] }
  await expect(
    call(modifier, 'write', ['rtl', 'top.v', 'amended']),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  await expect(
    call(selected, 'remove', ['rtl', 'top.v']),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  source.modifiers = [step.id]
  await call(modifier, 'write', ['rtl', 'top.v', 'amended'])
  expect(readFileSync(join(root, 'top.v'), 'utf8')).toBe('amended')
  source.source = { kind: 'supplied', writable: false }
  await expect(
    call(modifier, 'remove', ['rtl', 'top.v']),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
})

test('runner asks before its first task and resumes only the matching question', () => {
  const args = [{ recipient: 'User', content: 'Which value?' }]
  const ask = (pending?: { ticketId: string; questionId: string }) =>
    ticketOperation(state, record, run, step, 'ticket.ask', args, pending)
  const q = ask()
  if (!q) throw Error('Missing question')
  expect(ask(q)).toEqual(q)
  submitAnswer(state, {
    questions: [
      { questionId: q.questionId, workId: run.workId, revision: run.revision },
    ],
    content: 'Use 42',
  })
  expect(ask(q)).toEqual({ ...q, answer: 'Use 42' })
  expect(state.tickets.all(key)).toHaveLength(1)
  expect(state.tools.invocations(run.id)).toHaveLength(0)
  expect(() =>
    ticketOperation(
      state,
      record,
      { ...run, revision: 'changed' },
      step,
      'ticket.ask',
      args,
      q,
    ),
  ).toThrow()
  expect(() =>
    ticketOperation(
      state,
      record,
      run,
      step,
      'ticket.ask',
      [{ ...args[0], content: 'Other' }],
      q,
    ),
  ).toThrow()
})

const report = {
  title: 'Repair',
  content: 'Check the RTL',
  recipient: producer.id,
  artifacts: ['rtl'],
}
const proposal = {
  recipient: producer.id,
  artifact: 'rtl',
  reason: 'Mismatch',
  change: 'Update RTL',
}
test('root reports publish atomically with their invocation and cannot authorize repair', () => {
  const create = () =>
    ticketOperation(state, record, run, step, 'ticket.create', [report])
  expect(() =>
    state.tickets.atomic(() => {
      create()
      throw Error('checkpoint failed')
    }),
  ).toThrow('checkpoint failed')
  expect(state.tools.invocations(run.id)).toHaveLength(0)
  expect(state.tickets.all(key)).toHaveLength(0)
  expect(() =>
    ticketOperation(state, record, run, step, 'ticket.create', [
      { ...report, artifacts: ['other'] },
    ]),
  ).toThrow()
  expect(() =>
    ticketOperation(state, record, run, step, 'ticket.proposeRepair', [
      proposal,
    ]),
  ).toThrow()
  const q = create()
  if (!q) throw Error('Missing report')
  expect(state.tools.invocations(run.id)).toMatchObject([
    { status: 'waiting', waitingQuestion: q },
  ])
  expect(state.tickets.get(q.ticketId).ticket.evidence.at(-1)).toEqual({
    kind: 'artifact',
    id: 'rtl',
    revision: 'snapshot',
  })
  expect(
    ticketOperation(state, record, run, step, 'ticket.create', [report], q),
  ).toEqual(q)
})

test('the recipient can inspect the recorded input and hand back an answer to the waiting runner', () => {
  const rtl = record.flow.artifacts.find((a) => a.id === 'rtl')
  if (!rtl) throw Error('Missing RTL')
  writeFileSync(join(root, 'top.v'), 'source')
  record.inputs = { run: { rtl: fingerprint(root, rtl) } }
  state.executions.save(record)
  const reply = ticketOperation(state, record, run, step, 'ticket.create', [
    report,
  ])
  if (!reply) throw Error('Missing report')
  const thread = state.tickets.get(reply.ticketId)
  const q = thread.questions[0]
  const message = thread.messages[0]
  if (!q || !message) throw Error('Missing question')
  const context = buildTicketContext(
    { state, record },
    thread,
    q.context,
    producer.id,
    message.id,
  )
  expect(context.access.read).toEqual(['rtl'])
  expect(context.discussion.investigation.inputs[0]?.content).toBe('source')
  q.status = 'answered'
  q.answer = {
    id: 'answer',
    content: 'Verified',
    kind: 'information',
    createdAt: run.startedAt,
    author: q.recipient,
    authorization: null,
    targets: [
      {
        questionId: q.id,
        workId: run.workId,
        revision: run.revision,
        application: 'not_required',
      },
    ],
  }
  message.answers.push(q.answer)
  thread.ticket.openQuestions = []
  state.tickets.put(thread)
  expect(
    ticketOperation(state, record, run, step, 'ticket.create', [report], reply),
  ).toEqual({ ...reply, answer: 'Verified' })
  const invocation = state.tools.invocations(run.id)[0]
  expect(invocation?.status).toBe('completed')
  expect(invocation?.waitingQuestion).toBeUndefined()
})

test('an assigned runner records a scoped proposal without changing the dispatch grant', () => {
  const q = ticketOperation(state, record, run, step, 'ticket.create', [report])
  if (!q) throw Error('Missing report')
  const thread = state.tickets.get(q.ticketId)
  const grant = {
    ...proposal,
    artifactId: 'rtl',
    revision: 'snapshot',
    mode: 'manual' as const,
    runId: 'repair',
  }
  thread.ticket.proposal = grant
  thread.ticket.status = 'in-progress'
  state.tickets.put(thread)
  const repair = { ...run, id: 'repair', stepId: producer.id }
  record.runs.push(repair)
  record.state.steps[producer.id] = {
    currentRunId: 'repair',
    status: 'running',
    freshness: 'missing',
    reused: false,
  }
  record.repairs = {
    repair: {
      ticketId: q.ticketId,
      proposal: grant,
      original: { stepRunId: run.id, revision: run.revision },
      kept: [],
      stopped: [],
    },
  }
  state.executions.save(record)
  const propose = (artifact: string) =>
    ticketOperation(state, record, repair, producer, 'ticket.proposeRepair', [
      { ...proposal, artifact, change: 'Replace module' },
    ])
  expect(() => propose('other')).toThrow()
  expect(propose('rtl')).toBeUndefined()
  const updated = state.tickets.get(q.ticketId)
  expect(updated.ticket.proposal).toEqual(grant)
  expect(updated.messages.at(-1)?.content).toContain('Replace module')
  expect(updated.questions[0]?.status).toBe('open')
  expect(updated.resolutions).toHaveLength(0)
})
