import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../../src/api/error'
import type { StepInstanceId } from '../../src/api/workflow'
import { ProjectState } from '../../src/server/persistence/project-state'

let root: string
const handles: (ProjectState | Database)[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-session-'))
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

function inspect() {
  const directory = join(root, '.q3studio', 'state')
  mkdirSync(directory, { recursive: true })
  const db = new Database(join(directory, 'project.sqlite'), { create: true })
  handles.push(db)
  return db
}

const values = { execution: { max_step_loops: 3 } }

test('reopening restores the session and overrides until explicit end', () => {
  const first = ProjectState.open(root)
  const session = first.session
  try {
    expect(first.advanceEvent()).toBe(1)
    first.writeSessionOverrides(
      session.id,
      first.readSessionOverrides().revision,
      values,
    )
  } finally {
    first.close()
  }
  const restored = open()
  expect(restored.session).toEqual(session)
  expect(restored.eventRevision).toBe(1)
  expect(restored.advanceEvent()).toBe(2)
  expect(restored.readSessionOverrides().values).toEqual(values)
  restored.endSession(session.id)
  expect(restored.eventRevision).toBe(3)
  expect(() => restored.advanceEvent()).toThrow(ApiError)
  const next = open()
  expect(next.eventRevision).toBe(0)
  expect(next.session.id).not.toBe(session.id)
  expect(next.readSessionOverrides().values).toEqual({})
  expect(
    inspect()
      .query('SELECT ended_at, overrides FROM project_sessions WHERE id = ?')
      .get(session.id),
  ).toEqual({ ended_at: expect.any(String), overrides: '{}' })
})

test('shared handles reject stale settings and stale session commands', () => {
  const a = open()
  const b = open()
  const { id } = a.session
  expect(b.session).toEqual(a.session)
  const { revision } = b.readSessionOverrides()
  a.writeSessionOverrides(id, revision, values)
  expect(() => b.writeSessionOverrides(id, revision, {})).toThrow(ApiError)
  expect(b.readSessionOverrides().values).toEqual(values)
  expect(() => a.endSession('wrong')).toThrow(ApiError)
  a.endSession(id)
  const next = open()
  expect(() => b.endSession(id)).toThrow(
    expect.objectContaining({ code: 'CONFLICT' }),
  )
  expect(() => b.endSession(next.session.id)).toThrow(ApiError)
  expect(() => b.readSessionOverrides()).toThrow(ApiError)
  expect(open().session).toEqual(next.session)
})

test('explicit open reuses the handle and rejects commands from the previous session', () => {
  const state = open()
  const peer = open()
  const previous = state.session
  const { revision } = state.readSessionOverrides()
  expect(state.startSession()).toEqual(previous)
  state.writeSessionOverrides(previous.id, revision, values)
  state.endSession(previous.id)

  const next = state.startSession()
  expect(next.id).not.toBe(previous.id)
  expect(state.session).toEqual(next)
  expect(peer.startSession()).toEqual(next)
  expect(() => state.endSession(previous.id)).toThrow(ApiError)
  expect(() =>
    state.writeSessionOverrides(previous.id, revision, values),
  ).toThrow(ApiError)
  expect(state.readSessionOverrides().values).toEqual({})
  state.endSession(next.id)
  expect(open().session.id).not.toBe(next.id)
})

test('failed closure rolls back the interval and overrides together', () => {
  const state = open()
  const { id } = state.session
  state.writeSessionOverrides(id, state.readSessionOverrides().revision, values)
  inspect().run(`CREATE TRIGGER fail_end AFTER UPDATE OF ended_at ON project_sessions
    BEGIN SELECT RAISE(FAIL, 'closure failed'); END`)
  expect(() => state.endSession(id)).toThrow('closure failed')
  expect(state.eventRevision).toBe(0)
  expect(open().session.id).toBe(id)
  expect(state.readSessionOverrides().values).toEqual(values)
})

test('upgrades a populated version one database in place', () => {
  const db = inspect()
  db.run(`CREATE TABLE project_sessions (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT) STRICT;
    CREATE UNIQUE INDEX one_active_session ON project_sessions ((1)) WHERE ended_at IS NULL;
    INSERT INTO project_sessions VALUES ('existing', '2026-01-01T00:00:00.000Z', NULL);
    PRAGMA user_version = 1;`)
  const state = open()
  expect(state.session.id).toBe('existing')
  expect(state.readSessionOverrides().values).toEqual({})
  expect(state.executions.latest()).toBeNull()
  expect(state.tools.calls()).toEqual([])
  expect(
    state.results.all({ source: { kind: 'project' }, id: 'chip' }),
  ).toEqual([])
  expect(state.assistant.sessions()).toEqual([state.assistant.session()])
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
})

test('v13 preserves existing records and isolates durable STEP sessions by project', () => {
  const first = ProjectState.open(root)
  const oldSession = first.session.id
  const checkpoint = {
    invocationId: 'invocation',
    stepRunId: 'run',
    requestId: 'request',
    connectionId: 'offline',
    modelId: 'fixture',
    retries: 2,
  }
  first.models.put(checkpoint)
  first.close()
  // Recreate the populated pre-v13 schema without changing pre-existing rows.
  const db = inspect()
  db.run(
    'DROP TABLE step_web_decisions; DROP TABLE tool_evidence; DROP TABLE step_sessions; PRAGMA user_version = 12;',
  )
  const state = open()
  expect(state.models.get(checkpoint.invocationId)).toEqual(checkpoint)
  expect(state.session.id).toBe(oldSession)
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
  const flow = { source: { kind: 'project' }, id: 'chip' } as const
  const id = state.models.stepSession(flow, 'design.rtl')
  expect(open().models.stepSession(flow, 'design.rtl')).toBe(id)
  expect(state.models.stepSession(flow, 'verify.rtl')).not.toBe(id)
  expect(
    state.models.stepSession(
      { ...flow, source: { kind: 'site', siteId: 'fixture' } },
      'design.rtl',
    ),
  ).not.toBe(id)
  state.endSession(oldSession)
  const reopened = open()
  expect(reopened.session.id).not.toBe(oldSession)
  expect(reopened.models.stepSession(flow, 'design.rtl')).toBe(id)
  const other = ProjectState.open(join(root, 'another-project'))
  try {
    expect(other.models.stepSession(flow, 'design.rtl')).not.toBe(id)
  } finally {
    other.close()
  }
})

test('v14 preserves legacy tool calls without reconstructing their evidence', () => {
  const first = ProjectState.open(root)
  const invocation = {
    id: 'invoke',
    toolCallIds: ['call'],
    stepRunId: 'step-run',
    taskId: 'lint',
    declarationId: 'lint',
    type: 'tool',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00Z',
    finishedAt: '2026-01-01T00:01:00Z',
  } as const
  const call = {
    id: 'call',
    retryOf: null,
    executionId: 'execute',
    taskInvocationId: invocation.id,
    stepId: 'chip.lint',
    tool: 'lint',
    worktree: 'fixture-worktree',
    cpuCores: null,
    ramBytes: null,
    readBytesPerSecond: null,
    writeBytesPerSecond: null,
    status: 'completed',
    statusAt: invocation.finishedAt,
    lastLogAt: null,
    progress: null,
    waitReason: null,
    actions: [],
    startedAt: invocation.startedAt,
    endedAt: invocation.finishedAt,
    exitCode: 0,
    errors: 0,
    warnings: 1,
  } satisfies import('../../src/api/tools').ToolCallDetails
  const parent = { ...invocation, toolCallIds: [...invocation.toolCallIds] }
  first.tools.putInvocation(parent)
  first.tools.finish(call, parent)
  first.close()
  const db = inspect()
  db.run('DROP TABLE tool_evidence; PRAGMA user_version = 13;')
  const upgraded = open()
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
  expect(upgraded.tools.call(call.id)).toEqual(call)
  expect(upgraded.tools.evidence(call.id)).toBeUndefined()

  const next = { ...call, id: 'next-call' }
  const evidence = {
    workId: 'work',
    revision: 'revision',
    log: 'closed-log-fixture',
    reports: [],
  }
  upgraded.tools.finish(next, parent, evidence)
  expect(open().tools.evidence(next.id)).toEqual(evidence)
  expect(() =>
    upgraded.tools.finish({ ...next, warnings: 2 }, parent, evidence),
  ).toThrow()
  expect(upgraded.tools.call(next.id)).toEqual(next)
  expect(upgraded.tools.invocation(parent.id).toolCallIds).toEqual([
    call.id,
    next.id,
  ])
})

test('selective migration preserves project state and differentiates absent and empty preferences', () => {
  const flow = { source: { kind: 'project' }, id: 'chip' } as const
  const first = ProjectState.open(root)
  const session = first.session
  first.executions.defer(flow, 'saved-definition')
  first.close()
  const db = inspect()
  db.run('DROP TABLE execution_selections; PRAGMA user_version = 16;')

  const upgraded = open()
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
  expect(upgraded.session).toEqual(session)
  expect(upgraded.executions.deferred(flow)).toBe('saved-definition')
  expect(upgraded.executions.selection(flow)).toBeNull()
  upgraded.executions.saveSelection({ flow, stepIds: [] })
  expect(open().executions.selection(flow)).toEqual({ flow, stepIds: [] })
})

test('legacy conversation reasoning, Default, model and draft survive the catalog and preference migration', () => {
  const state = open()
  const model = 'team/vendor/model'
  const conversation = state.assistant.model(model)
  state.assistant.saveDraft('Old draft')
  const fallback = state.assistant.create()
  state.assistant.model(model)
  state.assistant.switchSession(conversation.id)
  const db = inspect()
  db.run(`DROP TABLE assistant_reasoning_selections;
    DROP TABLE assistant_reasoning_preferences;
    DROP TABLE assistant_catalog;
    CREATE TABLE assistant_reasoning (
      session_id TEXT PRIMARY KEY REFERENCES assistant_sessions(id),
      model TEXT NOT NULL,
      variant TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 18;`)
  db.run('INSERT INTO assistant_reasoning VALUES (?,?,?)', [
    conversation.id,
    model,
    'high',
  ])
  const migrated = open()
  expect(migrated.assistant.session()).toEqual(conversation)
  expect(migrated.assistant.draft()).toBe('Old draft')
  expect(migrated.assistant.reasoning(conversation.id)).toMatchObject({
    model,
    variant: 'high',
  })
  expect(migrated.assistant.reasoning(fallback.id)).toMatchObject({
    model,
    variant: null,
  })
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
})

test('STEP selection migration preserves checkpoints and isolates execution and STEP keys', () => {
  const first = open()
  const db = inspect()
  const checkpoint = {
    invocationId: 'invocation',
    stepRunId: 'run',
    requestId: 'request',
    connectionId: 'captured',
    modelId: 'model',
    retries: 2,
  }
  first.models.put(checkpoint)
  const seed = db.query(
    'INSERT INTO executions(flow_key, record) VALUES (?, ?)',
  )
  for (const id of ['one', 'two'])
    seed.run(
      'flow',
      JSON.stringify({
        state: { execution: { id, status: 'completed' } },
        version: 0,
      }),
    )
  db.run('DROP TABLE step_model_selections; PRAGMA user_version = 19;')

  const { models } = open()
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
  expect(models.get(checkpoint.invocationId)).toEqual(checkpoint)
  const stepId = 'design review.lint pass'
  const paddedId = ' design review.lint pass '
  expect(models.stepSelection('one', stepId)).toBeNull()
  const selection = { model: 'next/vendor/model', variant: 'medium' }
  const neighbor = { model: 'next/vendor/other', variant: null }
  models.setStepSelection('one', stepId, selection)
  models.setStepSelection('one', paddedId, neighbor)
  for (const malformed of [
    'plain',
    'a.b.c',
    '.pass',
    'stage.',
    ' \t.pass',
    'stage. ',
  ])
    expect(() =>
      models.setStepSelection('one', malformed as StepInstanceId, selection),
    ).toThrow(ApiError)
  for (const invalid of [
    { model: 'broken/', variant: null },
    { model: '/broken', variant: null },
    { ...selection, variant: 'Default' },
    { ...selection, extra: true },
  ])
    expect(() => models.setStepSelection('one', stepId, invalid)).toThrow(
      ApiError,
    )
  const reopened = open().models
  expect(reopened.stepSelection('one', stepId)).toEqual(selection)
  expect(reopened.stepSelection('one', paddedId)).toEqual(neighbor)
  expect(reopened.stepSelection('one', 'design review.other pass')).toBeNull()
  expect(reopened.stepSelection('two', stepId)).toBeNull()
  reopened.setStepSelection('one', stepId, null)
  expect(models.stepSelection('one', stepId)).toBeNull()
  expect(models.stepSelection('one', paddedId)).toEqual(neighbor)
  expect(reopened.get(checkpoint.invocationId)).toEqual(checkpoint)
})

test('v21 preserves STEP identity without implying approval and stores exact web decision scopes', () => {
  const first = open()
  const db = inspect()
  const flow = { source: { kind: 'project' }, id: 'chip flow' } as const
  const step = 'stage name.step name'
  const session = first.models.stepSession(flow, step)
  db.run('DROP TABLE step_web_decisions; PRAGMA user_version = 20;')
  for (const id of ['declined', 'approved', 'later'])
    db.run('INSERT INTO executions (flow_key, record) VALUES (?, ?)', [
      'flow',
      JSON.stringify({
        state: { execution: { id, status: 'completed' } },
        version: 0,
      }),
    ])

  const { models } = open()
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 21 })
  expect(models.findStepSession(flow, step)).toBe(session)
  expect(models.stepWebDecision(session, 'declined')).toBeUndefined()
  models.recordStepWebDecision(session, 'declined', 'offline')
  expect(models.stepWebDecision(session, 'approved')).toBeUndefined()
  models.recordStepWebDecision(session, 'approved', 'allow')
  expect(() =>
    models.recordStepWebDecision(session, 'later', 'allow'),
  ).toThrow()

  const reopened = open().models
  expect(reopened.stepWebDecision(session, 'declined')).toBe('offline')
  expect(reopened.stepWebDecision(session, 'later')).toBe('allow')
  const site = { ...flow, source: { kind: 'site', siteId: 'site a' } } as const
  models.recordStepWebDecision(
    models.stepSession(site, step),
    'declined',
    'offline',
  )
  for (const other of [
    models.stepSession(flow, ' stage name.step name '),
    models.stepSession(flow, 'stage name.other step'),
    models.stepSession({ ...flow, id: 'other flow' }, step),
    models.stepSession(site, step),
    models.stepSession(
      { ...site, source: { kind: 'site', siteId: 'site b' } },
      step,
    ),
  ]) {
    expect(other).not.toBe(session)
    expect(reopened.stepWebDecision(other, 'later')).toBeUndefined()
  }
  const separate = ProjectState.open(join(root, 'separate'))
  try {
    expect(separate.models.findStepSession(flow, step)).toBeUndefined()
  } finally {
    separate.close()
  }
})

