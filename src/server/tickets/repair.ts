import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { RepairPreview, ReviewApi } from '../../api/review'
import type { Ticket, TicketContext } from '../../api/tickets'
import type { ResolvedFlow, StepInstanceId } from '../../api/workflow'
import { fingerprint as inputFingerprint } from '../artifacts/evidence'
import { artifact, fresh, reader } from '../artifacts/results'
import { buildView } from '../artifacts/views'
import type { DefinitionStore } from '../definitions/workflow'
import { delegation } from '../engine/plan'
import { ownsSlot, type scheduler } from '../engine/scheduler'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import {
  repairQuestion,
  repairTicket,
  type Thread,
} from '../persistence/ticket-store'
import { gitTarget } from '../workspace/git-target'
import { settings } from '../workspace/settings'
import { save } from './questions'

function blocked(message: string): never {
  throw new ApiError('BLOCKED', message)
}
function changed(): never {
  throw new ApiError(
    'CONFLICT',
    'Repair context or evidence changed. Preview again.',
  )
}

function downstream(flow: ResolvedFlow, start: StepInstanceId) {
  const seen = new Set([start])
  for (const id of seen) {
    for (const edge of flow.dependencies)
      if (edge.from === id) seen.add(edge.to)
  }
  seen.delete(start)
  return seen
}

// Route validation is independent of the decision to authorize dispatch.
export function repairStep(
  flow: ResolvedFlow,
  ticket: Ticket,
  original: StoredResult,
): StepInstanceId {
  return route(flow, ticket, original)
}

export function route(
  flow: ResolvedFlow,
  ticket: Ticket,
  original: { flow: ResolvedFlow['key']; result: { stepId: StepInstanceId } },
  assignedArtifact?: string,
) {
  if (!same(ticket.flow, flow.key) || !same(ticket.flow, original.flow))
    changed()
  const { recipient, requester } = ticket
  if (recipient.type !== 'step') blocked('Assign the repair to a step.')
  const steps = flow.stages.flatMap((s) => s.steps)
  const step = steps.find((s) => s.id === recipient.stepId)
  if (!step) blocked('The repair recipient is not active in this flow.')
  const target = ticket.feedback?.target
  const handback = requester.type === 'step'
  if (handback) {
    if (
      requester.stepId !== original.result.stepId ||
      !steps.some((s) => s.id === requester.stepId) ||
      !downstream(flow, step.id).has(requester.stepId)
    )
      blocked('A handback must go to a dependency of the reporting step.')
  } else if (target?.kind !== 'output' && step.id !== original.result.stepId)
    blocked('Step and log feedback must return to the reviewed step.')

  const writes = new Set([...step.outputs, ...step.modifies])
  const writable = (id: string) => {
    const artifact = flow.artifacts.find((a) => a.id === id)
    if (!artifact) return false
    const source = artifact.source
    if (source.kind === 'supplied' && !source.writable) return false
    return (
      (source.kind === 'output' &&
        source.stepId === step.id &&
        step.outputs.includes(id)) ||
      (step.modifies.includes(id) && artifact.modifiers.includes(step.id))
    )
  }
  const selected =
    assignedArtifact ??
    (target?.kind === 'output' ? target.artifactId : undefined)
  if (selected !== undefined) {
    if (!writable(selected))
      blocked('The recipient cannot write the selected artifact.')
  } else if (handback) {
    const named = ticket.evidence
      .filter((e) => e.kind === 'artifact')
      .map((e) => e.id)
    if (named.length ? !named.every(writable) : ![...writes].some(writable))
      blocked('Identify a writable artifact for this handback.')
  } else if ([...writes].some((id) => !writable(id)))
    blocked('The step cannot write its declared repair outputs.')
  return step.id
}

export function precedingWorkRepairBlock(
  record: ExecutionRecord,
  source: StepRun,
  recipient: StepInstanceId,
) {
  const chain = record.workChains?.[source.workId]
  if (
    chain &&
    !chain.published &&
    chain.steps[chain.entries.length] === source.stepId &&
    source.revision === chain.head &&
    chain.steps[chain.entries.length - 1] !== recipient &&
    chain.steps.slice(0, chain.entries.length - 1).includes(recipient)
  )
    return `Repairing ${recipient} would invalidate the accepted steps before ${source.stepId}. Review the proposed change and rerun the affected steps before publishing this work.`
}

