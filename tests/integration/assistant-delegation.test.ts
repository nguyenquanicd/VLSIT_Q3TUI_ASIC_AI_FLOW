import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantEvent } from '../../src/api/assistant'
import type { FlowKey } from '../../src/api/common'
import { ApiError } from '../../src/api/error'
import type { StepDelegation, StepRun } from '../../src/api/execution'
import type { ClientEvent } from '../../src/api/sync'
import type {
  Participant,
  SubmitAnswerRequest,
  TicketContext,
} from '../../src/api/tickets'
import { connectProject } from '../../src/api/transport/project-client'
import type { StepInstanceId } from '../../src/api/workflow'
import { fingerprint } from '../../src/server/artifacts/evidence'
import { delegation } from '../../src/server/assistant/delegation'
import { Hold } from '../../src/server/assistant/model'
import type { Decide, Decisions } from '../../src/server/assistant/types'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import { askQuestion, submitAnswer } from '../../src/server/tickets/questions'
import { flow as fixtureFlow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
let worker: ReturnType<typeof delegation>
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
  root = mkdtempSync(join(tmpdir(), 'q3-delegation-'))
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
        status: 'waiting',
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
      delegation: [
        {
          stepId: 'chip.dv',
          gate: 'unattended',
          approval: true,
          questions: true,
        },
        {
          stepId: 'chip.rtl',
          gate: 'manual',
          approval: false,
          questions: false,
        },
        { stepId: 'chip.lint', gate: 'auto', approval: true, questions: false },
      ],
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
    runs: [run('dv'), run('lint', 'lint', 'other'), run('rtl', 'rtl')],
    activities: [],
  })
})
afterEach(async () => {
  await worker?.close()
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function thread(id: string, requester: Participant = user, stepId = 'dv') {
  const source = state.executions.run(stepId)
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
      evidence: [{ kind: 'artifact', id: 'rtl', revision: 'source' }],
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
    checks: [
      {
        check: { kind: 'exists', artifact: 'rtl', onFail: 'fail' },
        status: 'passed',
        evidence: [{ kind: 'artifact', id: 'rtl', revision }],
      },
    ],
    evidence: [],
    inputs: {},
    approvable: passed,
    result: {
      ref: { stepRunId: id, revision },
      stepId: r.stepId,
      gate: id === 'lint' ? 'auto' : id === 'dv' ? 'unattended' : 'manual',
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
function ask(id: string, stepId = 'dv', kind = 'artifact') {
  thread(id, user, stepId)
  return askQuestion(state, id, {
    asker: step(stepId),
    recipient: user,
    blocking: true,
    content: 'Which reset?',
    options: ['low', 'high'],
    defaultOption: 'low',
    evidence: [{ kind, id: 'reset', revision: 'source' }],
  })
}
const approve = '{"decision":"approve"}'
const answer = '{"decision":"answer","content":"low"}'
const auth = { kind: 'delegation', id: 'exec', revision: 'plan' }
function start(decide: Decide, overrides: Partial<Decisions> = {}) {
  const events: AssistantEvent[] = []
  const prompts: string[] = []
  const decisions: Decisions = {
    async approve(ref, authorization) {
      return state.results.approve(ref, 'commit', {
        actor: 'assistant',
        authorization,
      })
    },
    async answer(request, authorization) {
      return submitAnswer(state, request, authorization)
    },
    ...overrides,
  }
  worker = delegation(
    state,
    (prompt, id, signal) => {
      prompts.push(prompt)
      return decide(prompt, id, signal)
    },
    decisions,
    (event) => events.push(event),
    () => worker.scan(),
  )
  worker.scan()
  return { events, prompts }
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

test('only fresh verified detached repair work is offered for delegated approval', async () => {
  const record = state.executions.get('exec')
  const old = run('older', 'lint')
  const verifier = state.executions.run('dv')
  const owner = 'chip.lint'
  const artifact: ExecutionRecord['flow']['artifacts'][number] = {
    id: 'rtl',
    paths: ['rtl.txt'],
    excludes: [],
    source: { kind: 'output', stepId: owner, mode: 'create' },
    modifiers: [],
    consumers: ['chip.dv'],
  }
  record.flow.artifacts = [artifact]
  record.flow.stages = [
    {
      id: 'chip',
      definition: { ...flow, kind: 'stage' },
      displayName: 'Chip',
      parameters: {},
      steps: [
        {
          id: owner,
          definition: { ...flow, kind: 'step', id: 'lint' },
          path: 'STEP.md',
          displayName: 'Lint',
          parameters: {},
          inputs: [],
          outputs: ['rtl'],
          modifies: [],
          tasks: [],
          taskFlow: { runner: 'builtin', invocations: [] },
          checks: [],
          model: null,
          gate: 'auto',
        },
      ],
    },
  ]
  mkdirSync(old.worktree)
  const path = join(old.worktree, 'rtl.txt')
  writeFileSync(path, 'Repaired')
  const revision = fingerprint(old.worktree, artifact)
  record.runs.push(old)
  state.executions.save(record)
  result(old.id, revision)
  result(verifier.id)
  const repaired = state.results.get(old.id)
  repaired.result.gate = 'auto'
  state.results.put(repaired)
  const verified = state.results.get(verifier.id)
  verified.inputs.rtl = revision
  verified.approvable = false
  state.results.put(verified)
  thread('handback', step('dv'))
  const issue = state.tickets.get('handback')
  issue.ticket.recipient = step('lint')
  const proposal = {
    runId: old.id,
    recipient: owner,
    artifactId: 'rtl',
    mode: 'auto',
    revision: 'original',
    reason: 'Correct RTL',
    change: 'Repair RTL',
  } as const
  issue.ticket.proposal = proposal
  const evidence = [
    { kind: 'result', id: old.id, revision: repaired.result.ref.revision },
    { kind: 'artifact', id: 'rtl', revision },
  ]
  issue.resolutions.push({
    ticketId: issue.ticket.id,
    answerIds: [],
    evidence,
    summary: 'Repaired RTL',
    repair: {
      assignedTo: owner,
      artifactId: 'rtl',
      handback: true,
      context: issue.ticket.context,
    },
    verification: {
      outcome: 'pending',
      context: { ...issue.ticket.context, ...repaired.result.ref },
      evidence,
    },
  })
  record.repairs = {
    [old.id]: {
      original: verified.result.ref,
      ticketId: issue.ticket.id,
      proposal,
      verifier: verifier.id,
      stopped: [],
      kept: [],
    },
  }
  state.executions.save(record)
  issue.ticket.status = 'resolved'
  state.tickets.put(issue)
  const { prompts } = start(async () => approve)
  await settle()
  expect(prompts).toEqual([])

  verified.approvable = true
  state.results.put(verified)
  issue.ticket.status = 'done'
  const resolution = issue.resolutions[0]
  if (!resolution) throw Error('Missing handback resolution.')
  resolution.verification = {
    outcome: 'passed',
    context: { ...issue.ticket.context, ...verified.result.ref },
    evidence: [
      ...evidence,
      {
        kind: 'result',
        id: verifier.id,
        revision: verified.result.ref.revision,
      },
    ],
  }
  state.tickets.put(issue)
  const dvGrant = record.state.delegation.find(
    (grant) => grant.stepId === 'chip.dv',
  )
  if (!dvGrant) throw Error('Missing reporter grant.')
  dvGrant.approval = false
  state.executions.save(record)
  writeFileSync(path, 'Changed after verification')
  worker.scan()
  await settle()
  expect(prompts).toEqual([])

  writeFileSync(path, 'Repaired')
  worker.scan()
  await until(() => !!state.results.get(old.id).result.approval)
  expect(prompts).toHaveLength(1)
  expect(JSON.parse(prompts[0] ?? '{}')).toMatchObject({
    context: { stepRunId: old.id, workId: old.workId },
    target: {
      kind: 'result',
      id: old.id,
      revision: repaired.result.ref.revision,
    },
  })
  expect(state.executions.get('exec').state.steps[owner]?.currentRunId).toBe(
    'lint',
  )
})

test('a waiting fork reader is offered to the delegate only after its parent merges', async () => {
  result('lint')
  const record = state.executions.get('exec')
  const fork: NonNullable<ExecutionRecord['forks']>[string] = {
    result: { stepRunId: 'rtl', revision: 'rtl-result' },
    workId: 'rtl',
    base: 'base',
    revision: 'fork',
    children: { 'chip.lint': { runId: 'lint', workId: 'other' } },
  }
  record.forks = { rtl: fork }
  state.executions.save(record)
  const { prompts, events } = start(async () => approve)
  await settle()
  expect(prompts).toEqual([])
  expect(events).toEqual([])
  expect(
    worker.reviewReason(state.results.get('lint').result.ref),
  ).toBeUndefined()

  fork.merged = true
  state.executions.save(record)
  worker.scan()
  worker.scan()
  await settle()
  expect(prompts).toHaveLength(1)
  expect(events).toHaveLength(1)
  expect(state.results.get('lint').result.approval).toMatchObject({
    actor: 'assistant',
    authorization: auth,
  })
})

test('only the recorded auto grant approves an eligible result once, with evidence and an exact target', async () => {
  result('lint')
  result('rtl')
  result('dv', 'failed', false)
  const { prompts, events } = start(async () => approve)
  worker.scan()
  await settle()
  expect(prompts).toHaveLength(1)
  expect(JSON.parse(prompts[0] ?? '')).toMatchObject({
    context: { stepRunId: 'lint', workId: 'other', revision: 'base' },
    target: { kind: 'result', id: 'lint', revision: 'lint-result' },
    evidence: { checks: [{ status: 'passed' }] },
  })
  expect(state.results.get('lint').result.approval).toMatchObject({
    actor: 'assistant',
    authorization: auth,
    result: { stepRunId: 'lint', revision: 'lint-result' },
  })
  expect(state.results.get('rtl').result.approval).toBeNull()
  expect(events).toEqual([
    {
      type: 'assistant.decision',
      actor: 'assistant',
      executionId: 'exec',
      decision: 'approve',
      target: { kind: 'result', id: 'lint', revision: 'lint-result' },
    },
  ])
})

test('unattended answers use shared operations and skip user-only authorization, loop, budget and auto questions', async () => {
  const q = ask('design')
  ask('auto', 'lint')
  ask('manual', 'rtl')
  ask('loop', 'dv', 'step_loop')
  ask('permission', 'dv', 'user_authorization')
  ask('budget')
  const budget = state.tickets.get('budget')
  budget.ticket.action = 'increase_budget'
  state.tickets.put(budget)
  const { events, prompts } = start(async () => answer)
  await settle()
  expect(prompts).toHaveLength(1)
  expect(state.tickets.question(q.id).questions[0]?.answer).toMatchObject({
    author: { type: 'assistant' },
    authorization: auth,
    content: 'low',
    targets: [
      {
        questionId: q.id,
        revision: 'base',
        workId: 'work',
        evidence: q.evidence,
      },
    ],
  })
  expect(events).toEqual([
    {
      type: 'assistant.decision',
      actor: 'assistant',
      executionId: 'exec',
      decision: 'answer',
      target: { kind: 'question', id: q.id, revision: 'base' },
    },
  ])
})

test('a user answer wins a race with a delegated reply', async () => {
  const q = ask('design')
  const { events } = start(async () => {
    submitAnswer(state, {
      questions: [{ questionId: q.id, workId: 'work', revision: 'base' }],
      content: 'high',
    })
    return answer
  })
  await settle()
  expect(state.tickets.question(q.id).questions[0]?.answer?.author.type).toBe(
    'user',
  )
  expect(events).toEqual([])
  expect(worker.problems()).toEqual([])
})

test('new evidence invalidates in-flight approval and a later scan evaluates the new revision', async () => {
  result('lint')
  let first = true
  const { prompts, events } = start(async () => {
    if (first) {
      first = false
      result('lint', 'revised')
    }
    return approve
  })
  await settle()
  worker.scan()
  await settle()
  expect(prompts).toHaveLength(2)
  expect(state.results.get('lint', 'lint-result').result.approval).toBeNull()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ target: { revision: 'revised' } })
})

test('a newly blocking ticket or paused execution stops approval', async () => {
  result('lint')
  const { events } = start(async () => {
    ask('block', 'lint')
    return approve
  })
  await settle()
  expect(events).toEqual([])
  expect(state.results.get('lint').result.approval).toBeNull()
  const record = state.executions.get('exec')
  record.state.execution.status = 'paused'
  state.executions.save(record)
  result('dv')
  worker.scan()
  await settle()
  expect(state.results.get('dv').result.approval).toBeNull()
})

test('ambiguous output and failures keep gates waiting without exposing errors or repeating calls', async () => {
  result('dv')
  result('lint')
  const { prompts, events } = start(async (prompt) => {
    if (JSON.parse(prompt).target.id === 'lint')
      throw new ApiError('UNAVAILABLE', 'private provider details')
    return '{"decision":"approve","other":"action"}'
  })
  await settle()
  worker.scan()
  await settle()
  expect(events).toEqual([])
  expect(prompts).toHaveLength(2)
  expect(worker.problems()).toHaveLength(1)
  expect(worker.problems().join(' ')).not.toContain('private provider details')
  expect(state.results.get('lint').result.canApprove).toBe(true)
  const lint = state.results.get('lint').result.ref
  const dv = state.results.get('dv').result.ref
  const reviewReason = worker.reviewReason(dv)
  expect(reviewReason).toContain('Assistant needs user review')
  expect(worker.reviewReason(lint)).toBe(worker.problems()[0])
  await worker.close()
  state.close()
  state = ProjectState.open(root)
  const again = start(async () => approve)
  await settle()
  expect(again.prompts).toHaveLength(0)
  expect(worker.problems()).toHaveLength(1)
  expect(worker.reviewReason(dv)).toBe(reviewReason)
  expect(worker.reviewReason(lint)).toBe(worker.problems()[0])
  worker.retryFailed()
  worker.retryFailed()
  await settle()
  expect(again.prompts).toHaveLength(1)
  expect(state.results.get('lint').result.approval?.actor).toBe('assistant')
  expect(state.results.get('dv').result.approval).toBeNull()
  expect(worker.problems()).toEqual([])
  expect(worker.reviewReason(lint)).toBeUndefined()
  result('dv', 'new-result')
  expect(worker.reviewReason(dv)).toBeUndefined()
  expect(
    worker.reviewReason(state.results.get('dv').result.ref),
  ).toBeUndefined()
})

test('a blocking ticket hides an otherwise exact delegated hold', async () => {
  result('dv')
  start(async () => '{"decision":"ask_user"}')
  await settle()
  const ref = state.results.get('dv').result.ref
  expect(worker.reviewReason(ref)).toContain('Assistant needs user review')
  thread('blocking')
  expect(worker.reviewReason(ref)).toBeUndefined()
})

linux.each(['delegated', 'insufficient', 'auto'] as const)(
  'DV question records one authorized answer in its shared IPC thread (%s)',
  async (scenario) => {
    const dv = 'dv.simulate'
    const mode = scenario === 'auto' ? 'auto' : 'unattended'
    const content = 'Which reset polarity should DV use?'
    const chosen = 'Active low'
    const ask = `Q3_TOOL ${JSON.stringify({
      tool: 'ask',
      recipient: 'User',
      content,
    })}`
    const release = Promise.withResolvers<void>()
    const releaseGate = Promise.withResolvers<void>()
    const decisions: string[] = []
    const gateDecisions: string[] = []
    const dvPrompts: string[] = []
    const t = await setup(
      '/bin/true',
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: DV reset check
gate: manual
model: team/vendor/model
outputs: {report: {paths: [dv.md]}}
tasks:
  - simulate:
      type: llm
      output_format: markdown
      write: [{report: {from: response}}]
pass: [{kind: exists, artifact: report}]
---
<!-- simulate -->
Confirm the reset polarity and report it.
<!-- /simulate -->
`,
      false,
      '',
      async ({ prompt }) => {
        const input = JSON.parse(prompt)
        if (input.delegation) {
          if (input.target.kind === 'result') {
            gateDecisions.push(prompt)
            await releaseGate.promise
            return { text: '{"decision":"ask_user"}', tokens: {} }
          }
          decisions.push(prompt)
          await release.promise
          return {
            text:
              scenario === 'insufficient'
                ? '{"decision":"ask_user"}'
                : JSON.stringify({ decision: 'answer', content: chosen }),
            tokens: {},
          }
        }
        dvPrompts.push(prompt)
        return {
          text: dvPrompts.length === 1 ? ask : '# DV reset report\n',
          tokens: {},
        }
      },
    )
    const { c, observer } = t
    try {
      const home = join(t.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
      const stageKey = { ...fixtureFlow, kind: 'stage' } as const
      const stage = await c.workflow.getDefinition(stageKey)
      await c.workflow.saveDefinition({
        key: stageKey,
        revision: stage.revision,
        content: `${header}steps: [{chip: {as: simulate}}]
---
<!-- SYSTEM PROMPT -->
Follow the task instructions and report your findings.
<!-- /SYSTEM PROMPT -->
`,
      })
      const flowKey = { ...fixtureFlow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `${header}stages: [{chip: {as: dv}}]\n---\n`,
      })
      await c.assistant.setModel('team/vendor/model')
      const scope = { type: 'to', to: dv } as const
      const grant: StepDelegation =
        mode === 'auto'
          ? { stepId: dv, gate: mode, approval: true, questions: false }
          : { stepId: dv, gate: mode, approval: true, questions: true }
      const preview = await c.execution.preview({
        flow: fixtureFlow,
        scope,
        mode,
      })
      expect(preview.steps).toEqual([{ ...grant, action: 'run' }])
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(
        () =>
          (mode === 'auto' || decisions.length === 1) &&
          current().state.steps[dv]?.status === 'waiting',
      )
      const execution = await observer.execution.getState(executionId)
      expect(execution.execution).toMatchObject({ mode, scope })
      expect(execution.delegation).toEqual([grant])
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      expect(runs).toHaveLength(1)
      const [run] = runs
      if (!run) throw Error('Missing DV worktree.')
      expect(run.stepId).toBe(dv)
      const invocations = () =>
        observer.execution.listInvocations({ stepRunId: run.id })
      const [invocation] = (await invocations()).items
      if (!invocation) throw Error('Missing waiting DV invocation.')
      const { items: tickets } = await observer.tickets.listTickets({
        flow: fixtureFlow,
      })
      expect(tickets).toHaveLength(1)
      const [summary] = tickets
      if (!summary) throw Error('Missing DV ticket.')
      const ticket = await observer.tickets.getTicket(summary.id)
      const [questionId] = ticket.openQuestions
      if (!questionId) throw Error('Missing open DV question.')
      const question = await observer.tickets.getQuestion(questionId)
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const evidence = [
        { kind: 'model_question', id: invocation.id, revision: run.revision },
      ]
      const target = {
        kind: 'question',
        id: questionId,
        revision: run.revision,
      }
      const authorization = {
        kind: 'delegation',
        id: executionId,
        revision: preview.id,
      }
      expect(ticket).toMatchObject({
        executionId,
        context,
        evidence,
        openQuestions: [questionId],
      })
      expect(question).toMatchObject({
        ticketId: ticket.id,
        asker: { type: 'step', stepId: dv },
        recipient: { type: 'user' },
        content,
        blocking: true,
        status: 'open',
        context,
        evidence,
      })
      expect(question.answer).toBeUndefined()
      expect(invocation).toMatchObject({
        status: 'waiting',
        waitingQuestion: { questionId, ticketId: ticket.id },
      })
      const messages = () =>
        observer.tickets.listMessages({ ticketId: ticket.id })
      expect((await messages()).items).toMatchObject([
        {
          id: question.messageId,
          ticketId: ticket.id,
          questionId,
          sender: question.asker,
          recipients: [question.recipient],
          content,
          context,
          answers: [],
        },
      ])
      expect(dvPrompts).toHaveLength(1)
      if (mode === 'unattended')
        expect(JSON.parse(decisions[0] ?? '{}')).toMatchObject({
          authorization,
          delegation: grant,
          context,
          target,
          evidence: {
            ticketId: ticket.id,
            evidence,
            question: { content, context, evidence },
          },
        })

      release.resolve()
      if (scenario !== 'delegated') {
        if (scenario === 'insufficient') {
          const reason = `Assistant needs user review for ${dv} (question ${questionId}).`
          await until(() =>
            current().activities.some(
              ({ id, stepRunId, message }) =>
                id.startsWith('delegation-') &&
                stepRunId === run.id &&
                message === reason,
            ),
          )
          expect(
            (await observer.execution.listActivities({ executionId })).items,
          ).toContainEqual(
            expect.objectContaining({ stepRunId: run.id, message: reason }),
          )
        }
        expect(
          (
            await observer.tickets.listTickets({
              flow: fixtureFlow,
              needsUserReply: true,
            })
          ).items.map(({ id }) => id),
        ).toEqual([ticket.id])
        const submission = {
          questions: [
            {
              questionId,
              workId: run.workId,
              revision: run.revision,
              evidence,
            },
          ],
          content: chosen,
        } satisfies SubmitAnswerRequest
        await expect(
          observer.tickets.submitAnswer(submission),
        ).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
        })
        expect(await observer.tickets.getQuestion(questionId)).toEqual(question)
        expect((await invocations()).items).toEqual([invocation])
        expect(dvPrompts).toHaveLength(1)
        expect(gateDecisions).toEqual([])
        await c.tickets.submitAnswer(submission)
      }
      await until(
        () =>
          dvPrompts.length === 2 &&
          current().runs[0]?.status === 'waiting' &&
          t.state.tools.invocations(run.id)[0]?.status === 'completed',
      )
      const answered = await observer.tickets.getQuestion(questionId)
      expect(answered.status).toBe('answered')
      if (!answered.answer) throw Error('Missing persisted DV answer.')
      expect(answered.answer).toMatchObject({
        author: { type: scenario === 'delegated' ? 'assistant' : 'user' },
        authorization: scenario === 'delegated' ? authorization : null,
        kind: 'decision',
        content: chosen,
      })
      expect(answered.answer.targets).toEqual([
        {
          questionId,
          workId: run.workId,
          revision: run.revision,
          evidence,
          application: 'not_required',
        },
      ])
      const thread = (await messages()).items
      expect(thread.flatMap((message) => message.answers)).toEqual([
        answered.answer,
      ])
      const opening = thread.find(({ id }) => id === question.messageId)
      expect(opening?.answers).toEqual([answered.answer])
      const resumed = JSON.parse(dvPrompts[1] ?? '{}')
      expect(resumed).toMatchObject({
        kind: 'invocation',
        work_id: run.workId,
        flow_execution_id: executionId,
        step_session_id: JSON.parse(dvPrompts[0] ?? '{}').step_session_id,
        assignment: {
          step_run_id: run.id,
          invocation_id: invocation.id,
          task_id: invocation.taskId,
        },
      })
      expect(resumed.history).toMatchObject([
        { text: ask, feedback: { result: { answer: chosen } } },
      ])
      expect((await invocations()).items).toMatchObject([
        { id: invocation.id, status: 'completed' },
      ])
      expect(decisions).toHaveLength(mode === 'auto' ? 0 : 1)
      await until(() => gateDecisions.length === 1)
      const result = await observer.review.getResult({ stepRunId: run.id })
      expect(result).toMatchObject({ gate: mode, approval: null })
      expect(JSON.parse(gateDecisions[0] ?? '{}')).toMatchObject({
        authorization,
        delegation: grant,
        target: { kind: 'result', id: run.id, revision: result.ref.revision },
      })
      expect(
        (
          await observer.tickets.listTickets({
            flow: fixtureFlow,
            needsUserReply: true,
          })
        ).items,
      ).toEqual([])
    } finally {
      release.resolve()
      releaseGate.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'an unattended cross-STEP discussion question stays outside the assigned grant',
  async () => {
    const dv = 'chip.chip'
    const lint = 'verify.verify'
    const questionText = 'Can the user approve this reset convention for DV?'
    const humanAnswer = 'Use active-low reset in the assigned DV worktree.'
    const lintRelease = Promise.withResolvers<void>()
    const gateRelease = Promise.withResolvers<void>()
    const prompts: string[] = []
    const delegated: string[] = []
    const classification: string[] = []
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Cross-STEP question\n'
    const t = await setup(
      '/bin/true',
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      `${header}
gate: manual
model: team/vendor/model
tasks:
  - verify: {type: tool, tool: lint}
---
`,
      `${header}
gate: manual
model: team/vendor/model
tasks:
  - inspect: {type: llm, output_format: text}
---
<!-- inspect -->
Inspect the independent Lint inputs.
<!-- /inspect -->
`,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (request.delegation) {
          delegated.push(prompt)
          await gateRelease.promise
          return { text: '{"decision":"ask_user"}', tokens: {} }
        }
        if (request.kind === 'invocation' && request.step === lint) {
          await lintRelease.promise
          return { text: 'Independent Lint result.', tokens: {} }
        }
        if (request.discussion?.actor !== lint)
          throw Error('Unexpected cross-STEP participant.')
        if (request.discussion.application) {
          classification.push(prompt)
          return {
            text: JSON.stringify({
              content: 'Decision recorded for DV.',
              application: { kind: 'information' },
            }),
            tokens: {},
          }
        }
        prompts.push(prompt)
        return {
          text: JSON.stringify({
            content: questionText,
            question: { to: 'User', blocking: true },
          }),
          tokens: {},
        }
      },
    )
    try {
      const { c, observer, root, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}\n',
      )
      await c.assistant.setModel('team/vendor/model')
      await t.trust()
      const preview = await c.execution.preview({
        flow: fixtureFlow,
        mode: 'unattended',
      })
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const current = () => state.executions.get(executionId)
      await until(
        () =>
          current().state.steps[dv]?.status === 'waiting' &&
          current().state.steps[lint]?.status === 'running',
      )
      const execution = await observer.execution.getState(executionId)
      const grants = ([dv, lint] as const).map<StepDelegation>((stepId) => ({
        stepId,
        gate: 'unattended',
        approval: true,
        questions: true,
      }))
      expect(execution.delegation).toEqual(grants)
      const dvRun = current().runs.find(({ stepId }) => stepId === dv)
      const lintRun = current().runs.find(({ stepId }) => stepId === lint)
      if (!dvRun || !lintRun) throw Error('Missing real STEP assignments.')
      expect(lintRun.workId).not.toBe(dvRun.workId)
      const context = {
        stepRunId: dvRun.id,
        workId: dvRun.workId,
        revision: dvRun.revision,
      }
      const ticket = await c.tickets.createFeedback({
        context,
        target: { kind: 'step' },
        intent: 'discuss',
        content: 'Review the reset convention for DV.',
      })
      const asker = { type: 'step', stepId: lint } as const
      const message = await c.tickets.sendMessage({
        ticketId: ticket.id,
        content: 'Lint, ask the user which convention DV should use.',
        mentions: [{ participant: asker }],
      })
      expect(message.mentions).toEqual([
        { participant: asker, workId: dvRun.workId },
      ])
      await until(() => state.tickets.get(ticket.id).ticket.needsUserReply)
      const queued = await observer.tickets.getTicket(ticket.id)
      const [questionId] = queued.openQuestions
      if (!questionId) throw Error('Missing cross-STEP question.')
      const question = await observer.tickets.getQuestion(questionId)
      expect(question).toMatchObject({
        ticketId: ticket.id,
        context,
        content: questionText,
        asker,
        recipient: { type: 'user' },
        status: 'open',
        blocking: true,
      })
      expect(queued.escalation).toBeNull()
      expect(JSON.parse(prompts[0] ?? '{}')).toMatchObject({
        discussion: { actor: lint, context, replyTo: message.id },
      })
      const dvResult = await observer.review.getResult({ stepRunId: dvRun.id })
      expect(dvResult).toMatchObject({
        blockingTickets: [ticket.id],
        approval: null,
      })

      // A different eligible decision is actually dispatched while the cross-STEP
      // question remains open, so this does not rely on a timed no-call window.
      lintRelease.resolve()
      await until(() =>
        delegated.some((prompt) => JSON.parse(prompt).target.id === lintRun.id),
      )
      expect(
        delegated.map((prompt) => JSON.parse(prompt).target.kind),
      ).not.toContain('question')
      expect(await observer.tickets.getQuestion(questionId)).toEqual(question)
      const submission = {
        questions: [
          {
            questionId,
            workId: dvRun.workId,
            revision: dvRun.revision,
            evidence: question.evidence,
          },
        ],
        content: humanAnswer,
      } satisfies SubmitAnswerRequest
      await expect(
        observer.tickets.submitAnswer(submission),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(
        c.tickets.submitAnswer({
          ...submission,
          questions: [{ ...submission.questions[0], workId: lintRun.workId }],
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(await observer.tickets.getQuestion(questionId)).toEqual(question)
      const answer = await c.tickets.submitAnswer(submission)
      expect(answer).toMatchObject({
        author: { type: 'user' },
        authorization: null,
        targets: submission.questions,
      })
      await until(
        () => state.tickets.get(ticket.id).ticket.discussionTurns === 2,
      )
      expect(JSON.parse(classification[0] ?? '{}')).toMatchObject({
        discussion: {
          actor: lint,
          context,
          application: {
            questionId,
            answerId: answer.id,
            content: humanAnswer,
          },
        },
      })
      const answered = await observer.tickets.getQuestion(questionId)
      expect(answered).toMatchObject({
        status: 'answered',
        context,
        answer: {
          id: answer.id,
          author: { type: 'user' },
          authorization: null,
        },
      })
      expect(await observer.review.getResult(dvResult.ref)).toMatchObject({
        blockingTickets: [],
        approval: null,
      })
      if (!answered.answer) throw Error('Missing human answer.')
      const thread = await observer.tickets.listMessages({
        ticketId: ticket.id,
      })
      expect(
        thread.items.find(({ id }) => id === question.messageId)?.answers,
      ).toEqual([answered.answer])
      expect(
        current()
          .runs.map(({ id }) => id)
          .sort(),
      ).toEqual([dvRun.id, lintRun.id].sort())
      expect(
        delegated.every(
          (prompt) => JSON.parse(prompt).target.kind === 'result',
        ),
      ).toBe(true)
    } finally {
      lintRelease.resolve()
      gateRelease.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'a deferred delegated result waits for exact user approval while independent work completes',
  async () => {
    const held = 'chip.chip'
    const independent = 'independent.independent'
    const dependent = 'verify.verify'
    const fail = Promise.withResolvers<void>()
    const succeed = Promise.withResolvers<void>()
    const calls: string[] = []
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const t = await setup(
      "/bin/sh -c 'echo reviewed > report.md'",
      '    cwd: .\n  noop:\n    cmd: /bin/true\n    cwd: .\n',
      `${header}gate: auto
outputs:
  report:
    paths: [report.md]
tasks:
  - generate: {type: tool, tool: lint, write: [report]}
pass:
  - {kind: exists, artifact: report}
---
`,
      `${header}gate: manual
inputs: [report]
tasks:
  - consume: {type: tool, tool: noop, read: [report]}
---
`,
      '',
      async ({ prompt }) => {
        const { delegation } = JSON.parse(prompt)
        const id = delegation.stepId
        calls.push(id)
        if (id === held) {
          await fail.promise
          throw Error('private model failure')
        }
        if (id !== independent) throw Error('Unexpected delegated step.')
        await succeed.promise
        return { text: approve, tokens: {} }
      },
    )
    const { c, observer } = t
    try {
      const flowKey = { ...fixtureFlow, kind: 'flow' } as const
      const flowDoc = await c.workflow.getDefinition(flowKey)
      await c.workflow.createDefinition({
        key: { ...fixtureFlow, kind: 'step', id: 'independent' },
        content: `${header}gate: auto
tasks:
  - check: {type: tool, tool: noop}
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...fixtureFlow, kind: 'stage', id: 'independent' },
        content: `${header}steps: [independent]\n---\n`,
      })
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: flowDoc.revision,
        content: flowDoc.content.replace('\n---\n', '\n  - independent\n---\n'),
      })
      for (const tool of await c.tools.check())
        if (tool.status === 'untrusted' && tool.source.startsWith('tool:'))
          await c.workspace.trustExternalSource(tool.source, tool.revision)
      await c.assistant.setModel('team/vendor/model')
      const executionId = await t.start()
      const current = () => t.state.executions.get(executionId)
      function runFor(stepId: StepInstanceId) {
        const run = current().runs.find((run) => run.stepId === stepId)
        if (!run) throw Error(`Missing run for ${stepId}.`)
        return run
      }
      await until(() => calls.includes(held) && calls.includes(independent))
      const heldRun = runFor(held)
      const ref = t.state.results.get(heldRun.id).result.ref
      const independentRef = t.state.results.get(runFor(independent).id).result
        .ref
      expect((await c.review.getResult(ref)).delegatedReview).toBeUndefined()
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const events: ClientEvent[] = []
      const hasHold = () =>
        current().activities.some(
          (activity) =>
            activity.stepRunId === heldRun.id &&
            activity.id.startsWith('delegation-'),
        )
      const stop = c.subscribe((event) => {
        if (event.type === 'project.changed' && hasHold()) events.push(event)
      })
      try {
        fail.resolve()
        await until(() =>
          events.some(
            (event) =>
              event.type === 'project.changed' &&
              event.areas.includes('review'),
          ),
        )
      } finally {
        stop()
      }
      expect(current().state.steps[dependent]?.status).toBe('pending')
      expect(current().runs.some((run) => run.stepId === dependent)).toBe(false)
      const result = await c.review.getResult(ref)
      expect(result.delegatedReview?.reason).toContain(
        'Assistant needs user review',
      )
      expect(result.delegatedReview?.reason).not.toContain('private model')
      expect(
        t.state.results.get(heldRun.id).result.delegatedReview,
      ).toBeUndefined()

      succeed.resolve()
      await until(
        () => current().state.steps[independent]?.status === 'completed',
      )
      expect((await c.review.getResult(independentRef)).approval).toMatchObject(
        {
          actor: 'assistant',
          authorization: { kind: 'delegation', id: executionId },
        },
      )
      expect(current().state.steps[held]?.status).toBe('waiting')
      expect(current().state.steps[dependent]?.status).toBe('pending')

      const reopened = await connectProject(join(t.root, 'test.sock'))
      try {
        expect((await reopened.review.getResult(ref)).delegatedReview).toEqual(
          result.delegatedReview,
        )
      } finally {
        await reopened.close()
      }
      await expect(observer.review.approve(ref)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      const old = { ...ref, revision: 'old' }
      await expect(c.review.getResult(old)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await expect(c.review.approve(old)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const output = join(heldRun.worktree, 'report.md')
      writeFileSync(output, 'stale\n')
      expect((await c.review.getResult(ref)).delegatedReview).toBeUndefined()
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      writeFileSync(output, 'reviewed\n')
      await c.execution.pause(executionId)
      expect((await c.review.getResult(ref)).delegatedReview).toBeUndefined()
      await c.execution.resume(executionId)
      expect((await c.review.getResult(ref)).delegatedReview).toEqual(
        result.delegatedReview,
      )
      const userApproval = { actor: 'user', authorization: null, result: ref }
      expect(await c.review.approve(ref)).toMatchObject(userApproval)
      expect(await c.review.getResult(ref)).toMatchObject({
        approval: userApproval,
      })
      expect((await c.review.getResult(ref)).delegatedReview).toBeUndefined()
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await until(() => current().state.steps[dependent]?.status === 'waiting')
      expect(current().runs.filter((run) => run.stepId === held)).toHaveLength(
        1,
      )
      expect(calls.toSorted()).toEqual([held, independent].toSorted())
    } finally {
      fail.resolve()
      succeed.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'a fresh Assistant conversation keeps delegated spend and leaves the next gate to the user',
  async () => {
    const model = 'team/vendor/model'
    const paid = 'chip.chip'
    const deferred = 'verify.verify'
    const independent = 'independent.independent'
    const releaseDeferred = Promise.withResolvers<void>()
    const releaseIndependent = Promise.withResolvers<void>()
    const gateCalls: string[] = []
    const taskCalls: string[] = []
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const charge = (amount: number) => ({ amount, currency: 'USD' })
    const reported = (amount: number) => ({
      kind: 'reported',
      charge: charge(amount),
    })
    const t = await setup(
      "/bin/sh -c 'echo reviewed > report.md'",
      `    cwd: .
execution:
  max_parallel_worktrees: 3
  llm_budget: {amount: 2, currency: USD}
assistant:
  llm_budget: {amount: 1, currency: USD}
`,
      `${header}gate: auto
outputs:
  report:
    paths: [report.md]
tasks:
  - generate: {type: tool, tool: lint, write: [report]}
pass:
  - {kind: exists, artifact: report}
---
`,
      `${header}gate: auto
model: ${model}
inputs: [report]
tasks:
  - verify: {type: llm, output_format: text, read: [report]}
---
<!-- verify -->
Verify the approved report.
<!-- /verify -->
`,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (request.delegation) {
          gateCalls.push(request.delegation.stepId)
          if (request.delegation.stepId !== paid)
            throw Error('Unexpected gate dispatch.')
          return { text: approve, tokens: {}, charge: charge(1) }
        }
        const task = request.assignment.task_id
        taskCalls.push(task)
        if (task === 'verify') await releaseDeferred.promise
        else if (task === 'inspect') await releaseIndependent.promise
        else throw Error('Unexpected STEP dispatch.')
        return { text: 'Checked.', tokens: {}, charge: charge(0) }
      },
    )
    const { c, observer } = t
    try {
      const flowKey = { ...fixtureFlow, kind: 'flow' } as const
      const flowDoc = await c.workflow.getDefinition(flowKey)
      await c.workflow.createDefinition({
        key: { ...fixtureFlow, kind: 'step', id: 'independent' },
        content: `${header}gate: manual
model: ${model}
tasks:
  - inspect: {type: llm, output_format: text}
---
<!-- inspect -->
Perform an independent check.
<!-- /inspect -->
`,
      })
      await c.workflow.createDefinition({
        key: { ...fixtureFlow, kind: 'stage', id: 'independent' },
        content: `${header}steps: [independent]
---
<!-- SYSTEM PROMPT -->
Follow the task instructions and report your findings.
<!-- /SYSTEM PROMPT -->
`,
      })
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: flowDoc.revision,
        content: flowDoc.content.replace('\n---\n', '\n  - independent\n---\n'),
      })
      await t.trust()
      const original = await c.assistant.setModel(model)
      const executionId = await t.start()
      const current = () => t.state.executions.get(executionId)
      function runFor(stepId: StepInstanceId) {
        const taskRun = current().runs.find((run) => run.stepId === stepId)
        if (!taskRun) throw Error(`Missing run for ${stepId}.`)
        return taskRun
      }
      await until(
        () => taskCalls.includes('verify') && taskCalls.includes('inspect'),
      )
      const paidRun = runFor(paid)
      const paidRef = t.state.results.get(paidRun.id).result.ref
      expect((await observer.review.getResult(paidRef)).approval).toMatchObject(
        {
          actor: 'assistant',
          authorization: { kind: 'delegation', id: executionId },
        },
      )
      const accounting = observer.usage
      const assistantBudget = { owner: 'assistant' } as const
      const executionBudget = { owner: 'execution', executionId } as const
      const listUsage = (scope: 'session' | 'project') =>
        accounting.listCalls({ scope, executionId })
      const before = await listUsage('session')
      const paidCalls = before.items.filter(
        (call) => call.owner === 'assistant',
      )
      expect(paidCalls).toMatchObject([
        {
          executionId,
          sessionId: t.state.session.id,
          connectionId: 'team',
          modelId: 'vendor/model',
          cost: reported(1),
        },
      ])
      const spend = await accounting.getBudget(assistantBudget)
      expect(spend).toMatchObject({
        owner: 'assistant',
        limit: charge(1),
        spent: 1,
        held: true,
        incomplete: false,
      })
      const summary = await accounting.getSummary()
      const currencyTotals = [
        {
          ...charge(1),
          estimated: false,
          includesSubscriptionEstimate: false,
        },
      ]
      expect(summary.session.byCurrency).toEqual(currencyTotals)
      expect(summary.project.byCurrency).toEqual(currencyTotals)
      expect(await accounting.getBudget(executionBudget)).toMatchObject({
        owner: 'execution',
        executionId,
        spent: 0,
        held: false,
      })

      const next = await c.assistant.newSession()
      expect(next.id).not.toBe(original.id)
      expect(next.modelOverride).toBeNull()
      expect(await c.assistant.setModel(model)).toMatchObject({
        id: next.id,
        modelOverride: model,
      })
      expect(await listUsage('session')).toEqual(before)
      expect(await accounting.getSummary()).toEqual(summary)
      expect(await accounting.getBudget(assistantBudget)).toEqual(spend)

      const deferredRun = runFor(deferred)
      releaseDeferred.resolve()
      await until(() =>
        current().activities.some(
          (activity) =>
            activity.stepRunId === deferredRun.id &&
            activity.id.startsWith('delegation-') &&
            activity.message.includes('Assistant needs user review'),
        ),
      )
      const ref = t.state.results.get(deferredRun.id).result.ref
      const pending = await c.review.getResult(ref)
      expect(pending.approval).toBeNull()
      expect(pending.delegatedReview?.reason).toContain(
        'Assistant needs user review',
      )
      expect(gateCalls).toEqual([paid])

      releaseIndependent.resolve()
      await until(
        () => current().state.steps[independent]?.status === 'waiting',
      )
      const independentRun = runFor(independent)
      expect(t.state.tools.invocations(independentRun.id)).toMatchObject([
        { type: 'llm', status: 'completed' },
      ])
      expect(
        await observer.review.getResult({ stepRunId: independentRun.id }),
      ).toMatchObject({ gate: 'manual', approval: null })
      expect((await c.review.getResult(ref)).delegatedReview).toEqual(
        pending.delegatedReview,
      )
      expect(current().state.steps[deferred]?.status).toBe('waiting')

      const settled = await listUsage('session')
      expect(settled.items).toHaveLength(3)
      expect(
        settled.items.filter((call) => call.owner === 'assistant'),
      ).toEqual(paidCalls)
      for (const stepRun of [deferredRun, independentRun])
        expect(
          settled.items.find(
            (call) => call.owner === 'step' && call.stepRunId === stepRun.id,
          ),
        ).toMatchObject({
          owner: 'step',
          executionId,
          stepId: stepRun.stepId,
          sessionId: t.state.session.id,
          cost: reported(0),
        })
      expect((await listUsage('project')).items).toEqual(settled.items)
      const userApproval = { actor: 'user', authorization: null, result: ref }
      expect(await c.review.approve(ref)).toMatchObject(userApproval)
      await until(() => current().state.steps[deferred]?.status === 'completed')
      expect(current().state.steps[deferred]?.currentRunId).toBe(deferredRun.id)
      expect(await observer.review.getResult(ref)).toMatchObject({
        approval: userApproval,
      })
      expect(gateCalls).toEqual([paid])
      expect(taskCalls.toSorted()).toEqual(['inspect', 'verify'])
      expect(await listUsage('session')).toEqual(settled)
      expect(await accounting.getBudget(assistantBudget)).toEqual(spend)
      expect(await accounting.getBudget(executionBudget)).toMatchObject({
        owner: 'execution',
        executionId,
        spent: 0,
        held: false,
        incomplete: false,
      })
      const total = { byCurrency: currencyTotals, unknownCalls: 0 }
      expect(await accounting.getSummary()).toEqual({
        session: total,
        project: total,
      })
    } finally {
      releaseDeferred.resolve()
      releaseIndependent.resolve()
      await t.close()
    }
  },
  45000,
)

