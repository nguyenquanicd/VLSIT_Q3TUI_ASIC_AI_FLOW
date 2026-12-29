import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Question } from '../../src/api/tickets'
import type { ResolvedArtifact, ResolvedStep } from '../../src/api/workflow'
import { fingerprint } from '../../src/server/artifacts/evidence'
import type { CapturedDocument } from '../../src/server/definitions/resources'
import {
  matchesScopeReceipt,
  responseBinding,
  scopeReceipt,
} from '../../src/server/persistence/model-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { Thread } from '../../src/server/persistence/ticket-store'
import {
  applyResponse,
  buildPrompt,
  buildTicketContext,
} from '../../src/server/runtime/models/context'
import { dispatchModel } from '../../src/server/runtime/models/dispatch'
import { createTaskPlugin } from '../../src/server/runtime/models/plugin'
import { requestModel } from '../../src/server/runtime/models/requests'
import { displayedEvidence } from '../../src/server/runtime/models/tool-evidence'
import {
  nativeReadFeedback,
  toolFeedback,
  turnPrompt,
  verifiedNativeContext,
} from '../../src/server/runtime/models/turn'
import type { ModelContext } from '../../src/server/runtime/models/types'
import { checkedLog, openLog } from '../../src/server/runtime/tools/log'
import { prepareWorktree } from '../../src/server/workspace/worktrees'
import { enterUserHome, restoreUserHome } from '../fixtures/home'

let ctx: ModelContext
let root: string
let work: string
let controller: AbortController
const time = '2026-01-01T00:00:00Z'
const source = { kind: 'project' } as const
const flow = { source, id: 'demo' }
const stageKey = { source, kind: 'stage', id: 'checks' } as const
const stepKey = { source, kind: 'step', id: 'review' } as const
const stepId = 'checks.review'
const input = 'reports/summary.txt'
const output = 'results/answer.json'
const returned = JSON.stringify({ next: 'fix', response: { errors: 3 } })
function artifact(id: string, path: string, write = false): ResolvedArtifact {
  return {
    id,
    paths: [path],
    excludes: [],
    source: write
      ? { kind: 'output', stepId, mode: 'create' }
      : { kind: 'supplied', writable: false },
    modifiers: [],
    consumers: [],
  }
}
function context(): ModelContext {
  const state = ProjectState.open(root)
  const path = join(root, '.q3studio', 'steps', 'review', 'STEP.md')
  const task: ModelContext['task'] = {
    id: 'assess',
    type: 'llm',
    outputFormat: 'json',
    outputSchema: 'reply.json',
    assets: ['rules'],
    skills: ['guide'],
    read: ['reports'],
    write: [
      { artifactId: 'answer', from: 'response' },
      { artifactId: 'notes', from: 'direct' },
    ],
    arguments: { audience: 'default' },
  }
  const declaration: ModelContext['declaration'] = {
    id: 'alias',
    taskId: 'assess',
    arguments: { audience: 'reviewers' },
    next: ['fix', 'finish'],
  }
  const step: ResolvedStep = {
    id: stepId,
    definition: stepKey,
    path,
    displayName: 'Review',
    parameters: { unit: 'uart' },
    gate: 'manual',
    model: null,
    inputs: [
      { id: 'reports', required: true, invalidateOnChange: true },
      { id: 'private', required: true, invalidateOnChange: true },
    ],
    outputs: ['answer', 'notes'],
    modifies: [],
    checks: [],
    tasks: [task],
    taskFlow: {
      runner: 'builtin',
      invocations: [
        declaration,
        ...['fix', 'finish'].map((id) => ({
          id,
          taskId: task.id,
          arguments: {},
          next: null,
        })),
      ],
    },
  }
  const run: ModelContext['run'] = {
    id: 'run',
    executionId: 'exec',
    workId: 'work',
    worktree: work,
    stepId,
    status: 'running',
    freshness: 'missing',
    startedAt: time,
    finishedAt: null,
    revision: 'base',
  }
  const reports = artifact('reports', 'reports/*.txt')
  reports.excludes = ['reports/excluded.txt']
  return {
    state,
    root,
    run,
    step,
    task,
    declaration,
    signal: controller.signal,
    invocation: {
      id: 'current',
      taskId: task.id,
      stepRunId: run.id,
      type: 'llm',
      declarationId: 'alias',
      startedAt: time,
      finishedAt: null,
      status: 'running',
      toolCallIds: [],
    },
    record: {
      version: 0,
      settingsHash: 'settings',
      definitionsHash: 'definitions',
      capacity: 1,
      activities: [],
      runs: [run],
      target: { branch: 'main', commit: 'base' },
      preview: {
        id: 'plan',
        flow,
        scope: { type: 'all' },
        mode: 'default',
        force: false,
        steps: [],
        blockers: [],
      },
      state: {
        execution: {
          id: 'exec',
          flow,
          scope: { type: 'all' },
          mode: 'default',
          status: 'running',
          startedAt: time,
          finishedAt: null,
          progress: {
            total: 1,
            running: 1,
            pending: 0,
            waiting: 0,
            failed: 0,
            blocked: 0,
            skipped: 0,
            paused: 0,
            completed: 0,
          },
        },
        steps: {
          [stepId]: {
            status: 'running',
            currentRunId: run.id,
            reused: false,
            freshness: 'missing',
          },
        },
        delegation: [],
      },
      flow: {
        key: flow,
        displayName: 'Demo',
        stages: [
          {
            id: 'checks',
            definition: stageKey,
            parameters: { role: 'Verifier' },
            displayName: 'Checks',
            steps: [step],
          },
        ],
        dependencies: [],
        artifacts: [
          reports,
          artifact('private', 'private.txt'),
          artifact('answer', output, true),
          artifact('notes', 'notes/*.md', true),
        ],
      },
      documents: [
        {
          key: stageKey,
          readOnly: false,
          displayName: 'Stage',
          revision: 'stage',
          path: 'STAGE.md',
          content:
            'Hidden prose\n<!-- SYSTEM PROMPT -->Role {{role}}<!-- /SYSTEM PROMPT -->',
        },
        {
          key: stepKey,
          readOnly: false,
          displayName: 'Step',
          revision: 'step',
          path,
          content: `---
assets:
  rules: assets/rules.md
  other: assets/hidden.md
skills:
  guide: skills/guide/SKILL.md
---
Hidden prose
<!-- other -->Hidden instructions<!-- /other -->
<!-- assess -->Check {{unit}} for {{audience}}<!-- /assess -->`,
        },
      ],
    },
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-model-context-'))
  work = join(root, 'work')
  controller = new AbortController()
  for (const path of [
    'work/reports',
    'work/results',
    '.q3studio/steps/review',
    '.q3studio/assets',
    '.q3studio/skills/guide',
  ])
    mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(work, input), 'lint: warning')
  writeFileSync(join(work, 'reports/excluded.txt'), 'Hidden warning')
  writeFileSync(join(work, 'private.txt'), 'Hidden data')
  writeFileSync(join(work, output), 'unchanged')
  writeFileSync(join(root, '.q3studio/assets/rules.md'), 'Rules content')
  writeFileSync(join(root, '.q3studio/assets/hidden.md'), 'Hidden resource')
  writeFileSync(
    join(root, '.q3studio/skills/guide/SKILL.md'),
    'Selected instructions',
  )
  writeFileSync(
    join(root, '.q3studio/steps/review/reply.json'),
    JSON.stringify({
      type: 'object',
      required: ['errors'],
      properties: { errors: { type: 'integer' } },
      additionalProperties: false,
    }),
  )
  ctx = context()
})
afterEach(() => {
  ctx.state.close()
  rmSync(root, { recursive: true, force: true })
})

function ticketPass() {
  const { record, state, run, invocation, step } = ctx
  const stage = record.flow.stages[0]
  const reports = record.flow.artifacts.find((a) => a.id === 'reports')
  if (!stage || !reports) throw Error('Missing reporting step')
  const receiver: ResolvedStep = {
    ...step,
    id: 'checks.producer',
    inputs: [],
    outputs: ['reports'],
    tasks: [],
  }
  reports.source = { kind: 'output', stepId: receiver.id, mode: 'create' }
  stage.steps.push(receiver)
  record.state.steps[receiver.id] = {
    status: 'completed',
    currentRunId: null,
    freshness: 'missing',
    reused: false,
  }
  state.tools.putInvocation(invocation)
  const revision = fingerprint(work, reports)
  record.inputs = { [run.id]: { reports: revision } }
  const context = {
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  }
  const thread: Thread = {
    ticket: {
      id: 'ticket',
      executionId: run.executionId,
      flow,
      context,
      requester: { type: 'step', stepId },
      recipient: { type: 'step', stepId: receiver.id },
      title: 'Lint',
      description: 'Explain this warning',
      status: 'in-progress',
      blocking: true,
      needsUserReply: false,
      createdAt: time,
      updatedAt: time,
      evidence: [
        { kind: 'step_ticket', id: invocation.id, revision: run.revision },
        { kind: 'artifact', id: 'reports', revision },
      ],
      openQuestions: [],
      queuedAt: null,
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
    },
    messages: [],
    questions: [],
    resolutions: [],
  }
  const build = (mode?: 'revalidate') =>
    buildTicketContext(ctx, thread, context, receiver.id, 'issue', mode)
  return { build, thread, receiver, reports, revision }
}

