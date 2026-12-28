import type { Database } from 'bun:sqlite'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type {
  Approval,
  CheckResult,
  ResultRef,
  ReviewItem,
  ReviewItemRef,
  StepResult,
} from '../../api/review'
import type { Evidence } from '../artifacts/evidence'
import type { ApprovalParty } from './integration-store'

export type ResultBranchFeedback = { source: ResultRef; artifactId: string }

export interface StoredResult {
  generated?: Record<string, string>
  result: StepResult
  /** Captured sources pinned by this branch decision, not public review data. */
  branchFeedback?: ResultBranchFeedback[]
  items: ReviewItem[]
  checks: CheckResult[]
  evidence: Evidence[]
  inputs: Record<string, string>
  flow: FlowKey
  workId: string
  executionId: string
  approvable: boolean
  mergeState?: 'pending' | 'merged' | 'withdrawn'
  commit?: string
  deleted?: string[]
  manual?: boolean
}

type Row = { record: string }
type ItemKey = Pick<ReviewItem, 'artifactId' | 'itemId'>

function stored(row: Row): StoredResult {
  const data: StoredResult = JSON.parse(row.record)
  // Before reservations, approval and publication were recorded together.
  if (data.commit !== undefined) data.mergeState = 'merged'
  return data
}

function withdraw(data: StoredResult) {
  data.result.approval = null
  data.mergeState = 'withdrawn'
}

function itemKey(item: ItemKey) {
  return JSON.stringify([item.artifactId, item.itemId])
}

function flowKey({ source, id }: FlowKey) {
  return JSON.stringify([
    source.kind,
    source.kind === 'site' ? source.siteId : null,
    id,
  ])
}

function identity(data: StoredResult, item: ReviewItem) {
  return JSON.stringify([
    flowKey(data.flow),
    data.result.stepId,
    item.artifactId,
    item.itemId,
    item.itemRevision,
  ])
}

function reviewable(data: StoredResult) {
  return (
    data.approvable &&
    !data.result.repairStarted &&
    data.checks.every(
      (check) => check.status === 'passed' || check.status === 'warning',
    )
  )
}

function eligible(data: StoredResult) {
  const { result } = data
  return (
    reviewable(data) &&
    !result.blockingTickets.length &&
    (result.gate !== 'manual' || result.review.remaining === 0)
  )
}

function approvalScope(data: StoredResult) {
  return JSON.stringify([
    data.executionId,
    data.workId,
    data.result.gate,
    data.inputs,
    data.result.outputs,
    data.deleted,
    data.checks,
    data.evidence,
    data.items.map((item) => [item.artifactId, item.itemId, item.itemRevision]),
    ...(data.branchFeedback ? [data.branchFeedback] : []),
  ])
}

function summarize(data: StoredResult) {
  const { result, items } = data
  const groups = new Map<string, StepResult['review']['byArtifact'][number]>()
  let remaining = 0
  for (const { artifactId, confirmedAt } of items) {
    const group = groups.get(artifactId) ?? {
      artifactId,
      total: 0,
      remaining: 0,
    }
    group.total++
    if (confirmedAt === null) {
      group.remaining++
      remaining++
    }
    groups.set(artifactId, group)
  }
  result.review = {
    total: items.length,
    remaining,
    byArtifact: [...groups.values()],
  }
  result.canApprove = !result.approval && eligible(data)
}

export class ResultStore {
  constructor(private readonly db: Database) {}

  private latest(stepRunId: string): StoredResult | null {
    const row = this.db
      .query<Row, [string]>(
        'SELECT record FROM step_results WHERE step_run_id = ? ORDER BY sequence DESC LIMIT 1',
      )
      .get(stepRunId)
    return row ? stored(row) : null
  }

