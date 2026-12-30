import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResolvedStep } from '../../src/api/workflow'
import {
  BudgetHold,
  offlineTicketStepDispatch,
  ticketStepDispatch,
} from '../../src/server/assistant/model'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import {
  completedFinding,
  type FindingOrigin,
  findingsDigest,
  scopeReceipt,
} from '../../src/server/persistence/model-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import { buildPrompt } from '../../src/server/runtime/models/context'
import { dispatchModel } from '../../src/server/runtime/models/dispatch'
import {
  holdAtTurnLimit,
  requestModel,
} from '../../src/server/runtime/models/requests'
import { turnPrompt } from '../../src/server/runtime/models/turn'
import {
  type ModelContext,
  ModelFailure,
  type ModelInput,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import { usage } from '../../src/server/runtime/usage'

let ctx: ModelContext
let controller: AbortController
const reply = { text: 'done', tokens: { input: 0, output: 2 } }
const success: ModelSend = async () => reply
const request = (send: ModelSend = success, notify = () => {}) =>
  requestModel(ctx, 'fixture', send, notify)

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'q3-model-requests-'))
  const state = ProjectState.open(root)
  controller = new AbortController()
  const scope = { type: 'all' as const }
  const key = { id: 'demo', source: { kind: 'project' as const } }
  const task: ModelContext['task'] = {
    type: 'llm',
    id: 'write',
    read: [],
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
  const step: ResolvedStep = {
    id: 'stage.edit',
    definition: { kind: 'step', ...key },
    path: 'STEP.md',
    displayName: 'Edit',
    parameters: {},
    outputs: [],
    inputs: [],
    modifies: [],
    gate: 'manual',
    model: null,
    tasks: [task],
    taskFlow: { runner: 'builtin', invocations: [declaration] },
    checks: [],
  }
  const run: ModelContext['run'] = {
    id: 'run',
    executionId: 'exec',
    workId: 'work',
    worktree: root,
    revision: 'base',
    stepId: step.id,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    freshness: 'missing',
  }
  const record: ExecutionRecord = {
    flow: {
      key,
      displayName: 'Demo',
      stages: [],
      artifacts: [],
      dependencies: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    target: { branch: 'main', commit: 'base' },
    settings: [['model', { path: ['llm', 'model'], value: 'team/org/model' }]],
    activities: [],
    capacity: 1,
    version: 0,
    preview: {
      flow: key,
      id: 'p',
      mode: 'default',
      scope,
      force: false,
      steps: [],
      blockers: [],
    },
    state: {
      execution: {
        id: 'exec',
        status: 'running',
        mode: 'default',
        flow: key,
        scope,
        startedAt: 'now',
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
        'stage.edit': {
          status: 'running',
          currentRunId: 'run',
          freshness: 'fresh',
          reused: false,
        },
      },
      delegation: [],
    },

    runs: [run],
  }
  state.executions.start(record)
  const invocation: ModelContext['invocation'] = {
    id: 'inv',
    stepRunId: run.id,
    type: 'llm',
    toolCallIds: [],
    taskId: task.id,
    declarationId: declaration.id,
    status: 'running',
    startedAt: run.startedAt,
    finishedAt: null,
  }
  state.tools.putInvocation(invocation)
  ctx = {
    root,
    state,
    record,
    run,
    task,
    step,
    declaration,
    invocation,
    signal: controller.signal,
  }
})
afterEach(() => {
  ctx.state.close()
  rmSync(ctx.root, { recursive: true, force: true })
})
function reopen(invocationId = 'inv') {
  ctx.state.close()
  ctx.state = ProjectState.open(ctx.root)
  ctx.invocation = ctx.state.tools.invocation(invocationId)
  controller = new AbortController()
  ctx.signal = controller.signal
}

function captureModelDocuments({ state, record, step }: ModelContext) {
  const stage = {
    id: 'stage',
    definition: { ...record.flow.key, kind: 'stage' as const },
    displayName: 'Stage',
    parameters: {},
    steps: [step],
  }
  record.flow.stages = [stage]
  record.documents = [stage.definition, step.definition].map((key) => ({
    key,
    displayName: key.id,
    readOnly: false,
    path: 'fixture.md',
    revision: 'base',
    content:
      key.kind === 'stage'
        ? '<!-- SYSTEM PROMPT -->\nReview reset behavior.\n<!-- /SYSTEM PROMPT -->'
        : '<!-- write -->\nCheck reset.\n<!-- /write -->',
  }))
  state.executions.save(record)
}

function ticketRequest(
  send: ModelSend,
  options: Parameters<ReturnType<typeof ticketStepDispatch>>[5],
  mode: 'web' | 'offline' = 'web',
) {
  const { state, record, run, signal } = ctx
  const dispatch =
    mode === 'web' ? ticketStepDispatch : offlineTicketStepDispatch
  return dispatch(state, usage(state), send, () => {})(
    {
      owner: 'step',
      executionId: run.executionId,
      stepId: run.stepId,
      stepRunId: run.id,
      flow: record.flow.key,
      taskInvocationId: 'discussion:reply',
    },
    'team/org/model',
    JSON.stringify({
      instructions: 'Reply with findings.',
      step_session_id: 'session',
      discussion: {
        actor: run.stepId,
        replyTo: 'message',
        ticket: { id: 'ticket' },
      },
    }),
    signal,
    'discussion-request',
    options,
  )
}

