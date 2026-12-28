import { expect, test } from 'bun:test'
import type { ExecuteRequest, ExecutionPreview } from '../../src/api/execution'
import type {
  ResolvedFlow,
  ResolvedStep,
  StepInstanceId,
} from '../../src/api/workflow'
import {
  delegation,
  linearWork,
  planExecution,
  readySteps,
} from '../../src/server/engine/plan'
import { selectivePlan } from '../../src/server/engine/selective-plan'

const flow: Parameters<typeof planExecution>[0] = {
  key: { source: { kind: 'project' }, id: 'chip' },
  stages: [
    { steps: [{ id: 'prep.rtl', gate: 'manual' }] },
    {
      steps: [
        { id: 'check.dv', gate: 'auto' },
        { id: 'check.lint', gate: 'unattended' },
        { id: 'check.cover', gate: 'manual' },
        { id: 'check.done', gate: 'manual' },
      ],
    },
  ],
  dependencies: [
    { from: 'prep.rtl', to: 'check.dv', reason: 'stage_order' },
    { from: 'prep.rtl', to: 'check.lint', reason: 'stage_order' },
    {
      from: 'check.dv',
      to: 'check.cover',
      reason: 'artifact',
      artifactId: 'report',
    },
    { from: 'check.dv', to: 'check.cover', reason: 'run_after' },
    { from: 'check.cover', to: 'check.done', reason: 'run_after' },
    { from: 'check.lint', to: 'check.done', reason: 'run_after' },
  ],
}
function plan(input: Omit<ExecuteRequest, 'flow'> = {}, usable: string[] = []) {
  return planExecution(flow, { ...input, flow: flow.key }, new Set(usable))
}

const generate = 'prep.generate'
const modify = 'prep.modify'
const consume = 'check.consume'
const independent = 'check.independent'
function selectiveFlow(): ResolvedFlow {
  const source = flow.key.source
  function step(
    id: StepInstanceId,
    inputs: string[],
    outputs: string[],
    modifies: string[] = [],
  ): ResolvedStep {
    return {
      id,
      definition: { kind: 'step', source, id },
      path: '',
      displayName: id,
      parameters: {},
      inputs: inputs.map((id) => ({
        id,
        required: id !== 'optional',
        invalidateOnChange: true,
      })),
      outputs,
      modifies,
      gate: 'manual',
      model: null,
      tasks: [],
      checks: [],
      taskFlow: { runner: 'builtin', invocations: [] },
    }
  }
  const stages: ResolvedFlow['stages'] = [
    {
      id: 'prep',
      definition: { kind: 'stage', source, id: 'prep' },
      displayName: 'Prep',
      parameters: {},
      steps: [
        step(generate, ['seed'], ['rtl']),
        step(modify, ['rtl'], [], ['rtl']),
      ],
    },
    {
      id: 'check',
      definition: { kind: 'stage', source, id: 'check' },
      displayName: 'Check',
      parameters: {},
      steps: [
        step(consume, ['rtl', 'optional'], []),
        step(independent, [], []),
      ],
    },
  ]
  return {
    key: flow.key,
    displayName: 'Selective',
    stages,
    artifacts: [
      {
        id: 'rtl',
        paths: ['rtl.sv'],
        excludes: [],
        source: { kind: 'output', stepId: generate, mode: 'create' },
        modifiers: [modify],
        consumers: [modify, consume],
      },
      {
        id: 'seed',
        paths: ['seed'],
        excludes: [],
        source: { kind: 'supplied', writable: false },
        modifiers: [],
        consumers: [generate],
      },
    ],
    dependencies: [
      { from: generate, to: modify, reason: 'artifact', artifactId: 'rtl' },
      { from: modify, to: consume, reason: 'artifact', artifactId: 'rtl' },
      { from: modify, to: consume, reason: 'stage_order' },
      { from: generate, to: independent, reason: 'run_after' },
    ],
  }
}

test('selective planning propagates missing and pending inputs but never expands the selection', () => {
  const graph = selectiveFlow()
  const request = {
    flow: graph.key,
    scope: {
      type: 'selected',
      stepIds: [generate, modify, consume, independent],
    },
  } as const
  const scope = { ...request.scope, stepIds: [...request.scope.stepIds] }
  const blocked = selectivePlan(
    graph,
    { ...request, scope },
    () => undefined,
    () => false,
  ).preview
  expect(blocked.selection?.map(({ action }) => action)).toEqual([
    'blocked',
    'blocked',
    'blocked',
    'run',
  ])
  expect(readySteps(graph, blocked, new Map(), 4)).toEqual([independent])
  const runnable = selectivePlan(
    graph,
    { ...request, scope },
    (id) => (id === 'seed' ? { revision: 'seed' } : undefined),
    () => false,
  ).preview
  expect(runnable.selection?.[2]?.artifacts).toMatchObject([
    { artifactId: 'rtl', status: 'pending', producer: modify },
    { artifactId: 'optional', status: 'missing', required: false },
  ])
  expect(readySteps(graph, runnable, new Map(), 4)).toEqual([generate])
  expect(
    readySteps(graph, runnable, new Map([[generate, 'completed']]), 4),
  ).toEqual([modify, independent])
})

