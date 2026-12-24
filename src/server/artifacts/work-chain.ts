import { isDeepStrictEqual } from 'node:util'
import { artifactConflict, matchesArtifact } from '../../api/artifact-claims'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { ResultRef } from '../../api/review'
import { resourcesFresh } from '../engine/tool-resources'
import {
  type ExecutionRecord,
  handbackEvidence,
  type WorkChain,
} from '../persistence/execution-store'
import type { Intent } from '../persistence/integration-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import {
  advanceWorkCheckout,
  recoverPublication,
  type SelectedWork,
} from '../workspace/acceptance'
import { fingerprint } from './evidence'
import { artifact, fresh, protectedSuppliedOutputs } from './results'

function conflict(message: string): never {
  throw new ApiError('CONFLICT', message)
}

function verifiedFeedbackPrefix(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
) {
  const assignment = record.repairs?.[run.id]
  if (!assignment?.feedbackPrefix) return false
  const { ticket, resolutions } = state.tickets.get(assignment.ticketId)
  const original = record.runs.find(
    ({ id }) => id === assignment.original.stepRunId,
  )
  const data = state.results.get(run.id)
  const verification = resolutions.at(-1)?.verification
  return (
    ticket.status === 'done' &&
    ticket.feedback?.repairRunId === run.id &&
    isDeepStrictEqual(
      ticket.feedback.decision,
      assignment.feedbackPrefix.decision,
    ) &&
    ticket.requester.type === 'user' &&
    ticket.executionId === run.executionId &&
    ticket.context.revision === original?.revision &&
    original?.id === ticket.context.stepRunId &&
    original?.stepId === run.stepId &&
    original.workId === run.workId &&
    original.worktree === run.worktree &&
    data.approvable &&
    isDeepStrictEqual(data.result.originalResult, assignment.original) &&
    verification?.outcome === 'passed' &&
    verification.context.stepRunId === run.id &&
    verification.context.workId === run.workId &&
    verification.context.revision === data.result.ref.revision &&
    verification.evidence.some(
      (ref) =>
        ref.kind === 'result' &&
        ref.id === run.id &&
        ref.revision === data.result.ref.revision,
    )
  )
}

export function workFiles(
  record: ExecutionRecord,
  run: StepRun,
  data: StoredResult,
) {
  const step = record.flow.stages
    .flatMap((stage) => stage.steps)
    .find(({ id }) => id === run.stepId)
  if (!step) conflict('Missing work step.')
  const protectedIds = protectedSuppliedOutputs(record, run.id, step)
  const protectedPaths = protectedIds.map((id) =>
    matchesArtifact(artifact(record.flow, id)),
  )
  const files = new Map<string, string | null>()
  const put = (path: string, digest: string | null) => {
    if (protectedPaths.some((matches) => matches(path)))
      conflict(
        digest === null
          ? 'Generated deletion overlaps supplied files.'
          : 'Generated output overlaps supplied files.',
      )
    files.set(path, digest)
  }
  for (const [index, evidence] of data.evidence.entries()) {
    const output = data.result.outputs[index]
    if (output && protectedIds.includes(output.artifactId)) continue
    for (const [path, digest] of Object.entries(evidence.hashes))
      put(path, digest)
  }
  for (const path of data.deleted ?? []) put(path, null)
  return files
}

