import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { Question } from '../../src/api/tickets'
import type { ResolvedArtifact, ResolvedStep } from '../../src/api/workflow'
import { capture } from '../../src/server/artifacts/evidence'
import {
  recoverIntegration,
  resultService,
} from '../../src/server/artifacts/service'
import { workflow } from '../../src/server/definitions/workflow'
import { allowLoop } from '../../src/server/engine/loop-limit'
import { executionPreviews } from '../../src/server/engine/previews'
import { scheduler } from '../../src/server/engine/scheduler'
import { ProjectState } from '../../src/server/persistence/project-state'
import { askQuestion, submitAnswer } from '../../src/server/tickets/questions'
import { settings } from '../../src/server/workspace/settings'
import { prepareWorktree } from '../../src/server/workspace/worktrees'

const source = { kind: 'project' } as const
const flow = { source, id: 'chip' }
const stepId = 'dv.lint'
const ref = { stepRunId: 'run', revision: 'result' }
const authorization = { kind: 'delegation', id: 'exec', revision: 'plan' }
const time = '2026-12-18T00:00:00Z'
let root: string
let state: ProjectState
let run: StepRun
let service: ReturnType<typeof resultService>

function git(...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    },
  ).trim()
}

beforeEach(async () => {
  root = await realpath(mkdtempSync(join(tmpdir(), 'q3-actor-')))
  state = ProjectState.open(root)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function seed(
  base = 'base',
  worktree = root,
  gate: 'manual' | 'unattended' = 'unattended',
  reviewReason?: () => string | undefined,
) {
  const home = join(root, 'home')
  const definitions = workflow(root, home)
  const config = settings(root, home, state)
  const plans = executionPreviews(root, definitions, config)
  const engine = scheduler(
    root,
    state.executions,
    plans,
    definitions,
    config,
    () => {},
  )
  service = resultService(root, state, engine, async () => null, reviewReason)
  run = {
    id: ref.stepRunId,
    stepId,
    workId: 'work',
    executionId: 'exec',
    worktree,
    status: 'waiting',
    startedAt: time,
    finishedAt: null,
    revision: base,
    freshness: 'fresh',
  }
  const step: ResolvedStep = {
    id: stepId,
    displayName: 'Lint',
    definition: { kind: 'step', source, id: 'lint' },
    path: 'STEP.md',
    parameters: {},
    inputs: [],
    outputs: ['report'],
    modifies: [],
    gate,
    model: null,
    tasks: [],
    taskFlow: { runner: 'builtin', invocations: [] },
    checks: [],
  }
  const artifact: ResolvedArtifact = {
    id: 'report',
    paths: ['report.txt'],
    excludes: [],
    source: { kind: 'output', stepId, mode: 'create' },
    modifiers: [],
    consumers: [],
  }
  writeFileSync(join(worktree, 'report.txt'), 'passed\n')
  const output = capture(root, worktree, artifact)
  state.executions.start({
    version: 0,
    capacity: 1,
    settingsHash: 'settings',
    definitionsHash: 'defs',
    activities: [],
    runs: [run],
    state: {
      execution: {
        id: 'exec',
        flow,
        mode: 'default',
        scope: { type: 'all' },
        status: 'waiting',
        startedAt: time,
        finishedAt: null,
        progress: {
          total: 1,
          waiting: 1,
          completed: 0,
          failed: 0,
          paused: 0,
          pending: 0,
          skipped: 0,
          running: 0,
          blocked: 0,
        },
      },
      steps: {
        [stepId]: {
          currentRunId: run.id,
          freshness: 'fresh',
          status: 'waiting',
          reused: false,
        },
      },
      delegation: [
        gate === 'manual'
          ? { stepId, gate, approval: false, questions: false }
          : { stepId, gate, approval: true, questions: true },
      ],
    },
    flow: {
      key: flow,
      displayName: 'Chip',
      stages: [
        {
          id: 'dv',
          displayName: 'DV',
          definition: { kind: 'stage', source, id: 'dv' },
          parameters: {},
          steps: [step],
        },
      ],
      dependencies: [],
      artifacts: [artifact],
    },
    target: { branch: 'main', commit: base },
    preview: {
      id: 'plan',
      mode: 'default',
      flow,
      scope: { type: 'all' },
      force: false,
      steps: [],
      blockers: [],
    },
  })
  state.results.put({
    flow,
    executionId: run.executionId,
    workId: run.workId,
    approvable: true,
    items: [],
    checks: [],
    inputs: {},
    evidence: [output],
    result: {
      ref,
      stepId,
      gate,
      outputs: [{ flow, artifactId: 'report', revision: output.revision }],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: null,
      canApprove: true,
      repairStarted: false,
    },
  })
}

async function checkout(
  gate?: 'manual' | 'unattended',
  reviewReason?: () => string | undefined,
) {
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  seed(base, await prepareWorktree(root, 'work', base), gate, reviewReason)
}

function ask(id: string, budget = false) {
  const requester = { type: 'step', stepId } as const
  const recipient = { type: 'user' } as const
  state.tickets.put({
    ticket: {
      id,
      flow,
      requester,
      recipient,
      executionId: run.executionId,
      title: 'Reset',
      description: 'Choose polarity',
      status: 'open',
      blocking: true,
      needsUserReply: false,
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      action: budget ? 'increase_budget' : undefined,
      evidence: [],
      openQuestions: [],
      queuedAt: null,
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
      createdAt: time,
      updatedAt: time,
    },
    messages: [],
    questions: [],
    resolutions: [],
  })
  return askQuestion(state, id, {
    asker: requester,
    recipient,
    blocking: true,
    content: 'Active low?',
  })
}
function target(q: Question) {
  return {
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  }
}

test('Assistant approval applies the same revision, blocking and file freshness checks', async () => {
  seed()
  expect('approveAsAssistant' in service.review).toBe(false)
  await expect(
    service.approveAsAssistant(ref, { kind: 'delegation', id: '' }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(
    service.approveAsAssistant({ ...ref, revision: 'old' }, authorization),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  state.results.link(ref, 'ticket', true)
  await expect(
    service.approveAsAssistant(ref, authorization),
  ).rejects.toMatchObject({ code: 'BLOCKED' })
  state.results.link(ref, 'ticket', false)
  writeFileSync(join(root, 'report.txt'), 'changed')
  await expect(
    service.approveAsAssistant(ref, authorization),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(state.results.get(run.id).result.approval).toBeNull()
})

test('Assistant approval stores the acting party separately from evidence', async () => {
  await checkout()
  await expect(service.review.approve(ref)).rejects.toMatchObject({
    code: 'BLOCKED',
    message: 'Await the delegated Assistant decision.',
  })
  const approval = await service.approveAsAssistant(ref, authorization)
  expect(approval).toMatchObject({
    actor: 'assistant',
    authorization,
    result: ref,
  })
  expect(approval.evidence.map((e) => e.kind)).toEqual(['artifact'])
  expect(state.results.get(run.id).result.approval).toEqual(approval)
  expect(state.integration.pending()).toBeNull()
}, 30000)

test('a public approval cannot supply its own acting party', async () => {
  await checkout('manual')
  const forged = { ...ref, actor: 'assistant', authorization }
  expect(await service.review.approve(forged)).toMatchObject({
    actor: 'user',
    authorization: null,
    result: ref,
  })
}, 30000)

test('a new user approval rechecks the delegated hold under the Git lock', async () => {
  let lookups = 0
  await checkout('unattended', () =>
    ++lookups === 1 ? 'Assistant needs user review.' : undefined,
  )
  const base = git('rev-parse', 'HEAD')
  await expect(service.review.approve(ref)).rejects.toMatchObject({
    code: 'BLOCKED',
    message: 'Await the delegated Assistant decision.',
  })
  expect(lookups).toBe(2)
  expect(git('rev-parse', 'HEAD')).toBe(base)
  expect(state.results.get(run.id).result.approval).toBeNull()
  expect(state.integration.pending()).toBeNull()
}, 30000)

test('recovery after Git publication preserves the exact Assistant authorization', async () => {
  await checkout()
  // Interrupt the SQLite finalize transaction after the Git branch has advanced.
  state.results.approve = () => {
    throw new Error('Simulated interruption')
  }
  await expect(service.approveAsAssistant(ref, authorization)).rejects.toThrow(
    'Simulated interruption',
  )
  const pending = state.integration.pending()
  expect(pending?.next).toBe(git('rev-parse', 'HEAD'))
  state.close()
  state = ProjectState.open(root)
  expect(recoverIntegration(root, state)).toBe(true)
  expect(state.results.get(run.id).result.approval).toMatchObject({
    actor: 'assistant',
    authorization,
    result: ref,
  })
  expect(state.integration.pending()).toBeNull()
  expect(state.executions.run(run.id).status).toBe('completed')
}, 30000)

test('shared decisions preserve authorship and stale answers remain atomic', () => {
  seed()
  const a = ask('a'),
    b = ask('b')
  expect(() =>
    submitAnswer(
      state,
      {
        questions: [target(a), { ...target(b), revision: 'stale' }],
        content: 'yes',
      },
      authorization,
    ),
  ).toThrow()
  expect(state.tickets.get('a').questions[0]?.status).toBe('open')
  const answer = submitAnswer(
    state,
    { questions: [target(a), target(b)], content: 'yes' },
    authorization,
  )
  expect(answer).toMatchObject({ author: { type: 'assistant' }, authorization })
  for (const id of ['a', 'b']) {
    const saved = state.tickets.get(id)
    expect(saved.questions[0]?.answer).toEqual(answer)
    expect(saved.messages[0]?.answers[0]).toEqual(answer)
  }
  const forged = {
    questions: [target(ask('user'))] as [ReturnType<typeof target>],
    content: 'yes',
    author: { type: 'assistant' },
    authorization,
  }
  expect(submitAnswer(state, forged)).toMatchObject({
    author: { type: 'user' },
    authorization: null,
  })
})

test('Assistant answers never authorize budget increases or loop returns', () => {
  seed()
  const ordinary = ask('ordinary'),
    budget = ask('budget', true)
  expect(allowLoop(state, run, 2, 1)).toBe(false)
  const loop = state.tickets
    .all()
    .find((t) => t.ticket.evidence[0]?.kind === 'step_loop')?.questions[0]
  if (!loop) throw new Error('Missing loop question')
  for (const q of [budget, loop]) {
    expect(() =>
      submitAnswer(
        state,
        {
          questions: [target(ordinary), target(q)],
          content: 'Authorize one more return',
        },
        authorization,
      ),
    ).toThrow(expect.objectContaining({ code: 'PERMISSION_DENIED' }))
    expect(state.tickets.get('ordinary').questions[0]?.status).toBe('open')
  }
  expect(allowLoop(state, run, 2, 1)).toBe(false)
  submitAnswer(state, {
    questions: [target(loop)],
    content: 'Authorize one more return',
  })
  expect(allowLoop(state, run, 2, 1)).toBe(true)
})
