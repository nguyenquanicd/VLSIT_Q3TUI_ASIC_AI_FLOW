import type { ProjectClient } from '../../src/api/client'
import type { Ticket } from '../../src/api/tickets'
import type {
  CallCost,
  ExecutionBudget,
  UsageCall,
  UsageTotals,
} from '../../src/api/usage'

// Compile-only examples of estimate provenance and unavailable cost.
export const costs = [
  { kind: 'reported', charge: { amount: 1, currency: 'EUR' } },
  {
    kind: 'estimated',
    amount: 0.018,
    basis: 'subscription_api',
    source: 'Reference API prices',
    rates: { currency: 'USD', input: 1, output: 4 },
  },
  { kind: 'unknown' },
] as const satisfies readonly CallCost[]

export const totals: UsageTotals = {
  byCurrency: [
    {
      currency: 'EUR',
      amount: 1,
      estimated: false,
      includesSubscriptionEstimate: false,
    },
    {
      currency: 'USD',
      amount: 0.018,
      estimated: true,
      includesSubscriptionEstimate: true,
    },
  ],
  unknownCalls: 1,
}

export const delegated: UsageCall = {
  id: 'attempt-1',
  requestId: 'request-1',
  sessionId: 'session-1',
  owner: 'assistant',
  executionId: 'execution-1',
  dispatchedAt: '2026-12-13T08:30:00Z',
  connectionId: 'subscription',
  modelId: 'example',
  tokens: { input: 10000, output: 2000 },
  cost: costs[1],
}

// A dispatched call took the spend from 1.98 to 2.03.
export const overspent: ExecutionBudget = {
  owner: 'execution',
  executionId: 'execution-1',
  revision: 'r1',
  limit: { amount: 2, currency: 'USD' },
  spent: 2.03,
  incomplete: false,
  held: true,
  ticketId: 'ticket-1',
}

export async function increase(
  { usage }: ProjectClient,
  ticket: Ticket,
  newLimit: number,
) {
  if (ticket.action !== 'increase_budget') return
  const { executionId } = ticket
  const budget = await usage.getBudget({ owner: 'execution', executionId })
  if (
    budget?.owner !== 'execution' ||
    !budget.held ||
    budget.ticketId !== ticket.id
  )
    return
  const updated = await usage.increaseBudget({
    executionId,
    ticketId: ticket.id,
    revision: budget.revision,
    newLimit,
  })
  // For 2.03 spent, a limit of 2.03 still leaves the ticket open.
  return updated.held ? updated.ticketId : null
}
