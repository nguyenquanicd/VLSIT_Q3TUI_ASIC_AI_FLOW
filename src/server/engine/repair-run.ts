import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { matchesArtifact } from '../../api/artifact-claims'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type {
  ConfirmRepairRequest,
  Repair,
  RepairPreview,
} from '../../api/review'
import type { Ticket } from '../../api/tickets'
import type { StepInstanceId } from '../../api/workflow'
import { fingerprint } from '../artifacts/evidence'
import { validateTicketCheckout } from '../artifacts/manual'
import {
  artifact,
  finishResult,
  fresh,
  protectedSuppliedOutputs,
  recordInputs,
} from '../artifacts/results'
import {
  type ExecutionRecord,
  handbackEvidence,
} from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { repairQuestion, type Thread } from '../persistence/ticket-store'
import { escalate, save, verifyRepair } from '../tickets/questions'
import {
  precedingWorkRepairBlock,
  proposalSource,
  route,
} from '../tickets/repair'
import { verifyWorkWriteScope } from '../workspace/acceptance'
import { gitTarget } from '../workspace/git-target'

type Affected = RepairPreview['affectedRuns']
type Choice = ConfirmRepairRequest['affectedRuns']
export type RepairRequest = [
  ticket: Ticket,
  original: StoredResult,
  stepId: StepInstanceId,
  affected: Affected,
  choice: Choice,
  executionId?: string,
]
type Prepare = (
  stepId: StepInstanceId,
  target: ExecutionRecord['target'],
  reporter: StepInstanceId,
) => Promise<ExecutionRecord>

function conflict(): never {
  throw new ApiError(
    'CONFLICT',
    'The repair assignment changed. Preview the repair again.',
  )
}

export function verifyWorkDispatch(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
) {
  if (state.tools.invocations(run.id).length) return
  const chain = record.workChains?.[run.workId]
  if (!chain || chain.published) return
  const assignment = record.repairs?.[run.id]
  let prior: StoredResult | undefined
  if (assignment?.feedbackPrefix) {
    prior = state.results.get(
      assignment.original.stepRunId,
      assignment.original.revision,
    )
    if (!fresh(run.worktree, record.flow, prior))
      throw new ApiError(
        'CONFLICT',
        'Accepted feedback source changed. Restore its reviewed files before retrying.',
      )
  } else {
    const previous = chain.entries.at(-1)
    const feedback =
      previous && record.repairs?.[previous.ref.stepRunId]?.feedbackPrefix
    if (feedback?.successor === run.stepId) {
      const old = record.runs.find(
        (r) =>
          r.workId === run.workId &&
          r.stepId === run.stepId &&
          r.freshness === 'stale',
      )
      if (old) {
        try {
          prior = state.results.get(old.id)
        } catch (error) {
          if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
            throw error
        }
      }
    } else {
      // Handback assignments and their rechecks intentionally use their own
      // scoped evidence; a newly launched ordinary continuation owns no draft.
      if (
        assignment ||
        Object.values(record.repairs ?? {}).some(
          (repair) => repair.verifier === run.id,
        ) ||
        chain.steps[chain.entries.length] !== run.stepId
      )
        return
    }
  }
  if (run.revision !== chain.head) conflict()
  const step = record.flow.stages
    .flatMap((s) => s.steps)
    .find((s) => s.id === run.stepId)
  if (!step) conflict()
  const supplied = protectedSuppliedOutputs(record, run.id, step)
  const selectors = [...step.outputs, ...step.modifies]
    .filter((id) => !supplied.includes(id))
    .map((id) => matchesArtifact(artifact(record.flow, id)))
  if (!selectors.length) return
  const files = new Map<string, string | null>()
  for (const item of prior?.evidence ?? [])
    for (const [path, digest] of Object.entries(item.hashes))
      files.set(path, digest)
  for (const path of prior?.deleted ?? []) files.set(path, null)
  verifyWorkWriteScope(
    run.worktree,
    (path) => selectors.some((match) => match(path)),
    files,
  )
}