test('only a reconnect hold retries after explicit recovery, never quota or an operation failure', async () => {
  result('lint')
  result('dv')
  let recovered = false
  const { prompts, events } = start(
    async (prompt) => {
      if (recovered) return approve
      const action =
        JSON.parse(prompt).target.id === 'lint' ? 'reconnect' : 'retry'
      throw new Hold({
        requestId: 'r',
        model: 'test/model',
        connectionId: 'test',
        action,
        reason: 'private failure',
      })
    },
    {
      approve: async () => {
        throw new ApiError('UNAVAILABLE', 'operation failed')
      },
    },
  )
  await settle()
  expect(worker.problems()).toHaveLength(1)
  recovered = true
  worker.retryFailed()
  await settle()
  worker.retryFailed()
  await settle()
  expect(worker.problems()).toEqual([])
  expect(prompts).toHaveLength(3)
  expect(events).toEqual([])
})

test('explicit recovery alone cannot start a new gate decision', async () => {
  const { prompts } = start(async () => approve)
  result('lint')
  worker.retryFailed()
  await settle()
  expect(prompts).toHaveLength(0)
  worker.scan()
  await settle()
  expect(prompts).toHaveLength(1)
})

test('a revoked grant cancels a response even without an intervening scan', async () => {
  result('dv')
  const { events } = start(async () => {
    const record = state.executions.get('exec')
    record.state.delegation = []
    state.executions.save(record)
    return approve
  })
  await settle()
  expect(events).toEqual([])
  expect(state.results.get('dv').result.approval).toBeNull()
})

test('close aborts ongoing model work and does not submit a late reply', async () => {
  result('lint')
  const { events } = start(async (_prompt, _execution, signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    )
    return approve
  })
  await settle()
  await worker.close()
  expect(events).toEqual([])
  expect(state.results.get('lint').result.approval).toBeNull()
})