export function stepProposal(
  root: string,
  record: ExecutionRecord,
  ticket: Ticket,
  request: {
    recipient: string
    artifact: string
    reason: string
    change: string
  },
  extraRounds = 0,
): NonNullable<Ticket['proposal']> {
  const { context } = ticket
  const source = record.runs.find((r) => r.id === context.stepRunId)
  const grant = record.state.delegation.find(
    (row) => row.stepId === request.recipient,
  )
  if (
    !source ||
    !grant ||
    ticket.requester.type !== 'step' ||
    ticket.evidence[0]?.kind !== 'step_ticket' ||
    source.executionId !== ticket.executionId ||
    record.state.execution.id !== ticket.executionId ||
    source.workId !== context.workId ||
    source.revision !== context.revision ||
    record.state.steps[source.stepId]?.currentRunId !== source.id ||
    !record.state.steps[grant.stepId] ||
    record.state.steps[grant.stepId]?.status === 'skipped'
  )
    blocked('No active repair assignment for this checkout.')
  const recipient = { type: 'step' as const, stepId: grant.stepId }
  route(
    record.flow,
    { ...ticket, recipient },
    { flow: record.flow.key, result: { stepId: source.stepId } },
    request.artifact,
  )
  const revision = record.inputs?.[source.id]?.[request.artifact]
  if (
    !revision ||
    !ticket.evidence.some(
      (e) =>
        e.kind === 'artifact' &&
        e.id === request.artifact &&
        e.revision === revision,
    )
  )
    blocked('The proposed artifact is not a cited input.')
  const expected = join(root, '.q3studio', 'state', 'worktrees', source.workId)
  if (
    source.worktree !== expected ||
    realpathSync(expected) !== expected ||
    !lstatSync(join(expected, '.git')).isFile()
  )
    changed()
  if (ticket.requester.stepId !== source.stepId) changed()
  if (
    inputFingerprint(
      source.worktree,
      artifact(record.flow, request.artifact),
    ) !== revision
  )
    changed()
  const workBlock = precedingWorkRepairBlock(record, source, grant.stepId)
  if (workBlock) blocked(workBlock)
  const limit = record.settings?.find(
    ([, f]) => f.path[0] === 'tickets' && f.path[1] === 'max_repair_rounds',
  )?.[1].value
  if (
    ticket.repairRounds >=
    (typeof limit === 'number' ? limit : 5) + extraRounds
  )
    blocked('Repair limit reached.')
  return {
    recipient: grant.stepId,
    artifactId: request.artifact,
    revision,
    reason: request.reason,
    change: request.change,
    mode: grant.gate,
  }
}

// A runner already executing a repair may describe the proposed change. The
// original dispatch grant, gate and verification requirements remain immutable.
export function proposeAssignedRepair(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  request: Parameters<typeof stepProposal>[3],
) {
  const assignment = record.repairs?.[run.id]
  if (!assignment || request.recipient !== run.stepId) changed()
  const thread = state.tickets.get(assignment.ticketId)
  const { ticket } = thread
  const target = ticket.feedback?.target
  const assigned =
    assignment.proposal?.artifactId ??
    (target?.kind === 'output' ? target.artifactId : undefined)
  if (
    (assigned && assigned !== request.artifact) ||
    (assignment.proposal &&
      (!ticket.proposal ||
        ticket.proposal.artifactId !== assigned ||
        ticket.proposal.revision !== assignment.proposal.revision ||
        ticket.proposal.recipient !== run.stepId)) ||
    ticket.recipient.type !== 'step' ||
    ticket.recipient.stepId !== run.stepId
  )
    changed()
  const source = record.runs.find((r) => r.id === assignment.original.stepRunId)
  if (!source) changed()
  route(
    record.flow,
    ticket,
    { flow: record.flow.key, result: { stepId: source.stepId } },
    request.artifact,
  )
  thread.messages.push({
    id: randomUUID(),
    ticketId: ticket.id,
    sender: ticket.recipient,
    recipients: [ticket.requester],
    mentions: [],
    answers: [],
    createdAt: new Date().toISOString(),
    context: { stepRunId: run.id, workId: run.workId, revision: run.revision },
    content: `Proposed repair: ${request.artifact} by ${request.recipient}\n${request.reason}\n${request.change}`,
  })
  save(state, thread)
}

