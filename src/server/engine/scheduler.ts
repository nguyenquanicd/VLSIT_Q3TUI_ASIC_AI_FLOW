import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ApiError } from '../../api/error'
import type {
  ExecuteResult,
  ExecutionState,
  StepRun,
  StepStatus,
  TaskInvocation,
} from '../../api/execution'
import type { ResultRef } from '../../api/review'
import type { SettingsApi, SettingsView } from '../../api/settings'
import {
  changedSettings,
  effectiveSettings,
} from '../../api/settings-validation'
import type { DefinitionDocument, ResolvedFlow } from '../../api/workflow'
import { fingerprint } from '../artifacts/evidence'
import { artifact, finishResult, fresh } from '../artifacts/results'
import { pinModelFiles } from '../definitions/resources'
import type { DefinitionStore } from '../definitions/workflow'
import {
  detachedRepair,
  detachedRepairReview,
  type ExecutionRecord,
  type ExecutionStore,
  unpublishedParent,
} from '../persistence/execution-store'
import type { ModelCheckpoint } from '../persistence/model-store'
import type { ProjectState } from '../persistence/project-state'
import { repairTicket } from '../persistence/ticket-store'
import { requestMergeRepair } from '../tickets/merge'
import { escalate } from '../tickets/questions'
import { onOutputConflict } from '../workspace/acceptance'
import { prepareWorktree } from '../workspace/worktrees'
import { advanceBranches, pinApprovedReturn } from './branch-policy'
import { omittedController } from './branch-routing'
import { signature } from './definition-update'
import { delegation, isForkReader, readySteps } from './plan'
import type { executionPreviews } from './previews'
import {
  finishRepair,
  proposalAdmission,
  type RepairRequest,
  reconcileConsumers,
  reserveProposal,
  reserveRepair,
  verifyWorkDispatch,
} from './repair-run'
import {
  admittedStep,
  outsideSelection,
  requireAdmittedStep,
  verifySelectedInputs,
} from './selective-plan'
import { repairOwners, selectTickets } from './step-queue'
import { changedTools, resourcesFresh } from './tool-resources'

type Plans = ReturnType<typeof executionPreviews>
type Outcome =
  | { status: 'yielded' }
  | { status: 'blocked' | 'failed' | 'waiting'; reason: string }
  | { status: 'completed' }
export type Dispatch = (
  run: StepRun,
  record: ExecutionRecord,
  signal: AbortSignal,
) => Promise<Outcome>
const now = () => new Date().toISOString()
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
function capture(config: SettingsView) {
  if (config.layer !== 'user')
    throw new ApiError('CONFLICT', 'User settings unavailable.')
  return effectiveSettings(config.fields, config.connections)
}
function definitionStructure(flow: ResolvedFlow) {
  const steps = flow.stages.flatMap((s) =>
    s.steps.map(({ displayName, description, internetAccess, ...step }) => ({
      ...step,
      // Keep the old hash for captures that predate this default-deny field.
      ...(internetAccess === true && { internetAccess }),
    })),
  )
  return [steps, flow.dependencies, flow.artifacts]
}
function definitionHash(flow: ResolvedFlow, documents: DefinitionDocument[]) {
  const bodies = documents
    .filter((d) => d.key.kind === 'step')
    .map((d) =>
      d.content.replace(/^---\s*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, ''),
    )
  return hash([...definitionStructure(flow), bodies])
}
function progress(state: ExecutionState) {
  const result = {
    total: 0,
    completed: 0,
    running: 0,
    waiting: 0,
    blocked: 0,
    failed: 0,
    pending: 0,
    paused: 0,
    skipped: 0,
  }
  for (const step of Object.values(state.steps)) {
    result.total++
    result[step.status]++
  }
  state.execution.progress = result
  return result
}
function log(record: ExecutionRecord, message: string, run?: StepRun) {
  record.activities.unshift({
    id: crypto.randomUUID(),
    timestamp: now(),
    executionId: record.state.execution.id,
    level:
      run?.status === 'failed'
        ? 'error'
        : run?.status === 'blocked'
          ? 'warning'
          : 'info',
    message,
    stepId: run?.stepId,
    stepRunId: run?.id,
  })
}
export function ownsSlot(
  status: string,
): status is 'running' | 'waiting' | 'blocked' {
  return status === 'running' || status === 'waiting' || status === 'blocked'
}
function suspend(record: ExecutionRecord, message: string) {
  const { state } = record
  for (const run of record.runs) {
    if (run.status !== 'running') continue
    run.status = 'paused'
    const step = state.steps[run.stepId]
    if (step?.currentRunId === run.id) step.status = 'paused'
  }
  delete record.ticketPasses
  state.execution.status = 'paused'
  state.execution.reason = message
  progress(state)
  log(record, message)
}

// Compare active work, not every historic run or a repair sharing this checkout.
export function competingWork(
  record: ExecutionRecord,
  incoming: StepRun,
  state: ProjectState,
): StepRun[] {
  const steps = new Map(
    record.flow.stages.flatMap((stage) =>
      stage.steps.map((step) => [step.id, step] as const),
    ),
  )
  const step = steps.get(incoming.stepId)
  if (!step) return []
  const affected = new Set([
    ...step.outputs,
    ...step.modifies,
    ...step.inputs.map((input) => input.id),
  ])
  return record.runs.filter((other) => {
    if (
      other.workId === incoming.workId ||
      (record.state.steps[other.stepId]?.currentRunId !== other.id &&
        !detachedRepair(state, record, other)) ||
      !['running', 'waiting', 'paused', 'blocked', 'pending'].includes(
        other.status,
      )
    )
      return false
    const writer = steps.get(other.stepId)
    if (!writer) return false
    const proposal = record.repairs?.[other.id]?.proposal
    const writes = proposal
      ? [proposal.artifactId]
      : [...writer.outputs, ...writer.modifies]
    return writes.some((id) => affected.has(id))
  })
}

