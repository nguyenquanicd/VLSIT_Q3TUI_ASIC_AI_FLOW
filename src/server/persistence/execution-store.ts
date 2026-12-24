import type { Database } from 'bun:sqlite'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type {
  Activity,
  ExecuteResult,
  ExecutionPreview,
  ExecutionState,
  ExecutionSummary,
  StepRun,
} from '../../api/execution'
import type { ResultRef } from '../../api/review'
import type { FieldPath, SettingField } from '../../api/settings'
import type { Ticket } from '../../api/tickets'
import type { DefinitionDocument, ResolvedFlow } from '../../api/workflow'
import type { Source } from '../runtime/tools/source'
import type { AnswerApplication } from './ticket-store'

export interface ExtensionOperation {
  key: string
  method: string
  invocationId?: string
  taskId?: string
  pending?: { ticketId: string; questionId: string }
  done?: boolean
  result?: unknown
}
export interface ExtensionCheckpoint {
  revision: string
  operations: ExtensionOperation[]
  saved?: { position: number }
}

export type ExecutionRecord = {
  forks?: Record<
    string,
    {
      result: ResultRef
      workId: string
      base: string
      revision: string
      children: Record<
        string,
        {
          runId: string
          workId: string
          prepared?: true
          settled?: true
        } | null
      >
      merged?: true
    }
  >
  comparisons?: Record<
    string,
    { base: string; revision: string; commit: string }
  >
  generated?: Record<string, Record<string, string>>
  /** Shared by the repair, its verifier and earlier attempts in this checkout. */
  cleanup?: Record<
    string,
    { status: 'pending' | 'blocked' | 'done'; reason?: string }
  >
  extensions?: Record<string, ExtensionCheckpoint>
  state: ExecutionState
  flow: ResolvedFlow
  target: { branch: string; commit: string }
  preview: ExecutionPreview
  /** Confirmed reusable parents omitted from executable rows in a scoped plan. */
  reusedPrerequisites?: Record<string, string>
  toolFields?: SettingField[]
  /** Expected entry files by step, and observed revisions by run. */
  toolResources?: Record<string, Source[]>
  toolEvidence?: Record<string, Source[]>
  trustBlocks?: Record<string, { source: string; revision: string }>
  settingsHash: string
  definitionsHash: string
  settings?: [string, { path: FieldPath; value: unknown }][]
  documents?: DefinitionDocument[]
  repairs?: Record<
    string,
    {
      ticketId: string
      proposal?: Ticket['proposal']
      liveReporter?: boolean
      applications?: AnswerApplication[]
      original: ResultRef
      stopped: string[]
      kept: string[]
      verifier?: string
    }
  >
  outputPaths?: Record<string, string[]>
  manualCommits?: Record<string, string>
  inputs?: Record<string, Record<string, string>>
  ticketPasses?: { id: string; stepId: string; workId: string }[]
  capacity: number
  runs: StepRun[]
  activities: Activity[]
  version: number
}

export function unpublishedParent(record: ExecutionRecord, runId: string) {
  return Object.values(record.forks ?? {}).find(
    (fork) =>
      !fork.merged &&
      Object.values(fork.children).some((child) => child?.runId === runId),
  )
}

export function forkReadyToPublish(
  record: ExecutionRecord,
  fork: NonNullable<ExecutionRecord['forks']>[string],
) {
  const children = Object.values(fork.children).map((child) => ({
    child,
    run: record.runs.find((run) => child?.runId === run.id),
  }))
  const terminal = (status: string) =>
    ['blocked', 'failed', 'skipped', 'completed'].includes(status)
  return (
    children.every(
      ({ child, run }) => run && (child?.prepared || terminal(run.status)),
    ) && children.some(({ child }) => child?.settled)
  )
}

function flowKey({ source, id }: FlowKey) {
  return JSON.stringify([
    source.kind,
    source.kind === 'site' ? source.siteId : null,
    id,
  ])
}

type Row = { record: string }

export class ExecutionStore {
  constructor(private readonly db: Database) {}

  latest(): ExecutionRecord | null {
    const row = this.db
      .query<Row, []>(
        'SELECT record FROM executions ORDER BY sequence DESC LIMIT 1',
      )
      .get()
    return row ? JSON.parse(row.record) : null
  }

  get(id: string): ExecutionRecord {
    const row = this.db
      .query<Row, [string]>('SELECT record FROM executions WHERE id = ?')
      .get(id)
    if (!row) throw new ApiError('NOT_FOUND', 'Execution not found.')
    return JSON.parse(row.record)
  }

  run(id: string): StepRun {
    const row = this.db
      .query<Row, [string]>(
        `SELECT run.value AS record FROM executions AS e, json_each(e.record, '$.runs') AS run
       WHERE json_extract(run.value, '$.id') = ? ORDER BY e.sequence DESC LIMIT 1`,
      )
      .get(id)
    if (!row) throw new ApiError('NOT_FOUND', 'Step run not found.')
    return JSON.parse(row.record)
  }

