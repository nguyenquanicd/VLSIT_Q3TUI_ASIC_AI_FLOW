import type { StepRun } from '../../api/execution'
import type { ResultRef } from '../../api/review'
import type { BranchReturnPolicy } from '../../api/settings'
import type { StepInstanceId } from '../../api/workflow'
import type {
  BranchCheckedContext,
  BranchFeedback,
  BranchQueuedReturn,
  ExecutionRecord,
} from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { branchGraph, skipBranches } from './branch-routing'
import { branchAnswer, hasBranchTicket, isBranchTicket } from './branch-ticket'
import { admittedStep } from './selective-plan'

type ActiveWork = { stepId: string; key?: string; safeToStop: boolean }

const setting = (record: ExecutionRecord, field: string) =>
  record.settings?.find(
    ([key]) => key === JSON.stringify(['execution', field]),
  )?.[1].value

function loopLimit(record: ExecutionRecord) {
  const limit = setting(record, 'max_flow_loops')
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0
    ? limit
    : 5
}

function returnPolicy(record: ExecutionRecord): BranchReturnPolicy {
  const policy = setting(record, 'branch_return_policy')
  return policy === 'stop' || policy === 'wait' || policy === 'ask'
    ? policy
    : 'keep_running'
}

function reset(record: ExecutionRecord, id: StepInstanceId) {
  const step = record.state.steps[id]
  if (!step) return
  step.freshness = step.currentRunId ? 'stale' : 'missing'
  step.currentRunId = null
  step.reused = false
  step.status = 'pending'
  delete step.reason
  if (record.branchResets) delete record.branchResets[id]
  if (record.ticketPasses)
    record.ticketPasses = record.ticketPasses.filter(
      ({ stepId }) => stepId !== id,
    )
}

function stopRun(record: ExecutionRecord, id: StepInstanceId) {
  const run = record.runs.find(
    ({ id: runId }) => runId === record.state.steps[id]?.currentRunId,
  )
  if (
    run &&
    (run.status === 'running' ||
      run.status === 'waiting' ||
      run.status === 'paused' ||
      run.status === 'pending')
  ) {
    run.status = 'skipped'
    run.finishedAt = new Date().toISOString()
  }
}

function closeSupersededBranchTickets(
  project: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  ref: ResultRef | undefined,
) {
  if (!ref) return
  for (const thread of project.tickets.all(record.flow.key)) {
    const { ticket, questions } = thread
    if (
      !isBranchTicket(ticket) ||
      ticket.status === 'done' ||
      ticket.executionId !== run.executionId ||
      ticket.context.stepRunId !== run.id ||
      ticket.context.workId !== run.workId ||
      ticket.context.revision !== ref.revision
    )
      continue
    for (const question of questions)
      if (question.status === 'open') question.status = 'closed'
    ticket.status = 'done'
    ticket.blocking = ticket.needsUserReply = false
    ticket.openQuestions = []
    ticket.queuedAt = null
    ticket.updatedAt = new Date().toISOString()
    project.tickets.put(thread)
  }
}

export function pinApprovedReturn(
  record: ExecutionRecord,
  run: StepRun,
  data?: StoredResult,
) {
  if (!run.branch?.returning || record.branchApplied?.[run.id]) return
  const { target } = run.branch
  if (target === '$end' || target === '$fail') return
  const targetVisit = record.branchVisits?.[run.id]?.[target]
  record.branchPending ??= {}
  record.branchPending[run.id] ??= {
    source: data?.result.ref,
    feedback: data?.branchFeedback ?? [],
    ...(targetVisit === undefined
      ? {}
      : {
          checked: {
            base: run.revision,
            targetVisit,
            inputs: data?.inputs ?? {},
          },
        }),
  }
}

