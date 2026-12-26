import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionPreview, StepRun } from '../../src/api/execution'
import { connectProject } from '../../src/api/transport/project-client'
import { workflow } from '../../src/server/definitions/workflow'
import { delegation, forkReaders } from '../../src/server/engine/plan'
import { executionPreviews } from '../../src/server/engine/previews'
import { scheduler } from '../../src/server/engine/scheduler'
import { selectTickets } from '../../src/server/engine/step-queue'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { askDuringTask, submitAnswer } from '../../src/server/tickets/questions'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { restoreUserHome } from '../fixtures/home'
import { setup as runtimeSetup } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const source = { kind: 'project' as const }
const flow = { source, id: 'chip' }

test('fork eligibility preserves gates, spare capacity and fan-in', () => {
  const producer = 'rtl.generate'
  const dv = 'dv.check'
  const lint = 'lint.check'
  const fanIn = 'extra.check'
  const prerequisite = 'setup.input'
  const graph = {
    key: flow,
    stages: [],
    dependencies: [
      { from: producer, to: dv, reason: 'artifact', artifactId: 'rtl' },
      { from: producer, to: lint, reason: 'artifact', artifactId: 'rtl' },
      { from: producer, to: lint, reason: 'run_after' },
      { from: producer, to: fanIn, reason: 'artifact', artifactId: 'rtl' },
      { from: prerequisite, to: fanIn, reason: 'run_after' },
    ],
  } as const
  const plan: ExecutionPreview = {
    id: 'fork',
    flow,
    mode: 'default',
    scope: { type: 'all' },
    force: false,
    blockers: [],
    steps: ([producer, fanIn, dv, lint, prerequisite] as const).map((id) =>
      delegation(id, 'manual', id === prerequisite ? 'reuse' : 'run'),
    ),
  }
  const select = (
    slots: number,
    producerStatus: 'waiting' | 'failed',
    eligible?: Parameters<typeof forkReaders>[5],
  ) =>
    forkReaders(
      { ...graph, stages: [], dependencies: [...graph.dependencies] },
      plan,
      new Map([[producer, producerStatus]]),
      producer,
      slots,
      eligible,
    )
  expect(select(2, 'waiting')).toEqual([dv, lint])
  expect(select(1, 'waiting')).toEqual([])
  expect(select(2, 'failed')).toEqual([])
  expect(select(2, 'waiting', (id) => id !== dv)).toEqual([])
})

