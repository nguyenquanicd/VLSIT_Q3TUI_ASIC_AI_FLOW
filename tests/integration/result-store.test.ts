import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowKey } from '../../src/api/common'
import type { ReviewItem } from '../../src/api/review'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StoredResult } from '../../src/server/persistence/result-store'

let root: string
const handles: (ProjectState | Database)[] = []
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const blocked = expect.objectContaining({ code: 'BLOCKED' })
const conflict = expect.objectContaining({ code: 'CONFLICT' })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-b7-results-'))
})
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close()
  rmSync(root, { recursive: true, force: true })
})
function open() {
  const state = ProjectState.open(root)
  handles.push(state)
  return state.results
}
function data(stepRunId = 'run', revision = 'v1', key = flow): StoredResult {
  const ref = { stepRunId, revision }
  const item = (artifactId: string, itemId: string): ReviewItem => ({
    result: ref,
    artifactId,
    itemId,
    itemRevision: 'body',
    path: artifactId,
    label: itemId,
    tickets: [],
    confirmedAt: null,
  })
  return {
    flow: key,
    executionId: 'execution',
    workId: 'work',
    approvable: true,
    inputs: { rtl: 'input' },
    evidence: [
      {
        revision: 'file',
        files: [{ path: 'spec', size: 12, binary: false }],
        hashes: { spec: 'hash' },
      },
    ],
    checks: [
      {
        check: { kind: 'exists', artifact: 'spec', onFail: 'fail' },
        status: 'passed',
        evidence: [{ kind: 'tool', id: 'lint' }],
      },
    ],
    result: {
      ref,
      stepId: 'dv.lint',
      gate: 'manual',
      blockingTickets: [],
      repairStarted: false,
      approval: null,
      canApprove: false,
      review: { total: 0, remaining: 0, byArtifact: [] },
      outputs: [
        { flow: key, artifactId: 'spec', revision: 'file' },
        { flow: key, artifactId: 'report', revision: 'table' },
      ],
    },
    items: [item('spec', 'a'), item('spec', 'b'), item('report', 'a')],
  }
}

test('manual review counts all artifacts, persists evidence and records a separate approval', () => {
  const first = ProjectState.open(root)
  const original = data()
  const { ref } = original.result
  try {
    const store = first.results
    store.put(original)
    const item = store.confirmItem({
      result: ref,
      artifactId: 'spec',
      itemId: 'a',
      itemRevision: 'body',
    })
    expect(item.confirmedAt).toBeString()
    expect(store.get('run').result.review).toEqual({
      total: 3,
      remaining: 2,
      byArtifact: [
        { artifactId: 'spec', total: 2, remaining: 1 },
        { artifactId: 'report', total: 1, remaining: 1 },
      ],
    })
    expect(() => store.approve(ref, 'early')).toThrow(blocked)
    const result = store.confirmAll(ref)
    expect(result.review.remaining).toBe(0)
    expect(result.approval).toBeNull()
    expect(result.canApprove).toBe(true)
    expect(store.get('run').items[0]?.confirmedAt).toBe(item.confirmedAt)
    const approval = store.approve(ref, 'commit')
    expect(approval).toMatchObject({
      actor: 'user',
      authorization: null,
      result: ref,
    })
    expect(approval.evidence).toContainEqual({ kind: 'tool', id: 'lint' })
    expect(approval.evidence).toContainEqual({
      kind: 'artifact',
      id: 'spec',
      revision: 'file',
    })
    expect(first.eventRevision).toBe(0)
  } finally {
    first.close()
  }
  const peer = open()
  peer.put(original)
  expect(peer.get('run')).toMatchObject({
    commit: 'commit',
    inputs: original.inputs,
    evidence: original.evidence,
    result: {
      approval: { result: ref },
      canApprove: false,
      review: { remaining: 0 },
    },
  })
  expect(() => peer.approve(ref, 'duplicate')).toThrow(blocked)
})

test('evidence retains metadata and hashes without inline file content', () => {
  const store = open()
  const row = data()
  const original = structuredClone(row.evidence)
  for (const entry of row.evidence)
    for (const file of entry.files)
      Object.assign(file, { content: 'inline file content' })
  store.put(row)
  expect(store.get('run').evidence).toEqual(original)
})