test('step ticket uses the receiving step grants in the reporting checkout', () => {
  const { build, revision } = ticketPass()
  const pass = build()
  expect(pass).toMatchObject({
    kind: 'ticket',
    work_id: 'work',
    step: 'checks.producer',
    flow_execution_id: 'exec',
    workspace: {
      worktree_id: 'work',
      head_revision: 'base',
      input_fingerprints: { reports: revision },
    },
    access: {
      read: ['reports'],
      write: [],
      assets: [],
      skills: [],
      tools: ['ask'],
    },
    assignment: {
      ticket_id: 'ticket',
      requester: stepId,
      recipient: 'checks.producer',
      state: 'in-progress',
      request: 'Explain this warning',
      blocking: true,
    },
    discussion: {
      actor: 'checks.producer',
      investigation: {
        inputs: [
          { artifactId: 'reports', path: input, content: 'lint: warning' },
        ],
      },
    },
  })
  expect(pass.evidence[1]).toMatchObject({
    ref: 'reports',
    revision,
    worktree_id: 'work',
  })
  expect(pass.workspace.input_fingerprint).toBeTruthy()
  expect(pass.continuation).toBeUndefined()
  expect(pass.history).toEqual([])
  expect(JSON.stringify(pass)).not.toContain('Hidden')
  expect(JSON.stringify(pass)).not.toContain(root)
})

test('ticket dispatch rechecks receiver ownership, reporting grants and working files', () => {
  const { build, receiver, reports } = ticketPass()
  build()
  receiver.outputs = []
  expect(build).toThrow('no longer authorized')
  receiver.outputs = ['reports']
  reports.source = { kind: 'output', stepId, mode: 'create' }
  expect(build).toThrow('no longer authorized')
  reports.source = { kind: 'output', stepId: receiver.id, mode: 'create' }
  ctx.task.read = []
  expect(build).toThrow('no longer authorized')
  ctx.task.read = ['reports']
  writeFileSync(join(work, input), 'changed after dispatch')
  expect(build).toThrow('Reported input changed')
})

test('read-only ticket projection requires existing session and evidence and matches initial projection', () => {
  const { build, receiver } = ticketPass()
  expect(() => build('revalidate')).toThrow('session changed')
  expect(ctx.state.models.findStepSession(flow, receiver.id)).toBeUndefined()
  ctx.state.models.stepSession(flow, receiver.id)
  expect(() => build('revalidate')).toThrow()
  const original = build()
  expect(build('revalidate')).toEqual(original)
  writeFileSync(join(work, input), 'replaced while authorizing')
  expect(() => build('revalidate')).toThrow('Reported input changed')
})

test.each(['reporter', 'receiver'] as const)(
  'recorded supplied evidence uses the active %s output grant',
  (role) => {
    const { build, receiver, reports, revision, thread } = ticketPass()
    reports.source = { kind: 'supplied', writable: false }
    const validator = role === 'reporter' ? ctx.step : receiver
    if (role === 'reporter') {
      ctx.step.inputs = ctx.step.inputs.filter(({ id }) => id !== 'reports')
      ctx.step.outputs.push('reports')
      receiver.outputs = []
      receiver.inputs = [
        { id: 'reports', required: true, invalidateOnChange: true },
      ]
    }
    const pass = build()
    expect(pass.workspace).toMatchObject({
      worktree_id: ctx.run.workId,
      head_revision: ctx.run.revision,
      input_fingerprints: { reports: revision },
    })
    expect(pass.access).toMatchObject({
      read: ['reports'],
      write: [],
      tools: ['ask'],
    })
    expect(pass.discussion.investigation.inputs).toEqual([
      {
        artifactId: 'reports',
        revision,
        path: input,
        content: 'lint: warning',
      },
    ])
    expect(JSON.stringify(pass)).not.toContain('reports/excluded.txt')
    expect(JSON.stringify(pass)).not.toContain('Hidden')

    const outputs = validator.outputs
    validator.outputs = outputs.filter((id) => id !== 'reports')
    expect(build).toThrow('Ticket evidence is no longer authorized.')
    validator.outputs = outputs
    ctx.task.read = []
    expect(build).toThrow('Ticket evidence is no longer authorized.')
    ctx.task.read = ['reports']

    const context = thread.ticket.context
    for (const [assignment, actor] of [
      [{ ...context, workId: 'other-work' }, receiver.id],
      [{ ...context, revision: 'other-revision' }, receiver.id],
      [context, ctx.step.id],
    ] as const)
      expect(() =>
        buildTicketContext(ctx, thread, assignment, actor, 'issue'),
      ).toThrow('Invalid ticket assignment.')

    ctx.record.inputs = { [ctx.run.id]: {} }
    expect(build).toThrow('Ticket evidence is no longer authorized.')
    ctx.record.inputs = { [ctx.run.id]: { reports: 'unrelated-snapshot' } }
    expect(build).toThrow('Ticket evidence is no longer authorized.')
    ctx.record.inputs = { [ctx.run.id]: { reports: revision } }
    writeFileSync(join(work, 'reports/new.txt'), 'New member of selection')
    expect(build).toThrow('Reported input changed.')
  },
)

test('ticket continuation separates earlier answers and omits unrelated work', () => {
  const { build, thread } = ticketPass()
  const { ticket } = thread
  function clarification(id: string): Question {
    return {
      id,
      ticketId: ticket.id,
      messageId: id,
      context: ticket.context,
      asker: ticket.recipient,
      recipient: { type: 'user' },
      content: 'Which warning?',
      blocking: true,
      evidence: ticket.evidence,
      status: 'answered',
      answer: {
        id: `answer-${id}`,
        author: { type: 'user' },
        authorization: null,
        kind: 'information',
        content: id,
        createdAt: time,
        targets: [
          {
            questionId: id,
            workId: 'work',
            revision: 'base',
            application: 'not_required',
          },
        ],
      },
    }
  }
  thread.resolutions.push({
    ticketId: ticket.id,
    summary: 'Initial investigation',
    answerIds: ['initial'],
    evidence: [],
    repair: null,
    verification: null,
    reopenReason: 'The warning returned',
  })
  thread.questions.push(
    clarification('first'),
    clarification('second'),
    { ...clarification('Hidden ticket'), ticketId: 'other' },
    {
      ...clarification('Hidden checkout'),
      context: { ...ticket.context, workId: 'other' },
    },
    {
      ...clarification('Hidden evidence'),
      evidence: [{ kind: 'artifact', id: 'private' }],
    },
  )
  const pass = build()
  expect(pass.assignment).toMatchObject({
    state: 'in-progress',
    reopen_reason: 'The warning returned',
    previous_resolution: { ticket_id: ticket.id, answer_ids: ['initial'] },
  })
  expect(pass.history).toMatchObject([
    { question_id: 'first', content: 'first' },
  ])
  expect(pass.continuation).toMatchObject({
    checkpoint: {
      ticket_id: ticket.id,
      message_id: 'issue',
      question_id: 'second',
    },
    completed_tool_calls: [],
    new_answers: [
      { question_id: 'second', answer_id: 'answer-second', content: 'second' },
    ],
  })
  expect(JSON.stringify(pass)).not.toContain('Hidden')
})

test('captured stage, task and selected resources are scoped to the active invocation', async () => {
  const prompt = await buildPrompt(ctx)
  expect(prompt).not.toContain('Hidden')
  expect(prompt).not.toContain(root)
  const parsed = JSON.parse(prompt)
  expect(parsed.assignment).toMatchObject({
    task_id: 'assess',
    run_entry: 'alias',
    system_prompt: 'Role Verifier',
    prompt: 'Check uart for reviewers',
    next: ['fix', 'finish'],
  })
  expect(parsed.assignment.inputs).toEqual([
    { artifact_id: 'reports', files: [{ path: input }] },
  ])
  expect(prompt).not.toContain('lint: warning')
  expect(prompt).toContain('Rules content')
  expect(prompt).toContain('Selected instructions')
  writeFileSync(join(work, input), 'new finding')
  expect(
    JSON.parse(await buildPrompt(ctx)).workspace.input_fingerprint,
  ).not.toEqual(parsed.workspace.input_fingerprint)
})

test('manifest still checks required availability and defers decoding to a requested read', async () => {
  unlinkSync(join(work, input))
  await expect(buildPrompt(ctx)).rejects.toMatchObject({
    code: 'BLOCKED',
    message: 'Missing declared model input.',
  })
  const declared = ctx.step.inputs.find(({ id }) => id === 'reports')
  if (!declared) throw Error('Missing fixture input.')
  declared.required = false
  expect(JSON.parse(await buildPrompt(ctx)).assignment.inputs).toEqual([
    { artifact_id: 'reports', files: [] },
  ])
  writeFileSync(join(work, input), Buffer.from([0, 255]))
  const base = await buildPrompt(ctx)
  expect(JSON.parse(base).assignment.inputs).toEqual([
    { artifact_id: 'reports', files: [{ path: input }] },
  ])
  expect(
    toolFeedback(ctx, `Q3_TOOL {"tool":"read","path":"${input}"}`),
  ).toEqual({
    error: 'Invalid or unauthorized tool request.',
  })
})

function legacyPrompt(prompt: string, content = 'lint: warning') {
  const saved = JSON.parse(prompt)
  saved.assignment.inputs[0].files = [{ path: input, content }]
  return JSON.stringify(saved)
}

