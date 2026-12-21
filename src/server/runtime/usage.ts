import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ApiError } from '../../api/error'
import type { SettingsApi } from '../../api/settings'
import type {
  CallFilter,
  ExecutionBudget,
  Money,
  UsageApi,
  UsageBreakdown,
  UsageCall,
  UsageSummary,
  UsageTotals,
} from '../../api/usage'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { Thread } from '../persistence/ticket-store'
import type { BudgetState } from '../persistence/usage-store'
import { settings } from '../workspace/settings'
import type { ModelReply } from './models/types'

function valid(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

// Accumulate decimal charges at their original precision. Rounding after each
// addition can let a call through at the limit (for example, 0.7 + 0.1).
class Amount {
  private units = 0n
  private scale = 0

  add(value: number, count = 1) {
    const [digits = '0', exponent = '0'] = String(value).split('e')
    const decimals = digits.split('.')[1]?.length ?? 0
    const scale = decimals - Number(exponent)
    if (scale > this.scale) {
      this.units *= 10n ** BigInt(scale - this.scale)
      this.scale = scale
    }
    this.units +=
      BigInt(digits.replace('.', '')) *
      BigInt(count) *
      10n ** BigInt(this.scale - scale)
  }

  value(extraDecimals = 0) {
    return Number(`${this.units}e-${this.scale + extraDecimals}`)
  }
}

export function price(reply: Partial<ModelReply>): UsageCall['cost'] {
  const { charge, tokens, rates, subscription } = reply
  if (charge && valid(charge.amount) && /^[A-Z]{3}$/.test(charge.currency))
    return {
      kind: 'reported',
      charge: { amount: charge.amount, currency: charge.currency },
    }
  const unknown = { kind: 'unknown' } as const
  if (!tokens || !rates || !/^[A-Z]{3}$/.test(rates.currency)) return unknown
  const { input, output, cacheRead = 0, cacheWrite = 0, reasoning = 0 } = tokens
  if (
    input === undefined ||
    output === undefined ||
    [input, output, cacheRead, cacheWrite, reasoning].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    )
  )
    return unknown
  const uncached =
    input - (tokens.inputIncludesCache ? cacheRead + cacheWrite : 0)
  if (uncached < 0) return unknown
  const sum = new Amount()
  for (const [count, rate] of [
    [uncached, rates.input],
    [output, rates.output],
    [cacheRead, rates.cache_read],
    [cacheWrite, rates.cache_write],
    [reasoning, rates.reasoning],
  ] as const) {
    if (!count) continue
    if (!valid(rate)) return unknown
    sum.add(rate, count)
  }
  const amount = sum.value(6)
  if (!Number.isFinite(amount)) return unknown
  return {
    kind: 'estimated',
    amount,
    basis: subscription ? 'subscription_api' : 'connection',
    source: subscription ? 'Reference API prices' : 'Connection model prices',
    rates: { ...rates },
  }
}

function totals(calls: UsageCall[]): UsageTotals {
  const currencies = new Map<
    string,
    {
      amount: Amount
      estimated: boolean
      includesSubscriptionEstimate: boolean
    }
  >()
  let unknownCalls = 0
  for (const { cost } of calls) {
    if (cost.kind === 'unknown') {
      unknownCalls++
      continue
    }
    const currency =
      cost.kind === 'reported' ? cost.charge.currency : cost.rates.currency
    const row = currencies.get(currency) ?? {
      amount: new Amount(),
      estimated: false,
      includesSubscriptionEstimate: false,
    }
    if (cost.kind === 'reported') row.amount.add(cost.charge.amount)
    else {
      row.amount.add(cost.amount)
      row.estimated = true
      row.includesSubscriptionEstimate ||= cost.basis === 'subscription_api'
    }
    currencies.set(currency, row)
  }
  return {
    byCurrency: Array.from(currencies, ([currency, { amount, ...flags }]) => ({
      currency,
      amount: amount.value(),
      ...flags,
    })),
    unknownCalls,
  }
}

export function summary(state: ProjectState): UsageSummary {
  const calls = state.usage.calls()
  const sessionId = state.session.id
  return {
    session: totals(calls.filter((c) => c.sessionId === sessionId)),
    project: totals(calls),
  }
}

function groupKey(group: NonNullable<CallFilter['group']>) {
  if (group.owner === 'assistant') return 'assistant'
  const { source, id } = group.flow
  return JSON.stringify([
    source.kind,
    source.kind === 'site' ? source.siteId : null,
    id,
    group.stepId,
  ])
}

