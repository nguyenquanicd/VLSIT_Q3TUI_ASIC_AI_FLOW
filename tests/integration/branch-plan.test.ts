import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { ResolvedFlow, ResolvedStep } from '../../src/api/workflow'
import { matchingPaths } from '../../src/server/artifacts/evidence'
import {
  isOmittedInput,
  projectedArtifact,
  projectSelectiveInputs,
} from '../../src/server/artifacts/selective-inputs'
import {
  linearWork,
  planExecution,
  readySteps,
} from '../../src/server/engine/plan'
import { selectivePlan } from '../../src/server/engine/selective-plan'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'

const source = { kind: 'project' } as const
const first = 'prep.first'
const decision = 'review.decision'
const alternative = 'output.alternative'
const joinStep = 'output.join'
const independent = 'independent.check'

function step(
  id: ResolvedStep['id'],
  fields: Partial<ResolvedStep> = {},
): ResolvedStep {
  return {
    id,
    definition: { kind: 'step', source, id },
    path: '',
    displayName: id,
    parameters: {},
    inputs: [],
    outputs: [],
    modifies: [],
    gate: 'unattended',
    model: null,
    tasks: [],
    checks: [],
    taskFlow: { runner: 'builtin', invocations: [] },
    ...fields,
  }
}

function graph(required = false): ResolvedFlow {
  const steps = [
    step(first, {
      inputs: [
        {
          id: 'notes',
          required: false,
          invalidateOnChange: false,
          feedbackFrom: decision,
        },
      ],
    }),
    step(decision, {
      outputs: ['notes'],
      next: [
        { when: 'parameters.repeat == true', target: first, returning: true },
        { when: 'parameters.extra == true', target: alternative },
        { target: joinStep },
      ],
    }),
    step(alternative, { outputs: ['detail'] }),
    step(joinStep, {
      inputs: [{ id: 'detail', required, invalidateOnChange: true }],
    }),
    step(independent),
  ]
  return {
    key: { source, id: 'branch' },
    displayName: 'Branch',
    stages: ['prep', 'review', 'output', 'independent'].map((id) => ({
      id,
      definition: { kind: 'stage', source, id },
      displayName: id,
      parameters: {},
      steps: steps.filter((step) => step.id.startsWith(`${id}.`)),
    })),
    dependencies: [
      { from: first, to: decision, reason: 'run_after' },
      { from: alternative, to: joinStep, reason: 'stage_order' },
      {
        from: alternative,
        to: joinStep,
        reason: 'artifact',
        artifactId: 'detail',
      },
    ],
    artifacts: [
      {
        id: 'notes',
        paths: ['notes.json'],
        excludes: [],
        source: { kind: 'output', stepId: decision, mode: 'create' },
        modifiers: [],
        consumers: [first],
      },
      {
        id: 'detail',
        paths: ['detail.json'],
        excludes: [],
        source: { kind: 'output', stepId: alternative, mode: 'create' },
        modifiers: [],
        consumers: [joinStep],
      },
    ],
  }
}

test('range planning follows cross-stage forward choices, not return edges', () => {
  const flow = graph()
  const approvals = new Set([
    first,
    decision,
    alternative,
    joinStep,
    independent,
  ])
  const preview = planExecution(
    flow,
    {
      flow: flow.key,
      scope: { type: 'from-to', from: decision, to: joinStep },
      mode: 'auto',
    },
    approvals,
  )
  expect(
    preview.steps.map(({ stepId, action, gate }) => [stepId, action, gate]),
  ).toEqual([
    [first, 'run', 'manual'],
    [decision, 'run', 'auto'],
    [alternative, 'run', 'auto'],
    [joinStep, 'run', 'auto'],
  ])
  expect(
    planExecution(flow, { flow: flow.key }, approvals).steps.at(-1),
  ).toMatchObject({ stepId: independent, action: 'reuse' })
  expect(linearWork(flow, preview, alternative)).toEqual([alternative])
  expect(() =>
    planExecution(flow, {
      flow: flow.key,
      scope: { type: 'from-to', from: decision, to: first },
    }),
  ).toThrow('No reachable steps')
})