test('offline ticket authority never opts into tools or bills a denied request', async () => {
  let calls = 0
  const send: ModelSend = async (input) => {
    calls++
    expect(input).not.toHaveProperty('promptKind')
    expect(input).not.toHaveProperty('nativeWeb')
    expect(input).not.toHaveProperty('nativeRead')
    return {
      text: '',
      nativeWeb: {
        kind: 'fetch',
        callId: 'offline',
        url: 'https://example.org/',
      },
      tokens: { input: 3 },
    }
  }
  await expect(
    ticketRequest(send, { authorize: () => false }, 'offline'),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  expect(calls).toBe(0)
  expect(ctx.state.usage.calls()).toEqual([])
  await expect(
    ticketRequest(send, { authorize: () => true }, 'offline'),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(calls).toBe(1)
  expect(ctx.state.usage.calls()).toMatchObject([{ tokens: { input: 3 } }])
})

test('an offline ticket retry checks authority again after the retry observer', async () => {
  let authorized = true
  let calls = 0
  const request = ticketRequest(
    async () => {
      calls++
      throw new ModelFailure(
        'retry',
        new Date(Date.now() + 100).toISOString(),
        { tokens: { input: 1 } },
      )
    },
    {
      authorize: () => authorized,
      onRetryWait: (wait) => {
        if (wait === null) authorized = false
      },
    },
    'offline',
  )
  await expect(request).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  expect(authorized).toBe(false)
  expect(calls).toBe(1)
  expect(ctx.state.usage.calls()).toMatchObject([{ tokens: { input: 1 } }])
})

test('a timed ticket retry uses the current selection and reasoning but keeps its request ID', async () => {
  const { state, run } = ctx
  const select = (model: string, variant: string) =>
    state.models.setStepSelection(run.executionId, run.stepId, {
      model,
      variant,
    })
  select('first/vendor/model', 'high')
  const inputs: ModelInput[] = []
  let retryAt = ''
  const result = await ticketRequest(
    async (input) => {
      inputs.push(input)
      if (inputs.length === 1) {
        retryAt = new Date(Date.now() + 100).toISOString()
        throw new ModelFailure('retry', retryAt, { tokens: { input: 9 } })
      }
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(retryAt))
      return reply
    },
    {
      authorize: () => true,
      onRetryWait: (hold) => {
        if (hold) {
          expect(hold).toMatchObject({
            action: 'wait',
            requestId: 'discussion-request',
            model: 'first/vendor/model',
            retryAt,
          })
          select('second/new/model', 'low')
        }
      },
    },
  )
  expect(result).toEqual({ kind: 'text', text: reply.text })
  expect(inputs).toMatchObject([
    { connectionId: 'first', modelId: 'vendor/model', variant: 'high' },
    { connectionId: 'second', modelId: 'new/model', variant: 'low' },
  ])
  expect(state.usage.getQuota('first').status).toBe('rate_limited')
  const calls = state.usage.calls()
  expect(new Set(calls.map(({ id }) => id)).size).toBe(2)
  for (const [connectionId, modelId, tokens] of [
    ['first', 'vendor/model', { input: 9 }],
    ['second', 'new/model', reply.tokens],
  ]) {
    expect(calls).toContainEqual(
      expect.objectContaining({
        connectionId,
        modelId,
        tokens,
        requestId: 'discussion-request',
        taskInvocationId: 'discussion:reply',
      }),
    )
  }
})

test.each(['revoked', 'cancelled', 'budget'] as const)(
  'a timed ticket retry does not send again when %s, but retains the paid attempt',
  async (outcome) => {
    const { state } = ctx
    const charge = { currency: 'USD', amount: 1 }
    if (outcome === 'budget')
      state.usage.setBudget('exec', { limit: charge, revision: 'initial' })
    let assigned = true
    let sends = 0
    let waits = 0
    const reason = new Error('Cancelled while waiting.')
    const pending = ticketRequest(
      async () => {
        sends++
        throw new ModelFailure(
          'retry',
          new Date(Date.now() + 100).toISOString(),
          {
            tokens: { input: 3 },
            charge,
          },
        )
      },
      {
        authorize: () => assigned,
        onRetryWait: (hold) => {
          if (!hold) return
          waits++
          if (outcome === 'revoked') assigned = false
          if (outcome === 'cancelled') controller.abort(reason)
        },
      },
    )
    if (outcome === 'revoked')
      await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    else if (outcome === 'cancelled') await expect(pending).rejects.toBe(reason)
    else {
      const held = await pending.catch((error: unknown) => error)
      expect(held).toBeInstanceOf(BudgetHold)
      expect(held).toMatchObject({
        request: { action: 'wait', requestId: 'discussion-request' },
        retries: 1,
      })
    }
    expect(waits).toBe(1)
    expect(sends).toBe(1)
    expect(state.usage.calls()).toMatchObject([
      {
        requestId: 'discussion-request',
        tokens: { input: 3 },
        cost: { kind: 'reported', charge },
      },
    ])
  },
)

test('ordinary dispatch tags the transport input but persists the complete logical JSON', async () => {
  const origin: FindingOrigin = {
    step_session_id: 'session',
    step: ctx.step.id,
    flow_execution_id: ctx.run.executionId,
    step_run_id: ctx.run.id,
    invocation_id: ctx.invocation.id,
    task_id: ctx.task.id,
    run_entry: ctx.declaration.id,
    worktree_id: ctx.run.workId,
    origin_head_revision: ctx.run.revision,
    completed_at: new Date().toISOString(),
  }
  const prompt = JSON.stringify({
    kind: 'invocation',
    step_session_id: origin.step_session_id,
    step: origin.step,
    flow_execution_id: origin.flow_execution_id,
    work_id: origin.worktree_id,
    workspace: {
      worktree_id: origin.worktree_id,
      head_revision: origin.origin_head_revision,
    },
    access: {},
    assignment: {
      step_run_id: origin.step_run_id,
      invocation_id: origin.invocation_id,
      task_id: origin.task_id,
      run_entry: origin.run_entry,
      system_prompt: 'Stage policy',
      prompt: 'Edit the file.',
    },
    evidence: [],
  })
  const inputs: ModelInput[] = []
  const send: ModelSend = async (input) => {
    inputs.push(input)
    if (inputs.length === 1)
      throw new ModelFailure('retry', new Date().toISOString())
    return reply
  }
  expect(await requestModel(ctx, prompt, send, () => {})).toEqual({
    text: 'done',
  })
  expect(
    inputs.map(({ promptKind, prompt }) => ({ promptKind, prompt })),
  ).toEqual(
    Array.from({ length: 2 }, () => ({ promptKind: 'ordinary-step', prompt })),
  )
  reopen()
  const checkpoint = ctx.state.models.get('inv')
  if (!checkpoint) throw Error('Missing checkpoint.')
  expect(checkpoint.prompt).toBe(prompt)
  expect(checkpoint.responseBinding).toEqual(expect.any(String))
  expect(checkpoint.completedFinding).toBeUndefined()
  expect(await requestModel(ctx, prompt, send, () => {})).toEqual({
    text: 'done',
  })
  expect(inputs).toHaveLength(2)
  const store = ctx.state.models
  for (const stale of [
    { ...checkpoint, responseBinding: undefined },
    { ...checkpoint, text: 'modified response' },
    { ...checkpoint, requestId: 'another request' },
    {
      ...checkpoint,
      prompt: prompt.replace('Stage policy', 'modified policy'),
    },
  ]) {
    store.put(stale)
    store.rememberFinding(origin, stale.text ?? '', 'done')
    expect(store.get('inv')?.completedFinding).toBeUndefined()
  }
  store.put(checkpoint)
  store.rememberFinding({ ...origin, run_entry: 'wrong entry' }, 'done', 'done')
  expect(store.get('inv')?.completedFinding).toBeUndefined()
  store.rememberFinding(origin, 'done', 'done')
  const saved = store.get('inv')
  if (!saved) throw Error('Missing final checkpoint.')
  expect(completedFinding(saved, origin)).toEqual({
    ...origin,
    response: 'done',
  })
  expect(
    completedFinding(saved, { ...origin, task_id: 'another' }),
  ).toBeUndefined()
  store.followUp('inv', { error: 'not a final response' })
  expect(store.get('inv')?.responseBinding).toBeUndefined()
  expect(store.get('inv')?.completedFinding).toBeUndefined()
})

test('a repair association keeps the original prompt untagged even if JSON looks ordinary', async () => {
  ctx.task.read = ['fixture-input']
  ctx.record.repairs = {
    [ctx.run.id]: {
      ticketId: 'repair',
      original: {
        stepRunId: ctx.run.id,
        revision: ctx.run.revision,
      },
      stopped: [],
      kept: [],
    },
  }
  const prompt = '{"kind":"invocation","assignment":{"system_prompt":"data"}}'
  const inputs: ModelInput[] = []
  ctx.state.models.setStepSelection(ctx.run.executionId, ctx.run.stepId, {
    model: 'repair-model/vendor/fix',
    variant: 'medium',
  })
  expect(
    await requestModel(
      ctx,
      prompt,
      async (input) => {
        inputs.push(input)
        return reply
      },
      () => {},
    ),
  ).toEqual({ text: 'done' })
  expect(inputs).toHaveLength(1)
  expect(inputs[0]).toMatchObject({
    connectionId: 'repair-model',
    modelId: 'vendor/fix',
    variant: 'medium',
  })
  expect(inputs[0]?.promptKind).toBeUndefined()
  expect(inputs[0]?.nativeRead).toBeUndefined()
  expect(inputs[0]?.prompt).toBe(prompt)
  expect(ctx.state.models.get('inv')?.responseBinding).toBeUndefined()
})

test.each([
  'legacy',
  'reconnect',
  'selection',
  'drift',
  'pre-compaction',
  'pre-compaction-drift',
] as const)(
  'first repair hold preserves its historical scope across reopen (%s)',
  async (mode) => {
    const { state, record, step } = ctx
    captureModelDocuments(ctx)
    const rationale = 'Keep reset sequencing deterministic.'
    const source = { ...ctx.invocation, id: 'prior' }
    expect(
      await dispatchModel(
        { ...ctx, invocation: source },
        async () => ({ ...reply, text: rationale }),
        () => {},
      ),
    ).toMatchObject({ status: 'completed' })
    const finding = state.models.get(source.id)?.completedFinding?.value
    expect(finding?.response).toBe(rationale)
    if (!finding) throw Error('Missing source finding.')
    const repeat = {
      ...source,
      id: 'prior-repeat',
      status: 'running' as const,
      finishedAt: null,
    }
    expect(
      await dispatchModel(
        { ...ctx, invocation: repeat },
        async () => ({ ...reply, text: rationale }),
        () => {},
      ),
    ).toMatchObject({ status: 'completed' })
    const newest = state.models.get(repeat.id)?.completedFinding?.value
    if (!newest) throw Error('Missing repeated finding.')

    const original = { stepRunId: ctx.run.id, revision: ctx.run.revision }
    ctx.run = { ...ctx.run, id: 'repair-run' }
    record.runs.push(ctx.run)
    const activeStep = record.state.steps[step.id]
    if (!activeStep) throw Error('Missing fixture step.')
    activeStep.currentRunId = ctx.run.id
    record.repairs = {
      [ctx.run.id]: { ticketId: 'repair', original, stopped: [], kept: [] },
    }
    state.executions.save(record)
    ctx.invocation = {
      ...ctx.invocation,
      id: 'repair-inv',
      stepRunId: ctx.run.id,
      startedAt: newest.completed_at,
    }
    state.tools.putInvocation(ctx.invocation)

    const sendRepair = async (send: ModelSend) =>
      requestModel(ctx, turnPrompt(ctx, await buildPrompt(ctx)), send, () => {})
    const before = JSON.parse(await buildPrompt(ctx)).historical_findings
    expect(before.items).toEqual([newest])
    const prompts: string[] = []
    const preCompaction =
      mode === 'pre-compaction' || mode === 'pre-compaction-drift'
        ? { ...before, items: [newest, finding] }
        : undefined
    if (mode === 'legacy' || preCompaction) {
      state.models.put({
        invocationId: ctx.invocation.id,
        stepRunId: ctx.run.id,
        requestId: 'legacy',
        connectionId: 'team',
        modelId: 'org/model',
        retries: 0,
        repairFindingsDigest: findingsDigest(preCompaction),
        held: {
          action: 'reconnect',
          requestId: 'legacy',
          connectionId: 'team',
          model: 'team/org/model',
          reason: 'Reconnect.',
        },
      })
    } else {
      if (mode === 'selection') record.settings = []
      expect(
        await sendRepair(async ({ prompt }) => {
          prompts.push(prompt)
          expect(
            state.models.get(ctx.invocation.id)?.repairFindingsDigest,
          ).toBe(scopeReceipt(prompt)?.findings)
          throw new ModelFailure('auth')
        }),
      ).toMatchObject({
        held: { action: mode === 'selection' ? 'select_model' : 'reconnect' },
      })
      expect(prompts).toHaveLength(mode === 'selection' ? 0 : 1)
    }
    const held = state.models.get(ctx.invocation.id)
    expect(held?.prompt).toBeUndefined()
    expect(held?.history).toBeUndefined()
    if (mode === 'legacy') expect(held?.repairFindingsDigest).toBeUndefined()
    else expect(held?.repairFindingsDigest).toEqual(expect.any(String))

    reopen(ctx.invocation.id)
    ctx.record = ctx.state.executions.get(ctx.run.executionId)
    if (!held) throw Error('Missing first checkpoint.')
    ctx.state.models.retry(held.requestId)
    if (mode === 'drift' || mode === 'pre-compaction-drift') {
      const prior = ctx.state.models.get(
        mode === 'drift' ? repeat.id : source.id,
      )
      if (!prior) throw Error('Missing source checkpoint.')
      ctx.state.models.put({ ...prior, completedFinding: undefined })
      await expect(sendRepair(success)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const oldPrompt =
        prompts[0] ?? JSON.stringify({ historical_findings: preCompaction })
      await expect(
        requestModel(ctx, oldPrompt, success, () => {}),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(
        ctx.state.usage
          .calls()
          .filter((call) => call.requestId === held.requestId),
      ).toHaveLength(mode === 'drift' ? 1 : 0)
      return
    }
    const send: ModelSend = async ({ prompt }) => {
      prompts.push(prompt)
      return reply
    }
    expect(await sendRepair(send)).toEqual({ text: 'done' })
    ctx.state.models.followUp(ctx.invocation.id, { error: 'fixture follow-up' })
    expect(ctx.state.models.get(ctx.invocation.id)?.repairFindingsDigest).toBe(
      held.repairFindingsDigest,
    )
    expect(await sendRepair(send)).toEqual({ text: 'done' })
    expect(
      prompts.map((prompt) => JSON.parse(prompt).historical_findings),
    ).toEqual(
      prompts.map(() =>
        mode === 'legacy' ? undefined : (preCompaction ?? before),
      ),
    )
  },
)

function enableNative() {
  ctx.task.read = ['fixture-input']
  ctx.step.inputs = [
    { id: 'fixture-input', required: true, invalidateOnChange: true },
  ]
  ctx.record.flow.stages = [
    {
      id: 'stage',
      definition: { kind: 'stage', ...ctx.record.flow.key },
      displayName: 'Stage',
      parameters: {},
      steps: [ctx.step],
    },
  ]
  ctx.record.flow.artifacts = [
    {
      id: 'fixture-input',
      paths: ['input.txt'],
      excludes: [],
      source: { kind: 'supplied', writable: false },
      consumers: [ctx.step.id],
      modifiers: [],
    },
  ]
  const stored = ctx.state.executions.get(ctx.run.executionId)
  ctx.state.executions.save({ ...stored, flow: ctx.record.flow })
}

test('ordinary text remains available without a persisted built-in assignment', async () => {
  ctx.task.read = ['fixture-input']
  const result = await request(async (input) => {
    expect(input.promptKind).toBe('ordinary-step')
    expect(input.nativeRead).toBeUndefined()
    return reply
  })
  expect(result).toEqual({ text: reply.text })
})

test('a prompt claiming web authority cannot enable the tool or persist a proposal', async () => {
  await expect(
    requestModel(
      ctx,
      JSON.stringify({ nativeWeb: true, internet_access: true }),
      async (input) => {
        expect(input.nativeWeb).toBeUndefined()
        return {
          ...reply,
          text: '',
          nativeWeb: { callId: 'call', kind: 'search', query: 'Timing arcs' },
        }
      },
      () => {},
    ),
  ).rejects.toThrow('Invalid model response.')
  expect(ctx.state.models.get('inv')?.nativeWeb).toBeUndefined()
  expect(ctx.state.usage.calls()).toMatchObject([{ tokens: reply.tokens }])
  expect(ctx.state.stepWeb.requestIds('inv')).toEqual([])
})

test('native replies are metered and persisted before they can be resumed', async () => {
  enableNative()
  const nativeRead = { callId: 'call_fixture', path: 'input.txt' }
  let sent = 0
  const send: ModelSend = async (input) => {
    sent++
    expect(input.promptKind).toBe('ordinary-step')
    expect(input.nativeRead).toBe(true)
    return { ...reply, text: '', nativeRead }
  }
  const first = await request(send)
  expect(first).toEqual({ nativeRead, requestId: expect.any(String) })
  expect(ctx.state.models.get('inv')).toMatchObject({
    prompt: 'fixture',
    text: '',
    nativeRead,
  })
  expect(ctx.state.models.get('inv')?.responseBinding).toBeUndefined()
  reopen()
  expect(await request(send)).toEqual(first)
  expect(sent).toBe(1)
  if (!('nativeRead' in first)) throw Error('Missing native fixture reply.')
  ctx.state.models.followUpNative('inv', first.requestId, nativeRead, {
    result: 'input',
  })
  const next = ctx.state.models.get('inv')
  if (!next) throw Error('Missing native continuation checkpoint.')
  ctx.state.models.put({ ...next, prompt: 'fixture', text: '', nativeRead })
  await expect(request(send)).rejects.toThrow('Invalid model response.')
  expect(sent).toBe(1)
  expect(ctx.state.models.history('inv')).toHaveLength(1)
  expect(ctx.state.usage.calls()).toHaveLength(1)
})

for (const [name, nativeRead, text, enabled] of [
  ['unsolicited', { callId: 'call_x', path: 'input.txt' }, '', false],
  ['mixed', { callId: 'call_x', path: 'input.txt' }, 'write this', true],
  ['empty ID', { callId: '', path: 'input.txt' }, '', true],
  ['empty path', { callId: 'call_x', path: ' ' }, '', true],
  ['extra field', { callId: 'call_x', path: 'input.txt', extra: 1 }, '', true],
] as const) {
  test(`rejects ${name} native responses before writing an actionable checkpoint`, async () => {
    if (enabled) enableNative()
    await expect(
      request(async () => ({ ...reply, text, nativeRead })),
    ).rejects.toThrow('Invalid model response.')
    expect(ctx.state.models.get('inv')?.nativeRead).toBeUndefined()
    expect(ctx.state.models.get('inv')?.text).toBeUndefined()
  })
}

test('native follow-ups exhaust the same persisted turn window without another send', async () => {
  enableNative()
  let sent = 0
  const send: ModelSend = async () => ({
    ...reply,
    text: '',
    nativeRead: { callId: `call_${++sent}`, path: 'input.txt' },
  })
  for (let i = 0; i < 32; i++) {
    expect(holdAtTurnLimit(ctx)).toBeUndefined()
    if (i === 0) await request(send)
    const current = ctx.state.models.get('inv')
    if (!current) throw Error('Missing native fixture reply.')
    const nativeRead = { callId: `call_${i + 1}`, path: 'input.txt' }
    ctx.state.models.put({
      ...current,
      prompt: 'fixture',
      text: '',
      nativeRead,
    })
    ctx.state.models.followUpNative('inv', current.requestId, nativeRead, {
      result: 'input',
    })
  }
  reopen()
  const held = holdAtTurnLimit(ctx)
  expect(held?.action).toBe('retry')
  expect(held?.reason).toContain('32-turn limit')
  expect(await request(send)).toHaveProperty('held')
  expect(sent).toBe(1)
  expect(ctx.state.usage.calls()).toHaveLength(1)
})

test('three retries share a request and record each dispatch, then require explicit authorization', async () => {
  let sent = 0
  const result = await request(async (input) => {
    sent++
    expect(input.connectionId).toBe('team')
    expect(input.modelId).toBe('org/model')
    expect(ctx.state.usage.calls()).toHaveLength(sent)
    throw new ModelFailure('retry', new Date().toISOString(), {
      tokens: { input: 1 },
      charge: { amount: 0.1, currency: 'USD' },
    })
  })
  if (!('held' in result)) throw Error()
  expect(result.held.action).toBe('retry')
  expect(sent).toBe(4)
  const calls = ctx.state.usage.calls()
  expect(new Set(calls.map((c) => c.id)).size).toBe(4)
  for (const call of calls)
    expect(call).toMatchObject({
      owner: 'step',
      stepRunId: 'run',
      taskInvocationId: 'inv',
      executionId: 'exec',
      sessionId: ctx.state.session.id,
      requestId: result.held.requestId,
      tokens: { input: 1 },
      cost: { kind: 'reported' },
    })
  expect(ctx.state.usage.getQuota('team').status).toBe('rate_limited')
  expect(ctx.state.executions.get('exec').activities).toHaveLength(3)
  reopen()
  expect(await request()).toEqual(result)
  expect(ctx.state.models.retry(result.held.requestId)).toBe('inv')
  expect(() => ctx.state.models.retry(result.held.requestId)).toThrow()
  expect(await request()).toEqual({ text: 'done' })
  expect(ctx.state.usage.calls()).toHaveLength(5)
  expect(ctx.state.usage.calls()[0]?.requestId).toBe(result.held.requestId)
})

test.each([
  ['unsupported_tools', 'Select a model that supports tool calling for team.'],
  ['invalid', 'Select a usable model for team.'],
] as const)(
  '%s holds for selection without retrying or losing usage',
  async (kind, reason) => {
    let sent = 0
    const tokens = { input: 11, output: 0 }
    const charge = { amount: 0.05, currency: 'USD' }
    const send: ModelSend = async () => {
      sent++
      throw new ModelFailure(kind, new Date().toISOString(), { tokens, charge })
    }
    const result = await request(send)
    if (!('held' in result)) throw new Error('Expected a model selection hold.')
    expect(result.held).toMatchObject({
      action: 'select_model',
      connectionId: 'team',
      model: 'team/org/model',
      reason,
    })
    expect(result.held.retryAt).toBeUndefined()
    expect(ctx.state.models.get('inv')?.retries).toBe(0)
    reopen()
    expect(await request(send)).toEqual(result)
    expect(sent).toBe(1)
    const calls = ctx.state.usage.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      owner: 'step',
      requestId: result.held.requestId,
      tokens,
      cost: { kind: 'reported', charge },
    })
  },
)

test('a ChatGPT protocol rejection persists as a manual retry and bills each attempt once', async () => {
  captureModelDocuments(ctx)
  const reason =
    'The ChatGPT response did not match the expected format. Retry to continue.'
  const tokens = { input: 11, output: 0 }
  const charge = { amount: 0.05, currency: 'USD' }
  let sent = 0
  const send: ModelSend = async (input) => {
    expect(input).toMatchObject({ connectionId: 'team', modelId: 'org/model' })
    if (++sent > 1) return reply
    throw new ModelFailure('protocol', new Date().toISOString(), {
      tokens,
      charge,
      subscription: true,
    })
  }
  const dispatch = () => dispatchModel(ctx, send, () => {})
  expect(await dispatch()).toEqual({ status: 'waiting', reason })
  const checkpoint = ctx.state.models.get('inv')
  if (!checkpoint) throw new Error('Expected a saved checkpoint.')
  const { requestId } = checkpoint
  const hold = {
    requestId,
    action: 'retry' as const,
    connectionId: 'team',
    model: 'team/org/model',
    reason,
  }
  expect(checkpoint.held).toEqual(hold)
  expect(checkpoint.retries).toBe(0)
  expect(checkpoint.text).toBeUndefined()
  expect(ctx.state.usage.getQuota('team').status).toBe('unknown')
  expect(ctx.state.executions.get('exec').activities).toEqual([])
  expect(sent).toBe(1)

  reopen()
  expect(ctx.invocation.heldRequest).toEqual(hold)
  expect(await dispatch()).toEqual({ status: 'waiting', reason })
  expect(sent).toBe(1)
  const rejected = ctx.state.usage.calls()
  expect(rejected).toHaveLength(1)
  const [first] = rejected
  if (!first) throw new Error('Expected a billed rejection.')
  expect(first).toMatchObject({
    owner: 'step',
    requestId,
    connectionId: 'team',
    modelId: 'org/model',
    tokens,
    cost: { kind: 'reported', charge },
  })

  expect(ctx.state.models.retry(requestId)).toBe('inv')
  expect(() => ctx.state.models.retry(requestId)).toThrow()
  expect(await dispatch()).toMatchObject({ status: 'completed' })
  expect(sent).toBe(2)
  const calls = ctx.state.usage.calls()
  expect(calls).toHaveLength(2)
  expect(calls).toContainEqual(first)
  expect(calls.find(({ id }) => id !== first.id)).toMatchObject({
    requestId,
    connectionId: 'team',
    modelId: 'org/model',
    tokens: reply.tokens,
  })
})

test('a body interruption preserves partial usage and continues the active request automatically', async () => {
  const tokens = { input: 6, output: 2 }
  const charge = { amount: 0.04, currency: 'USD' }
  let sent = 0
  let requestId: string | undefined
  const result = await request(async (input) => {
    expect(input).toMatchObject({
      connectionId: 'team',
      modelId: 'org/model',
      prompt: 'fixture',
    })
    const checkpoint = ctx.state.models.get('inv')
    if (++sent === 1) {
      requestId = checkpoint?.requestId
      throw new ModelFailure('interrupted', undefined, { tokens, charge })
    }
    expect(checkpoint).toMatchObject({ requestId, retries: 1 })
    expect(checkpoint?.text).toBeUndefined()
    expect(ctx.state.usage.getQuota('team').status).toBe('unknown')
    return reply
  })
  expect(result).toEqual({ text: 'done' })
  expect(sent).toBe(2)
  if (!requestId) throw new Error('Expected a persisted request ID.')
  const calls = ctx.state.usage.calls()
  expect(calls).toHaveLength(2)
  expect(calls.map((call) => call.requestId)).toEqual([requestId, requestId])
  expect(calls).toContainEqual(
    expect.objectContaining({ tokens, cost: { kind: 'reported', charge } }),
  )
  expect(ctx.state.executions.get('exec').activities).toHaveLength(1)
})

test('STEP selection changes leave a pending attempt and its retry delay pinned', async () => {
  const { state, run } = ctx
  const select = (model: string, variant: string | null) =>
    state.models.setStepSelection(run.executionId, run.stepId, {
      model,
      variant,
    })
  const pending = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const inputs: ModelInput[] = []
  let retryAt = ''
  select('first/vendor/model', 'high')
  const result = request(
    async (input) => {
      inputs.push(input)
      if (inputs.length === 1) {
        await pending.promise
        retryAt = new Date(Date.now() + 100).toISOString()
        throw new ModelFailure('retry', retryAt, { tokens: { input: 9 } })
      }
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(retryAt))
      throw new ModelFailure('auth')
    },
    () => waiting.resolve(),
  )
  expect(inputs).toHaveLength(1)
  select('second/unused', 'medium')
  pending.resolve()
  await waiting.promise
  expect(state.models.get('inv')?.held).toMatchObject({
    action: 'wait',
    model: 'first/vendor/model',
    retryAt,
  })
  select('third/actual', null)
  const held = await result
  expect(held).toMatchObject({
    held: { action: 'reconnect', model: 'third/actual' },
  })
  expect(inputs).toMatchObject([
    { connectionId: 'first', modelId: 'vendor/model', variant: 'high' },
    { connectionId: 'third', modelId: 'actual' },
  ])
  expect(inputs[1]).not.toHaveProperty('variant')
  expect(state.usage.getQuota('first').status).toBe('rate_limited')
  expect(state.usage.calls()).toContainEqual(
    expect.objectContaining({
      connectionId: 'first',
      modelId: 'vendor/model',
      tokens: { input: 9 },
    }),
  )

  state.models.setStepSelection(run.executionId, run.stepId, null)
  expect(await request()).toEqual(held)
  expect(state.usage.calls()).toHaveLength(2)
  if (!('held' in held)) throw Error('Missing reconnect hold.')
  state.models.retry(held.held.requestId)
  expect(
    await request(async (input) => {
      expect(input).toMatchObject({
        connectionId: 'team',
        modelId: 'org/model',
      })
      expect(input).not.toHaveProperty('variant')
      return reply
    }),
  ).toEqual({ text: 'done' })
  expect(state.usage.calls()).toHaveLength(3)
})