test('selective planning can use an earlier stale artifact and force only selected runs', () => {
  const graph = selectiveFlow()
  const request = {
    flow: graph.key,
    scope: {
      type: 'selected' as const,
      stepIds: [consume] as StepInstanceId[],
    },
    force: true,
  }
  const { preview } = selectivePlan(
    graph,
    request,
    (id, producers) =>
      id === 'rtl' && producers.includes(generate)
        ? { revision: 'approved', producer: generate, stale: true }
        : undefined,
    () => true,
  )
  expect(preview.steps.map(({ stepId }) => stepId)).toEqual([consume])
  expect(preview.selection?.map(({ action }) => action)).toEqual([
    'skipped',
    'skipped',
    'run',
    'skipped',
  ])
  expect(preview.selection?.[2]?.artifacts[0]).toMatchObject({
    status: 'stale',
    producer: generate,
  })
  expect(readySteps(graph, preview, new Map(), 2)).toEqual([consume])
  expect(() =>
    selectivePlan(
      graph,
      { ...request, scope: { ...request.scope, stepIds: [consume, consume] } },
      () => undefined,
      () => true,
    ),
  ).toThrow('duplicate steps')
})

test('selective stage order bridges omitted, blocked, and reused steps without serializing other lanes', () => {
  const a = 's.first'
  const b = 's.middle'
  const c = 's.last'
  const other = 's.parallel'
  const graph: typeof flow = {
    ...flow,
    dependencies: [
      { from: a, to: b, reason: 'stage_order' as const },
      { from: b, to: c, reason: 'stage_order' as const },
      { from: b, to: other, reason: 'run_after' as const },
    ],
  }
  for (const action of ['skipped', 'blocked', 'reuse'] as const) {
    const steps = ([a, c, other] as const).map((id) =>
      delegation(id, 'manual', 'run'),
    )
    if (action === 'reuse') steps.push(delegation(b, 'manual', 'reuse'))
    const preview: ExecutionPreview = {
      id: 'ordering',
      flow: flow.key,
      scope: { type: 'selected', stepIds: [a, c, other] },
      mode: 'default',
      force: false,
      blockers: [],
      steps,
      selection: [
        { stepId: a, action: 'run', artifacts: [] },
        { stepId: b, action, artifacts: [] },
        { stepId: c, action: 'run', artifacts: [] },
        { stepId: other, action: 'run', artifacts: [] },
      ],
    }
    expect(readySteps(graph, preview, new Map([[a, 'waiting']]), 2)).toEqual([
      other,
    ])
    expect(readySteps(graph, preview, new Map([[a, 'completed']]), 2)).toEqual([
      c,
      other,
    ])
  }
})
test('linear work spans all unique artifact successors and stops before a fork or join', () => {
  const graph = structuredClone(flow)
  graph.dependencies = [
    { from: 'prep.rtl', to: 'check.dv', reason: 'artifact', artifactId: 'rtl' },
    {
      from: 'check.dv',
      to: 'check.cover',
      reason: 'artifact',
      artifactId: 'report',
    },
    {
      from: 'check.cover',
      to: 'check.done',
      reason: 'artifact',
      artifactId: 'coverage',
    },
    { from: 'check.lint', to: 'check.done', reason: 'run_after' },
  ]
  const preview = planExecution(graph, { flow: graph.key })
  expect(linearWork(graph, preview, 'prep.rtl')).toEqual([
    'prep.rtl',
    'check.dv',
    'check.cover',
  ])
  graph.dependencies.push({
    from: 'check.dv',
    to: 'check.lint',
    reason: 'artifact',
    artifactId: 'report',
  })
  expect(linearWork(graph, preview, 'prep.rtl')).toEqual([
    'prep.rtl',
    'check.dv',
  ])
  const scoped = planExecution(graph, {
    flow: graph.key,
    scope: { type: 'to', to: 'check.dv' },
  })
  expect(linearWork(graph, scoped, 'prep.rtl')).toEqual([
    'prep.rtl',
    'check.dv',
  ])
})
test('full plan preserves resolved gates and limits parallel work', () => {
  const definitions = structuredClone(flow)
  const p = plan()
  expect(p.steps.map((s) => [s.gate, s.approval, s.questions])).toEqual([
    ['manual', false, false],
    ['auto', true, false],
    ['unattended', true, true],
    ['manual', false, false],
    ['manual', false, false],
  ])
  expect(readySteps(flow, p, new Map(), 3)).toEqual(['prep.rtl'])
  for (const mode of ['manual', 'auto', 'unattended'] as const) {
    const preview = plan({
      scope: { type: 'to', to: 'check.cover' },
      mode,
      force: true,
    })
    expect(preview.steps.length).toBeGreaterThan(0)
    for (const step of preview.steps)
      expect(step).toMatchObject({
        gate: mode,
        approval: mode !== 'manual',
        questions: mode === 'unattended',
      })
  }
  expect(flow).toEqual(definitions)
  const done = new Map([['prep.rtl', 'completed' as const]])
  expect(readySteps(flow, p, done, 1)).toEqual(['check.dv'])
  expect(readySteps(flow, p, done, 2)).toEqual(['check.dv', 'check.lint'])
  for (const status of [
    'waiting',
    'blocked',
    'failed',
    'paused',
    'running',
  ] as const)
    expect(
      readySteps(
        flow,
        p,
        new Map([
          ['prep.rtl', 'completed'],
          ['check.dv', status],
        ]),
        3,
      ),
    ).toEqual(['check.lint'])
  p.blockers.push({ severity: 'error', code: 'GIT', message: 'Missing commit' })
  expect(readySteps(flow, p, done, 2)).toEqual([])
})
test('to and from-to follow dependencies and exclude unrelated siblings', () => {
  const to = 'check.cover'
  expect(
    plan({ scope: { type: 'to', to } }).steps.map((s) => s.stepId),
  ).toEqual(['prep.rtl', 'check.dv', to])
  const scope: ExecuteRequest['scope'] = {
    type: 'from-to' as const,
    from: 'check.dv',
    to,
  }
  const p = plan({ scope, mode: 'unattended', force: true }, [
    'prep.rtl',
    'check.dv',
    to,
  ])
  expect(p.steps.map((s) => [s.stepId, s.action, s.gate])).toEqual([
    ['prep.rtl', 'reuse', 'manual'],
    ['check.dv', 'run', 'unattended'],
    [to, 'run', 'unattended'],
  ])
  expect(readySteps(flow, p, new Map(), 2)).toEqual(['check.dv'])
  expect(readySteps(flow, p, new Map([['check.dv', 'completed']]), 2)).toEqual([
    to,
  ])
})
test('from adds only necessary upstream work and never extends delegation', () => {
  const scope: ExecuteRequest['scope'] = {
    type: 'from' as const,
    from: 'check.cover',
  }
  const p = plan({ scope, mode: 'auto' }, ['check.dv', 'check.lint'])
  expect(p.steps.map((s) => [s.stepId, s.gate])).toEqual([
    ['check.dv', 'manual'],
    ['check.lint', 'manual'],
    ['check.cover', 'auto'],
    ['check.done', 'auto'],
  ])
  expect(
    plan({ scope, mode: 'unattended' })
      .steps.slice(0, 3)
      .every((s) => !s.approval && !s.questions && s.reason),
  ).toBe(true)
  expect(plan({ scope }, ['check.cover', 'check.done']).steps).toHaveLength(2)
})

