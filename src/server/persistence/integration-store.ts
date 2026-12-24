import type { Database } from 'bun:sqlite'
import type { DetailRef } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ResultRef } from '../../api/review'
import type { WorkChain } from './execution-store'

export type ApprovalParty =
  | { actor: 'user'; authorization: null }
  | { actor: 'assistant'; authorization: DetailRef }

export interface Intent {
  ref: ResultRef
  executionId: string
  branch: string
  base: string
  next: string
  /** Retained fork commit, when an advanced target requires a merge commit. */
  secondParent?: string
  /** Older intents predate Assistant approvals and were always user actions. */
  party?: ApprovalParty
  work?: { id: string; chain: WorkChain; phase: 'accept' | 'publish' }
}

export class IntegrationStore {
  constructor(private readonly db: Database) {}

  begin(intent: Intent): void {
    const inserted = this.db.run(
      `INSERT INTO integration_intent (slot, record) VALUES (1, ?)
       ON CONFLICT(slot) DO NOTHING`,
      [JSON.stringify(intent)],
    )
    if (!inserted.changes)
      throw new ApiError('CONFLICT', 'A Git integration is already pending.')
  }

  pending(): Intent | null {
    const row = this.db
      .query<{ record: string }, []>('SELECT record FROM integration_intent')
      .get()
    return row ? JSON.parse(row.record) : null
  }

  clear(): void {
    this.db.run('DELETE FROM integration_intent')
  }

  /** Finalize synchronous project writes and retire the intent in one commit. */
  atomic<T>(fn: () => T): T {
    return this.db
      .transaction(() => {
        const value = fn()
        if (value instanceof Promise)
          throw new TypeError('Integration writes must be synchronous.')
        this.clear()
        return value
      })
      .immediate()
  }
}