  get(stepRunId: string, revision?: string): StoredResult {
    if (revision !== undefined) {
      const row = this.db
        .query<Row, [string, string]>(
          'SELECT record FROM step_results WHERE step_run_id = ? AND revision = ?',
        )
        .get(stepRunId, revision)
      if (row) return stored(row)
    }
    const current = this.latest(stepRunId)
    if (!current) throw new ApiError('NOT_FOUND', 'Step result not found.')
    if (revision !== undefined)
      throw new ApiError('CONFLICT', 'Result changed.', {
        target: { kind: 'result', id: stepRunId, revision },
        currentRevision: current.result.ref.revision,
      })
    return current
  }

  all(flow: FlowKey): StoredResult[] {
    return this.db
      .query<Row, [string]>(
        'SELECT record FROM step_results WHERE flow_key = ? ORDER BY sequence DESC',
      )
      .all(flowKey(flow))
      .map(stored)
  }

  pendingApprovals(): StoredResult[] {
    return this.db
      .query<Row, []>(
        `SELECT record FROM step_results AS candidate
         WHERE json_extract(record, '$.mergeState') = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM step_results AS newer
             WHERE newer.step_run_id = candidate.step_run_id
               AND newer.sequence > candidate.sequence
           )
         ORDER BY sequence`,
      )
      .all()
      .map(stored)
  }

  private write(data: StoredResult) {
    summarize(data)
    const { stepRunId, revision } = data.result.ref
    this.db.run(
      `INSERT INTO step_results(flow_key,step_run_id,revision,record) VALUES (?,?,?,?)
       ON CONFLICT(step_run_id,revision) DO UPDATE SET record=excluded.record`,
      [flowKey(data.flow), stepRunId, revision, JSON.stringify(data)],
    )
  }

  private restoreLinks(next: StoredResult, previous: StoredResult) {
    const { stepRunId, revision } = next.result.ref
    const blockers = new Set(next.result.blockingTickets)
    const links = this.db
      .query<{ ticket_id: string; blocking: number }, [string, string]>(
        'SELECT ticket_id, blocking FROM result_ticket_links WHERE step_run_id = ? AND revision = ?',
      )
      .all(stepRunId, revision)
    for (const link of links) {
      if (link.blocking) blockers.add(link.ticket_id)
      else blockers.delete(link.ticket_id)
    }
    next.result.blockingTickets = [...blockers]
    next.result.repairStarted ||= previous.result.repairStarted
    if (previous.result.originalResult)
      next.result.originalResult = previous.result.originalResult
    const linked = new Map(
      previous.items
        .filter((item) => item.tickets.length)
        .map((item) => [itemKey(item), item.tickets]),
    )
    for (const item of next.items) {
      const key = itemKey(item)
      const tickets = linked.get(key)
      if (!tickets) continue
      item.tickets = [...new Set([...tickets, ...item.tickets])]
      linked.delete(key)
    }
    if (linked.size)
      throw new ApiError(
        'CONFLICT',
        'Cannot remove linked items from the same result revision.',
      )
  }

  put(data: StoredResult): void {
    this.db
      .transaction(() => {
        const next = structuredClone({
          ...data,
          evidence: data.evidence.map(({ revision, hashes, files }) => ({
            revision,
            hashes,
            files: files.map(({ path, size, binary }) => ({
              path,
              size,
              binary,
            })),
          })),
        })
        const { stepRunId, revision } = next.result.ref
        // Approval and the integration commit belong to this exact revision.
        next.result.approval = null
        delete next.mergeState
        delete next.commit
        const previous = this.latest(stepRunId)
        if (previous) {
          if (
            flowKey(previous.flow) !== flowKey(next.flow) ||
            previous.result.stepId !== next.result.stepId
          )
            throw new ApiError('CONFLICT', 'Step run identity changed.')
          if (previous.result.ref.revision === revision) {
            this.restoreLinks(next, previous)
            next.result.approval = previous.result.approval
            if (previous.mergeState) next.mergeState = previous.mergeState
            if (previous.commit !== undefined) next.commit = previous.commit
            if (
              previous.mergeState === 'pending' &&
              (!reviewable(next) ||
                approvalScope(next) !== approvalScope(previous))
            )
              withdraw(next)
          } else if (
            this.db
              .query(
                'SELECT 1 FROM step_results WHERE step_run_id=? AND revision=?',
              )
              .get(stepRunId, revision)
          ) {
            throw new ApiError(
              'CONFLICT',
              'Cannot replace a historical result.',
            )
          } else if (previous.mergeState === 'pending') {
            withdraw(previous)
            this.write(previous)
          }
        }
        const confirmed = this.db.query<{ confirmed_at: string }, [string]>(
          'SELECT confirmed_at FROM item_confirmations WHERE identity=?',
        )
        const seen = new Set<string>()
        for (const item of next.items) {
          const key = itemKey(item)
          if (seen.has(key))
            throw new ApiError('VALIDATION_ERROR', 'Duplicate review item.')
          seen.add(key)
          item.result = next.result.ref
          item.confirmedAt =
            confirmed.get(identity(next, item))?.confirmed_at ?? null
        }
        this.write(next)
      })
      .immediate()
  }