test('pause interrupts a timed wait and resume uses the original model and remaining allowance', async () => {
  const at = new Date(Date.now() + 350).toISOString()
  await expect(
    request(
      async () => {
        throw new ModelFailure('retry', at)
      },
      () => {
        setTimeout(() => controller.abort(), 10)
      },
    ),
  ).rejects.toThrow()
  const saved = ctx.state.tools.invocation('inv').heldRequest
  if (!saved) throw Error()
  expect(saved).toMatchObject({ action: 'wait', retryAt: at })
  expect(() => ctx.state.models.retry(saved.requestId)).toThrow()
  reopen()
  ctx.step.model = 'other/something'
  let first = 0
  const result = await request(async (input) => {
    first ||= Date.now()
    expect(input.connectionId).toBe('team')
    throw new ModelFailure('retry', new Date().toISOString())
  })
  expect(first).toBeGreaterThanOrEqual(Date.parse(at))
  expect(result).toMatchObject({
    held: { action: 'retry', requestId: saved.requestId },
  })
  expect(ctx.state.usage.calls()).toHaveLength(4)
})

test('a timed retry cannot restore an invocation changed during its wait', async () => {
  const waiting = Promise.withResolvers<void>()
  let sends = 0
  const pending = request(async () => {
    sends++
    throw new ModelFailure('retry', new Date(Date.now() + 100).toISOString(), {
      tokens: { input: 7 },
    })
  }, waiting.resolve)
  await waiting.promise
  const stored = ctx.state.tools.invocation(ctx.invocation.id)
  const replacement = { ...stored, startedAt: 'replacement' }
  ctx.state.tools.putInvocation(replacement)
  await expect(pending).rejects.toThrow('Invalid or unauthorized tool request.')
  expect(ctx.state.tools.invocation(stored.id)).toEqual(replacement)
  expect(sends).toBe(1)
  expect(ctx.state.usage.calls()).toMatchObject([{ tokens: { input: 7 } }])
})

