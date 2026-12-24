import type { Database } from 'bun:sqlite'
import { ApiError } from '../../api/error'
import type { TaskInvocation } from '../../api/execution'
import type { ToolCallDetails } from '../../api/tools'
import type { Evidence } from '../artifacts/evidence'

type Row = { record: string }

export interface ToolEvidence {
  workId: string
  revision: string
  log?: string
  reports: {
    artifactId: string
    paths: string[]
    excludes: string[]
    evidence: Evidence
  }[]
}

export class ToolStore {
  constructor(private readonly db: Database) {}

  private findInvocation(id: string): TaskInvocation | null {
    const row = this.db
      .query<Row, [string]>('SELECT record FROM task_invocations WHERE id = ?')
      .get(id)
    return row ? JSON.parse(row.record) : null
  }

  putInvocation(invocation: TaskInvocation): void {
    this.db
      .transaction(() => {
        const previous = this.findInvocation(invocation.id)
        if (previous && previous.stepRunId !== invocation.stepRunId)
          throw new ApiError(
            'CONFLICT',
            'Invocation belongs to another step run.',
          )
        // A status update from an earlier snapshot must retain later dispatches.
        const toolCallIds = [
          ...new Set([
            ...(previous?.toolCallIds ?? []),
            ...invocation.toolCallIds,
          ]),
        ]
        this.db.run(
          `INSERT INTO task_invocations (record) VALUES (?)
         ON CONFLICT(id) DO UPDATE SET record = excluded.record`,
          [JSON.stringify({ ...invocation, toolCallIds })],
        )
      })
      .immediate()
  }

  invocations(stepRunId: string): TaskInvocation[] {
    return this.db
      .query<Row, [string]>(
        `SELECT record FROM task_invocations WHERE step_run_id = ?
       ORDER BY started_at, sequence`,
      )
      .all(stepRunId)
      .map((row) => JSON.parse(row.record))
  }

  invocation(id: string): TaskInvocation {
    const invocation = this.findInvocation(id)
    if (!invocation)
      throw new ApiError('NOT_FOUND', 'Task invocation not found.')
    return invocation
  }

  putCall(call: ToolCallDetails): void {
    this.db
      .transaction(() => {
        const parent = this.invocation(call.taskInvocationId)
        if (call.retryOf !== null) {
          const original = this.call(call.retryOf)
          if (
            original.taskInvocationId !== parent.id ||
            original.id === call.id
          )
            throw new ApiError('CONFLICT', 'Invalid retry reference.')
        }
        const result = this.db.run(
          `INSERT INTO tool_calls (record) VALUES (?)
         ON CONFLICT(id) DO UPDATE SET record = excluded.record
         WHERE invocation_id = excluded.invocation_id
           AND json_extract(record, '$.retryOf') IS json_extract(excluded.record, '$.retryOf')`,
          [JSON.stringify(call)],
        )
        if (!result.changes)
          throw new ApiError(
            'CONFLICT',
            'Tool call ownership or retry reference changed.',
          )
        if (!parent.toolCallIds.includes(call.id)) {
          this.db.run(
            `UPDATE task_invocations SET record = json_insert(record, '$.toolCallIds[#]', ?)
           WHERE id = ?`,
            [call.id, parent.id],
          )
        }
      })
      .immediate()
  }

  finish(
    call: ToolCallDetails,
    invocation: TaskInvocation,
    evidence?: ToolEvidence,
  ) {
    if (
      call.taskInvocationId !== invocation.id ||
      !call.endedAt ||
      (evidence &&
        (call.status !== 'completed' || invocation.status !== 'completed'))
    )
      throw new ApiError('CONFLICT', 'Missing tool outcome.')
    this.db
      .transaction(() => {
        this.putCall(call)
        this.putInvocation(invocation)
        if (evidence)
          this.db.run(
            'INSERT INTO tool_evidence (call_id, record) VALUES (?, ?)',
            [call.id, JSON.stringify(evidence)],
          )
      })
      .immediate()
  }

  evidence(callId: string): ToolEvidence | undefined {
    const row = this.db
      .query<Row, [string]>(
        'SELECT record FROM tool_evidence WHERE call_id = ?',
      )
      .get(callId)
    return row ? JSON.parse(row.record) : undefined
  }

  unresolved(): ToolCallDetails[] {
    return this.db
      .query<Row, []>(
        "SELECT record FROM tool_calls WHERE json_extract(record, '$.endedAt') IS NULL AND json_extract(record, '$.status') = 'unresolved'",
      )
      .all()
      .map((row) => JSON.parse(row.record))
  }

  assertWritable(worktree: string) {
    const call = this.unresolved().find((c) => c.worktree === worktree)
    if (call)
      throw new ApiError(
        'BLOCKED',
        call.waitReason ||
          `Tool ${call.id} may still be writing to ${worktree}.`,
      )
  }

  live(): ToolCallDetails[] {
    return this.db
      .query<Row, []>(
        "SELECT record FROM tool_calls WHERE json_extract(record, '$.endedAt') IS NULL ORDER BY sequence DESC",
      )
      .all()
      .map((row) => JSON.parse(row.record))
  }

  call(id: string): ToolCallDetails {
    const row = this.db
      .query<Row, [string]>('SELECT record FROM tool_calls WHERE id = ?')
      .get(id)
    if (!row) throw new ApiError('NOT_FOUND', 'Tool call not found.')
    return JSON.parse(row.record)
  }

  visible(executionId?: string): ToolCallDetails[] {
    return this.db
      .query<Row, [string | null]>(
        "SELECT record FROM tool_calls WHERE json_extract(record, '$.endedAt') IS NULL OR (json_extract(record, '$.executionId') = ? AND json_extract(record, '$.actions[0]') = 'retry') ORDER BY sequence DESC",
      )
      .all(executionId ?? null)
      .map((row) => JSON.parse(row.record))
  }

  calls(): ToolCallDetails[] {
    return this.db
      .query<Row, []>(
        'SELECT record FROM tool_calls ORDER BY started_at DESC, sequence DESC',
      )
      .all()
      .map((row) => JSON.parse(row.record))
  }

  decide(source: string, revision: string, trusted: boolean): void {
    this.db.run(
      `INSERT INTO source_trust (source,revision,trusted) VALUES (?,?,?)
       ON CONFLICT(source,revision) DO UPDATE SET trusted = excluded.trusted`,
      [source, revision, trusted ? 1 : 0],
    )
  }

  trusted(source: string, revision: string): boolean {
    return (
      this.db
        .query<{ trusted: number }, [string, string]>(
          'SELECT trusted FROM source_trust WHERE source = ? AND revision = ?',
        )
        .get(source, revision)?.trusted === 1
    )
  }
}