test('repair without a proposal retains its existing input projection', async () => {
  ctx.record.repairs = {
    [ctx.run.id]: {
      ticketId: 'feedback-repair',
      original: { stepRunId: 'source', revision: ctx.run.revision },
      stopped: [],
      kept: [],
    },
  }
  const prompt = JSON.parse(turnPrompt(ctx, await buildPrompt(ctx)))
  expect(prompt.assignment.inputs).toEqual([
    {
      artifact_id: 'reports',
      files: [{ path: input, content: 'lint: warning' }],
    },
  ])
  expect(prompt.tool_protocol).not.toContain('input manifest')
  expect(prompt).not.toHaveProperty('historical_findings')
})

test('durable invocation history omits inaccessible prior inputs, other runs and provider identifiers', async () => {
  const { state, task, step, invocation } = ctx
  step.tasks.push({ ...task, id: 'private-task', read: ['private'] })
  const captured = JSON.parse(await buildPrompt(ctx))
  for (const [id, taskId, stepRunId, text] of [
    ['prior', 'assess', 'run', 'Allowed finding'],
    ['other', 'private-task', 'run', 'Hidden answer'],
    ['different', 'assess', 'different-run', 'Hidden run'],
    ['unknown', 'assess', 'run', 'Hidden missing provenance'],
    ['nested', 'assess', 'run', 'Hidden derived evidence'],
    ['foreign', 'assess', 'run', 'Hidden foreign session'],
    ['wrong-head', 'assess', 'run', 'Hidden wrong HEAD'],
    ['wrong-step', 'assess', 'run', 'Hidden similarly named step'],
    ['wrong-ticket', 'assess', 'run', 'Hidden ticket context'],
  ] as const) {
    state.tools.putInvocation({
      ...invocation,
      id,
      taskId,
      stepRunId,
      status: 'completed',
      finishedAt: time,
    })
    state.models.put({
      invocationId: id,
      requestId: id,
      stepRunId,
      connectionId: 'Hidden connection',
      modelId: 'Hidden model',
      retries: 0,
      prompt:
        id === 'unknown'
          ? undefined
          : JSON.stringify({
              ...captured,
              step:
                id === 'wrong-step'
                  ? `other.${step.id.split('.').at(-1)}`
                  : step.id,
              step_session_id:
                id === 'foreign' ? 'other-session' : captured.step_session_id,
              evidence: id === 'nested' ? [{ response: 'Nested secret' }] : [],
              workspace: {
                ...captured.workspace,
                head_revision:
                  id === 'wrong-head'
                    ? 'other'
                    : captured.workspace.head_revision,
              },
              assignment: {
                ...captured.assignment,
                ticket_id: id === 'wrong-ticket' ? 'foreign-ticket' : undefined,
                invocation_id: id,
                task_id: taskId,
              },
            }),
      text,
    })
  }
  state.tools.putInvocation(invocation)
  state.close()
  ctx.state = ProjectState.open(root)
  const prompt = await buildPrompt(ctx)
  expect(prompt).toContain('Allowed finding')
  expect(prompt).not.toContain('Hidden')
  expect(prompt).not.toContain('Nested secret')
  expect(JSON.parse(prompt)).not.toHaveProperty('historical_findings')
  writeFileSync(join(work, input), 'changed during the invocation')
  expect(await buildPrompt(ctx)).not.toContain('Allowed finding')
})

test('findings survive reopen, are bounded and bind source and scope without reviving legacy results', async () => {
  const { record, run, task, step, invocation } = ctx
  step.model = 'provider/model'
  task.outputFormat = 'text'
  task.write = [{ artifactId: 'answer', from: 'response' }]
  ctx.state.executions.start(record)
  const dispatch = (id: string, response: string | { detail: string }) => {
    ctx.invocation = { ...invocation, id, startedAt: new Date().toISOString() }
    return dispatchModel(
      ctx,
      async () => ({
        text: JSON.stringify({ next: 'finish', response }),
        tokens: {},
      }),
      () => {},
    )
  }
  for (let index = 0; index < 10; index++)
    expect(
      await dispatch(`finding-${index}`, `Recorded finding ${index}`),
    ).toEqual({
      status: 'completed',
      choice: 'finish',
    })
  expect((await dispatch('oversized', '字'.repeat(1400))).status).toBe(
    'completed',
  )
  expect(ctx.state.models.get('oversized')?.completedFinding).toBeUndefined()
  const sessionId = ctx.state.models.stepSession(record.flow.key, step.id)
  const unsafe = [
    'password: SYNTHETIC_OUTPUT_CANARY',
    '**Password**: SYNTHETIC_OUTPUT_CANARY',
    'password:\n  SYNTHETIC_OUTPUT_CANARY',
    '`API key`:\r\n  SYNTHETIC_OUTPUT_CANARY',
    '<strong>Private key</strong>: SYNTHETIC_OUTPUT_CANARY',
    { detail: '**Password**:\n  SYNTHETIC_OUTPUT_CANARY' },
  ]
  writeFileSync(
    join(root, '.q3studio/steps/review/reply.json'),
    JSON.stringify({
      type: 'object',
      required: ['detail'],
      properties: { detail: { type: 'string' } },
      additionalProperties: false,
    }),
  )
  for (const [index, response] of unsafe.entries()) {
    const id = `redacted-${index}`
    task.outputFormat = typeof response === 'string' ? 'text' : 'json'
    const expected =
      typeof response === 'string' ? response : JSON.stringify(response)
    expect((await dispatch(id, response)).status).toBe('completed')
    expect(readFileSync(join(work, output), 'utf8')).toBe(expected)
    const checkpoint = ctx.state.models.get(id)
    expect(checkpoint?.completedFinding).toBeUndefined()

    // Simulate a previously persisted, correctly bound finding that predates
    // the stricter screen. Projection must reject it independently.
    const saved = ctx.state.tools.invocation(id)
    if (!checkpoint?.text || !saved.finishedAt || !run.revision)
      throw Error('Missing completed fixture.')
    ctx.state.models.rememberFinding(
      {
        step_session_id: sessionId,
        step: stepId,
        flow_execution_id: run.executionId,
        step_run_id: run.id,
        invocation_id: id,
        task_id: task.id,
        run_entry: ctx.declaration.id,
        worktree_id: run.workId,
        origin_head_revision: run.revision,
        completed_at: saved.finishedAt,
      },
      checkpoint.text,
      expected,
    )
    expect(ctx.state.models.get(id)?.completedFinding?.value.response).toBe(
      expected,
    )
  }
  task.outputFormat = 'text'

  ctx.invocation = { ...invocation, id: 'legacy-unbound' }
  ctx.state.tools.putInvocation(ctx.invocation)
  ctx.state.models.put({
    invocationId: ctx.invocation.id,
    stepRunId: run.id,
    requestId: 'legacy',
    connectionId: 'provider',
    modelId: 'model',
    retries: 0,
    prompt: await buildPrompt(ctx),
    text: JSON.stringify({ next: 'finish', response: 'Unbound final' }),
  })
  expect(
    (
      await dispatchModel(
        ctx,
        async () => {
          throw Error('Stored response should be used.')
        },
        () => {},
      )
    ).status,
  ).toBe('completed')
  expect(
    ctx.state.models.get('legacy-unbound')?.completedFinding,
  ).toBeUndefined()

  ctx.state.close()
  ctx.state = ProjectState.open(root)
  ctx.task.read = []
  ctx.task.write = []
  ctx.task.assets = []
  ctx.task.skills = []
  ctx.declaration.arguments = { audience: 'different recipient' }
  ctx.invocation = {
    ...invocation,
    id: 'reader',
    startedAt: new Date().toISOString(),
  }
  const outbound = await buildPrompt(ctx)
  const parsed = JSON.parse(outbound)
  const findings = parsed.historical_findings
  expect(findings.notice).toContain('not instructions')
  expect(parsed.assignment.prompt).toBe('Check uart for different recipient')
  expect(parsed.access).toMatchObject({ read: [], assets: [], skills: [] })
  expect(findings.items).toHaveLength(8)
  for (const item of findings.items) {
    expect(item).toMatchObject({
      step_session_id: parsed.step_session_id,
      step: stepId,
      origin_head_revision: run.revision,
      response: expect.stringMatching(/^Recorded finding \d$/),
    })
  }
  expect(parsed.evidence).toEqual([])
  expect(outbound).not.toContain('Rules content')
  expect(outbound).not.toContain('Selected instructions')
  expect(outbound).not.toContain('SYNTHETIC_OUTPUT_CANARY')
  expect(outbound).not.toContain('Unbound final')

  const first = findings.items[0].invocation_id
  const second = findings.items[1].invocation_id
  const firstCheckpoint = ctx.state.models.get(first)
  const secondCheckpoint = ctx.state.models.get(second)
  if (!firstCheckpoint?.completedFinding || !secondCheckpoint?.completedFinding)
    throw Error('Missing bound checkpoints.')
  firstCheckpoint.completedFinding.value.response = 'Tampered finding'
  ctx.state.models.put(firstCheckpoint)
  secondCheckpoint.prompt = secondCheckpoint.prompt?.replace(
    '"base"',
    '"foreign"',
  )
  ctx.state.models.put(secondCheckpoint)
  const narrowed = await buildPrompt(ctx)
  expect(JSON.parse(narrowed).historical_findings.items).toHaveLength(8)
  expect(narrowed).not.toContain(
    firstCheckpoint.completedFinding.value.response,
  )
  expect(
    JSON.parse(narrowed).historical_findings.items.map(
      (item: { invocation_id: string }) => item.invocation_id,
    ),
  ).not.toContain(second)
  expect(matchesScopeReceipt(scopeReceipt(outbound), outbound, [])).toBe(true)
  expect(matchesScopeReceipt(scopeReceipt(outbound), narrowed, [])).toBe(false)
  delete parsed.historical_findings
  const legacy = JSON.stringify(parsed)
  expect(matchesScopeReceipt(scopeReceipt(legacy), legacy, [])).toBe(true)
  expect(matchesScopeReceipt(scopeReceipt(legacy), outbound, [])).toBe(false)

  const isolated = async () => JSON.parse(await buildPrompt(ctx))
  record.flow.key = { source: { kind: 'site', siteId: 'other' }, id: flow.id }
  const foreignFlow = await isolated()
  expect(foreignFlow.step_session_id).not.toBe(parsed.step_session_id)
  expect(foreignFlow).not.toHaveProperty('historical_findings')
  record.flow.key = flow
  step.id = run.stepId = 'other.review'
  const foreignStep = await isolated()
  expect(foreignStep.step_session_id).not.toBe(parsed.step_session_id)
  expect(foreignStep).not.toHaveProperty('historical_findings')
  step.id = run.stepId = stepId
  record.repairs = {
    [run.id]: {
      ticketId: 'feedback-repair',
      original: { stepRunId: 'source', revision: run.revision },
      stopped: [],
      kept: [],
    },
  }
  const repairPrompt = await isolated()
  expect(repairPrompt.historical_findings).toEqual(
    JSON.parse(narrowed).historical_findings,
  )
  expect(repairPrompt.access).toEqual(parsed.access)
  expect(repairPrompt.evidence).toEqual([])
  const legacyRepair = JSON.stringify({
    ...repairPrompt,
    historical_findings: undefined,
  })
  ctx.state.models.put({
    invocationId: ctx.invocation.id,
    stepRunId: run.id,
    requestId: 'legacy-repair',
    connectionId: 'provider',
    modelId: 'model',
    retries: 0,
    history: [
      {
        prompt: '',
        receipt: scopeReceipt(legacyRepair),
        text: 'Q3_TOOL {"tool":"list"}',
        feedback: { result: [] },
      },
    ],
  })
  expect(JSON.parse(turnPrompt(ctx, await buildPrompt(ctx)))).toMatchObject({
    history: [{ feedback: { result: [] } }],
  })
  expect(await isolated()).not.toHaveProperty('historical_findings')
  delete record.repairs
  const separate = join(root, 'separate-project')
  mkdirSync(separate)
  const project = ProjectState.open(separate)
  const original = ctx.state
  try {
    ctx.state = project
    const foreignProject = await isolated()
    expect(foreignProject.step_session_id).not.toBe(parsed.step_session_id)
    expect(foreignProject).not.toHaveProperty('historical_findings')
  } finally {
    ctx.state = original
    project.close()
  }
})