test('a future quota reset permits one attempt and an elapsed reset never loops', async () => {
  let reset = ''
  let count = 0
  const result = await request(async () => {
    if (++count === 1) reset = new Date(Date.now() + 200).toISOString()
    else expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(reset))
    throw new ModelFailure('quota', reset)
  })
  expect(count).toBe(2)
  expect(result).toMatchObject({
    held: { action: 'retry', quotaResetAt: reset },
  })
  expect(ctx.state.usage.getQuota('team')).toEqual({
    status: 'exhausted',
    resetAt: reset,
  })
  expect(ctx.state.executions.get('exec').activities[0]?.message).toContain(
    reset,
  )
})

test('budget is checked again before a scheduled retry and a higher limit releases the same request', async () => {
  const { usage } = ctx.state
  usage.setBudget('exec', {
    limit: { currency: 'USD', amount: 1 },
    revision: 'first',
  })
  const result = await request(async () => {
    throw new ModelFailure('retry', new Date().toISOString(), {
      charge: { amount: 1, currency: 'USD' },
    })
  })
  if (!('held' in result)) throw Error()
  expect(result.held.action).toBe('wait')
  expect(result.held.retryAt).toBeUndefined()
  expect(result.held.quotaResetAt).toBeUndefined()
  expect(usage.calls()).toHaveLength(1)
  expect(() => ctx.state.models.retry(result.held.requestId)).toThrow()
  usage.setBudget('exec', {
    limit: { currency: 'USD', amount: 2 },
    revision: 'second',
  })
  expect(await request()).toEqual({ text: 'done' })
  expect(usage.calls()[0]?.requestId).toBe(result.held.requestId)
})