test('a newer revision rejects stale writes and leaves historical snapshots available', () => {
  const store = open()
  const peer = open()
  const old = data()
  store.put(old)
  store.confirmAll(old.result.ref)
  store.approve(old.result.ref, 'first')
  const next = data('run', 'v2')
  next.items.reverse()
  for (const item of next.items) {
    item.path = 'moved'
    if (item.artifactId === 'report') item.itemRevision = 'changed'
  }
  peer.put(next)
  const current = store.get('run')
  expect(current.result.approval).toBeNull()
  expect(current.result.review.remaining).toBe(1)
  expect(current.items[0]?.confirmedAt).toBeNull()
  expect(store.get('run', 'v1').commit).toBe('first')
  expect(() => store.put(old)).toThrow(conflict)
  expect(() => store.confirmAll(old.result.ref)).toThrow(
    expect.objectContaining({
      code: 'CONFLICT',
      details: {
        target: { kind: 'result', id: 'run', revision: 'v1' },
        currentRevision: 'v2',
      },
    }),
  )
  expect(() => store.approve(old.result.ref, 'wrong')).toThrow(conflict)
  expect(() =>
    store.confirmItem({
      result: next.result.ref,
      artifactId: 'report',
      itemId: 'a',
      itemRevision: 'body',
    }),
  ).toThrow(conflict)
  expect(peer.get('run')).toEqual(current)
  expect(store.all(flow).map((row) => row.result.ref.revision)).toEqual([
    'v2',
    'v1',
  ])
  expect(() => store.get('missing')).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND' }),
  )
})

test('confirmation identity includes flow source, step, output, stable ID and content', () => {
  const store = open()
  store.put(data())
  store.confirmItem({
    result: data().result.ref,
    artifactId: 'spec',
    itemId: 'a',
    itemRevision: 'body',
  })
  const next = data('next')
  next.items.reverse()
  store.put(next)
  expect(
    store.get('next').items.map((item) => Boolean(item.confirmedAt)),
  ).toEqual([false, false, true])
  const otherStep = data('step')
  otherStep.result.stepId = 'dv.sim'
  store.put(otherStep)
  const otherFlow = data('site', 'v1', {
    source: { kind: 'site', siteId: 'lib' },
    id: flow.id,
  })
  store.put(otherFlow)
  expect(store.get('step').result.review.remaining).toBe(3)
  expect(store.get('site').result.review.remaining).toBe(3)
  expect(store.all(flow).map((row) => row.result.ref.stepRunId)).toEqual([
    'step',
    'next',
    'run',
  ])
})

test('failed, pending and repaired results cannot be confirmed or approved', () => {
  const store = open()
  for (const mode of ['failed', 'pending', 'repair', 'unavailable'] as const) {
    const row = data(mode)
    if (mode === 'repair') row.result.repairStarted = true
    else if (mode === 'unavailable') row.approvable = false
    else for (const check of row.checks) check.status = mode
    store.put(row)
    expect(() => store.confirmAll(row.result.ref)).toThrow(blocked)
    expect(() => store.approve(row.result.ref, 'wrong')).toThrow(blocked)
    expect(store.get(mode).result.review.remaining).toBe(3)
  }
})

test('blocking tickets prevent approval while warnings and delegated gates preserve item status', () => {
  const store = open()
  const row = data()
  row.result.blockingTickets = ['ticket']
  store.put(row)
  expect(store.confirmAll(row.result.ref).canApprove).toBe(false)
  expect(() => store.approve(row.result.ref, 'wrong')).toThrow(blocked)
  row.result.blockingTickets = []
  store.put(row)
  expect(store.get('run').result.canApprove).toBe(true)
  for (const gate of ['auto', 'unattended'] as const) {
    const other = data(gate)
    other.result.gate = gate
    for (const item of other.items) item.itemRevision = gate
    for (const check of other.checks) check.status = 'warning'
    store.put(other)
    store.approve(other.result.ref, 'approved')
    expect(store.get(gate).result.review.remaining).toBe(3)
  }
  const empty = data('empty')
  empty.items = []
  store.put(empty)
  expect(store.get('empty').result).toMatchObject({
    canApprove: true,
    approval: null,
  })
})

test('a failed bulk write rolls back the review and its reusable confirmations', () => {
  const store = open()
  store.put(data())
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  handles.push(db)
  db.run(`CREATE TRIGGER reject_review BEFORE UPDATE ON step_results
    BEGIN SELECT RAISE(FAIL,'review failed'); END`)
  expect(() => store.confirmAll(data().result.ref)).toThrow('review failed')
  expect(store.get('run').result.review.remaining).toBe(3)
  store.put(data('next'))
  expect(store.get('next').result.review.remaining).toBe(3)
})
