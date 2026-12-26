import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowKey } from '../../src/api/common'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'

let root: string
const handles: ProjectState[] = []
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const startedAt = '2026-12-18T00:00:00.000Z'

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-executions-'))
})
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close()
  rmSync(root, { recursive: true, force: true })
})
function open() {
  const state = ProjectState.open(root)
  handles.push(state)
  return state
}

function record(id: string, key = flow): ExecutionRecord {
  return {
    version: 0,
    state: {
      execution: {
        id,
        flow: key,
        mode: 'default',
        scope: { type: 'all' },
        status: 'running',
        startedAt,
        finishedAt: null,
        progress: {
          total: 1,
          completed: 0,
          running: 1,
          waiting: 0,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps: {
        'dv.sim': {
          status: 'running',
          freshness: 'missing',
          currentRunId: `${id}-run`,
          reused: false,
        },
      },
      delegation: [],
    },
    flow: {
      key,
      displayName: 'Chip',
      stages: [],
      dependencies: [],
      artifacts: [],
    },
    target: { branch: 'main', commit: 'abc' },
    preview: {
      id: `${id}-plan`,
      mode: 'default',
      flow: key,
      scope: { type: 'all' },
      force: false,
      steps: [],
      blockers: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    settings: [['loops', { path: ['execution', 'max_step_loops'], value: 5 }]],
    documents: [
      {
        key: { ...key, kind: 'flow' },
        displayName: 'Chip',
        readOnly: false,
        path: 'FLOW.md',
        revision: '1',
        content: '# Chip',
      },
    ],
    capacity: 2,
    runs: [
      {
        id: `${id}-run`,
        executionId: id,
        workId: `${id}-work`,
        worktree: 'work',
        stepId: 'dv.sim',
        revision: '1',
        freshness: 'missing',
        status: 'running',
        startedAt,
        finishedAt: null,
      },
    ],
    activities: [
      {
        id: `${id}-event`,
        executionId: id,
        timestamp: startedAt,
        level: 'info',
        message: 'Started',
      },
    ],
  }
}

test('selective choices persist exact order and distinguish empty from unset by full flow key', () => {
  const first = open()
  const other: FlowKey = {
    id: flow.id,
    source: { kind: 'site', siteId: 'project/lib' },
  }
  const otherSite: FlowKey = {
    id: flow.id,
    source: { kind: 'site', siteId: 'user/lib' },
  }
  expect(first.executions.selection(flow)).toBeNull()
  first.executions.saveSelection({ flow, stepIds: ['dv.sim', 'rtl.build'] })
  first.executions.saveSelection({ flow: other, stepIds: [] })
  const reopened = open()
  expect(reopened.executions.selection(flow)).toEqual({
    flow,
    stepIds: ['dv.sim', 'rtl.build'],
  })
  expect(reopened.executions.selection(other)).toEqual({
    flow: other,
    stepIds: [],
  })
  expect(reopened.executions.selection(otherSite)).toBeNull()
  expect(reopened.executions.latest()).toBeNull()
  reopened.executions.saveSelection({ flow, stepIds: [] })
  expect(first.executions.selection(flow)?.stepIds).toEqual([])
})

test('reopen preserves captures and status across sessions without advancing IPC revisions', () => {
  const first = ProjectState.open(root)
  const a = record('a')
  try {
    expect(first.executions.latest()).toBeNull()
    expect(first.executions.start(a)).toEqual({
      outcome: 'started',
      executionId: 'a',
    })
    expect(a.version).toBe(1)
    expect(first.eventRevision).toBe(0)
  } finally {
    first.close()
  }
  const state = open()
  const store = state.executions
  expect(store.latest()).toEqual(a)
  a.state.execution.status = 'completed'
  a.state.execution.finishedAt = startedAt
  store.save(a)
  expect(state.eventRevision).toBe(0)
  state.endSession(state.session.id)
  state.startSession()
  expect(store.latest()).toEqual(a)
  expect(store.get('a')).toEqual(a)
  expect([store.run('a-run')]).toEqual(a.runs)
  for (const lookup of [() => store.run('unknown'), () => store.get('unknown')])
    expect(lookup).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
})

test('competing handles observe the active slot and reject stale saves', () => {
  const one = open().executions
  const two = open().executions
  const a = record('a')
  one.start(a)
  const stale = two.get('a')
  const b = record('b', { source: { kind: 'user' }, id: 'chip' })
  for (const status of ['running', 'waiting', 'blocked'] as const) {
    a.state.execution.status = status
    const version = a.version
    one.save(a)
    expect(a.version).toBe(version + 1)
    expect(two.start(b)).toEqual({
      outcome: 'already_running',
      executionId: 'a',
      status,
    })
    expect(b.version).toBe(0)
  }
  expect(() => two.save(stale)).toThrow(
    expect.objectContaining({ code: 'CONFLICT' }),
  )
  expect(stale.version).toBe(1)
  expect(two.latest()).toEqual(a)
  expect(two.list(b.flow.key)).toEqual([])
})

for (const status of ['paused', 'stale'] as const) {
  test(`replacement of ${status} is atomic and preserves historical evidence`, () => {
    const one = open().executions
    const two = open().executions
    const a = record('a')
    one.start(a)
    a.state.execution = { ...a.state.execution, status, reason: 'Changed' }
    one.save(a)
    expect(() => two.start(record('a'))).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    expect(one.latest()).toEqual(a)
    const b = record('b')
    two.start(b)
    const old = one.get('a')
    expect(old.state.execution).toMatchObject({
      status: 'superseded',
      finishedAt: startedAt,
    })
    expect(old.version).toBe(a.version + 1)
    expect(old.activities).toEqual(a.activities)
    expect([one.run('a-run')]).toEqual(a.runs)
    expect(one.list(flow)).toEqual([b.state.execution, old.state.execution])
    for (const snapshot of [a, old]) {
      snapshot.state.execution.status = 'running'
      expect(() => one.save(snapshot)).toThrow(
        expect.objectContaining({ code: 'CONFLICT' }),
      )
    }
    expect(one.latest()).toEqual(b)
  })
}

test('history isolates flow sources and sites and uses insertion order for equal timestamps', () => {
  const store = open().executions
  for (const siteId of ['a', 'b', 'a']) {
    const key: FlowKey = { id: flow.id, source: { kind: 'site', siteId } }
    const entry = record(siteId + store.list(key).length, key)
    store.start(entry)
    entry.state.execution.status = 'failed'
    store.save(entry)
  }
  expect(store.list(flow)).toEqual([])
  expect(
    store
      .list({ source: { siteId: 'a', kind: 'site' }, id: flow.id })
      .map((item) => item.id),
  ).toEqual(['a1', 'a0'])
  expect(store.latest()?.state.execution.status).toBe('failed')
})

test('two independent processes racing to start agree on the winner', async () => {
  const store = open().executions
  const script = `
    import { ProjectState } from './src/server/persistence/project-state'
    const state=ProjectState.open(process.env.TEST_ROOT)
    try {
      console.log(JSON.stringify(state.executions.start(JSON.parse(process.env.TEST_RECORD))))
    } finally { state.close() }
  `
  const results = await Promise.all(
    ['a', 'b'].map(async (id) => {
      const child = Bun.spawn([process.execPath, '-e', script], {
        cwd: join(import.meta.dir, '../..'),
        env: {
          ...process.env,
          TEST_ROOT: root,
          TEST_RECORD: JSON.stringify(record(id)),
        },
        stdout: 'pipe',
        stderr: 'inherit',
      })
      const output = await new Response(child.stdout).text()
      expect(await child.exited).toBe(0)
      return JSON.parse(output)
    }),
  )
  const executionId = store.latest()?.state.execution.id
  expect(results).toContainEqual({ outcome: 'started', executionId })
  expect(results).toContainEqual({
    outcome: 'already_running',
    executionId,
    status: 'running',
  })
  expect(store.list(flow)).toHaveLength(1)
}, 30000)
