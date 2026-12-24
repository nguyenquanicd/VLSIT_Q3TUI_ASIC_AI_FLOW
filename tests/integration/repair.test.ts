import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import { capture, fingerprint } from '../../src/server/artifacts/evidence'
import { workflow } from '../../src/server/definitions/workflow'
import { delegation } from '../../src/server/engine/plan'
import { executionPreviews } from '../../src/server/engine/previews'
import { proposalAdmission } from '../../src/server/engine/repair-run'
import { scheduler } from '../../src/server/engine/scheduler'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StoredResult } from '../../src/server/persistence/result-store'
import type { Thread } from '../../src/server/persistence/ticket-store'
import { checkLimits, save } from '../../src/server/tickets/questions'
import {
  repairStep,
  repairs,
  stepProposal,
} from '../../src/server/tickets/repair'
import { tickets } from '../../src/server/tickets/service'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { prepareWorktree } from '../../src/server/workspace/worktrees'

const linux = test.skipIf(process.platform !== 'linux')
const producer = 'verify.producer',
  reporter = 'verify.check'
const key = { source: { kind: 'project' }, id: 'chip' } as const
const conflict = expect.objectContaining({ code: 'CONFLICT' })
const blocked = expect.objectContaining({ code: 'BLOCKED' })
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.()
})

async function setup(handback = false) {
  const root = mkdtempSync(join(tmpdir(), 'q3-repair-'))
  const home = join(root, 'home')
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = home
  cleanup.push(() => {
    if (previous === undefined) delete process.env.Q3STUDIO_HOME
    else process.env.Q3STUDIO_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  await initializeProject(root)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
      },
    ).trim()
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'base')
  const commit = git('rev-parse', 'HEAD')
  const defs = workflow(root, home)
  for (const [kind, id, body] of [
    ['step', 'producer', 'gate: auto\noutputs:\n  rtl:\n    paths: [top.v]'],
    [
      'step',
      'check',
      'gate: unattended\ninputs: [rtl]\noutputs:\n  report:\n    paths: [report.md]',
    ],
    ['stage', 'verify', 'steps: [producer, check]'],
    ['flow', 'chip', 'stages: [verify]'],
  ] as const)
    await defs.createDefinition({
      key: { ...key, kind, id },
      content: `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n${body}\n---\n`,
    })
  await defs.selectFlow(key)
  const flow = defs.captureFlow(key).flow
  const state = ProjectState.open(root)
  cleanup.push(() => state.close())
  const config = settings(root, home, state)
  const engine = scheduler(
    root,
    state.executions,
    executionPreviews(root, defs, config),
    defs,
    config,
    () => {},
    undefined,
    state,
  )
  cleanup.push(() => engine.close())
  const record = await engine.manualRecord(flow, producer, {
    branch: 'main',
    commit,
  })
  const grant = delegation(reporter, 'unattended', 'run')
  record.preview.steps.push(grant)
  record.state.delegation.push(grant)
  record.state.steps[reporter] = {
    status: 'pending',
    currentRunId: null,
    freshness: 'missing',
    reused: false,
  }
  const executionId = record.state.execution.id
  const worktree = await prepareWorktree(root, 'work', commit)
  const stepId = handback ? reporter : producer
  const run: StepRun = {
    id: 'run',
    executionId,
    workId: 'work',
    worktree,
    stepId,
    revision: commit,
    status: 'waiting',
    startedAt: 'now',
    finishedAt: null,
    freshness: 'fresh',
  }
  record.runs.push(run)
  record.state.steps[stepId] = {
    status: 'waiting',
    currentRunId: run.id,
    freshness: 'fresh',
    reused: false,
  }
  record.state.execution.status = 'waiting'
  state.executions.start(record)
  writeFileSync(join(worktree, 'top.v'), 'module top; endmodule')
  writeFileSync(join(worktree, 'report.md'), 'pass')
  const rtl = flow.artifacts.find((a) => a.id === 'rtl')
  const artifactId = handback ? 'report' : 'rtl'
  const artifact = flow.artifacts.find((a) => a.id === artifactId)
  if (!artifact || !rtl) throw new Error('Missing artifact')
  const data = capture(root, worktree, artifact)
  const ref = { stepRunId: run.id, revision: 'r1' }
  const original: StoredResult = {
    flow: key,
    executionId,
    workId: run.workId,
    items: [],
    checks: [],
    evidence: [data],
    inputs: handback ? { rtl: fingerprint(worktree, rtl) } : {},
    approvable: true,
    result: {
      ref,
      stepId,
      gate: handback ? 'unattended' : 'auto',
      outputs: [{ flow: key, artifactId, revision: data.revision }],
      approval: null,
      canApprove: true,
      repairStarted: false,
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
    },
  }
  state.results.put(original)
  const context = { stepRunId: run.id, workId: run.workId, revision: commit }
  const ticketId = 'ticket'
  const thread: Thread = {
    messages: [],
    questions: [],
    resolutions: handback
      ? [
          {
            ticketId,
            answerIds: [],
            summary: 'Fix RTL',
            evidence: [],
            repair: {
              artifactId: 'rtl',
              assignedTo: producer,
              context,
              handback: true,
            },
            verification: null,
          },
        ]
      : [],
    ticket: {
      id: ticketId,
      context,
      flow: key,
      executionId,
      requester: handback
        ? { type: 'step', stepId: reporter }
        : { type: 'user' },
      recipient: { type: 'step', stepId: producer },
      status: 'in-progress',
      blocking: true,
      title: 'Fix RTL',
      description: 'Fix RTL',
      createdAt: 'now',
      updatedAt: 'now',
      queuedAt: null,
      escalation: null,
      discussionTurns: 0,
      repairRounds: 0,
      needsUserReply: false,
      openQuestions: [],
      evidence: [{ kind: 'result', id: run.id, revision: ref.revision }],
      feedback: handback
        ? undefined
        : {
            intent: 'discuss',
            target: {
              kind: 'output',
              artifactId,
              artifactRevision: data.revision,
              path: 'top.v',
            },
            decision: {
              ticketId,
              context,
              outcome: 'repair',
              reason: 'Fix RTL',
            },
          },
    },
  }
  const api = repairs(root, state, engine, defs)
  return {
    service: tickets(root, state),
    state,
    api,
    thread,
    run,
    original,
    flow,
    executionId,
    context,
    ticketId,
  }
}