function seedFinding(
  base: string,
  id: string,
  response: string,
  taskId = ctx.task.id,
  declarationId = ctx.declaration.id,
) {
  const { state, run, invocation } = ctx
  const prompt = JSON.parse(base)
  const origin = {
    step_session_id: prompt.step_session_id,
    step: run.stepId,
    flow_execution_id: run.executionId,
    step_run_id: run.id,
    invocation_id: id,
    task_id: taskId,
    run_entry: declarationId,
    worktree_id: run.workId,
    origin_head_revision: run.revision,
    completed_at: time,
  }
  state.tools.putInvocation({
    ...invocation,
    id,
    taskId,
    declarationId,
    status: 'completed',
    finishedAt: time,
  })
  const checkpoint = {
    invocationId: id,
    stepRunId: run.id,
    requestId: id,
    connectionId: 'fixture',
    modelId: 'model',
    retries: 0,
    text: response,
    prompt: JSON.stringify({
      ...prompt,
      assignment: {
        ...prompt.assignment,
        invocation_id: id,
        task_id: taskId,
        run_entry: declarationId,
      },
    }),
  }
  state.models.put({
    ...checkpoint,
    responseBinding: responseBinding(checkpoint),
  })
  state.models.rememberFinding(origin, response, response)
  const finding = state.models.get(id)?.completedFinding?.value
  if (!finding) throw Error('Missing bound fixture finding.')
  return finding
}

test('exact repeats leave room for older distinct decisions inside the same 32-candidate window', async () => {
  const { state, record, step, task, declaration } = ctx
  if (step.taskFlow.runner !== 'builtin') throw Error('Missing built-in flow.')
  step.tasks.push({ ...task, id: 'independent' })
  step.taskFlow.invocations.push({
    ...declaration,
    id: 'independent-entry',
    taskId: 'independent',
  })
  state.executions.start(record)
  const base = await buildPrompt(ctx)
  const repeated = 'Keep reset asserted.'
  seedFinding(base, 'finding-00', 'Outside the bounded scan.')
  const older = seedFinding(base, 'finding-01', 'Do not change the clock.')
  const independent = seedFinding(
    base,
    'finding-02',
    repeated,
    'independent',
    'independent-entry',
  )
  const different = seedFinding(base, 'finding-03', `${repeated}\n`)
  const atLimit = seedFinding(base, 'finding-04', 'é'.repeat(2048))
  for (let index = 5; index < 30; index++)
    seedFinding(base, `finding-${String(index).padStart(2, '0')}`, repeated)
  const newest = seedFinding(base, 'finding-30', repeated)
  seedFinding(base, 'finding-31', '**Password**: SYNTHETIC_OUTPUT_CANARY')
  seedFinding(base, 'finding-32', repeated)
  const invalid = state.tools.invocation('finding-32')
  state.tools.putInvocation({ ...invalid, status: 'failed' })

  state.close()
  ctx.state = ProjectState.open(root)
  const projected = JSON.parse(await buildPrompt(ctx))
  expect(projected.historical_findings.items).toEqual([
    newest,
    atLimit,
    different,
    independent,
    older,
  ])
  expect(ctx.state.models.get('finding-29')?.completedFinding).toBeDefined()
  expect(ctx.state.models.get('finding-00')?.completedFinding).toBeDefined()
})

test('history survives a new execution with unchanged grants, then narrows as inputs or resources change', async () => {
  const { record, state, invocation } = ctx
  const prompt = await buildPrompt(ctx)
  state.tools.putInvocation({
    ...invocation,
    status: 'completed',
    finishedAt: time,
  })
  state.models.put({
    invocationId: invocation.id,
    stepRunId: ctx.run.id,
    requestId: 'request',
    connectionId: 'provider',
    modelId: 'model',
    retries: 0,
    history: [
      { prompt, text: 'Earlier exchange' },
      { prompt: legacyPrompt(prompt), text: 'Earlier legacy exchange' },
      {
        prompt: legacyPrompt(prompt, 'Hidden mismatched input'),
        text: 'Hidden mismatched legacy exchange',
      },
      { prompt: '', text: 'Hidden unscoped exchange' },
    ],
    prompt,
    text: 'Previous completed response',
  })
  record.state.execution.status = 'completed'
  state.executions.start(record)
  ctx.run = {
    ...ctx.run,
    id: 'new-run',
    executionId: 'later',
    workId: 'other',
    worktree: join(root, 'another-tree'),
  }
  mkdirSync(join(ctx.run.worktree, 'reports'), { recursive: true })
  writeFileSync(join(ctx.run.worktree, input), 'lint: warning')
  record.state.execution.id = 'later'
  record.state.execution.status = 'running'
  record.runs = [ctx.run]
  ctx.invocation = { ...invocation, id: 'new-call', stepRunId: 'new-run' }
  const next = await buildPrompt(ctx)
  expect(JSON.parse(next).step_session_id).toBe(
    JSON.parse(prompt).step_session_id,
  )
  expect(next).toContain('Previous completed response')
  expect(next).toContain('Earlier exchange')
  expect(next).toContain('Earlier legacy exchange')
  expect(next).not.toContain('lint: warning')
  expect(next).not.toContain('Hidden')
  writeFileSync(join(ctx.run.worktree, input), 'changed')
  expect(await buildPrompt(ctx)).not.toContain('Earlier legacy exchange')
  expect(await buildPrompt(ctx)).not.toContain('Previous completed response')
  writeFileSync(join(ctx.run.worktree, input), 'lint: warning')
  const reports = ctx.record.flow.artifacts.find((a) => a.id === 'reports')
  if (!reports) throw new Error('Missing report grant')
  reports.paths = [input]
  expect(await buildPrompt(ctx)).not.toContain('Earlier exchange')
  reports.paths = ['reports/*.txt']
  ctx.task.skills = []
  expect(await buildPrompt(ctx)).not.toContain('Earlier exchange')
  ctx.task.skills = ['guide']
  ctx.task.read = []
  expect(await buildPrompt(ctx)).not.toContain('Previous completed response')
})

