import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowKey } from '../../src/api/common'
import type { UsageCall } from '../../src/api/usage'
import { ProjectState } from '../../src/server/persistence/project-state'
import { beforeCall, price, usage } from '../../src/server/runtime/usage'
import { settings } from '../../src/server/workspace/settings'

let root: string
let state: ProjectState
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const scope = { owner: 'execution', executionId: 'exec' } as const
const time = '2026-12-18T00:00:00.000Z'
const rates = { currency: 'USD', input: 1, output: 4 }
const unknown = { kind: 'unknown' } as const

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-usage-'))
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
function start(limit?: number) {
  state.executions.start({
    state: {
      execution: {
        id: 'exec',
        flow,
        scope: { type: 'all' },
        mode: 'default',
        status: 'running',
        startedAt: time,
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
    target: { branch: 'main', commit: 'base' },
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
    activities: [],
    version: 0,
    settings:
      limit === undefined
        ? []
        : [
            [
              'amount',
              { path: ['execution', 'llm_budget', 'amount'], value: limit },
            ],
            [
              'currency',
              { path: ['execution', 'llm_budget', 'currency'], value: 'USD' },
            ],
          ],
    runs: [
      {
        id: 'run',
        executionId: 'exec',
        workId: 'work',
        worktree: 'tree',
        freshness: 'missing',
        stepId: 'dv.sim',
        status: 'running',
        revision: 'base',
        startedAt: time,
        finishedAt: null,
      },
    ],
  })
}
function attempt(
  id: string,
  amount?: number,
  currency = 'USD',
): Extract<UsageCall, { owner: 'step' }> {
  return {
    id,
    owner: 'step',
    requestId: 'request',
    sessionId: state.session.id,
    dispatchedAt: time,
    flow,
    stepId: 'dv.sim',
    taskInvocationId: 'invocation',
    stepRunId: 'run',
    executionId: 'exec',
    connectionId: 'team',
    modelId: 'org/model',
    tokens: {},
    cost:
      amount === undefined
        ? unknown
        : { kind: 'reported', charge: { amount, currency } },
  }
}
function delegated(id: string, amount: number): UsageCall {
  return {
    id,
    owner: 'assistant',
    executionId: 'exec',
    sessionId: state.session.id,
    requestId: id,
    dispatchedAt: time,
    connectionId: 'team',
    modelId: 'org/model',
    tokens: {},
    cost: { kind: 'reported', charge: { amount, currency: 'USD' } },
  }
}
async function held() {
  const budget = await usage(state).getBudget(scope)
  if (budget?.owner !== 'execution' || !budget.held)
    throw new Error('Expected a budget hold.')
  return budget
}

test('charge precedence, subscription pricing, cache inclusion, zero and missing categories', () => {
  const tokens = { input: 10000, output: 2000 }
  const charge = { amount: 0, currency: 'EUR' }
  expect(price({ tokens, charge, rates })).toEqual({ kind: 'reported', charge })
  expect(price({ tokens, rates, subscription: true })).toMatchObject({
    kind: 'estimated',
    amount: 0.018,
    basis: 'subscription_api',
    rates,
  })
  const special = { ...rates, cache_read: 0.5, cache_write: 2, reasoning: 3 }
  const cached = {
    ...tokens,
    cacheRead: 1000,
    cacheWrite: 500,
    reasoning: 100,
    inputIncludesCache: true,
  }
  expect(price({ tokens: cached, rates: special })).toMatchObject({
    kind: 'estimated',
    amount: 0.0183,
    basis: 'connection',
  })
  expect(
    price({
      tokens: { ...cached, input: 8500, inputIncludesCache: false },
      rates: special,
    }),
  ).toMatchObject({ amount: 0.0183 })
  expect(price({ tokens: { input: 0, output: 0 }, rates })).toMatchObject({
    kind: 'estimated',
    amount: 0,
  })
  expect(price({ tokens: cached, rates })).toEqual(unknown)
  expect(price({ tokens: { ...cached, input: 12 }, rates: special })).toEqual(
    unknown,
  )
  expect(price({ tokens })).toEqual(unknown)
  expect(price({ tokens: { input: 0 }, rates })).toEqual(unknown)
  expect(price({ rates })).toEqual(unknown)
})

test('attempt upserts preserve attribution, quotas, historical rates and independent retries', async () => {
  const first = attempt('first')
  state.usage.put(first)
  state.usage.put({ ...first, tokens: { input: 0 } })
  const current = { ...rates }
  const cost = price({
    tokens: { input: 0, output: 250000 },
    rates: current,
    subscription: true,
  })
  current.output = 40
  state.usage.put({ ...first, tokens: { output: 250000 }, cost })
  state.usage.put(attempt('retry'))
  state.usage.put(attempt('paid', 2, 'EUR'))
  expect(() => state.usage.put({ ...first, modelId: 'changed' })).toThrow(
    expect.objectContaining({ code: 'CONFLICT' }),
  )
  state.usage.quota('team', { status: 'exhausted', resetAt: time })
  reopen()
  const api = usage(state)
  expect(await api.getQuota('team')).toEqual({
    status: 'exhausted',
    resetAt: time,
  })
  expect(await api.getQuota('other')).toEqual({ status: 'unknown' })
  const { session } = await api.getSummary()
  expect(session.unknownCalls).toBe(1)
  expect(session.byCurrency).toContainEqual({
    currency: 'USD',
    amount: 1,
    estimated: true,
    includesSubscriptionEstimate: true,
  })
  expect(session.byCurrency).toContainEqual({
    currency: 'EUR',
    amount: 2,
    estimated: false,
    includesSubscriptionEstimate: false,
  })
  const calls = await api.listCalls({ scope: 'session' })
  expect(calls.items.map((c) => c.id)).toEqual(['paid', 'retry', 'first'])
  expect(calls.items.at(-1)).toMatchObject({
    tokens: { input: 0, output: 250000 },
    cost: { rates },
  })
})

test('filters, breakdowns and pagination separate flow sources, connections and sessions', async () => {
  const group = { owner: 'step', flow, stepId: 'dv.sim' } as const
  const api = usage(state)
  state.usage.put(attempt('one', 1))
  state.usage.put({ ...attempt('two', 2), connectionId: 'other' })
  state.usage.put({
    ...attempt('site', 3),
    flow: { id: 'chip', source: { kind: 'site', siteId: 'site' } },
  })
  state.usage.put(delegated('assistant', 4))
  const filter = {
    scope: 'session',
    group,
    executionId: 'exec',
    modelId: 'org/model',
    limit: 1,
  } as const
  const first = await api.listCalls(filter)
  expect(first.items[0]?.id).toBe('two')
  expect(first.nextCursor).toBeDefined()
  const next = await api.listCalls({ ...filter, cursor: first.nextCursor })
  expect(next.items[0]?.id).toBe('one')
  expect(next.nextCursor).toBeUndefined()
  expect(
    (await api.listCalls({ ...filter, connectionId: 'team' })).items,
  ).toHaveLength(1)
  await expect(
    api.listCalls({ ...filter, cursor: 'missing' }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  const groups = await api.getBreakdown('project')
  expect(groups).toHaveLength(3)
  expect(
    groups.find((g) => g.models.length === 2)?.totals.byCurrency[0]?.amount,
  ).toBe(3)
  state.endSession(state.session.id)
  state.startSession()
  expect(await api.getBreakdown('session')).toEqual([])
  expect((await api.getSummary()).project.byCurrency[0]?.amount).toBe(10)
  await expect(
    api.getSummary({ signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: 'AbortError' })
})

test('concurrent holds create one ticket, count late charges and persist increases without resuming', async () => {
  start(2)
  const peer = ProjectState.open(root)
  try {
    state.usage.put(attempt('early', 1.98))
    state.usage.put(attempt('unknown'))
    state.usage.put(attempt('foreign', 10, 'EUR'))
    state.usage.put(delegated('decision', 7))
    expect(beforeCall(state, 'exec')).toBe(true)
    peer.usage.put(attempt('late', 0.05))
    expect(beforeCall(peer, 'exec')).toBe(false)
    expect(beforeCall(state, 'exec')).toBe(false)
    const initial = await held()
    expect(initial).toMatchObject({ spent: 2.03, incomplete: true })
    expect(state.tickets.all()).toHaveLength(1)
    expect(state.tickets.get(initial.ticketId).ticket).toMatchObject({
      action: 'increase_budget',
      blocking: true,
      recipient: { type: 'user' },
      context: { stepRunId: 'run', workId: 'work' },
    })
    const request = {
      executionId: 'exec',
      ticketId: initial.ticketId,
      revision: initial.revision,
      newLimit: 3,
    }
    await expect(
      usage(state).increaseBudget({ ...request, newLimit: 2 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      usage(state).increaseBudget({ ...request, ticketId: 'wrong' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    peer.usage.put(attempt('in-flight', 1))
    const raised = await usage(state).increaseBudget(request)
    expect(raised).toMatchObject({
      held: true,
      ticketId: initial.ticketId,
      limit: { amount: 3 },
    })
    await expect(usage(peer).increaseBudget(request)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    const execution = state.executions.get('exec')
    execution.state.execution.status = 'paused'
    state.executions.save(execution)
    await usage(peer).increaseBudget({
      ...request,
      revision: raised.revision,
      newLimit: 4,
    })
    expect(state.tickets.get(initial.ticketId).ticket).toMatchObject({
      status: 'done',
      blocking: false,
    })
    expect(state.executions.get('exec').state.execution.status).toBe('paused')
  } finally {
    peer.close()
  }
  reopen()
  expect(await usage(state).getBudget(scope)).toMatchObject({
    held: false,
    limit: { amount: 4, currency: 'USD' },
    incomplete: true,
  })
  expect(state.eventRevision).toBe(0)
})

test('decimal equality holds dispatch and the next higher limit releases it', async () => {
  start(0.8)
  state.usage.put(attempt('first', 0.7))
  state.usage.put(attempt('second', 0.1))
  expect(beforeCall(state, 'exec', 'run')).toBe(false)
  const { ticketId, revision, spent } = await held()
  expect(spent).toBe(0.8)
  const limit = 0.8000000000000002
  const increased = await usage(state).increaseBudget({
    executionId: 'exec',
    ticketId,
    revision,
    newLimit: limit,
  })
  expect(increased.held).toBe(false)
  expect(increased).not.toHaveProperty('ticketId')
  expect(beforeCall(state, 'exec')).toBe(true)
  state.usage.put(attempt('tiny', 2e-16))
  expect(beforeCall(state, 'exec')).toBe(false)
  expect((await held()).ticketId).not.toBe(ticketId)
})

test('subscription estimates hold at equality and ticket creation rolls back atomically', async () => {
  start(0.018)
  state.usage.put({
    ...attempt('estimate'),
    cost: price({
      tokens: { input: 10000, output: 2000 },
      rates,
      subscription: true,
    }),
  })
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(
      `CREATE TRIGGER reject_ticket BEFORE INSERT ON ticket_threads BEGIN SELECT RAISE(FAIL,'ticket failed'); END`,
    )
    expect(() => beforeCall(state, 'exec')).toThrow('ticket failed')
    expect(state.usage.budget('exec')).toBeNull()
    db.run('DROP TRIGGER reject_ticket')
  } finally {
    db.close()
  }
  expect(beforeCall(state, 'exec')).toBe(false)
  const prior = await held()
  state.endSession(state.session.id)
  state.startSession()
  expect(await held()).toEqual(prior)
})

test('Assistant limits follow live settings and session spend including delegated decisions', async () => {
  start()
  const config = settings(root, join(root, 'home'), state)
  const api = usage(state, config)
  const assistant = { owner: 'assistant' } as const
  expect(await api.getBudget(assistant)).toBeNull()
  expect(await api.getBudget(scope)).toBeNull()
  state.usage.put(attempt('step', 8))
  state.usage.put(delegated('assistant', 2))
  state.usage.put({ ...delegated('unknown', 1), cost: unknown })
  for (const amount of [2, 4]) {
    await config.apply({
      layer: 'project',
      revision: (await config.get('project')).revision,
      edits: [
        {
          op: 'set',
          path: ['assistant', 'llm_budget', 'amount'],
          value: amount,
        },
        {
          op: 'set',
          path: ['assistant', 'llm_budget', 'currency'],
          value: 'USD',
        },
      ],
    })
    expect(await api.getBudget(assistant)).toMatchObject({
      spent: 2,
      held: amount === 2,
      incomplete: true,
    })
  }
  expect(beforeCall(state, 'exec')).toBe(true)
  expect(state.tickets.all()).toEqual([])
  state.endSession(state.session.id)
  state.startSession()
  expect(await api.getBudget(assistant)).toMatchObject({
    spent: 0,
    held: false,
    incomplete: false,
  })
})
