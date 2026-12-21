import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowLoop, authorizeLoop } from '../../src/server/engine/loop-limit'
import { ProjectState } from '../../src/server/persistence/project-state'
import { submitAnswer } from '../../src/server/tickets/questions'
import { initializeProject } from '../../src/server/workspace/project'

const flow = { id: 'test', source: { kind: 'project' as const } }
const context = { stepRunId: 'run', workId: 'work', revision: 'base' }

function seedExecution(state: ProjectState, root: string, now: string) {
  const scope = { type: 'all' as const }
  const stepId = 'rtl.lint'
  const grant = {
    stepId,
    gate: 'manual',
    approval: false,
    questions: false,
  } as const
  state.executions.start({
    flow: {
      key: flow,
      displayName: 'Test',
      stages: [],
      dependencies: [],
      artifacts: [],
    },
    target: { branch: 'main', commit: context.revision },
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
        id: 'execution',
        flow,
        scope,
        mode: 'default',
        status: 'waiting',
        startedAt: now,
        finishedAt: null,
        progress: {
          total: 1,
          waiting: 1,
          completed: 0,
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
          status: 'waiting',
          freshness: 'missing',
          currentRunId: context.stepRunId,
          reused: false,
        },
      },
      delegation: [grant],
    },
    runs: [
      {
        id: context.stepRunId,
        executionId: 'execution',
        stepId,
        workId: context.workId,
        revision: context.revision,
        worktree: root,
        status: 'waiting',
        freshness: 'missing',
        startedAt: now,
        finishedAt: null,
      },
    ],
  })
}

test('explicit approval survives restart and grants only the requested return', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-loop-'))
  let state: ProjectState | undefined
  try {
    await initializeProject(root)
    state = ProjectState.open(root)
    seedExecution(state, root, new Date().toISOString())
    const run = state.executions.run(context.stepRunId)
    expect(allowLoop(state, run, 2, 2)).toBe(true)
    expect(state.tickets.all()).toHaveLength(0)
    expect(allowLoop(state, run, 3, 2)).toBe(false)
    expect(allowLoop(state, run, 3, 2)).toBe(false)
    const threads = state.tickets.all()
    expect(threads).toHaveLength(1)
    const thread = threads[0]
    const question = thread?.questions[0]
    if (!thread || !question) throw Error('Missing authorization question')
    expect(thread.ticket).toMatchObject({
      blocking: true,
      needsUserReply: true,
      openQuestions: [question.id],
      context,
    })
    expect(question.defaultOption).toBeUndefined()
    expect(thread.messages[0]?.questionId).toBe(question.id)
    const content = 'Authorize one more return'
    expect(
      authorizeLoop(thread, { ...question, id: 'follow-up' }, content),
    ).toBe(false)
    const target = {
      questionId: question.id,
      workId: run.workId,
      revision: run.revision,
    }
    const current = state
    expect(() =>
      submitAnswer(current, {
        questions: [target],
        content: 'Continue indefinitely',
      }),
    ).toThrow()
    expect(allowLoop(state, run, 3, 2)).toBe(false)
    const answer = submitAnswer(state, { questions: [target], content })
    expect(answer.targets[0]?.application).toBe('not_required')
    expect(state.tickets.question(question.id).ticket).toMatchObject({
      status: 'done',
      blocking: false,
      needsUserReply: false,
      openQuestions: [],
    })
    state.close()
    state = undefined
    state = ProjectState.open(root)
    expect(allowLoop(state, run, 3, 2)).toBe(true)
    expect(allowLoop(state, run, 4, 2)).toBe(false)
    expect(allowLoop(state, run, 3, 2)).toBe(true)
    expect(state.tickets.all()).toHaveLength(2)
  } finally {
    state?.close()
    await rm(root, { recursive: true, force: true })
  }
})