test('a branch skip releases optional data and lane ordering, not required data', () => {
  for (const required of [false, true]) {
    const flow = graph(required)
    const full = planExecution(flow, { flow: flow.key })
    const { preview } = selectivePlan(
      flow,
      {
        flow: flow.key,
        scope: {
          type: 'selected',
          stepIds: [decision, alternative, joinStep, independent],
        },
      },
      () => undefined,
      () => false,
    )
    const states = new Map([
      [first, 'completed'],
      [decision, 'completed'],
      [alternative, 'skipped'],
    ] as const)
    for (const plan of [full, preview])
      expect(readySteps(flow, plan, states, 10)).toEqual(
        required ? [independent] : [joinStep, independent],
      )
  }
})

test('selected scope never uses prior controlled outputs or historical feedback', () => {
  const flow = graph()
  const { preview, evidence } = selectivePlan(
    flow,
    {
      flow: flow.key,
      scope: {
        type: 'selected',
        stepIds: [first, decision, joinStep, independent],
      },
    },
    (_, [producer]) => (producer ? { revision: 'stale', producer } : undefined),
    () => true,
  )
  expect(preview.steps.map(({ stepId, action }) => [stepId, action])).toEqual([
    [first, 'run'],
    [decision, 'run'],
    [joinStep, 'run'],
    [independent, 'reuse'],
  ])
  expect(evidence[first]).toEqual([])
  expect(evidence[joinStep]).toMatchObject([
    { artifactId: 'detail', omitted: true },
  ])
  expect(preview.selection?.[0]?.artifacts[0]).toMatchObject({
    artifactId: 'notes',
    status: 'missing',
    producer: decision,
  })
})

test('selective preview blocks destinations without their controlling decision', () => {
  const flow = graph()
  function preview(stepIds: ResolvedStep['id'][]) {
    return selectivePlan(
      flow,
      { flow: flow.key, scope: { type: 'selected', stepIds } },
      () => undefined,
      () => false,
    ).preview
  }
  const blocked = preview([joinStep])
  expect(blocked.steps).toEqual([])
  expect(blocked.blockers).toMatchObject([
    {
      severity: 'error',
      code: 'BRANCH_CONTROLLER_REQUIRED',
      message: `${joinStep}: Select ${decision} to evaluate the controlling branch.`,
    },
  ])
  const partial = preview([alternative, joinStep, independent])
  expect(partial.blockers).toEqual([])
  expect(partial.steps.map(({ stepId }) => stepId)).toEqual([independent])
  expect(
    partial.selection?.filter(({ action }) => action === 'blocked'),
  ).toEqual(
    [alternative, joinStep].map((stepId) =>
      expect.objectContaining({
        stepId,
        reason: `${stepId}: Select ${decision} to evaluate the controlling branch.`,
      }),
    ),
  )
  expect(preview([first]).steps.map(({ stepId }) => stepId)).toEqual([first])

  // A separate checked route can still authorize the shared destination.
  const other = flow.stages.flatMap(({ steps }) => steps).at(-1)
  if (!other) throw Error('Missing independent test step.')
  other.next = [{ target: joinStep }]
  const shared = preview([joinStep, independent])
  expect(shared.steps.map(({ stepId }) => stepId)).toEqual([
    joinStep,
    independent,
  ])
})

test('a selected controller blocked by its required data cannot authorize a branch', () => {
  const flow = graph()
  const controller = flow.stages
    .flatMap(({ steps }) => steps)
    .find(({ id }) => id === decision)
  if (!controller) throw Error('Missing test controller.')
  controller.inputs.push({
    id: 'seed',
    required: true,
    invalidateOnChange: true,
  })
  flow.artifacts.push({
    id: 'seed',
    paths: ['seed.json'],
    excludes: [],
    source: { kind: 'supplied', writable: false },
    modifiers: [],
    consumers: [decision],
  })
  const stepIds: ResolvedStep['id'][] = [
    first,
    decision,
    alternative,
    joinStep,
    independent,
  ]
  const scope = { type: 'selected' as const, stepIds }
  const unavailable = selectivePlan(
    flow,
    { flow: flow.key, scope },
    () => undefined,
    () => false,
  ).preview
  expect(unavailable.steps.map(({ stepId }) => stepId)).toEqual([
    first,
    independent,
  ])
  expect(unavailable.selection?.[1]).toMatchObject({
    action: 'blocked',
    reason: expect.stringContaining('Supply a usable seed'),
  })
  for (const stepId of [alternative, joinStep])
    expect(
      unavailable.selection?.find((row) => row.stepId === stepId),
    ).toMatchObject({
      action: 'blocked',
      reason: `${stepId}: Resolve the blockers on ${decision} to evaluate the controlling branch.`,
    })
  const available = selectivePlan(
    flow,
    { flow: flow.key, scope },
    (id) => (id === 'seed' ? { revision: 'supplied' } : undefined),
    () => false,
  ).preview
  expect(available.steps.map(({ stepId }) => stepId)).toEqual(scope.stepIds)
})

