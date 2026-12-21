import { expect, test } from 'bun:test'
import type { ClientEvent } from '../sync'
import { execution as mockExecution } from './execution'
import { createMockLauncher } from './index'
import { State } from './state'

async function setup(mode: 'active' | 'stale' = 'active') {
  const launcher = createMockLauncher(mode)
  const open = () => launcher.openProject('/demo')
  const manager = await open()
  const observer = await open()
  const snapshot = await manager.getSnapshot()
  if (!snapshot.execution || !snapshot.selectedFlow)
    throw Error('Missing UART fixture')
  const flow = snapshot.selectedFlow.flow.key
  const id = snapshot.execution.execution.id
  const end = () =>
    manager.project.endSession({
      sessionId: snapshot.session.id,
      pauseExecutionId: id,
    })
  return { open, manager, observer, control: launcher.control(), flow, id, end }
}

test('S1 End Session cannot race Resume', async () => {
  const { manager, end, id, open } = await setup()
  const ending = end()
  const resume = manager.execution.resume(id)
  await expect(resume).rejects.toMatchObject({ code: 'CONFLICT' })
  await ending
  expect((await (await open()).execution.getState(id)).execution.status).toBe(
    'paused',
  )
})

test('S2 disconnected clients receive the original session end once on reconnect', async () => {
  const { manager, observer, end, control, open } = await setup()
  const received: string[] = []
  for (const client of [manager, observer])
    client.subscribe((e) => {
      if (e.type === 'session.ended') received.push(e.sessionId)
    })
  const ending = end()
  control.setConnection('reconnecting')
  await ending
  control.setConnection('connected')
  control.setConnection('connected')
  expect(received).toEqual([
    manager.project.session.id,
    manager.project.session.id,
  ])
  for (const client of [manager, observer]) {
    expect(client.connectionState).toBe('disconnected')
    await expect(client.getSnapshot()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    })
  }
  const replacement = await open()
  expect(replacement.project.session.id).not.toBe(manager.project.session.id)
  expect(replacement.info.access).toBe('manager')
})

test('S3 a new session cannot receive buffered events from its predecessor', async () => {
  const { control, end, open } = await setup()
  control.delayEvents()
  await end()
  const next = await open()
  const events: ClientEvent[] = []
  next.subscribe((e) => events.push(e))
  control.flushEvents()
  expect(events).toEqual([])
  await next.assistant.newSession()
  expect(events[0]?.type).toBe('project.changed')
})

test('S4 a throwing listener cannot stop shutdown or other listeners', async () => {
  const { manager, observer, end } = await setup()
  const ended: string[] = []
  manager.subscribe((e) => {
    if (e.type === 'session.ended') throw Error('Broken listener')
  })
  for (const c of [manager, observer])
    c.subscribe((e) => {
      if (e.type === 'session.ended') ended.push(c.info.id)
    })
  await end()
  expect(ended).toEqual([manager.info.id, observer.info.id])
  expect(manager.connectionState).toBe('disconnected')
  expect(observer.connectionState).toBe('disconnected')
})

test('F1 changes use the recorded flow and definition source', async () => {
  const {
    manager: { workflow, execution },
    id,
    flow,
  } = await setup()
  const destination = {
    kind: 'flow',
    id: flow.id,
    source: { kind: 'user' },
  } as const
  const copy = await workflow.duplicateDefinition({ source: flow, destination })
  await execution.pause(id)
  await workflow.selectFlow(destination)
  await workflow.saveDefinition({
    key: destination,
    content: copy.content.replace('UART Design Flow', 'Other'),
    revision: copy.revision,
  })
  expect((await execution.getState(id)).execution.status).toBe('paused')
  expect(await execution.getDefinitionUpdate(flow)).toBeNull()
  const key = { kind: 'step', id: 'lint', source: { kind: 'project' } } as const
  const step = await workflow.getDefinition(key)
  await workflow.saveDefinition({
    key,
    revision: step.revision,
    content: `${step.content}Changed lint`,
  })
  expect((await execution.getState(id)).execution.status).toBe('stale')
  expect((await execution.getDefinitionUpdate(flow))?.affectedSteps).toContain(
    'dv.lint',
  )
})

