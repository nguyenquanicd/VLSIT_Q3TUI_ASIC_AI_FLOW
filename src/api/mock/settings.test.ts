import { expect, test } from 'bun:test'
import type { SettingPath, SettingsRequest, SettingsView } from '../settings'
import { createMockLauncher } from './index'
import { need } from './state'

const parallel: SettingPath = ['execution', 'max_parallel_worktrees']
function field(view: SettingsView, path: SettingPath) {
  return need(
    view.fields.find((f) => JSON.stringify(f.path) === JSON.stringify(path)),
  )
}
test('User is shared, Project is local and Session ends on exit', async () => {
  const launcher = createMockLauncher('empty')
  const c = await launcher.openProject('/demo')
  const defaults = await c.settings.get('user')
  expect(field(defaults, ['llm', 'model']).effective).toBeUndefined()
  await launcher.initializeProject('/other')
  const other = await launcher.openProject('/other')
  for (const [layer, value] of [
    ['user', 4],
    ['project', 3],
    ['session', 1],
  ] as const) {
    await c.settings.apply({
      layer,
      revision: (await c.settings.get(layer)).revision,
      edits: [{ op: 'set', path: parallel, value }],
    })
  }
  expect(
    field(await other.settings.get('session'), parallel).effective,
  ).toEqual({ source: 'user', value: 4 })
  expect(field(await c.settings.get('project'), parallel)).toMatchObject({
    value: 3,
    inherited: { source: 'user', value: 4 },
    effective: { source: 'session', value: 1 },
  })
  await c.project.endSession({ sessionId: (await c.getSnapshot()).session.id })
  const reopened = await launcher.openProject('/demo')
  expect(
    field(await reopened.settings.get('session'), parallel).effective,
  ).toEqual({ source: 'project', value: 3 })
})
test('Removing a null override restores the inherited tool setup', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const view = await c.settings.get('project')
  const path: SettingPath = ['tools', 'sim', 'setup_script']
  expect(field(view, path).effective?.value).toBeNull()
  const result = await c.settings.apply({
    layer: 'project',
    revision: view.revision,
    edits: [{ op: 'remove', path }],
  })
  expect(field(result.settings, path).effective).toEqual({
    source: 'user',
    value: 'scripts/sim.sh',
  })
  expect(
    (
      await c.usage.getBudget({
        owner: 'execution',
        executionId: need((await c.getSnapshot()).execution).execution.id,
      })
    )?.limit,
  ).toEqual({ amount: 5, currency: 'USD' })
})
test('Invalid edits report field errors and leave the whole layer unchanged', async () => {
  const c = await createMockLauncher('empty').openProject('/demo')
  const before = await c.settings.get('project')
  const r: SettingsRequest = {
    layer: 'project',
    revision: before.revision,
    edits: [
      { op: 'set', path: parallel, value: 7 },
      { op: 'set', path: ['execution', 'max_step_loops'], value: 0 },
      { op: 'set', path: ['execution', 'llm_budget', 'amount'], value: 5 },
      { op: 'set', path: ['tools', 'sim.v2', 'cmd'], value: "sim 'oops" },
      { op: 'set', path: ['llm', 'model'], value: 'bad' },
    ],
  }
  const result = await c.settings.validate(r)
  expect(result.diagnostics.map((d) => d.path.join('.')).sort()).toEqual([
    'execution.llm_budget.currency',
    'execution.max_step_loops',
    'llm.model',
    'tools.sim.v2.cmd',
  ])
  await expect(c.settings.apply(r)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  })
  expect(await c.settings.get('project')).toEqual(before)
})
test('Only effective changes invalidate a paused execution', async () => {
  const c = await createMockLauncher('flow-tree').openProject('/demo')
  const id = need((await c.getSnapshot()).execution).execution.id
  await c.execution.pause(id)
  const r: SettingsRequest = {
    layer: 'user',
    revision: (await c.settings.get('user')).revision,
    edits: [{ op: 'set', path: parallel, value: 8 }],
  }
  const result = await c.settings.apply(r)
  expect(result.staleExecutions).toEqual([])
  await expect(c.settings.apply(r)).rejects.toMatchObject({ code: 'CONFLICT' })
  const change: SettingsRequest = {
    layer: 'session',
    revision: result.settings.revision,
    edits: [{ op: 'remove', path: parallel }],
  }
  expect((await c.settings.validate(change)).staleExecutions).toEqual([
    { executionId: id, changed: [parallel] },
  ])
  expect((await c.execution.getState(id)).execution.status).toBe('paused')
  await c.settings.apply(change)
  expect((await c.execution.getState(id)).execution.status).toBe('stale')
  await expect(c.execution.resume(id)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
})
test('Connections stay in User, filter unknown properties and validate providers', async () => {
  const c = await createMockLauncher('empty').openProject('/demo')
  const { revision } = await c.settings.get('user')
  const path: ['llm', 'connections', string] = [
    'llm',
    'connections',
    'local.v1',
  ]
  const value = {
    provider: 'openai' as const,
    extra: 'discard',
    models: { 'vendor/model': { json: true } },
  }
  const bad = { provider: 'chatgpt' as const, base_url: 'invalid' }
  await expect(
    c.settings.apply({
      layer: 'user',
      revision,
      edits: [{ op: 'set', path, value: bad }],
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  const result = await c.settings.apply({
    layer: 'user',
    revision,
    edits: [{ op: 'set', path, value }],
  })
  expect(result.diagnostics[0]?.severity).toBe('warning')
  expect(JSON.stringify(result)).not.toContain('discard')
  expect(await c.settings.get('project')).not.toHaveProperty('connections')
  expect(await c.connections.listModels('local.v1')).toEqual([
    'local.v1/vendor/model',
  ])
  await expect(
    c.connections.authenticate({
      connectionId: 'local.v1',
      method: 'api_key',
      apiKey: ' ',
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
})
