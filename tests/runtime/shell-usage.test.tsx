import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { CallCost, UsageBreakdown, UsageCall } from '../../src/api/usage'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '../../src/tui/lib/ui/nerd-fonts/sets/md'
import { openTestProject } from '../fixtures/project'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('Cost shows both zero balances and labels them on separate tooltip lines', async () => {
  const s = await renderShell()
  try {
    await s.waitFor(
      (screen) =>
        screen
          .split('\n')[0]
          ?.endsWith(`${md.clock_outline} $0.00  ${cod.folder} $0.00 `) ??
        false,
    )
    await act(async () => {
      await s.ui.mockMouse.moveTo(89, 0)
    })
    await act(async () => {
      await Bun.sleep(400)
    })
    await act(async () => {
      await s.ui.renderOnce()
    })
    const rows = s.screen().split('\n')
    const session = rows.findIndex((row) => row.includes('Session $0.00'))
    expect(session).toBeGreaterThan(0)
    expect(rows[session + 1]).toContain('Project $0.00')
  } finally {
    s.close()
  }
})

test('Cost keeps single USD charges and estimates readable across title widths', async () => {
  await using project = await openTestProject()
  const attempt = {
    id: 'single-usd-attempt',
    requestId: 'single-usd-request',
    sessionId: project.client.project.session.id,
    dispatchedAt: '2026-12-01T00:00:00.000Z',
    owner: 'assistant',
    connectionId: 'gateway',
    modelId: 'fixture/assistant',
    tokens: {},
  } as const
  const estimate: CallCost = {
    kind: 'estimated',
    amount: 0.018,
    basis: 'subscription_api',
    source: 'fixture API rates',
    rates: { currency: 'USD', input: 1, output: 4 },
  }
  const reported = (amount: number): CallCost => ({
    kind: 'reported',
    charge: { amount, currency: 'USD' },
  })
  for (const [cost, narrow, wide] of [
    [estimate, '~$0.018', '~USD 0.018'],
    [reported(0.018), '$0.018', 'USD 0.018'],
    [reported(12.34), '$12.34', 'USD 12.34'],
    [reported(1.25), '$1.25', 'USD 1.25'],
  ] as const) {
    project.state.usage.put({ ...attempt, cost })
    const s = await renderShell(projectManifest(project.client), 100, 22)
    try {
      const right = `${md.file_cog_outline} Default   ${cod.type_hierarchy} Flow`
      const wideCost = `${md.clock_outline} ${wide}  ${cod.folder} ${wide} `
      await s.waitFor((frame) => !!frame.split('\n')[0]?.endsWith(wideCost))
      expect(s.screen().split('\n')[0]).toContain(right)
      const widths = cost.kind === 'estimated' ? [74, 80, 83, 84, 89] : [74]
      for (const width of widths) {
        await act(async () => s.ui.resize(width, 22))
        await s.frame()
        const amount = width === 89 ? wide : narrow
        const expected =
          width >= 83
            ? `${md.clock_outline} ${amount}  ${cod.folder} ${amount} `
            : `${md.clock_outline}${amount} ${cod.folder}${amount} `
        await s.waitFor((frame) => !!frame.split('\n')[0]?.endsWith(expected))
        const title = s.screen().split('\n')[0] ?? ''
        if (width === 74)
          expect(title).toStartWith(' Q3Studio  File Edit View Help ')
        expect(title).toContain(right)
      }
    } finally {
      await s.close()
    }
  }
})

