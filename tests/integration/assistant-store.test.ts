import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, AssistantState } from '../../src/api/assistant'
import { ProjectState } from '../../src/server/persistence/project-state'

let root: string
let state: ProjectState
const createdAt = '2026-12-18T00:00:00.000Z'
const draft = 'Review this step.\nKeep this line.  '
const activity = {
  kind: 'read',
  textOffset: 0,
  hasOutput: false,
  hasDiff: false,
} as const

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-assistant-store-'))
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
function submission(sessionId: string): AssistantMessage {
  return {
    id: 'prompt',
    sessionId,
    turnId: 'turn',
    createdAt,
    role: 'user',
    delivery: 'queue',
    context: {
      workbench: 'execution',
      executionId: 'execution',
      stepRunId: 'lint',
      revision: 'reviewed',
    },
    text: 'Review this result.',
    state: { status: 'queued' },
  }
}
function reply(
  sessionId: string,
  id = 'reply',
  status: AssistantState = { status: 'running' },
): Extract<AssistantMessage, { role: 'assistant' }> {
  return {
    id,
    sessionId,
    turnId: 'turn',
    createdAt,
    role: 'assistant',
    text: 'Partial response',
    state: status,
  }
}

test('first open creates one empty conversation, independent of the project spending session', () => {
  const first = state.assistant.session()
  expect(first.modelOverride).toBeNull()
  expect(state.assistant.sessions()).toEqual([first])
  expect(state.assistant.messages(first.id)).toEqual([])
  expect(state.assistant.draft()).toBe('')
  expect(state.usage.calls()).toEqual([])
  const previous = state.session.id
  const selected = state.assistant.model('team/vendor/model')
  state.assistant.saveDraft(draft)
  state.endSession(previous)
  state.startSession()
  expect(state.session.id).not.toBe(previous)
  expect(state.assistant.session()).toEqual(selected)
  reopen()
  expect(state.assistant.sessions()).toEqual([selected])
  expect(state.assistant.draft()).toBe(draft)
  expect(state.assistant.model(null)).toEqual(first)
  expect(state.eventRevision).toBe(0)
})

test('reasoning preferences initialize new selections without overwriting existing conversation choices', () => {
  const model = 'team/vendor/model'
  const first = state.assistant.model(model)
  state.assistant.saveReasoning(first.id, model, 'high')
  const second = state.assistant.create(model)
  expect(state.assistant.reasoning(second.id)?.variant).toBe('high')
  state.assistant.saveReasoning(second.id, model, null)
  const third = state.assistant.create(model)
  reopen()
  const store = state.assistant
  expect(store.reasoning(first.id)?.variant).toBe('high')
  expect(store.reasoning(second.id)).toMatchObject({ model, variant: null })
  expect(store.reasoning(third.id)).toMatchObject({ model, variant: null })
  store.saveReasoning(third.id, 'other/vendor/model', 'low')
  store.updateInheritedReasoning('other/vendor/model')
  expect(store.reasoning(first.id)?.variant).toBe('high')
  expect(store.reasoning(second.id)).toMatchObject({
    model: 'other/vendor/model',
    variant: 'low',
  })
  store.switchSession(first.id)
  store.model(null, model)
  expect(store.reasoning(first.id)?.variant).toBe('high')
  store.model('team/other')
  store.model(model)
  expect(store.reasoning(first.id)?.variant).toBeNull()
})

test('fallback updates only the original selection and never reverts a newer project preference', () => {
  const store = state.assistant
  const model = 'team/vendor/model'
  const first = store.model(model)
  store.saveReasoning(first.id, model, 'high')
  const pinned = store.reasoning(first.id)
  const next = store.create(model)
  store.saveReasoning(next.id, model, 'low')
  expect(store.resetReasoning(first.id, model, 'high', 'wrong', 'Notice')).toBe(
    false,
  )
  expect(
    store.resetReasoning(
      first.id,
      model,
      'high',
      pinned?.revision ?? '',
      'Notice',
    ),
  ).toBe(true)
  expect(store.reasoning(first.id)).toMatchObject({
    variant: null,
    notice: 'Notice',
  })
  expect(store.reasoning(next.id)?.variant).toBe('low')
  expect(store.reasoning(store.create(model).id)?.variant).toBe('low')
})