  // Feedback and repair history can target an earlier, failed or approved revision.
  private updateHistory(ref: ResultRef, update: (data: StoredResult) => void) {
    this.db
      .transaction(() => {
        const data = this.get(ref.stepRunId, ref.revision)
        update(data)
        this.write(data)
      })
      .immediate()
  }

  link(
    ref: ResultRef,
    ticketId: string,
    blocking: boolean,
    item?: ItemKey,
  ): void {
    this.updateHistory(ref, (data) => {
      if (item) {
        const target = data.items.find(
          (row) =>
            row.artifactId === item.artifactId && row.itemId === item.itemId,
        )
        if (!target) throw new ApiError('CONFLICT', 'Review item changed.')
        if (!target.tickets.includes(ticketId)) target.tickets.push(ticketId)
      }
      const blockers = new Set(data.result.blockingTickets)
      if (blocking) blockers.add(ticketId)
      else blockers.delete(ticketId)
      data.result.blockingTickets = [...blockers]
      this.db.run(
        `INSERT INTO result_ticket_links(step_run_id, revision, ticket_id, blocking)
         VALUES (?, ?, ?, ?) ON CONFLICT(step_run_id, revision, ticket_id)
         DO UPDATE SET blocking = excluded.blocking`,
        [ref.stepRunId, ref.revision, ticketId, blocking ? 1 : 0],
      )
    })
  }

  startRepair(ref: ResultRef): void {
    this.updateHistory(ref, (data) => {
      if (data.mergeState === 'pending') withdraw(data)
      data.result.repairStarted = true
    })
  }

  original(ref: ResultRef, original: ResultRef): void {
    this.updateHistory(ref, (data) => {
      const source = this.get(original.stepRunId, original.revision)
      const prior = data.result.originalResult
      if (
        flowKey(source.flow) !== flowKey(data.flow) ||
        (ref.stepRunId === original.stepRunId &&
          ref.revision === original.revision) ||
        (prior &&
          (prior.stepRunId !== original.stepRunId ||
            prior.revision !== original.revision))
      )
        throw new ApiError('CONFLICT', 'Invalid original result reference.')
      data.result.originalResult = source.result.ref
    })
  }

  private currentRevision(ref: ResultRef) {
    const data = this.get(ref.stepRunId)
    if (data.result.ref.revision !== ref.revision)
      throw new ApiError('CONFLICT', 'Result changed.', {
        target: { kind: 'result', id: ref.stepRunId, revision: ref.revision },
        currentRevision: data.result.ref.revision,
      })
    return data
  }

  private current(ref: ResultRef) {
    const data = this.currentRevision(ref)
    if (!reviewable(data) || data.result.approval)
      throw new ApiError('BLOCKED', 'Result is not available for review.')
    return data
  }

