import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StoredResult } from '../../src/server/persistence/result-store'

const user = { actor: 'user', authorization: null } as const
const assistant = {
  actor: 'assistant',
  authorization: { kind: 'decision', id: 'decision', revision: 'r1' },
} as const
const ref = { stepRunId: 'run', revision: 'v1' }
const flow = { source: { kind: 'project' }, id: 'flow' } as const
function result(stepRunId = 'run', revision = 'v1'): StoredResult {
  return {
    flow,
    executionId: 'execution',
    workId: stepRunId,
    approvable: true,
    inputs: { rtl: 'source' },
    checks: [],
    evidence: [],
    items: [],
    result: {
      ref: { stepRunId, revision },
      stepId: 'chip.lint',
      gate: 'auto',
      outputs: [{ flow, artifactId: 'report', revision: 'report-v1' }],
      approval: null,
      canApprove: false,
      repairStarted: false,
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
    },
  }
}
let root: string
let state: ProjectState
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-merge-state-'))
  state = ProjectState.open(root)
  state.results.put(result())
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})
test('a durable reservation survives restart and publishes the original decision only', () => {
  const approval = state.results.reserveApproval(ref, assistant)
  expect(approval.evidence).toEqual([
    { kind: 'artifact', id: 'report', revision: 'report-v1' },
  ])
  state.close()
  state = ProjectState.open(root)
  const store = state.results
  store.put(result())
  expect(store.pendingApprovals()).toEqual([store.get('run')])
  expect(store.get('run')).toMatchObject({
    mergeState: 'pending',
    result: { canApprove: false, approval },
  })
  expect(store.get('run').commit).toBeUndefined()
  expect(store.reserveApproval(ref, assistant)).toEqual(approval)
  expect(() => store.confirmAll(ref)).toThrow()
  expect(() => store.approve(ref, 'wrong', user)).toThrow()
  expect(() =>
    store.approve(ref, 'wrong', {
      actor: 'assistant',
      authorization: { ...assistant.authorization, revision: 'r2' },
    }),
  ).toThrow()
  expect(store.get('run').commit).toBeUndefined()
  expect(store.approve(ref, 'target', assistant)).toEqual(approval)
  expect(store.pendingApprovals()).toEqual([])
  store.put(result())
  expect(store.get('run')).toMatchObject({
    mergeState: 'merged',
    commit: 'target',
    result: { approval, canApprove: false },
  })
  expect(() => store.withdrawApproval(ref)).toThrow()
  expect(() => store.approve(ref, 'duplicate', assistant)).toThrow()
})

test('withdrawal reopens review and stale snapshots cannot restore the reservation', () => {
  const store = state.results
  store.reserveApproval(ref, assistant)
  const stale = store.get('run')
  store.withdrawApproval(ref)
  store.put(stale)
  expect(store.get('run')).toMatchObject({
    mergeState: 'withdrawn',
    result: { approval: null, canApprove: true },
  })
  expect(store.pendingApprovals()).toEqual([])
  const fresh = store.reserveApproval(ref, user)
  expect(store.approve(ref, 'new')).toEqual(fresh)
  expect(fresh.actor).toBe('user')
})

test('superseding a pending revision retires only that decision and rejects stale writes', () => {
  const store = state.results
  store.reserveApproval(ref, user)
  const old = store.get('run')
  const other = result('other')
  store.put(other)
  store.reserveApproval(other.result.ref, user)
  expect(store.pendingApprovals()).toHaveLength(2)
  const next = structuredClone(old)
  next.result.ref.revision = 'v2'
  store.put(next)
  expect(store.pendingApprovals()).toEqual([store.get('other')])
  expect(store.get('run', 'v1')).toMatchObject({
    mergeState: 'withdrawn',
    result: { approval: null },
  })
  expect(store.get('run').mergeState).toBeUndefined()
  expect(store.get('run').result.approval).toBeNull()
  expect(() => store.put(old)).toThrow()
  expect(() => store.reserveApproval(ref, user)).toThrow()
  expect(() => store.approve(ref, 'old')).toThrow()
  expect(() => store.withdrawApproval(ref)).toThrow()
  store.approve(next.result.ref, 'direct')
  expect(store.get('run')).toMatchObject({
    mergeState: 'merged',
    commit: 'direct',
  })
})

test('a rejected replacement leaves the pending revision and approval intact', () => {
  const store = state.results
  const approval = store.reserveApproval(ref, user)
  const replacement = result('run', 'v2')
  const item = {
    result: replacement.result.ref,
    artifactId: 'report',
    itemId: 'duplicate',
    itemRevision: 'body',
    label: 'Finding',
    path: 'report',
    confirmedAt: null,
    tickets: [],
  }
  replacement.items = [item, item]
  expect(() => store.put(replacement)).toThrow('Duplicate review item.')
  expect(store.pendingApprovals()).toEqual([store.get('run')])
  expect(store.get('run').result.approval).toEqual(approval)
})

test('publication rolls back with the caller and rechecks blockers and evidence', () => {
  const store = state.results
  const approval = store.reserveApproval(ref, user)
  expect(() =>
    state.integration.atomic(() => {
      store.approve(ref, 'interrupted')
      throw Error('checkpoint failed')
    }),
  ).toThrow('checkpoint failed')
  expect(store.get('run').commit).toBeUndefined()
  expect(store.pendingApprovals()[0]?.result.approval).toEqual(approval)
  store.link(ref, 'blocker', true)
  expect(() => store.approve(ref, 'blocked')).toThrow()
  store.link(ref, 'blocker', false)
  const changed = result()
  changed.inputs.rtl = 'changed'
  store.put(changed)
  expect(store.pendingApprovals()).toEqual([])
  expect(store.get('run').result.approval).toBeNull()
  store.reserveApproval(ref, user)
  store.startRepair(ref)
  expect(store.pendingApprovals()).toEqual([])
  expect(() => store.reserveApproval(ref, user)).toThrow()
})