export function workMember(
  state: ProjectState,
  record: ExecutionRecord,
  id: string,
  chain: WorkChain,
  position: number,
) {
  const entry = chain.entries[position]
  const first = chain.entries[position - 1]?.head ?? chain.base
  const run = record.runs.find((run) => run.id === entry?.ref.stepRunId)
  const repair = run && record.repairs?.[run.id]
  const following = chain.entries[position + 1]
  const replacement = record.runs.find((r) => r.id === following?.ref.stepRunId)
  const replaces =
    run &&
    replacement?.stepId === run.stepId &&
    replacement.workId === id &&
    record.state.steps[run.stepId]?.currentRunId === replacement.id &&
    isDeepStrictEqual(
      record.repairs?.[replacement.id]?.acceptedProducer,
      entry?.ref,
    ) &&
    (handbackEvidence(state, record, replacement) === 'verified' ||
      verifiedFeedbackPrefix(state, record, replacement))
  const prior = chain.entries[position - 1]
  const owner = record.runs.find((r) => r.id === prior?.ref.stepRunId)
  const originalParent =
    entry?.parent !== undefined &&
    entry.parent === first &&
    ((repair?.intervention?.commit === run?.revision && !!run && !!repair) ||
      (owner &&
        record.repairs?.[owner.id]?.verifier === run?.id &&
        handbackEvidence(state, record, owner) === 'verified'))
  if (
    !entry ||
    !run ||
    run.executionId !== record.state.execution.id ||
    run.workId !== id ||
    run.stepId !== chain.steps[position] ||
    (entry.parent !== undefined ? !originalParent : run.revision !== first) ||
    (record.state.steps[run.stepId]?.currentRunId !== run.id && !replaces) ||
    (repair &&
      handbackEvidence(state, record, run) !== 'verified' &&
      !verifiedFeedbackPrefix(state, record, run))
  )
    conflict('Local work assignment changed.')
  const result = state.results.pendingAcceptance(entry.ref, entry.approval)
  if (result.executionId !== run.executionId || result.workId !== id)
    conflict('Local result ownership changed.')
  return { run, result, entry }
}

export function workPlacement(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  chain: WorkChain,
) {
  const position = chain.entries.length
  const repair = record.repairs?.[run.id]
  if (repair) {
    if (repair.feedbackPrefix) {
      if (
        !isDeepStrictEqual(
          repair.acceptedProducer,
          chain.entries.at(-1)?.ref,
        ) ||
        chain.steps[position - 1] !== run.stepId ||
        chain.steps[position] !== repair.feedbackPrefix.successor ||
        chain.head !== run.revision ||
        !verifiedFeedbackPrefix(state, record, run)
      )
        conflict('Feedback repair does not match the accepted prefix.')
      return [
        ...chain.steps.slice(0, position),
        run.stepId,
        ...chain.steps.slice(position),
      ]
    }
    const reporter = record.runs.find(({ id }) => id === repair.verifier)
    if (
      !reporter ||
      chain.steps[position] !== reporter.stepId ||
      !isDeepStrictEqual(repair.acceptedProducer, chain.entries.at(-1)?.ref) ||
      chain.steps[position - 1] !== run.stepId ||
      (chain.head !== run.revision &&
        repair.intervention?.commit !== run.revision) ||
      handbackEvidence(state, record, run) !== 'verified'
    )
      conflict('Repair does not match the local work continuation.')
    return [
      ...chain.steps.slice(0, position),
      run.stepId,
      ...chain.steps.slice(position),
    ]
  }
  if (chain.steps[position] !== run.stepId)
    conflict('Work continuation changed.')
  if (chain.head !== run.revision) {
    const id = chain.entries.at(-1)?.ref.stepRunId
    const previous = record.runs.find((r) => r.id === id)
    if (
      !previous ||
      record.repairs?.[previous.id]?.verifier !== run.id ||
      handbackEvidence(state, record, previous) !== 'verified'
    )
      conflict('Work continuation changed.')
  }
  return chain.steps
}

export function verifyWorkPrefix(
  state: ProjectState,
  record: ExecutionRecord,
  workId: string,
  chain: WorkChain,
  position: number,
  before: string,
  after: string,
) {
  const { run, result } = workMember(state, record, workId, chain, position)
  verifyPrepared(record, run, result, before, after)
}