linux(
  'active repair requires a downstream choice and consumes the preview once',
  async () => {
    const { state, api, thread, run, executionId, ticketId } = await setup()
    state.tickets.put(thread)
    const record = state.executions.get(executionId)
    record.runs.push({
      ...run,
      id: 'consumer',
      stepId: reporter,
      status: 'running',
      workId: 'consumer',
    })
    record.state.steps[reporter] = {
      status: 'running',
      currentRunId: 'consumer',
      freshness: 'missing',
      reused: false,
    }
    state.executions.save(record)
    const stale = await api.previewRepair(ticketId)
    const changed = state.executions.get(executionId)
    const downstream = changed.runs.find((entry) => entry.id === 'consumer')
    const current = changed.state.steps[reporter]
    if (!downstream || !current) throw Error('Missing downstream run')
    downstream.status = 'completed'
    current.status = 'completed'
    state.executions.save(changed)
    await expect(
      api.confirmRepair({ previewId: stale.id, affectedRuns: 'stop' }),
    ).rejects.toEqual(conflict)
    downstream.status = 'running'
    current.status = 'running'
    state.executions.save(changed)
    const preview = await api.previewRepair(ticketId)
    expect(preview.repair).toEqual({ kind: 'active', executionId })
    expect(preview.affectedRuns).toEqual([
      { stepId: reporter, stepRunId: 'consumer' },
    ])
    const previewId = preview.id
    await expect(api.confirmRepair({ previewId })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    const repair = await api.confirmRepair({
      previewId,
      affectedRuns: 'keep_running',
    })
    expect(state.tickets.get(ticketId).ticket.feedback?.repairRunId).toBe(
      repair.stepRunId,
    )
    expect(state.results.get(run.id).result.repairStarted).toBe(true)
    await expect(api.confirmRepair({ previewId })).rejects.toEqual(conflict)
  },
)

linux(
  'step and log feedback require a decision and route to the reviewed step',
  async () => {
    const { state, api, service, context, executionId, run } = await setup()
    state.tools.putInvocation({
      id: 'inv',
      toolCallIds: [],
      stepRunId: run.id,
      taskId: 'test',
      declarationId: null,
      type: 'tool',
      status: 'completed',
      startedAt: 'now',
      finishedAt: 'now',
    })
    for (const target of [
      { kind: 'step' },
      { kind: 'log', invocationId: 'inv' },
    ] as const) {
      const ticket = await service.createFeedback({
        context,
        target,
        intent: 'request_changes',
        content: 'Revise',
      })
      await expect(api.previewRepair(ticket.id)).rejects.toEqual(blocked)
      await service.decideFeedback({
        ticketId: ticket.id,
        context,
        outcome: 'repair',
        reason: 'Agreed',
      })
      expect((await api.previewRepair(ticket.id)).repair).toEqual({
        kind: 'active',
        executionId,
      })
    }
  },
)

linux('changed output cannot be dispatched', async () => {
  const { api, state, run, ticketId, thread } = await setup()
  state.tickets.put(thread)
  const { id } = await api.previewRepair(ticketId)
  writeFileSync(join(run.worktree, 'top.v'), 'changed')
  await expect(api.confirmRepair({ previewId: id })).rejects.toEqual(conflict)
  writeFileSync(join(run.worktree, 'top.v'), 'module top; endmodule')
  await expect(api.confirmRepair({ previewId: id })).rejects.toEqual(conflict)
  expect(state.results.get(run.id).result.repairStarted).toBe(false)
})

linux(
  'another checkout cannot take a pending or unproven repair turn',
  async () => {
    const { state, executionId, run, original, thread } = await setup(true)
    const record = state.executions.get(executionId)
    const step = record.state.steps[producer]
    if (!step) throw Error('Missing producer.')
    const proposal: NonNullable<typeof thread.ticket.proposal> = {
      artifactId: 'rtl',
      recipient: producer,
      reason: 'Fix RTL',
      change: 'Correct output',
      mode: 'auto',
      revision: original.inputs.rtl ?? '',
    }
    thread.ticket.proposal = proposal
    const old: StepRun = {
      ...run,
      id: 'old-repair',
      stepId: producer,
      status: 'pending',
    }
    record.runs.push(old)
    step.currentRunId = old.id
    step.status = 'pending'
    record.repairs = {
      [old.id]: {
        ticketId: 'foreign',
        original: original.result.ref,
        proposal: { ...proposal, runId: old.id },
        verifier: run.id,
        stopped: [],
        kept: [],
      },
    }
    const other = { ...run, id: 'other-reporter', workId: 'other-work' }
    expect(proposalAdmission(state, record, thread, other)).toBeUndefined()
    step.status = old.status = 'waiting'
    expect(proposalAdmission(state, record, thread, other)).toBeUndefined()
    expect(proposalAdmission(state, record, thread, run)).toBeUndefined()
  },
)

linux(
  'handback requires both grants in active and new executions',
  async () => {
    const { api, state, executionId, ticketId, thread } = await setup(true)
    state.tickets.put(thread)
    const initial = await api.previewRepair(ticketId)
    expect(initial.repair).toEqual({
      kind: 'active',
      executionId,
    })
    const record = state.executions.get(executionId)
    record.state.delegation = record.state.delegation.filter(
      (g) => g.stepId !== reporter,
    )
    state.executions.save(record)
    await expect(api.confirmRepair({ previewId: initial.id })).rejects.toEqual(
      conflict,
    )
    const preview = await api.previewRepair(ticketId)
    expect(preview.repair.kind).toBe('blocked')
    await expect(api.confirmRepair({ previewId: preview.id })).rejects.toEqual(
      blocked,
    )
    record.state.execution.status = 'completed'
    state.executions.save(record)
    const next = await api.previewRepair(ticketId)
    expect(next.repair).toMatchObject({
      kind: 'new',
      delegation: [
        { stepId: producer, gate: 'auto' },
        { stepId: reporter, gate: 'unattended' },
      ],
    })
    const launched = await api.confirmRepair({ previewId: next.id })
    expect(launched.executionId).not.toBe(executionId)
    expect(state.executions.run(launched.stepRunId).stepId).toBe(producer)
  },
)

linux(
  'rejects mismatched handbacks, unauthorized routes, stale evidence and blocking questions',
  async () => {
    const { api, state, thread, flow, original, context } = await setup(true)
    expect(() =>
      repairStep({ ...flow, dependencies: [] }, thread.ticket, original),
    ).toThrow()
    for (const scenario of [
      'missing',
      'context',
      'artifact',
      'recipient',
      'passed',
      'question',
      'stale',
      'disabled',
    ]) {
      const copy = structuredClone(thread)
      const ticket = copy.ticket
      ticket.id = scenario
      const resolution = copy.resolutions[0]
      if (!resolution?.repair) throw new Error('Missing assignment')
      resolution.ticketId = scenario
      if (scenario === 'missing') copy.resolutions = []
      if (scenario === 'context')
        resolution.repair.context = { ...context, workId: 'other' }
      if (scenario === 'artifact') resolution.repair.artifactId = 'report'
      if (scenario === 'recipient') resolution.repair.assignedTo = reporter
      if (scenario === 'passed')
        resolution.verification = { context, outcome: 'passed', evidence: [] }
      if (scenario === 'disabled') resolution.repair.handback = false
      if (scenario === 'question')
        copy.questions.push({
          id: 'question',
          ticketId: scenario,
          messageId: 'message',
          context,
          asker: ticket.requester,
          recipient: ticket.recipient,
          content: 'Proceed?',
          blocking: true,
          status: 'open',
          evidence: [],
        })
      if (scenario === 'stale')
        ticket.evidence = [{ kind: 'result', id: 'run', revision: 'stale' }]
      state.tickets.put(copy)
      await expect(api.previewRepair(scenario)).rejects.toEqual(
        ['context', 'recipient', 'stale'].includes(scenario)
          ? conflict
          : blocked,
      )
    }
  },
)

linux(
  're-open targets the latest repair result on the same thread',
  async () => {
    const { api, state, thread, run, executionId, original, ticketId } =
      await setup()
    const record = state.executions.get(executionId)
    const next = { ...run, id: 'next' }
    record.runs.push(next)
    record.state.steps[producer] = {
      currentRunId: next.id,
      status: 'waiting',
      freshness: 'fresh',
      reused: false,
    }
    state.executions.save(record)
    const ref = { stepRunId: next.id, revision: 'r2' }
    state.results.startRepair(original.result.ref)
    state.results.put({
      ...original,
      result: { ...original.result, ref, originalResult: original.result.ref },
    })
    thread.ticket.status = 're-open'
    if (!thread.ticket.feedback) throw new Error('Missing feedback')
    thread.ticket.feedback.repairRunId = next.id
    const context = { ...ref, workId: next.workId }
    thread.resolutions.push({
      ticketId,
      summary: 'Try again',
      answerIds: [],
      evidence: [],
      repair: {
        assignedTo: producer,
        context,
        artifactId: 'rtl',
        handback: false,
      },
      verification: { context, outcome: 'failed', evidence: [] },
    })
    state.tickets.put(thread)
    expect((await api.previewRepair(ticketId)).result).toEqual(ref)
  },
)

test('step proposals require current cited inputs and a delegated upstream producer', async () => {
  const { state, executionId, thread, original, run } = await setup(true)
  const record = state.executions.get(executionId)
  const revision = original.inputs.rtl
  if (!revision) throw Error('Expected a recorded RTL input')
  record.inputs = { run: { rtl: revision } }
  const ticket = thread.ticket
  ticket.evidence = [
    { kind: 'step_ticket', id: 'task', revision: run.revision },
  ]
  const propose = () =>
    stepProposal(state.root, record, ticket, {
      recipient: producer,
      artifact: 'rtl',
      reason: 'Incorrect polarity',
      change: 'Invert reset',
    })
  expect(propose).toThrow()
  ticket.evidence.push({ kind: 'artifact', id: 'rtl', revision })
  expect(propose()).toMatchObject({
    mode: 'auto',
    revision,
    recipient: producer,
  })
  const edges = record.flow.dependencies
  record.flow.dependencies = []
  expect(propose).toThrow()
  record.flow.dependencies = edges
  ticket.repairRounds = 99
  expect(propose).toThrow()
  ticket.repairRounds = 0
  writeFileSync(join(run.worktree, 'top.v'), 'stale')
  expect(propose).toThrow()
})

linux(
  'a reopened repair keeps one escalation with the failed revision at either limit',
  async () => {
    const { state, thread, original } = await setup(true)
    const context = {
      ...thread.ticket.context,
      revision: original.result.ref.revision,
    }
    for (const limit of ['discussionTurns', 'repairRounds'] as const) {
      const copy = structuredClone(thread)
      const { ticket } = copy
      ticket.id = limit
      ticket.status = 're-open'
      ticket[limit] = 99
      copy.resolutions = []
      checkLimits(state, copy, context)
      save(state, copy)
      const again = state.tickets.get(limit)
      checkLimits(state, again, context)
      save(state, again)
      expect(again.questions).toHaveLength(1)
      expect(again.questions[0]).toMatchObject({
        context,
        recipient: { type: 'user' },
        blocking: true,
        evidence: ticket.evidence,
      })
      expect(again.ticket.escalation?.questionId).toBe(again.questions[0]?.id)
      expect(again.discussion?.length ?? 0).toBe(0)
    }
  },
)