test('Cost reattaches to shared usage and loads scoped detail only when opened', async () => {
  await using project = await openTestProject()
  const sessionId = project.client.project.session.id
  const base = {
    sessionId,
    requestId: 'cost-fixture',
    dispatchedAt: '2026-12-01T00:00:00.000Z',
    tokens: { input: 10_000, output: 2_000 },
  }
  const step = {
    ...base,
    owner: 'step',
    flow: { id: 'chip', source: { kind: 'project' } },
    stepId: 'dv.sim',
    executionId: 'exec',
    stepRunId: 'run',
    taskInvocationId: 'invoke',
    connectionId: 'subscription',
    modelId: 'fixture/simulator',
  } as const
  const attempts: UsageCall[] = [
    {
      ...base,
      id: 'assistant',
      owner: 'assistant',
      connectionId: 'gateway',
      modelId: 'fixture/assistant',
      cost: { kind: 'reported', charge: { amount: 1.25, currency: 'EUR' } },
    },
    {
      ...step,
      id: 'subscription',
      cost: {
        kind: 'estimated',
        amount: 0.018,
        basis: 'subscription_api',
        source: 'fixture API rates',
        rates: { currency: 'USD', input: 1, output: 4 },
      },
    },
    { ...step, id: 'unknown', cost: { kind: 'unknown' } },
    {
      ...step,
      id: 'historical',
      sessionId: 'previous-session',
      flow: { id: 'chip', source: { kind: 'site', siteId: 'lab' } },
      cost: { kind: 'reported', charge: { amount: 3.5, currency: 'EUR' } },
    },
  ]
  for (const call of attempts) project.state.usage.put(call)
  const initialDetail = spyOn(project.client.usage, 'getBreakdown')
  const attached = await renderShell(projectManifest(project.client), 130, 42)
  try {
    await attached.waitFor((frame) => {
      const title = frame.split('\n')[0]
      return !!title?.includes('EUR 1.25 +1?') && title.includes('EUR 4.75 +1?')
    })
    expect(initialDetail).not.toHaveBeenCalled()
  } finally {
    await attached.close()
    await project.client.close()
  }

  const manager = await project.connect()
  const client = await project.connect()
  expect(client.project.session.id).toBe(sessionId)
  expect(client.info.access).toBe('read_only')
  const overview = await client.usage.getSummary()
  const projectBefore = await client.usage.getBreakdown('project')
  const obsolete = Promise.withResolvers<UsageBreakdown[]>()
  const sample = Promise.withResolvers<UsageBreakdown[]>()
  const trailing = Promise.withResolvers<UsageBreakdown[]>()
  let obsoleteSignal: AbortSignal | undefined
  let sampleSignal: AbortSignal | undefined
  const detail = mock(client.usage.getBreakdown)
    .mockImplementationOnce((_scope, options) => {
      obsoleteSignal = options?.signal
      return obsolete.promise
    })
    .mockRejectedValueOnce(Error('Temporary usage read failure'))
    .mockImplementationOnce(client.usage.getBreakdown)
    .mockImplementationOnce((_scope, options) => {
      sampleSignal = options?.signal
      return sample.promise
    })
    .mockImplementationOnce(() => trailing.promise)
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  let revision = (await client.getSnapshot()).revision
  const samples = (count: number) =>
    act(async () => {
      for (let i = 0; i < count; i++) {
        revision++
        for (const listener of listeners)
          listener({
            type: 'project.changed',
            revision,
            areas: ['execution', 'usage'],
          })
      }
    })
  const s = await renderShell(
    projectManifest({
      ...client,
      subscribe(listener) {
        listeners.add(listener)
        const stop = client.subscribe(listener)
        return () => {
          listeners.delete(listener)
          stop()
        }
      },
      usage: { ...client.usage, getBreakdown: detail },
    }),
    130,
    42,
  )
  try {
    await s.waitFor('EUR 1.25 +1?')
    await s.click('Dismiss')
    expect(detail).not.toHaveBeenCalled()
    await s.click('EUR 1.25')
    await s.waitFor('Loading cost breakdown…')
    expect(detail.mock.calls.map(([scope]) => scope)).toEqual(['session'])
    await s.key('ESCAPE')
    await s.waitFor('Titlebar › Cost')
    const control = s.ui.renderer.currentFocusedRenderable
    expect(obsoleteSignal?.aborted).toBe(true)

    await s.key('F8')
    await s.waitFor('Cost breakdown unavailable.')
    await s.click('Retry')
    await s.waitFor('fixture/simulator')
    await act(async () => {
      obsolete.resolve([
        {
          owner: 'step',
          flow: step.flow,
          stepId: 'obsolete.step',
          totals: overview.session,
          models: [],
        },
      ])
    })
    await s.frame()
    const session = s.screen()
    expect(session).toContain('Session total')
    expect(session).toContain('Project total')
    expect(session).toContain('USD 0.018')
    expect(session).toContain('subscription estimates at API rates')
    expect(session).toContain('1 call with unknown cost')
    expect(session).toContain('gateway / fixture/assistant')
    expect(session).toContain('dv.sim · chip (project)')
    expect(session).not.toContain('obsolete.step')
    expect(session).not.toContain('dv.sim · chip (site: lab)')
    const charts = ['USD cost chart', 'EUR cost chart']
    const seen = new Set<string>()
    for (let i = 0; i <= 12; i++) {
      const frame = s.screen()
      for (const chart of charts) if (frame.includes(chart)) seen.add(chart)
      if (seen.size === charts.length || i === 12) break
      await act(async () => {
        await s.ui.mockMouse.scroll(65, 22, 'down')
      })
      await s.frame()
    }
    expect([...seen].sort()).toEqual([...charts].sort())
    await s.click('Project', 1, 3)
    await s.waitFor('Loading cost breakdown…')
    project.state.usage.put({
      ...base,
      id: 'late-charge',
      owner: 'assistant',
      connectionId: 'gateway',
      modelId: 'fixture/late',
      cost: { kind: 'reported', charge: { amount: 1, currency: 'EUR' } },
    })
    await samples(24)
    await s.waitFor('EUR 2.25 +1?')
    expect(detail).toHaveBeenCalledTimes(4)
    expect(sampleSignal?.aborted).toBe(false)
    await act(async () => sample.resolve(projectBefore))
    await s.waitFor('dv.sim · chip (site: lab)')
    expect(s.screen()).not.toContain('gateway / fixture/late')
    expect(detail.mock.calls.map(([scope]) => scope)).toEqual([
      'session',
      'session',
      'session',
      'project',
      'project',
    ])
    const projectAfter = await client.usage.getBreakdown('project')
    await act(async () => trailing.resolve(projectAfter))
    await s.waitFor('gateway / fixture/late')
    await act(async () => s.ui.resize(74, 22))
    await s.frame()
    expect(s.screen()).toContain('Cost')
    expect(s.screen()).toContain('Session total')
    expect(s.screen()).toContain('Close')
    await s.key('ESCAPE')
    await s.waitFor('Titlebar › Cost')
    expect(s.ui.renderer.currentFocusedRenderable).toBe(control)
    expect(s.screen()).not.toContain('Session total')
    const narrowTitle = s.screen().split('\n')[0] ?? ''
    expect(narrowTitle).toContain(
      `${md.file_cog_outline} Default   ${cod.type_hierarchy} Flow`,
    )
    expect(narrowTitle).toEndWith(
      `${md.clock_outline}~2ccy? ${cod.folder}~2ccy? `,
    )

    await samples(1)
    await s.frame()
    expect(detail).toHaveBeenCalledTimes(5)
  } finally {
    obsolete.resolve([])
    sample.resolve([])
    trailing.resolve([])
    await s.close()
    await client.close()
    await manager.close()
  }
})
