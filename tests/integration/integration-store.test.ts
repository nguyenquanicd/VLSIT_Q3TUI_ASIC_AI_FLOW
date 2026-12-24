import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowKey } from '../../src/api/common'
import type { Intent } from '../../src/server/persistence/integration-store'
import { ProjectState } from '../../src/server/persistence/project-state'

const intent: Intent = {
  ref: { stepRunId: 'run', revision: 'revision' },
  executionId: 'execution',
  branch: 'main',
  base: 'before',
  next: 'after',
}
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
let root: string
let state: ProjectState

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-approval-'))
  state = ProjectState.open(root)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})
function reopen() {
  state.close()
  state = ProjectState.open(root)
}

function seed() {
  state.executions.start({
    state: {
      execution: {
        id: intent.executionId,
        flow,
        mode: 'default',
        scope: { type: 'all' },
        status: 'waiting',
        startedAt: '2026-12-18T00:00:00.000Z',
        finishedAt: null,
        progress: {
          total: 1,
          completed: 0,
          running: 0,
          waiting: 1,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps: {},
      delegation: [],
    },
    flow: {
      key: flow,
      displayName: 'Chip',
      stages: [],
      dependencies: [],
      artifacts: [],
    },
    target: { branch: intent.branch, commit: intent.base },
    preview: {
      id: 'preview',
      flow,
      mode: 'default',
      scope: { type: 'all' },
      force: false,
      steps: [],
      blockers: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    capacity: 1,
    runs: [],
    activities: [],
    version: 0,
  })
  state.results.put({
    result: {
      ref: intent.ref,
      stepId: 'dv.sim',
      gate: 'manual',
      outputs: [],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: null,
      canApprove: true,
      repairStarted: false,
    },
    flow,
    executionId: intent.executionId,
    workId: 'work',
    inputs: {},
    checks: [],
    items: [],
    evidence: [],
    approvable: true,
  })
}

function finalize() {
  const approval = state.results.approve(intent.ref, intent.next)
  const execution = state.executions.get(intent.executionId)
  execution.target.commit = intent.next
  state.executions.save(execution)
  return approval
}

test('only one intent can be pending across handles and reopening leaves recovery to the caller', () => {
  expect(state.integration.pending()).toBeNull()
  const peer = ProjectState.open(root)
  try {
    state.integration.begin(intent)
    expect(() => peer.integration.begin({ ...intent, next: 'other' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    expect(peer.integration.pending()).toEqual(intent)
  } finally {
    peer.close()
  }
  reopen()
  expect(state.integration.pending()).toEqual(intent)
  state.integration.clear()
  state.integration.clear()
  reopen()
  expect(state.integration.pending()).toBeNull()
})

test('nested approval and execution writes roll back together and can be retried after reopen', () => {
  seed()
  state.integration.begin(intent)
  const before = state.executions.get(intent.executionId)
  expect(() =>
    state.integration.atomic(() => {
      finalize()
      expect(state.integration.pending()).toEqual(intent)
      throw new Error('finalization failed')
    }),
  ).toThrow('finalization failed')
  reopen()
  expect(state.integration.pending()).toEqual(intent)
  expect(state.results.get('run').result.approval).toBeNull()
  expect(state.executions.get(intent.executionId)).toEqual(before)
  const approval = state.integration.atomic(finalize)
  reopen()
  expect(state.integration.pending()).toBeNull()
  expect(state.results.get('run')).toMatchObject({
    commit: intent.next,
    result: { approval },
  })
  expect(state.executions.get(intent.executionId)).toMatchObject({
    target: { commit: intent.next },
    version: before.version + 1,
  })
  expect(state.eventRevision).toBe(0)
})

test('a failed intent deletion rolls back otherwise successful finalization', () => {
  seed()
  state.integration.begin(intent)
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(`CREATE TRIGGER fail_clear BEFORE DELETE ON integration_intent
      BEGIN SELECT RAISE(FAIL,'clear failed'); END`)
  } finally {
    db.close()
  }
  expect(() => state.integration.atomic(finalize)).toThrow('clear failed')
  reopen()
  expect(state.integration.pending()).toEqual(intent)
  expect(state.results.get('run').result.approval).toBeNull()
  expect(state.executions.get(intent.executionId).target.commit).toBe(
    intent.base,
  )
})

test('version six data survives migration and manual approval works without an intent', () => {
  seed()
  const old = state.results.get('run')
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(`DROP TABLE step_sessions;
      DROP TABLE deferred_updates;
      DROP TABLE assistant_claims;
      DROP TABLE assistant_messages;
      DROP TABLE assistant_project;
      DROP TABLE assistant_sessions;
      DROP TABLE model_checkpoints;
      DROP TABLE provider_quotas;
      DROP TABLE usage_budgets;
      DROP TABLE usage_calls;
      DROP TABLE result_ticket_links;
      DROP TABLE ticket_entries;
      DROP TABLE ticket_threads;
      DROP TABLE integration_intent;
      PRAGMA user_version=6;`)
  } finally {
    db.close()
  }
  reopen()
  expect(state.results.get('run')).toEqual(old)
  expect(state.integration.pending()).toBeNull()
  state.results.put({ ...old, manual: true, deleted: ['obsolete.v'] })
  const approval = state.integration.atomic(finalize)
  reopen()
  expect(state.results.get('run')).toMatchObject({
    manual: true,
    deleted: ['obsolete.v'],
    result: { approval },
  })
  expect(state.integration.pending()).toBeNull()
})