test('another handle sees a new active session and late replies stay with the submitted context', () => {
  const store = state.assistant
  const old = store.model('team/vendor/model')
  const prompt = submission(old.id)
  store.saveDraft(draft)
  store.put(prompt)
  const peer = ProjectState.open(root)
  try {
    expect(peer.assistant.session()).toEqual(old)
    const current = peer.assistant.create()
    expect(store.session()).toEqual(current)
    expect(current.modelOverride).toBeNull()
    expect(store.session(old.id)).toEqual(old)
    expect(store.sessions()).toEqual([current, old])
    expect(store.draft()).toBe('')
    store.saveDraft('current')
    store.saveDraft(`${draft}late`, old.id)
    expect(peer.assistant.draft(old.id)).toBe(`${draft}late`)
    expect(peer.assistant.draft()).toBe('current')
    const response = reply(old.id)
    store.put(response)
    const final: AssistantMessage = {
      ...response,
      text: 'Complete response',
      state: { status: 'completed' },
    }
    peer.assistant.put(final)
    store.put({ ...prompt, state: { status: 'completed' } })
    expect(store.messages(old.id)).toEqual([
      { ...prompt, state: { status: 'completed' } },
      final,
    ])
    expect(store.messages(current.id)).toEqual([])
    expect(() => store.put({ ...response, sessionId: current.id })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    expect(() => store.put({ ...prompt, turnId: 'different' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    )
    expect(peer.assistant.messages(old.id)[1]).toEqual(final)
  } finally {
    peer.close()
  }
  reopen()
  expect(state.assistant.messages(old.id)).toHaveLength(2)
  expect(state.assistant.session().modelOverride).toBeNull()
  expect(state.assistant.switchSession(old.id)).toEqual(old)
  reopen()
  expect(state.assistant.session()).toEqual(old)
  expect(state.assistant.draft()).toBe(`${draft}late`)
})

test('summaries use the first prompt and track activity independently of drafts and selection', () => {
  const store = state.assistant
  const first = store.session()
  const second = store.create()
  expect(store.summaries().map((s) => s.id)).toEqual([second.id, first.id])
  const prompt = submission(first.id)
  prompt.text = `  Check\n  ${'x'.repeat(90)}`
  Bun.sleepSync(5)
  store.put(prompt)
  store.put({
    ...prompt,
    id: 'later',
    text: 'Later',
    state: { status: 'completed' },
  })
  const summaries = store.summaries()
  expect(summaries[0]).toMatchObject({
    ...first,
    title: `Check ${'x'.repeat(74)}`,
    status: 'running',
  })
  expect(summaries[1]).toEqual({
    ...second,
    updatedAt: second.createdAt,
    title: 'New conversation',
    status: 'idle',
  })
  Bun.sleepSync(5)
  store.saveDraft(draft)
  store.switchSession(first.id)
  expect(store.summaries()).toEqual(summaries)
  store.put({ ...prompt, state: { status: 'completed' } })
  const updated = store.summaries()[0]
  expect(updated?.status).toBe('idle')
  expect(updated?.updatedAt).not.toBe(summaries[0]?.updatedAt)
})

test('recovery cancels unfinished operations while preserving ordered reply history', () => {
  const id = state.assistant.session().id
  const message = reply(id)
  message.text = ''
  const first = {
    id: 'one',
    label: 'Read',
    status: 'completed',
    ...activity,
  } as const
  const second = {
    id: 'two',
    label: 'Preview',
    status: 'running',
    ...activity,
  } as const
  state.assistant.put(message)
  state.assistant.put({ ...message, operations: [first, second] })
  expect(() =>
    state.assistant.put({ ...message, operations: [second, first] }),
  ).toThrow()
  expect(() => state.assistant.put(message)).toThrow()
  reopen()
  state.assistant.interrupt()
  expect(state.assistant.messages(id)).toEqual([
    {
      ...message,
      state: { status: 'stopped' },
      operations: [first, { ...second, status: 'cancelled' }],
    },
  ])
})

test('only explicit startup recovery stops abandoned messages across conversations', () => {
  const old = state.assistant.session()
  const pending: AssistantState[] = [
    { status: 'running' },
    {
      status: 'held',
      request: {
        requestId: 'request',
        connectionId: 'team',
        model: 'team/model',
        reason: 'Rate limited',
        action: 'wait',
      },
    },
    {
      status: 'confirmation',
      confirmationId: 'confirm',
      operationId: 'approval',
      title: 'Approve result',
      reason: 'Needs your decision.',
      detail: 'Approve this result?',
      destructive: false,
      hasDiff: false,
    },
  ]
  const preserved: AssistantState[] = [
    { status: 'completed' },
    { status: 'stopped' },
    { status: 'clarification', question: 'Which step?' },
    { status: 'failed', reason: 'Interrupted connection' },
    { status: 'rejected', reason: 'Permission denied' },
  ]
  const history = [...pending, ...preserved].map((value, index) => ({
    ...reply(old.id, value.status, value),
    ...(value.status === 'confirmation'
      ? {
          operations: [
            {
              id: 'approval',
              label: 'Approve',
              status: value.status,
              ...activity,
            },
          ],
        }
      : {}),
    turnId: `turn-${index}`,
  }))
  for (const message of history) {
    state.assistant.put(message)
    if (
      message.state.status === 'running' ||
      message.state.status === 'held' ||
      message.state.status === 'confirmation'
    )
      expect(state.assistant.summaries()[0]?.status).toBe(message.state.status)
  }
  const prompt = submission(state.assistant.create().id)
  state.assistant.put(prompt)
  state.assistant.switchSession(old.id)
  expect(state.assistant.summaries().find((s) => s.id === old.id)?.status).toBe(
    'confirmation',
  )
  const peer = ProjectState.open(root)
  try {
    expect(peer.assistant.messages(old.id)).toEqual(history)
    expect(state.assistant.messages(prompt.sessionId)).toEqual([prompt])
  } finally {
    peer.close()
  }
  reopen()
  expect(state.assistant.messages(old.id)).toEqual(history)
  state.assistant.interrupt()
  state.assistant.interrupt()
  reopen()
  const stopped = { status: 'stopped' } as const
  expect(state.assistant.messages(old.id)).toEqual(
    history.map((message, index) =>
      index < pending.length
        ? {
            ...message,
            state: stopped,
            ...(message.operations
              ? {
                  operations: message.operations.map((op) => ({
                    ...op,
                    status: 'cancelled',
                  })),
                }
              : {}),
          }
        : message,
    ),
  )
  expect(state.assistant.messages(prompt.sessionId)).toEqual([
    { ...prompt, state: stopped },
  ])
})

test('nested writes roll back the active session, model, draft and message together', () => {
  const store = state.assistant
  const first = store.session()
  store.saveDraft(draft)
  expect(() =>
    store.atomic(() => {
      store.model('team/model')
      store.put(submission(first.id))
      store.saveDraft('')
      store.create()
      throw new Error('submission failed')
    }),
  ).toThrow('submission failed')
  reopen()
  expect(state.assistant.sessions()).toEqual([first])
  expect(state.assistant.draft()).toBe(draft)
  expect(state.assistant.messages(first.id)).toEqual([])
  const accepted = state.assistant.atomic(() => {
    state.assistant.put(submission(first.id))
    state.assistant.saveDraft('')
    return first.id
  })
  expect(accepted).toBe(first.id)
  expect(state.assistant.draft()).toBe('')
})

test('unknown sessions reject reads and writes without changing the active conversation', () => {
  const store = state.assistant
  const missing = expect.objectContaining({ code: 'NOT_FOUND' })
  expect(() => store.session('missing')).toThrow(missing)
  expect(() => store.switchSession('missing')).toThrow(missing)
  expect(() => store.draft('missing')).toThrow(missing)
  expect(() => store.saveDraft('late', 'missing')).toThrow(missing)
  expect(() => store.messages('missing')).toThrow(missing)
  expect(() => store.put(submission('missing'))).toThrow(missing)
  expect(store.messages(store.session().id)).toEqual([])
})

test('delegation claims survive recovery and conversation changes until explicitly released', () => {
  const peer = ProjectState.open(root)
  try {
    expect(state.assistant.claim('approval')).toBe(true)
    expect(peer.assistant.claim('approval')).toBe(false)
    expect(peer.assistant.claim('question')).toBe(true)
    peer.assistant.create()
  } finally {
    peer.close()
  }
  reopen()
  state.assistant.interrupt()
  expect(state.assistant.claim('approval')).toBe(false)
  state.assistant.release('approval')
  state.assistant.release('approval')
  reopen()
  expect(state.assistant.claim('approval')).toBe(true)
  expect(state.assistant.claim('question')).toBe(false)
})

const restoreV11 = `DROP INDEX assistant_pending;
  DROP INDEX assistant_prompts;
  ALTER TABLE assistant_sessions DROP COLUMN updated_at;
  ALTER TABLE assistant_sessions DROP COLUMN draft;
  ALTER TABLE assistant_project ADD COLUMN draft TEXT NOT NULL DEFAULT '';
  DROP TABLE step_sessions;
  PRAGMA user_version=11;`

test('v11 assigns the project draft only to the active conversation and restores history activity', () => {
  const first = state.assistant.session()
  const prompt = submission(first.id)
  state.assistant.put(prompt)
  const active = state.assistant.create()
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(restoreV11)
    db.run('UPDATE assistant_project SET draft=?', [draft])
  } finally {
    db.close()
  }
  reopen()
  expect(state.assistant.session()).toEqual(active)
  expect(state.assistant.draft()).toBe(draft)
  expect(state.assistant.draft(first.id)).toBe('')
  expect(state.assistant.summaries().find((s) => s.id === first.id)).toEqual({
    ...first,
    title: prompt.text,
    updatedAt: createdAt,
    status: 'running',
  })
})

test('v14 loads legacy operations with defaults and adds rules and diffs', () => {
  const id = state.assistant.session().id
  const legacy = [
    { id: 'done', label: 'Read', status: 'completed' },
    { id: 'open', label: 'Edit', status: 'running' },
  ]
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run('INSERT INTO assistant_messages(record) VALUES (?)', [
      JSON.stringify({ ...reply(id), operations: legacy }),
    ])
    db.run(`DROP TABLE assistant_rules;
      DROP TABLE assistant_operation_diffs;
      PRAGMA user_version=14;`)
  } finally {
    db.close()
  }
  reopen()
  const defaults = {
    kind: 'operation',
    textOffset: 0,
    hasOutput: false,
    hasDiff: false,
  } as const
  const loaded = state.assistant.messages(id)[0]
  expect(loaded).toMatchObject({
    operations: legacy.map((op) => ({ ...op, ...defaults })),
  })
  expect(state.assistant.rules()).toEqual([])
  // A completed legacy record accepts later writes of the upgraded shape.
  if (loaded) state.assistant.put({ ...loaded, state: { status: 'completed' } })
  state.assistant.interrupt()
  expect(() => state.assistant.diff('done')).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND' }),
  )
})