export function proposalSource(
  state: ProjectState,
  record: ExecutionRecord,
  thread: Thread,
) {
  const { ticket } = thread
  const question = repairQuestion(thread)
  const proposal = ticket.proposal
  if (
    !proposal ||
    proposal.runId ||
    ticket.status !== 'in-progress' ||
    ticket.escalation ||
    ticket.recipient.type !== 'step' ||
    ticket.recipient.stepId !== proposal.recipient ||
    !question ||
    thread.questions.some(
      (q) => q !== question && q.status === 'open' && q.blocking,
    )
  )
    changed()
  const checked = stepProposal(
    state.root,
    record,
    repairTicket(thread),
    {
      ...proposal,
      artifact: proposal.artifactId,
    },
    thread.allowance?.repair,
  )
  if (checked.mode !== proposal.mode || checked.revision !== proposal.revision)
    changed()
  const run = record.runs.find((r) => r.id === question.context.stepRunId)
  if (!run || !ownsSlot(record.state.execution.status)) changed()
  if (question.status !== 'open') changed()
  const invocation = state.tools
    .invocations(run.id)
    .find((i) => i.id === question.evidence[0]?.id)
  const live =
    invocation?.waitingQuestion?.questionId === question.id &&
    invocation.status === 'waiting'
  if (
    run.status === 'running' ||
    record.state.steps[proposal.recipient]?.status === 'running'
  )
    blocked('Wait for the running invocation to finish.')
  if (!live) {
    const stored = state.results.get(run.id)
    if (
      stored.commit ||
      stored.result.approval ||
      stored.result.repairStarted ||
      stored.workId !== run.workId ||
      !fresh(run.worktree, record.flow, stored)
    )
      changed()
    return { proposal, run, ref: stored.result.ref, live: false }
  }
  return {
    proposal,
    run,
    ref: { stepRunId: run.id, revision: run.revision },
    live: true,
  }
}

function sameContext(a: TicketContext, b: TicketContext) {
  return (
    a.stepRunId === b.stepRunId &&
    a.workId === b.workId &&
    a.revision === b.revision
  )
}

function reviewedResult(
  root: string,
  state: ProjectState,
  { ticket, questions, resolutions }: Thread,
) {
  const { feedback, context } = ticket
  if (
    ticket.status === 'done' ||
    ticket.escalation ||
    questions.some((q) => q.blocking && q.status === 'open') ||
    ticket.openQuestions.some(
      (id) => !questions.some((q) => q.id === id && q.ticketId === ticket.id),
    )
  )
    blocked('Resolve the outstanding repair decision first.')
  const latest = resolutions.at(-1)
  let assignedArtifact: string | undefined
  if (feedback) {
    const decision = feedback.decision
    if (
      ticket.requester.type !== 'user' ||
      decision?.outcome !== 'repair' ||
      !decision.reason.trim() ||
      !['in-progress', 're-open'].includes(ticket.status) ||
      Boolean(feedback.repairRunId) !== (ticket.status === 're-open')
    )
      blocked('Record an explicit repair decision before scheduling a repair.')
    if (
      decision.ticketId !== ticket.id ||
      !sameContext(decision.context, context)
    )
      changed()
  } else {
    const assignment = latest?.repair
    if (
      ticket.requester.type !== 'step' ||
      ticket.recipient.type !== 'step' ||
      !assignment?.handback ||
      !assignment.artifactId.trim() ||
      !latest ||
      (latest.verification !== null &&
        latest.verification.outcome !== 'pending')
    )
      blocked('A pending authorized handback is required.')
    if (
      latest.ticketId !== ticket.id ||
      assignment.assignedTo !== ticket.recipient.stepId ||
      !sameContext(assignment.context, context) ||
      (latest.verification &&
        !sameContext(latest.verification.context, context))
    )
      changed()
    assignedArtifact = assignment.artifactId
  }
  const first = state.executions.run(context.stepRunId)
  const initial = state.results.get(first.id)
  const markers = ticket.evidence.filter((e) => e.kind === 'result')
  if (
    first.workId !== context.workId ||
    first.executionId !== ticket.executionId ||
    initial.workId !== first.workId ||
    initial.executionId !== first.executionId ||
    !same(initial.flow, ticket.flow) ||
    initial.result.stepId !== first.stepId ||
    context.revision !== first.revision ||
    (ticket.requester.type === 'step' &&
      ticket.requester.stepId !== first.stepId) ||
    (markers.length && !markers.some((e) => e.id === first.id)) ||
    markers.some(
      (e) => e.id === first.id && e.revision !== initial.result.ref.revision,
    )
  )
    changed()
  const target = feedback?.target
  if (target?.kind === 'output') {
    const index = initial.result.outputs.findIndex(
      (o) =>
        o.artifactId === target.artifactId &&
        o.revision === target.artifactRevision,
    )
    const data = initial.evidence[index]
    if (
      !data ||
      data.revision !== target.artifactRevision ||
      !Object.hasOwn(data.hashes, target.path)
    )
      changed()
    const item = target.item
    if (item) {
      const file = data.files.find((f) => f.path === target.path)
      if (!file) changed()
      const flow = state.executions.get(first.executionId).flow
      const { view } = buildView(
        artifact(flow, target.artifactId),
        [file],
        reader(root, [data]),
      )
      const rows =
        view.kind === 'table'
          ? view.rows.items
          : view.kind === 'sections'
            ? view.sections.items
            : []
      if (
        !rows.some(
          (row) => row.id === item.itemId && row.revision === item.itemRevision,
        )
      )
        changed()
    }
  } else if (target?.kind === 'log') {
    const invocation = state.tools.invocation(target.invocationId)
    if (invocation.stepRunId !== first.id) changed()
    if (target.toolCallId !== undefined) {
      if (!invocation.toolCallIds.includes(target.toolCallId)) changed()
      const call = state.tools.call(target.toolCallId)
      if (
        call.taskInvocationId !== invocation.id ||
        call.executionId !== first.executionId ||
        call.stepId !== first.stepId
      )
        changed()
    }
  }

  const original = feedback?.repairRunId
    ? state.results.get(feedback.repairRunId)
    : initial
  const run = state.executions.run(original.result.ref.stepRunId)
  const record = state.executions.get(run.executionId)
  if (feedback?.repairRunId) {
    const pass = latest?.verification?.context ?? latest?.repair?.context
    if (
      !pass ||
      pass.stepRunId !== run.id ||
      pass.workId !== run.workId ||
      pass.revision !== original.result.ref.revision ||
      markers.some((e) => e.id === run.id && e.revision !== pass.revision) ||
      (latest?.repair &&
        (latest.repair.assignedTo !== run.stepId ||
          !sameContext(latest.repair.context, pass))) ||
      latest?.ticketId !== ticket.id ||
      run.stepId !== first.stepId ||
      (record.repairs?.[run.id] &&
        record.repairs[run.id]?.ticketId !== ticket.id)
    )
      changed()
  }
  if (
    original.result.repairStarted ||
    original.workId !== run.workId ||
    original.executionId !== run.executionId ||
    original.result.stepId !== run.stepId ||
    !same(original.flow, ticket.flow) ||
    !same(record.flow.key, ticket.flow) ||
    record.state.steps[run.stepId]?.currentRunId !== run.id ||
    run.status === 'running'
  )
    changed()
  return { original, run, record, assignedArtifact }
}