async function setup(fork = false) {
  const root = mkdtempSync(join(tmpdir(), 'q3-scheduler-'))
  const project = await initializeProject(root)
  const home = join(root, 'user')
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
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'base')
  const definitions = workflow(root, home)
  const header = '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
  const step = await definitions.createDefinition({
    key: { kind: 'step', source, id: 'lint' },
    content: fork
      ? `${header}outputs: {report: {paths: [report.md]}}
tasks:
  - generate: {type: tool, tool: lint, write: [report]}
---
`
      : await definitions.getDefinitionTemplate('step'),
  })
  if (fork)
    await definitions.createDefinition({
      key: { kind: 'step', source, id: 'reader' },
      content: `${header}inputs: [report]
tasks:
  - inspect: {type: tool, tool: lint, read: [report]}
---
`,
    })
  for (const id of ['first', 'second', 'third'])
    await definitions.createDefinition({
      key: { kind: 'stage', source, id },
      content:
        fork && id !== 'first'
          ? `${header}steps: [{reader: {as: lint}}]\n---\n`
          : await definitions.getDefinitionTemplate('stage'),
    })
  const content = `${header}stages: [first, second, third]\n---\n`
  await definitions.createDefinition({
    key: { ...flow, kind: 'flow' },
    content,
  })
  return {
    root,
    home,
    definitions,
    project,
    step,
    git,
    cleanup: () => rmSync(root, { force: true, recursive: true }),
  }
}
async function until(predicate: () => boolean) {
  for (let n = 0; n < 400; n++) {
    if (predicate()) return
    await Bun.sleep(25)
  }
  throw Error('Scheduler did not reach expected state.')
}
linux(
  'reserve before dispatch, respect capacity, recover without automatic replay and retain run identities',
  async () => {
    const { root, home, definitions, cleanup } = await setup()
    let state = ProjectState.open(root)
    let config = settings(root, home, state)
    let plans = executionPreviews(root, definitions, config)
    const started = new Set<string>()
    let engine = scheduler(
      root,
      state.executions,
      plans,
      definitions,
      config,
      () => {},
      async (run, _, signal) => {
        const persisted = state.executions.run(run.id)
        if (
          persisted.status === 'running' &&
          existsSync(join(run.worktree, '.git'))
        )
          started.add(run.id)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        return { status: 'completed' }
      },
    )
    try {
      const plan = await plans.preview({ flow, mode: 'unattended' }, true)
      expect(plan.steps.length).toBe(3)
      const { executionId } = await engine.execute(plan.id, () => true)
      await until(() => started.size === 2)
      const before = state.executions.get(executionId)
      expect(before.state.execution.progress).toMatchObject({
        running: 2,
        pending: 1,
      })
      expect(new Set(before.runs.map((r) => r.worktree)).size).toBe(2)
      await engine.close()
      state.close()
      state = ProjectState.open(root)
      config = settings(root, home, state)
      plans = executionPreviews(root, definitions, config)
      const resumed = new Set<string>()
      engine = scheduler(
        root,
        state.executions,
        plans,
        definitions,
        config,
        () => {},
        async (run) => {
          resumed.add(run.id)
          return { status: 'completed' }
        },
      )
      expect(state.executions.get(executionId).state.execution.status).toBe(
        'paused',
      )
      expect(resumed.size).toBe(0)
      await engine.resume(executionId)
      await until(
        () =>
          state.executions.get(executionId).state.execution.status ===
          'completed',
      )
      expect(resumed.size).toBe(3)
      for (const id of started) expect(resumed.has(id)).toBe(true)
      expect(
        state.executions.get(executionId).state.execution.progress.completed,
      ).toBe(3)
    } finally {
      await engine.close()
      state.close()
      cleanup()
    }
  },
  45000,
)