test('operation kind and text position are fixed once recorded', () => {
  const message = reply(state.assistant.session().id)
  const op = {
    id: 'one',
    label: 'Read',
    status: 'running',
    ...activity,
  } as const
  const other = { ...op, id: 'two' }
  state.assistant.put({ ...message, operations: [op, other] })
  for (const change of [{ kind: 'edit' }, { textOffset: 3 }] as const)
    expect(() =>
      state.assistant.put({
        ...message,
        operations: [{ ...op, ...change }, other],
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  // Either of several active operations can finish first.
  const operations = [{ ...op, status: 'completed' } as const, other]
  state.assistant.put({ ...message, operations })
  state.assistant.interrupt()
  expect(state.assistant.messages(message.sessionId)).toMatchObject([
    { operations: [{ status: 'completed' }, { status: 'cancelled' }] },
  ])
})

test('permission rules and applied diffs persist in the project', () => {
  const rule = state.assistant.addRule('shell', 'git push *')
  expect(state.assistant.addRule('shell', 'git push *')).toEqual(rule)
  const second = state.assistant.addRule('edit', '/tmp/notes')
  state.assistant.saveDiff('operation', { path: 'STEP.md', patch: '+line' })
  reopen()
  expect(state.assistant.rules()).toEqual([rule, second])
  expect(state.assistant.diff('operation')).toEqual({
    path: 'STEP.md',
    patch: '+line',
  })
  state.assistant.removeRule(rule.id)
  expect(state.assistant.rules()).toEqual([second])
  expect(() => state.assistant.removeRule(rule.id)).toThrow(
    expect.objectContaining({ code: 'NOT_FOUND' }),
  )
})

test('opening an earlier v10 database adds claims without replacing the conversation', () => {
  const first = state.assistant.session()
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(
      restoreV11 +
        'DROP TABLE deferred_updates; DROP TABLE assistant_claims; PRAGMA user_version=10;',
    )
  } finally {
    db.close()
  }
  reopen()
  expect(state.assistant.session()).toEqual(first)
  expect(state.assistant.claim('approval')).toBe(true)
})

test('version nine upgrade preserves existing project state and initializes the Assistant once', () => {
  const session = state.session
  state.usage.quota('team', { status: 'available' })
  state.models.put({
    invocationId: 'inv',
    stepRunId: 'run',
    requestId: 'request',
    connectionId: 'team',
    modelId: 'model',
    retries: 2,
  })
  state.close()
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(`DROP TABLE step_sessions;
      DROP TABLE deferred_updates;
      DROP TABLE assistant_claims;
      DROP TABLE assistant_messages;
      DROP TABLE assistant_project;
      DROP TABLE assistant_sessions;
      PRAGMA user_version=9;`)
  } finally {
    db.close()
  }
  state = ProjectState.open(root)
  const first = state.assistant.session()
  expect(state.session).toEqual(session)
  expect(state.usage.getQuota('team')).toEqual({ status: 'available' })
  expect(state.models.get('inv')?.retries).toBe(2)
  reopen()
  expect(state.assistant.sessions()).toEqual([first])
})
