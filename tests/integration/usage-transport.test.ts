import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import type { UsageCall } from '../../src/api/usage'
import { usageRequest } from '../../src/server/application/usage-requests'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

const flow = { id: 'chip', source: { kind: 'site', siteId: 'lab' } } as const
const group = { owner: 'step', flow, stepId: 'rtl.lint' } as const
const model = { connectionId: 'gateway', modelId: 'vendor/model+one' }
const increase = {
  executionId: 'execution',
  ticketId: 'ticket',
  revision: 'revision',
  newLimit: 5,
}

function unexpected(): never {
  throw Error('Invalid request reached the accounting service.')
}

test('usage dispatch rejects malformed filters, scopes and budget authority', async () => {
  const api = {
    getSummary: unexpected,
    getBreakdown: unexpected,
    listCalls: unexpected,
    getBudget: unexpected,
    getQuota: unexpected,
    increaseBudget: unexpected,
  }
  const cases: [string, unknown][] = [
    ['GET /usage/getSummary', null],
    ['GET /usage/getBreakdown', 'execution'],
    ['GET /usage/getQuota', ' '],
    ['GET /usage/getBudget', { owner: 'execution' }],
    ['GET /usage/getBudget', { owner: 'assistant', executionId: 'e' }],
    ['GET /usage/listCalls', { scope: 'session', limit: 501 }],
    ['GET /usage/listCalls', { scope: 'session', cursor: 2 }],
    [
      'GET /usage/listCalls',
      { scope: 'project', group: { ...group, stepId: 'short' } },
    ],
    [
      'GET /usage/listCalls',
      { scope: 'project', group: { owner: 'assistant', flow } },
    ],
    [
      'GET /usage/listCalls',
      {
        scope: 'session',
        group: { ...group, flow: { id: 'a', source: { kind: 'site' } } },
      },
    ],
    ['POST /usage/increaseBudget', { ...increase, newLimit: Infinity }],
    ['POST /usage/increaseBudget', { ...increase, newLimit: 0 }],
    ['POST /usage/increaseBudget', { ...increase, revision: '' }],
    ['POST /usage/increaseBudget', { ...increase, currency: 'EUR' }],
  ]
  for (const [route, input] of cases) {
    await expect(usageRequest(route, input, api)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
})

test('usage queries and snapshots share stored attempts while mutations require a manager', async () => {
  const { serveProject } = await import('../../src/server/ipc/server')
  const root = await mkdtemp(join(tmpdir(), 'q3-usage-'))
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = join(root, 'home')
  try {
    const project = await initializeProject(root)
    const state = ProjectState.open(root)
    const socket = join(root, 's')
    const server = serveProject(
      socket,
      project,
      state,
      () => {},
      15000,
      async () => {
        throw Error('Unexpected model dispatch.')
      },
    )
    const clients: Awaited<ReturnType<typeof connectProject>>[] = []
    try {
      const manager = await connectProject(socket)
      clients.push(manager)
      const observer = await connectProject(socket)
      clients.push(observer)
      const base = {
        ...model,
        requestId: 'request',
        sessionId: state.session.id,
        dispatchedAt: new Date().toISOString(),
      }
      const step: UsageCall = {
        ...base,
        ...group,
        id: 'first',
        executionId: increase.executionId,
        stepRunId: 'run',
        taskInvocationId: 'invocation',
        tokens: { input: 0 },
        cost: { kind: 'unknown' },
      }
      state.usage.put(step)
      state.usage.put({
        ...step,
        id: 'retry',
        tokens: { input: 10, cacheRead: 2, inputIncludesCache: true },
        cost: {
          kind: 'estimated',
          basis: 'subscription_api',
          amount: 0.25,
          source: 'catalog',
          rates: { currency: 'USD', input: 1, output: 2, cache_read: 0.2 },
        },
      })
      state.usage.put({
        ...base,
        id: 'delegated',
        owner: 'assistant',
        executionId: increase.executionId,
        requestId: 'assistant',
        tokens: {},
        cost: { kind: 'reported', charge: { amount: 1, currency: 'EUR' } },
      })
      state.usage.put({ ...step, id: 'history', sessionId: 'previous' })
      state.usage.quota(model.connectionId, {
        status: 'rate_limited',
        retryAt: base.dispatchedAt,
      })
      const summary = await observer.usage.getSummary()
      expect((await manager.getSnapshot()).usage).toEqual(summary)
      expect(summary.session.unknownCalls).toBe(1)
      expect(summary.project.unknownCalls).toBe(2)
      expect(
        summary.session.byCurrency.find((row) => row.currency === 'USD'),
      ).toMatchObject({
        amount: 0.25,
        estimated: true,
        includesSubscriptionEstimate: true,
      })
      expect(await observer.usage.getBreakdown('session')).toHaveLength(2)
      const filter = { scope: 'session', ...model, group, limit: 1 } as const
      const first = await observer.usage.listCalls(filter)
      expect(first.nextCursor).toBeDefined()
      const second = await observer.usage.listCalls({
        ...filter,
        cursor: first.nextCursor,
      })
      expect(
        [...first.items, ...second.items].map((call) => call.id).sort(),
      ).toEqual(['first', 'retry'])
      expect(await observer.usage.getQuota(model.connectionId)).toEqual({
        status: 'rate_limited',
        retryAt: base.dispatchedAt,
      })
      expect(await observer.usage.getBudget({ owner: 'assistant' })).toBeNull()
      const denied = { code: 'PERMISSION_DENIED' }
      await expect(
        observer.usage.increaseBudget(increase),
      ).rejects.toMatchObject(denied)
      await expect(
        observer.connections.retryRequest('request'),
      ).rejects.toMatchObject(denied)
      await expect(
        manager.connections.retryRequest('missing'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        manager.usage.listCalls(filter, { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()))
      await server.stop(true)
      state.close()
    }
  } finally {
    if (previous === undefined) delete process.env.Q3STUDIO_HOME
    else process.env.Q3STUDIO_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