  deferred(flow: FlowKey) {
    return this.db
      .query<{ revision: string }, [string]>(
        'SELECT revision FROM deferred_updates WHERE flow_key = ?',
      )
      .get(flowKey(flow))?.revision
  }

  defer(flow: FlowKey, revision: string) {
    this.db.run(
      'INSERT OR REPLACE INTO deferred_updates (flow_key, revision) VALUES (?, ?)',
      [flowKey(flow), revision],
    )
  }

  *history(flow: FlowKey): Generator<ExecutionRecord> {
    const rows = this.db.query<Row, [string]>(
      'SELECT record FROM executions WHERE flow_key = ? ORDER BY sequence DESC',
    )
    for (const row of rows.iterate(flowKey(flow))) yield JSON.parse(row.record)
  }

  // A publication can survive a crash before cleanup was first scheduled.
  // Discover it from the latest durable result, including historical executions.
  cleanupCandidates() {
    return this.db
      .query<{ executionId: string; workId: string }, []>(
        `SELECT DISTINCT e.id AS executionId, r.value ->> '$.workId' AS workId
       FROM executions e, json_each(e.record, '$.runs') r
       WHERE NOT EXISTS (
         SELECT 1 FROM json_each(e.record, '$.cleanup') c
         WHERE c.key = (r.value ->> '$.workId') AND c.value ->> '$.status' = 'done'
       ) AND (SELECT s.record ->> '$.commit' FROM step_results s
              WHERE s.step_run_id = (r.value ->> '$.id')
              ORDER BY s.sequence DESC LIMIT 1) IS NOT NULL`,
      )
      .all()
  }

  workOwners(workId: string): ExecutionRecord[] {
    return this.db
      .query<Row, [string]>(
        `SELECT record FROM executions e WHERE EXISTS (
         SELECT 1 FROM json_each(e.record, '$.runs') r WHERE r.value ->> '$.workId' = ?
       )`,
      )
      .all(workId)
      .map((row) => JSON.parse(row.record))
  }

  cleanupWarnings(flow: FlowKey) {
    return this.db
      .query<{ executionId: string; workId: string; reason: string }, [string]>(
        `SELECT e.id AS executionId, c.key AS workId, c.value ->> '$.reason' AS reason
       FROM executions e, json_each(e.record, '$.cleanup') c
       WHERE e.flow_key = ? AND c.value ->> '$.status' = 'blocked'`,
      )
      .all(flowKey(flow))
  }

  list(flow: FlowKey): ExecutionSummary[] {
    return this.db
      .query<Row, [string]>(
        `SELECT json_extract(record, '$.state.execution') AS record
       FROM executions WHERE flow_key = ? ORDER BY sequence DESC`,
      )
      .all(flowKey(flow))
      .map((row) => JSON.parse(row.record))
  }

  start(record: ExecutionRecord): ExecuteResult {
    const result = this.db
      .transaction((): ExecuteResult => {
        const current = this.latest()
        if (current) {
          const { id, status } = current.state.execution
          if (
            status === 'running' ||
            status === 'waiting' ||
            status === 'blocked'
          )
            return { outcome: 'already_running', executionId: id, status }
          if (status === 'paused' || status === 'stale') {
            current.state.execution = {
              ...current.state.execution,
              status: 'superseded',
              finishedAt: record.state.execution.startedAt,
            }
            this.save(current)
          }
        }
        const { id, flow } = record.state.execution
        const inserted = this.db.run(
          'INSERT INTO executions (flow_key, record) VALUES (?, ?) ON CONFLICT(id) DO NOTHING',
          [
            flowKey(flow),
            JSON.stringify({ ...record, version: record.version + 1 }),
          ],
        )
        if (!inserted.changes)
          throw new ApiError('CONFLICT', 'Execution ID already exists.')
        return { outcome: 'started', executionId: id }
      })
      .immediate()
    if (result.outcome === 'started') record.version++
    return result
  }

  save(record: ExecutionRecord): void {
    const { id, flow, status } = record.state.execution
    // Historical checkpoints may receive evidence, but cannot reclaim the slot.
    const updated = this.db.run(
      `UPDATE executions SET record = ?
       WHERE id = ? AND version = ? AND flow_key = ?
       AND (status = ? OR status IN ('running', 'waiting', 'blocked', 'paused', 'stale'))`,
      [
        JSON.stringify({ ...record, version: record.version + 1 }),
        id,
        record.version,
        flowKey(flow),
        status,
      ],
    )
    if (!updated.changes) throw new ApiError('CONFLICT', 'Execution changed.')
    record.version++
  }
}
