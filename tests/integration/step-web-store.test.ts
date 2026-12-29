import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  type StepWebAttempt,
  type StepWebBinding,
  type StepWebFeedback,
  StepWebStore,
} from '../../src/server/persistence/step-web-store'

const search: StepWebBinding = {
  invocationId: 'invocation',
  requestId: 'request',
  stepRunId: 'step-run',
  callId: 'call',
  kind: 'search',
  argumentDigest: 'a'.repeat(64),
  scopeDigest: 'b'.repeat(64),
}
const fetch: StepWebBinding = { ...search, kind: 'fetch' }
const tavily = { provider: 'tavily' } as const
const tinyfish = { provider: 'tinyfish' } as const
const result = { kind: 'result', text: 'Public technical result.' } as const
const conflict = expect.objectContaining({ code: 'CONFLICT' })
const invalid = expect.objectContaining({ code: 'VALIDATION_ERROR' })

let root: string
const handles = new Set<ProjectState | Database>()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-step-web-store-'))
})

afterEach(() => {
  for (const handle of handles) handle.close()
  handles.clear()
  rmSync(root, { recursive: true, force: true })
})

function open() {
  const state = ProjectState.open(root)
  handles.add(state)
  return state
}

function inspect() {
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  handles.add(db)
  return db
}

function close(handle: ProjectState | Database) {
  handle.close()
  handles.delete(handle)
}

test('v21 upgrade creates an empty journal without changing project, consent or model state', () => {
  const prior = open()
  const session = prior.session
  const assistant = prior.assistant.session()
  const stepSession = prior.models.stepSession(
    { source: { kind: 'project' }, id: 'flow' },
    'stage.step',
  )
  const checkpoint = {
    invocationId: search.invocationId,
    requestId: search.requestId,
    stepRunId: search.stepRunId,
    connectionId: 'connection',
    modelId: 'model',
    retries: 1,
  }
  prior.models.put(checkpoint)
  const db = inspect()
  db.run('INSERT INTO executions (flow_key, record) VALUES (?, ?)', [
    'flow',
    JSON.stringify({
      state: { execution: { id: 'execution', status: 'completed' } },
      version: 0,
    }),
  ])
  prior.models.recordStepWebDecision(stepSession, 'execution', 'allow')
  close(prior)
  db.run(`DROP TABLE step_web_attempts;
    DROP TABLE step_web_intents;
    PRAGMA user_version = 21;`)

  const upgraded = open()
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 22 })
  expect(upgraded.session).toEqual(session)
  expect(upgraded.assistant.session()).toEqual(assistant)
  expect(upgraded.models.get(search.invocationId)).toEqual(checkpoint)
  expect(upgraded.models.stepWebDecision(stepSession, 'execution')).toBe(
    'allow',
  )
  for (const table of ['step_web_intents', 'step_web_attempts'])
    expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([])
  expect(upgraded.stepWeb.bind(search)).toEqual({
    status: 'ready',
    attempts: 0,
  })
})

test('the exact binding is required on every operation and terminal replay', () => {
  const { stepWeb: store } = open()
  expect(() => store.reserve(search, tavily)).toThrow(conflict)
  store.bind(search)
  const token = store.reserve(search, tavily)
  for (const mismatch of [
    fetch,
    { ...search, stepRunId: 'other-run' },
    { ...search, callId: 'other-call' },
    { ...search, argumentDigest: 'c'.repeat(64) },
    { ...search, scopeDigest: 'd'.repeat(64) },
  ]) {
    expect(() => store.bind(mismatch)).toThrow(conflict)
    expect(() =>
      store.reserve(mismatch, mismatch.kind === 'fetch' ? { hop: 0 } : tavily),
    ).toThrow(conflict)
    expect(() => store.settle(mismatch, token, result)).toThrow(conflict)
    expect(() => store.finish(mismatch, 1, 'blocked')).toThrow(conflict)
  }
  store.settle(search, token, result)
  for (const separate of [
    { ...search, invocationId: 'other-invocation' },
    { ...search, requestId: 'next-request' },
  ]) {
    expect(store.bind(separate)).toEqual({ status: 'ready', attempts: 0 })
    const otherToken = store.reserve(separate, tavily)
    expect(() => store.settle(separate, token, result)).toThrow(conflict)
    store.settle(separate, otherToken, { kind: 'error', code: 'unavailable' })
  }
  expect(() => store.bind({ ...search, scopeDigest: 'd'.repeat(64) })).toThrow(
    conflict,
  )
  expect(store.bind(search)).toEqual({
    status: 'terminal',
    attempts: 1,
    feedback: result,
  })
})

