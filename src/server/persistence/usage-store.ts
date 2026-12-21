import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../../api/error'
import type { Money, ProviderQuota, UsageCall } from '../../api/usage'

type Row = { record: string }

export interface BudgetState {
  limit: Money
  revision: string
  ticketId?: string
}

export class UsageStore {
  constructor(private readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  /** Streams replace cumulative totals for one attempt. Retries have distinct IDs. */
  put(call: UsageCall): void {
    this.atomic(() => {
      const row = this.db
        .query<Row, [string]>('SELECT record FROM usage_calls WHERE id=?')
        .get(call.id)
      if (!row) {
        this.db.run('INSERT INTO usage_calls(record) VALUES (?)', [
          JSON.stringify(call),
        ])
        return
      }
      const previous: UsageCall = JSON.parse(row.record)
      const { tokens, cost, ...identity } = previous
      const { tokens: update, cost: next, ...incoming } = call
      if (!isDeepStrictEqual(identity, JSON.parse(JSON.stringify(incoming))))
        throw new ApiError('CONFLICT', 'Usage attempt attribution changed.')
      const updated = {
        ...identity,
        tokens: { ...tokens, ...update },
        cost:
          next.kind === 'unknown' ||
          (cost.kind === 'reported' && next.kind !== 'reported')
            ? cost
            : next,
      }
      this.db.run('UPDATE usage_calls SET record=? WHERE id=?', [
        JSON.stringify(updated),
        call.id,
      ])
    })
  }

  calls(sessionId?: string): UsageCall[] {
    const rows =
      sessionId === undefined
        ? this.db
            .query<Row, []>(
              'SELECT record FROM usage_calls ORDER BY dispatched_at DESC, sequence DESC',
            )
            .all()
        : this.db
            .query<Row, [string]>(
              'SELECT record FROM usage_calls WHERE session_id=? ORDER BY dispatched_at DESC, sequence DESC',
            )
            .all(sessionId)
    return rows.map((row) => JSON.parse(row.record))
  }

  executionCalls(executionId: string): UsageCall[] {
    return this.db
      .query<Row, [string]>(
        "SELECT record FROM usage_calls WHERE execution_id=? AND owner='step' ORDER BY sequence DESC",
      )
      .all(executionId)
      .map((row) => JSON.parse(row.record))
  }

  budget(executionId: string): BudgetState | null {
    const row = this.db
      .query<Row, [string]>(
        'SELECT record FROM usage_budgets WHERE execution_id=?',
      )
      .get(executionId)
    return row ? JSON.parse(row.record) : null
  }

  setBudget(executionId: string, budget: BudgetState): void {
    this.db.run(
      `INSERT INTO usage_budgets(execution_id,record) VALUES (?,?)
       ON CONFLICT(execution_id) DO UPDATE SET record=excluded.record`,
      [executionId, JSON.stringify(budget)],
    )
  }

  quota(connectionId: string, value: ProviderQuota): void {
    this.db.run(
      `INSERT INTO provider_quotas(connection_id,record) VALUES (?,?)
       ON CONFLICT(connection_id) DO UPDATE SET record=excluded.record`,
      [connectionId, JSON.stringify(value)],
    )
  }

  getQuota(connectionId: string): ProviderQuota {
    const row = this.db
      .query<Row, [string]>(
        'SELECT record FROM provider_quotas WHERE connection_id=?',
      )
      .get(connectionId)
    return row ? JSON.parse(row.record) : { status: 'unknown' }
  }
}
