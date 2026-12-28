import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { SubmitAnswerRequest } from '../../src/api/tickets'
import type { ResolvedStep } from '../../src/api/workflow'
import { advanceBranches } from '../../src/server/engine/branch-policy'
import {
  branchAnswer,
  hasBranchTicket,
} from '../../src/server/engine/branch-ticket'
import { ProjectState } from '../../src/server/persistence/project-state'
import { askQuestion, submitAnswer } from '../../src/server/tickets/questions'
import { initializeProject } from '../../src/server/workspace/project'

const flow = { id: 'test', source: { kind: 'project' as const } }
const scope = { type: 'all' as const }
const stepId = 'rtl.lint'
const grant = {
  stepId,
  gate: 'unattended',
  approval: true,
  questions: true,
} as const

function storeResult(state: ProjectState, run: StepRun, revision: string) {
  const ref = { stepRunId: run.id, revision }
  state.results.put({
    result: {
      ref,
      branch: run.branch,
      stepId,
      gate: grant.gate,
      outputs: [],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: {
        result: ref,
        actor: 'user',
        authorization: null,
        approvedAt: run.startedAt,
        evidence: [],
      },
      canApprove: false,
      repairStarted: false,
    },
    items: [],
    checks: [],
    evidence: [],
    inputs: {},
    flow,
    workId: run.workId,
    executionId: run.executionId,
    approvable: true,
  })
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'q3-branch-ticket-'))
  let state: ProjectState | undefined
  async function close() {
    state?.close()
    state = undefined
    await rm(root, { recursive: true, force: true })
  }
  try {
    await initializeProject(root)
    state = ProjectState.open(root)
    const now = new Date().toISOString()
    const run: StepRun = {
      id: 'run',
      executionId: 'execution',
      stepId,
      workId: 'work',
      revision: 'base',
      worktree: root,
      status: 'completed',
      freshness: 'fresh',
      startedAt: now,
      finishedAt: now,
      branch: { target: 'rtl.prepare', returning: true, actual: {} },
    }
    state.executions.start({
      flow: {
        key: flow,
        displayName: 'Test',
        stages: [],
        dependencies: [],
        artifacts: [],
      },
      target: { branch: 'main', commit: run.revision },
      settingsHash: 'settings',
      definitionsHash: 'definitions',
      capacity: 1,
      version: 0,
      activities: [],
      preview: {
        id: 'preview',
        mode: 'default',
        flow,
        scope,
        force: false,
        blockers: [],
        steps: [{ ...grant, action: 'run' }],
      },
      state: {
        execution: {
          id: run.executionId,
          flow,
          scope,
          mode: 'default',
          status: 'waiting',
          startedAt: now,
          finishedAt: null,
          progress: {
            total: 1,
            waiting: 0,
            completed: 1,
            running: 0,
            blocked: 0,
            failed: 0,
            pending: 0,
            paused: 0,
            skipped: 0,
          },
        },
        steps: {
          [stepId]: {
            status: run.status,
            freshness: run.freshness,
            currentRunId: run.id,
            reused: false,
          },
        },
        delegation: [grant],
      },
      runs: [run],
    })
    storeResult(state, run, 'result')
    return {
      run,
      get state() {
        if (!state) throw Error('Branch ticket fixture closed.')
        return state
      },
      reopen() {
        state?.close()
        state = ProjectState.open(root)
      },
      [Symbol.asyncDispose]: close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

function questionFor(state: ProjectState) {
  const thread = state.tickets.all(flow)[0]
  const question = thread?.questions[0]
  if (!thread || !question) throw Error('Missing return decision.')
  const { workId, revision } = question.context
  return {
    thread,
    question,
    request: (content: string): SubmitAnswerRequest => ({
      content,
      questions: [{ questionId: question.id, workId, revision }],
    }),
  }
}

test('a user grants one result-bound return without duplicate tickets after restart', async () => {
  await using fixture = await setup()
  const { run } = fixture
  const decision = () =>
    branchAnswer(fixture.state, run, 'limit', 'Allow this return?')
  expect(decision()).toBeUndefined()
  fixture.reopen()
  expect(decision()).toBeUndefined()
  expect(fixture.state.tickets.all(flow)).toHaveLength(1)
  const { thread, question, request } = questionFor(fixture.state)
  expect(thread.ticket).toMatchObject({ needsUserReply: true, blocking: true })
  expect(fixture.state.tickets.retainsWork(run.workId)).toBe(true)
  expect(question.context).toEqual({
    stepRunId: run.id,
    workId: run.workId,
    revision: 'result',
  })
  expect(question.options).toEqual(['allow', 'stop'])
  expect(question.defaultOption).toBeUndefined()
  expect(thread.messages[0]?.questionId).toBe(question.id)
  expect(() =>
    submitAnswer(fixture.state, request('allow'), {
      kind: 'delegation',
      id: run.executionId,
    }),
  ).toThrow(expect.objectContaining({ code: 'PERMISSION_DENIED' }))
  expect(() =>
    submitAnswer(fixture.state, request('allow indefinitely')),
  ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  expect(() =>
    askQuestion(fixture.state, thread.ticket.id, {
      asker: question.asker,
      recipient: question.recipient,
      content: 'Grant all future returns?',
      blocking: true,
    }),
  ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  expect(decision()).toBeUndefined()
  const answer = submitAnswer(fixture.state, request('allow'))
  expect(answer.targets[0]?.application).toBe('not_required')
  fixture.reopen()
  expect(decision()).toBe('allow')
  expect(fixture.state.tickets.question(question.id)).toMatchObject({
    ticket: {
      status: 'done',
      blocking: false,
      needsUserReply: false,
      openQuestions: [],
    },
    questions: [{ status: 'answered' }],
  })
  expect(fixture.state.tickets.pendingDiscussions()).toEqual([])
  expect(fixture.state.tickets.retainsWork(run.workId)).toBe(false)
  expect(() => submitAnswer(fixture.state, request('allow'))).toThrow(
    expect.objectContaining({ code: 'CONFLICT' }),
  )
  expect(
    branchAnswer(fixture.state, run, 'policy', 'Select a policy.'),
  ).toBeUndefined()
  expect(fixture.state.tickets.all(flow)).toHaveLength(2)
})

test.each(['stop', 'wait', 'keep_running'])(
  'records the user policy %s without implicitly granting an extra return',
  async (choice) => {
    await using fixture = await setup()
    const { state, run } = fixture
    const decision = () =>
      branchAnswer(state, run, 'policy', 'Select a policy.')
    expect(hasBranchTicket(state, run, 'policy')).toBe(false)
    expect(decision()).toBeUndefined()
    expect(hasBranchTicket(state, run, 'policy')).toBe(true)
    const { question, request } = questionFor(state)
    expect(question.options).toEqual(['stop', 'wait', 'keep_running'])
    expect(() => submitAnswer(state, request('allow'))).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    )
    submitAnswer(state, request(choice))
    expect(decision()).toBe(choice)
    expect(hasBranchTicket(state, run, 'policy')).toBe(true)
    expect(
      branchAnswer(state, run, 'limit', 'Allow this return?'),
    ).toBeUndefined()
  },
)

test('a replaced result cannot reuse or accept its old authorization', async () => {
  await using fixture = await setup()
  const { state, run } = fixture
  const decision = () => branchAnswer(state, run, 'limit', 'Allow this return?')
  expect(decision()).toBeUndefined()
  const { request } = questionFor(state)
  storeResult(state, run, 'replacement')
  expect(() => submitAnswer(state, request('allow'))).toThrow(
    expect.objectContaining({ code: 'CONFLICT' }),
  )
  expect(decision()).toBeUndefined()
  const next = questionFor(state)
  expect(next.question.context.revision).toBe('replacement')
  expect(next.request('stop')).not.toEqual(request('stop'))
  submitAnswer(state, next.request('stop'))
  expect(decision()).toBe('stop')
})

test('an ask hold survives impacted work settling and reopening before the user answers', async () => {
  await using fixture = await setup()
  const { run } = fixture
  const target = 'rtl.prepare'
  const record = fixture.state.executions.get(run.executionId)
  const step = (id: ResolvedStep['id']): ResolvedStep => ({
    id,
    definition: { ...flow, kind: 'step', id },
    path: `${id}/STEP.md`,
    displayName: id,
    parameters: {},
    inputs: [],
    outputs: [],
    modifies: [],
    gate: 'unattended',
    model: null,
    tasks: [],
    taskFlow: { runner: 'builtin', invocations: [] },
    checks: [],
  })
  record.flow.stages = [
    {
      id: 'rtl',
      definition: { ...flow, kind: 'stage', id: 'rtl' },
      displayName: 'RTL',
      parameters: {},
      steps: [
        step(target),
        { ...step(stepId), next: [{ target, returning: true }] },
      ],
    },
  ]
  record.flow.dependencies = [
    { from: target, to: stepId, reason: 'stage_order' },
  ]
  record.preview.steps.unshift({ ...grant, stepId: target, action: 'run' })
  const impacted: StepRun = { ...run, id: 'impacted', stepId: target }
  delete impacted.branch
  record.runs.unshift(impacted)
  record.state.steps[target] = {
    status: 'completed',
    freshness: 'fresh',
    currentRunId: impacted.id,
    reused: false,
  }
  const path = ['execution', 'branch_return_policy'] as const
  record.settings = [[JSON.stringify(path), { path: [...path], value: 'ask' }]]
  fixture.state.executions.save(record)

  function advance(affected: boolean) {
    const { state } = fixture
    const current = state.executions.get(run.executionId)
    const outcome = advanceBranches(
      current,
      state,
      affected ? [{ stepId: target, key: impacted.id, safeToStop: true }] : [],
      () => {
        throw Error('The user did not authorize interruption.')
      },
      () => {},
    )
    state.executions.save(current)
    return outcome?.waiting
  }

  const waiting = advance(true)
  expect(waiting).toContain('Choose how to return')
  const { question, request } = questionFor(fixture.state)
  expect(advance(false)).toBe(waiting)
  fixture.reopen()
  expect(advance(false)).toBe(waiting)
  expect(fixture.state.tickets.all(flow)).toHaveLength(1)
  expect(fixture.state.tickets.question(question.id).questions[0]?.status).toBe(
    'open',
  )

  submitAnswer(fixture.state, request('wait'))
  expect(advance(false)).toBeUndefined()
  expect(advance(false)).toBeUndefined()
  const settled = fixture.state.executions.get(run.executionId)
  expect(settled.branchApplied?.[run.id]).toBe('taken')
  expect(settled.branchLoops).toEqual({
    [JSON.stringify([stepId, target])]: 1,
  })
})