function prefixFeedback(
  record: ExecutionRecord,
  ticket: Ticket,
  original: StoredResult,
  source: StepRun,
  stepId: StepInstanceId,
  executionId?: string,
) {
  const chain = record.workChains?.[source.workId]
  if (!chain || chain.published) return
  const tail = chain.entries.at(-1)
  const successor = chain.steps[chain.entries.length]
  const decision = ticket.feedback?.decision
  if (
    original.commit ||
    original.mergeState !== 'pending' ||
    executionId !== source.executionId ||
    record.state.execution.id !== source.executionId ||
    stepId !== source.stepId ||
    source.id !== ticket.context.stepRunId ||
    ticket.context.workId !== source.workId ||
    ticket.context.revision !== source.revision ||
    !ticket.feedback ||
    ticket.requester.type !== 'user' ||
    decision?.outcome !== 'repair' ||
    decision.ticketId !== ticket.id ||
    !successor ||
    tail?.ref.stepRunId !== source.id ||
    !isDeepStrictEqual(tail.ref, original.result.ref) ||
    !isDeepStrictEqual(tail.approval, original.result.approval) ||
    original.result.blockingTickets.some((id) => id !== ticket.id) ||
    record.repairs?.[source.id] ||
    record.state.steps[stepId]?.currentRunId !== source.id ||
    Object.values(record.repairs ?? {}).some(
      (repair) =>
        repair.feedbackPrefix && repair.original.stepRunId === source.id,
    )
  )
    throw new ApiError(
      'BLOCKED',
      'Only the current accepted step of active unpublished work can be repaired here. Inspect the accepted prefix and rerun affected steps before publishing.',
    )
  return { chain, successor, decision }
}

