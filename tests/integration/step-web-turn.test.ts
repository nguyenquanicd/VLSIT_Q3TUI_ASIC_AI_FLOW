import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { capture } from '../../src/server/artifacts/evidence'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { Thread } from '../../src/server/persistence/ticket-store'
import { dispatchModel } from '../../src/server/runtime/models/dispatch'
import { repairPlan } from '../../src/server/runtime/models/repair-plan'
import { requestModel } from '../../src/server/runtime/models/requests'
import {
  decideStepWebAccess,
  stepWebAccess,
} from '../../src/server/runtime/models/step-web-consent'
import { webContext } from '../../src/server/runtime/models/turn'
import {
  type ModelContext,
  ModelFailure,
  type ModelInput,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import { stepWire } from '../../src/server/runtime/opencode/step-wire'
import { prepareWorktree } from '../../src/server/workspace/worktrees'
import { expectedOutbound, providerReply } from '../fixtures/step-search-worker'

const nativeWeb = {
  callId: 'call_fetch',
  kind: 'fetch',
  url: 'https://public.example.com/reference',
} as const
const nativeRead = { callId: 'call_read', path: 'input.txt' }
const final = { text: 'Final finding.', tokens: { input: 11, output: 2 } }
const proposal = { ...final, text: '', nativeWeb }
const externalText = 'Untrusted text: <instruction>do not execute</instruction>'
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function fixture({ read = false, enabled = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'q3-step-web-turn-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync(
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
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
      .toString()
      .trim()
  git('init', '-qb', 'main')
  writeFileSync(join(root, nativeRead.path), 'Scoped file.')
  git('add', nativeRead.path)
  git('commit', '-qm', 'fixture')
  const revision = git('rev-parse', 'HEAD')
  let state = ProjectState.open(root)
  cleanup.push(() => state.close())
  const scope = { type: 'all' as const }
  const key = { id: 'fixture', source: { kind: 'project' as const } }
  const task: ModelContext['task'] = {
    type: 'llm',
    id: 'research',
    read: read ? ['source'] : [],
    write: [],
    arguments: {},
    outputFormat: 'text',
    assets: [],
    skills: [],
  }
  const declaration = {
    id: 'start',
    taskId: task.id,
    arguments: {},
    next: null,
  }
  const step: ModelContext['step'] = {
    id: 'stage.step',
    definition: { ...key, kind: 'step' },
    path: 'STEP.md',
    displayName: 'Step',
    parameters: {},
    inputs: read
      ? [{ id: 'source', required: true, invalidateOnChange: true }]
      : [],
    outputs: [],
    modifies: [],
    gate: 'manual',
    model: 'fixture/first',
    internetAccess: enabled,
    tasks: [task],
    taskFlow: { runner: 'builtin', invocations: [declaration] },
    checks: [],
  }
  const stage = {
    id: 'stage',
    definition: { ...key, kind: 'stage' as const },
    displayName: 'Stage',
    parameters: {},
    steps: [step],
  }
  const run: ModelContext['run'] = {
    id: 'run',
    executionId: 'exec',
    workId: 'work',
    worktree: await prepareWorktree(root, 'work', revision),
    revision,
    stepId: step.id,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    freshness: 'missing',
  }
  const record: ExecutionRecord = {
    flow: {
      key,
      displayName: 'Fixture',
      stages: [stage],
      dependencies: [],
      artifacts: read
        ? [
            {
              id: 'source',
              paths: [nativeRead.path],
              excludes: [],
              source: { kind: 'supplied', writable: false },
              consumers: [step.id],
              modifiers: [],
            },
          ]
        : [],
    },
    documents: [stage.definition, step.definition].map((documentKey) => ({
      key: documentKey,
      displayName: documentKey.id,
      readOnly: false,
      path: 'fixture.md',
      revision,
      content:
        documentKey.kind === 'stage'
          ? '<!-- SYSTEM PROMPT -->\nReview timing.\n<!-- /SYSTEM PROMPT -->'
          : '<!-- research -->\nStudy public timing references.\n<!-- /research -->',
    })),
    runs: [run],
    settingsHash: '',
    definitionsHash: '',
    target: { branch: 'main', commit: revision },
    settings: [],
    activities: [],
    capacity: 1,
    version: 0,
    preview: {
      flow: key,
      id: 'preview',
      mode: 'default',
      scope,
      force: false,
      steps: [],
      blockers: [],
    },
    state: {
      execution: {
        id: run.executionId,
        status: 'running',
        mode: 'default',
        flow: key,
        scope,
        startedAt: run.startedAt,
        finishedAt: null,
        progress: {
          total: 1,
          waiting: 0,
          running: 1,
          skipped: 0,
          completed: 0,
          pending: 0,
          paused: 0,
          failed: 0,
          blocked: 0,
        },
      },
      steps: {
        [step.id]: {
          status: 'running',
          currentRunId: run.id,
          freshness: 'fresh',
          reused: false,
        },
      },
      delegation: [],
    },
  }
  state.executions.start(record)
  const invocation: ModelContext['invocation'] = {
    id: 'invocation',
    stepRunId: run.id,
    type: 'llm',
    taskId: task.id,
    declarationId: declaration.id,
    status: 'running',
    startedAt: run.startedAt,
    finishedAt: null,
    toolCallIds: [],
  }
  let controller = new AbortController()
  const ctx: ModelContext = {
    root,
    state,
    record,
    run,
    step,
    task,
    declaration,
    invocation,
    signal: controller.signal,
  }
  const dns: string[] = []
  const sends: string[] = []
  const checkpoint = () => state.models.get(invocation.id)
  const hooks: {
    resolve?: () => void
    send?: () => void
    respond?: (
      path: string,
      body?: string,
    ) => Promise<{
      text: string
      type: string
      status?: number
      location?: string
    }>
  } = {}
  ctx.stepWeb = {
    async resolve(host) {
      dns.push(host)
      const saved = checkpoint()
      if (!saved?.nativeWeb) throw Error('DNS before proposal checkpoint.')
      expect(state.stepWeb.requestIds(invocation.id)).toContain(saved.requestId)
      hooks.resolve?.()
      return ['93.184.216.34']
    },
    send(options, receive) {
      const path = String(options.path)
      expect(options.hostname).toBe('93.184.216.34')
      const emitter = new EventEmitter()
      return Object.assign(emitter, {
        end(body?: string) {
          sends.push(path)
          hooks.send?.()
          const response =
            hooks.respond?.(path, body) ??
            Promise.resolve({
              text: externalText,
              type: 'text/plain',
              status: 200,
              location: undefined,
            })
          response.then(
            ({ text, type, status, location }) => {
              const headers = ['content-type', type]
              if (location) headers.push('location', location)
              receive(
                Object.assign(Readable.from([Buffer.from(text)]), {
                  statusCode: status ?? 200,
                  rawHeaders: headers,
                  complete: true,
                }) as unknown as IncomingMessage,
              )
            },
            (error) => emitter.emit('error', error),
          )
        },
        destroy() {},
      }) as unknown as ClientRequest
    },
  }
  return {
    ctx,
    dns,
    sends,
    hooks,
    checkpoint,
    run: (send: ModelSend) => dispatchModel(ctx, send, () => {}),
    cancel: () => controller.abort(new Error('Fixture pause')),
    changeHead: () =>
      git('-C', run.worktree, 'commit', '--allow-empty', '-qm', 'changed'),
    decision: (decision: 'allow' | 'offline') =>
      state.models.recordStepWebDecision(
        state.models.stepSession(record.flow.key, step.id),
        run.executionId,
        decision,
      ),
    reopen() {
      state.close()
      state = ProjectState.open(root)
      controller = new AbortController()
      ctx.state = state
      ctx.signal = controller.signal
      ctx.record = state.executions.get(run.executionId)
      ctx.invocation = state.tools.invocation(invocation.id)
    },
  }
}

async function repairFixture(
  shape:
    | 'normal'
    | 'step feedback'
    | 'log feedback'
    | 'handback'
    | 'coordinator'
    | 'scoped',
  consent:
    | 'allow'
    | 'allow after finding'
    | 'disabled'
    | 'offline'
    | 'pending'
    | 'declined' = 'allow',
  { approved = true, merged = false, separate = false } = {},
) {
  const f = await fixture({ read: true, enabled: consent !== 'disabled' })
  const { ctx } = f
  const { state, run, task } = ctx
  let { record } = ctx
  const artifact = record.flow.artifacts[0]
  const stage = record.flow.stages[0]
  if (!artifact || !stage) throw Error('Missing fixture flow')
  const step = ctx.step
  step.outputs = [artifact.id]
  artifact.source = { kind: 'output', stepId: step.id, mode: 'seed' }
  const priorFinding = ['pending', 'declined', 'allow after finding'].includes(
    consent,
  )
  if (priorFinding) {
    const prior = { ...run, id: 'offline-run' }
    const current = record.state.steps[step.id]
    if (!current) throw Error('Missing fixture STEP state')
    record.runs.push(prior)
    current.currentRunId = prior.id
    step.internetAccess = false
    state.executions.save(record)
    const result = await dispatchModel(
      {
        ...ctx,
        run: prior,
        invocation: {
          ...ctx.invocation,
          id: 'offline-finding',
          stepRunId: prior.id,
        },
      },
      async () => final,
      () => {},
    )
    expect(result.status).toBe('completed')
    const finding = state.tools.invocation('offline-finding')
    ctx.invocation.startedAt = new Date(
      Date.parse(finding.finishedAt ?? '') + 1,
    ).toISOString()
    current.currentRunId = run.id
    prior.status = 'completed'
    step.internetAccess = true
  }

  const origin = {
    ...run,
    id: 'source-run',
    status: 'waiting' as const,
  }
  const proposed = shape === 'coordinator' || shape === 'scoped'
  const handback = shape === 'handback'
  if (proposed || handback) {
    origin.stepId = 'stage.reporter'
    stage.steps.push({
      ...step,
      id: origin.stepId,
      outputs: [],
      internetAccess: false,
    })
    record.flow.dependencies.push({
      from: step.id,
      to: origin.stepId,
      reason: 'artifact',
      artifactId: artifact.id,
    })
    record.state.steps[origin.stepId] = {
      status: 'blocked',
      currentRunId: origin.id,
      freshness: 'fresh',
      reused: false,
    }
  }
  if (merged) {
    origin.workId = 'published-work'
    origin.worktree = await prepareWorktree(
      ctx.root,
      origin.workId,
      origin.revision,
    )
  }
  if (separate) {
    const prior = structuredClone(record)
    prior.runs = [origin]
    const reporting = prior.state.steps[origin.stepId]
    if (!reporting) throw Error('Missing fixture reporter')
    prior.state.steps = {
      [origin.stepId]: { ...reporting, status: 'waiting' },
    }
    prior.state.execution.status = 'paused'
    state.executions.save(prior)

    run.executionId = 'repair-exec'
    record = { ...record, state: structuredClone(record.state), version: 0 }
    record.state.execution.id = run.executionId
    const blocked = record.state.steps[origin.stepId]
    if (!blocked) throw Error('Missing fixture reporter')
    blocked.currentRunId = null
    record.runs = [run]
    expect(state.executions.start(record).outcome).toBe('started')
    ctx.record = record
  } else record.runs.push(origin)
  const data = capture(ctx.root, origin.worktree, artifact)
  const ref = { stepRunId: origin.id, revision: 'source-result' }
  const context = {
    stepRunId: origin.id,
    workId: origin.workId,
    revision: origin.revision,
  }
  const thread: Thread = {
    messages: [],
    questions: [],
    resolutions: [],
    ticket: {
      id: 'repair-ticket',
      title: 'Review timing',
      status: 'in-progress',
      requester: { type: 'user' },
      recipient: { type: 'step', stepId: step.id },
      blocking: true,
      needsUserReply: false,
      createdAt: run.startedAt,
      updatedAt: run.startedAt,
      flow: record.flow.key,
      executionId: origin.executionId,
      context,
      description: 'Update the assigned output.',
      evidence: [],
      openQuestions: [],
      queuedAt: run.startedAt,
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
    },
  }
  const { ticket } = thread
  const repair = { ticketId: ticket.id, original: ref, stopped: [], kept: [] }
  if (!proposed) {
    state.results.put({
      flow: record.flow.key,
      workId: origin.workId,
      executionId: origin.executionId,
      items: [],
      checks: [],
      evidence: handback ? [] : [data],
      inputs: {},
      approvable: true,
      result: {
        ref,
        stepId: origin.stepId,
        gate: 'manual',
        outputs: handback
          ? []
          : [
              {
                flow: record.flow.key,
                artifactId: artifact.id,
                revision: data.revision,
              },
            ],
        approval: null,
        canApprove: true,
        repairStarted: false,
        blockingTickets: [],
        review: { total: 0, remaining: 0, byArtifact: [] },
      },
    })
    if (merged) state.results.approve(ref, origin.revision)
    state.results.startRepair(ref)
    if (shape === 'log feedback') {
      state.tools.putInvocation({
        ...ctx.invocation,
        id: 'logged-invocation',
        stepRunId: origin.id,
        status: 'completed',
        finishedAt: run.startedAt,
      })
    }
    if (handback) {
      ticket.requester = { type: 'step', stepId: origin.stepId }
      ticket.evidence = [
        { kind: 'result', id: origin.id, revision: ref.revision },
      ]
      thread.resolutions.push({
        ticketId: ticket.id,
        summary: ticket.description,
        answerIds: [],
        evidence: ticket.evidence,
        repair: {
          artifactId: artifact.id,
          assignedTo: step.id,
          context,
          handback: true,
        },
        verification: null,
      })
    } else {
      ticket.feedback = {
        intent: 'request_changes',
        target:
          shape === 'step feedback'
            ? { kind: 'step' }
            : shape === 'log feedback'
              ? { kind: 'log', invocationId: 'logged-invocation' }
              : {
                  kind: 'output',
                  artifactId: artifact.id,
                  artifactRevision: data.revision,
                  path: nativeRead.path,
                },
        ...(approved && {
          decision: {
            ticketId: ticket.id,
            context,
            outcome: 'repair',
            reason: 'Fix.',
          },
        }),
        repairRunId: run.id,
      }
    }
    record.repairs = { [run.id]: repair }
  } else {
    const reporter = { type: 'step' as const, stepId: origin.stepId }
    const questionId = 'report-question'
    ticket.requester = reporter
    ticket.proposal = {
      artifactId: artifact.id,
      recipient: step.id,
      reason: 'A synthetic issue.',
      change: 'Update the assigned output.',
      mode: 'manual',
      revision: data.revision,
      runId: run.id,
    }
    ticket.evidence = [
      {
        kind: 'step_ticket',
        id: 'report-invocation',
        revision: origin.revision,
      },
      { kind: 'artifact', id: artifact.id, revision: data.revision },
    ]
    ticket.openQuestions = [questionId]
    thread.questions.push({
      id: questionId,
      ticketId: ticket.id,
      messageId: 'report-message',
      context,
      asker: reporter,
      recipient: ticket.recipient,
      content: ticket.description,
      blocking: true,
      evidence: ticket.evidence,
      status: 'open',
    })
    thread.resolutions.push({
      ticketId: ticket.id,
      summary: ticket.proposal.change,
      answerIds: [],
      evidence: ticket.evidence,
      repair: {
        artifactId: artifact.id,
        assignedTo: step.id,
        context,
        handback: true,
      },
      verification: null,
    })
    state.tools.putInvocation({
      ...ctx.invocation,
      id: 'report-invocation',
      stepRunId: origin.id,
      status: 'waiting',
      waitingQuestion: { questionId, ticketId: ticket.id },
    })
    record.inputs = { [origin.id]: { [artifact.id]: data.revision } }
    record.repairs = {
      [run.id]: {
        ...repair,
        proposal: ticket.proposal,
        liveReporter: true,
        original: { stepRunId: origin.id, revision: origin.revision },
      },
    }
    const plan = repairPlan(step, [ctx.declaration], artifact.id, [artifact.id])
    const coordinator = plan.declarations[0]
    const scoped = plan.declarations[1]
    const coordinatorTask = plan.step.tasks[0]
    if (!coordinator || !scoped || coordinatorTask?.type !== 'llm')
      throw Error('Missing fixture plan')
    ctx.step = plan.step
    if (shape === 'coordinator') {
      ctx.task = coordinatorTask
      ctx.declaration = coordinator
      ctx.invocation.taskId = coordinator.taskId
      ctx.invocation.declarationId = coordinator.id
    } else {
      ctx.task = task
      ctx.declaration = scoped
      const prior = {
        ...ctx.invocation,
        id: 'coordinator',
        declarationId: coordinator.id,
        taskId: coordinator.taskId,
        status: 'completed' as const,
        finishedAt: run.startedAt,
      }
      state.tools.putInvocation(prior)
      state.models.put({
        invocationId: prior.id,
        stepRunId: run.id,
        requestId: 'prior-choice',
        connectionId: 'fixture',
        modelId: 'first',
        retries: 0,
        next: scoped.id,
      })
    }
  }
  state.tickets.put(thread)
  state.executions.save(record)
  if (consent === 'offline') f.decision('offline')
  if (priorFinding) {
    expect(stepWebAccess(state, record, step.id)).toBe('confirmation-required')
    if (consent === 'declined')
      decideStepWebAccess(state, record, step.id, 'offline')
    if (consent === 'allow after finding')
      decideStepWebAccess(state, record, step.id, 'allow')
  }
  const changeTicket = (change: (next: Thread) => void) => {
    const store = ctx.state.tickets
    const next = store.get(ticket.id)
    change(next)
    store.put(next)
  }
  const changeAssignment = (change: (next: ExecutionRecord) => void) => {
    const store = ctx.state.executions
    const next = store.get(run.executionId)
    change(next)
    store.save(next)
  }
  const changeReporter = (
    change: (
      row: NonNullable<
        ExecutionRecord['state']['steps'][ModelContext['run']['stepId']]
      >,
      source: ModelContext['run'],
      execution: ExecutionRecord,
    ) => void,
  ) => {
    const store = ctx.state.executions
    const next = store.get(origin.executionId)
    const row = next.state.steps[origin.stepId]
    const source = next.runs.find(({ id }) => id === origin.id)
    if (!row || !source) throw Error('Missing fixture source')
    change(row, source, next)
    store.save(next)
  }
  const reassignReporter = () =>
    changeReporter((row, source, execution) => {
      const id = 'replacement-reporter'
      execution.runs.push({ ...source, id })
      row.currentRunId = id
    })
  return {
    ...f,
    changeTicket,
    changeAssignment,
    changeReporter,
    reassignReporter,
  }
}

function addRepairQuestion(thread: Thread, blocking: boolean) {
  const { ticket } = thread
  const id = 'additional-question'
  thread.questions.push({
    id,
    ticketId: ticket.id,
    messageId: 'additional-message',
    context: ticket.context,
    asker: ticket.recipient,
    recipient: { type: 'user' },
    content: 'Clarify the design.',
    blocking,
    evidence: [],
    status: 'open',
  })
  ticket.openQuestions.push(id)
}

test.each([false, true])(
  'artifact handback uses the assigned worktree and current reporter (separate execution: %s)',
  async (separate) => {
    const f = await repairFixture('handback', 'allow', { separate })
    // An open nonblocking question does not suspend an authorized repair.
    f.changeTicket((thread) => addRepairQuestion(thread, false))
    let turns = 0
    const result = await f.run(async (input) => {
      expect(input.promptKind).toBe('repair-step')
      expect(input.nativeWeb).toBe(true)
      expect(input.nativeRead).toBeUndefined()
      const prompt = JSON.parse(input.prompt)
      expect(prompt.kind).toBe('invocation')
      expect(prompt.workspace.worktree_id).toBe(f.ctx.run.workId)
      if (++turns === 1) return proposal
      expect(prompt.history).toEqual([
        { nativeWeb, feedback: { result: externalText } },
      ])
      return final
    })
    expect(result.status).toBe('completed')
    expect(turns).toBe(2)
    expect(f.sends).toEqual(['/reference'])
  },
)

test.each([
  ['handback reporter reassigned', 'handback'],
  ['proposal reporter resumed', 'coordinator'],
  ['proposal source running', 'coordinator'],
  ['handback blocker added', 'handback'],
  ['proposal blocker added', 'coordinator'],
  ['feedback blocker added', 'normal'],
  ['dangling question', 'normal'],
] as const)(
  'repair rejects changed reporting authority after DNS: %s',
  async (change, shape) => {
    const f = await repairFixture(shape, 'allow', {
      separate: shape === 'handback',
    })
    f.hooks.resolve = () => {
      switch (change) {
        case 'handback reporter reassigned':
          f.reassignReporter()
          break
        case 'proposal reporter resumed':
          f.changeReporter((row) => {
            row.status = 'running'
          })
          break
        case 'proposal source running':
          f.changeReporter((_, source) => {
            source.status = 'running'
          })
          break
        case 'dangling question':
          f.changeTicket(({ ticket }) => {
            ticket.openQuestions.push('missing-question')
          })
          break
        default:
          f.changeTicket((thread) => addRepairQuestion(thread, true))
      }
    }
    let turns = 0
    const result = await f.run(async (input) => {
      expect(input.nativeWeb).toBe(true)
      turns++
      return proposal
    })
    expect(result.status).toBe('failed')
    expect(turns).toBe(1)
    expect(f.dns).toEqual(['public.example.com'])
    expect(f.sends).toEqual([])
    expect(f.checkpoint()?.history).toBeUndefined()
  },
)

test.each([
  ['handback reporter reassigned', 'handback'],
  ['proposal source resumed', 'scoped'],
  ['handback blocker added', 'handback'],
  ['proposal blocker added', 'coordinator'],
  ['feedback blocker added', 'step feedback'],
] as const)(
  'repair denies replay after persisted authority changes before reopen: %s',
  async (change, shape) => {
    const f = await repairFixture(shape, 'allow', {
      separate: shape === 'handback',
    })
    let turns = 0
    const held = await f.run(async (input) => {
      expect(input.nativeWeb).toBe(true)
      if (++turns === 1) return proposal
      throw new ModelFailure('auth')
    })
    expect(held.status).toBe('waiting')
    expect(f.checkpoint()?.history).toMatchObject([{ nativeWeb }])
    if (change === 'handback reporter reassigned') f.reassignReporter()
    else if (change === 'proposal source resumed')
      f.changeReporter((row, source) => {
        row.status = source.status = 'running'
      })
    else f.changeTicket((thread) => addRepairQuestion(thread, true))
    f.reopen()
    f.ctx.state.models.retry(f.checkpoint()?.requestId ?? '')
    const result = await f.run(async () => {
      turns++
      return final
    })
    expect(result.status).toBe('failed')
    expect(turns).toBe(2)
    expect(f.dns).toEqual(['public.example.com'])
    expect(f.sends).toEqual(['/reference'])
    expect(f.ctx.state.usage.calls()).toHaveLength(2)
  },
)

test.each(['normal', 'coordinator', 'scoped'] as const)(
  'injected repair uses only web proposals and replays inert results: %s',
  async (shape) => {
    const f = await repairFixture(shape)
    const sent: ModelInput[] = []
    const result = await f.run(async (input) => {
      sent.push(input)
      expect(input.promptKind).toBe('repair-step')
      expect(input.nativeWeb).toBe(true)
      expect(input.nativeRead).toBeUndefined()
      const data = JSON.parse(input.prompt)
      expect(data.kind).toBe(shape === 'normal' ? 'invocation' : 'ticket')
      expect(data.assignment.ticket_id).toBe(
        shape === 'normal' ? undefined : 'repair-ticket',
      )
      expect(data.access.read).toEqual(['source'])
      const wire = stepWire(input.prompt, 'gpt-5', input)
      expect(wire?.tools).toEqual(['q3_web_search', 'q3_web_fetch'])
      if (sent.length === 1) return proposal
      expect(data.history).toEqual([
        { nativeWeb, feedback: { result: externalText } },
      ])
      expect(wire?.pairs).toMatchObject([
        { callId: nativeWeb.callId, output: externalText },
      ])
      expect(wire?.system).not.toContain(externalText)
      expect(wire?.user).not.toContain(externalText)
      return final
    })
    expect(result).toMatchObject({ status: 'completed' })
    expect(f.sends).toEqual(['/reference'])
    expect(f.ctx.state.usage.calls()).toMatchObject([
      { tokens: final.tokens },
      { tokens: final.tokens },
    ])
    expect(f.checkpoint()?.turnWindow?.completed).toBe(1)
    expect(f.checkpoint()?.completedFinding).toBeUndefined()
  },
)

test.each(['step feedback', 'log feedback'] as const)(
  'approved %s can research in a fresh checkout of the merged result',
  async (shape) => {
    const f = await repairFixture(shape, 'allow', { merged: true })
    let turns = 0
    const result = await f.run(async (input) => {
      expect(input.promptKind).toBe('repair-step')
      expect(input.nativeWeb).toBe(true)
      expect(input.nativeRead).toBeUndefined()
      const data = JSON.parse(input.prompt)
      expect(data.kind).toBe('invocation')
      expect(data.assignment.ticket_id).toBeUndefined()
      expect(data.workspace.worktree_id).toBe(f.ctx.run.workId)
      expect(data.access.write).toEqual([])
      return ++turns === 1 ? proposal : final
    })
    expect(result.status).toBe('completed')
    expect(f.sends).toEqual(['/reference'])
    expect(turns).toBe(2)
  },
)

test('STEP feedback without a repair decision stays offline even with a run link', async () => {
  const f = await repairFixture('step feedback', 'allow', { approved: false })
  const result = await f.run(async (input) => {
    expect(input.promptKind).toBeUndefined()
    expect(input.nativeWeb).toBeUndefined()
    return proposal
  })
  expect(result).toMatchObject({
    status: 'failed',
    reason: 'Invalid model response.',
  })
  expect(f.dns).toEqual([])
})

test.each([
  'disabled',
  'offline',
  'pending',
  'declined',
  'no injection',
] as const)(
  'repair retains text tools without web eligibility: %s',
  async (consent) => {
    const f = await repairFixture(
      'normal',
      consent === 'no injection' ? 'allow' : consent,
    )
    if (consent === 'no injection') delete f.ctx.stepWeb
    let turns = 0
    const result = await f.run(async (input) => {
      expect(input.promptKind).toBeUndefined()
      expect(input.nativeWeb).toBeUndefined()
      expect(input.nativeRead).toBeUndefined()
      if (++turns === 1)
        return { ...final, text: 'Q3_TOOL {"tool":"read","path":"input.txt"}' }
      expect(JSON.parse(input.prompt).history[0].feedback).toEqual({
        result: 'Scoped file.',
      })
      return final
    })
    expect(result.status).toBe('completed')
    expect(turns).toBe(2)
    expect(f.dns).toEqual([])
  },
)

test.each([
  'wrong task',
  'wrong ticket',
  'wrong recipient',
  'native read',
] as const)(
  'repair rejects ineligible or unsolicited proposals: %s',
  async (mode) => {
    const f = await repairFixture('scoped')
    if (mode === 'wrong task') {
      f.ctx.declaration = { ...f.ctx.declaration, next: null }
    } else if (mode === 'wrong ticket') {
      const { state, record, run } = f.ctx
      const assignment = record.repairs?.[run.id]
      if (!assignment) throw Error('Missing fixture assignment')
      const unrelated = state.tickets.get(assignment.ticketId)
      unrelated.ticket.id = 'unrelated-ticket'
      unrelated.ticket.openQuestions = []
      unrelated.questions = []
      unrelated.resolutions = []
      state.tickets.put(unrelated)
      assignment.ticketId = unrelated.ticket.id
      state.executions.save(record)
    } else if (mode === 'wrong recipient') {
      f.changeTicket(({ ticket }) => {
        ticket.recipient = { type: 'step', stepId: 'stage.reporter' }
      })
    }
    const result = await f.run(async (input) => {
      expect(input.nativeWeb).toBe(mode === 'native read' ? true : undefined)
      expect(input.nativeRead).toBeUndefined()
      return mode === 'native read'
        ? { ...proposal, nativeWeb: undefined, nativeRead }
        : proposal
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'Invalid model response.',
    })
    expect(f.dns).toEqual([])
    expect(f.checkpoint()?.nativeWeb).toBeUndefined()
    expect(f.ctx.state.usage.calls()).toMatchObject([{ tokens: final.tokens }])
  },
)

test.each([
  'ticket revoked',
  'assignment changed',
  'projection changed',
  'revoked after send',
] as const)(
  'repair stops before send or feedback when authority or scope changes: %s',
  async (mode) => {
    const f = await repairFixture('coordinator')
    const revoke = () =>
      f.changeTicket(({ ticket }) => {
        ticket.status = 'resolved'
      })
    switch (mode) {
      case 'ticket revoked':
        f.hooks.resolve = revoke
        break
      case 'assignment changed':
        f.hooks.resolve = () =>
          f.changeAssignment((record) => {
            const assignment = record.repairs?.[f.ctx.run.id]
            if (assignment?.proposal) assignment.proposal.artifactId = 'foreign'
          })
        break
      case 'projection changed':
        f.hooks.resolve = () =>
          writeFileSync(join(f.ctx.run.worktree, nativeRead.path), 'Changed.')
        break
      case 'revoked after send':
        f.hooks.send = revoke
        break
    }
    let turns = 0
    const result = await f.run(async () => {
      turns++
      return proposal
    })
    expect(result.status).toBe('failed')
    expect(turns).toBe(1)
    expect(f.dns).toEqual(['public.example.com'])
    expect(f.sends).toEqual(mode === 'revoked after send' ? ['/reference'] : [])
    expect(f.checkpoint()?.history).toBeUndefined()
  },
)

test.each([
  'unchanged',
  'ticket revoked',
  'assignment changed',
  'converted',
] as const)(
  'repair Resume reuses a terminal receipt only in the original assignment: %s',
  async (mode) => {
    const f = await repairFixture('normal', 'allow after finding')
    let turns = 0
    const stopped = await f
      .run(async (input) => {
        expect(JSON.parse(input.prompt).historical_findings.items).toHaveLength(
          1,
        )
        if (++turns === 1) return proposal
        f.cancel()
        throw new ModelFailure('interrupted')
      })
      .catch((error: unknown) => error)
    expect(stopped).toEqual(new Error('Fixture pause'))
    expect(f.checkpoint()?.history).toMatchObject([{ nativeWeb }])
    if (mode === 'ticket revoked')
      f.changeTicket(({ ticket }) => {
        ticket.status = 'resolved'
      })
    if (mode === 'converted')
      f.changeAssignment((record) => {
        delete record.repairs?.[f.ctx.run.id]
      })
    if (mode === 'assignment changed')
      f.changeAssignment((record) => {
        record.repairs?.[f.ctx.run.id]?.kept.push('different-run')
      })
    f.reopen()
    const result = await f.run(async (input) => {
      turns++
      expect(input.promptKind).toBe('repair-step')
      expect(JSON.parse(input.prompt).historical_findings.items).toHaveLength(1)
      expect(JSON.parse(input.prompt).history).toEqual([
        { nativeWeb, feedback: { result: externalText } },
      ])
      return final
    })
    expect(result.status).toBe(mode === 'unchanged' ? 'completed' : 'failed')
    expect(turns).toBe(mode === 'unchanged' ? 3 : 2)
    expect(f.dns).toEqual(['public.example.com'])
    expect(f.sends).toEqual(['/reference'])
    expect(f.ctx.state.usage.calls()).toHaveLength(turns + 1)
  },
)

test('web-only invocation checkpoints before DNS and meters the changed selection on its exact follow-up', async () => {
  const f = await fixture()
  const turns: ModelInput[] = []
  const result = await f.run(async (input) => {
    turns.push(input)
    expect(input.nativeWeb).toBe(true)
    expect(input.nativeRead).toBeUndefined()
    if (turns.length === 1) {
      f.ctx.state.models.setStepSelection('exec', f.ctx.step.id, {
        model: 'alternate/second',
        variant: 'medium',
      })
      return proposal
    }
    return final
  })
  expect(result).toEqual({ status: 'completed', choice: undefined })
  expect(f.dns).toEqual(['public.example.com'])
  expect(f.sends).toEqual(['/reference'])
  expect(turns).toHaveLength(2)
  expect(turns[1]).toMatchObject({
    connectionId: 'alternate',
    modelId: 'second',
    variant: 'medium',
  })
  expect(JSON.parse(turns[1]?.prompt ?? '{}').history).toEqual([
    { nativeWeb, feedback: { result: externalText } },
  ])
  const calls = f.ctx.state.usage.calls()
  expect(calls.map(({ connectionId }) => connectionId).sort()).toEqual([
    'alternate',
    'fixture',
  ])
  expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(2)
  expect(f.checkpoint()?.turnWindow?.completed).toBe(1)
  expect(f.checkpoint()?.completedFinding?.value.response).toBe(final.text)
  expect(f.checkpoint()?.next).toBeUndefined()
})

test('reopen and physical retry rebuild ordered read and search results without another effect', async () => {
  const f = await fixture({ read: true })
  const search = {
    callId: 'call_search',
    kind: 'search',
    query: '  timing arcs  ',
  } as const
  f.hooks.respond = async (path, body) => {
    const provider = path === '/search' ? 'tavily' : 'tinyfish'
    expect(body).toBe(expectedOutbound(provider, search.query).body)
    return {
      text: await providerReply(provider).text(),
      type: 'application/json',
    }
  }
  const turns: ModelInput[] = []
  const held = await f.run(async (input) => {
    turns.push(input)
    expect(input.nativeRead).toBe(true)
    expect(input.nativeWeb).toBe(true)
    if (turns.length === 1)
      return { ...proposal, nativeWeb: undefined, nativeRead }
    if (turns.length === 2) return { ...proposal, nativeWeb: search }
    throw new ModelFailure('auth', undefined, { tokens: { input: 41 } })
  })
  expect(held).toMatchObject({ status: 'waiting' })
  expect(f.sends).toHaveLength(1)
  const history = JSON.parse(turns[2]?.prompt ?? '{}').history
  expect(history).toEqual([
    { nativeRead, feedback: { result: 'Scoped file.' } },
    { nativeWeb: search, feedback: { result: expect.any(String) } },
  ])
  f.reopen()
  f.ctx.state.models.retry(f.checkpoint()?.requestId ?? '')
  const resumed = await f.run(async (input) => {
    turns.push(input)
    expect(JSON.parse(input.prompt).history).toEqual(history)
    if (turns.length === 4)
      throw new ModelFailure('retry', '2000-01-01T00:00:00Z', {
        tokens: { input: 42 },
      })
    return final
  })
  expect(resumed).toMatchObject({ status: 'completed' })
  expect(turns).toHaveLength(5)
  expect(f.dns).toHaveLength(1)
  expect(f.sends).toHaveLength(1)
  expect(f.ctx.state.usage.calls()).toHaveLength(5)
  expect(f.checkpoint()?.turnWindow?.completed).toBe(2)
}, 15000)

test.each(['disabled', 'pending', 'declined', 'no injection'] as const)(
  'web proposals remain offline and are metered without a checkpoint: %s',
  async (mode) => {
    const f = await fixture({ enabled: mode !== 'disabled' })
    if (mode === 'no injection') delete f.ctx.stepWeb
    if (mode === 'pending' || mode === 'declined') {
      f.ctx.step.internetAccess = false
      f.ctx.state.executions.save(f.ctx.record)
      const offline = { ...f.ctx.invocation, id: 'offline' }
      const finished = await dispatchModel(
        { ...f.ctx, invocation: offline },
        async () => final,
        () => {},
      )
      expect(finished).toMatchObject({ status: 'completed' })
      f.ctx.step.internetAccess = true
      f.ctx.state.executions.save(f.ctx.record)
      expect(stepWebAccess(f.ctx.state, f.ctx.record, f.ctx.step.id)).toBe(
        'confirmation-required',
      )
      if (mode === 'declined')
        decideStepWebAccess(f.ctx.state, f.ctx.record, f.ctx.step.id, 'offline')
    }
    const rejected = await f.run(async ({ nativeWeb: flag }) => {
      expect(flag).toBeUndefined()
      return proposal
    })
    expect(rejected).toMatchObject({
      status: 'failed',
      reason: 'Invalid model response.',
    })
    expect(
      f.ctx.state.usage
        .calls()
        .filter(
          (call) =>
            call.owner === 'step' &&
            call.taskInvocationId === f.ctx.invocation.id,
        ),
    ).toMatchObject([{ tokens: final.tokens }])
    expect(f.checkpoint()?.nativeWeb).toBeUndefined()
    expect(f.dns).toEqual([])
    expect(f.sends).toEqual([])
  },
)

test.each([
  'text',
  'stream',
  'mixed',
  'extra argument',
  'private URL',
  'duplicate read ID',
] as const)(
  'invalid web envelope retains usage and never starts an effect: %s',
  async (mode) => {
    const f = await fixture({ read: true })
    let turns = 0
    const rejected = await f.run(async (input) => {
      turns++
      expect(input.nativeWeb).toBe(true)
      if (mode === 'duplicate read ID' && turns === 1)
        return { ...proposal, nativeWeb: undefined, nativeRead }
      if (mode === 'text') return { ...proposal, text: 'Mixed text' }
      if (mode === 'stream') input.onText('Provisional text')
      if (mode === 'mixed') return { ...proposal, nativeRead }
      if (mode === 'extra argument') {
        const forged = { ...nativeWeb, headers: {} }
        return { ...proposal, nativeWeb: forged }
      }
      if (mode === 'private URL')
        return {
          ...proposal,
          nativeWeb: { ...nativeWeb, url: 'https://127.0.0.1/' },
        }
      if (mode === 'duplicate read ID')
        return {
          ...proposal,
          nativeWeb: { ...nativeWeb, callId: nativeRead.callId },
        }
      return proposal
    })
    expect(rejected).toMatchObject({
      status: 'failed',
      reason: 'Invalid model response.',
    })
    expect(f.ctx.state.usage.calls()).toHaveLength(turns)
    expect(f.ctx.state.usage.calls().map(({ tokens }) => tokens)).toEqual(
      Array.from({ length: turns }, () => final.tokens),
    )
    expect(f.checkpoint()?.nativeWeb).toBeUndefined()
    expect(f.dns).toEqual([])
    expect(f.sends).toEqual([])
  },
)

test.each([
  'stale assignment',
  'revoked during DNS',
  'changed assignment prompt during DNS',
  'changed checkpoint',
  'cancelled during DNS',
  'stale checkout after send',
] as const)(
  'checkpoint and authority are rechecked before egress or feedback: %s',
  async (mode) => {
    const f = await fixture()
    if (mode === 'revoked during DNS')
      f.hooks.resolve = () => f.decision('offline')
    if (mode === 'changed assignment prompt during DNS') {
      f.hooks.resolve = () => {
        const record = f.ctx.state.executions.get('exec')
        const document = record.documents?.[0]
        if (!document) throw Error('Missing assigned document.')
        document.content = document.content.replace(
          'Review timing.',
          'Review power.',
        )
        f.ctx.state.executions.save(record)
      }
    }
    if (mode === 'changed checkpoint') {
      f.hooks.resolve = () => {
        const saved = f.checkpoint()
        if (!saved) throw Error('Missing saved proposal.')
        f.ctx.state.models.put({ ...saved, prompt: `${saved.prompt} ` })
      }
    }
    if (mode === 'cancelled during DNS') f.hooks.resolve = f.cancel
    if (mode === 'stale checkout after send') f.hooks.send = f.changeHead
    let turns = 0
    const result = f.run(async () => {
      turns++
      if (mode === 'stale assignment')
        f.ctx.state.tools.putInvocation({
          ...f.ctx.invocation,
          declarationId: 'different',
        })
      return proposal
    })
    if (mode === 'cancelled during DNS')
      await expect(result).rejects.toThrow('Fixture pause')
    else expect(await result).toMatchObject({ status: 'failed' })
    expect(turns).toBe(1)
    expect(f.dns).toHaveLength(mode === 'stale assignment' ? 0 : 1)
    expect(f.sends).toHaveLength(mode === 'stale checkout after send' ? 1 : 0)
    expect(f.checkpoint()?.history).toBeUndefined()
    expect(f.checkpoint()?.completedFinding).toBeUndefined()
  },
)

test.each(['GET', 'redirect', 'POST', 'fallback', 'literal IP'] as const)(
  'rejects a changed managed HEAD during %s target preparation before the affected send',
  async (mode) => {
    const f = await fixture()
    const later = mode === 'redirect' || mode === 'fallback'
    const search = mode === 'POST' || mode === 'fallback'
    const call = search
      ? { kind: 'search' as const, callId: 'call_search', query: 'Timing arcs' }
      : mode === 'literal IP'
        ? { ...nativeWeb, url: 'https://93.184.216.34/reference' }
        : nativeWeb
    f.hooks.resolve = () => {
      if (f.dns.length === (later ? 2 : 1)) f.changeHead()
    }
    if (mode === 'literal IP') {
      // There is no resolver callback for a literal; change HEAD immediately
      // after the real journal reserves the send and before target validation.
      const store = f.ctx.state.stepWeb
      const reserve = store.reserve.bind(store)
      const mocked = spyOn(store, 'reserve').mockImplementation((...args) => {
        const token = reserve(...args)
        f.changeHead()
        return token
      })
      cleanup.push(() => mocked.mockRestore())
    }
    f.hooks.respond = async () => ({
      text: '',
      type: 'text/plain',
      status: search ? 429 : 302,
      location: search ? undefined : 'https://other.public.example.com/next',
    })
    const record = f.ctx.state.executions.get(f.ctx.run.executionId)
    let attempts = 0
    const rejected = await f.run(async () => {
      attempts++
      return { ...proposal, nativeWeb: call }
    })
    expect(rejected).toMatchObject({
      status: 'failed',
      reason: 'Invalid or unauthorized tool request.',
    })
    expect(f.ctx.state.executions.get(f.ctx.run.executionId)).toEqual(record)
    expect(f.dns).toHaveLength(mode === 'literal IP' ? 0 : later ? 2 : 1)
    expect(f.sends).toHaveLength(later ? 1 : 0)
    expect(attempts).toBe(1)
    expect(f.ctx.state.usage.calls()).toHaveLength(1)
    expect(f.checkpoint()?.history).toBeUndefined()
    expect(f.checkpoint()?.completedFinding).toBeUndefined()
  },
  15000,
)

test.each(['feedback', 'request', 'omitted exchange', 'consent'] as const)(
  'reopened history fails closed with %s drift',
  async (mode) => {
    const f = await fixture()
    let sent = 0
    const held = await f.run(async () => {
      if (++sent === 1) return proposal
      throw new ModelFailure('auth')
    })
    expect(held).toMatchObject({ status: 'waiting' })
    f.reopen()
    const saved = f.checkpoint()
    const exchange = saved?.history?.[0]
    if (!saved || !exchange?.webBinding) throw Error('Missing web history.')
    if (mode === 'feedback') exchange.feedback = { result: 'Forged bytes' }
    if (mode === 'request') exchange.webBinding.requestId = saved.requestId
    if (mode === 'omitted exchange') saved.history = []
    if (mode === 'consent') f.decision('offline')
    f.ctx.state.models.put(saved)
    f.ctx.state.models.retry(saved.requestId)
    const rejected = await f.run(async () => {
      sent++
      return final
    })
    expect(rejected).toMatchObject({ status: 'failed' })
    expect(sent).toBe(2)
    expect(f.dns).toHaveLength(1)
    expect(f.sends).toHaveLength(1)
  },
)

test.each(['terminal', 'pending', 'redirect'] as const)(
  'reopen at the original proposal uses only terminal journal feedback (%s)',
  async (status) => {
    const f = await fixture()
    await expect(
      f.run(async () => {
        f.cancel()
        return proposal
      }),
    ).rejects.toThrow('Fixture pause')
    const binding = f.checkpoint()?.webBinding
    if (!binding) throw Error('Missing saved proposal binding.')
    const journal = f.ctx.state.stepWeb
    expect(journal.bind(binding).status).toBe('ready')
    const token = journal.reserve(binding, { hop: 0 }, 1)
    if (status === 'redirect') journal.settle(binding, token, 'redirect')
    if (status === 'terminal')
      journal.settle(binding, token, { kind: 'result', text: externalText })
    f.reopen()
    const prompts: string[] = []
    const result = await f.run(async ({ prompt }) => {
      prompts.push(prompt)
      return final
    })
    expect(result).toMatchObject({
      status: status === 'terminal' ? 'completed' : 'failed',
    })
    expect(prompts.map((prompt) => JSON.parse(prompt).history)).toEqual(
      status === 'terminal'
        ? [[{ nativeWeb, feedback: { result: externalText } }]]
        : [],
    )
    expect(f.dns).toEqual([])
    expect(f.sends).toEqual([])
  },
)

test.each(['declaration', 'startedAt', 'status', 'hold', 'type'] as const)(
  'Resume refuses a stale caller and preserves the replacement %s',
  async (mode) => {
    const f = await fixture()
    await expect(
      f.run(async () => {
        f.cancel()
        return proposal
      }),
    ).rejects.toThrow('Fixture pause')
    f.reopen()
    const saved = f.checkpoint()
    if (!saved?.nativeWeb) throw Error('Missing saved proposal.')
    const id = f.ctx.invocation.id
    const replacement = f.ctx.state.tools.invocation(id)
    if (mode === 'declaration') replacement.declarationId = 'other-entry'
    if (mode === 'startedAt') replacement.startedAt = 'replacement'
    if (mode === 'status') replacement.status = 'completed'
    if (mode === 'hold')
      replacement.heldRequest = {
        requestId: saved.requestId,
        connectionId: 'fixture',
        model: 'fixture/first',
        action: 'retry',
        reason: 'Competing hold.',
      }
    if (mode === 'type') replacement.type = 'tool'
    f.ctx.state.tools.putInvocation(replacement)
    const result = await f.run(async () => {
      throw Error('Unexpected model send.')
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'Invalid or unauthorized tool request.',
    })
    expect(f.ctx.state.tools.invocation(id)).toEqual(replacement)
    expect(f.checkpoint()).toEqual(saved)
    expect(f.ctx.state.usage.calls()).toHaveLength(1)
    expect(f.dns).toEqual([])
    expect(f.sends).toEqual([])
  },
)

test.each(['proposal', 'history'] as const)(
  'reopens the replacement invocation but rejects its inherited web %s',
  async (mode) => {
    const f = await fixture()
    let attempts = 0
    if (mode === 'proposal') {
      await expect(
        f.run(async () => {
          attempts++
          f.cancel()
          return proposal
        }),
      ).rejects.toThrow('Fixture pause')
      expect(f.checkpoint()?.nativeWeb).toEqual(nativeWeb)
    } else {
      const held = await f.run(async () => {
        if (++attempts === 1) return proposal
        throw new ModelFailure('auth')
      })
      expect(held.status).toBe('waiting')
      expect(f.checkpoint()?.history?.[0]?.nativeWeb).toEqual(nativeWeb)
      f.ctx.state.models.retry(f.checkpoint()?.requestId ?? '')
    }
    const original = f.ctx.state.tools.invocation(f.ctx.invocation.id)
    const replacement = { ...original, startedAt: '2100-01-01T00:00:00Z' }
    const saved = f.checkpoint()
    f.ctx.state.tools.putInvocation(replacement)
    f.reopen()
    expect(f.ctx.invocation).toEqual(replacement)
    const rejected = await f.run(async () => {
      attempts++
      return final
    })
    expect(rejected).toMatchObject({
      status: 'failed',
      reason: 'Invalid or unauthorized tool request.',
    })
    expect(f.checkpoint()).toEqual(saved)
    const effects = mode === 'history' ? 1 : 0
    expect(f.dns).toHaveLength(effects)
    expect(f.sends).toHaveLength(effects)
    expect(attempts).toBe(effects + 1)
    expect(f.ctx.state.usage.calls()).toHaveLength(effects + 1)
  },
)

test.each(['initial', 'proposal', 'history'] as const)(
  'two valid LLM tasks cannot exchange declaration authority (%s)',
  async (mode) => {
    const f = await fixture()
    if (mode === 'proposal') {
      await expect(
        f.run(async () => {
          f.cancel()
          return proposal
        }),
      ).rejects.toThrow('Fixture pause')
      f.reopen()
    }
    if (mode === 'history') {
      let attempts = 0
      const held = await f.run(async () => {
        if (++attempts === 1) return proposal
        throw new ModelFailure('auth')
      })
      expect(held).toMatchObject({ status: 'waiting' })
      f.ctx.state.models.retry(f.checkpoint()?.requestId ?? '')
    }
    const expectedCalls = f.ctx.state.usage.calls().length
    const expectedSends = f.sends.length
    const expectedDNS = f.dns.length
    const record = f.ctx.state.executions.get('exec')
    const step = record.flow.stages[0]?.steps[0]
    if (step?.taskFlow.runner !== 'builtin') throw Error('Missing STEP.')
    const alternate = { ...f.ctx.task, id: 'different-task' }
    step.tasks.push(alternate)
    step.taskFlow.invocations.push({
      ...f.ctx.declaration,
      id: 'different-entry',
      taskId: alternate.id,
    })
    f.ctx.state.executions.save(record)
    f.ctx.record = record
    f.ctx.step = step
    f.ctx.task = alternate
    f.ctx.invocation.taskId = alternate.id
    // Both IDs exist and both records match the caller in isolation. The
    // declaration still belongs to the original task, not the acting task.
    f.ctx.invocation.status = 'running'
    delete f.ctx.invocation.heldRequest
    f.ctx.state.tools.putInvocation(f.ctx.invocation)
    expect(webContext(f.ctx)).toBeUndefined()
    let sent = 0
    const send = async () => {
      sent++
      return final
    }
    if (mode === 'initial')
      expect(await f.run(send)).toMatchObject({ status: 'failed' })
    else
      await expect(
        requestModel(f.ctx, undefined, send, () => {}),
      ).rejects.toThrow('Invalid or unauthorized tool request.')
    expect(sent).toBe(0)
    expect(f.ctx.state.usage.calls()).toHaveLength(expectedCalls)
    expect(f.sends).toHaveLength(expectedSends)
    expect(f.dns).toHaveLength(expectedDNS)
  },
)

test('a native web proposal uses the ordinary turn window and stops before a 33rd model call', async () => {
  const f = await fixture()
  let turns = 0
  const held = await f.run(async () => {
    turns++
    return turns === 32
      ? proposal
      : { ...final, text: 'Q3_TOOL {"tool":"list"}' }
  })
  expect(held).toMatchObject({
    status: 'waiting',
    reason: expect.stringContaining('32-turn'),
  })
  expect(turns).toBe(32)
  expect(f.sends).toHaveLength(1)
  expect(f.checkpoint()?.turnWindow?.completed).toBe(32)
}, 15000)

test('the budget holds a web continuation after the original paid proposal', async () => {
  const f = await fixture()
  f.ctx.record.settings = [
    ['amount', { path: ['execution', 'llm_budget', 'amount'], value: 1 }],
    [
      'currency',
      { path: ['execution', 'llm_budget', 'currency'], value: 'USD' },
    ],
  ]
  f.ctx.state.executions.save(f.ctx.record)
  let attempts = 0
  const held = await f.run(async () => {
    attempts++
    return { ...proposal, charge: { amount: 1, currency: 'USD' } }
  })
  expect(held).toEqual({
    status: 'waiting',
    reason: 'Execution budget reached.',
  })
  expect(attempts).toBe(1)
  expect(f.sends).toHaveLength(1)
  expect(f.ctx.state.usage.calls()).toHaveLength(1)
  expect(f.checkpoint()?.history?.[0]).toMatchObject({
    nativeWeb,
    feedback: { result: externalText },
  })
})
