import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type {
  AssistantConfirmationDiff,
  AssistantMessage,
  AssistantOperation,
  AssistantPermissionRule,
  AssistantSession,
  AssistantSessionSummary,
} from '../../api/assistant'
import { ApiError } from '../../api/error'

const sessionFields =
  'id, created_at AS createdAt, model_override AS modelOverride'
const ruleFields = 'id, action, pattern, created_at AS createdAt'

type ReasoningSelection = {
  model: string | null
  variant: string | null
  revision: string
  notice: string | null
  preferenceRevision: string | null
}

/** Values for operations stored before tool activity was recorded. */
const operationDefaults = {
  kind: 'operation',
  textOffset: 0,
  hasOutput: false,
  hasDiff: false,
} satisfies Partial<AssistantOperation>

function decode(record: string): AssistantMessage {
  const message: AssistantMessage = JSON.parse(record)
  if (message.role === 'assistant' && message.operations)
    message.operations = message.operations.map((operation) => ({
      ...operationDefaults,
      ...operation,
    }))
  return message
}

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

  create(model?: string | null): AssistantSession {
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
      if (model !== undefined) this.applyReasoningModel(session.id, model, true)
      return session
    })
  }

  model(
    value: string | null,
    inheritedModel: string | null = null,
  ): AssistantSession {
    return this.atomic(() => {
      const session = this.session()
      this.db.run('UPDATE assistant_sessions SET model_override=? WHERE id=?', [
        value,
        session.id,
      ])
      this.applyReasoningModel(session.id, value ?? inheritedModel, true)
      return { ...session, modelOverride: value }
    })
  }

  reasoning(sessionId: string): ReasoningSelection | null {
    return this.db
      .query<ReasoningSelection, [string]>(
        `SELECT model,variant,revision,notice,preference_revision AS preferenceRevision
         FROM assistant_reasoning_selections WHERE session_id=?`,
      )
      .get(sessionId)
  }

  private putReasoning(sessionId: string, selection: ReasoningSelection) {
    this.db.run(
      `INSERT INTO assistant_reasoning_selections
       (session_id,model,variant,revision,preference_revision,notice)
       VALUES (?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
       model=excluded.model, variant=excluded.variant, revision=excluded.revision,
       preference_revision=excluded.preference_revision, notice=excluded.notice`,
      [
        sessionId,
        selection.model,
        selection.variant,
        selection.revision,
        selection.preferenceRevision,
        selection.notice,
      ],
    )
  }

  private preference(model: string) {
    return this.db
      .query<{ variant: string | null; revision: string }, [string]>(
        'SELECT variant,revision FROM assistant_reasoning_preferences WHERE model=?',
      )
      .get(model)
  }

  private savePreference(
    model: string,
    variant: string | null,
    revision: string,
  ) {
    this.db.run(
      `INSERT INTO assistant_reasoning_preferences(model,variant,revision)
       VALUES (?,?,?) ON CONFLICT(model) DO UPDATE SET
       variant=excluded.variant, revision=excluded.revision`,
      [model, variant, revision],
    )
  }

  private previewModel(
    current: ReasoningSelection | null,
    model: string | null,
    fresh = false,
  ): Omit<ReasoningSelection, 'revision'> {
    if (current?.model === model) return current
    // Existing conversations with no legacy choice start at Default.
    const preferred =
      model !== null && (fresh || current) ? this.preference(model) : null
    return {
      model,
      variant: preferred?.variant ?? null,
      preferenceRevision: preferred?.revision ?? null,
      notice: null,
    }
  }

  previewReasoning(sessionId: string, model: string) {
    return this.previewModel(this.reasoning(sessionId), model)
  }

  private applyReasoningModel(
    sessionId: string,
    model: string | null,
    fresh = false,
  ) {
    const current = this.reasoning(sessionId)
    if (current?.model === model) return
    this.putReasoning(sessionId, {
      ...this.previewModel(current, model, fresh),
      revision: crypto.randomUUID(),
    })
  }

  saveReasoning(
    sessionId: string,
    model: string,
    variant: string | null,
  ): void {
    this.atomic(() => {
      const revision = crypto.randomUUID()
      this.savePreference(model, variant, revision)
      this.putReasoning(sessionId, {
        model,
        variant,
        revision,
        preferenceRevision: revision,
        notice: null,
      })
    })
  }

  resetReasoning(
    sessionId: string,
    model: string,
    variant: string,
    revision: string,
    notice: string,
  ): boolean {
    return this.atomic(() => {
      const current = this.reasoning(sessionId)
      if (
        current?.model !== model ||
        current.variant !== variant ||
        current.revision !== revision
      )
        return false
      const next = crypto.randomUUID()
      const preferred = this.preference(model)
      let preferenceRevision = current.preferenceRevision
      if (
        preferred?.variant === variant &&
        preferred.revision === preferenceRevision
      ) {
        this.savePreference(model, null, next)
        preferenceRevision = next
      }
      this.putReasoning(sessionId, {
        model,
        variant: null,
        revision: next,
        preferenceRevision,
        notice,
      })
      return true
    })
  }

  updateInheritedReasoning(model: string | null): void {
    this.atomic(() => {
      const sessions = this.db
        .query<{ id: string }, [string | null]>(
          `SELECT s.id FROM assistant_sessions s
           LEFT JOIN assistant_reasoning_selections r ON r.session_id=s.id
           WHERE s.model_override IS NULL AND (r.session_id IS NULL OR r.model IS NOT ?)`,
        )
        .all(model)
      for (const { id } of sessions) this.applyReasoningModel(id, model)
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
      .map((row) => decode(row.record))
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
      const saved = decode(prior.record)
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
              next.kind !== op.kind ||
              next.textOffset !== op.textOffset ||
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

  saveDiff(operationId: string, diff: AssistantConfirmationDiff): void {
    this.db.run(
      `INSERT INTO assistant_operation_diffs(operation_id,record) VALUES (?,?)
       ON CONFLICT(operation_id) DO UPDATE SET record=excluded.record`,
      [operationId, JSON.stringify(diff)],
    )
  }

  diff(operationId: string): AssistantConfirmationDiff {
    const row = this.db
      .query<{ record: string }, [string]>(
        'SELECT record FROM assistant_operation_diffs WHERE operation_id=?',
      )
      .get(operationId)
    if (!row) throw new ApiError('NOT_FOUND', 'Operation diff not found.')
    return JSON.parse(row.record)
  }

  saveOutput(operationId: string, text: string, truncated: boolean): void {
    this.db.run(
      `INSERT INTO assistant_operation_outputs(operation_id,text,truncated) VALUES (?,?,?)
       ON CONFLICT(operation_id) DO UPDATE SET text=excluded.text, truncated=excluded.truncated`,
      [operationId, text, truncated ? 1 : 0],
    )
  }

  output(
    operationId: string,
  ): { text: string; truncated: boolean } | undefined {
    const row = this.db
      .query<{ text: string; truncated: number }, [string]>(
        'SELECT text, truncated FROM assistant_operation_outputs WHERE operation_id=?',
      )
      .get(operationId)
    return row ? { text: row.text, truncated: row.truncated === 1 } : undefined
  }

  /** The SDK session holding a conversation for one connection. */
  agentSession(
    sessionId: string,
    connectionId: string,
  ): { id: string; seen: string | null } | undefined {
    return (
      this.db
        .query<{ id: string; seen: string | null }, [string, string]>(
          `SELECT agent_session_id AS id, seen_message_id AS seen
           FROM assistant_agent_sessions WHERE session_id=? AND connection_id=?`,
        )
        .get(sessionId, connectionId) ?? undefined
    )
  }

  /** Changing the SDK session forgets what the previous one had seen. */
  saveAgentSession(
    sessionId: string,
    connectionId: string,
    agentSessionId: string,
  ): void {
    this.db.run(
      `INSERT INTO assistant_agent_sessions(session_id,connection_id,agent_session_id) VALUES (?,?,?)
       ON CONFLICT(session_id,connection_id) DO UPDATE SET
         seen_message_id = CASE WHEN agent_session_id=excluded.agent_session_id
           THEN seen_message_id END,
         agent_session_id = excluded.agent_session_id`,
      [sessionId, connectionId, agentSessionId],
    )
  }

  seenByAgent(
    sessionId: string,
    connectionId: string,
    messageId: string,
  ): void {
    this.db.run(
      'UPDATE assistant_agent_sessions SET seen_message_id=? WHERE session_id=? AND connection_id=?',
      [messageId, sessionId, connectionId],
    )
  }

  /** Saving a rule that already exists returns the recorded one. */
  addRule(action: string, pattern: string): AssistantPermissionRule {
    return this.atomic(() => {
      this.db.run(
        `INSERT INTO assistant_rules(id,action,pattern,created_at) VALUES (?,?,?,?)
         ON CONFLICT(action,pattern) DO NOTHING`,
        [crypto.randomUUID(), action, pattern, new Date().toISOString()],
      )
      return this.db
        .query<AssistantPermissionRule, [string, string]>(
          `SELECT ${ruleFields} FROM assistant_rules WHERE action=? AND pattern=?`,
        )
        .get(action, pattern) as AssistantPermissionRule
    })
  }

  rules(): AssistantPermissionRule[] {
    return this.db
      .query<AssistantPermissionRule, []>(
        `SELECT ${ruleFields} FROM assistant_rules ORDER BY sequence`,
      )
      .all()
  }

  removeRule(id: string): void {
    if (!this.db.run('DELETE FROM assistant_rules WHERE id=?', [id]).changes)
      throw new ApiError('NOT_FOUND', 'Permission rule not found.')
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
        const message = decode(record)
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