test('missing selection, authentication, and undated quota holds require explicit retry', async () => {
  ctx.record.settings = []
  const missing = await request()
  if (!('held' in missing)) throw Error()
  const { requestId } = missing.held
  expect(missing.held.action).toBe('select_model')
  expect(ctx.state.usage.calls()).toHaveLength(0)
  ctx.state.models.retry(requestId)
  ctx.step.model = 'account/selected'
  const auth = await request(async () => {
    throw new ModelFailure('auth')
  })
  expect(auth).toMatchObject({
    held: { action: 'reconnect', requestId, connectionId: 'account' },
  })
  ctx.state.models.retry(requestId)
  const quota = await request(async () => {
    throw new ModelFailure('quota')
  })
  expect(quota).toMatchObject({ held: { action: 'retry', requestId } })
  expect(ctx.state.usage.calls()).toHaveLength(2)
})

test('completed responses and branch choices survive reopening until an explicit reset', async () => {
  ctx.step.model = 'chosen/provider/id'
  expect(await request()).toEqual({ text: 'done' })
  const first = ctx.state.usage.calls()[0]
  expect(first).toMatchObject({
    connectionId: 'chosen',
    modelId: 'provider/id',
    tokens: { input: 0, output: 2 },
  })
  ctx.state.models.choose('inv', 'next')
  reopen()
  expect(ctx.state.models.choice('inv')).toBe('next')
  expect(await request()).toEqual({ text: 'done' })
  expect(ctx.state.usage.calls()).toHaveLength(1)
  ctx.state.models.reset('inv')
  expect(ctx.state.models.choice('inv')).toBeUndefined()
  await request()
  expect(ctx.state.usage.calls()[0]?.requestId).not.toBe(first?.requestId)
  expect(ctx.state.usage.calls()).toHaveLength(2)
})