test('managed reads see feedback only on the current bound receiving run', () => {
  const worktree = mkdtempSync(join(tmpdir(), 'q3-branch-plan-'))
  try {
    writeFileSync(join(worktree, 'notes.json'), '{}')
    writeFileSync(join(worktree, 'detail.json'), '{}')
    const flow = graph()
    const preview = planExecution(flow, { flow: flow.key })
    const current: StepRun = {
      id: 'current',
      executionId: 'execution',
      workId: 'work',
      worktree,
      stepId: first,
      status: 'running',
      revision: 'base',
      freshness: 'missing',
      startedAt: '2026-01-01T00:00:00Z',
      finishedAt: null,
    }
    const record: ExecutionRecord = {
      flow,
      preview,
      state: {
        execution: {
          id: current.executionId,
          flow: flow.key,
          status: 'running',
          scope: preview.scope,
          mode: preview.mode,
          startedAt: current.startedAt,
          finishedAt: null,
          progress: {
            total: 2,
            running: 1,
            waiting: 0,
            blocked: 0,
            failed: 0,
            completed: 0,
            paused: 0,
            pending: 0,
            skipped: 1,
          },
        },
        steps: {
          [first]: {
            status: 'running',
            freshness: 'missing',
            currentRunId: current.id,
            reused: false,
          },
          [alternative]: {
            status: 'skipped',
            freshness: 'missing',
            currentRunId: null,
            reused: false,
          },
        },
        delegation: [],
      },
      target: { branch: 'test', commit: 'base' },
      settingsHash: '',
      definitionsHash: '',
      capacity: 1,
      runs: [current, { ...current, id: 'older', feedback: ['notes'] }],
      activities: [],
      version: 0,
    }
    function paths(
      record: ExecutionRecord,
      stepId: ResolvedStep['id'],
      id: string,
    ) {
      const projected = projectSelectiveInputs(record, stepId)
      const declaration = projectedArtifact(projected.flow, id)
      if (!declaration) throw Error(`Missing test artifact: ${id}`)
      return matchingPaths(worktree, declaration)
    }
    expect(paths(record, first, 'notes')).toEqual([])
    expect(paths(record, joinStep, 'detail')).toEqual([])
    expect(
      paths(
        { ...record, runs: [{ ...current, feedback: ['notes'] }] },
        first,
        'notes',
      ),
    ).toEqual(['notes.json'])
    expect(paths({ ...record, flow: graph(true) }, joinStep, 'detail')).toEqual(
      ['detail.json'],
    )
    // A later return can change producer state but not an existing run's view.
    const resumed: ExecutionRecord = {
      ...record,
      state: {
        ...record.state,
        steps: {
          ...record.state.steps,
          [alternative]: {
            status: 'pending',
            freshness: 'missing',
            currentRunId: null,
            reused: false,
          },
          [joinStep]: {
            status: 'running',
            freshness: 'missing',
            currentRunId: current.id,
            reused: false,
          },
        },
      },
      runs: [{ ...current, stepId: joinStep }],
      inputs: { [current.id]: {} },
    }
    expect(paths(resumed, joinStep, 'detail')).toEqual([])
    expect(flow.artifacts.some(isOmittedInput)).toBe(false)
  } finally {
    rmSync(worktree, { recursive: true, force: true })
  }
})
