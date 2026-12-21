import type {
  ExecuteRequest,
  ExecutionApi,
  ExecutionPreview,
  ExecutionState,
  StepRun,
  StepStatus,
} from '../execution'
import type { ResolvedFlow, StepInstanceId } from '../workflow'
import {
  flow,
  modules,
  now,
  sections,
  synthesisSections,
  utilization,
} from './fixtures/uart'
import { captureSettings, checkPausedSettings } from './settings'
import { fail, need, page, type State, same } from './state'
import { resolve } from './workflow'

export function refresh(s: State, state = need(s.current)) {
  const p = state.execution.progress
  for (const status of [
    'pending',
    'running',
    'completed',
    'waiting',
    'blocked',
    'failed',
    'paused',
    'skipped',
  ] as const)
    p[status] = Object.values(state.steps).filter(
      (step) => step.status === status,
    ).length
  if (state.execution.status !== 'stale') {
    state.execution.status = p.running
      ? 'running'
      : p.paused
        ? 'paused'
        : p.waiting
          ? 'waiting'
          : p.blocked
            ? 'blocked'
            : p.failed
              ? 'failed'
              : p.pending
                ? 'running'
                : 'completed'
    if (['completed', 'failed'].includes(state.execution.status))
      state.execution.finishedAt = now
  }
  s.change('execution', 'tools')
}
export function startCall(
  s: State,
  run: StepRun,
  retryOf: string | null = null,
) {
  const task = need(s.tasks.find((t) => t.stepRunId === run.id))
  const id = s.id('call')
  task.toolCallIds.push(id)
  s.calls.unshift({
    id,
    executionId: run.executionId,
    stepId: run.stepId,
    taskInvocationId: task.id,
    tool: task.taskId,
    worktree: run.worktree,
    retryOf,
    cpuCores: 1.2,
    ramBytes: 134217728,
    readBytesPerSecond: 1024,
    writeBytesPerSecond: 512,
    status: 'running',
    statusAt: now,
    lastLogAt: now,
    progress: null,
    waitReason: null,
    actions: ['interrupt'],
    startedAt: now,
    endedAt: null,
    exitCode: null,
    errors: null,
    warnings: null,
  })
  s.logs.set(id, [
    `Starting ${task.taskId}`,
    'Reading rtl/uart.sv',
    'Checking UART interface',
  ])
  return need(s.calls[0])
}
export function setRun(s: State, run: StepRun, status: StepStatus) {
  const state = need(
    s.executions.find((e) => e.execution.id === run.executionId),
  )
  run.status = status
  run.freshness = status === 'completed' ? 'fresh' : 'missing'
  run.finishedAt = ['completed', 'failed', 'skipped'].includes(status)
    ? now
    : null
  Object.assign(need(state.steps[run.stepId]), {
    status,
    currentRunId: run.id,
    freshness: run.freshness,
  })
  const task = need(s.tasks.find((t) => t.stepRunId === run.id))
  task.status = status
  task.finishedAt = run.finishedAt
  const call = s.calls.find((c) => c.taskInvocationId === task.id && !c.endedAt)
  if (call)
    Object.assign(call, {
      status,
      endedAt: status === 'paused' ? now : run.finishedAt,
      exitCode: status === 'completed' ? 0 : status === 'failed' ? 1 : null,
      actions: status === 'running' ? ['interrupt'] : [],
    })
  s.activities.push({
    id: s.id('activity'),
    executionId: run.executionId,
    stepId: run.stepId,
    stepRunId: run.id,
    toolCallId: call?.id,
    timestamp: now,
    level: status === 'failed' ? 'error' : 'info',
    message:
      status === 'running'
        ? 'Started'
        : status.charAt(0).toUpperCase() + status.slice(1),
  })
  if (
    status === 'completed' &&
    !s.results.some((r) => r.ref.stepRunId === run.id)
  ) {
    const outputs = need(
      s.recorded
        .get(run.executionId)
        ?.stages.flatMap((stage) => stage.steps)
        .find((step) => step.id === run.stepId),
    ).outputs
    const items = outputs.flatMap((artifactId) => {
      const artifact = need(
        s.fixture.resolved.artifacts.find((a) => a.id === artifactId),
      )
      const { view } = artifact
      const path = need(artifact.paths[0])
      if (view?.kind === 'sections' && view.review)
        return (artifactId === 'synth' ? synthesisSections : sections)
          .filter((section) => section.content.trim())
          .map(({ id, title, revision }) => ({
            artifactId,
            itemId: id,
            label: title,
            itemRevision: revision,
            path,
          }))
      if (view?.kind === 'table' && view.review)
        return (artifactId === 'utilization' ? utilization : modules).map(
          ({ module }) => ({
            artifactId,
            itemId: module,
            label: module,
            itemRevision: run.revision,
            path,
          }),
        )
      return []
    })
    if (!s.flowDemo && !items.length) {
      const artifactId = need(outputs[0])
      items.push({
        artifactId,
        itemId: 'review',
        itemRevision: run.revision,
        path: need(
          s.fixture.resolved.artifacts.find((a) => a.id === artifactId)
            ?.paths[0],
        ),
        label: `Verify ${artifactId}`,
      })
    }
    const blockingTickets = s.tickets
      .filter(
        (t) =>
          t.context.stepRunId === run.id && t.blocking && t.status !== 'done',
      )
      .map((t) => t.id)
    const ref = { stepRunId: run.id, revision: run.revision }
    s.results.unshift({
      ref,
      stepId: run.stepId,
      gate: need(state.delegation.find((step) => step.stepId === run.stepId))
        .gate,
      outputs: outputs.map((artifactId) => ({
        flow: state.execution.flow,
        artifactId,
        revision: run.revision,
      })),
      blockingTickets,
      review: {
        total: items.length,
        remaining: items.length,
        byArtifact: [...new Set(items.map((i) => i.artifactId))].map(
          (artifactId) => {
            const total = items.filter(
              (i) => i.artifactId === artifactId,
            ).length
            return { artifactId, total, remaining: total }
          },
        ),
      },
      approval: null,
      canApprove: items.length === 0 && !blockingTickets.length,
      repairStarted: false,
    })
    for (const item of items)
      s.items.push({
        ...item,
        result: ref,
        confirmedAt: null,
        tickets: [],
      })
  }
}
export function begin(
  s: State,
  state: ExecutionState,
  id: StepInstanceId,
  status: StepStatus,
  work?: Pick<StepRun, 'workId' | 'worktree'>,
) {
  const step = need(
    need(s.recorded.get(state.execution.id))
      .stages.flatMap((x) => x.steps)
      .find((x) => x.id === id),
  )
  const task = need(step.tasks[0])
  const run: StepRun = {
    id: s.id('run'),
    executionId: state.execution.id,
    workId: work?.workId ?? s.id('work'),
    worktree: work?.worktree ?? `${s.root}/work/${id}`,
    freshness: 'missing',
    stepId: id,
    status,
    revision: s.id('rev'),
    startedAt: now,
    finishedAt: null,
  }
  s.runs.unshift(run)
  s.tasks.push({
    id: s.id('task'),
    stepRunId: run.id,
    taskId: task.id,
    declarationId: task.id,
    type: task.type,
    status,
    startedAt: now,
    finishedAt: null,
    toolCallIds: [],
  })
  if (task.type === 'tool') startCall(s, run)
  setRun(s, run, status)
  return run
}
export function reachable(
  flow: ResolvedFlow,
  start: StepInstanceId,
  direction: 'from' | 'to',
) {
  const ids = new Set([start])
  for (const id of ids) {
    for (const edge of flow.dependencies) {
      if (edge[direction] === id)
        ids.add(direction === 'from' ? edge.to : edge.from)
    }
  }
  return ids
}
function plan(s: State, r: ExecuteRequest): ExecutionPreview {
  const mode = r.mode ?? 'default'
  if (!['default', 'manual', 'auto', 'unattended'].includes(mode))
    fail('VALIDATION_ERROR', 'Invalid execution mode')
  const flow = resolve(s, r.flow)
  const steps = flow.stages.flatMap((x) => x.steps)
  const scope = r.scope ?? { type: 'all' }
  const from = 'from' in scope ? reachable(flow, scope.from, 'from') : null
  const to = 'to' in scope ? reachable(flow, scope.to, 'to') : null
  const selected = steps.filter(
    ({ id }) => (!from || from.has(id)) && (!to || to.has(id)),
  )
  if (!selected.length)
    fail('VALIDATION_ERROR', 'Unknown or unreachable execution range')
  return {
    id: s.id('plan'),
    mode,
    flow: r.flow,
    scope,
    force: r.force ?? false,
    blockers: [],
    steps: selected.map(({ id, gate: configured }) => {
      const gate = mode === 'default' ? configured : mode
      const step = { stepId: id, action: 'run' as const }
      switch (gate) {
        case 'manual':
          return { ...step, gate, approval: false, questions: false }
        case 'auto':
          return { ...step, gate, approval: true, questions: false }
        case 'unattended':
          return { ...step, gate, approval: true, questions: true }
        default:
          return fail('VALIDATION_ERROR', 'Invalid gate')
      }
    }),
  }
}
function launch(s: State, p: ExecutionPreview, seed = false) {
  const id = s.id('execution')
  const state: ExecutionState = {
    execution: {
      id,
      flow: p.flow,
      mode: p.mode,
      scope: p.scope,
      status: 'running',
      startedAt: now,
      finishedAt: null,
      progress: {
        total: p.steps.length,
        completed: 0,
        running: 0,
        waiting: 0,
        blocked: 0,
        failed: 0,
        pending: 0,
        paused: 0,
        skipped: 0,
      },
    },
    steps: {},
    delegation: p.steps,
  }
  captureSettings(s, id)
  s.executions.unshift(state)
  s.recorded.set(id, structuredClone(resolve(s, p.flow)))
  for (const { stepId } of p.steps)
    state.steps[stepId] = {
      status: 'pending',
      freshness: 'missing',
      currentRunId: null,
      reused: false,
    }
  if (!seed) begin(s, state, need(p.steps[0]).stepId, 'running')
  return state
}
export function seed(s: State) {
  if (!s.selected) return
  const state = launch(s, plan(s, { flow }), true)
  const executionId = state.execution.id
  const demo = s.flowDemo
  const rtl = demo
    ? { workId: s.id('work'), worktree: `${s.root}/work/rtl` }
    : undefined
  const spec = begin(s, state, 'rtl.spec', 'completed', rtl)
  const run = begin(s, state, 'rtl.generate', 'completed', rtl)
  for (const result of s.results) {
    if (s.scenario === 'waiting' && result.ref.stepRunId === run.id) continue
    if (
      demo &&
      result.ref.stepRunId === spec.id &&
      s.scenario !== 'review-read-only'
    ) {
      for (const item of s.items) {
        if (
          item.result !== result.ref ||
          !['baud-rate', 'transmit-handshake'].includes(item.itemId)
        )
          continue
        item.confirmedAt = now
        result.review.remaining--
        need(result.review.byArtifact[0]).remaining--
      }
      continue
    }
    result.approval = {
      actor: 'user',
      authorization: null,
      result: result.ref,
      approvedAt: now,
      evidence: [],
    }
    result.review.remaining = 0
    for (const group of result.review.byArtifact) group.remaining = 0
    for (const item of s.items)
      if (item.result === result.ref) item.confirmedAt = now
  }
  s.usage.push({
    id: 'usage-1',
    requestId: 'request-1',
    owner: 'step',
    flow,
    stepId: spec.stepId,
    stepRunId: spec.id,
    taskInvocationId: need(s.tasks[0]).id,
    executionId,
    sessionId: s.session.id,
    connectionId: 'demo',
    modelId: 'uart',
    tokens: { input: 10000, output: 2000 },
    dispatchedAt: now,
    cost: {
      kind: 'estimated',
      amount: 0.018,
      basis: 'connection',
      source: 'Demo',
      rates: { currency: 'USD', input: 1, output: 4 },
    },
  })
  if (s.scenario === 'waiting') {
    const context = {
      stepRunId: run.id,
      workId: run.workId,
      revision: run.revision,
    }
    const requester = { type: 'step', stepId: run.stepId } as const,
      recipient = { type: 'user' } as const
    const content = 'Should the UART enable parity?'
    s.tickets.push({
      id: 'parity',
      title: 'UART parity',
      flow,
      executionId,
      context,
      requester,
      recipient,
      description: content,
      blocking: true,
      needsUserReply: true,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      evidence: [],
      openQuestions: ['q1'],
      queuedAt: null,
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
    })
    s.questions.push({
      id: 'q1',
      ticketId: 'parity',
      messageId: 'm1',
      context,
      asker: requester,
      recipient,
      content,
      blocking: true,
      evidence: [],
      status: 'open',
    })
    s.messages.push({
      id: 'm1',
      ticketId: 'parity',
      sender: requester,
      recipients: [recipient],
      mentions: [],
      content,
      createdAt: now,
      context,
      questionId: 'q1',
      answers: [],
    })
    need(s.results[0]).blockingTickets = ['parity']
    need(state.steps[run.stepId]).status = 'waiting'
  } else {
    begin(
      s,
      state,
      'dv.lint',
      s.scenario === 'failed'
        ? 'failed'
        : s.scenario === 'stale'
          ? 'paused'
          : 'running',
    )
    if (s.scenario === 'failed') {
      const call = need(s.calls[0])
      call.errors = 1
      s.append(call.id, 'Error: width mismatch at uart.sv:8')
      need(
        s.activities.find(
          (a) => a.toolCallId === call.id && a.level === 'error',
        ),
      ).message = 'UART width mismatch'
    } else if (demo) {
      run.freshness = 'stale'
      const repair = begin(s, state, 'rtl.generate', 'completed', {
        workId: s.id('work'),
        worktree: `${s.root}/work/repair`,
      })
      const lint = need(s.calls.find((c) => c.stepId === 'dv.lint'))
      need(s.logs.get(lint.id)).push('Warning: unused signal tx_debug')
      lint.warnings = 1
      const started = need(s.activities.find((a) => a.toolCallId === lint.id))
      s.activities.push({
        ...started,
        id: s.id('activity'),
        level: 'warning',
        message: 'Unused signal tx_debug',
      })
      const simulation = begin(s, state, 'dv.sim', 'running', repair)
      const first = need(s.calls.find((c) => c.stepId === 'dv.sim'))
      Object.assign(first, {
        status: 'failed',
        endedAt: now,
        exitCode: 1,
        actions: [],
      })
      need(s.logs.get(first.id)).push('Timeout waiting for reset')
      s.activities.push({
        id: `failed-${first.id}`,
        executionId,
        stepId: simulation.stepId,
        stepRunId: simulation.id,
        toolCallId: first.id,
        timestamp: now,
        level: 'error',
        message: 'Timed out waiting for reset',
      })
      const retry = startCall(s, simulation, first.id)
      need(s.logs.get(retry.id)).push(
        ...Array.from(
          { length: 640 },
          (_, i) => `UART loopback frame ${i + 1} passed`,
        ),
      )
      const synth = begin(s, state, 'impl.synth', 'completed', repair)
      const result = need(s.results.find((r) => r.ref.stepRunId === synth.id))
      const items = s.items.filter((i) => i.result === result.ref)
      for (const item of items) {
        if (
          item.itemId === 'area-budget' ||
          (item.itemId.startsWith('uart_bank_') &&
            !['uart_bank_02', 'uart_bank_27', 'uart_bank_31'].includes(
              item.itemId,
            ))
        ) {
          item.confirmedAt = now
          result.review.remaining--
          need(
            result.review.byArtifact.find(
              (g) => g.artifactId === item.artifactId,
            ),
          ).remaining--
        }
      }
      for (const [owner, itemId, content, blocking] of [
        [
          spec,
          'frame-format',
          'Should the receiver accept back-to-back frames without an idle bit?',
          false,
        ],
        [
          synth,
          'clock-constraints',
          'Is the divider included in the timing constraints?',
          false,
        ],
        [
          synth,
          'uart_bank_27',
          'Verify register count before sign-off.',
          s.scenario === 'review-blocked',
        ],
      ] as const) {
        const item = need(
          s.items.find(
            (i) => i.result.stepRunId === owner.id && i.itemId === itemId,
          ),
        )
        const id = s.id('ticket')
        const context = {
          stepRunId: owner.id,
          workId: owner.workId,
          revision: owner.revision,
        }
        const requester = { type: 'user' } as const
        const recipient = { type: 'step', stepId: owner.stepId } as const
        item.tickets.push(id)
        if (blocking) result.blockingTickets.push(id)
        s.tickets.push({
          id,
          title: content,
          description: content,
          flow,
          executionId,
          context,
          requester,
          recipient,
          status: 'open',
          blocking,
          needsUserReply: false,
          createdAt: now,
          updatedAt: now,
          openQuestions: [],
          evidence: [],
          queuedAt: null,
          discussionTurns: 0,
          repairRounds: 0,
          escalation: null,
          feedback: {
            intent: blocking ? 'request_changes' : 'discuss',
            target: {
              kind: 'output',
              artifactId: item.artifactId,
              path: item.path,
              artifactRevision: owner.revision,
              item: { itemId, itemRevision: item.itemRevision },
            },
          },
        })
        s.messages.push({
          id: s.id('message'),
          ticketId: id,
          sender: requester,
          recipients: [recipient],
          content,
          createdAt: now,
          context,
          mentions: [],
          answers: [],
        })
      }
      begin(s, state, 'impl.timing', 'completed', repair)
      s.issues.push({
        id: 'formal-source',
        code: 'UNTRUSTED_SOURCE',
        severity: 'error',
        affected: 'Formal Verification',
        message: 'External source requires trust',
        scope: { flow, executionId, stepIds: ['dv.formal'] },
        target: {
          kind: 'source',
          source: `${s.root}/.q3studio/tools/formal.ts`,
          revision: 'demo-7',
          stepIds: ['dv.formal'],
        },
        actions: ['trust', 'deny'],
      })
      Object.assign(need(state.steps['dv.formal']), {
        status: 'blocked',
        reason: 'External source requires trust',
      })
    } else if (s.scenario === 'stale')
      Object.assign(state.execution, {
        status: 'stale',
        reason: 'Execution settings changed',
      })
    else begin(s, state, 'dv.sim', 'running')
  }
  refresh(s)
}
export function execution(s: State): ExecutionApi {
  const get = (id: string) =>
    need(s.executions.find((e) => e.execution.id === id))
  function toggle(id: string, pause: boolean) {
    const state = get(id)
    if (
      state !== s.current ||
      !(pause ? ['running', 'waiting', 'blocked'] : ['paused']).includes(
        state.execution.status,
      )
    )
      fail('CONFLICT', 'Execution changed')
    if (!pause && checkPausedSettings(s)) {
      s.change('execution')
      fail('CONFLICT', 'Execution settings changed')
    }
    for (const run of s.runs.filter(
      (r) =>
        r.executionId === id && r.status === (pause ? 'running' : 'paused'),
    )) {
      const task = need(s.tasks.find((t) => t.stepRunId === run.id))
      if (!pause && task.type === 'tool')
        startCall(s, run, need(task.toolCallIds.at(-1)))
      setRun(s, run, pause ? 'paused' : 'running')
    }
    refresh(s, state)
    if (pause) {
      state.execution.status = 'paused'
      checkPausedSettings(s)
      s.change('execution')
    }
  }
  const preview = async (r: ExecuteRequest) => {
    const p = plan(s, r)
    s.previews.set(p.id, p)
    return p
  }
  return {
    preview,
    execute: async ({ previewId }) => {
      const p =
        s.previews.get(previewId) ??
        fail('CONFLICT', 'Refresh the execution preview')
      const current = s.current?.execution
      if (
        current &&
        (current.status === 'running' ||
          current.status === 'waiting' ||
          current.status === 'blocked')
      )
        return {
          outcome: 'already_running',
          executionId: current.id,
          status: current.status,
        }
      s.previews.delete(previewId)
      const state = launch(s, p)
      if (current?.status === 'paused' || current?.status === 'stale') {
        Object.assign(current, { status: 'superseded', finishedAt: now })
      }
      refresh(s, state)
      return { outcome: 'started', executionId: state.execution.id }
    },
    pause: async (id) => toggle(id, true),
    resume: async (id) => toggle(id, false),
    getState: async (id) => get(id),
    getResolvedFlow: async (id) => need(s.recorded.get(id)),
    listExecutions: async (r) =>
      page(
        s.executions
          .map((e) => e.execution)
          .filter((e) => same(r.flow, e.flow)),
        r,
      ),
    listStepRuns: async (r) =>
      page(
        s.runs.filter(
          (x) =>
            x.executionId === r.executionId &&
            (r.stepId === undefined || x.stepId === r.stepId),
        ),
        r,
      ),
    getStepRun: async (id) => need(s.runs.find((x) => x.id === id)),
    listInvocations: async (r) =>
      page(
        s.tasks.filter((t) => t.stepRunId === r.stepRunId),
        r,
      ),
    listActivities: async (r) =>
      page(
        s.activities.filter((a) => a.executionId === r.executionId),
        r,
      ),
    getDefinitionUpdate: async (key) =>
      s.update && same(s.update.flow, key) ? s.update : null,
    resolveDefinitionUpdate: async (r) => {
      if (s.update?.revision !== r.revision || !same(s.update.flow, r.flow))
        fail('CONFLICT', 'Update changed')
      const update = s.update
      s.update = null
      if (r.action === 'later') return null
      const p = await preview(r)
      p.scope = {
        type: 'update',
        revision: r.revision,
        affectedSteps: update.affectedSteps,
      }
      return p
    },
  }
}