test('follow-ups archive completed pairs and start independent retries on the same invocation', async () => {
  let attempts = 0
  await request(async () => {
    if (++attempts <= 3)
      throw new ModelFailure('retry', new Date().toISOString())
    return { ...reply, text: 'invalid branch' }
  })
  const models = ctx.state.models
  const first = models.get('inv')
  expect(first?.retries).toBe(3)
  expect(first?.prompt).toBe('fixture')
  models.followUp('inv')
  const second = models.get('inv')
  expect(second?.requestId).not.toBe(first?.requestId)
  expect(second?.retries).toBe(0)
  expect(second?.text).toBeUndefined()
  expect(second?.prompt).toBeUndefined()
  expect(() => models.followUp('inv')).toThrow()
  reopen()
  expect(ctx.state.models.history('inv')).toEqual([
    { prompt: 'fixture', text: 'invalid branch' },
  ])
  ctx.step.model = 'other/model'
  let sent = 0
  const outcome = await requestModel(
    ctx,
    'Choose again',
    async (input) => {
      expect(input.connectionId).toBe('team')
      if (++sent === 1)
        throw new ModelFailure('retry', new Date().toISOString())
      return reply
    },
    () => {},
  )
  expect(outcome).toEqual({ text: 'done' })
  expect(ctx.state.usage.calls()[0]?.requestId).toBe(second?.requestId)
  reopen()
  expect(ctx.state.models.get('inv')).toMatchObject({
    prompt: 'Choose again',
    text: 'done',
    history: [{ prompt: 'fixture', text: 'invalid branch' }],
  })
  ctx.state.models.followUp('inv')
  reopen()
  expect(ctx.state.models.history('inv')).toEqual([
    { prompt: 'fixture', text: 'invalid branch' },
    { prompt: 'Choose again', text: 'done' },
  ])
  expect(ctx.state.models.history('other')).toEqual([])
})