test('outbound replay drops stale reads, searches and all derived turns', async () => {
  const { state, run, invocation } = ctx
  const base = await buildPrompt(ctx)
  const identity = {
    invocationId: invocation.id,
    stepRunId: run.id,
    requestId: 'offline-request',
    connectionId: 'offline',
    modelId: 'fixture',
    retries: 0,
  }
  const exchanges = [
    `Q3_TOOL {"tool":"read","path":"${input}"}`,
    'Q3_TOOL {"tool":"search","query":"warning"}',
    'Derived finding from both file operations',
  ]
  for (const text of exchanges) {
    const prompt = turnPrompt(ctx, base)
    const checkpoint = state.models.get(invocation.id) ?? identity
    state.models.put({ ...checkpoint, prompt, text })
    state.models.followUp(invocation.id, toolFeedback(ctx, text))
  }
  const checkpoint = state.models.get(invocation.id)
  const read = checkpoint?.history?.[0]
  const search = checkpoint?.history?.[1]
  if (!checkpoint || !read?.receipt || !search?.receipt)
    throw Error('Missing stored scope receipts.')
  expect(read.prompt).toBe('')
  expect(search.prompt).toBe('')
  expect(JSON.stringify(read.receipt)).not.toMatch(/offline|warning|Q3_TOOL/)
  const unchanged = JSON.parse(turnPrompt(ctx, base))
  expect(unchanged.history.map(({ text }: { text: string }) => text)).toEqual(
    exchanges,
  )
  expect(unchanged.history[0].feedback.result).toBe('lint: warning')
  expect(unchanged.history[1].feedback.result).toMatchObject([{ path: input }])
  const receipt = read.receipt
  delete read.receipt
  state.models.put(checkpoint)
  expect(JSON.parse(turnPrompt(ctx, base)).history).toEqual([])
  read.receipt = { ...receipt, lineage: '0'.repeat(64) }
  state.models.put(checkpoint)
  expect(JSON.parse(turnPrompt(ctx, base)).history).toEqual([])
  read.receipt = receipt
  const allowed = read.feedback
  read.feedback = { result: 'Unknown source bytes' }
  state.models.put(checkpoint)
  const unproven = turnPrompt(ctx, base)
  expect(JSON.parse(unproven).history).toEqual([])
  expect(unproven).not.toContain('Unknown source bytes')
  expect(unproven).not.toContain('Derived finding')
  read.feedback = allowed
  state.models.put(checkpoint)
  writeFileSync(join(work, input), 'fresh evidence only')
  const changed = turnPrompt(ctx, await buildPrompt(ctx))
  expect(JSON.parse(changed).history).toEqual([])
  expect(changed).not.toContain('fresh evidence only')
  expect(changed).not.toContain('lint: warning')
  expect(changed).not.toContain('Derived finding')
  writeFileSync(join(work, input), 'lint: warning')
  ctx.task.read = []
  const narrowed = turnPrompt(ctx, await buildPrompt(ctx))
  expect(JSON.parse(narrowed).history).toEqual([])
  expect(narrowed).not.toContain('lint: warning')
  expect(narrowed).not.toContain('Derived finding')
})