export function repairs(
  root: string,
  state: ProjectState,
  engine: ReturnType<typeof scheduler>,
  definitions: DefinitionStore,
): Pick<ReviewApi, 'previewRepair' | 'confirmRepair'> {
  const previews = new Map<string, { ticketId: string; fingerprint: string }>()
  const home = resolve(
    process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio'),
  )
  const config = settings(root, home, state)
  const manual = new Map<string, { ticketId: string; key: string }>()
  function proposalPlan(ticketId: string) {
    const record = state.executions.latest()
    const thread = state.tickets.get(ticketId)
    if (!record) changed()
    const { proposal, live, ref } = proposalSource(state, record, thread)
    if (proposal.mode !== 'manual')
      blocked('This proposal does not require manual confirmation.')
    const preview: Omit<RepairPreview, 'id'> = {
      ticketId,
      result: ref,
      ...(live ? { source: 'invocation' as const } : {}),
      affectedRuns: [],
      repair: { kind: 'active', executionId: record.state.execution.id },
    }
    const key = JSON.stringify([
      state.session.id,
      preview,
      thread.ticket,
      record.definitionsHash,
      record.settingsHash,
    ])
    return { preview, key }
  }
  async function plan(ticketId: string) {
    const target = await gitTarget(root)
    const thread = state.tickets.get(ticketId)
    const { ticket } = thread
    if (ticket.id !== ticketId) changed()
    const { original, run, record, assignedArtifact } = reviewedResult(
      root,
      state,
      thread,
    )
    const current = state.executions.latest()
    const active =
      current && ownsSlot(current.state.execution.status) ? current : null
    const owner = active && same(active.flow.key, ticket.flow) ? active : null
    const captured = active ? null : definitions.captureFlow(ticket.flow)
    const flow = owner?.flow ?? captured?.flow ?? record.flow
    const stepId = route(flow, ticket, original, assignedArtifact)
    const required = [...new Set([stepId, run.stepId])]
    const authority = required.map((id) =>
      owner?.state.delegation.find((row) => row.stepId === id),
    )
    let repair: RepairPreview['repair']
    if (active) {
      const { id, status } = active.state.execution
      repair =
        authority.every(Boolean) &&
        required.every((id) => {
          const row = owner?.state.steps[id]
          return row && row.status !== 'running'
        })
          ? { kind: 'active', executionId: id }
          : { kind: 'blocked', executionId: id, status }
    } else {
      const steps = flow.stages.flatMap((s) => s.steps)
      repair = {
        kind: 'new',
        delegation: required.map((id) => {
          const step = steps.find((s) => s.id === id)
          if (!step) changed()
          const { action, ...grant } = delegation(id, step.gate, 'run')
          return grant
        }),
      }
    }
    if (repair.kind !== 'blocked') {
      if ('blocker' in target) blocked(target.blocker.message)
      if (
        record.target.branch !== target.branch ||
        (owner && owner.target.branch !== target.branch)
      )
        blocked('Check out the execution target branch before repairing.')
      const directory = original.commit ? root : run.worktree
      if (!original.commit) {
        try {
          if (
            directory !==
              join(root, '.q3studio', 'state', 'worktrees', run.workId) ||
            realpathSync(directory) !== directory ||
            !lstatSync(join(directory, '.git')).isFile()
          )
            changed()
        } catch {
          changed()
        }
      }
      if (!fresh(directory, record.flow, original)) changed()
    }
    const descendants = downstream(flow, stepId)
    const affectedRuns = (owner?.runs ?? [])
      .filter(
        (r) =>
          r.status === 'running' &&
          descendants.has(r.stepId) &&
          owner?.state.steps[r.stepId]?.currentRunId === r.id,
      )
      .map((r) => ({ stepId: r.stepId, stepRunId: r.id }))
    const result = original.result.ref
    const preview = { ticketId, result, repair, affectedRuns }
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          preview,
          session: state.session.id,
          ticket,
          assignment: thread.resolutions.at(-1),
          stepId,
          authority,
          commit: original.commit,
          revision: run.revision,
          workId: run.workId,
          target,
          flow,
          definitions:
            captured?.documents.map((doc) => [doc.key, doc.revision]) ??
            owner?.definitionsHash,
          settings: active
            ? active.settingsHash
            : (await config.get('user')).revision,
        }),
      )
      .digest('hex')
    return { preview, original, ticket, stepId, fingerprint }
  }
  return {
    async previewRepair(ticketId) {
      if (state.tickets.get(ticketId).ticket.proposal) {
        const { preview, key } = proposalPlan(ticketId)
        const id = randomUUID()
        if (manual.size >= 32) manual.delete(manual.keys().next().value ?? '')
        manual.set(id, { ticketId, key })
        return { ...preview, id }
      }
      const { preview, fingerprint } = await plan(ticketId)
      const id = randomUUID()
      if (previews.size >= 32)
        previews.delete(previews.keys().next().value ?? '')
      previews.set(id, { ticketId, fingerprint })
      return { ...preview, id }
    },
    async confirmRepair({ previewId, affectedRuns: choice }) {
      const authorized = manual.get(previewId)
      if (authorized) {
        manual.delete(previewId)
        if (
          choice !== undefined ||
          proposalPlan(authorized.ticketId).key !== authorized.key
        )
          changed()
        return engine.confirmProposal(authorized.ticketId)
      }
      const saved = previews.get(previewId)
      if (!saved) changed()
      const { preview, ticket, original, stepId, fingerprint } = await plan(
        saved.ticketId,
      ).catch(() => {
        previews.delete(previewId)
        changed()
      })
      if (
        previews.get(previewId) !== saved ||
        fingerprint !== saved.fingerprint
      ) {
        previews.delete(previewId)
        changed()
      }
      const { repair, affectedRuns } = preview
      if (repair.kind === 'blocked')
        blocked('Pause the conflicting execution and preview the repair again.')
      if (
        (choice !== undefined || affectedRuns.length) &&
        choice !== 'stop' &&
        choice !== 'keep_running'
      )
        throw new ApiError(
          'VALIDATION_ERROR',
          'Choose whether to stop affected runs or keep them running.',
        )
      previews.delete(previewId)
      return engine.repair(
        ticket,
        original,
        stepId,
        affectedRuns,
        choice,
        repair.kind === 'active' ? repair.executionId : undefined,
      )
    },
  }
}
