import { isDeepStrictEqual } from 'node:util'
import { artifactConflict, matchesArtifact } from '../../api/artifact-claims'
import type {
  ArtifactApi,
  ArtifactContext,
  ArtifactKey,
  ArtifactRef,
  ArtifactRevision,
  OutputView,
} from '../../api/artifacts'
import type { DetailRef, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ExecuteRequest, StepRun } from '../../api/execution'
import type { Approval, ResultRef, ReviewApi } from '../../api/review'
import type { SettingsView } from '../../api/settings'
import type {
  DefinitionDocument,
  ResolvedFlow,
  ResolvedStep,
  StepInstanceId,
} from '../../api/workflow'
import { signature } from '../engine/definition-update'
import { forkReaders, linearWork } from '../engine/plan'
import {
  checkpointApproval,
  competingWork,
  ownsSlot,
  type scheduler,
} from '../engine/scheduler'
import { resourcesFresh, type ToolResources } from '../engine/tool-resources'
import {
  detachedRepairReview,
  type ExecutionRecord,
  forkReadyToPublish,
  handbackEvidence,
  unpublishedParent,
  type WorkChain,
} from '../persistence/execution-store'
import type { ApprovalParty, Intent } from '../persistence/integration-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { mergeDecision } from '../tickets/merge'
import {
  acceptChanges,
  advanceWorkCheckout,
  CheckoutBlocked,
  prepareWorkCommit,
  publishWork,
  recoverPublication,
  retainComparison,
  targetCheckout,
} from '../workspace/acceptance'
import { cleanupMerged } from '../workspace/cleanup'
import {
  diff,
  type Evidence,
  fingerprint,
  matchingPaths,
  readPage,
} from './evidence'
import { applyEdit, edits } from './manual'
import {
  artifact,
  checkSuppliedOutputs,
  finishResult,
  fresh,
  protectedSuppliedOutputs,
  reader,
  recordInputs,
} from './results'
import { buildView } from './views'
import {
  finishWorkAcceptance,
  finishWorkPublication,
  recoverWork,
  selectedWork,
  verifyWorkPrefix,
  workFiles,
  workPlacement,
} from './work-chain'

function page<T>(items: T[], { cursor, limit = 100 }: PageRequest) {
  const start = Number(cursor ?? 0)
  if (!Number.isSafeInteger(start) || start < 0 || start > items.length)
    throw new ApiError('VALIDATION_ERROR', 'Invalid page cursor.')
  return {
    items: items.slice(start, start + limit),
    nextCursor:
      start + limit < items.length ? String(start + limit) : undefined,
  }
}

function paginate(view: OutputView, request: PageRequest): OutputView {
  switch (view.kind) {
    case 'files':
      return { ...view, files: page(view.files.items, request) }
    case 'table':
      return { ...view, rows: page(view.rows.items, request) }
    case 'sections':
      return { ...view, sections: page(view.sections.items, request) }
    case 'document':
      return view
  }
}

function hasSuppliedSnapshot(
  record: ExecutionRecord,
  data: StoredResult,
  step: ResolvedStep,
  supplied: string[],
) {
  if (
    !supplied.length ||
    (step.taskFlow.runner === 'builtin' &&
      step.outputs.some(
        (id) => artifact(record.flow, id).source.kind === 'output',
      ))
  )
    return true
  // Older fully supplied builtin runs and all older extension runs treated
  // the selection as a write. Identical bytes alone cannot prove protection.
  const runId = data.result.ref.stepRunId
  const baseline = record.outputPaths?.[runId]
  const inputs = record.inputs?.[runId]
  return (
    baseline !== undefined &&
    inputs !== undefined &&
    supplied.every((id) => {
      const snapshot = inputs[id]
      return (
        Object.hasOwn(inputs, id) &&
        Object.hasOwn(data.inputs, id) &&
        snapshot === data.inputs[id] &&
        data.result.outputs.some(
          (output) => output.artifactId === id && output.revision === snapshot,
        ) &&
        !baseline.some(matchesArtifact(artifact(record.flow, id)))
      )
    })
  )
}

