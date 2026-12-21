import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type {
  AssistantMessage,
  AssistantSession,
  AssistantSessionSummary,
} from '../../api/assistant'
import { ApiError } from '../../api/error'

const sessionFields =
  'id, created_at AS createdAt, model_override AS modelOverride'

export class AssistantStore {
  constructor(private readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    return this.db
      .transaction(() => {
        const value = fn()
        if (value instanceof Promise)
          throw new TypeError('Assistant writes must be synchronous.')
        return value
      })
      .immediate()
  }

  session(id?: string): AssistantSession {
    const session = this.db
      .query<AssistantSession, [string | null]>(
        `SELECT ${sessionFields} FROM assistant_sessions
       WHERE id = COALESCE(?, (SELECT active_session FROM assistant_project))`,
      )
      .get(id ?? null)
    if (!session)
      throw new ApiError('NOT_FOUND', 'Assistant session not found.')
    return session
  }

  sessions(): AssistantSession[] {
    return this.db
      .query<AssistantSession, []>(
        `SELECT ${sessionFields} FROM assistant_sessions ORDER BY sequence DESC`,
      )
      .all()
  }

  summaries(): AssistantSessionSummary[] {
    return this.db
      .query<AssistantSessionSummary, []>(
        `SELECT ${sessionFields}, COALESCE(updated_at, created_at) AS updatedAt,
          (SELECT json_extract(record, '$.text') FROM assistant_messages
           WHERE session_id = s.id AND json_extract(record, '$.role') = 'user'
           ORDER BY created_at, sequence LIMIT 1) AS title,
          (SELECT CASE MAX(CASE json_extract(record, '$.state.status')
              WHEN 'confirmation' THEN 3 WHEN 'held' THEN 2 ELSE 1 END)
            WHEN 3 THEN 'confirmation' WHEN 2 THEN 'held' WHEN 1 THEN 'running' ELSE 'idle' END
           FROM assistant_messages WHERE session_id = s.id
             AND json_extract(record, '$.state.status') IN ('queued','running','held','confirmation')
          ) AS status
         FROM assistant_sessions s ORDER BY updatedAt DESC, sequence DESC`,
      )
      .all()
      .map(({ title, ...session }) => ({
        ...session,
        title:
          Array.from((title ?? '').trim().replace(/\s+/gu, ' '))
            .slice(0, 80)
            .join('') || 'New conversation',
      }))
  }

  switchSession(id: string): AssistantSession {
    return this.atomic(() => {
      const session = this.session(id)
      this.db.run('UPDATE assistant_project SET active_session=?', [id])
      return session
    })
  }

  create(): AssistantSession {
    return this.atomic(() => {
      const session = {
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        modelOverride: null,
      }
      this.db.run(
        'INSERT INTO assistant_sessions(id,created_at) VALUES (?,?)',
        [session.id, session.createdAt],
      )
      this.db.run(
        `INSERT INTO assistant_project(slot,active_session) VALUES (1,?)
         ON CONFLICT(slot) DO UPDATE SET active_session=excluded.active_session`,
        [session.id],
      )
      return session
    })
  }

  model(value: string | null): AssistantSession {
    return this.atomic(() => {
      const session = this.session()
      this.db.run('UPDATE assistant_sessions SET model_override=? WHERE id=?', [
        value,
        session.id,
      ])
      return { ...session, modelOverride: value }
    })
  }

  draft(id?: string): string {
    const row = this.db
      .query<{ draft: string }, [string | null]>(
        'SELECT draft FROM assistant_sessions WHERE id = COALESCE(?, (SELECT active_session FROM assistant_project))',
      )
      .get(id ?? null)
    if (!row) throw new ApiError('NOT_FOUND', 'Assistant session not found.')
    return row.draft
  }

  saveDraft(text: string, id?: string): void {
    const result = this.db.run(
      'UPDATE assistant_sessions SET draft=? WHERE id = COALESCE(?, (SELECT active_session FROM assistant_project))',
      [text, id ?? null],
    )
    if (!result.changes)
      throw new ApiError('NOT_FOUND', 'Assistant session not found.')
  }

  messages(sessionId: string): AssistantMessage[] {
    this.session(sessionId)
    return this.db
      .query<{ record: string }, [string]>(
        'SELECT record FROM assistant_messages WHERE session_id=? ORDER BY created_at, sequence',
      )
      .all(sessionId)
      .map((row) => JSON.parse(row.record))
  }

  put(message: AssistantMessage): void {
    this.atomic(() => {
      const record = JSON.stringify(message)
      const prior = this.db
        .query<{ record: string }, [string]>(
          'SELECT record FROM assistant_messages WHERE id=?',
        )
        .get(message.id)
      if (prior?.record === record) return
      this.db.run('UPDATE assistant_sessions SET updated_at=? WHERE id=?', [
        new Date().toISOString(),
        message.sessionId,
      ])
      if (!prior) {
        this.session(message.sessionId)
        this.db.run('INSERT INTO assistant_messages(record) VALUES (?)', [
          record,
        ])
        return
      }
      // A reply can stream more text. A submitted prompt retains its original binding.
      const saved: AssistantMessage = JSON.parse(prior.record)
      const incoming: AssistantMessage = JSON.parse(record)
      saved.state = incoming.state
      if (saved.role === 'assistant' && incoming.role === 'assistant') {
        saved.text = incoming.text
        const operations = incoming.operations ?? []
        if (
          new Set(operations.map((op) => op.id)).size !== operations.length ||
          saved.operations?.some((op, index) => {
            const next = operations[index]
            return (
              next?.id !== op.id ||
              next.label !== op.label ||
              (op.status !== 'running' &&
                op.status !== 'confirmation' &&
                !isDeepStrictEqual(op, next))
            )
          })
        )
          throw new ApiError('CONFLICT', 'Assistant operation history changed.')
        if (incoming.operations) saved.operations = incoming.operations
      }
      if (!isDeepStrictEqual(saved, incoming))
        throw new ApiError(
          'CONFLICT',
          'Assistant message identity or submission changed.',
        )
      this.db.run('UPDATE assistant_messages SET record=? WHERE id=?', [
        record,
        message.id,
      ])
    })
  }

  claim(key: string): boolean {
    return (
      this.db.run(
        'INSERT INTO assistant_claims(key) VALUES (?) ON CONFLICT(key) DO NOTHING',
        [key],
      ).changes === 1
    )
  }

  release(key: string): void {
    this.db.run('DELETE FROM assistant_claims WHERE key = ?', [key])
  }

  /** Only the server taking ownership of the project can determine that turns were abandoned. */
  interrupt(): void {
    this.atomic(() => {
      const pending = this.db
        .query<{ record: string }, []>(
          `SELECT record FROM assistant_messages
         WHERE json_extract(record,'$.state.status') IN ('queued','running','held','confirmation')`,
        )
        .all()
      for (const { record } of pending) {
        const message: AssistantMessage = JSON.parse(record)
        message.state = { status: 'stopped' }
        if (message.role === 'assistant')
          for (const op of message.operations ?? [])
            if (op.status === 'running' || op.status === 'confirmation')
              op.status = 'cancelled'
        this.put(message)
      }
    })
  }
}