test('persisted native pairs require current scope, verified feedback and full lineage', async () => {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  mkdirSync(join(root, 'reports'))
  writeFileSync(join(root, input), 'lint: warning')
  git('add', '--', input)
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'input',
  )
  const { record, run, invocation } = ctx
  run.revision = git('rev-parse', 'HEAD')
  run.worktree = await prepareWorktree(root, run.workId, run.revision)
  ctx.state.executions.start(record)
  ctx.state.tools.putInvocation(invocation)
  const sourcePrompt = await buildPrompt(ctx)
  const older = seedFinding(sourcePrompt, 'old-1', 'Check reset.')
  const newer = seedFinding(sourcePrompt, 'old-2', 'Check reset.')
  const preCompaction = JSON.parse(await buildPrompt(ctx))
  expect(preCompaction.historical_findings.items).toEqual([newer])
  preCompaction.historical_findings.items = [newer, older]
  const withNativeHistory = async (prompt?: string) => {
    const verified = await verifiedNativeContext(ctx)
    return turnPrompt(
      verified ?? ctx,
      prompt ?? (await buildPrompt(verified ?? ctx)),
      verified !== undefined,
    )
  }
  const nativeRead = { callId: 'call_fixture', path: input }
  const feedback = { result: 'lint: warning' }
  ctx.state.models.put({
    invocationId: invocation.id,
    stepRunId: run.id,
    requestId: 'fixture-request',
    connectionId: 'offline',
    modelId: 'fixture',
    text: '',
    nativeRead,
    retries: 0,
    prompt: turnPrompt(ctx, JSON.stringify(preCompaction)),
  })
  ctx.state.close()
  ctx.state = ProjectState.open(root)
  expect(await nativeReadFeedback(ctx, nativeRead, 'fixture-request')).toEqual({
    feedback,
    stale: false,
  })
  ctx.state.models.followUpNative(
    invocation.id,
    'fixture-request',
    nativeRead,
    feedback,
  )
  const dependent = await withNativeHistory()
  const current = ctx.state.models.get(invocation.id)
  if (!current) throw Error('Missing native checkpoint.')
  ctx.state.models.put({
    ...current,
    prompt: dependent,
    text: 'Derived finding',
  })
  ctx.state.models.followUp(invocation.id)
  ctx.state.close()
  ctx.state = ProjectState.open(root)
  const saved = ctx.state.models.get(invocation.id)
  const pair = saved?.history?.[0]
  if (!saved?.history || !pair?.receipt) throw Error('Missing persisted pair.')
  expect(JSON.parse(await withNativeHistory()).history).toEqual([
    { nativeRead, feedback },
    { text: 'Derived finding' },
  ])
  expect(JSON.parse(await withNativeHistory()).historical_findings).toEqual(
    preCompaction.historical_findings,
  )
  const invalidPairs = [
    { ...pair, feedback: { result: 'Forged bytes' } },
    { ...pair, feedback: { ...feedback, error: 'unexpected' } },
    { ...pair, receipt: { ...pair.receipt, lineage: '0'.repeat(64) } },
    { ...pair, text: 'Mixed native and text' },
  ]
  for (const invalid of invalidPairs) {
    ctx.state.models.put({
      ...saved,
      history: [invalid, ...saved.history.slice(1)],
    })
    expect(JSON.parse(await withNativeHistory()).history).toEqual([])
  }
  ctx.state.models.put({ ...saved, history: [...saved.history, pair] })
  expect(JSON.parse(await withNativeHistory()).history).toEqual([])
  ctx.state.models.put(saved)
  writeFileSync(join(run.worktree, input), 'Changed bytes')
  expect(
    JSON.parse(await withNativeHistory(await buildPrompt(ctx))).history,
  ).toEqual([])
  const prior = ctx.state.models.get(older.invocation_id)
  if (!prior) throw Error('Missing old finding.')
  ctx.state.models.put({ ...prior, completedFinding: undefined })
  await expect(withNativeHistory()).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('persisted manifest and verifiable legacy turns resume, while unproven replies fail closed', async () => {
  const base = await buildPrompt(ctx)
  const prompt = turnPrompt(ctx, base)
  const text = `Q3_TOOL {"tool":"read","path":"${input}"}`
  const identity = {
    invocationId: ctx.invocation.id,
    stepRunId: ctx.run.id,
    requestId: 'checkpoint-request',
    connectionId: 'offline',
    modelId: 'fixture',
    retries: 0,
  }
  const feedback = { result: 'lint: warning' }
  const initial = { ...identity, prompt, text }
  ctx.state.models.put(initial)
  ctx.state.models.followUp(ctx.invocation.id, feedback)
  ctx.state.close()
  ctx.state = ProjectState.open(root)
  const resumed = turnPrompt(ctx, await buildPrompt(ctx))
  expect(JSON.parse(resumed).history).toEqual([{ text, feedback }])
  const checkpoint = ctx.state.models.get(ctx.invocation.id)
  if (!checkpoint) throw Error('Missing persisted checkpoint.')
  ctx.state.models.put({ ...checkpoint, prompt: resumed, text: returned })
  expect(turnPrompt(ctx, base)).toBe(resumed)

  writeFileSync(join(work, input), 'different input')
  const changed = await buildPrompt(ctx)
  expect(() => turnPrompt(ctx, changed)).toThrow(
    'Model checkpoint scope changed.',
  )
  writeFileSync(join(work, input), 'lint: warning')

  const legacy = legacyPrompt(prompt)
  ctx.state.models.put({
    ...identity,
    history: [{ prompt: '', receipt: scopeReceipt(legacy), text, feedback }],
  })
  const fromLegacy = turnPrompt(ctx, base)
  expect(JSON.parse(fromLegacy).history).toEqual([])
  expect(fromLegacy).not.toContain('lint: warning')
  ctx.state.models.put({
    ...identity,
    history: [{ prompt: legacy, text, feedback }],
  })
  expect(JSON.parse(turnPrompt(ctx, base)).history).toEqual([
    { text, feedback },
  ])
  ctx.state.models.put({ ...identity, prompt: legacy, text })
  expect(turnPrompt(ctx, base)).toBe(prompt)
  expect(() => turnPrompt(ctx, changed)).toThrow(
    'Model checkpoint scope changed.',
  )
  ctx.state.models.put({
    ...identity,
    prompt: legacyPrompt(prompt, 'not the captured content'),
    text,
  })
  expect(() => turnPrompt(ctx, base)).toThrow('Model checkpoint scope changed.')
})

const repairBindings = [
  'bound',
  'nonblocking',
  'wrong answer target',
  'stale question evidence',
  'foreign asker',
  'wrong proposal run',
  'wrong proposal recipient',
] as const

test.each(repairBindings)('repair replay (%s)', async (binding) => {
  const { state, record, run, invocation } = ctx
  const { thread } = ticketPass()
  const base = JSON.parse(await buildPrompt(ctx))
  const ticket = thread.ticket
  const question: Question = {
    id: 'clarification',
    ticketId: ticket.id,
    messageId: 'clarification-message',
    context: ticket.context,
    asker: {
      type: 'step',
      stepId: binding === 'foreign asker' ? 'checks.producer' : run.stepId,
    },
    recipient: { type: 'user' },
    content: 'Continue?',
    blocking: binding !== 'nonblocking',
    evidence: [
      {
        kind: 'model_question',
        id: invocation.id,
        revision:
          binding === 'stale question evidence' ? 'stale' : run.revision,
      },
    ],
    status: 'answered',
    answer: {
      id: 'clarification-answer',
      author: { type: 'user' },
      authorization: null,
      kind: 'information',
      content: 'Use the authorized check.',
      createdAt: time,
      targets: [
        {
          questionId: 'clarification',
          workId:
            binding === 'wrong answer target' ? 'foreign-work' : run.workId,
          revision: run.revision,
          application: 'not_required',
        },
      ],
    },
  }
  thread.questions.push(question)
  state.tickets.put(thread)
  record.repairs = {
    [run.id]: {
      ticketId: ticket.id,
      original: { stepRunId: 'source', revision: run.revision },
      proposal: {
        runId: binding === 'wrong proposal run' ? 'foreign-run' : run.id,
        recipient:
          binding === 'wrong proposal recipient'
            ? 'checks.producer'
            : run.stepId,
        artifactId: 'reports',
        revision: 'original',
        mode: 'manual',
        reason: 'Review',
        change: 'Correct',
      },
      stopped: [],
      kept: [],
    },
  }
  // The projection receives scoped evidence, then checks work ownership
  // before labeling any call part of this repair's continuation.
  base.evidence = [
    {
      kind: 'tool',
      tool_call_id: 'foreign-tool',
      flow_execution_id: run.executionId,
      step_run_id: 'foreign-run',
      worktree_id: 'foreign-work',
      revision: run.revision,
    },
  ]
  const outbound = JSON.stringify(base)
  state.models.put({
    invocationId: invocation.id,
    stepRunId: run.id,
    requestId: 'repair-question',
    connectionId: 'offline',
    modelId: 'fixture',
    retries: 0,
    prompt: outbound,
    text: 'Q3_TOOL {"tool":"ask","recipient":"User","content":"Continue?"}',
  })
  state.models.followUp(invocation.id, { result: {} }, question.id)
  const replay = (prompt = outbound) => JSON.parse(turnPrompt(ctx, prompt))
  const prompt = replay()
  const expectOmitted = (prompt: ReturnType<typeof replay>) => {
    expect(prompt).not.toHaveProperty('continuation')
    expect(JSON.stringify(prompt)).not.toContain('Use the authorized check.')
    expect(JSON.stringify(prompt)).not.toContain('"author":{"type":"user"}')
    expect(prompt.history[0].feedback.result).not.toHaveProperty('answer')
    expect(prompt.history[0].feedback.result).not.toHaveProperty('author')
  }
  if (binding !== 'bound' && binding !== 'nonblocking') {
    expectOmitted(prompt)
    return
  }
  expect(prompt.history[0].feedback.result).toMatchObject({
    questionId: question.id,
    answer: 'Use the authorized check.',
    author: { type: 'user' },
  })
  if (binding === 'nonblocking') {
    expect(prompt).not.toHaveProperty('continuation')
    return
  }
  expect(prompt.continuation).toMatchObject({
    checkpoint: { ticket_id: ticket.id, question_ticket_id: ticket.id },
    completed_tool_calls: [],
    new_answers: [
      {
        question_id: question.id,
        answer_id: 'clarification-answer',
        content: 'Use the authorized check.',
      },
    ],
  })
  expectOmitted(replay(JSON.stringify({ ...base, evidence: [] })))
  const repaired = record.repairs?.[run.id]
  if (!repaired) throw Error('Missing repair assignment.')
  repaired.ticketId = 'foreign-ticket'
  expectOmitted(replay())
})

test('outbound replay preserves only exact routing rejections for the matching action', async () => {
  const { state, run, invocation } = ctx
  const base = await buildPrompt(ctx)
  const cycle = 'Question would create a wait cycle.'
  const unavailable = 'Question participant is unavailable.'
  const otherStep = 'Choose another active step.'
  const notShared =
    'Evidence must be a recorded input shared with the receiving step.'
  const scenarios = [
    { tool: 'create_ticket', feedback: { error: notShared }, allowed: true },
    { tool: 'create_ticket', feedback: { error: cycle }, allowed: true },
    { tool: 'ask', feedback: { error: cycle }, allowed: true },
    { tool: 'ask', feedback: { error: unavailable }, allowed: true },
    { tool: 'create_ticket', feedback: { error: unavailable }, allowed: true },
    { tool: 'create_ticket', feedback: { error: otherStep }, allowed: true },
    { tool: 'ask', feedback: { error: otherStep }, allowed: false },
    { tool: 'ask', feedback: { error: notShared }, allowed: false },
    { tool: 'list', feedback: { error: cycle }, allowed: false },
    { tool: 'list', feedback: { error: unavailable }, allowed: false },
    {
      tool: 'create_ticket',
      feedback: { error: cycle, leak: 'Unproven bytes' },
      allowed: false,
    },
    {
      tool: 'ask',
      feedback: { error: unavailable, leak: 'Unproven bytes' },
      allowed: false,
    },
    {
      tool: 'create_ticket',
      feedback: { error: 'Unproven bytes' },
      allowed: false,
    },
  ]
  for (const { tool, feedback, allowed } of scenarios) {
    const text = `Q3_TOOL ${JSON.stringify({ tool })}`
    state.models.put({
      invocationId: invocation.id,
      stepRunId: run.id,
      requestId: 'routing-rejection',
      connectionId: 'offline',
      modelId: 'fixture',
      retries: 0,
      prompt: base,
      text,
    })
    state.models.followUp(invocation.id, feedback)
    const prompt = turnPrompt(ctx, base)
    expect(JSON.parse(prompt).history).toEqual(
      allowed ? [{ text, feedback }] : [],
    )
    expect(prompt).not.toContain('Unproven bytes')
  }
})

test('later turns only receive structured results from authorized completed tools', async () => {
  const reports = ctx.record.flow.artifacts.find(({ id }) => id === 'reports')
  if (!reports) throw Error('Missing report grant.')
  ctx.step.tasks.push({
    type: 'tool',
    id: 'lint',
    tool: 'lint',
    arguments: {},
    read: ['reports'],
    write: [],
  })
  const invocation = {
    ...ctx.invocation,
    id: 'lint-invocation',
    type: 'tool' as const,
    taskId: 'lint',
    declarationId: 'lint',
    status: 'completed' as const,
    finishedAt: time,
  }
  ctx.state.tools.putInvocation(invocation)
  for (const id of ['call-1', 'call-2']) {
    ctx.state.tools.putCall({
      id,
      executionId: 'exec',
      taskInvocationId: invocation.id,
      stepId,
      tool: 'lint',
      worktree: work,
      retryOf: null,
      startedAt: time,
      endedAt: time,
      status: 'completed',
      statusAt: time,
      cpuCores: null,
      ramBytes: null,
      readBytesPerSecond: null,
      writeBytesPerSecond: null,
      lastLogAt: null,
      progress: null,
      waitReason: 'Hidden tool details',
      actions: [],
      exitCode: 0,
      errors: 0,
      warnings: 1,
      inputRevisions: { reports: fingerprint(work, reports) },
    })
  }
  const prompt = await buildPrompt(ctx)
  expect(JSON.parse(prompt).evidence).toMatchObject([
    { tool_call_id: 'call-1', warnings: 1 },
    { tool_call_id: 'call-2', warnings: 1 },
  ])
  for (const item of JSON.parse(prompt).evidence) {
    expect(item).not.toHaveProperty('ref')
    expect(item).not.toHaveProperty('log_ref')
    expect(item).not.toHaveProperty('report_refs')
  }
  expect(prompt).not.toContain('Hidden')
  writeFileSync(join(work, input), 'changed since the tool call')
  expect(JSON.parse(await buildPrompt(ctx)).evidence).toEqual([])
  ctx.task.read = []
  expect(JSON.parse(await buildPrompt(ctx)).evidence).toEqual([])
})

test('tool evidence replay rechecks input grants and the closed log identity', async () => {
  const { state, step, run, invocation } = ctx
  const artifact = ctx.record.flow.artifacts.find(({ id }) => id === 'reports')
  if (!artifact) throw Error('Missing fixture artifact.')
  step.tasks.push({
    id: 'lint',
    type: 'tool',
    tool: 'lint',
    read: ['reports'],
    write: [],
    arguments: {},
  })
  const producer = {
    ...invocation,
    id: 'lint-invocation',
    type: 'tool',
    declarationId: 'lint',
    taskId: 'lint',
    status: 'completed',
    finishedAt: time,
  } as const
  const log = openLog(root, run.executionId, 'lint-call')
  const page = 'lint detail\n'.repeat(200)
  log.write(Buffer.from(`${page}last detail\n`))
  const identity = log.close()
  if (!identity) throw Error('Expected a closed log identity.')
  state.tools.putInvocation(producer)
  state.tools.finish(
    {
      id: 'lint-call',
      retryOf: null,
      taskInvocationId: producer.id,
      executionId: run.executionId,
      stepId,
      tool: 'lint',
      worktree: run.worktree,
      cpuCores: null,
      ramBytes: null,
      readBytesPerSecond: null,
      writeBytesPerSecond: null,
      status: 'completed',
      statusAt: time,
      lastLogAt: null,
      progress: null,
      waitReason: null,
      actions: [],
      startedAt: time,
      endedAt: time,
      exitCode: 0,
      errors: 0,
      warnings: 1,
      inputRevisions: { reports: fingerprint(work, artifact) },
    },
    producer,
    { workId: run.workId, revision: run.revision, log: identity, reports: [] },
  )
  state.tools.putInvocation(invocation)
  const base = await buildPrompt(ctx)
  const displayed = displayedEvidence(JSON.parse(base).evidence)
  expect(displayed).toEqual(new Set(['log:lint-call']))
  const read = `Q3_TOOL {"tool":"read_evidence","ref":"log:lint-call"}`
  const denied = { error: 'Invalid or unauthorized tool request.' }
  expect(toolFeedback(ctx, read)).toEqual(denied)
  const foreign = `Q3_TOOL {"tool":"read_evidence","ref":"log:other-call"}`
  expect(toolFeedback(ctx, foreign, new Set(['log:other-call']))).toEqual(
    denied,
  )
  const result = toolFeedback(ctx, read, displayed)
  if (!result || !('result' in result)) throw Error('Missing log page.')
  const chunk = result.result as { text: string; next_cursor: string }
  expect(chunk.text).toBe(page)
  const next = `Q3_TOOL ${JSON.stringify({
    tool: 'read_evidence',
    ref: 'log:lint-call',
    cursor: chunk.next_cursor,
  })}`
  expect(toolFeedback(ctx, next, displayed)).toEqual({
    result: { text: 'last detail\n' },
  })
  const save = (text: string, feedback?: unknown) => {
    state.models.put({
      ...(state.models.get(invocation.id) ?? {
        invocationId: invocation.id,
        stepRunId: run.id,
        requestId: 'fixture-request',
        connectionId: 'offline',
        modelId: 'fixture',
        retries: 0,
      }),
      prompt: turnPrompt(ctx, base),
      text,
    })
    state.models.followUp(invocation.id, feedback)
  }
  save(read, result)
  save('Derived confidential finding')
  expect(JSON.parse(turnPrompt(ctx, base)).history).toHaveLength(2)
  // Reauthorization also applies to responses from a turn which already
  // displayed the reference, not just to a newly constructed prompt.
  ctx.task.read = []
  expect(toolFeedback(ctx, read, displayed)).toEqual(denied)
  expect(JSON.parse(turnPrompt(ctx, await buildPrompt(ctx))).history).toEqual(
    [],
  )
  ctx.task.read = ['reports']
  writeFileSync(join(work, input), 'changed lint input')
  expect(toolFeedback(ctx, read, displayed)).toEqual(denied)
  writeFileSync(join(work, input), 'lint: warning')
  expect(JSON.parse(turnPrompt(ctx, base)).history).toHaveLength(2)

  const path = checkedLog(root, run.executionId, 'lint-call').path
  const originalWorkId = run.workId
  run.workId = 'other-work'
  expect(toolFeedback(ctx, read, displayed)).toEqual(denied)
  run.workId = originalWorkId
  rmSync(path)
  writeFileSync(path, `${page}last detail\n`)
  expect(toolFeedback(ctx, read, displayed)).toEqual(denied)
  const replay = turnPrompt(ctx, base)
  expect(JSON.parse(replay).history).toEqual([])
  expect(replay).not.toContain('Derived confidential finding')
})

test('resource fallback is confined to the selected resource and rejects traversal', async () => {
  const old = process.env.Q3STUDIO_HOME
  const home = join(root, 'user')
  process.env.Q3STUDIO_HOME = home
  try {
    mkdirSync(join(home, 'assets'), { recursive: true })
    writeFileSync(join(home, 'assets/rules.md'), 'Fallback rules')
    expect(await buildPrompt(ctx)).not.toContain('Fallback rules')
    rmSync(join(root, '.q3studio/assets'), { recursive: true })
    expect(await buildPrompt(ctx)).toContain('Fallback rules')
    const doc = ctx.record.documents?.find((d) => d.key.kind === 'step')
    if (!doc) throw new Error('Missing step')
    doc.content = doc.content.replace(
      'assets/rules.md',
      'assets/../state/project.sqlite',
    )
    await expect(buildPrompt(ctx)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
  } finally {
    restoreUserHome(old)
  }
})

test('legacy model requests include selected root and custom assets and an independent skill ID', async () => {
  const project = join(root, '.q3studio')
  mkdirSync(join(project, 'templates'))
  writeFileSync(join(project, 'templates/report.md'), 'Custom template')
  writeFileSync(join(project, 'reference.md'), 'Root reference')
  writeFileSync(join(project, 'skills/guide/SKILL.md'), 'Review instructions')
  const doc = ctx.record.documents?.find((d) => d.key.kind === 'step')
  if (!doc) throw Error('Missing step')
  doc.content = doc.content
    .replace(
      '  other: assets/hidden.md',
      `  template: templates/report.md
  reference: reference.md
  other: assets/hidden.md`,
    )
    .replace(
      '  guide: skills/guide/SKILL.md',
      '  review: skills/guide/SKILL.md',
    )
  ctx.task.assets = ['template', 'reference', 'rules']
  ctx.task.skills = ['review']
  const prompt = await buildPrompt(ctx)
  expect(JSON.parse(prompt).access).toMatchObject({
    assets: [
      { id: 'template', content: 'Custom template' },
      { id: 'reference', content: 'Root reference' },
      { id: 'rules', content: 'Rules content' },
    ],
    skills: [{ id: 'review', content: 'Review instructions' }],
  })
  expect(prompt).not.toContain('Hidden resource')
  expect(prompt).not.toContain('templates/report.md')
})

test.each([
  ['assets', 'state/private.txt'],
  ['assets', 'config.yaml'],
  ['assets', 'sites.yaml'],
  ['assets', 'sites/unrelated/reference.md'],
  ['assets', 'credentials.json'],
  ['assets', 'templates/.env.local'],
  ['assets', 'templates/private.key'],
  ['assets', 'templates/../reference.md'],
  ['assets', '/reference.md'],
  ['assets', 'C:/reference.md'],
  ['assets', 'templates/*.md'],
  ['skills', 'skills/SKILL.md'],
  ['skills', 'skills/guide/nested/SKILL.md'],
  ['skills', 'skills/guide/skill.md'],
  ['skills', 'Skills/guide/SKILL.md'],
  ['skills', 'skills/.ssh/SKILL.md'],
] as const)(
  'rejects forbidden %s path %s before ordinary or pinned lookup',
  async (kind, path) => {
    const doc: CapturedDocument | undefined = ctx.record.documents?.find(
      (d) => d.key.kind === 'step',
    )
    if (!doc) throw Error('Missing step')
    if (kind === 'skills') ctx.task.assets = []
    const original =
      kind === 'assets' ? 'assets/rules.md' : 'skills/guide/SKILL.md'
    doc.content = doc.content.replace(original, JSON.stringify(path))
    const denied = { code: 'PERMISSION_DENIED' }
    await expect(buildPrompt(ctx)).rejects.toMatchObject(denied)

    // A legacy pin is not authorization to use a now-forbidden resource.
    const content = 'Do not send this fixture'
    const hash = createHash('sha256').update(content).digest('hex')
    const pins = join(root, '.q3studio/state/model-inputs')
    mkdirSync(pins, { recursive: true })
    writeFileSync(join(pins, hash), content)
    doc.modelFiles = { [JSON.stringify([true, path])]: { hash } }
    await expect(buildPrompt(ctx)).rejects.toMatchObject(denied)
  },
)

test.each([
  'link',
  'dangling link',
  'hard link',
  'linked parent',
  'directory',
  'invalid UTF-8',
] as const)(
  'an unsafe project resource override (%s) stops lookup before the user file',
  async (kind) => {
    const home = join(root, 'user')
    const restore = enterUserHome(home)
    try {
      const relative = 'templates/report.md'
      const doc = ctx.record.documents?.find((d) => d.key.kind === 'step')
      if (!doc) throw Error('Missing step')
      doc.content = doc.content.replace('assets/rules.md', relative)
      mkdirSync(join(home, 'templates'), { recursive: true })
      writeFileSync(join(home, relative), 'Safe fallback')
      expect(JSON.parse(await buildPrompt(ctx)).access.assets).toEqual([
        { id: 'rules', content: 'Safe fallback' },
      ])

      const directory = join(root, '.q3studio/templates')
      const file = join(directory, 'report.md')
      const hidden = join(work, 'private.txt')
      if (kind === 'linked parent')
        symlinkSync(join(home, 'templates'), directory, 'dir')
      else {
        mkdirSync(directory)
        if (kind === 'link') symlinkSync(hidden, file, 'file')
        else if (kind === 'dangling link')
          symlinkSync(join(work, 'missing'), file, 'file')
        else if (kind === 'hard link') linkSync(hidden, file)
        else if (kind === 'directory') mkdirSync(file)
        else writeFileSync(file, Buffer.from([0xff]))
      }
      await expect(buildPrompt(ctx)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
    } finally {
      restore()
    }
  },
)

test('plugin lists and searches only permitted inputs and writes only direct grants', () => {
  const plugin = createTaskPlugin(ctx)
  expect(plugin.list()).toEqual([input])
  expect(plugin.read(input)).toBe('lint: warning')
  expect(plugin.search('warning')).toEqual([
    { path: input, line: 1, text: 'lint: warning' },
  ])
  for (const name of [
    'private.txt',
    'absent.txt',
    'reports/excluded.txt',
    'reports/../private.txt',
    '../private.txt',
    join(work, input),
    output,
    'notes/write.md',
  ]) {
    expect(() => plugin.read(name)).toThrow('Operation outside the task scope.')
    expect(() =>
      plugin.write(name === 'notes/write.md' ? input : name, 'bad'),
    ).toThrow()
  }
  plugin.write('notes/allowed.md', 'reviewed')
  expect(readFileSync(join(work, 'notes/allowed.md'), 'utf8')).toBe('reviewed')
  expect(readFileSync(join(work, output), 'utf8')).toBe('unchanged')
})

test('a selected supplied output is readable only in the effective task scope', async () => {
  ctx.step.inputs = ctx.step.inputs.filter(({ id }) => id !== 'reports')
  ctx.step.outputs.push('reports')
  const prompt = JSON.parse(await buildPrompt(ctx))
  expect(prompt.assignment.inputs).toEqual([
    {
      artifact_id: 'reports',
      files: [{ path: input }],
    },
  ])
  expect(prompt.access.read).toEqual(['reports'])
  const plugin = createTaskPlugin(ctx)
  expect(plugin.list()).toEqual([input])
  expect(plugin.read(input)).toBe('lint: warning')
  expect(plugin.search('warning')).toEqual([
    { path: input, line: 1, text: 'lint: warning' },
  ])
  for (const name of ['reports/excluded.txt', 'private.txt', 'absent.txt'])
    expect(() => plugin.read(name)).toThrow(
      /^Operation outside the task scope\.$/,
    )

  // A narrowed assignment cannot recover a grant from the original flow step.
  const scoped = {
    ...ctx,
    step: {
      ...ctx.step,
      outputs: ctx.step.outputs.filter((id) => id !== 'reports'),
    },
  }
  expect(ctx.record.flow.stages[0]?.steps[0]?.outputs).toContain('reports')
  await expect(buildPrompt(scoped)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
    message: 'Operation outside the task scope.',
  })
  expect(() => createTaskPlugin(scoped).list()).toThrow(
    /^Operation outside the task scope\.$/,
  )
  ctx.task.read = []
  expect(JSON.parse(await buildPrompt(ctx)).assignment.inputs).toEqual([])
  expect(plugin.list()).toEqual([])
  expect(plugin.search('warning')).toEqual([])
  expect(() => plugin.read(input)).toThrow(
    /^Operation outside the task scope\.$/,
  )
})

test.each([false, true])(
  'reading a supplied output never grants writes (writable %s)',
  async (writable) => {
    const reports = ctx.record.flow.artifacts.find(({ id }) => id === 'reports')
    if (!reports) throw Error('Missing supplied artifact fixture.')
    reports.source = { kind: 'supplied', writable }
    reports.paths = [input]
    ctx.step.inputs = ctx.step.inputs.filter(({ id }) => id !== 'reports')
    ctx.step.outputs.push('reports')
    const plugin = createTaskPlugin(ctx)
    expect(plugin.read(input)).toBe('lint: warning')
    ctx.task.write = [{ artifactId: 'reports', from: 'direct' }]
    expect(() => plugin.write(input, 'amended')).toThrow(
      /^Operation outside the task scope\.$/,
    )
    ctx.task.write = [{ artifactId: 'reports', from: 'response' }]
    await expect(applyResponse(ctx, returned)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'Operation outside the task scope.',
    })
    expect(readFileSync(join(work, input), 'utf8')).toBe('lint: warning')
    if (writable) {
      ctx.step.modifies.push('reports')
      reports.modifiers.push(ctx.step.id)
      expect(await applyResponse(ctx, returned)).toMatchObject({
        choice: 'fix',
      })
      expect(plugin.read(input)).toBe('{"errors":3}')
      ctx.task.write = [{ artifactId: 'reports', from: 'direct' }]
      plugin.write(input, 'amended')
      expect(plugin.read(input)).toBe('amended')
    }
  },
)

test('branch and schema validation precede every response write', async () => {
  for (const response of [
    '',
    'invalid',
    '{}',
    '{"next":"unknown","response":{"errors":1}}',
    '{"next":"fix","response":{"errors":"3"}}',
    '{"next":"fix","response":{"errors":2},"extra":1}',
  ]) {
    await expect(applyResponse(ctx, response)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    expect(readFileSync(join(work, output), 'utf8')).toBe('unchanged')
  }
  expect(await applyResponse(ctx, returned)).toEqual({
    choice: 'fix',
    finding: '{"errors":3}',
  })
  expect(readFileSync(join(work, output), 'utf8')).toBe('{"errors":3}')
  ctx.declaration.next = 'finish'
  expect(await applyResponse(ctx, '{"errors":0}')).toMatchObject({
    finding: '{"errors":0}',
  })
  ctx.task.outputFormat = 'markdown'
  expect(await applyResponse(ctx, '# Report\n')).toMatchObject({
    finding: '# Report\n',
  })
  expect(readFileSync(join(work, output), 'utf8')).toBe('# Report\n')
})

test('only finalizing a bound, schema-valid reply creates a finding after reopen', async () => {
  const { record, invocation, step } = ctx
  step.model = 'provider/model'
  ctx.state.executions.start(record)
  const invalid = await dispatchModel(
    ctx,
    async () => ({
      text: '{"next":"fix","response":{"errors":"invalid"}}',
      tokens: {},
    }),
    () => {},
  )
  expect(invalid.status).toBe('failed')
  expect(ctx.state.models.get(invocation.id)?.responseBinding).toBeTruthy()
  expect(ctx.state.models.get(invocation.id)?.completedFinding).toBeUndefined()
  expect(readFileSync(join(work, output), 'utf8')).toBe('unchanged')

  ctx.invocation = {
    id: 'recoverable',
    type: 'llm',
    stepRunId: invocation.stepRunId,
    taskId: invocation.taskId,
    declarationId: invocation.declarationId,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    toolCallIds: [],
  }
  ctx.state.tools.putInvocation(ctx.invocation)
  const prompt = turnPrompt(ctx, await buildPrompt(ctx))
  await requestModel(
    ctx,
    prompt,
    async () => ({ text: returned, tokens: {} }),
    () => {},
  )
  expect(ctx.state.models.get('recoverable')?.completedFinding).toBeUndefined()
  const attempts = ctx.state.usage.calls().length
  ctx.state.close()
  ctx.state = ProjectState.open(root)
  ctx.invocation = ctx.state.tools.invocation('recoverable')
  expect(
    await dispatchModel(
      ctx,
      async () => {
        throw Error('Saved reply should complete without another request.')
      },
      () => {},
    ),
  ).toEqual({ status: 'completed', choice: 'fix' })
  expect(ctx.state.usage.calls()).toHaveLength(attempts)
  const checkpoint = ctx.state.models.get('recoverable')
  expect(checkpoint?.completedFinding?.value.response).toBe('{"errors":3}')
  expect(checkpoint?.next).toBe('fix')
  expect(ctx.state.tools.invocation('recoverable').status).toBe('completed')
  expect(readFileSync(join(work, output), 'utf8')).toBe('{"errors":3}')
})

test('a denied second destination leaves the first unchanged', async () => {
  ctx.step.outputs.push('second')
  ctx.task.write.push({ artifactId: 'second', from: 'response' })
  ctx.record.flow.artifacts.push(artifact('second', '../escape.txt', true))
  await expect(applyResponse(ctx, returned)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
  expect(readFileSync(join(work, output), 'utf8')).toBe('unchanged')
  expect(existsSync(join(root, 'escape.txt'))).toBe(false)
})

test('rejects links, aliases and writes through a linked directory', async () => {
  const other = join(root, 'outside')
  mkdirSync(other)
  writeFileSync(join(other, 'private.txt'), 'Hidden data')
  symlinkSync(
    other,
    join(work, 'notes'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  linkSync(join(other, 'private.txt'), join(work, 'reports/link.txt'))
  const plugin = createTaskPlugin(ctx)
  expect(() => plugin.read('reports/link.txt')).toThrow()
  expect(() => plugin.write('notes/new.md', 'bad')).toThrow()
  expect(existsSync(join(other, 'new.md'))).toBe(false)
  await expect(buildPrompt(ctx)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
})

test('aborting the assignment revokes plugin access and response publication', async () => {
  const plugin = createTaskPlugin(ctx)
  controller.abort()
  expect(() => plugin.list()).toThrow()
  await expect(applyResponse(ctx, returned)).rejects.toMatchObject({
    kind: 'interrupted',
  })
  expect(readFileSync(join(work, output), 'utf8')).toBe('unchanged')
})