export async function reserveRepair(
  root: string,
  state: ProjectState,
  newRecord: Prepare,
  stop: (ids: string[]) => Promise<void>,
  ...args: RepairRequest
): Promise<Repair> {
  const [ticket, original, stepId, affected, choice, executionId] = args
  if (affected.length && !choice)
    throw new ApiError(
      'VALIDATION_ERROR',
      'Choose whether to stop affected runs.',
    )
  const ref = original.result.ref
  const source = state.executions.run(ref.stepRunId)
  const prior = state.executions.get(source.executionId)
  const target = await gitTarget(root)
  if ('blocker' in target || target.branch !== prior.target.branch) conflict()
  const next = executionId
    ? null
    : await newRecord(stepId, target, source.stepId)
  const ids = affected.map((a) => a.stepRunId)
  function validate() {
    const latest = state.executions.latest()
    if (executionId) {
      if (
        latest?.state.execution.id !== executionId ||
        !['running', 'waiting', 'blocked'].includes(
          latest.state.execution.status,
        )
      )
        conflict()
      for (const a of affected) {
        const s = latest.state.steps[a.stepId]
        if (s?.currentRunId !== a.stepRunId || s.status !== 'running')
          conflict()
      }
    } else if (
      latest &&
      ['running', 'waiting', 'blocked'].includes(latest.state.execution.status)
    )
      conflict()
    const record = next ?? latest
    if (
      !record ||
      record.state.steps[stepId]?.status === 'running' ||
      !record.state.steps[stepId]
    )
      conflict()
    const thread = state.tickets.get(ticket.id)
    const current = state.results.get(source.id)
    if (
      current.result.ref.revision !== ref.revision ||
      current.result.repairStarted ||
      thread.ticket.updatedAt !== ticket.updatedAt ||
      thread.ticket.status === 'done'
    )
      conflict()
    const prefix = prefixFeedback(
      executionId ? record : prior,
      thread.ticket,
      current,
      source,
      stepId,
      executionId,
    )
    if (prefix && state.integration.pending()) conflict()
    return { record, thread, prefix }
  }
  validate()
  if (choice === 'stop' && ids.length) await stop(ids)
  return state.tickets.atomic(() => {
    const { record, thread, prefix } = validate()
    const step = record.state.steps[stepId]
    if (!step) conflict()
    const workId = original.commit ? crypto.randomUUID() : source.workId
    const run: StepRun = {
      id: crypto.randomUUID(),
      stepId,
      workId,
      executionId: record.state.execution.id,
      revision:
        prefix?.chain.head ??
        (original.commit ? target.commit : source.revision),
      worktree: join(root, '.q3studio', 'state', 'worktrees', workId),
      status: 'pending',
      freshness: 'missing',
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    if (!original.commit && source.worktree !== run.worktree) conflict()
    for (const id of choice === 'stop' ? ids : []) {
      const old = record.runs.find((r) => r.id === id)
      if (!old) conflict()
      const owner = record.state.steps[old.stepId]
      if (!owner) conflict()
      old.status = owner.status = 'paused'
      owner.reason = 'Stopped for an upstream repair.'
    }
    const old = record.runs.find((r) => r.id === step.currentRunId)
    if (old?.status === 'waiting') {
      old.status = 'skipped'
      old.finishedAt = run.startedAt
    }
    step.currentRunId = run.id
    step.reused = false
    step.freshness = 'missing'
    step.status = 'pending'
    delete step.reason
    const row = record.preview.steps.find((s) => s.stepId === stepId)
    if (!row) conflict()
    row.action = 'run'
    if (!prefix) record.target.commit = target.commit
    record.repairs ??= {}
    const previous = record.repairs[source.id]
    const stopped = new Set(previous?.stopped)
    const kept = new Set(previous?.kept)
    if (previous) {
      previous.stopped = []
      previous.kept = []
    }
    for (const id of ids) {
      if (choice === 'stop') {
        kept.delete(id)
        stopped.add(id)
      } else kept.add(id)
    }
    record.repairs[run.id] = {
      ticketId: ticket.id,
      original: ref,
      ...(prefix
        ? {
            acceptedProducer: ref,
            feedbackPrefix: {
              successor: prefix.successor,
              decision: prefix.decision,
            },
          }
        : {}),
      applications: thread.applications?.filter((a) => {
        const q = thread.questions.find((q) => q.id === a.questionId)
        return (
          q?.asker.type === 'step' &&
          q.asker.stepId === stepId &&
          q.context.stepRunId === ref.stepRunId &&
          q.context.workId === original.workId &&
          (q.context.revision === ref.revision ||
            q.context.revision === source.revision) &&
          q.answer?.id === a.answerId &&
          q.answer.targets.some(
            (t) => t.questionId === q.id && t.application === 'pending',
          )
        )
      }),
      stopped: [...stopped],
      kept: [...kept],
    }
    if (stepId !== source.stepId) {
      const reporter = record.state.steps[source.stepId]
      if (!reporter || reporter.status === 'running') conflict()
      reporter.status = 'blocked'
      reporter.reason = 'Awaiting upstream repair before verification.'
    }
    if (!original.commit && stepId === source.stepId) {
      record.outputPaths ??= {}
      record.outputPaths[run.id] = prior.outputPaths?.[source.id] ?? []
    }
    record.runs.unshift(run)
    record.activities.unshift({
      id: crypto.randomUUID(),
      timestamp: run.startedAt,
      executionId: run.executionId,
      stepId,
      stepRunId: run.id,
      level: 'info',
      message: `Repair authorized for ticket ${ticket.id}.`,
    })
    thread.ticket.status = 'in-progress'
    thread.ticket.updatedAt = run.startedAt
    thread.ticket.recipient = { type: 'step', stepId }
    thread.ticket.queuedAt = run.startedAt
    if (thread.ticket.feedback) thread.ticket.feedback.repairRunId = run.id
    state.tickets.put(thread)
    if (!prefix) state.results.startRepair(ref)
    if (next) {
      if (state.executions.start(record).outcome !== 'started') conflict()
    } else state.executions.save(record)
    return {
      ticketId: ticket.id,
      original: ref,
      stepRunId: run.id,
      executionId: run.executionId,
    }
  })
}

// A live reporter has a durable invocation checkpoint, not a StepResult.
export function reserveProposal(
  state: ProjectState,
  record: ExecutionRecord,
  ticketId: string,
  confirmed: boolean,
): Repair {
  const thread = state.tickets.get(ticketId)
  const source = proposalSource(state, record, thread)
  if ((source.proposal.mode === 'manual') !== confirmed) conflict()
  return startProposal(state, record, thread, source)
}

export function proposalAdmission(
  state: ProjectState,
  record: ExecutionRecord,
  thread: Thread,
  source: StepRun,
) {
  const { ticket } = thread
  const proposal = ticket.proposal
  const step = proposal && record.state.steps[proposal.recipient]
  if (!proposal || !step) return
  const current = record.runs.find((run) => run.id === step.currentRunId)
  const previous = current && record.repairs?.[current.id]
  const chain = record.workChains?.[source.workId]
  if (chain && !chain.published) {
    const tail = chain.entries.at(-1)
    const blocked = precedingWorkRepairBlock(record, source, proposal.recipient)
    if (blocked) return { blocked }
    if (
      !tail ||
      chain.steps[chain.entries.length] !== source.stepId ||
      source.revision !== chain.head ||
      !current ||
      current.workId !== source.workId ||
      (tail.ref.stepRunId !== current.id &&
        (previous?.ticketId !== ticket.id ||
          previous.acceptedProducer?.stepRunId !== tail.ref.stepRunId ||
          previous.acceptedProducer?.revision !== tail.ref.revision ||
          (previous.verifier ?? previous.original.stepRunId) !== source.id))
    )
      return
    const producer = state.results.pendingAcceptance(tail.ref, tail.approval)
    if (
      producer.workId !== source.workId ||
      producer.result.stepId !== proposal.recipient ||
      !producer.result.outputs.some(
        (output) => output.artifactId === proposal.artifactId,
      )
    )
      return
  }
  const retry =
    current &&
    previous?.ticketId === ticket.id &&
    current.workId === source.workId &&
    (previous.verifier === source.id ||
      (!previous.verifier && previous.original.stepRunId === source.id)) &&
    (step.status === 'waiting' || step.status === 'failed') &&
    thread.resolutions.at(-1)?.verification?.outcome === 'failed'
  if (retry) return { retry: current.id }
  const released =
    step.status === 'waiting' &&
    current?.status === 'waiting' &&
    current.stepId === proposal.recipient &&
    current.workId !== source.workId &&
    previous?.ticketId !== ticket.id &&
    handbackEvidence(state, record, current)
  if (
    !released &&
    step.status !== 'completed' &&
    !(step.status === 'pending' && !step.currentRunId)
  )
    return
  const sameWork = record.runs.find(
    (run) =>
      run.workId === source.workId &&
      run.stepId === proposal.recipient &&
      record.repairs?.[run.id]?.proposal &&
      ['pending', 'running', 'waiting', 'failed', 'paused', 'blocked'].includes(
        run.status,
      ),
  )
  if (!sameWork) return {}
  const old = record.repairs?.[sameWork.id]
  const verification = thread.resolutions.at(-1)?.verification
  if (
    old?.ticketId !== ticket.id ||
    old.verifier !== source.id ||
    !['waiting', 'failed'].includes(sameWork.status) ||
    verification?.outcome !== 'failed' ||
    verification.context.stepRunId !== source.id ||
    verification.context.workId !== source.workId
  )
    return
  const oldResult = state.results.get(sameWork.id).result
  if (
    verification.evidence.some(
      (ref) =>
        ref.kind === 'result' &&
        ref.id === sameWork.id &&
        ref.revision === oldResult.ref.revision,
    )
  )
    return { retry: sameWork.id }
}

function startProposal(
  state: ProjectState,
  record: ExecutionRecord,
  thread: Thread,
  { proposal, run: source, ref, live }: ReturnType<typeof proposalSource>,
): Repair {
  const { ticket } = thread
  const ticketId = ticket.id
  const step = record.state.steps[proposal.recipient]
  const reporter = record.state.steps[source.stepId]
  if (
    !step ||
    !reporter ||
    record.runs.some(
      (r) =>
        r.workId === source.workId &&
        record.repairs?.[r.id]?.proposal &&
        (r.status === 'running' || r.status === 'pending'),
    ) ||
    record.ticketPasses?.some(
      (p) => p.stepId === proposal.recipient || p.workId === source.workId,
    )
  )
    conflict()
  const admission = proposalAdmission(state, record, thread, source)
  if (!admission)
    throw new ApiError('BLOCKED', 'The repair step still has unfinished work.')
  if (admission.blocked) throw new ApiError('BLOCKED', admission.blocked)
  const now = new Date().toISOString()
  const run: StepRun = {
    ...source,
    id: crypto.randomUUID(),
    stepId: proposal.recipient,
    status: 'pending',
    startedAt: now,
    finishedAt: null,
    freshness: 'missing',
  }
  if (admission.retry) {
    state.results.startRepair(state.results.get(admission.retry).result.ref)
  }
  proposal.runId = run.id
  const chain = record.workChains?.[source.workId]
  const acceptedProducer = !chain?.published
    ? chain?.entries.at(-1)?.ref
    : undefined
  record.repairs ??= {}
  record.repairs[run.id] = {
    ticketId,
    original: ref,
    ...(acceptedProducer ? { acceptedProducer } : {}),
    proposal: { ...proposal },
    liveReporter: live,
    stopped: [],
    kept: [],
  }
  record.runs.unshift(run)
  step.currentRunId = run.id
  step.status = 'pending'
  step.freshness = 'missing'
  step.reused = false
  delete step.reason
  reporter.status = 'blocked'
  reporter.reason = 'Awaiting upstream repair before verification.'
  if (!live) state.results.startRepair(ref)
  ticket.queuedAt = now
  thread.resolutions.push({
    ticketId,
    summary: proposal.change,
    answerIds: thread.questions.flatMap((q) => (q.answer ? [q.answer.id] : [])),
    evidence: [...ticket.evidence],
    repair: {
      artifactId: proposal.artifactId,
      assignedTo: run.stepId,
      context: {
        stepRunId: source.id,
        workId: source.workId,
        revision: source.revision,
      },
      handback: true,
    },
    verification: null,
  })
  save(state, thread)
  record.activities.unshift({
    id: crypto.randomUUID(),
    executionId: run.executionId,
    stepId: run.stepId,
    stepRunId: run.id,
    timestamp: now,
    level: 'info',
    message: `Repair authorized for ticket ${ticket.id}.`,
  })
  return {
    ticketId,
    original: ref,
    executionId: run.executionId,
    stepRunId: run.id,
    ...(live ? { source: 'invocation' as const } : {}),
  }
}

export function verifyTicketEdit(
  state: ProjectState,
  thread: Thread,
  commit?: string,
) {
  const { ticket } = thread
  const record = state.executions.latest()
  const issue = repairQuestion(thread)
  const last = thread.resolutions.at(-1)
  if (
    !record ||
    record.state.execution.id !== ticket.executionId ||
    !['running', 'blocked', 'waiting', 'paused'].includes(
      record.state.execution.status,
    ) ||
    !issue ||
    issue.status !== 'open' ||
    !last?.repair?.handback ||
    last.verification?.outcome !== 'failed' ||
    last.verification.context.stepRunId !== issue.context.stepRunId ||
    thread.questions.some(
      (q) => q !== issue && q.status === 'open' && q.blocking,
    )
  )
    conflict()
  const source = record.runs.find((r) => r.id === issue.context.stepRunId)
  if (
    !source ||
    record.state.steps[source.stepId]?.currentRunId !== source.id ||
    source.workId !== ticket.context.workId ||
    record.runs.some(
      (r) => r.workId === source.workId && r.status === 'running',
    )
  )
    conflict()
  const original = state.results.get(
    source.id,
    last.verification.context.revision,
  )
  if (
    original.result.approval ||
    original.result.repairStarted ||
    original.commit
  )
    conflict()
  const { artifactId, assignedTo } = last.repair
  const target = record.flow.stages
    .flatMap((s) => s.steps)
    .find((s) => s.id === assignedTo)
  const revision = original.inputs[artifactId]
  if (
    !target ||
    !revision ||
    route(record.flow, ticket, original, artifactId) !== target.id
  )
    conflict()
  const head = commit ?? source.revision
  validateTicketCheckout(state.root, source.workId, source.worktree, head)
  if (
    fingerprint(source.worktree, artifact(record.flow, artifactId)) === revision
  )
    throw new ApiError('CONFLICT', 'The reported artifact has not changed.')
  const mode = record.state.delegation.find((s) => s.stepId === target.id)?.gate
  if (!mode) conflict()
  delete thread.discussion
  ticket.proposal = {
    artifactId,
    recipient: target.id,
    revision,
    reason: last.reopenReason ?? ticket.title,
    change: commit ? `Verify selected commit ${commit}` : 'Verify manual edit',
    mode,
  }
  ticket.evidence.push({
    kind: commit ? 'ticket_commit' : 'manual_edit',
    id: artifactId,
    revision: head,
  })
  const repair = startProposal(state, record, thread, {
    proposal: ticket.proposal,
    run: source,
    live: false,
    ref: original.result.ref,
  })
  const run = record.runs.find((r) => r.id === repair.stepRunId)
  const step = record.state.steps[target.id]
  if (!run || !step) conflict()
  const assignment = record.repairs?.[run.id]
  const selected = thread.questions.find(
    (q) =>
      q.context.stepRunId === source.id &&
      q.answer?.intervention?.kind === 'verify',
  )
  if (!assignment || !selected?.answer) conflict()
  assignment.intervention = {
    questionId: selected.id,
    answerId: selected.answer.id,
    ...(commit ? { commit } : {}),
  }
  run.revision = head
  state.executions.save(record)
  const inputs = recordInputs(state.root, state, run, record, target)
  const current = state.executions.get(ticket.executionId)
  const saved = current.runs.find((r) => r.id === run.id)
  const status = current.state.steps[target.id]
  if (!saved || !status) conflict()
  const outcome = finishResult(
    state.root,
    state,
    saved,
    current,
    target,
    inputs,
    undefined,
    true,
  )
  if (outcome.status === 'failed') throw new ApiError('BLOCKED', outcome.reason)
  saved.status = status.status = outcome.status
  status.reason = outcome.reason
  finishRepair(state, current, saved)
  state.executions.save(current)
}

function handBack(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  entry: NonNullable<ExecutionRecord['repairs']>[string],
  stored: StoredResult,
) {
  const proposal = entry.proposal
  if (!proposal) conflict()
  const thread = state.tickets.get(entry.ticketId)
  const { ticket } = thread
  const question = repairQuestion(thread)
  const message = thread.messages.find((m) => m.id === question?.messageId)
  const resolution = thread.resolutions.at(-1)
  const reporter = record.runs.find((r) => r.id === entry.original.stepRunId)
  if (
    !reporter ||
    !question ||
    question.status !== 'open' ||
    !message ||
    !resolution?.repair ||
    proposal.runId !== run.id ||
    reporter.workId !== run.workId
  )
    conflict()
  const revised = stored.result.outputs.find(
    (o) => o.artifactId === proposal.artifactId,
  )
  const ref = stored.result.ref
  if (
    !stored.approvable ||
    !revised ||
    revised.revision === proposal.revision
  ) {
    state.results.link(ref, ticket.id, true)
    verifyRepair(
      state,
      ticket.id,
      run,
      false,
      !stored.approvable
        ? 'Repair checks failed.'
        : 'Repair did not change the proposed artifact.',
    )
    escalate(state, ticket.id, 'The repair did not produce a verified change.')
    return
  }
  const marker = { kind: 'result', id: run.id, revision: ref.revision }
  const evidence = [
    marker,
    { kind: 'artifact', id: proposal.artifactId, revision: revised.revision },
  ]
  const time = new Date().toISOString()
  question.status = 'answered'
  question.answer = {
    id: crypto.randomUUID(),
    author: { type: 'step', stepId: run.stepId },
    authorization: null,
    kind: 'information',
    content: `Repaired ${proposal.artifactId}: ${proposal.change}. Required checks passed. Verify revision ${revised.revision}.`,
    createdAt: time,
    targets: [
      {
        questionId: question.id,
        workId: run.workId,
        revision: question.context.revision,
        application: 'not_required',
        evidence,
      },
    ],
  }
  message.answers.push(question.answer)
  ticket.status = 'resolved'
  ticket.queuedAt = null
  ticket.evidence.push(...evidence)
  resolution.verification = {
    context: { stepRunId: run.id, workId: run.workId, revision: ref.revision },
    outcome: 'pending',
    evidence,
  }
  save(state, thread)
  state.results.link(ref, ticket.id, true)
  const step = record.state.steps[reporter.stepId]
  if (!step || step.currentRunId !== reporter.id) conflict()
  if (entry.liveReporter) {
    const inputs = record.inputs?.[reporter.id]
    if (!inputs || inputs[proposal.artifactId] !== proposal.revision) conflict()
    inputs[proposal.artifactId] = revised.revision
    entry.verifier = reporter.id
  } else {
    const verifier: StepRun = {
      ...reporter,
      revision: run.revision,
      id: crypto.randomUUID(),
      status: 'pending',
      freshness: 'missing',
      startedAt: time,
      finishedAt: null,
    }
    entry.verifier = verifier.id
    record.runs.unshift(verifier)
    step.currentRunId = verifier.id
  }
  step.status = 'pending'
  step.freshness = 'missing'
  delete step.reason
}

// A passing tool is evidence for this revision. It never grants gate approval.
export function finishRepair(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  failure?: string,
) {
  const owner = Object.entries(record.repairs ?? {}).find(
    ([id, r]) => id === run.id || r.verifier === run.id,
  )
  if (!owner) return
  const [repairId, entry] = owner
  let stored: StoredResult
  try {
    stored = state.results.get(run.id)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') {
      // An interrupted tool awaiting Retry has no terminal failure.
      if (failure && entry.proposal) escalate(state, entry.ticketId, failure)
      return
    }
    throw error
  }
  const ref = stored.result.ref
  const original = state.executions.run(entry.original.stepRunId)
  state.tickets.atomic(() => {
    if (entry.proposal && run.id === repairId) {
      handBack(state, record, run, entry, stored)
      return
    }
    if (!entry.liveReporter) state.results.original(ref, entry.original)
    const thread = state.tickets.get(entry.ticketId)
    if (run.id === repairId && original.stepId !== run.stepId && !failure) {
      const reporter = record.state.steps[original.stepId]
      if (!reporter) conflict()
      const verifier: StepRun = {
        ...run,
        id: crypto.randomUUID(),
        stepId: original.stepId,
        status: 'pending',
        startedAt: new Date().toISOString(),
        finishedAt: null,
      }
      entry.verifier = verifier.id
      record.runs.unshift(verifier)
      reporter.currentRunId = verifier.id
      reporter.status = 'pending'
      reporter.reused = false
      reporter.freshness = 'missing'
      const row = record.preview.steps.find((s) => s.stepId === verifier.stepId)
      if (row) row.action = 'run'
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: ref.revision,
      }
      const resolution = thread.resolutions.at(-1)
      if (!resolution?.repair || resolution.repair.assignedTo !== run.stepId)
        conflict()
      const evidence = [{ kind: 'result', id: run.id, revision: ref.revision }]
      if (!resolution.verification)
        resolution.verification = { context, outcome: 'pending', evidence }
      thread.ticket.status = 'resolved'
      thread.ticket.updatedAt = verifier.startedAt
      thread.ticket.evidence.push(...evidence)
      state.tickets.put(thread)
      state.results.link(ref, entry.ticketId, true)
      return
    }
    verifyRepair(
      state,
      entry.ticketId,
      run,
      !failure && stored.approvable,
      failure,
    )
    if (entry.verifier === run.id) {
      const result = state.results.get(repairId).result
      state.results.link(
        result.ref,
        entry.ticketId,
        !!failure || !stored.approvable,
      )
    }
  })
}