function recheckReusedReaders(
  state: ProjectState,
  record: ExecutionRecord,
  refs: ResultRef[],
) {
  // The accepted result describes the published bytes even when the primary
  // checkout is on another branch.
  const published = new Map(
    refs.flatMap((ref) =>
      state.results
        .get(ref.stepRunId, ref.revision)
        .result.outputs.map(({ artifactId, revision }) => [
          artifactId,
          revision,
        ]),
    ),
  )
  if (!published.size) return
  const planned = new Set(record.preview.steps.map(({ stepId }) => stepId))
  const definitions = new Map(
    record.flow.stages.flatMap(({ steps }) =>
      steps.map((s) => [s.id, s] as const),
    ),
  )
  for (const row of record.preview.steps) {
    const reader = record.state.steps[row.stepId]
    if (
      row.action !== 'reuse' ||
      reader?.status !== 'skipped' ||
      !reader.reused ||
      !reader.currentRunId
    )
      continue
    const definition = definitions.get(row.stepId)
    if (!definition) continue
    const watched = definition.inputs.filter(
      ({ id, invalidateOnChange }) =>
        invalidateOnChange &&
        published.has(id) &&
        !definition.modifies.includes(id),
    )
    if (!watched.length) continue
    const { inputs } = state.results.get(reader.currentRunId)
    if (
      !watched.some(
        ({ id }) =>
          Object.hasOwn(inputs, id) && inputs[id] !== published.get(id),
      )
    )
      continue
    if (record.preview.scope.type === 'selected') {
      reader.reused = false
      reader.freshness = 'stale'
      reader.status = 'blocked'
      reader.reason = `Reused inputs changed for ${row.stepId}. Preview a new execution.`
      continue
    }
    const missing = record.flow.dependencies.find(
      ({ from, to }) =>
        to === row.stepId &&
        !planned.has(from) &&
        !Object.hasOwn(record.reusedPrerequisites ?? {}, from),
    )
    row.action = 'run'
    reader.currentRunId = null
    reader.reused = false
    reader.freshness = 'stale'
    reader.status = missing ? 'blocked' : 'pending'
    if (missing)
      reader.reason = `Required prerequisite outside the execution plan: ${missing.from}.`
    else delete reader.reason
  }
}

export function checkpointApproval(
  project: ProjectState,
  ref: ResultRef,
  commit: string,
) {
  const store = project.executions
  const runId = ref.stepRunId
  const record = store.latest()
  const run = record?.runs.find((r) => r.id === runId)
  const step = run && record?.state.steps[run.stepId]
  if (
    !record ||
    !run ||
    !step ||
    (step.currentRunId !== run.id &&
      !detachedRepairReview(project, record, run)) ||
    run.status !== 'waiting' ||
    (!ownsSlot(record.state.execution.status) &&
      record.state.execution.status !== 'paused')
  )
    throw new ApiError('CONFLICT', 'Step is no longer awaiting approval.')
  record.target.commit = commit
  const data = project.results.get(runId, ref.revision)
  const decision = data.result.branch
  if (decision) run.branch = decision
  else delete run.branch
  const fork = record.forks?.[runId]
  if (fork) fork.merged = true
  run.finishedAt = now()
  run.status = 'completed'
  if (step.currentRunId === run.id) pinApprovedReturn(record, run, data)
  run.freshness = 'fresh'
  if (step.currentRunId === run.id) {
    step.status = run.status
    step.freshness = run.freshness
    delete step.reason
  }
  log(record, 'Step approved.', run)
  const work = record.workChains?.[run.workId]
  if (work?.published) {
    for (const entry of work.entries) {
      if (entry.ref.stepRunId !== runId) {
        const accepted = record.runs.find(
          ({ id }) => id === entry.ref.stepRunId,
        )
        if (accepted) log(record, 'Work published.', accepted)
      }
    }
    recheckReusedReaders(
      project,
      record,
      work.entries.map((entry) => entry.ref),
    )
  } else recheckReusedReaders(project, record, [ref])
  // Stopped calls retain their evidence. Replacements start at the accepted revision.
  for (const id of record.repairs?.[run.id]?.stopped ?? []) {
    const old = record.runs.find((r) => r.id === id)
    const waiting = old && record.state.steps[old.stepId]
    if (waiting?.currentRunId !== id || waiting.status !== 'paused') continue
    waiting.currentRunId = null
    waiting.status = 'pending'
    waiting.freshness = 'stale'
    delete waiting.reason
  }
  const p = progress(record.state)
  if (
    p.completed + p.skipped === p.total &&
    !Object.keys(record.branchPending ?? {}).length &&
    !Object.keys(record.branchResets ?? {}).length &&
    !Object.keys(record.branchQueued ?? {}).length &&
    !record.runs.some(
      (other) =>
        other.branch &&
        other.status === 'completed' &&
        record.state.steps[other.stepId]?.currentRunId === other.id &&
        !record.branchApplied?.[other.id],
    ) &&
    !record.runs.some((other) => detachedRepairReview(project, record, other))
  ) {
    record.state.execution.status = 'completed'
    record.state.execution.finishedAt = run.finishedAt
    delete record.state.execution.reason
  }
  store.save(record)
}

async function unavailable(
  run: StepRun,
  record: ExecutionRecord,
): Promise<Outcome> {
  const step = record.flow.stages
    .flatMap((s) => s.steps)
    .find((s) => s.id === run.stepId)
  const task = step?.tasks[0]
  const reason =
    task?.type === 'llm'
      ? 'Model execution is unavailable.'
      : task?.type === 'tool'
        ? 'Tool execution is unavailable.'
        : 'Step runner is unavailable.'
  return { status: 'blocked', reason }
}

function executionRecord({
  preview,
  flow,
  documents,
  target,
  config,
  previous,
  toolResources,
  selectiveEvidence,
}: Pick<
  Awaited<ReturnType<Plans['confirm']>>,
  | 'preview'
  | 'flow'
  | 'documents'
  | 'target'
  | 'config'
  | 'previous'
  | 'toolResources'
  | 'selectiveEvidence'
>) {
  const captured = capture(config)
  const capacity = captured.get(
    JSON.stringify(['execution', 'max_parallel_worktrees']),
  )?.value
  if (
    typeof capacity !== 'number' ||
    !Number.isSafeInteger(capacity) ||
    capacity < 1
  )
    throw new ApiError('VALIDATION_ERROR', 'Invalid worktree limit.')
  const id = crypto.randomUUID()
  const steps: ExecutionState['steps'] = {}
  for (const row of preview.steps) {
    const reused = row.action === 'reuse'
    steps[row.stepId] = {
      status: reused ? 'skipped' : 'pending',
      freshness: reused ? 'fresh' : 'missing',
      currentRunId: reused ? (previous?.get(row.stepId) ?? null) : null,
      reused,
    }
  }
  const reusedPrerequisites = Object.fromEntries(
    flow.dependencies.flatMap(({ from, to }) => {
      if (Object.hasOwn(steps, from) || !steps[to]?.reused) return []
      const runId = previous?.get(from)
      return runId ? [[from, runId] as const] : []
    }),
  )
  const state: ExecutionState = {
    execution: {
      id,
      mode: preview.mode,
      flow: preview.flow,
      scope: preview.scope,
      status: 'running',
      startedAt: now(),
      finishedAt: null,
      progress: {
        total: 0,
        completed: 0,
        running: 0,
        blocked: 0,
        failed: 0,
        skipped: 0,
        waiting: 0,
        paused: 0,
        pending: 0,
      },
    },
    steps,
    delegation: preview.steps.map(
      ({ action, reason, ...delegation }) => delegation,
    ),
  }
  progress(state)
  const record: ExecutionRecord = {
    state,
    flow,
    target,
    preview,
    selectiveEvidence,
    ...(Object.keys(reusedPrerequisites).length ? { reusedPrerequisites } : {}),
    toolResources,
    toolFields: config.fields
      .filter((f) => f.path[0] === 'tools')
      .map(({ path, effective }) => ({ path, effective })),
    settingsHash: hash([...captured]),
    settings: [...captured],
    definitionsHash: definitionHash(flow, documents),
    documents,
    capacity,
    runs: [],
    activities: [],
    version: 0,
  }

  return record
}