test('assistant catalog persists identifier pairs by fingerprint and never crosses project state', () => {
  const state = open()
  const key = 'a'.repeat(64)
  const another = 'b'.repeat(64)
  state.assistantCatalog.write(key, [
    ['vendor/model', ['high', 'high', 'Default', 'has space']],
    ['no-overlay', []],
    ['vendor/model', ['duplicate model']],
    ['invalid\0', ['discard']],
  ])
  state.assistantCatalog.write(another, [])
  state.assistantCatalog.write('not a fingerprint', [['another', []]])
  const restored = open()
  expect(restored.assistantCatalog.read(key)).toEqual([
    ['vendor/model', ['high']],
    ['no-overlay', []],
  ])
  expect(restored.assistantCatalog.read(another)).toEqual([])
  expect(restored.assistantCatalog.read('not a fingerprint')).toBeUndefined()
  expect(restored.assistantCatalog.read('c'.repeat(64))).toBeUndefined()
  const separate = ProjectState.open(join(root, 'separate'))
  try {
    expect(separate.assistantCatalog.read(key)).toBeUndefined()
  } finally {
    separate.close()
  }
})

test('refuses future schemas without overwriting their version', () => {
  const db = inspect()
  db.run('PRAGMA user_version = 999')
  expect(() => open()).toThrow('Unsupported project schema version')
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 999 })
})

test('refuses state redirected outside its project', () => {
  const directory = join(root, '.q3studio')
  mkdirSync(directory)
  symlinkSync(root, join(directory, 'state'), 'junction')
  expect(() => open()).toThrow('Expected a local state directory')
})