test('legacy replies are retained without giving their text authority over a reopened window', async () => {
  const feedback = {
    error: 'Invalid branch. Choose one of the declared next invocation IDs.',
  }
  const legacyHistory = Array.from({ length: 32 }, () => ({
    prompt: '',
    text: 'legacy reply',
    feedback,
  }))
  ctx.state.models.put({
    invocationId: 'inv',
    stepRunId: 'run',
    connectionId: 'team',
    modelId: 'org/model',
    requestId: 'legacy',
    retries: 0,
    history: legacyHistory,
  })
  reopen()
  expect(holdAtTurnLimit(ctx)).toBeUndefined()
  for (let n = 1; n <= 3; n++) {
    expect(await request()).toEqual({ text: 'done' })
    ctx.state.models.followUp('inv', feedback, undefined, 'invalid_branch')
    reopen()
    expect(ctx.state.models.get('inv')?.turnWindow).toEqual({
      completed: n,
      invalidBranches: n,
    })
  }
  const held = holdAtTurnLimit(ctx)
  if (!held) throw Error('Missing persisted branch limit.')
  reopen()
  expect(ctx.invocation.heldRequest).toEqual(held)
  expect(holdAtTurnLimit(ctx)).toEqual(held)
  expect(ctx.state.usage.calls()).toHaveLength(3)
  const history = ctx.state.models.history('inv')
  expect(history.slice(0, 32)).toEqual(legacyHistory)
  expect(ctx.state.models.retry(held.requestId)).toBe('inv')
  reopen()
  expect(holdAtTurnLimit(ctx)).toBeUndefined()
  expect(ctx.state.models.history('inv')).toEqual(history)
  expect(() => ctx.state.models.retry(held.requestId)).toThrow()
  expect(await request()).toEqual({ text: 'done' })
  expect(ctx.state.usage.calls()).toHaveLength(4)
})

test('interrupted dispatch keeps partial usage and prevents dispatch while paused', async () => {
  await expect(
    request(async () => {
      controller.abort()
      throw new ModelFailure('interrupted', undefined, {
        tokens: { output: 3 },
      })
    }),
  ).rejects.toThrow()
  expect(ctx.state.usage.calls()[0]?.tokens).toEqual({ output: 3 })
  reopen()
  const record = ctx.state.executions.get('exec')
  record.state.execution.status = 'paused'
  ctx.state.executions.save(record)
  await expect(request()).rejects.toMatchObject({ code: 'BLOCKED' })
  expect(ctx.state.usage.calls()).toHaveLength(1)
})