  private confirm(data: StoredResult, item: ReviewItem, now: string) {
    if (item.confirmedAt !== null) return
    const { stepRunId, revision } = data.result.ref
    this.db.run(
      `INSERT INTO item_confirmations(identity,confirmed_at,actor,step_run_id,revision)
       VALUES (?,?,'user',?,?) ON CONFLICT(identity) DO UPDATE SET
       confirmed_at=excluded.confirmed_at,step_run_id=excluded.step_run_id,revision=excluded.revision`,
      [identity(data, item), now, stepRunId, revision],
    )
    item.confirmedAt = now
  }

  confirmItem(ref: ReviewItemRef): ReviewItem {
    return this.db
      .transaction(() => {
        const data = this.current(ref.result)
        const item = data.items.find(
          (i) => i.artifactId === ref.artifactId && i.itemId === ref.itemId,
        )
        if (!item || item.itemRevision !== ref.itemRevision)
          throw new ApiError('CONFLICT', 'Review item changed.', {
            target: {
              kind: 'review_item',
              id: ref.itemId,
              revision: ref.itemRevision,
            },
            currentRevision: item?.itemRevision,
          })
        this.confirm(data, item, new Date().toISOString())
        this.write(data)
        return item
      })
      .immediate()
  }

  confirmAll(ref: ResultRef): StepResult {
    return this.db
      .transaction(() => {
        const data = this.current(ref)
        const now = new Date().toISOString()
        for (const item of data.items) this.confirm(data, item, now)
        this.write(data)
        return data.result
      })
      .immediate()
  }

  reserveApproval(ref: ResultRef, party: ApprovalParty): Approval {
    return this.recordApproval(ref, party)
  }

  pendingAcceptance(ref: ResultRef, approval: Approval): StoredResult {
    const data = this.currentRevision(ref)
    if (
      data.mergeState !== 'pending' ||
      !eligible(data) ||
      JSON.stringify(data.result.approval) !== JSON.stringify(approval)
    )
      throw new ApiError('CONFLICT', 'Local approval evidence changed.')
    return data
  }

  withdrawApproval(ref: ResultRef): void {
    this.db
      .transaction(() => {
        const data = this.currentRevision(ref)
        if (data.mergeState === 'withdrawn') return
        if (data.mergeState !== 'pending')
          throw new ApiError('BLOCKED', 'No pending approval to withdraw.')
        withdraw(data)
        this.write(data)
      })
      .immediate()
  }

  approve(
    ref: ResultRef,
    commit: string,
    party: ApprovalParty = { actor: 'user', authorization: null },
  ): Approval {
    return this.recordApproval(ref, party, commit)
  }

  private recordApproval(
    ref: ResultRef,
    party: ApprovalParty,
    commit?: string,
  ): Approval {
    return this.db
      .transaction(() => {
        const data = this.currentRevision(ref)
        const result = data.result
        const previous = result.approval
        if (previous && data.mergeState !== 'pending')
          throw new ApiError('BLOCKED', 'Result is already approved.')
        if (
          previous &&
          (previous.actor !== party.actor ||
            previous.authorization?.kind !== party.authorization?.kind ||
            previous.authorization?.id !== party.authorization?.id ||
            previous.authorization?.revision !== party.authorization?.revision)
        )
          throw new ApiError(
            'CONFLICT',
            'The pending approval belongs to a different decision.',
          )
        if (!eligible(data))
          throw new ApiError(
            'BLOCKED',
            'Review incomplete or blocking tickets remain.',
          )
        result.approval = previous ?? {
          ...party,
          result: result.ref,
          approvedAt: new Date().toISOString(),
          evidence: [
            ...result.outputs.map((output) => ({
              kind: 'artifact',
              id: output.artifactId,
              revision: output.revision,
            })),
            ...data.checks.flatMap((check) => check.evidence),
          ],
        }
        data.mergeState = commit === undefined ? 'pending' : 'merged'
        if (commit !== undefined) data.commit = commit
        this.write(data)
        return result.approval
      })
      .immediate()
  }
}
