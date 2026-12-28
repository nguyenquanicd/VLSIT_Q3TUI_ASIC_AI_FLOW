import type { Database } from 'bun:sqlite'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type {
  Activity,
  ExecuteResult,
  ExecutionPreview,
  ExecutionSelection,
  ExecutionState,
  ExecutionSummary,
  StepRun,
} from '../../api/execution'
import type { Approval, ResultRef } from '../../api/review'
import type { FieldPath, SettingField } from '../../api/settings'
import type { FeedbackDecision, Ticket } from '../../api/tickets'
import type {
  DefinitionDocument,
  ResolvedFlow,
  StepInstanceId,
} from '../../api/workflow'
import type { SelectiveEvidence } from '../engine/selective-plan'
import type { Source } from '../runtime/tools/source'
import type { ProjectState } from './project-state'
import { type AnswerApplication, repairTicket } from './ticket-store'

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

export type WorkEntry = {
  ref: ResultRef
  head: string
  approval: Approval
  /** A live reporter retains its original invocation HEAD after handback. */
  parent?: string
}
export type WorkChain = {
  base: string
  head: string
  steps: StepInstanceId[]
  entries: WorkEntry[]
  published?: true
}

export type ExecutionRecord = {
  /** Accepted returns keyed by the ordered source and target IDs. */
  branchLoops?: Record<string, number>
  /** Approved result decisions consumed by the scheduler, keyed by run ID. */
  branchApplied?: Record<
    string,
    'taken' | 'ended' | 'failed' | 'blocked' | 'refreshed'
  >
  /** Approved return evidence stays pinned while another return or policy holds it. */
  branchPending?: Record<
    string,
    {
      source?: ResultRef
      feedback: BranchFeedback[]
      checked?: BranchCheckedContext
    }
  >
  /** Record which target visit was current when the checking run was reserved. */
  branchVisits?: Record<string, Partial<Record<StepInstanceId, string | null>>>
  /** A selected return is not attached until a replacement run is reserved. */
  branchFeedback?: Partial<Record<StepInstanceId, BranchFeedback[]>>
  /** Return assignment before reservation; only compatible checked work may join. */
  branchQueued?: Partial<Record<StepInstanceId, BranchQueuedReturn | string>>
  /** Accepted return entries survive reservation for the current traversal. */
  branchEntries?: Partial<Record<StepInstanceId, string>>
  /** Earlier choices which bypassed a newly entered portion of this traversal. */
  branchBypasses?: Record<string, true>
  branchInputs?: Record<string, BranchFeedback[]>
  /** Keep-running policy defers reset without changing the active run. */
  branchResets?: Partial<Record<StepInstanceId, string>>
  workChains?: Record<string, WorkChain>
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
  /** Exact artifact fingerprints or publication dependencies accepted on submit. */
  selectiveEvidence?: SelectiveEvidence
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
      /** Accepted STEP this same-work handback may supersede, not rewrite. */
      acceptedProducer?: ResultRef
      feedbackPrefix?: { successor: StepInstanceId; decision: FeedbackDecision }
      intervention?: { questionId: string; answerId: string; commit?: string }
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

export type BranchFeedback = { source: ResultRef; artifactId: string }
export type BranchCheckedContext = {
  base: string
  targetVisit: string | null
  inputs: Record<string, string>
}
export type BranchQueuedReturn = {
  checked?: BranchCheckedContext
  feedback: Partial<Record<StepInstanceId, BranchFeedback[]>>
}

export function unpublishedParent(record: ExecutionRecord, runId: string) {
  return Object.values(record.forks ?? {}).find(
    (fork) =>
      !fork.merged &&
      Object.values(fork.children).some((child) => child?.runId === runId),
  )
}

// A reported handback can outlive the receiving STEP's active turn. The
// persisted ticket, result and verification must still describe that same work.
export function handbackEvidence(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
) {
  const entry = record.repairs?.[run.id]
  const proposal = entry?.proposal
  const reporter = record.runs.find(
    (row) => row.id === entry?.original.stepRunId,
  )
  const verifier = record.runs.find((row) => row.id === entry?.verifier)
  if (
    !entry ||
    proposal?.runId !== run.id ||
    proposal.recipient !== run.stepId ||
    !reporter ||
    !verifier ||
    verifier.stepId !== reporter.stepId ||
    run.executionId !== record.state.execution.id ||
    [reporter, verifier].some(
      (row) =>
        row.executionId !== run.executionId ||
        row.workId !== run.workId ||
        row.worktree !== run.worktree,
    ) ||
    verifier.revision !== run.revision ||
    (!entry.intervention?.commit && reporter.revision !== run.revision) ||
    record.state.steps[reporter.stepId]?.currentRunId !== verifier.id
  )
    return

  try {
    const thread = state.tickets.get(entry.ticketId)
    const ticket = repairTicket(thread)
    const resolution = thread.resolutions.at(-1)
    const verification = resolution?.verification
    const origin = record.runs.find((r) => r.id === ticket.context.stepRunId)
    const intervention = entry.intervention
    if (intervention) {
      const question = thread.questions.find(
        (question) => question.id === intervention.questionId,
      )
      const answer = question?.answer
      const previous = thread.resolutions.at(-2)?.verification
      if (
        !origin ||
        origin.stepId !== reporter.stepId ||
        origin.workId !== run.workId ||
        origin.worktree !== run.worktree ||
        question?.status !== 'answered' ||
        question.context.stepRunId !== reporter.id ||
        question.context.workId !== run.workId ||
        answer?.id !== intervention.answerId ||
        answer.author.type !== 'user' ||
        answer.authorization ||
        answer.intervention?.kind !== 'verify' ||
        answer.intervention.commit?.toLowerCase() !== intervention.commit ||
        (intervention.commit !== undefined &&
          intervention.commit !== run.revision) ||
        !answer.targets.some(
          (target) =>
            target.questionId === question.id &&
            target.workId === run.workId &&
            target.revision === question.context.revision,
        ) ||
        previous?.outcome !== 'failed' ||
        previous.context.stepRunId !== reporter.id ||
        previous.context.revision !== entry.original.revision
      )
        return
    }
    const data = state.results.get(run.id)
    const output = data.result.outputs.find(
      (item) => item.artifactId === proposal.artifactId,
    )
    const recorded = ticket.proposal
    if (
      ticket.executionId !== run.executionId ||
      flowKey(ticket.flow) !== flowKey(record.flow.key) ||
      ticket.requester.type !== 'step' ||
      ticket.requester.stepId !== reporter.stepId ||
      ticket.recipient.type !== 'step' ||
      ticket.recipient.stepId !== run.stepId ||
      ticket.context.stepRunId !== (intervention ? origin?.id : reporter.id) ||
      ticket.context.workId !== run.workId ||
      ticket.context.revision !==
        (intervention ? origin?.revision : reporter.revision) ||
      recorded?.runId !== run.id ||
      recorded.recipient !== run.stepId ||
      recorded.artifactId !== proposal.artifactId ||
      recorded.revision !== proposal.revision ||
      recorded.mode !== proposal.mode ||
      recorded.reason !== proposal.reason ||
      recorded.change !== proposal.change ||
      resolution?.ticketId !== ticket.id ||
      resolution.repair?.handback !== true ||
      resolution.repair.assignedTo !== run.stepId ||
      resolution.repair.artifactId !== proposal.artifactId ||
      resolution.repair.context.stepRunId !== reporter.id ||
      resolution.repair.context.workId !== run.workId ||
      resolution.repair.context.revision !== reporter.revision ||
      !verification ||
      verification.context.workId !== run.workId ||
      data.executionId !== run.executionId ||
      data.workId !== run.workId ||
      flowKey(data.flow) !== flowKey(record.flow.key) ||
      data.result.stepId !== run.stepId ||
      data.result.ref.stepRunId !== run.id ||
      !data.approvable ||
      data.result.repairStarted ||
      !output ||
      output.revision === proposal.revision ||
      !verification.evidence.some(
        (item) =>
          item.kind === 'result' &&
          item.id === run.id &&
          item.revision === data.result.ref.revision,
      ) ||
      !verification.evidence.some(
        (item) =>
          item.kind === 'artifact' &&
          item.id === proposal.artifactId &&
          item.revision === output.revision,
      )
    )
      return

    if (
      ticket.status === 'resolved' &&
      verification.outcome === 'pending' &&
      verification.context.stepRunId === run.id &&
      verification.context.revision === data.result.ref.revision
    )
      return 'reported'
    if (
      ticket.status !== 'done' ||
      verification.outcome !== 'passed' ||
      verification.context.stepRunId !== verifier.id
    )
      return
    const proof = state.results.get(verifier.id)
    if (
      proof.executionId === run.executionId &&
      proof.workId === run.workId &&
      flowKey(proof.flow) === flowKey(record.flow.key) &&
      proof.result.stepId === verifier.stepId &&
      proof.result.ref.stepRunId === verifier.id &&
      proof.result.ref.revision === verification.context.revision &&
      proof.approvable &&
      !proof.result.repairStarted &&
      proof.inputs[proposal.artifactId] === output.revision &&
      verification.evidence.some(
        (item) =>
          item.kind === 'result' &&
          item.id === verifier.id &&
          item.revision === proof.result.ref.revision,
      )
    )
      return 'verified'
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) throw error
  }
}

export function detachedRepairReview(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
) {
  return detachedRepair(state, record, run) === 'verified'
}

export function detachedRepair(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
) {
  if (
    run.status === 'waiting' &&
    run.freshness !== 'stale' &&
    record.state.steps[run.stepId]?.currentRunId !== run.id
  )
    return handbackEvidence(state, record, run)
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

  selection(flow: FlowKey): ExecutionSelection | null {
    const row = this.db
      .query<{ step_ids: string }, [string]>(
        'SELECT step_ids FROM execution_selections WHERE flow_key = ?',
      )
      .get(flowKey(flow))
    return row ? { flow, stepIds: JSON.parse(row.step_ids) } : null
  }

  saveSelection({ flow, stepIds }: ExecutionSelection) {
    this.db.run(
      `INSERT INTO execution_selections (flow_key, step_ids) VALUES (?, ?)
       ON CONFLICT(flow_key) DO UPDATE SET step_ids = excluded.step_ids`,
      [flowKey(flow), JSON.stringify(stepIds)],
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