test('E1 execution ranges follow dependency paths rather than display order', async () => {
  const {
    manager: { execution },
    flow,
  } = await setup()
  await expect(
    execution.preview({
      flow,
      scope: { type: 'from-to', from: 'dv.lint', to: 'dv.sim' },
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  const to = await execution.preview({
    flow,
    scope: { type: 'to', to: 'dv.sim' },
  })
  expect(to.steps.map((x) => x.stepId)).toEqual([
    'rtl.spec',
    'rtl.generate',
    'dv.sim',
  ])
  const from = await execution.preview({
    flow,
    scope: { type: 'from', from: 'dv.sim' },
  })
  expect(from.steps.map((x) => x.stepId)).toEqual([
    'dv.sim',
    'impl.synth',
    'impl.timing',
  ])
  const range = await execution.preview({
    flow,
    scope: { type: 'from-to', from: 'rtl.generate', to: 'dv.formal' },
  })
  expect(range.steps.map((x) => x.stepId)).toEqual([
    'rtl.generate',
    'dv.formal',
  ])
})

test('E2 execution rejects a preview after effective settings change', async () => {
  const {
    manager: { execution, settings },
    id,
    flow,
  } = await setup()
  await execution.pause(id)
  const p = await execution.preview({ flow })
  const { revision } = await settings.get('project')
  await settings.apply({
    layer: 'project',
    revision,
    edits: [{ op: 'set', path: ['execution', 'max_step_loops'], value: 9 }],
  })
  await expect(execution.execute({ previewId: p.id })).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect((await execution.listExecutions({ flow })).items).toHaveLength(1)
  const fresh = await execution.preview({ flow })
  expect((await execution.execute({ previewId: fresh.id })).outcome).toBe(
    'started',
  )
})

for (const mode of ['active', 'stale'] as const)
  test(`E3 replacement preserves history for ${mode}`, async () => {
    const {
      manager: { execution },
      id,
      flow,
    } = await setup(mode)
    if (mode === 'active') await execution.pause(id)
    const before = await execution.getState(id)
    const plan = await execution.preview({ flow })
    await execution.execute({ previewId: plan.id })
    const prior = await execution.getState(id)
    expect(prior.execution.status).toBe('superseded')
    expect(prior.steps).toEqual(before.steps)
    expect(
      (await execution.listExecutions({ flow })).items.map((x) => x.status),
    ).toEqual(['running', 'superseded'])
  })

test('Default keeps mixed gates and explicit modes override even manual steps without editing the workflow', async () => {
  const s = new State('/demo', 'active')
  const flow = s.fixture.resolved.key
  const steps = s.fixture.resolved.stages.flatMap((stage) => stage.steps)
  const [first, second, third] = steps
  if (!first || !second || !third) throw Error('Missing steps')
  first.gate = 'manual'
  second.gate = 'auto'
  third.gate = 'unattended'
  const api = mockExecution(s)
  const original = structuredClone(s.fixture.resolved)
  const plan = await api.preview({ flow })
  expect(plan.mode).toBe('default')
  expect(plan.steps.map((step) => step.gate)).toEqual(
    steps.map((step) => step.gate),
  )
  for (const mode of ['manual', 'auto', 'unattended'] as const) {
    const override = await api.preview({
      flow,
      mode,
      force: true,
      scope: { type: 'to', to: third.id },
    })
    expect(override.steps.length).toBeGreaterThan(0)
    for (const step of override.steps)
      expect(step).toMatchObject({
        gate: mode,
        approval: mode !== 'manual',
        questions: mode === 'unattended',
      })
  }
  expect(s.fixture.resolved).toEqual(original)
})

test('Confirmed gates survive resume and reach the result without changing the selected flow', async () => {
  const { manager, flow, control, id } = await setup()
  const { execution } = manager
  await execution.pause(id)
  const plan = await execution.preview({ flow, mode: 'unattended' })
  const started = await execution.execute({ previewId: plan.id })
  expect(started.outcome).toBe('started')
  await execution.pause(started.executionId)
  await execution.preview({ flow, mode: 'manual' })
  await execution.resume(started.executionId)
  const state = await execution.getState(started.executionId)
  expect(state.execution.mode).toBe('unattended')
  expect(state.delegation).toEqual(plan.steps)
  const stepRunId = state.steps['rtl.spec']?.currentRunId
  if (!stepRunId) throw Error('Missing run')
  control.finishRun(stepRunId)
  expect((await manager.review.getResult({ stepRunId })).gate).toBe(
    'unattended',
  )
  expect(
    (await execution.preview({ flow, mode: 'default' })).steps[0]?.gate,
  ).toBe('manual')
})