export function scheduler(
  root: string,
  store: ExecutionStore,
  plans: Plans,
  definitions: DefinitionStore,
  settings: SettingsApi,
  notify: () => void,
  dispatch: Dispatch = unavailable,
  project?: ProjectState,
  dispatchTicket?: (ticketId: string, signal: AbortSignal) => Promise<void>,
) {
  const jobs = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >()
  const recovered = store.latest()
  if (recovered && ownsSlot(recovered.state.execution.status)) {
    suspend(recovered, 'Server restarted. Resume explicitly to continue.')
    store.save(recovered)
    notify()
  }

  async function checkStale(strict = false) {
    const record = store.latest()
    if (record?.state.execution.status !== 'paused') return false
    let reason: string | undefined
    try {
      const { flow, documents } = definitions.captureFlow(
        record.state.execution.flow,
      )
      if (
        // Keep the persisted capture hash for repair identity. Resume compares
        // the effective structure and instructions on each side instead.
        hash(definitionStructure(flow)) !==
          hash(definitionStructure(record.flow)) ||
        flow.stages.some((stage) =>
          stage.steps.some(
            (step) =>
              signature(record.flow, record.documents ?? [], [], step.id) !==
              signature(flow, documents, [], step.id),
          ),
        )
      )
        reason = 'Resolved workflow or step instructions changed.'
      const config = capture(await settings.get('user'))
      const fields = changedSettings(new Map(record.settings), config)
      if (fields.length)
        reason = `Settings changed: ${fields.map((p) => p.join('.')).join(', ')}`
      if (!reason) reason = changedTools(root, record, store)
    } catch (error) {
      if (strict) throw error
      return false
    }
    if (!reason) return false
    record.state.execution = {
      ...record.state.execution,
      status: 'stale',
      reason,
    }
    log(record, reason)
    store.save(record)
    notify()
    return true
  }

  let stopping = false
  const detachConflict =
    project &&
    onOutputConflict(root, (run, head, paths, apply) => {
      const record = store.latest()
      const current = record?.runs.find((r) => r.id === run.id)
      const row = record?.state.steps[run.stepId]
      const step = record?.flow.stages
        .flatMap((stage) => stage.steps)
        .find((s) => s.id === run.stepId)
      if (
        !record ||
        !step ||
        stopping ||
        !ownsSlot(record.state.execution.status) ||
        !current ||
        current.status !== 'waiting' ||
        current.worktree !== run.worktree ||
        current.revision !== run.revision ||
        row?.currentRunId !== run.id ||
        current.freshness === 'stale' ||
        row.freshness === 'stale' ||
        project.integration.pending()
      )
        return
      const data = project.results.get(run.id)
      const { ref } = data.result
      if (
        data.commit ||
        data.result.repairStarted ||
        data.result.blockingTickets.length ||
        (!data.result.canApprove && data.mergeState !== 'pending') ||
        !fresh(run.worktree, record.flow, data) ||
        !resourcesFresh(run.worktree, record, run.id, run.stepId)
      )
        return
      const allowed = new Set([
        ...data.evidence.flatMap((e) => Object.keys(e.hashes)),
        ...(data.deleted ?? []),
      ])
      if (paths.some((path) => !allowed.has(path))) return
      let message = `Merge conflict requires a repair decision: ${paths.join(', ')}`
      const failedCheck = new Error('Reconciliation check failed')
      let reconciled = false
      // A repair or modified input needs its own handback and freshness checks.
      if (
        apply &&
        !step.modifies.length &&
        !record.repairs?.[run.id] &&
        !Object.values(record.repairs ?? {}).some((r) => r.verifier === run.id)
      ) {
        try {
          apply(() =>
            project.tickets.atomic(() => {
              const outcome = finishResult(
                root,
                project,
                run,
                record,
                step,
                data.inputs,
                undefined,
                true,
              )
              if (outcome.status === 'failed') {
                message += `. ${outcome.reason}`
                throw failedCheck
              }
              const next = project.results.get(run.id)
              if (
                next.result.ref.revision === ref.revision ||
                next.result.approval
              )
                throw new ApiError(
                  'CONFLICT',
                  'Reconciled result requires a new review.',
                )
              message = `Reconciled ${paths.join(', ')} against ${head}. ${outcome.reason}`
              if (next.result.branch) current.branch = next.result.branch
              else delete current.branch
              row.reason = message
              log(record, message, current)
              store.save(record)
            }),
          )
          reconciled = true
        } catch (error) {
          if (error !== failedCheck) throw error
        }
      }
      if (!reconciled) {
        project.tickets.atomic(() => {
          if (data.mergeState === 'pending')
            project.results.withdrawApproval(ref)
          requestMergeRepair(project, record, run, ref, head, paths)
          row.reason = message
          log(record, message, current)
          store.save(record)
        })
      }
      notify()
      throw new ApiError('CONFLICT', message)
    })
  let wake: ReturnType<typeof setTimeout> | undefined
  function advance(record: ExecutionRecord, checkpoint?: () => void) {
    const stops = new Set<string>()
    const reserved =
      project &&
      (checkpoint ||
        dispatchTicket ||
        record.flow.stages.some(({ steps }) => steps.some(({ next }) => next)))
        ? project.tickets.atomic(() => {
            checkpoint?.()
            return reserve(record, stops)
          })
        : reserve(record, stops)
    for (const key of stops) {
      const job = jobs.get(key)
      if (!job || job.controller.signal.aborted) continue
      job.controller.abort()
      void job.done.then(() => resumeBranches(record.state.execution.id))
    }
    for (const run of reserved) launch(record, run)
    for (const pass of record.ticketPasses ?? []) {
      if (admittedStep(record, pass.stepId) && !jobs.has(`ticket:${pass.id}`))
        launchTicket(record.state.execution.id, pass.id)
    }
    clearTimeout(wake)
    wake = undefined
    if (!project) return
    let at = Infinity
    for (const step of Object.values(record.state.steps)) {
      if (step.status !== 'waiting' || !step.currentRunId) continue
      const held = project.tools
        .invocations(step.currentRunId)
        .at(-1)?.heldRequest
      if (held?.action === 'wait' && held.retryAt)
        at = Math.min(at, Date.parse(held.retryAt))
    }
    if (!Number.isFinite(at)) return
    // Release the worktree slot during provider backoff. Re-read the durable
    // checkpoint when the timer fires, including after a long quota reset.
    wake = setTimeout(
      () => {
        const current = store.latest()
        if (
          !current ||
          current.state.execution.id !== record.state.execution.id ||
          !ownsSlot(current.state.execution.status)
        )
          return
        for (const step of Object.values(current.state.steps)) {
          if (step.status !== 'waiting' || !step.currentRunId) continue
          const held = project.tools
            .invocations(step.currentRunId)
            .at(-1)?.heldRequest
          if (
            held?.action === 'wait' &&
            held.retryAt &&
            Date.parse(held.retryAt) <= Date.now()
          )
            step.status = 'pending'
        }
        advance(current)
        notify()
      },
      Math.max(0, Math.min(2147483647, at - Date.now())),
    )
    wake.unref()
  }
  function releaseAnswered(record: ExecutionRecord) {
    if (!project) return false
    let changed = false
    for (const step of Object.values(record.state.steps)) {
      if (step.status !== 'waiting' || !step.currentRunId) continue
      const pending =
        record.extensions?.[step.currentRunId]?.operations.at(-1)?.pending ??
        project.tools.invocations(step.currentRunId).at(-1)?.waitingQuestion
      if (!pending) continue
      const q = project.tickets
        .get(pending.ticketId)
        .questions.find((q) => q.id === pending.questionId)
      if (
        !q ||
        q.context.stepRunId !== step.currentRunId ||
        q.status === 'open'
      )
        continue
      step.status = 'pending'
      delete step.reason
      changed = true
    }
    return changed
  }
  function reserve(record: ExecutionRecord, stops: Set<string>) {
    reconcileConsumers(root, record)
    const { state, preview } = record
    const { execution } = state
    // Quarantined checkouts cannot take a work slot or a ticket turn.
    const heldWork = new Set<string>()
    // A checkpoint failure can leave a live call without a supervisor
    // receipt before recovery has classified it as unresolved.
    const unresolved =
      (execution.status === 'paused'
        ? project?.tools.live()
        : project?.tools.unresolved()) ?? []
    const branch = advanceBranches(
      record,
      project,
      [
        ...record.runs.flatMap((run) => {
          const step = state.steps[run.stepId]
          if (
            step?.currentRunId !== run.id ||
            !['running', 'waiting', 'paused', 'blocked', 'pending'].includes(
              step.status,
            )
          )
            return []
          const live = unresolved.some((call) => call.worktree === run.worktree)
          const key = jobs.has(run.id) ? run.id : undefined
          if (
            !key &&
            !live &&
            step.status !== 'waiting' &&
            !(step.status === 'pending' && record.branchResets?.[run.stepId])
          )
            return []
          return [{ stepId: run.stepId, key, safeToStop: !live }]
        }),
        ...(record.ticketPasses ?? []).flatMap(({ id, stepId }) => {
          const key = `ticket:${id}`
          return jobs.has(key) ? [{ stepId, key, safeToStop: true }] : []
        }),
      ],
      (key) => stops.add(key),
      (message, run) => log(record, message, run),
    )
    const continuingBranch = (id: StepRun['stepId']) =>
      Boolean(
        record.branchResets?.[id] &&
          state.steps[id]?.currentRunId &&
          ['pending', 'waiting', 'running'].includes(state.steps[id].status),
      )
    const branchAllows = (id: StepRun['stepId']) =>
      !branch ||
      continuingBranch(id) ||
      (branch.reachable.has(id) &&
        !branch.held.has(id) &&
        !record.branchResets?.[id])
    for (const run of record.runs) {
      const call = unresolved.find((c) => c.worktree === run.worktree)
      if (!call) continue
      heldWork.add(run.workId)
      const step = state.steps[run.stepId]
      if (step?.currentRunId !== run.id || step.status !== 'pending') continue
      step.status = run.status = 'blocked'
      step.reason =
        call.waitReason ??
        `Tool call ${call.id} may still be writing to ${run.worktree}.`
    }
    const statuses = new Map<string, StepStatus>(
      Object.entries(state.steps).map(([id, s]) => [id, s.status]),
    )
    const queued =
      project && dispatchTicket ? project.tickets.stepQueue(execution.id) : []
    const queue = queued.filter((item) => {
      const omitted = [item.stepId, item.actor].find(
        (id) => id && !admittedStep(record, id),
      )
      if (!omitted)
        return (
          branchAllows(item.stepId as StepRun['stepId']) &&
          (!item.actor || branchAllows(item.actor as StepRun['stepId']))
        )
      if (project && !repairTicket(project.tickets.get(item.id)).escalation)
        escalate(project, item.id, outsideSelection(omitted))
      return false
    })
    record.ticketPasses = record.ticketPasses?.filter(
      (pass) =>
        admittedStep(record, pass.stepId) &&
        (jobs.has(`ticket:${pass.id}`) ||
          branchAllows(pass.stepId as StepRun['stepId'])),
    )
    if (project) {
      for (const item of queue) {
        if (
          heldWork.has(item.workId) ||
          item.status ||
          record.ticketPasses?.some(
            (p) => p.id === item.id || p.workId === item.workId,
          )
        )
          continue
        const thread = project.tickets.get(item.id)
        const ticket = repairTicket(thread)
        const proposal = ticket.proposal
        if (
          !proposal ||
          proposal.runId ||
          proposal.mode === 'manual' ||
          ticket.escalation
        )
          continue
        if (!admittedStep(record, proposal.recipient)) {
          escalate(project, item.id, outsideSelection(proposal.recipient))
          continue
        }
        const source = record.runs.find(
          (r) => r.id === ticket.context.stepRunId,
        )
        const receiver = state.steps[proposal.recipient]
        if (
          record.runs.some(
            (r) =>
              r.workId === item.workId &&
              record.repairs?.[r.id]?.proposal &&
              (r.status === 'running' || r.status === 'pending'),
          ) ||
          source?.status === 'running' ||
          receiver?.status === 'running' ||
          record.ticketPasses?.some((p) => p.stepId === proposal.recipient)
        )
          continue
        if (!source || !proposalAdmission(project, record, thread, source))
          continue
        try {
          reserveProposal(project, record, item.id, false)
        } catch (error) {
          if (!(error instanceof ApiError)) throw error
          escalate(project, item.id, error.message)
        }
      }
    }
    const owners = repairOwners(record)
    // A second ticket must not read a checkout while a repair is writing it.
    const writing = record.runs
      .filter(
        (r) =>
          owners.has(r.stepId) && state.steps[r.stepId]?.currentRunId === r.id,
      )
      .map((r) => r.workId)
    const running = Object.entries(state.steps)
      .filter(([, s]) => s.status === 'running')
      .map(([id]) => id)
    const { available, selected, held } = selectTickets(
      queue.filter(
        (q) => !owners.has(q.stepId) && (!q.actor || !owners.has(q.actor)),
      ),
      record.ticketPasses ?? [],
      running,
      record.capacity,
      [...writing, ...heldWork],
    )
    if (selected.length)
      record.ticketPasses = [...(record.ticketPasses ?? []), ...selected]
    for (const id of held)
      if (statuses.get(id) === 'pending') statuses.set(id, 'waiting')
    // Confirmed repairs and their verification already have an assigned checkout.
    const assigned = Object.values(record.repairs ?? {}).flatMap((r) =>
      r.verifier ? [r.verifier] : [],
    )
    const feedback = record.runs.filter(
      (r) =>
        record.repairs?.[r.id]?.feedbackPrefix &&
        !record.workChains?.[r.workId]?.entries.some(
          ({ ref }) => ref.stepRunId === r.id,
        ) &&
        state.steps[r.stepId]?.currentRunId === r.id,
    )
    const canRun = (id: StepRun['stepId']) => {
      const run = record.runs.find(
        (r) => r.id === state.steps[id]?.currentRunId,
      )
      return feedback.every((repair) => {
        if (id === repair.stepId)
          return (
            !heldWork.has(repair.workId) &&
            !record.ticketPasses?.some(
              (pass) => pass.workId === repair.workId,
            ) &&
            !record.runs.some(
              (r) =>
                r.workId === repair.workId &&
                r.id !== repair.id &&
                r.status === 'running',
            )
          )
        return (
          run?.workId !== repair.workId &&
          record.repairs?.[repair.id]?.feedbackPrefix?.successor !== id
        )
      })
    }
    const priority = record.runs
      .filter(
        (r) =>
          state.steps[r.stepId]?.status === 'pending' &&
          state.steps[r.stepId]?.currentRunId === r.id &&
          (record.repairs?.[r.id] ||
            assigned.includes(r.id) ||
            continuingBranch(r.stepId)),
      )
      .map((r) => r.stepId)
    const ready = [
      ...new Set([
        ...priority.filter((id) => !held.has(id)),
        ...Object.values(record.forks ?? {}).flatMap((fork) => {
          if (fork.merged) return []
          const producer = record.runs.find(
            (run) => run.id === fork.result.stepRunId,
          )
          const parent = producer && state.steps[producer.stepId]
          if (
            !producer ||
            producer.workId !== fork.workId ||
            producer.status !== 'waiting' ||
            parent?.currentRunId !== producer.id ||
            parent.status !== 'waiting'
          )
            return []
          const projected = new Map(statuses)
          projected.set(producer.stepId, 'completed')
          return readySteps(
            record.flow,
            preview,
            projected,
            preview.steps.length,
            new Set(Object.keys(record.reusedPrerequisites ?? {})),
          ).filter((id) => {
            if (!isForkReader(record.flow, producer.stepId, id)) return false
            const child = fork.children[id]
            const active = state.steps[id]?.currentRunId
            if (child === null) return !active
            if (!child || child.runId !== active) return false
            return record.runs.some(
              (run) =>
                run.id === child.runId &&
                run.stepId === id &&
                run.workId === child.workId &&
                run.revision === fork.revision,
            )
          })
        }),
        ...readySteps(
          record.flow,
          preview,
          statuses,
          preview.steps.length,
          new Set(Object.keys(record.reusedPrerequisites ?? {})),
        ),
      ]),
    ]
      .filter(
        (id) => admittedStep(record, id) && branchAllows(id) && canRun(id),
      )
      .slice(0, Math.max(0, available))
    const reserved: StepRun[] = []
    for (const id of ready) {
      const step = state.steps[id]
      if (!step) throw new ApiError('INTERNAL_ERROR', 'Missing planned step.')
      let run = record.runs.find((r) => r.id === step.currentRunId)
      if (!run) {
        const continuation = Object.entries(record.workChains ?? {}).find(
          ([, work]) =>
            !work.published && work.steps[work.entries.length] === id,
        )
        const workId = continuation?.[0] ?? crypto.randomUUID()
        const fork = Object.values(record.forks ?? {}).find(
          (fork) => !fork.merged && fork.children[id] === null,
        )
        run = {
          id: crypto.randomUUID(),
          executionId: execution.id,
          stepId: id,
          workId,
          revision:
            continuation?.[1].head ?? fork?.revision ?? record.target.commit,
          worktree: join(root, '.q3studio', 'state', 'worktrees', workId),
          status: 'running',
          freshness: 'missing',
          startedAt: now(),
          finishedAt: null,
        }
        if (fork) fork.children[id] = { runId: run.id, workId }
        const definition =
          branch &&
          record.flow.stages
            .flatMap(({ steps }) => steps)
            .find((step) => step.id === id)
        for (const { target, returning } of definition?.next ?? []) {
          if (!returning || target === '$end' || target === '$fail') continue
          record.branchVisits ??= {}
          const visits = record.branchVisits[run.id] ?? {}
          visits[target] = state.steps[target]?.currentRunId ?? null
          record.branchVisits[run.id] = visits
        }
        if (record.branchQueued) delete record.branchQueued[id]
        const selected = record.branchFeedback?.[id]
        if (selected && record.branchFeedback) {
          if (selected.length) {
            run.feedback = selected.map(({ artifactId }) => artifactId)
            record.branchInputs ??= {}
            record.branchInputs[run.id] = selected
          }
          delete record.branchFeedback[id]
        }
        record.runs.unshift(run)
        // A replacement owns its own evidence, independent of the stale run.
        step.freshness = run.freshness
        step.currentRunId = run.id
      }
      step.status = run.status = 'running'
      if (record.trustBlocks) delete record.trustBlocks[run.id]
      delete step.reason
      reserved.push(run)
      log(record, 'Worktree reserved.', run)
    }
    const p = progress(state)
    delete execution.reason
    if (p.running || record.ticketPasses?.length) execution.status = 'running'
    else if (p.waiting || queue.length || branch?.waiting) {
      execution.status = 'waiting'
      if (branch?.waiting) execution.reason = branch.waiting
    } else if (p.blocked) execution.status = 'blocked'
    else if (p.failed) {
      execution.status = 'failed'
      execution.finishedAt = now()
    } else if (p.completed + p.skipped === p.total) {
      if (
        project &&
        record.runs.some((run) => detachedRepairReview(project, record, run))
      )
        execution.status = 'waiting'
      else {
        execution.status = 'completed'
        execution.finishedAt = now()
      }
    } else {
      execution.status = 'blocked'
      execution.reason = 'No eligible step.'
    }
    store.save(record)
    return reserved
  }

  function launchTicket(executionId: string, id: string) {
    if (!dispatchTicket) return
    const key = `ticket:${id}`
    const controller = new AbortController()
    const { signal } = controller
    const done = Promise.resolve()
      .then(async () => {
        if (signal.aborted) return
        await dispatchTicket(id, signal)
        if (signal.aborted || stopping) return
        const current = store.get(executionId)
        if (!ownsSlot(current.state.execution.status)) return
        current.ticketPasses = current.ticketPasses?.filter(
          (pass) => pass.id !== id,
        )
        jobs.delete(key)
        releaseAnswered(current)
        advance(current)
        notify()
      })
      .catch(() => {
        if (signal.aborted) return
        for (const job of jobs.values()) job.controller.abort()
        const current = store.get(executionId)
        suspend(
          current,
          'Ticket checkpoint failed. Inspect the ticket before resuming.',
        )
        store.save(current)
        notify()
      })
      .finally(() => {
        if (jobs.get(key)?.controller === controller) jobs.delete(key)
      })
    jobs.set(key, { controller, done })
  }

  function launch(record: ExecutionRecord, run: StepRun) {
    const controller = new AbortController()
    const { signal } = controller
    async function work() {
      let result: Outcome
      let trustBlock: { source: string; revision: string } | undefined
      try {
        requireAdmittedStep(record, run.stepId)
        const path = await prepareWorktree(root, run.workId, run.revision)
        if (path !== run.worktree)
          throw new ApiError('CONFLICT', 'The worktree location changed.')
        if (signal.aborted) return
        const reservedFork = unpublishedParent(record, run.id)
        const reservation = reservedFork?.children[run.stepId]
        if (reservation && !reservation.prepared) {
          const checkout = store.get(run.executionId)
          const fork = unpublishedParent(checkout, run.id)
          const child = fork?.children[run.stepId]
          if (child && !child.prepared) {
            child.prepared = true
            store.save(checkout)
            notify()
          }
        }
        if (project) {
          const current = store.get(run.executionId)
          requireAdmittedStep(current, run.stepId)
          verifySelectedInputs(project, current, run)
          verifyWorkDispatch(project, current, run)
          for (const { source, artifactId } of current.branchInputs?.[run.id] ??
            []) {
            const { result, executionId, commit } = project.results.get(
              source.stepRunId,
            )
            const expected = result.outputs.find(
              (output) => output.artifactId === artifactId,
            )
            if (
              executionId !== run.executionId ||
              !commit ||
              !result.approval ||
              result.ref.revision !== source.revision ||
              !expected ||
              fingerprint(run.worktree, artifact(current.flow, artifactId)) !==
                expected.revision
            )
              throw new ApiError(
                'CONFLICT',
                `Selected branch feedback changed: ${artifactId}. Preview a fresh execution.`,
              )
          }
        }
        result = await dispatch(run, record, signal)
      } catch (error) {
        if (error instanceof ApiError && error.code === 'PERMISSION_DENIED') {
          const target = error.details.target
          if (target?.kind === 'source' && target.revision)
            trustBlock = { source: target.id, revision: target.revision }
        }
        result = {
          status: 'blocked',
          reason:
            error instanceof ApiError
              ? error.message
              : 'Could not prepare or dispatch this worktree.',
        }
      }
      if (signal.aborted) return
      const current = store.get(run.executionId)
      const saved = current.runs.find((r) => r.id === run.id)
      const step = current.state.steps[run.stepId]
      if (
        saved?.status !== 'running' ||
        step?.currentRunId !== run.id ||
        current.state.execution.status !== 'running'
      )
        return
      const fork = unpublishedParent(current, run.id)
      const child = fork?.children[run.stepId]
      if (child) child.settled = true
      if (result.status === 'yielded') {
        step.status = saved.status = 'pending'
        advance(current)
        notify()
        return
      }
      step.status = saved.status = result.status
      if (
        project &&
        (result.status === 'waiting' || result.status === 'failed') &&
        current.flow.stages.some(({ steps }) =>
          steps.some(({ id, next }) => id === run.stepId && next),
        )
      ) {
        try {
          const decision = project.results.get(run.id).result.branch
          if (decision) saved.branch = decision
          else delete saved.branch
        } catch (error) {
          if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
            throw error
        }
      }
      if (trustBlock) {
        current.trustBlocks ??= {}
        current.trustBlocks[run.id] = trustBlock
      }
      if (result.status === 'completed') {
        saved.freshness = step.freshness = 'fresh'
        saved.finishedAt = now()
      } else {
        step.reason = result.reason
        if (result.status === 'failed') saved.finishedAt = now()
      }
      log(
        current,
        result.status === 'completed' ? 'Step completed.' : result.reason,
        saved,
      )
      // An immediate reply may have arrived before dispatch yielded its slot.
      if (result.status === 'waiting') releaseAnswered(current)
      if (
        project &&
        current.repairs &&
        (result.status === 'failed' || result.status === 'waiting')
      )
        advance(current, () =>
          finishRepair(
            project,
            current,
            saved,
            result.status === 'failed' ? result.reason : undefined,
          ),
        )
      else advance(current)
      notify()
    }
    const done = work()
      .catch(() => {
        // A lost checkpoint must never release successors or retry an effect.
        for (const job of jobs.values()) job.controller.abort()
        try {
          const current = store.get(run.executionId)
          if (current.state.execution.status !== 'running') return
          suspend(
            current,
            'Checkpoint failed. Inspect the worktrees before resuming.',
          )
          store.save(current)
          notify()
        } catch {
          // Leave the last durable reservation for recovery on restart.
          console.error(
            'Cannot persist execution checkpoint. Restart the project server to recover.',
          )
        }
      })
      .finally(() => {
        if (jobs.get(run.id)?.controller === controller) jobs.delete(run.id)
      })
    jobs.set(run.id, { controller, done })
  }
  async function stop() {
    stopping = true
    clearTimeout(wake)
    wake = undefined
    const active = [...jobs.values()]
    for (const job of active) job.controller.abort()
    await Promise.all(active.map((j) => j.done))
    stopping = false
  }
  async function pause(id: string) {
    const latest = store.latest()
    if (
      !latest ||
      latest.state.execution.id !== id ||
      !ownsSlot(latest.state.execution.status)
    )
      throw new ApiError('CONFLICT', 'Execution changed.')
    await stop()
    const record = store.get(id)
    suspend(record, 'Paused by user.')
    store.save(record)
    await checkStale()
  }
  function resumeBranches(executionId: string) {
    if (stopping) return
    const current = store.latest()
    if (
      current?.state.execution.id !== executionId ||
      !ownsSlot(current.state.execution.status)
    )
      return
    advance(current)
    notify()
  }
  return {
    background: () => jobs.size > 0 || wake !== undefined,
    checkStale,
    pause,
    resumeBranches,
    close() {
      detachConflict?.()
      return stop()
    },
    async settled(runId: string) {
      await jobs.get(runId)?.done
    },
    continueAfterApproval(executionId: string) {
      const current = store.get(executionId)
      if (ownsSlot(current.state.execution.status)) advance(current)
    },
    releaseTrust(executionId: string, source: string, revision: string) {
      const record = store.latest()
      if (
        !record?.trustBlocks ||
        record.state.execution.id !== executionId ||
        !ownsSlot(record.state.execution.status) ||
        !project?.tools.trusted(source, revision)
      )
        return false
      let released = false
      for (const run of record.runs) {
        const step = record.state.steps[run.stepId]
        const block = record.trustBlocks[run.id]
        if (
          run.status !== 'blocked' ||
          step?.status !== 'blocked' ||
          step.currentRunId !== run.id ||
          block?.source !== source ||
          block.revision !== revision
        )
          continue
        step.status = 'pending'
        delete step.reason
        delete record.trustBlocks[run.id]
        released = true
      }
      if (released) advance(record)
      return released
    },
    reconnected(connectionId: string) {
      if (!project) return false
      const record = store.latest()
      if (!record) return false
      const status = record.state.execution.status
      if (!ownsSlot(status) && status !== 'paused') return false
      const held: { work: TaskInvocation; checkpoint: ModelCheckpoint }[] = []
      for (const step of Object.values(record.state.steps)) {
        if (step.status !== 'waiting' || !step.currentRunId) continue
        const work = project.tools.invocations(step.currentRunId).at(-1)
        const request = work?.heldRequest
        if (
          work?.status !== 'waiting' ||
          request?.action !== 'reconnect' ||
          request.connectionId !== connectionId
        )
          continue
        const checkpoint = project.models.get(work.id)
        if (
          checkpoint?.held?.action !== 'reconnect' ||
          checkpoint.requestId !== request.requestId ||
          checkpoint.stepRunId !== step.currentRunId ||
          checkpoint.connectionId !== connectionId
        )
          continue
        held.push({ work, checkpoint })
        step.status = 'pending'
        delete step.reason
      }
      if (!held.length) return false
      // Commit eligibility with the reservation. Capacity and budget still apply.
      const release = () => {
        for (const { work, checkpoint } of held) {
          delete checkpoint.held
          project.models.put(checkpoint)
          delete work.heldRequest
          project.tools.putInvocation(work)
        }
      }
      if (status === 'paused') {
        project.models.atomic(() => {
          release()
          progress(record.state)
          store.save(record)
        })
      } else advance(record, release)
      return true
    },
    ticketsChanged() {
      if (stopping || !project || !dispatchTicket) return
      const current = store.latest()
      if (!current || !ownsSlot(current.state.execution.status)) return
      advance(current)
      notify()
    },
    answersChanged() {
      if (stopping) return
      const record = store.latest()
      if (
        !record ||
        !ownsSlot(record.state.execution.status) ||
        !releaseAnswered(record)
      )
        return
      advance(record)
      notify()
    },
    releaseWaiting(id: string, authorizedRuns?: Set<string>) {
      if (!project) return
      const record = store.latest()
      if (!record || record.state.execution.id !== id) return
      const status = record.state.execution.status
      if (!ownsSlot(status) && status !== 'paused') return
      let released = false
      for (const step of Object.values(record.state.steps)) {
        if (step.status !== 'waiting' || !step.currentRunId) continue
        const request = project.tools
          .invocations(step.currentRunId)
          .at(-1)?.heldRequest
        if (
          authorizedRuns
            ? !authorizedRuns.has(step.currentRunId)
            : request?.action !== 'wait' ||
              request.retryAt ||
              request.quotaResetAt
        )
          continue
        step.status = 'pending'
        delete step.reason
        released = true
      }
      if (!released) return
      if (status === 'paused') {
        progress(record.state)
        store.save(record)
      } else advance(record)
    },
    retry(runId: string, explicitToolRetry = false) {
      const record = store.latest()
      const run = record?.runs.find((r) => r.id === runId)
      if (
        !record ||
        !run ||
        !ownsSlot(record.state.execution.status) ||
        (run.status !== 'waiting' &&
          !(explicitToolRetry && run.status === 'blocked')) ||
        jobs.has(runId)
      )
        throw new ApiError('BLOCKED', 'This call is not waiting for retry.')
      if (
        record.state.execution.progress.running +
          (record.ticketPasses?.length ?? 0) >=
        record.capacity
      )
        throw new ApiError('BLOCKED', 'All worktree slots are busy.')
      const step = record.state.steps[run.stepId]
      if (!step || step.currentRunId !== runId)
        throw new ApiError('CONFLICT', 'Step run changed.')
      step.status = 'pending'
      advance(record)
    },
    async resume(id: string) {
      await checkStale(true)
      const record = store.latest()
      if (
        !record ||
        record.state.execution.id !== id ||
        record.state.execution.status !== 'paused'
      )
        throw new ApiError('CONFLICT', 'Execution is no longer resumable.')
      if (stopping || jobs.size)
        throw new ApiError(
          'BLOCKED',
          'Previous execution work is still stopping.',
        )
      for (const [id, step] of Object.entries(record.state.steps)) {
        if (
          step.reason === omittedController ||
          (step.currentRunId &&
            record.branchApplied?.[step.currentRunId] === 'blocked')
        )
          continue
        const staleReuse =
          record.preview.scope.type === 'selected' &&
          step.freshness === 'stale' &&
          record.preview.steps.some(
            (row) => row.stepId === id && row.action === 'reuse',
          )
        if (
          admittedStep(record, id) &&
          (step.status === 'paused' || step.status === 'blocked') &&
          !staleReuse
        )
          step.status = 'pending'
      }
      releaseAnswered(record)
      log(record, 'Execution resumed.')
      advance(record)
    },
    confirmProposal(ticketId: string) {
      if (!project)
        throw new ApiError('UNAVAILABLE', 'Project ticket storage is required.')
      const record = store.latest()
      if (!record) throw new ApiError('CONFLICT', 'Execution changed.')
      if (record.preview.scope.type === 'selected') {
        const { proposal } = repairTicket(project.tickets.get(ticketId))
        if (proposal) requireAdmittedStep(record, proposal.recipient)
      }
      const repair = project.tickets.atomic(() => {
        const result = reserveProposal(project, record, ticketId, true)
        store.save(record)
        return result
      })
      advance(record)
      notify()
      return repair
    },
    async repair(...args: RepairRequest) {
      if (!project)
        throw new ApiError('UNAVAILABLE', 'Project ticket storage is required.')
      const current = store.latest()
      if (args[5] && current?.state.execution.id === args[5])
        requireAdmittedStep(current, args[2])
      const repair = await reserveRepair(
        root,
        project,
        async (stepId, target, reporter) => {
          const config = await settings.get('user')
          const { flow, documents } = definitions.captureFlow(args[0].flow)
          const steps = flow.stages.flatMap((s) => s.steps)
          const rows = [...new Set([stepId, reporter])].map((id) => {
            const step = steps.find((s) => s.id === id)
            if (!step) throw new ApiError('CONFLICT', 'Repair step changed.')
            return delegation(id, step.gate, 'run')
          })
          return executionRecord({
            toolResources: await plans.resources(flow, config),
            flow,
            documents,
            config,
            target,
            previous: undefined,
            selectiveEvidence: undefined,
            preview: {
              id: crypto.randomUUID(),
              flow: flow.key,
              scope: { type: 'from-to', from: stepId, to: reporter },
              steps: rows,
              blockers: [],
              force: false,
              mode: 'default',
            },
          })
        },
        async (ids) => {
          const active = ids.map((id) => jobs.get(id))
          if (active.some((job) => !job))
            throw new ApiError('CONFLICT', 'Affected work changed.')
          for (const job of active) job?.controller.abort()
          await Promise.all(active.map((job) => job?.done))
        },
        ...args,
      )
      advance(store.get(repair.executionId))
      return repair
    },
    async manualRecord(
      flow: ResolvedFlow,
      stepId: StepRun['stepId'],
      target: ExecutionRecord['target'],
    ) {
      const current = store.latest()
      if (
        current &&
        (ownsSlot(current.state.execution.status) ||
          current.state.execution.status === 'paused')
      )
        throw new ApiError(
          'BLOCKED',
          'Finish the active execution before importing target edits.',
        )
      const config = await settings.get('user')
      const captured = definitions.captureFlow(flow.key)
      if (
        definitionHash(flow, captured.documents) !==
        definitionHash(captured.flow, captured.documents)
      )
        throw new ApiError('CONFLICT', 'Flow changed during the edit.')
      const step = flow.stages
        .flatMap((s) => s.steps)
        .find((s) => s.id === stepId)
      if (!step)
        throw new ApiError('CONFLICT', 'Edited step is no longer available.')
      const row = delegation(stepId, step.gate, 'run')
      return executionRecord({
        toolResources: await plans.resources(flow, config),
        config,
        flow,
        documents: captured.documents,
        target,
        previous: undefined,
        selectiveEvidence: undefined,
        preview: {
          flow: flow.key,
          id: crypto.randomUUID(),
          mode: 'default',
          force: false,
          scope: { type: 'from-to', from: stepId, to: stepId },
          steps: [row],
          blockers: [],
        },
      })
    },
    manualResult(
      runId: string,
      outcome: Exclude<Outcome, { status: 'completed' | 'yielded' }>,
    ) {
      const run = store.run(runId)
      const record = store.get(run.executionId)
      const saved = record.runs.find((r) => r.id === runId)
      const step = record.state.steps[run.stepId]
      if (!step || !saved || step.currentRunId !== runId)
        throw new ApiError('CONFLICT', 'Edited step run changed.')
      step.status = saved.status = outcome.status
      const decision = project?.results.get(runId).result.branch
      if (decision) saved.branch = decision
      step.reason = outcome.reason
      if (outcome.status === 'failed') saved.finishedAt = now()
      const p = progress(record.state)
      if (!p.running && !record.ticketPasses?.length) {
        record.state.execution.status = p.waiting
          ? 'waiting'
          : p.blocked
            ? 'blocked'
            : 'failed'
        if (record.state.execution.status === 'failed')
          record.state.execution.finishedAt = now()
      }
      log(record, `Manual edit recorded. ${outcome.reason}`, saved)
      store.save(record)
    },
    async execute(
      previewId: string,
      attached: () => boolean,
    ): Promise<ExecuteResult> {
      const current = store.latest()?.state.execution
      if (current && ownsSlot(current.status))
        return {
          outcome: 'already_running',
          executionId: current.id,
          status: current.status,
        }
      const {
        preview,
        flow,
        documents,
        target,
        config,
        previous,
        toolResources,
        selectiveEvidence,
      } = await plans.confirm(previewId)
      if (!attached())
        throw new ApiError('PERMISSION_DENIED', 'Disconnected client.')
      const included = new Set(preview.steps.map((row) => row.stepId))
      pinModelFiles(
        root,
        documents,
        new Set(
          flow.stages.flatMap((stage) =>
            stage.steps
              .filter((step) => included.has(step.id))
              .map((step) => step.path),
          ),
        ),
      )
      const record = executionRecord({
        preview,
        flow,
        documents,
        target,
        config,
        previous,
        toolResources,
        selectiveEvidence,
      })
      const id = record.state.execution.id
      log(record, 'Execution accepted.')
      const result = store.start(record)
      if (result.outcome === 'started') advance(store.get(id))
      return result
    },
  }
}