export function reusable(
  root: string,
  state: ProjectState,
  flow: ResolvedFlow,
  documents: DefinitionDocument[],
  config: SettingsView,
  request: ExecuteRequest,
  resources: ToolResources = {},
) {
  const runs = new Map<string, string>()
  const history = state.results.all(flow.key)
  if (config.layer !== 'user') return runs
  const steps = new Map(
    flow.stages.flatMap(({ steps }) =>
      steps.map((step) => [step.id, step] as const),
    ),
  )
  const visited = new Set<string>()
  for (const data of history) {
    const { stepId, ref, approval } = data.result
    if (visited.has(stepId)) continue
    visited.add(stepId)
    if (
      !approval ||
      !data.commit ||
      data.result.repairStarted ||
      data.result.blockingTickets.length
    )
      continue
    const record = state.executions.get(data.executionId)
    if (
      signature(
        record.flow,
        record.documents ?? [],
        record.toolFields ?? [],
        stepId,
      ) !== signature(flow, documents, config.fields, stepId) ||
      record.state.steps[stepId]?.status !== 'completed' ||
      !resourcesFresh(root, record, ref.stepRunId, stepId, resources[stepId])
    )
      continue
    const step = steps.get(stepId)
    if (
      step &&
      !hasSuppliedSnapshot(
        record,
        data,
        step,
        protectedSuppliedOutputs(record, ref.stepRunId, step),
      )
    )
      continue
    const gate =
      request.mode && request.mode !== 'default' ? request.mode : step?.gate
    if (
      gate === 'manual' &&
      (data.result.review.remaining || approval.actor !== 'user')
    )
      continue
    if (fresh(root, flow, data, history)) runs.set(stepId, ref.stepRunId)
  }
  // For a supplied artifact, the resolver emits edges from its output
  // validator and from its last modifier. Only validator edges seed withholding.
  const supplied = new Set(
    flow.artifacts
      .filter(({ source }) => source.kind === 'supplied')
      .map(({ id }) => id),
  )
  const withheld = new Set<StepInstanceId>()
  for (const edge of flow.dependencies) {
    if (edge.reason !== 'artifact' || !supplied.has(edge.artifactId)) continue
    const validator = steps.get(edge.from)
    if (
      !runs.has(edge.from) &&
      validator?.outputs.includes(edge.artifactId) &&
      !validator.modifies.includes(edge.artifactId)
    )
      withheld.add(edge.to)
  }
  if (withheld.size) {
    // A cached descendant must not hide the unmet prerequisite, even if an
    // intermediate result is already absent from the reusable map.
    const outgoing = Map.groupBy(flow.dependencies, ({ from }) => from)
    for (const id of withheld) {
      runs.delete(id)
      for (const { to } of outgoing.get(id) ?? []) withheld.add(to)
    }
  }
  return runs
}

function complete(
  state: ProjectState,
  ref: ResultRef,
  commit: string,
  party?: ApprovalParty,
) {
  return state.integration.atomic(() => {
    const approval = state.results.approve(ref, commit, party)
    checkpointApproval(state, ref, commit)
    return approval
  })
}

// Reconcile the exact transaction, never infer approval from a matching file.
export function recoverIntegration(root: string, state: ProjectState) {
  const intent = state.integration.pending()
  if (!intent) return true
  const { ref, base, next, executionId, branch } = intent
  const current = state.executions.latest()
  if (intent.work) {
    if (
      current?.state.execution.id !== executionId ||
      current.target.branch !== branch
    )
      return false
    return recoverWork(root, state, current, intent, (accepted, commit) =>
      checkpointApproval(state, accepted, commit),
    )
  }
  if (
    current?.state.execution.id !== executionId ||
    current.target.branch !== branch ||
    !current.runs.some(
      (run) =>
        run.id === ref.stepRunId &&
        run.status === 'waiting' &&
        (current.state.steps[run.stepId]?.currentRunId === run.id ||
          detachedRepairReview(state, current, run)),
    )
  )
    return false
  const data = state.results.get(ref.stepRunId)
  if (
    data.result.ref.revision !== ref.revision ||
    (!data.result.canApprove && data.mergeState !== 'pending')
  )
    return false
  const status = recoverPublication(
    root,
    branch,
    base,
    next,
    intent.secondParent,
  )
  if (status === 'conflict') return false
  if (status === 'published') complete(state, ref, next, intent.party)
  else state.integration.clear()
  return true
}