test('confirmed omitted prerequisites satisfy only their own dependencies', () => {
  const p = plan({ scope: { type: 'from', from: 'check.cover' } }, [
    'check.cover',
    'check.done',
    'check.lint',
  ])
  const reader = p.steps.find((row) => row.stepId === 'check.done')
  if (!reader) throw Error('Missing reused reader.')
  reader.action = 'run'
  const proof = new Set(['check.cover', 'check.lint'])
  expect(readySteps(flow, p, new Map(), 1, proof)).toEqual(['check.done'])
  const full = plan()
  expect(readySteps(flow, full, new Map(), 5, proof)).toEqual(['prep.rtl'])
  expect(readySteps(flow, full, new Map([['prep.rtl', 'skipped']]), 5)).toEqual(
    [],
  )
  expect(readySteps(flow, p, new Map(), 1, new Set(['prep.rtl']))).toEqual([])
})

test('rejects unknown, ambiguous and unreachable endpoints', () => {
  for (const to of ['bad.missing', 'check.lint'] as const)
    expect(() =>
      plan({ scope: { type: 'from-to', from: 'check.dv', to } }),
    ).toThrow()
  expect(() =>
    planExecution(
      { ...flow, stages: [...flow.stages, ...flow.stages] },
      { flow: flow.key },
    ),
  ).toThrow('Ambiguous')
})

test('updates rerun disjoint steps and reuse only required prerequisites', () => {
  const preview = planExecution(
    flow,
    { flow: flow.key },
    new Set(['prep.rtl', 'check.dv', 'check.lint', 'check.cover']),
    {
      flow: flow.key,
      revision: 'changed',
      affectedSteps: ['check.lint', 'check.cover'],
    },
  )
  expect(preview.steps.map((s) => [s.stepId, s.action])).toEqual([
    ['prep.rtl', 'reuse'],
    ['check.dv', 'reuse'],
    ['check.lint', 'run'],
    ['check.cover', 'run'],
  ])
  expect(readySteps(flow, preview, new Map(), 1)).toEqual(['check.lint'])
})