function combineChecked(
  assignment: BranchQueuedReturn,
  next: BranchCheckedContext,
  feedback: ReadonlyMap<StepInstanceId, BranchFeedback[]>,
) {
  const queued = assignment.checked
  if (!queued) return
  if (queued.targetVisit !== next.targetVisit) return
  let shared = false
  for (const [id, rev] of Object.entries(next.inputs)) {
    if (!Object.hasOwn(queued.inputs, id)) continue
    if (queued.inputs[id] !== rev) return
    shared = true
  }
  // Different snapshots require matching checked input evidence. Never fuse
  // different receipt sets solely because both ran in the same checkout base.
  if (!shared && queued.base !== next.base) return
  const union = { ...assignment.feedback }
  for (const [id, entries] of feedback) {
    const joined = [...(union[id] ?? [])]
    for (const receipt of entries) {
      const same = joined.find(
        ({ artifactId }) => artifactId === receipt.artifactId,
      )
      if (!same) {
        if (!shared) return
        joined.push(receipt)
      } else if (
        same.source.stepRunId !== receipt.source.stepRunId ||
        same.source.revision !== receipt.source.revision
      )
        return
    }
    union[id] = joined
  }
  if (!shared)
    for (const [id, entries] of Object.entries(assignment.feedback))
      if (entries?.length && !feedback.has(id as StepInstanceId)) return
  return {
    feedback: union,
    checked: { ...queued, inputs: { ...queued.inputs, ...next.inputs } },
  }
}

function checkLateInputs(
  project: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  target: StepInstanceId,
  checked: BranchCheckedContext,
  affected: ReadonlySet<StepInstanceId>,
  routes: () => ReadonlySet<StepInstanceId>,
) {
  const targetId = record.state.steps[target]?.currentRunId
  if (!targetId || targetId === checked.targetVisit) return {}
  // Until the replacement target finishes there may be no authoritative new
  // inputs, even for sources that did not read the target's own outputs.
  const unsettled = (id: StepInstanceId) => {
    const row = record.state.steps[id]
    return (
      record.branchResets?.[id] ||
      row?.status === 'running' ||
      row?.status === 'waiting' ||
      row?.status === 'paused' ||
      row?.status === 'pending' ||
      row?.status === 'blocked'
    )
  }
  if (unsettled(target)) return { waiting: target }
  const dependencies = record.flow.dependencies.filter(
    (edge) => edge.reason === 'artifact' && edge.to === run.stepId,
  )
  for (const [artifactId, revision] of Object.entries(checked.inputs)) {
    const writers = dependencies.flatMap((edge) =>
      edge.reason === 'artifact' && edge.artifactId === artifactId
        ? [edge.from]
        : [],
    )
    const artifact = record.flow.artifacts.find(({ id }) => id === artifactId)
    const producer =
      artifact?.modifiers.findLast((id) => writers.includes(id)) ?? writers[0]
    if (!producer || !affected.has(producer)) continue
    if (unsettled(producer))
      return routes().has(producer)
        ? { waiting: producer }
        : { changed: artifactId }
    const row = record.state.steps[producer]
    if (row?.status === 'skipped' || row?.status === 'failed')
      return { changed: artifactId }
    if (!row?.currentRunId || row.status !== 'completed') continue
    const { result, commit } = project.results.get(row.currentRunId)
    if (
      commit &&
      result.outputs.find((output) => output.artifactId === artifactId)
        ?.revision !== revision
    )
      return { changed: artifactId }
  }
  return {}
}