// Either the consumer or the upstream approval may finish first.
export function reconcileConsumers(root: string, record: ExecutionRecord) {
  for (const [id, entry] of Object.entries(record.repairs ?? {})) {
    const repair = record.runs.find((r) => r.id === id)
    if (!entry.kept.length || repair?.status !== 'completed') continue
    entry.kept = entry.kept.filter((runId) => {
      const run = record.runs.find((r) => r.id === runId)
      if (!run) return false
      // In-work consumers were reconciled against the accepted local snapshot.
      if (entry.feedbackPrefix && run.workId === repair.workId) return true
      const current = record.state.steps[run.stepId]
      if (current?.currentRunId !== runId) return false
      if (run.status !== 'waiting') return true
      const inputs = record.inputs?.[runId]
      const step = record.flow.stages
        .flatMap((s) => s.steps)
        .find((s) => s.id === run.stepId)
      if (!inputs || !step) return true
      const changed = step.inputs.some(
        (input) =>
          input.invalidateOnChange &&
          Object.hasOwn(inputs, input.id) &&
          fingerprint(root, artifact(record.flow, input.id)) !==
            inputs[input.id],
      )
      if (changed) {
        run.status = 'skipped'
        run.finishedAt = new Date().toISOString()
        run.freshness = current.freshness = 'stale'
        current.currentRunId = null
        current.status = 'pending'
        delete current.reason
      }
      return false
    })
  }
}