function verifyPrepared(
  record: ExecutionRecord,
  run: StepRun,
  result: StoredResult,
  before: string,
  after: string,
) {
  const step = record.flow.stages
    .flatMap((stage) => stage.steps)
    .find(({ id }) => id === run.stepId)
  if (!step) conflict('Missing work step.')
  const files = workFiles(record, run, result)
  const paths = new Set(files.keys())
  const overlap = artifactConflict(record.flow.artifacts, paths, step.id)
  if (overlap) conflict(overlap.message)
  const tracked = new Set([
    ...step.inputs
      .filter((input) => input.invalidateOnChange)
      .map(({ id }) => id),
    ...step.modifies,
    ...protectedSuppliedOutputs(record, run.id, step),
  ])
  for (const id of tracked)
    if (
      Object.hasOwn(result.inputs, id) &&
      fingerprint(before, artifact(record.flow, id)) !== result.inputs[id]
    )
      conflict(`Target input changed: ${id}`)
  if (
    !fresh(after, record.flow, result) ||
    !resourcesFresh(before, record, run.id, run.stepId)
  )
    conflict('Prepared work no longer matches the approved evidence.')
}

export function selectedWork(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  result: StoredResult,
): SelectedWork | undefined {
  const assignment = record.repairs?.[run.id]
  const commit = assignment?.intervention?.commit
  if (!commit) return
  const reporter = record.runs.find(({ id }) => id === assignment.verifier)
  const artifactId = assignment.proposal?.artifactId
  if (
    commit !== run.revision ||
    !artifactId ||
    !reporter ||
    handbackEvidence(state, record, run) !== 'verified'
  )
    conflict('The selected repair no longer matches its ticket verification.')
  const proof = state.results.get(reporter.id)
  if (
    !fresh(run.worktree, record.flow, proof) ||
    !resourcesFresh(run.worktree, record, reporter.id, reporter.stepId)
  )
    conflict(
      'The reporter evidence changed after verifying the selected commit.',
    )
  return {
    checkout: commit,
    scope: matchesArtifact(artifact(record.flow, artifactId)),
    reporterFiles: workFiles(record, reporter, proof),
    verifyRepair: (before, after) =>
      verifyPrepared(record, run, result, before, after),
  }
}

export function finishWorkAcceptance(
  root: string,
  state: ProjectState,
  record: ExecutionRecord,
  intent: Intent,
) {
  const work = intent.work
  if (work?.phase !== 'accept') conflict('Missing local acceptance intent.')
  const { id, chain } = work
  const last = chain.entries.length - 1
  const { run, result } = workMember(state, record, id, chain, last)
  const prior = record.workChains?.[id]
  if (
    last < 0 ||
    run.status !== 'waiting' ||
    intent.base !== (chain.entries[last]?.parent ?? run.revision) ||
    intent.next !== chain.head ||
    chain.head !== chain.entries[last]?.head ||
    !isDeepStrictEqual(intent.ref, result.result.ref) ||
    (last > 0
      ? !prior ||
        prior.base !== chain.base ||
        prior.head !== intent.base ||
        !isDeepStrictEqual(
          workPlacement(state, record, run, prior),
          chain.steps,
        ) ||
        !isDeepStrictEqual(prior.entries, chain.entries.slice(0, last))
      : !!prior)
  )
    conflict('Local acceptance checkpoint changed.')
  if (
    !fresh(run.worktree, record.flow, result) ||
    !resourcesFresh(run.worktree, record, run.id, run.stepId)
  )
    conflict('Local approval evidence changed.')
  const assignment = record.repairs?.[run.id]
  const feedback = assignment?.feedbackPrefix
  const successor = feedback && record.state.steps[feedback.successor]
  const obsolete = record.runs.find(({ id }) => id === successor?.currentRunId)
  if (
    feedback &&
    (!successor ||
      (successor.currentRunId && !obsolete) ||
      (obsolete && (obsolete.workId !== id || obsolete.status === 'running')))
  )
    conflict('Feedback repair is still waiting for its checkout.')
  let keepGoal = false
  if (
    feedback &&
    obsolete?.status === 'waiting' &&
    obsolete.revision === chain.head
  ) {
    try {
      const priorGoal = state.results.get(obsolete.id)
      keepGoal =
        priorGoal.approvable &&
        !priorGoal.result.repairStarted &&
        !priorGoal.result.approval &&
        fresh(obsolete.worktree, record.flow, priorGoal) &&
        resourcesFresh(obsolete.worktree, record, obsolete.id, obsolete.stepId)
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
        throw error
    }
  }
  advanceWorkCheckout(
    root,
    { ...run, revision: intent.base },
    chain.head,
    workFiles(record, run, result),
    selectedWork(state, record, run, result),
  )
  state.integration.atomic(() => {
    record.workChains ??= {}
    record.workChains[id] = chain
    const step = record.state.steps[run.stepId]
    if (assignment && successor)
      state.results.link(assignment.original, assignment.ticketId, false)
    if (successor && !keepGoal) {
      if (obsolete) {
        obsolete.status = 'skipped'
        obsolete.freshness = 'stale'
        obsolete.finishedAt ??= new Date().toISOString()
      }
      successor.currentRunId = null
      successor.status = 'pending'
      successor.freshness = 'stale'
      delete successor.reason
    }
    if (chain.entries.length < chain.steps.length) {
      run.status = 'completed'
      run.freshness = 'fresh'
      run.finishedAt = new Date().toISOString()
      if (!step) conflict('Missing local work step.')
      step.status = 'completed'
      step.freshness = 'fresh'
      delete step.reason
    }
    state.executions.save(record)
  })
}

