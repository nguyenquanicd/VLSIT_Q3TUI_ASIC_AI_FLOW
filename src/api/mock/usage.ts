import type {
  ExecutionBudget,
  UsageApi,
  UsageBreakdown,
  UsageCall,
  UsageTotals,
} from '../usage'
import { view } from './settings'
import { fail, need, page, type State, same } from './state'

function totals(rows: UsageCall[]): UsageTotals {
  const t: UsageTotals = { byCurrency: [], unknownCalls: 0 }
  for (const { cost } of rows) {
    if (cost.kind === 'unknown') {
      t.unknownCalls++
      continue
    }
    const currency =
      cost.kind === 'reported' ? cost.charge.currency : cost.rates.currency
    let row = t.byCurrency.find((x) => x.currency === currency)
    if (!row) {
      row = {
        currency,
        amount: 0,
        estimated: false,
        includesSubscriptionEstimate: false,
      }
      t.byCurrency.push(row)
    }
    if (cost.kind === 'reported') row.amount += cost.charge.amount
    else {
      row.amount += cost.amount
      row.estimated = true
      row.includesSubscriptionEstimate ||= cost.basis === 'subscription_api'
    }
  }
  return t
}
export function summary(s: State) {
  return {
    session: totals(s.usage.filter((c) => c.sessionId === s.session.id)),
    project: totals(s.usage),
  }
}
export function usage(s: State): UsageApi {
  const scoped = (scope: string) =>
    s.usage.filter((c) => scope === 'project' || c.sessionId === s.session.id)
  return {
    getSummary: async () => summary(s),
    listCalls: async (f) =>
      page(
        scoped(f.scope).filter(
          (c) =>
            (!f.executionId || c.executionId === f.executionId) &&
            (!f.connectionId || c.connectionId === f.connectionId) &&
            (!f.modelId || c.modelId === f.modelId) &&
            (!f.group ||
              (c.owner === f.group.owner &&
                (c.owner === 'assistant' ||
                  (f.group.owner === 'step' &&
                    same(c.flow, f.group.flow) &&
                    c.stepId === f.group.stepId)))),
        ),
        f,
      ),
    getBreakdown: async (scope) => {
      const rows = scoped(scope)
      const groups = Map.groupBy(rows, (c) =>
        c.owner === 'assistant'
          ? 'assistant'
          : JSON.stringify([c.flow, c.stepId]),
      )
      const out: UsageBreakdown[] = []
      for (const group of groups.values()) {
        const c = need(group[0])
        const models = Array.from(
          Map.groupBy(group, (x) => `${x.connectionId}/${x.modelId}`).values(),
          (rows) => ({
            connectionId: need(rows[0]).connectionId,
            modelId: need(rows[0]).modelId,
            totals: totals(rows),
          }),
        )
        out.push({
          ...(c.owner === 'assistant'
            ? { owner: 'assistant' }
            : { owner: 'step', flow: c.flow, stepId: c.stepId }),
          totals: totals(group),
          models,
        })
      }
      return out
    },
    getQuota: async (id) => {
      need(s.connections.find((c) => c.id === id))
      return { status: 'unknown' }
    },
    getBudget: async (scope) => {
      if (scope.owner === 'execution')
        return s.budgets.get(scope.executionId) ?? null
      const fields = view(s, 'session').fields.filter(
        (f) => f.path[0] === 'assistant',
      )
      const amount = fields.find((f) => f.path[2] === 'amount')?.effective
          ?.value,
        currency = fields.find((f) => f.path[2] === 'currency')?.effective
          ?.value
      if (typeof amount !== 'number' || typeof currency !== 'string')
        return null
      const costs = totals(
        scoped('session').filter((c) => c.owner === 'assistant'),
      )
      const spent =
        costs.byCurrency.find((c) => c.currency === currency)?.amount ?? 0
      return {
        owner: 'assistant',
        sessionId: s.session.id,
        limit: { amount, currency },
        revision: s.settingsRevision,
        spent,
        incomplete:
          !!costs.unknownCalls ||
          costs.byCurrency.some((c) => c.currency !== currency),
        held: spent >= amount,
      }
    },
    increaseBudget: async (r) => {
      const old = need(s.budgets.get(r.executionId))
      if (
        !old.held ||
        old.ticketId !== r.ticketId ||
        old.revision !== r.revision
      )
        fail('CONFLICT', 'Budget changed')
      if (!(r.newLimit > old.limit.amount))
        fail('VALIDATION_ERROR', 'Increase the limit')
      const base = {
        owner: old.owner,
        executionId: r.executionId,
        revision: s.id('budget'),
        spent: old.spent,
        incomplete: old.incomplete,
        limit: { ...old.limit, amount: r.newLimit },
      }
      const updated: ExecutionBudget =
        old.spent >= r.newLimit
          ? { ...base, held: true, ticketId: r.ticketId }
          : { ...base, held: false }
      if (!updated.held)
        Object.assign(need(s.tickets.find((t) => t.id === r.ticketId)), {
          status: 'resolved',
          action: undefined,
          blocking: false,
          needsUserReply: false,
        })
      s.budgets.set(r.executionId, updated)
      s.change('usage', 'tickets')
      return updated
    },
  }
}