test('reading exact existing intent state cannot create a missing or mismatched intent', () => {
  const { stepWeb: store } = open()
  expect(() => store.existing(search)).toThrow(conflict)
  expect(store.requestIds(search.invocationId)).toEqual([])
  expect(store.bind(search)).toEqual(store.existing(search))
  expect(() => store.existing(fetch)).toThrow(conflict)
  const token = store.reserve(search, tavily)
  expect(store.existing(search)).toEqual({ status: 'pending', attempts: 1 })
  store.settle(search, token, result)
  expect(store.existing(search)).toEqual({
    status: 'terminal',
    attempts: 1,
    feedback: result,
  })
  expect(store.requestIds(search.invocationId)).toEqual([search.requestId])
})

test('competing SQLite writers cannot reserve the same physical send', () => {
  open().stepWeb.bind(search)
  const winnerDb = inspect()
  const competingDb = inspect()
  competingDb.run('PRAGMA busy_timeout = 0')
  const winner = new StepWebStore(winnerDb)
  const competing = new StepWebStore(competingDb)
  const token = winnerDb
    .transaction(() => {
      const reservation = winner.reserve(search, tavily)
      expect(() => competing.reserve(search, tavily)).toThrow(
        expect.objectContaining({ code: 'SQLITE_BUSY' }),
      )
      return reservation
    })
    .immediate()
  expect(competing.bind(search)).toEqual({ status: 'pending', attempts: 1 })
  expect(() => competing.reserve(search, tavily)).toThrow(conflict)
  expect(() => competing.reserve(search, tinyfish)).toThrow(conflict)
  expect(() => competing.finish(search, 1, 'timeout')).toThrow(conflict)
  winner.settle(search, token, result)
  expect(
    competingDb.query('SELECT ordinal FROM step_web_attempts').all(),
  ).toEqual([{ ordinal: 1 }])
})

test('a stale first search attempt cannot take the alternate after the winner records 429', () => {
  const { stepWeb: owner } = open()
  const contender = new StepWebStore(inspect())
  expect(owner.bind(search).status).toBe('ready')
  expect(contender.bind(search).status).toBe('ready')
  const first = owner.reserve(search, tavily, 1)
  owner.settle(search, first, 'rate_limited')
  expect(() => contender.reserve(search, tinyfish, 1)).toThrow(conflict)
  expect(() => contender.finish(search, 0, 'unavailable')).toThrow(conflict)
  const second = owner.reserve(search, tinyfish, 2)
  owner.settle(search, second, result)
  expect(contender.bind(search)).toEqual({
    status: 'terminal',
    attempts: 2,
    feedback: result,
  })
})

test('an unknown pending attempt stays blocked on reopen without revealing its token', () => {
  const first = open()
  first.stepWeb.bind(search)
  first.stepWeb.reserve(search, tinyfish)
  close(first)

  const reopened = open().stepWeb
  expect(reopened.bind(search)).toEqual({ status: 'pending', attempts: 1 })
  for (const attempt of [tavily, tinyfish])
    expect(() => reopened.reserve(search, attempt)).toThrow(conflict)
  expect(() => reopened.settle(search, 'made-up-token', result)).toThrow(
    conflict,
  )
  expect(() => reopened.finish(search, 1, 'cancelled')).toThrow(conflict)
  expect(reopened.bind(search)).toEqual({ status: 'pending', attempts: 1 })
})

test('search changes providers only after recorded 429 and never makes a third reservation', () => {
  const first = open()
  first.stepWeb.bind(search)
  const one = first.stepWeb.reserve(search, tinyfish)
  expect(() => first.stepWeb.settle(search, one, 'redirect')).toThrow(invalid)
  first.stepWeb.settle(search, one, 'rate_limited')
  close(first)

  const store = open().stepWeb
  expect(store.bind(search)).toEqual({
    status: 'settled',
    attempts: 1,
    outcome: 'rate_limited',
  })
  expect(() => store.reserve(search, tinyfish)).toThrow(conflict)
  const two = store.reserve(search, tavily)
  expect(() => store.settle(search, one, result)).toThrow(conflict)
  expect(() => store.finish(search, 1, 'rate_limited')).toThrow(conflict)
  store.settle(search, two, 'rate_limited')
  for (const attempt of [tavily, tinyfish])
    expect(() => store.reserve(search, attempt)).toThrow(conflict)
  store.finish(search, 2, 'rate_limited')

  expect(open().stepWeb.bind(search)).toEqual({
    status: 'terminal',
    attempts: 2,
    feedback: { kind: 'error', code: 'rate_limited' },
  })
  expect(() => store.settle(search, two, result)).toThrow(conflict)
  expect(() => store.finish(search, 2, 'unavailable')).toThrow(conflict)
  expect(
    inspect()
      .query('SELECT route, outcome FROM step_web_attempts ORDER BY ordinal')
      .all(),
  ).toEqual([
    { route: 'tinyfish', outcome: 'rate_limited' },
    { route: 'tavily', outcome: 'rate_limited' },
  ])
})