/** Consume only durable, approved current decisions; do not mutate active calls. */
export function advanceBranches(
  record: ExecutionRecord,
  project: ProjectState | undefined,
  active: readonly ActiveWork[],
  abort: (key: string) => void,
  log: (message: string, run: StepRun) => void,
) {
  const graph = branchGraph(record)
  if (!graph) return
  const { steps } = record.state

  const approved = [...record.runs]
    .reverse()
    .filter(
      (run) =>
        run.branch &&
        run.status === 'completed' &&
        steps[run.stepId]?.currentRunId === run.id &&
        !record.branchApplied?.[run.id],
    )
  for (const run of approved) {
    if (run.branch?.returning && !record.branchPending?.[run.id])
      pinApprovedReturn(record, run, project?.results.get(run.id))
  }
  const approvedById = new Map(approved.map((run) => [run.id, run]))
  const pending = Object.keys(record.branchPending ?? {}).flatMap((id) => {
    const run = approvedById.get(id)
    return run ? [run] : []
  })
  const resets = new Map<StepInstanceId, boolean>()

  let waiting: string | undefined
  const held = new Set<StepInstanceId>()
  const hold = (ids: ReadonlySet<StepInstanceId>, reason: string) => {
    waiting = reason
    for (const id of ids) if (!steps[id]?.currentRunId) held.add(id)
  }
  function finish(
    run: StepRun,
    outcome: 'taken' | 'failed' | 'ended' | 'blocked' | 'refreshed',
    reason: string,
  ) {
    record.branchApplied ??= {}
    record.branchApplied[run.id] = outcome
    if (record.branchPending) delete record.branchPending[run.id]
    if (outcome === 'failed' || outcome === 'blocked') {
      const step = steps[run.stepId]
      if (step) {
        step.status = outcome
        step.reason = reason
      }
    }
    log(reason, run)
  }

  for (const run of [
    ...approved.filter((run) => !run.branch?.returning),
    ...pending,
  ]) {
    const decision = run.branch
    if (!decision) continue
    const { target } = decision
    if (target === '$end' || target === '$fail') {
      finish(
        run,
        target === '$end' ? 'ended' : 'failed',
        decision.reason ?? `Approved branch selected ${target}.`,
      )
      continue
    }
    if (!admittedStep(record, target) || !steps[target]) {
      // A choice cannot extend the preview's authorization, even on a return.
      finish(
        run,
        record.preview.scope.type === 'selected' ? 'blocked' : 'ended',
        `Branch target ${target} is outside this execution.`,
      )
      continue
    }
    if (!decision.returning) {
      finish(run, 'taken', `Approved branch selected ${target}.`)
      continue
    }
    const impacted = graph.impacted(target)
    const pinned = record.branchPending?.[run.id]
    if (
      pinned?.source &&
      project?.results.get(run.id).result.ref.revision !==
        pinned.source.revision
    ) {
      finish(
        run,
        'blocked',
        'Approved branch revision changed. Run fresh checks.',
      )
      continue
    }
    if (project && pinned?.checked) {
      const late = checkLateInputs(
        project,
        record,
        run,
        target,
        pinned.checked,
        impacted,
        () => graph.reach(true),
      )
      if (late.waiting) {
        // Let the replacement's data producers run; holding the entire
        // return region here would prevent the evidence we are waiting for.
        waiting = `Waiting for replacement evidence from ${late.waiting}.`
        continue
      }
      if (late.changed) {
        if (active.some(({ stepId }) => stepId === run.stepId)) {
          waiting = `Waiting to refresh ${run.stepId}.`
          continue
        }
        finish(
          run,
          'refreshed',
          `Checking ${run.stepId} again because ${late.changed} changed.`,
        )
        closeSupersededBranchTickets(project, record, run, pinned.source)
        reset(record, run.stepId)
        continue
      }
    }
    const edge = JSON.stringify([run.stepId, target])
    const count = record.branchLoops?.[edge] ?? 0
    const limit = loopLimit(record)
    if (count >= limit) {
      const message = `Flow loop limit ${limit} reached for ${run.stepId} → ${target}.`
      const answer = project && branchAnswer(project, run, 'limit', message)
      if (answer !== 'allow') {
        if (answer === 'stop' || !project) finish(run, 'failed', message)
        else hold(impacted, message)
        continue
      }
    }
    const feedback = new Map<StepInstanceId, BranchFeedback[]>()
    if (pinned)
      for (const id of impacted) {
        const entries =
          graph.byId.get(id)?.inputs.flatMap(({ id, feedbackFrom }) => {
            if (!feedbackFrom) return []
            return pinned.feedback.filter(
              ({ source, artifactId }) =>
                artifactId === id &&
                record.runs.some(
                  (other) =>
                    other.id === source.stepRunId &&
                    other.stepId === feedbackFrom,
                ),
            )
          }) ?? []
        if (entries.length) feedback.set(id, entries)
      }
    const impactedIds: ReadonlySet<string> = impacted
    const affected = active.filter((work) => impactedIds.has(work.stepId))
    let policy = returnPolicy(record)
    if (
      policy === 'ask' &&
      (affected.length || (project && hasBranchTicket(project, run, 'policy')))
    ) {
      const message = `Choose how to return to ${target} while affected work is active.`
      const answer = project && branchAnswer(project, run, 'policy', message)
      if (answer !== 'stop' && answer !== 'wait' && answer !== 'keep_running') {
        hold(impacted, message)
        continue
      }
      policy = answer
    }
    if (affected.length && policy === 'wait') {
      hold(impacted, `Waiting for affected work before returning to ${target}.`)
      continue
    }
    if (policy === 'stop') {
      for (const { key, safeToStop } of affected)
        if (key && safeToStop) abort(key)
      if (affected.some(({ key, safeToStop }) => key || !safeToStop)) {
        hold(impacted, `Stopping affected work before returning to ${target}.`)
        continue
      }
    } else if (affected.some(({ stepId }) => stepId === target)) {
      hold(
        impacted,
        `Waiting for the active ${target} run before replacing it.`,
      )
      continue
    }
    const queued = record.branchQueued?.[target]
    if (queued) {
      const combined =
        typeof queued !== 'string' && pinned?.checked
          ? combineChecked(queued, pinned.checked, feedback)
          : undefined
      if (combined && record.branchQueued && record.branchFeedback) {
        record.branchQueued[target] = combined
        Object.assign(record.branchFeedback, combined.feedback)
        record.branchLoops ??= {}
        record.branchLoops[edge] = count + 1
        finish(run, 'taken', `Joined the queued return to ${target}.`)
      } else waiting = `Waiting for the selected return to ${target} to start.`
      continue
    }
    const overlap = record.preview.steps.find(
      ({ stepId }) =>
        record.branchQueued?.[stepId] &&
        [...graph.impacted(stepId)].some((id) => impacted.has(id)),
    )
    if (overlap) {
      waiting = `Waiting for the selected return to ${overlap.stepId} to start.`
      continue
    }
    record.branchQueued ??= {}
    record.branchQueued[target] = {
      checked: pinned?.checked,
      feedback: Object.fromEntries(feedback),
    }
    graph.supersedeBypasses(run.stepId, target)
    record.branchEntries ??= {}
    for (const id of impacted) delete record.branchEntries[id]
    record.branchEntries[target] = run.id
    record.branchFeedback ??= {}
    for (const id of impacted) record.branchFeedback[id] = feedback.get(id)
    record.branchLoops ??= {}
    record.branchLoops[edge] = count + 1
    finish(run, 'taken', `Returning to ${target} (${count + 1}/${limit}).`)
    for (const id of impacted) {
      record.branchResets ??= {}
      record.branchResets[id] = run.id
      resets.set(id, policy === 'stop')
    }
  }
  // Keep the source current until its own decision is applied or refused, so
  // another edge cannot destroy its independent limit/policy authorization.
  for (const { stepId } of record.preview.steps) {
    if (!record.branchResets?.[stepId]) continue
    const current = steps[stepId]?.currentRunId
    if (current && record.branchPending?.[current]) continue
    if (current && record.branchApplied?.[current] === 'failed') {
      if (record.branchResets) delete record.branchResets[stepId]
      continue
    }
    if (active.some((work) => work.stepId === stepId) && !resets.get(stepId))
      continue
    if (resets.get(stepId)) stopRun(record, stepId)
    reset(record, stepId)
  }
  skipBranches(record, graph.reach(true), graph.omitted)
  return { reachable: graph.reach(false), held, waiting }
}