type Entry = { data: StoredResult; output: ArtifactRef; evidence: Evidence }
export function resultService(
  root: string,
  state: ProjectState,
  engine: ReturnType<typeof scheduler>,
  selected: () => Promise<ResolvedFlow | null>,
  delegatedReviewReason: (ref: ResultRef) => string | undefined = () =>
    undefined,
) {
  const store = state.results
  const publishing = new Set<string>()
  let cleanup = Promise.resolve()
  function collect(workId?: string) {
    const current = cleanup.then(() => cleanupMerged(root, state, workId))
    // A cleanup error must not prevent previously or subsequently queued work
    // from being retried. Explicit callers still receive their own rejection.
    cleanup = current.catch(() => {})
    return current
  }
  function reason(run: StepRun, message: string) {
    const latest = state.executions.get(run.executionId)
    const step = latest.state.steps[run.stepId]
    const saved = latest.runs.find((row) => row.id === run.id)
    if (!saved) return
    const current = step?.currentRunId === run.id && step.status === 'waiting'
    if (
      !current &&
      (!detachedRepairReview(state, latest, saved) ||
        latest.activities.some(
          (item) => item.stepRunId === run.id && item.message === message,
        ))
    )
      return
    if (current) {
      if (step.reason === message) return
      step.reason = message
    }
    latest.activities.unshift({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      executionId: run.executionId,
      stepId: run.stepId,
      stepRunId: run.id,
      level: 'info',
      message,
    })
    state.executions.save(latest)
  }
  function* entries(
    key: ArtifactKey,
    context?: ArtifactContext,
  ): Generator<Entry> {
    for (const data of store.all(key.flow)) {
      if (context?.kind === 'worktree' && data.workId !== context.workId)
        continue
      const index = data.result.outputs.findIndex(
        (o) => o.artifactId === key.artifactId,
      )
      const output = data.result.outputs[index]
      const evidence = data.evidence[index]
      if (output && evidence) yield { data, output, evidence }
    }
  }
  function lookup(ref: ArtifactRef, context?: ArtifactContext, runId?: string) {
    for (const e of entries(ref, context)) {
      if (
        e.output.revision === ref.revision &&
        (!runId || runId === e.data.result.ref.stepRunId)
      )
        return e
    }
    throw new ApiError(
      'NOT_FOUND',
      'Unknown artifact revision in this context.',
    )
  }
  function describe(
    { data, output, evidence }: Entry,
    context: ArtifactContext,
  ): ArtifactRevision {
    const stepRunId = data.result.ref.stepRunId
    const run = state.executions.run(stepRunId)
    const record = state.executions.get(run.executionId)
    const target = context.kind === 'target'
    const current =
      target && !targetCheckout(root, record.target.branch)
        ? record.state.steps[run.stepId]?.currentRunId === run.id &&
          record.state.steps[run.stepId]?.freshness === 'fresh'
        : fresh(
            target ? root : run.worktree,
            record.flow,
            data,
            target ? store.all(data.flow) : [],
          )
    const base = {
      ...output,
      stepRunId,
      context,
      workId: data.workId,
      files: evidence.files,
      createdAt: run.finishedAt ?? run.startedAt,
    }
    if (!data.approvable)
      return {
        ...base,
        origin: 'failed_attempt',
        usable: false,
        freshness: 'missing',
      }
    const valid =
      current &&
      resourcesFresh(target ? root : run.worktree, record, run.id, run.stepId)
    return {
      ...base,
      origin: data.manual ? 'manual' : 'step',
      usable: valid && !!data.commit && !!data.result.approval,
      freshness: valid ? 'fresh' : 'stale',
    }
  }
  function active(ref: ResultRef) {
    const data = store.get(ref.stepRunId)
    const details = {
      target: { kind: 'result', id: ref.stepRunId, revision: ref.revision },
      currentRevision: data.result.ref.revision,
    }
    const record = state.executions.latest()
    const run = record?.runs.find((r) => r.id === ref.stepRunId)
    if (
      !record ||
      !run ||
      run.status !== 'waiting' ||
      !ownsSlot(record.state.execution.status) ||
      (record.state.steps[run.stepId]?.currentRunId !== run.id &&
        !detachedRepairReview(state, record, run)) ||
      data.result.ref.revision !== ref.revision
    )
      throw new ApiError(
        'CONFLICT',
        'Result is no longer awaiting review.',
        details,
      )
    if (
      !fresh(run.worktree, record.flow, data) ||
      !resourcesFresh(run.worktree, record, run.id, run.stepId)
    )
      throw new ApiError(
        'CONFLICT',
        'Review evidence changed. Run the step again.',
        details,
      )
    return { data, run, record }
  }
  type ActiveResult = ReturnType<typeof active>
  function reviewCurrent({ run, record }: ActiveResult) {
    if (unpublishedParent(record, run.id))
      throw new ApiError(
        'BLOCKED',
        'The approved upstream work is not merged yet.',
      )
    if (
      run.freshness === 'stale' ||
      (record.state.steps[run.stepId]?.currentRunId === run.id &&
        record.state.steps[run.stepId]?.freshness === 'stale')
    )
      throw new ApiError('CONFLICT', 'Stale work requires a fresh result.')
    if (
      Object.entries(record.repairs ?? {}).some(([id, entry]) => {
        const repair = record.runs.find((r) => r.id === id)
        return (
          repair?.status !== 'completed' &&
          (entry.kept.includes(run.id) ||
            (entry.feedbackPrefix?.successor === run.stepId &&
              repair?.workId === run.workId))
        )
      })
    )
      throw new ApiError('BLOCKED', 'Approve the upstream repair first.')
    const chain = record.workChains?.[run.workId]
    if (!chain || chain.published) return
    const feedback = record.repairs?.[run.id]
    for (const { ref } of chain.entries) {
      const saved = store.get(ref.stepRunId, ref.revision)
      for (const ticketId of saved.result.blockingTickets) {
        if (feedback?.feedbackPrefix && feedback.ticketId === ticketId) continue
        if (state.tickets.get(ticketId).ticket.feedback)
          throw new ApiError(
            'BLOCKED',
            'Resolve feedback on the accepted step before approving its continuation.',
          )
      }
    }
  }
  function reviewedParent({ run, record }: ActiveResult) {
    const parents = record.runs.filter(
      (candidate) => record.repairs?.[candidate.id]?.verifier === run.id,
    )
    const parentId = (
      parents.find(
        (candidate) =>
          handbackEvidence(state, record, candidate) === 'verified',
      ) ?? parents[0]
    )?.id
    const parent = parentId ? store.get(parentId) : undefined
    const accepted = record.workChains?.[run.workId]?.entries.at(-1)
    if (
      parent &&
      !parent.commit &&
      !(
        accepted &&
        accepted.ref.stepRunId === parentId &&
        isDeepStrictEqual(accepted.ref, parent.result.ref) &&
        isDeepStrictEqual(accepted.approval, parent.result.approval)
      )
    )
      throw new ApiError(
        'BLOCKED',
        'Approve the repaired output before the verification result.',
      )
    return parent
  }
  function requireDelegatedReview(
    { data, run, record }: ActiveResult,
    party: ApprovalParty,
  ) {
    if (
      party.actor !== 'user' ||
      data.manual ||
      data.result.approval ||
      data.result.gate === 'manual' ||
      data.executionId !== run.executionId ||
      data.workId !== run.workId ||
      data.result.stepId !== run.stepId ||
      !record.state.delegation.some(
        (grant) =>
          grant.stepId === run.stepId &&
          grant.gate === data.result.gate &&
          grant.approval,
      )
    )
      return
    if (!delegatedReviewReason(data.result.ref))
      throw new ApiError('BLOCKED', 'Await the delegated Assistant decision.')
  }
  const review: Omit<ReviewApi, 'previewRepair' | 'confirmRepair'> = {
    async getResult(r) {
      const { result, manual, executionId } = store.get(r.stepRunId, r.revision)
      const record = state.executions.get(executionId)
      const run = record.runs.find(({ id }) => id === r.stepRunId)
      if (
        unpublishedParent(record, r.stepRunId) ||
        (run &&
          record.repairs?.[run.id]?.proposal &&
          record.state.steps[run.stepId]?.currentRunId !== run.id &&
          !detachedRepairReview(state, record, run))
      )
        return { ...result, canApprove: false }
      if (
        manual ||
        result.gate === 'manual' ||
        !result.canApprove ||
        result.approval ||
        publishing.has(r.stepRunId)
      )
        return result
      const reason = delegatedReviewReason(result.ref)
      if (!reason) return result
      try {
        const current = active(result.ref)
        reviewCurrent(current)
        reviewedParent(current)
      } catch (error) {
        if (
          error instanceof ApiError &&
          ['BLOCKED', 'CONFLICT', 'NOT_FOUND'].includes(error.code)
        )
          return result
        throw error
      }
      return { ...result, delegatedReview: { reason } }
    },
    async getChecks(r) {
      return store.get(r.stepRunId, r.revision).checks
    },
    async getReviewItems(r) {
      const { items } = store.get(r.result.stepRunId, r.result.revision)
      return page(
        items.filter(
          (i) =>
            (!r.artifactId || r.artifactId === i.artifactId) &&
            (!r.pendingOnly || !i.confirmedAt),
        ),
        r,
      )
    },
    async confirmItem(item) {
      active(item.result)
      return store.confirmItem(item)
    },
    async confirmAll(ref) {
      active(ref)
      return store.confirmAll(ref)
    },
    approve: (ref) => approve(ref, { actor: 'user', authorization: null }),
  }
  async function approveAsAssistant(
    ref: ResultRef,
    authorization: DetailRef,
  ): Promise<Approval> {
    if (
      typeof authorization?.kind !== 'string' ||
      !authorization.kind.trim() ||
      typeof authorization.id !== 'string' ||
      !authorization.id.trim() ||
      (authorization.revision !== undefined &&
        (typeof authorization.revision !== 'string' ||
          !authorization.revision.trim()))
    )
      throw new ApiError(
        'VALIDATION_ERROR',
        'Assistant approval requires an authorization reference.',
      )
    return approve(ref, {
      actor: 'assistant',
      authorization: { ...authorization },
    })
  }
  async function approve(
    ref: ResultRef,
    party: ApprovalParty,
  ): Promise<Approval> {
    if (publishing.has(ref.stepRunId))
      throw new ApiError('CONFLICT', 'Integration already in progress.')
    publishing.add(ref.stepRunId)
    try {
      return await publish(ref, party)
    } finally {
      publishing.delete(ref.stepRunId)
    }
  }
  async function publish(
    { stepRunId, revision }: ResultRef,
    party: ApprovalParty,
  ): Promise<Approval> {
    const ref = { stepRunId, revision }
    const current = active(ref)
    const { data, run, record } = current
    reviewCurrent(current)
    if (!data.result.canApprove && data.mergeState !== 'pending')
      throw new ApiError(
        'BLOCKED',
        'Complete the required checks and review before approving.',
      )
    const step = record.flow.stages
      .flatMap((s) => s.steps)
      .find((s) => s.id === run.stepId)
    const supplied = step ? protectedSuppliedOutputs(record, run.id, step) : []
    if (step && !hasSuppliedSnapshot(record, data, step, supplied))
      throw new ApiError(
        'CONFLICT',
        'Supplied output validation snapshot is missing or invalid. Run the step again.',
      )
    checkSuppliedOutputs(run.worktree, record.flow, supplied, data.inputs)
    const files = workFiles(record, run, data)
    const parent = reviewedParent(current)
    requireDelegatedReview(current, party)
    const chain = record.workChains?.[run.workId]
    if (chain && !chain.published)
      return acceptWork(current, files, party, chain)
    const linear =
      !data.manual &&
      !data.result.approval &&
      !record.forks?.[run.id] &&
      !record.repairs?.[run.id] &&
      !parent &&
      !competingWork(record, run, state).length
        ? linearWork(record.flow, record.preview, run.stepId)
        : []
    if (
      linear.length > 1 &&
      linear
        .slice(1)
        .every(
          (id) =>
            record.state.steps[id]?.status === 'pending' &&
            !record.state.steps[id]?.currentRunId,
        )
    )
      return acceptWork(current, files, party, {
        base: run.revision,
        head: run.revision,
        steps: linear,
        entries: [],
      })
    const fork = record.forks?.[run.id]
    if (fork && !forkReadyToPublish(record, fork))
      throw new ApiError(
        'BLOCKED',
        'Waiting for the forked checkouts to start.',
      )
    function eligibleReaders({ record, data, run }: ActiveResult) {
      if (
        data.manual ||
        data.result.approval ||
        record.repairs?.[run.id] ||
        Object.values(record.forks ?? {}).some((fork) => !fork.merged) ||
        competingWork(record, run, state).length
      )
        return []
      const steps = Object.entries(record.state.steps)
      const slots =
        record.capacity -
        (record.ticketPasses?.length ?? 0) -
        steps.filter(([, step]) => step.status === 'running').length
      // A competing modifier is not a read-only branch of this artifact.
      const writes = new Set(step?.outputs ?? [])
      return forkReaders(
        record.flow,
        record.preview,
        new Map(steps.map(([id, step]) => [id, step.status])),
        run.stepId,
        slots,
        (id) =>
          !record.state.steps[id]?.currentRunId &&
          record.flow.stages.some((stage) =>
            stage.steps.some(
              (reader) =>
                reader.id === id &&
                !reader.modifies.some((artifactId) => writes.has(artifactId)),
            ),
          ),
      )
    }
    const staging = files.size > 0 && eligibleReaders(current).length >= 2
    // The reporter checked these exact files before the owner published them.
    const handedBack = new Set(
      parent?.evidence.flatMap((e) => Object.keys(e.hashes)),
    )
    const held = new Error('Merge decision pending')
    let approval: Approval | undefined
    const verify = (
      changed: string[],
      head: string,
      directory = root,
      candidate?: string,
    ) => {
      const latest = active(ref)
      checkSuppliedOutputs(directory, record.flow, supplied, data.inputs)
      const paths = new Set(files.keys())
      for (const output of data.result.outputs) {
        if (supplied.includes(output.artifactId)) continue
        const declaration = artifact(record.flow, output.artifactId)
        for (const path of [
          ...matchingPaths(directory, declaration),
          ...changed.filter(matchesArtifact(declaration)),
        ])
          paths.add(path)
      }
      const conflict = artifactConflict(
        record.flow.artifacts,
        paths,
        run.stepId,
      )
      if (conflict) throw new ApiError('CONFLICT', conflict.message)
      for (const path of paths)
        if (!files.has(path))
          throw new ApiError(
            'CONFLICT',
            `Target file is outside the reviewed change set: ${path}`,
          )
      for (const input of [
        ...(step?.inputs ?? []),
        ...(step?.modifies ?? []).map((id) => ({
          id,
          invalidateOnChange: true,
        })),
      ]) {
        if (
          input.invalidateOnChange &&
          Object.hasOwn(data.inputs, input.id) &&
          (changed
            .filter(
              (path) =>
                !head || head !== parent?.commit || !handedBack.has(path),
            )
            .some(matchesArtifact(artifact(record.flow, input.id))) ||
            fingerprint(directory, artifact(record.flow, input.id)) !==
              data.inputs[input.id])
        )
          throw new ApiError('CONFLICT', `Target input changed: ${input.id}`)
      }
      if (staging && candidate) return
      // Git calls this under the expected target lock after validating the checkout.
      const decision = state.tickets.atomic(() => {
        requireDelegatedReview(latest, party)
        approval = store.reserveApproval(ref, party)
        const outcome = mergeDecision(
          state,
          latest.record,
          run,
          ref,
          head,
          competingWork(latest.record, run, state),
        )
        if (outcome === 'hold' && candidate) {
          const previous = latest.record.comparisons?.[run.id]
          if (
            !previous ||
            previous.base !== head ||
            previous.revision !== revision
          ) {
            retainComparison(root, candidate)
            latest.record.comparisons ??= {}
            latest.record.comparisons[run.id] = {
              base: head,
              revision,
              commit: candidate,
            }
            state.executions.save(latest.record)
          }
        }
        return outcome
      })
      if (decision === 'hold') throw held
    }
    let commit: string
    let prepared = false
    let staged: Approval | undefined
    try {
      commit = await acceptChanges(
        root,
        run,
        record,
        files,
        verify,
        (base, next, secondParent) => {
          state.integration.begin({
            ref,
            party,
            base,
            next,
            executionId: run.executionId,
            branch: record.target.branch,
            secondParent,
          })
          prepared = true
        },
        fork
          ? { retained: { base: fork.base, revision: fork.revision } }
          : staging
            ? {
                stage(base, revision) {
                  state.tickets.atomic(() => {
                    const latest = active(ref)
                    const readers = eligibleReaders(latest)
                    if (readers.length < 2)
                      throw new ApiError(
                        'CONFLICT',
                        'Fork eligibility changed. Retry approval.',
                      )
                    requireDelegatedReview(latest, party)
                    staged = store.reserveApproval(ref, party)
                    latest.record.forks ??= {}
                    latest.record.forks[run.id] = {
                      result: ref,
                      workId: run.workId,
                      base,
                      revision,
                      children: Object.fromEntries(
                        readers.map((reader) => [reader, null]),
                      ),
                    }
                    state.executions.save(latest.record)
                  })
                },
              }
            : undefined,
      )
    } catch (error) {
      if (error === held && approval) {
        reason(run, 'Approved. Waiting for a merge decision in Group Chat.')
        return approval
      }
      if (
        !prepared ||
        !state.integration.pending() ||
        !recoverIntegration(root, state)
      ) {
        if (error instanceof ApiError) reason(run, error.message)
        throw error
      }
      const saved = store.get(ref.stepRunId)
      if (!saved.commit || !saved.result.approval) throw error
      engine.continueAfterApproval(run.executionId)
      await collect()
      return saved.result.approval
    }
    if (staged) {
      engine.continueAfterApproval(run.executionId)
      return staged
    }
    const accepted = complete(state, ref, commit, party)
    engine.continueAfterApproval(run.executionId)
    await collect()
    return accepted
  }
  async function publishAccepted(
    run: StepRun,
    branch: string,
    chain: WorkChain,
  ) {
    const finish = (ref: ResultRef, head: string) =>
      checkpointApproval(state, ref, head)
    const last = chain.entries.at(-1)
    if (!last || last.ref.stepRunId !== run.id)
      throw new ApiError('CONFLICT', 'Missing work goal approval.')
    const latest = () => {
      const record = state.executions.get(run.executionId)
      if (
        state.executions.latest()?.state.execution.id !== run.executionId ||
        record.target.branch !== branch ||
        !ownsSlot(record.state.execution.status) ||
        !isDeepStrictEqual(record.workChains?.[run.workId], chain)
      )
        throw new ApiError('CONFLICT', 'Work integration assignment changed.')
      return record
    }
    try {
      if (last.head !== chain.head)
        throw new ApiError('CONFLICT', 'Work goal revision changed.')
      const next = await publishWork(
        root,
        branch,
        chain.base,
        chain.entries.map((e) => e.head),
        (position, before, after) => {
          verifyWorkPrefix(
            state,
            latest(),
            run.workId,
            chain,
            position,
            before,
            after,
          )
        },
        (base, next, secondParent) => {
          const record = latest()
          const competitors = new Map<string, StepRun>()
          for (const entry of chain.entries) {
            const member = record.runs.find(
              ({ id }) => id === entry.ref.stepRunId,
            )
            if (!member) throw new ApiError('CONFLICT', 'Missing work member.')
            for (const other of competingWork(record, member, state))
              competitors.set(other.id, other)
          }
          const decision = state.tickets.atomic(() => {
            const outcome = mergeDecision(state, record, run, last.ref, base, [
              ...competitors.values(),
            ])
            if (outcome === 'hold') {
              const previous = record.comparisons?.[run.id]
              if (previous?.base !== base || previous.commit !== next) {
                retainComparison(root, next)
                record.comparisons ??= {}
                record.comparisons[run.id] = {
                  base,
                  revision: last.ref.revision,
                  commit: next,
                }
                state.executions.save(record)
              }
            } else
              state.integration.begin({
                ref: last.ref,
                executionId: run.executionId,
                branch,
                base,
                next,
                secondParent,
                work: { id: run.workId, chain, phase: 'publish' },
              })
            return outcome
          })
          if (decision === 'hold')
            throw new ApiError(
              'BLOCKED',
              'Approved. Waiting for a merge decision in Group Chat.',
            )
        },
      )
      finishWorkPublication(state, latest(), run.workId, chain, next, finish)
    } catch (error) {
      if (
        !state.integration.pending() ||
        !recoverIntegration(root, state) ||
        store.get(run.id).mergeState !== 'merged'
      )
        throw error
    }
    engine.continueAfterApproval(run.executionId)
    await collect()
  }
  async function acceptWork(
    current: ActiveResult,
    files: Map<string, string | null>,
    party: ApprovalParty,
    work: WorkChain,
  ) {
    const { run, record, data } = current
    const ref = data.result.ref
    if (work.published || state.integration.pending())
      throw new ApiError('CONFLICT', 'Work acceptance is not available.')
    const last = work.entries.at(-1)
    let approval: Approval
    let chain = work
    if (
      last?.ref.stepRunId === run.id &&
      work.entries.length === work.steps.length
    ) {
      approval = store.reserveApproval(ref, party)
    } else {
      const steps = workPlacement(state, record, run, work)
      const overlap = artifactConflict(
        record.flow.artifacts,
        files.keys(),
        run.stepId,
      )
      if (overlap) throw new ApiError('CONFLICT', overlap.message)
      const step = record.flow.stages
        .flatMap((stage) => stage.steps)
        .find(({ id }) => id === run.stepId)
      if (step && targetCheckout(root, record.target.branch))
        checkSuppliedOutputs(
          root,
          record.flow,
          protectedSuppliedOutputs(record, run.id, step),
          data.inputs,
        )
      const checkout = { ...run, revision: work.head }
      const selected = selectedWork(state, record, run, data)
      const next = await prepareWorkCommit(root, checkout, files, selected)
      const latest = active(ref)
      if (
        latest.run.workId !== run.workId ||
        latest.run.revision !== run.revision ||
        latest.record.target.branch !== record.target.branch ||
        !isDeepStrictEqual(
          latest.record.workChains?.[run.workId],
          record.workChains?.[run.workId],
        )
      )
        throw new ApiError('CONFLICT', 'Work continuation changed.')
      reviewCurrent(latest)
      reviewedParent(latest)
      if (
        !isDeepStrictEqual(
          workPlacement(state, latest.record, latest.run, work),
          steps,
        )
      )
        throw new ApiError('CONFLICT', 'Work continuation changed.')
      // Refuse Git/index conflicts before recording authority. Recovery may
      // finish an interrupted acceptance, not turn a failed request into one.
      advanceWorkCheckout(
        root,
        checkout,
        next,
        files,
        selectedWork(state, latest.record, latest.run, latest.data),
        true,
      )
      const intent = state.tickets.atomic(() => {
        requireDelegatedReview(latest, party)
        const accepted = store.reserveApproval(ref, party)
        chain = {
          ...work,
          steps,
          head: next,
          entries: [
            ...work.entries,
            {
              ref,
              head: next,
              approval: accepted,
              ...(work.head !== run.revision ? { parent: work.head } : {}),
            },
          ],
        }
        const intent: Intent = {
          ref,
          executionId: run.executionId,
          branch: record.target.branch,
          base: work.head,
          next,
          work: { id: run.workId, chain, phase: 'accept' },
        }
        state.integration.begin(intent)
        return intent
      })
      finishWorkAcceptance(root, state, latest.record, intent)
      const accepted = chain.entries.at(-1)?.approval
      if (!accepted) throw new ApiError('CONFLICT', 'Missing local approval.')
      approval = accepted
    }
    if (chain.entries.length < chain.steps.length) {
      engine.continueAfterApproval(run.executionId)
    } else {
      try {
        await publishAccepted(run, record.target.branch, chain)
      } catch (error) {
        if (!(error instanceof ApiError) || state.integration.pending())
          throw error
        reason(run, error.message)
      }
    }
    return approval
  }
  async function retryPending() {
    if (state.integration.pending()) return false
    let attempted = false
    let blocked = false
    for (const data of store.pendingApprovals()) {
      const current = state.executions.latest()
      if (
        !current ||
        !ownsSlot(current.state.execution.status) ||
        current.state.execution.id !== data.executionId
      )
        continue
      const { ref, approval } = data.result
      if (!approval || publishing.has(ref.stepRunId)) continue
      const run = current.runs.find((r) => r.id === ref.stepRunId)
      const chain = run && current.workChains?.[run.workId]
      if (run && chain && !chain.published) {
        if (
          chain.entries.length !== chain.steps.length ||
          chain.entries.at(-1)?.ref.stepRunId !== run.id ||
          run.status !== 'waiting'
        )
          continue
        attempted = true
        publishing.add(run.id)
        try {
          await publishAccepted(run, current.target.branch, chain)
        } catch (error) {
          if (error instanceof CheckoutBlocked) blocked = true
          reason(
            run,
            error instanceof ApiError
              ? error.message
              : 'Work integration failed.',
          )
        } finally {
          publishing.delete(run.id)
        }
        continue
      }
      if (
        !run ||
        (current.state.steps[run.stepId]?.currentRunId !== run.id &&
          !detachedRepairReview(state, current, run))
      ) {
        store.withdrawApproval(ref)
        continue
      }
      if (run.status !== 'waiting') continue
      if (unpublishedParent(current, run.id)) continue
      const fork = current.forks?.[run.id]
      if (fork && !forkReadyToPublish(current, fork)) continue
      const party: ApprovalParty =
        approval.actor === 'user'
          ? { actor: 'user', authorization: null }
          : { actor: 'assistant', authorization: approval.authorization }
      attempted = true
      try {
        await approve(ref, party)
      } catch (error) {
        if (error instanceof CheckoutBlocked) blocked = true
        else if (
          error instanceof ApiError &&
          error.code === 'CONFLICT' &&
          !fork &&
          !state.integration.pending() &&
          store.get(run.id).mergeState === 'pending'
        )
          store.withdrawApproval(ref)
        reason(
          run,
          error instanceof ApiError
            ? error.message
            : 'Unable to resume merge. Check the project state.',
        )
      }
    }
    return attempted ? { blocked } : false
  }
  const artifacts: ArtifactApi = {
    async listManualEdits(request = {}) {
      const flow = await selected()
      return page(flow ? await edits(root, state, flow) : [], request)
    },
    async confirmManualEdit(request) {
      const flow = await selected()
      if (!flow) throw new ApiError('CONFLICT', 'Select the edited flow first.')
      const current = state.executions.latest()
      if (
        (request.action === 'move' || request.action === 'import') &&
        current &&
        (ownsSlot(current.state.execution.status) ||
          current.state.execution.status === 'paused')
      )
        throw new ApiError(
          'BLOCKED',
          'Finish the active execution before importing target edits.',
        )
      const edit = await applyEdit(root, state, flow, request)
      if (!edit) return []
      const { directory, workId, stepId, base, branch, sourceRunId, commit } =
        edit
      const record = sourceRunId
        ? state.executions.latest()
        : await engine.manualRecord(flow, stepId, { branch, commit: base })
      if (!record) throw new ApiError('CONFLICT', 'Execution changed.')
      const step = record.flow.stages
        .flatMap((s) => s.steps)
        .find((s) => s.id === stepId)
      const status = record.state.steps[stepId]
      if (!step || !status) throw new ApiError('CONFLICT', 'Step changed.')
      const run: StepRun = sourceRunId
        ? state.executions.run(sourceRunId)
        : {
            id: crypto.randomUUID(),
            executionId: record.state.execution.id,
            stepId,
            workId,
            worktree: directory,
            revision: base,
            status: 'waiting',
            freshness: 'missing',
            startedAt: new Date().toISOString(),
            finishedAt: null,
          }
      if (
        run.executionId !== record.state.execution.id ||
        run.worktree !== directory ||
        run.status !== 'waiting' ||
        (sourceRunId && status.currentRunId !== sourceRunId)
      )
        throw new ApiError('CONFLICT', 'The edited worktree changed.')
      const outputRefs = state.integration.atomic(() => {
        if (!sourceRunId) {
          status.currentRunId = run.id
          record.runs.push(run)
          if (state.executions.start(record).outcome !== 'started')
            throw new ApiError('CONFLICT', 'Execution changed.')
        }
        const inputs = recordInputs(root, state, run, record, step)
        const latest = state.executions.get(run.executionId)
        if (edit.inputs) {
          Object.assign(inputs, edit.inputs)
          latest.inputs ??= {}
          latest.inputs[run.id] = inputs
        }
        latest.manualCommits ??= {}
        latest.manualCommits[run.id] = commit
        latest.outputPaths ??= {}
        latest.outputPaths[run.id] = [
          ...new Set([...(latest.outputPaths[run.id] ?? []), ...edit.deleted]),
        ]
        state.executions.save(latest)
        const outcome = finishResult(
          root,
          state,
          run,
          latest,
          step,
          inputs,
          undefined,
          true,
          edit.unselected,
        )
        engine.manualResult(run.id, outcome)
        return store.get(run.id).result.outputs
      })
      await edit.finish()
      return outputRefs
    },
    async getRevision(r) {
      return describe(lookup(r, r.context), r.context)
    },
    async listRevisions(r) {
      const p = page([...entries(r, r.context)], r)
      return { ...p, items: p.items.map((e) => describe(e, r.context)) }
    },
    async getFileContent(r) {
      const { evidence } = lookup(r)
      const hash = evidence.hashes[r.path]
      if (!Object.hasOwn(evidence.hashes, r.path) || !hash)
        throw new ApiError('NOT_FOUND', 'File is outside this artifact.')
      return readPage(root, hash, r)
    },
    async getDiff(r) {
      return diff(
        root,
        lookup({ ...r, revision: r.from }).evidence,
        lookup({ ...r, revision: r.to }).evidence,
        r,
      )
    },
    async getOutputView(r) {
      const { data, evidence } = lookup(r, undefined, r.stepRunId)
      const flow = state.executions.get(data.executionId).flow
      const files = evidence.files.filter(
        (f) => r.path === undefined || f.path === r.path,
      )
      if (!files.length)
        throw new ApiError('NOT_FOUND', 'File is outside this artifact.')
      const { view } = buildView(
        artifact(flow, r.artifactId),
        files,
        reader(root, [evidence]),
      )
      return paginate(view, r)
    },
  }
  function executionState(id?: string) {
    const record =
      id === undefined ? state.executions.latest() : state.executions.get(id)
    if (!record) return null
    const steps = Object.values(record.state.steps).filter(
      (step) =>
        step.currentRunId && (step.status === 'completed' || step.reused),
    )
    if (steps.length && targetCheckout(root, record.target.branch)) {
      const history = store.all(record.flow.key)
      for (const step of steps) {
        const data = history.find(
          (d) => d.result.ref.stepRunId === step.currentRunId,
        )
        if (!data) continue
        try {
          const chain = record.workChains?.[data.workId]
          if (
            !chain?.published &&
            chain?.entries.some((entry) =>
              isDeepStrictEqual(entry.ref, data.result.ref),
            )
          )
            continue
          const owner =
            data.executionId === record.state.execution.id
              ? record
              : state.executions.get(data.executionId)
          step.freshness =
            fresh(root, record.flow, data, history) &&
            resourcesFresh(
              root,
              owner,
              data.result.ref.stepRunId,
              data.result.stepId,
            )
              ? 'fresh'
              : 'stale'
        } catch {
          step.freshness = 'missing'
        }
      }
    }
    return record.state
  }
  return {
    review,
    artifacts,
    executionState,
    approveAsAssistant,
    retryPending,
    collect,
    publishing: () => publishing.size > 0,
  }
}