export function finishWorkPublication(
  state: ProjectState,
  record: ExecutionRecord,
  id: string,
  chain: WorkChain,
  commit: string,
  finish: (ref: ResultRef, commit: string) => void,
) {
  state.integration.atomic(() => {
    if (
      chain.entries.length !== chain.steps.length ||
      chain.entries.at(-1)?.head !== chain.head ||
      !isDeepStrictEqual(record.workChains?.[id], chain)
    )
      conflict('Work publication checkpoint changed.')
    for (const index of chain.entries.keys()) {
      const { entry } = workMember(state, record, id, chain, index)
      const party =
        entry.approval.actor === 'user'
          ? { actor: 'user' as const, authorization: null }
          : entry.approval
      state.results.approve(entry.ref, entry.head, party)
    }
    const last = chain.entries.at(-1)
    if (!last) conflict('Empty work publication.')
    record.workChains = {
      ...record.workChains,
      [id]: { ...chain, published: true },
    }
    state.executions.save(record)
    finish(last.ref, commit)
  })
}

export function recoverWork(
  root: string,
  state: ProjectState,
  record: ExecutionRecord,
  intent: Intent,
  finish: (ref: ResultRef, commit: string) => void,
) {
  try {
    const work = intent.work
    if (!work) return false
    if (work.phase === 'accept') {
      finishWorkAcceptance(root, state, record, intent)
      return true
    }
    const { id, chain } = work
    if (
      !isDeepStrictEqual(record.workChains?.[id], chain) ||
      chain.entries.length !== chain.steps.length ||
      !isDeepStrictEqual(chain.entries.at(-1)?.ref, intent.ref)
    )
      return false
    for (const index of chain.entries.keys())
      workMember(state, record, id, chain, index)
    if (intent.base === intent.next) {
      // There was no Git effect. Recheck prepared inputs before retrying.
      state.integration.clear()
      return true
    }
    const linear = [chain.base, ...chain.entries.map(({ head }) => head)]
    const status = recoverPublication(
      root,
      intent.branch,
      intent.base,
      intent.next,
      intent.secondParent,
      intent.secondParent ? undefined : [...new Set(linear)].slice(1),
    )
    if (status === 'conflict') return false
    if (status === 'published')
      finishWorkPublication(state, record, id, chain, intent.next, finish)
    else state.integration.clear()
    return true
  } catch {
    return false
  }
}
