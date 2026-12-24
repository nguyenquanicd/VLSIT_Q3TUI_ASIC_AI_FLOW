import { expect, test } from 'bun:test'
import type { ExecuteRequest } from '../../src/api/execution'
import {
  linearWork,
  planExecution,
  readySteps,
} from '../../src/server/engine/plan'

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