linux(
  'selective dispatch waits for approved publication and excludes unchecked work after resume',
  async () => {
    const t = await runtimeSetup(
      "/bin/sh -c 'test -f report.md || printf report > report.md'",
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {report: {paths: [report.md]}}
tasks:
  - build: {type: tool, tool: lint, write: [report]}
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: Consumer
inputs: [report]
tasks:
  - read: {type: tool, tool: lint, read: [report]}
---
`,
    )
    try {
      const definitions = workflow(t.root, join(t.root, 'user'))
      const stage = await definitions.getDefinition({
        kind: 'stage',
        source,
        id: 'verify',
      })
      await definitions.createDefinition({
        key: { kind: 'stage', source, id: 'omit' },
        content: stage.content,
      })
      const definition = await definitions.getDefinition({
        ...flow,
        kind: 'flow',
      })
      writeFileSync(
        definition.path,
        definition.content.replace('\n---\n', '\n  - omit\n---\n'),
      )
      await t.trust()
      const producer = 'chip.chip'
      const consumer = 'verify.verify'
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: [consumer, producer] },
        force: true,
      })
      expect(plan.selection?.[1]?.artifacts[0]).toMatchObject({
        status: 'pending',
        producer,
      })
      expect(plan.selection?.[2]).toMatchObject({
        stepId: 'omit.verify',
        action: 'skipped',
      })
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('Producer was not reserved.')
      expect(run.stepId).toBe(producer)
      expect(current().state.steps[consumer]?.status).toBe('pending')
      await t.c.execution.pause(executionId)
      // Saved preferences are not authorization, including across Resume.
      await t.c.execution.saveSelection({ flow, stepIds: [] })
      await t.c.execution.resume(executionId)
      expect(current().runs.map(({ stepId }) => stepId)).toEqual([producer])
      await t.c.review.approve(t.state.results.get(run.id).result.ref)
      await until(() => current().state.steps[consumer]?.status === 'waiting')
      expect(current().runs.map(({ stepId }) => stepId)).toEqual([
        consumer,
        producer,
      ])
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'resume both persisted fork readers before parent publication',
  async () => {
    const { root, home, definitions, git, cleanup } = await setup(true)
    let state = ProjectState.open(root)
    const started: StepRun[] = []
    const start = () => {
      const config = settings(root, home, state)
      const plans = executionPreviews(root, definitions, config)
      const engine = scheduler(
        root,
        state.executions,
        plans,
        definitions,
        config,
        () => {},
        async (run, _, signal) => {
          if (run.stepId === 'first.lint')
            return { status: 'waiting' as const, reason: 'Awaiting approval.' }
          started.push(run)
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
          return { status: 'completed' as const }
        },
      )
      return { engine, plans }
    }
    const initial = start()
    let engine = initial.engine
    try {
      const plan = await initial.plans.preview(
        { flow, mode: 'unattended' },
        true,
      )
      const { executionId } = await engine.execute(plan.id, () => true)
      const current = () => state.executions.get(executionId)
      const [producer] = current().runs
      if (!producer) throw Error('Missing producer.')
      await engine.settled(producer.id)
      const record = current()
      expect(record.runs.map(({ stepId }) => stepId)).toEqual(['first.lint'])
      expect(record.state.steps['first.lint']?.status).toBe('waiting')
      const base = record.target.commit
      const revision = git(
        'commit-tree',
        `${base}^{tree}`,
        '-p',
        base,
        '-m',
        'fork',
      )
        .toString()
        .trim()
      git('update-ref', `refs/q3studio/comparisons/${revision}`, revision)
      // Provide the scheduler with the persisted cohort that approval creates.
      record.forks = {
        [producer.id]: {
          result: { stepRunId: producer.id, revision: 'fixture-approval' },
          workId: producer.workId,
          base,
          revision,
          children: { 'second.lint': null, 'third.lint': null },
        },
      }
      state.executions.save(record)
      engine.continueAfterApproval(executionId)
      await until(() => started.length === 2)
      const original = started.splice(0)
      const fork = current().forks?.[producer.id]
      for (const run of original)
        expect(fork?.children[run.stepId]).toEqual({
          runId: run.id,
          workId: run.workId,
          prepared: true,
        })
      await engine.pause(executionId)
      await engine.close()
      state.close()
      state = ProjectState.open(root)
      engine = start().engine
      expect(current().state.execution.status).toBe('paused')
      expect(started).toEqual([])
      await engine.resume(executionId)
      await until(() => started.length === 2)
      const identity = ({ id, workId, worktree, revision }: StepRun) => ({
        id,
        workId,
        worktree,
        revision,
      })
      expect(started.map(identity)).toEqual(
        expect.arrayContaining(original.map(identity)),
      )
      expect(current().runs).toHaveLength(3)
      expect(current().forks?.[producer.id]?.merged).toBeUndefined()
      expect(git('rev-parse', 'HEAD').toString().trim()).toBe(base)
      for (const run of started) {
        expect(run.revision).toBe(revision)
        expect(
          git('-C', run.worktree, 'rev-parse', 'HEAD').toString().trim(),
        ).toBe(revision)
      }
    } finally {
      await engine.close()
      state.close()
      cleanup()
    }
  },
  45000,
)

linux(
  'socket enforces execution ownership, history, stale settings, supersession and exact Pause and Exit',
  async () => {
    const { root, project, home, step, cleanup } = await setup()
    const old = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = home
    const state = ProjectState.open(root)
    const socket = join(root, 'test.sock')
    const server = serveProject(socket, project, state, () => {})
    const client = await connectProject(socket)
    const observer = await connectProject(socket)
    try {
      const api = client.execution
      const preview = async () => ({
        previewId: (await api.preview({ flow, mode: 'auto' })).id,
      })
      const one = await preview(),
        two = await preview()
      await expect(observer.execution.execute(one)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      const results = await Promise.all([api.execute(one), api.execute(two)])
      expect(results.map((r) => r.outcome).sort()).toEqual([
        'already_running',
        'started',
      ])
      const id = results[0].executionId
      expect(results[1].executionId).toBe(id)
      expect((await observer.getSnapshot()).execution?.execution.id).toBe(id)
      await until(
        () => state.executions.get(id).state.execution.status === 'blocked',
      )
      expect((await api.getState(id)).execution.progress.blocked).toBe(3)
      const first = await api.listStepRuns({ executionId: id, limit: 1 })
      expect(first.items.length).toBe(1)
      expect(first.nextCursor).toBeTruthy()
      expect(
        (await api.listStepRuns({ executionId: id, cursor: first.nextCursor }))
          .items.length,
      ).toBe(2)
      const run = first.items[0]
      if (!run) throw Error('No run.')
      expect(await api.getStepRun(run.id)).toEqual(run)
      expect((await api.getResolvedFlow(id)).stages.length).toBe(3)
      expect(
        (await api.listActivities({ executionId: id })).items.length,
      ).toBeGreaterThan(3)
      await expect(observer.execution.pause(id)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await api.pause(id)
      await client.workflow.saveDefinition({
        key: { ...step.key, source },
        revision: step.revision,
        content: step.content.replace(
          'description: New step',
          'description: Updated description',
        ),
      })
      expect((await api.getState(id)).execution.status).toBe('paused')
      await api.resume(id)
      await api.pause(id)
      expect((await api.listStepRuns({ executionId: id })).items.length).toBe(3)
      const oldPreview = await preview()
      const user = await client.settings.get('session')
      const change = {
        layer: 'session' as const,
        revision: user.revision,
        edits: [
          {
            op: 'set' as const,
            path: ['execution', 'max_parallel_worktrees'] as [
              'execution',
              'max_parallel_worktrees',
            ],
            value: 1,
          },
        ],
      }
      expect(
        (await client.settings.validate(change)).staleExecutions[0]
          ?.executionId,
      ).toBe(id)
      await client.settings.apply(change)
      expect((await api.getState(id)).execution.status).toBe('stale')
      await expect(api.resume(id)).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(api.execute(oldPreview)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const stale = await api.getState(id)
      const second = (await api.execute(await preview())).executionId
      expect(await api.getState(id)).toMatchObject({
        execution: { status: 'superseded' },
        steps: stale.steps,
      })
      await api.pause(second)
      appendFileSync(step.path, '\n# Notes for human readers\n')
      expect((await api.getState(second)).execution.status).toBe('paused')
      await api.resume(second)
      await api.pause(second)
      writeFileSync(
        step.path,
        readFileSync(step.path, 'utf8').replace(
          'Draft the requested result.',
          'Draft the revised result.',
        ),
      )
      await expect(api.resume(second)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect((await api.getState(second)).execution.status).toBe('stale')
      const third = (await api.execute(await preview())).executionId
      expect(
        (await api.listExecutions({ flow })).items.map((e) => e.id),
      ).toEqual([third, second, id])
      const sessionId = client.project.session.id
      await expect(
        client.project.endSession({ sessionId, pauseExecutionId: id }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(
        client.project.endSession({ sessionId }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const [ending, competingResume] = await Promise.allSettled([
        client.project.endSession({ sessionId, pauseExecutionId: third }),
        api.resume(third),
      ])
      expect(ending.status).toBe('fulfilled')
      expect(competingResume.status).toBe('rejected')
      expect(state.executions.get(third).state.execution.status).toBe('paused')
    } finally {
      await Promise.allSettled([client.close(), observer.close()])
      await server.stop(true)
      state.close()
      restoreUserHome(old)
      cleanup()
    }
  },
  45000,
)

linux(
  'a failed run does not prevent unrelated work from finishing with one slot',
  async () => {
    const { root, home, definitions, cleanup } = await setup()
    const state = ProjectState.open(root)
    const config = settings(root, home, state)
    const plans = executionPreviews(root, definitions, config)
    const order: string[] = []
    const engine = scheduler(
      root,
      state.executions,
      plans,
      definitions,
      config,
      () => {},
      async (run) => {
        order.push(run.stepId)
        if (order.length === 1)
          return { status: 'failed', reason: 'Check failed.' }
        return { status: 'completed' }
      },
    )
    try {
      await config.apply({
        layer: 'session',
        revision: (await config.get('session')).revision,
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 1,
          },
        ],
      })
      const plan = await plans.preview({ flow }, true)
      const { executionId } = await engine.execute(plan.id, () => true)
      await until(
        () =>
          state.executions.get(executionId).state.execution.status === 'failed',
      )
      expect(order).toEqual(['first.lint', 'second.lint', 'third.lint'])
      expect(
        state.executions.get(executionId).state.execution.progress,
      ).toMatchObject({ failed: 1, completed: 2 })
    } finally {
      await engine.close()
      state.close()
      cleanup()
    }
  },
  45000,
)

linux(
  'step tickets take turns at a dispatch boundary and hold ordinary work across restart',
  async () => {
    const { root, home, definitions, cleanup } = await setup()
    let state = ProjectState.open(root)
    const plans = executionPreviews(
      root,
      definitions,
      settings(root, home, state),
    )
    const boundary = Promise.withResolvers<void>()
    const turns: string[] = []
    let owner: StepRun | undefined
    let active = 0
    let peak = 0
    function enter(turn: string) {
      turns.push(turn)
      peak = Math.max(peak, ++active)
    }
    const start = () =>
      scheduler(
        root,
        state.executions,
        plans,
        definitions,
        settings(root, home, state),
        () => {},
        async (run, _, signal) => {
          if (owner && run.stepId !== owner.stepId)
            return { status: 'completed' }
          enter(run.id)
          try {
            if (owner) return { status: 'completed' }
            owner = run
            signal.addEventListener('abort', () => boundary.resolve(), {
              once: true,
            })
            await boundary.promise
            return { status: 'yielded' }
          } finally {
            active--
          }
        },
        state,
        async (ticketId, signal) => {
          enter(ticketId)
          try {
            const thread = state.tickets.get(ticketId)
            engine.ticketsChanged()
            await Bun.sleep(0)
            if (signal.aborted) return
            const waiting =
              ticketId === 'first' && thread.ticket.status === 'open'
            thread.discussion = []
            thread.ticket.status = waiting ? 'in-progress' : 'resolved'
            thread.ticket.needsUserReply = waiting
            thread.ticket.queuedAt = null
            state.tickets.put(thread)
          } finally {
            active--
          }
        },
      )
    let engine = start()
    try {
      const plan = await plans.preview({ flow, mode: 'manual' }, true)
      const { executionId } = await engine.execute(plan.id, () => true)
      const record = () => state.executions.get(executionId)
      const current = () => record().state.execution
      await until(() => !!owner)
      const run = owner
      const sender = record().runs.find((r) => r.id !== run?.id)
      if (!run || !sender) throw Error('Missing reserved steps')
      const actor = { type: 'step', stepId: run.stepId } as const
      const requester = { type: 'step', stepId: sender.stepId } as const
      const context = {
        stepRunId: sender.id,
        workId: sender.workId,
        revision: sender.revision,
      }
      function enqueue(id: string) {
        const now = new Date().toISOString()
        state.tickets.put({
          ticket: {
            id,
            executionId,
            flow,
            context,
            requester,
            recipient: actor,
            title: id,
            description: id,
            status: 'open',
            blocking: false,
            evidence: [{ kind: 'step_ticket', id, revision: context.revision }],
            createdAt: now,
            updatedAt: now,
            queuedAt: now,
            needsUserReply: false,
            openQuestions: [],
            discussionTurns: 0,
            repairRounds: 0,
            escalation: null,
          },
          messages: [
            {
              id,
              ticketId: id,
              sender: requester,
              content: id,
              recipients: [actor],
              mentions: [],
              answers: [],
              createdAt: now,
              context,
            },
          ],
          questions: [],
          resolutions: [],
          discussion: [{ messageId: id, actor, context, status: 'pending' }],
        })
        engine.ticketsChanged()
      }
      enqueue('first')
      await until(() => current().progress.completed === 2)
      expect(turns).toEqual([run.id])
      boundary.resolve()
      await until(
        () =>
          state.tickets.get('first').ticket.needsUserReply &&
          !engine.background(),
      )
      expect(turns).toEqual([run.id, 'first'])
      enqueue('second')
      await until(
        () =>
          state.tickets.get('second').ticket.status === 'resolved' &&
          !engine.background(),
      )
      expect(turns).toEqual([run.id, 'first', 'second'])
      expect(current().progress.completed).toBe(2)
      await engine.pause(executionId)
      const first = state.tickets.get('first')
      first.ticket.needsUserReply = false
      first.ticket.queuedAt = new Date().toISOString()
      first.discussion = [
        { messageId: 'first', actor, context, status: 'pending' },
      ]
      state.tickets.put(first)
      engine.ticketsChanged()
      await engine.close()
      state.close()
      state = ProjectState.open(root)
      engine = start()
      engine.ticketsChanged()
      expect(current().status).toBe('paused')
      expect(engine.background()).toBe(false)
      expect(turns).toEqual([run.id, 'first', 'second'])
      await engine.resume(executionId)
      await until(() => current().status === 'completed')
      expect(state.tickets.get('first').ticket.status).toBe('resolved')
      expect(turns).toEqual([run.id, 'first', 'second', 'first', run.id])
      expect(peak).toBe(1)
    } finally {
      boundary.resolve()
      await engine.close()
      state.close()
      cleanup()
    }
  },
  45000,
)

linux(
  'a waiting question frees capacity and survives restart until explicit Resume',
  async () => {
    const { root, home, definitions, cleanup } = await setup()
    let state = ProjectState.open(root)
    const config = settings(root, home, state)
    const plans = executionPreviews(root, definitions, config)
    let owner = ''
    const calls: string[] = []
    const start = () =>
      scheduler(
        root,
        state.executions,
        plans,
        definitions,
        settings(root, home, state),
        () => {},
        async (run) => {
          calls.push(run.id)
          if (!owner) {
            owner = run.id
            const q = askDuringTask(state, run, 'invocation', {
              recipient: { type: 'user' },
              content: 'Reset?',
              blocking: true,
            })
            state.tools.putInvocation({
              id: 'invocation',
              type: 'llm',
              taskId: 'draft',
              declarationId: 'draft',
              stepRunId: run.id,
              startedAt: run.startedAt,
              finishedAt: null,
              status: 'waiting',
              toolCallIds: [],
              waitingQuestion: { ticketId: q.ticketId, questionId: q.id },
            })
            return { status: 'waiting', reason: 'Waiting for answer.' }
          }
          return { status: 'completed' }
        },
        state,
      )
    let engine = start()
    try {
      const plan = await plans.preview({ flow, mode: 'manual' }, true)
      const { executionId } = await engine.execute(plan.id, () => true)
      const current = () => state.executions.get(executionId).state.execution
      await until(
        () =>
          current().status === 'waiting' && current().progress.completed === 2,
      )
      expect(calls).toHaveLength(3)
      await engine.close()
      state.close()
      state = ProjectState.open(root)
      engine = start()
      expect(current().status).toBe('paused')
      const q = state.tickets.all()[0]?.questions[0]
      if (!q) throw Error('Missing question')
      submitAnswer(state, {
        content: 'Active low',
        questions: [
          {
            questionId: q.id,
            workId: q.context.workId,
            revision: q.context.revision,
          },
        ],
      })
      engine.answersChanged()
      expect(current().status).toBe('paused')
      expect(calls).toHaveLength(3)
      await engine.resume(executionId)
      await until(() => current().status === 'completed')
      expect(calls.slice(3)).toEqual([owner])
      expect(state.tickets.all()).toHaveLength(1)
    } finally {
      await engine.close()
      state.close()
      cleanup()
    }
  },
  45000,
)

test('repair writers hold only their own worktree while independent ticket turns continue', () => {
  const queue = ['repair', 'other', 'other', 'third'].map((workId, i) => ({
    id: String(i),
    stepId: `step${i}`,
    workId,
    actor: null,
    status: 'pending' as const,
  }))
  const first = selectTickets(queue, [], ['producer'], 4, ['repair'])
  expect(first.selected.map((p) => p.id)).toEqual(['1', '3'])
  expect(
    selectTickets(queue, first.selected, [], 4).selected.map((p) => p.id),
  ).toEqual(['0'])
  expect(
    selectTickets(queue.slice(2), [], [], 4).selected.map((p) => p.id),
  ).toEqual(['2', '3'])
})