function breakdown(calls: UsageCall[]): UsageBreakdown[] {
  const result: UsageBreakdown[] = []
  for (const group of Map.groupBy(calls, groupKey).values()) {
    const first = group[0]
    if (!first) continue
    const models: UsageBreakdown['models'] = []
    for (const rows of Map.groupBy(group, (c) =>
      JSON.stringify([c.connectionId, c.modelId]),
    ).values()) {
      const call = rows[0]
      if (call)
        models.push({
          connectionId: call.connectionId,
          modelId: call.modelId,
          totals: totals(rows),
        })
    }
    const value = { totals: totals(group), models }
    result.push(
      first.owner === 'assistant'
        ? { ...value, owner: 'assistant' }
        : { ...value, owner: 'step', flow: first.flow, stepId: first.stepId },
    )
  }
  return result
}

function threshold(
  fields: { path: readonly string[]; value: unknown }[],
  owner: 'execution' | 'assistant',
): Money | null {
  const get = (name: string) =>
    fields.find(
      ({ path }) =>
        path[0] === owner && path[1] === 'llm_budget' && path[2] === name,
    )?.value
  const amount = get('amount'),
    currency = get('currency')
  return typeof amount === 'number' && typeof currency === 'string'
    ? { amount, currency }
    : null
}

function spending(calls: UsageCall[], currency: string) {
  const { byCurrency, unknownCalls } = totals(calls)
  return {
    spent: byCurrency.find((row) => row.currency === currency)?.amount ?? 0,
    incomplete:
      unknownCalls > 0 || byCurrency.some((row) => row.currency !== currency),
  }
}

function captured(
  state: ProjectState,
  record: ExecutionRecord,
): BudgetState | null {
  const existing = state.usage.budget(record.state.execution.id)
  if (existing) return existing
  const limit = threshold(
    record.settings?.map(([, field]) => field) ?? [],
    'execution',
  )
  return limit ? { limit, revision: record.settingsHash } : null
}

function executionBudget(
  state: ProjectState,
  executionId: string,
  budget: BudgetState,
): ExecutionBudget {
  const { limit, revision, ticketId } = budget
  const spent = spending(
    state.usage.executionCalls(executionId),
    limit.currency,
  )
  return {
    owner: 'execution',
    executionId,
    limit,
    revision,
    ...spent,
    ...(ticketId ? { held: true, ticketId } : { held: false }),
  }
}

function description(budget: ExecutionBudget) {
  const { currency, amount } = budget.limit
  return `Recorded spend is ${budget.spent} ${currency} against a limit of ${amount} ${currency}.${budget.incomplete ? ' The total is incomplete.' : ''}`
}

function hold(
  record: ExecutionRecord,
  budget: ExecutionBudget,
  stepRunId?: string,
): Thread {
  const run = stepRunId
    ? record.runs.find((r) => r.id === stepRunId)
    : (record.runs.find((r) => r.status === 'running') ?? record.runs[0])
  if (!run)
    throw new ApiError('CONFLICT', 'Budget hold requires an execution step.')
  const now = new Date().toISOString()
  const id = crypto.randomUUID()
  const context = {
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  }
  const requester = { type: 'step', stepId: run.stepId } as const
  const recipient = { type: 'user' } as const
  const content = description(budget)
  return {
    ticket: {
      id,
      executionId: budget.executionId,
      flow: record.state.execution.flow,
      title: 'Execution budget reached',
      action: 'increase_budget',
      description: content,
      context,
      requester,
      recipient,
      blocking: true,
      needsUserReply: true,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      evidence: [],
      openQuestions: [],
      queuedAt: null,
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
    },
    messages: [
      {
        id: crypto.randomUUID(),
        ticketId: id,
        sender: requester,
        recipients: [recipient],
        content,
        createdAt: now,
        context,
        mentions: [],
        answers: [],
      },
    ],
    questions: [],
    resolutions: [],
  }
}

/** Called for every dispatch, including retries. In-flight calls are not reservations. */
export function beforeCall(
  state: ProjectState,
  executionId: string,
  stepRunId?: string,
): boolean {
  return state.usage.atomic(() => {
    const record = state.executions.get(executionId)
    const saved = captured(state, record)
    if (!saved) return true
    const budget = executionBudget(state, executionId, saved)
    if (!budget.held && budget.spent < budget.limit.amount) return true
    const thread = budget.held
      ? state.tickets.get(budget.ticketId)
      : hold(record, budget, stepRunId)
    if (!budget.held) {
      state.usage.setBudget(executionId, {
        limit: budget.limit,
        revision: crypto.randomUUID(),
        ticketId: thread.ticket.id,
      })
    }
    if (!budget.held || thread.ticket.description !== description(budget)) {
      thread.ticket.description = description(budget)
      thread.ticket.updatedAt = new Date().toISOString()
      state.tickets.put(thread)
    }
    return false
  })
}

