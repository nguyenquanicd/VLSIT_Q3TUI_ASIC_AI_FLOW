import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SettingsRequest } from '../../src/api/settings'
import {
  definitionTarget,
  workflow,
} from '../../src/server/definitions/workflow'
import { ProjectState } from '../../src/server/persistence/project-state'
import { settings } from '../../src/server/workspace/settings'

let root: string
let home: string
let state: ProjectState
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-edit-errors-'))
  home = join(root, 'user')
  state = ProjectState.open(root)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

test('definition targets distinguish sites and omit absent revisions', () => {
  const key = {
    source: { kind: 'site', siteId: 'shared' },
    kind: 'flow',
    id: 'chip',
  } as const
  const target = { kind: 'definition', id: 'site/shared/flow/chip' }
  expect(definitionTarget(key)).toStrictEqual(target)
  expect(definitionTarget(key, '  ')).toStrictEqual(target)
  expect(definitionTarget(key, 'old')).toStrictEqual({
    ...target,
    revision: 'old',
  })
})

test('settings edits retain layer, attempted revision and diagnostics or latest revision', async () => {
  const api = settings(root, home, state)
  const layer = 'project'
  const { revision } = await api.get(layer)
  const target = { kind: 'settings', id: layer, revision }
  const request: SettingsRequest = {
    layer,
    revision,
    edits: [
      { op: 'set', path: ['execution', 'max_parallel_worktrees'], value: 0 },
    ],
  }
  const { diagnostics } = await api.validate(request)
  await expect(api.apply(request)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
    details: { target, settingsDiagnostics: diagnostics },
  })
  const updated = await api.apply({
    layer: 'session',
    revision,
    edits: [{ op: 'set', path: ['execution', 'max_step_loops'], value: 8 }],
  })
  for (const method of ['validate', 'apply'] as const) {
    await expect(api[method](request)).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { target, currentRevision: updated.settings.revision },
    })
  }
})

test('definition validation keeps source location and conflicts distinguish both revisions', async () => {
  const api = workflow(root, home)
  const key = { source: { kind: 'user' }, kind: 'step', id: 'lint' } as const
  const content = await api.getDefinitionTemplate('step')
  const { revision } = await api.createDefinition({ key, content })
  const target = { kind: 'definition', id: 'user/step/lint', revision }
  await expect(
    api.saveDefinition({ key, revision, content: 'invalid' }),
  ).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
    details: { target, location: { path: expect.any(String) } },
  })
  const updated = await api.saveDefinition({
    key,
    revision,
    content: content.replace('New step', 'Lint step'),
  })
  await expect(
    api.saveDefinition({ key, revision, content }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    details: { target, currentRevision: updated.revision },
  })
  expect((await api.getDefinition(key)).revision).toBe(updated.revision)
})

test('creation, duplication, blocked deletion and selection identify their distinct targets', async () => {
  const api = workflow(root, home)
  const source = { kind: 'project' } as const
  const key = { source, kind: 'step', id: 'lint' } as const
  const draft = { key, content: await api.getDefinitionTemplate('step') }
  await api.createDefinition(draft)
  const details = { target: { kind: 'definition', id: 'project/step/lint' } }
  await expect(api.createDefinition(draft)).rejects.toMatchObject({
    code: 'CONFLICT',
    details,
  })
  await expect(
    api.duplicateDefinition({ source: key, destination: key }),
  ).rejects.toMatchObject({ code: 'CONFLICT', details })
  await api.createDefinition({
    key: { source, kind: 'stage', id: 'verify' },
    content: await api.getDefinitionTemplate('stage'),
  })
  await expect(api.deleteDefinition(key)).rejects.toMatchObject({
    code: 'BLOCKED',
    details,
  })
  await expect(api.selectFlow({ source, id: 'missing' })).rejects.toMatchObject(
    {
      code: 'NOT_FOUND',
      details: { target: { kind: 'definition', id: 'project/flow/missing' } },
    },
  )
})