test('fetch needs each recorded redirect and allows just three follow-up hops', () => {
  const store = open().stepWeb
  store.bind(fetch)
  expect(() => store.reserve(fetch, { hop: 1 })).toThrow(conflict)
  for (const hop of [0, 1, 2, 3] as const) {
    const token = store.reserve(fetch, { hop })
    expect(() => store.reserve(fetch, { hop })).toThrow(conflict)
    expect(() => store.settle(fetch, token, 'rate_limited')).toThrow(invalid)
    if (hop === 0)
      expect(() => store.reserve(fetch, { hop: 1 })).toThrow(conflict)
    store.settle(fetch, token, 'redirect')
    expect(() => store.reserve(fetch, { hop })).toThrow(conflict)
  }
  expect(() =>
    store.reserve(fetch, { hop: 4 } as unknown as StepWebAttempt),
  ).toThrow(invalid)
  store.finish(fetch, 4, 'redirect_limit')
  expect(open().stepWeb.bind(fetch)).toEqual({
    status: 'terminal',
    attempts: 4,
    feedback: { kind: 'error', code: 'redirect_limit' },
  })
})

test('a completed fetch survives reopen and late or duplicate writes cannot change it', () => {
  const first = open()
  first.stepWeb.bind(fetch)
  const redirect = first.stepWeb.reserve(fetch, { hop: 0 })
  first.stepWeb.settle(fetch, redirect, 'redirect')
  const terminal = first.stepWeb.reserve(fetch, { hop: 1 })
  first.stepWeb.settle(fetch, terminal, result)
  close(first)

  const reopened = open().stepWeb
  for (const token of [redirect, terminal])
    expect(() =>
      reopened.settle(fetch, token, { kind: 'error', code: 'timeout' }),
    ).toThrow(conflict)
  expect(() => reopened.reserve(fetch, { hop: 2 })).toThrow(conflict)
  expect(reopened.bind(fetch)).toEqual({
    status: 'terminal',
    attempts: 2,
    feedback: result,
  })
})

test('denial before the first send and non-429 search errors are terminal', () => {
  const store = open().stepWeb
  store.bind(fetch)
  store.finish(fetch, 0, 'blocked')
  expect(() => store.reserve(fetch, { hop: 0 })).toThrow(conflict)
  expect(store.bind(fetch)).toEqual({
    status: 'terminal',
    attempts: 0,
    feedback: { kind: 'error', code: 'blocked' },
  })
  const next = { ...search, requestId: 'next' }
  store.bind(next)
  const token = store.reserve(next, tavily)
  store.settle(next, token, { kind: 'error', code: 'timeout' })
  expect(() => store.reserve(next, tinyfish)).toThrow(conflict)
  expect(store.bind(next)).toEqual({
    status: 'terminal',
    attempts: 1,
    feedback: { kind: 'error', code: 'timeout' },
  })
})

test('malformed inputs and oversized multibyte feedback cannot enter the journal', () => {
  const store = open().stepWeb
  for (const binding of [
    null,
    { ...search, requestId: '' },
    { ...search, callId: 'https://example.invalid' },
    { ...search, invocationId: 'a'.repeat(257) },
    { ...search, kind: 'other' },
    { ...search, argumentDigest: `${'a'.repeat(63)}\n` },
    { ...search, scopeDigest: 'A'.repeat(64) },
    { ...search, query: 'raw text' },
  ])
    expect(() => store.bind(binding as StepWebBinding)).toThrow(invalid)
  const db = inspect()
  expect(db.query('SELECT * FROM step_web_intents').all()).toEqual([])
  store.bind(search)
  for (const attempt of [
    null,
    { hop: 0 },
    { provider: 'other' },
    { ...tavily, url: 'https://example.invalid' },
  ])
    expect(() => store.reserve(search, attempt as StepWebAttempt)).toThrow(
      invalid,
    )
  expect(db.query('SELECT * FROM step_web_attempts').all()).toEqual([])
  const token = store.reserve(search, tavily)
  const boundary = 'é'.repeat(128 * 1024)
  for (const feedback of [
    null,
    { kind: 'result', text: `${boundary}a` },
    { kind: 'result', text: '\0text' },
    { kind: 'result', text: ' ' },
    { kind: 'result', text: 1 },
    { kind: 'error', code: 'raw error message' },
    { kind: 'error', code: 'timeout', message: 'raw error message' },
  ])
    expect(() =>
      store.settle(search, token, feedback as StepWebFeedback),
    ).toThrow(invalid)
  expect(store.bind(search)).toEqual({ status: 'pending', attempts: 1 })
  store.settle(search, token, { kind: 'result', text: boundary })
  expect(open().stepWeb.bind(search)).toEqual({
    status: 'terminal',
    attempts: 1,
    feedback: { kind: 'result', text: boundary },
  })
})