export function usage(state: ProjectState, config?: SettingsApi): UsageApi {
  const scoped = (scope: CallFilter['scope']) =>
    state.usage.calls(scope === 'session' ? state.session.id : undefined)
  return {
    async getSummary(options) {
      options?.signal?.throwIfAborted()
      return summary(state)
    },
    async getBreakdown(scope, options) {
      options?.signal?.throwIfAborted()
      return breakdown(scoped(scope))
    },
    async listCalls(filter, options) {
      options?.signal?.throwIfAborted()
      const {
        group,
        connectionId,
        modelId,
        executionId,
        cursor,
        limit = 50,
      } = filter
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        throw new ApiError('VALIDATION_ERROR', 'Invalid usage page size.')
      const rows = scoped(filter.scope).filter(
        (call) =>
          (executionId === undefined || call.executionId === executionId) &&
          (connectionId === undefined || call.connectionId === connectionId) &&
          (modelId === undefined || call.modelId === modelId) &&
          (!group || groupKey(group) === groupKey(call)),
      )
      const start =
        cursor === undefined
          ? 0
          : rows.findIndex((row) => row.id === cursor) + 1
      if (cursor !== undefined && !start)
        throw new ApiError('VALIDATION_ERROR', 'Invalid usage cursor.')
      const items = rows.slice(start, start + limit)
      return {
        items,
        nextCursor: start + limit < rows.length ? items.at(-1)?.id : undefined,
      }
    },
    async getQuota(connectionId, options) {
      options?.signal?.throwIfAborted()
      return state.usage.getQuota(connectionId)
    },
    async getBudget(scope, options) {
      options?.signal?.throwIfAborted()
      if (scope.owner === 'execution') {
        const { executionId } = scope
        return state.usage.atomic(() => {
          const saved = captured(state, state.executions.get(executionId))
          return saved ? executionBudget(state, executionId, saved) : null
        })
      }
      const sessionId = state.session.id
      config ??= settings(
        state.root,
        resolve(process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio')),
        state,
      )
      const view = await config.get('session', options)
      const limit = threshold(
        view.fields.map((field) => ({
          path: field.path,
          value: field.effective?.value,
        })),
        'assistant',
      )
      if (!limit) return null
      const cost = spending(
        state.usage.calls(sessionId).filter((c) => c.owner === 'assistant'),
        limit.currency,
      )
      return {
        owner: 'assistant',
        sessionId,
        revision: view.revision,
        limit,
        ...cost,
        held: cost.spent >= limit.amount,
      }
    },
    async increaseBudget({ executionId, ticketId, revision, newLimit }) {
      return state.usage.atomic(() => {
        const old = state.usage.budget(executionId)
        if (
          !old?.ticketId ||
          old.ticketId !== ticketId ||
          old.revision !== revision
        )
          throw new ApiError('CONFLICT', 'Execution budget changed.', {
            currentRevision: old?.revision,
          })
        if (!Number.isFinite(newLimit) || newLimit <= old.limit.amount)
          throw new ApiError('VALIDATION_ERROR', 'Enter a higher total budget.')
        const thread = state.tickets.get(ticketId)
        const { ticket } = thread
        if (
          ticket.executionId !== executionId ||
          ticket.action !== 'increase_budget' ||
          !ticket.blocking
        )
          throw new ApiError('CONFLICT', 'Budget ticket changed.')
        const next: BudgetState = {
          limit: { ...old.limit, amount: newLimit },
          revision: crypto.randomUUID(),
          ticketId,
        }
        const result = executionBudget(state, executionId, next)
        ticket.description = description(result)
        ticket.updatedAt = new Date().toISOString()
        if (result.spent < newLimit) {
          delete next.ticketId
          delete ticket.action
          ticket.blocking = false
          ticket.needsUserReply = false
          ticket.status = 'done'
          thread.resolutions.push({
            ticketId,
            answerIds: [],
            summary: ticket.description,
            evidence: [],
            repair: null,
            verification: null,
          })
        }
        state.tickets.put(thread)
        state.usage.setBudget(executionId, next)
        if (next.ticketId) return result
        return {
          owner: 'execution' as const,
          executionId,
          revision: next.revision,
          limit: next.limit,
          spent: result.spent,
          incomplete: result.incomplete,
          held: false as const,
        }
      })
    },
  }
}
