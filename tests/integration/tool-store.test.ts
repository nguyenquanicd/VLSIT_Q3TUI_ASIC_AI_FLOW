import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskInvocation } from '../../src/api/execution'
import type { ToolCallDetails } from '../../src/api/tools'
import { ProjectState } from '../../src/server/persistence/project-state'

let root: string
const handles: (ProjectState | Database)[] = []
const time = '2026-12-18T00:00:00.000Z'
const later = '2026-12-18T00:01:00.000Z'

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-tools-'))
})
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close()
  rmSync(root, { recursive: true, force: true })
})

function open(path = root) {
  const state = ProjectState.open(path)
  handles.push(state)
  return state.tools
}

function invocation(id = 'task'): TaskInvocation {
  return {
    id,
    stepRunId: 'run',
    taskId: 'simulate',
    declarationId: 'sim',
    type: 'tool',
    status: 'running',
    startedAt: time,
    finishedAt: null,
    toolCallIds: [],
  }
}

function call(id = 'first'): ToolCallDetails {
  return {
    id,
    retryOf: null,
    executionId: 'execution',
    taskInvocationId: 'task',
    stepId: 'dv.sim',
    tool: 'simulate',
    worktree: 'work',
    cpuCores: 0,
    ramBytes: null,
    readBytesPerSecond: null,
    writeBytesPerSecond: null,
    status: 'running',
    statusAt: time,
    lastLogAt: null,
    progress: null,
    waitReason: null,
    actions: ['interrupt'],
    startedAt: time,
    endedAt: null,
    exitCode: null,
    errors: null,
    warnings: null,
  }
}

test('interrupted calls and retries survive reload in dispatch order without duplicates', () => {
  const state = ProjectState.open(root)
  const interrupted: ToolCallDetails = {
    ...call(),
    status: 'interrupted',
    endedAt: later,
    statusAt: later,
    actions: ['retry'],
  }
  try {
    state.tools.putInvocation(invocation())
    state.tools.putCall(call())
    state.tools.putCall(interrupted)
    expect(state.eventRevision).toBe(0)
  } finally {
    state.close()
  }
  const tools = open()
  const peer = open()
  const stale = peer.invocation('task')
  expect(stale.toolCallIds).toEqual(['first'])
  const retry = {
    ...call('second'),
    retryOf: 'first',
    startedAt: later,
    statusAt: later,
  }
  tools.putCall(retry)
  peer.putCall(retry)
  const done: ToolCallDetails = {
    ...retry,
    status: 'completed',
    endedAt: later,
    exitCode: 0,
    warnings: 1,
    errors: 0,
    actions: [],
  }
  tools.putCall(done)
  peer.putInvocation({ ...stale, status: 'completed', finishedAt: later })
  expect(tools.invocation('task')).toEqual({
    ...stale,
    status: 'completed',
    finishedAt: later,
    toolCallIds: ['first', 'second'],
  })
  expect(peer.calls()).toEqual([done, interrupted])
  expect(peer.call('first')).toEqual(interrupted)
})

test('lists by start time with stable dispatch order for ties and filters by step run', () => {
  const tools = open()
  tools.putInvocation({ ...invocation('later'), startedAt: later })
  tools.putInvocation(invocation())
  tools.putInvocation(invocation('next'))
  tools.putInvocation({ ...invocation('other'), stepRunId: 'other-run' })
  tools.putInvocation({ ...invocation(), status: 'waiting' })
  expect(tools.invocations('run').map((item) => item.id)).toEqual([
    'task',
    'next',
    'later',
  ])
  expect(tools.invocations('missing')).toEqual([])
  tools.putCall({ ...call('later'), startedAt: later })
  tools.putCall(call())
  tools.putCall(call('next'))
  tools.putCall({ ...call(), cpuCores: 1 })
  expect(tools.calls().map((item) => item.id)).toEqual([
    'later',
    'next',
    'first',
  ])
  expect(tools.invocation('task').toolCallIds).toEqual([
    'later',
    'first',
    'next',
  ])
})

test('missing records and invalid ownership leave history unchanged', () => {
  const tools = open()
  const missing = expect.objectContaining({ code: 'NOT_FOUND' })
  expect(() => tools.invocation('missing')).toThrow(missing)
  expect(() => tools.call('missing')).toThrow(missing)
  expect(() => tools.putCall(call())).toThrow(missing)
  tools.putInvocation(invocation())
  expect(() => tools.putCall({ ...call(), retryOf: 'missing' })).toThrow(
    missing,
  )
  expect(tools.calls()).toEqual([])
  tools.putCall(call())
  tools.putInvocation(invocation('other'))
  const conflict = expect.objectContaining({ code: 'CONFLICT' })
  expect(() => tools.putCall({ ...call(), taskInvocationId: 'other' })).toThrow(
    conflict,
  )
  expect(() =>
    tools.putCall({
      ...call('retry'),
      retryOf: 'first',
      taskInvocationId: 'other',
    }),
  ).toThrow(conflict)
  expect(() =>
    tools.putInvocation({ ...invocation(), stepRunId: 'other-run' }),
  ).toThrow(conflict)
  expect(tools.calls()).toEqual([call()])
  expect(tools.invocation('other').toolCallIds).toEqual([])
})

test('failed invocation append rolls back the call insert', () => {
  const tools = open()
  tools.putInvocation(invocation())
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  handles.push(db)
  db.run(`CREATE TRIGGER reject_dispatch BEFORE UPDATE ON task_invocations
    BEGIN SELECT RAISE(FAIL,'dispatch failed'); END`)
  expect(() => tools.putCall(call())).toThrow('dispatch failed')
  expect(tools.calls()).toEqual([])
  expect(tools.invocation('task')).toEqual(invocation())
})

test('trust is scoped to the exact project, source and revision and survives session changes', () => {
  const state = ProjectState.open(root)
  try {
    expect(state.tools.trusted('setup', 'v1')).toBe(false)
    state.tools.decide('setup', 'v1', true)
    state.endSession(state.session.id)
  } finally {
    state.close()
  }
  const tools = open()
  expect(tools.trusted('setup', 'v1')).toBe(true)
  expect(tools.trusted('setup', 'v2')).toBe(false)
  expect(tools.trusted('other', 'v1')).toBe(false)
  expect(open(join(root, 'other')).trusted('setup', 'v1')).toBe(false)
  tools.decide('setup', 'v2', true)
  tools.decide('setup', 'v1', false)
  expect(open().trusted('setup', 'v1')).toBe(false)
  expect(tools.trusted('setup', 'v2')).toBe(true)
})

test('a failed invocation update rolls back the call outcome', () => {
  const store = open()
  store.putInvocation(invocation())
  store.putCall(call())
  const done = { ...call(), endedAt: later, status: 'completed' }
  expect(() =>
    store.finish(done, { ...invocation(), stepRunId: 'wrong' }),
  ).toThrow()
  expect(store.live().map((c) => c.id)).toEqual(['first'])
  store.finish(done, {
    ...invocation(),
    status: 'completed',
    finishedAt: later,
  })
  expect(store.live()).toHaveLength(0)
  expect(store.invocation('task').toolCallIds).toEqual(['first'])
})
