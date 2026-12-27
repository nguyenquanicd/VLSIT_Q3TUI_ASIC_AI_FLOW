import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { ToolCallDetails } from '../../api/tools'
import { readPage } from '../artifacts/evidence'
import {
  type ExecutionRecord,
  handbackEvidence,
} from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { removeToolWork } from '../runtime/tools/log'
import { removeMergedWorktree } from './worktrees'

type Cleanup = NonNullable<ExecutionRecord['cleanup']>[string]

function result(state: ProjectState, run: StepRun) {
  try {
    return state.results.get(run.id)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') return
    throw error
  }
}

function publishedFiles(root: string, results: StoredResult[]) {
  const outputs = new Map<string, string | null>()
  const generated: Record<string, string> = Object.create(null)
  for (const data of results) {
    if (data.evidence.length !== data.result.outputs.length)
      throw Error('Incomplete output evidence.')
    for (const [i, evidence] of data.evidence.entries()) {
      const ref = data.result.outputs[i]
      if (!ref || ref.revision !== evidence.revision)
        throw Error('Output revision changed.')
      for (const file of evidence.files) {
        const hash = evidence.hashes[file.path]
        if (!hash) throw Error('Missing output evidence.')
        // A bounded read verifies the entire durable blob before discarding
        // the checkout. Historical reads use this same evidence store.
        readPage(root, hash, { ...ref, path: file.path, limit: 1 })
        outputs.set(file.path, hash)
      }
    }
    for (const path of data.deleted ?? []) outputs.set(path, null)
    Object.assign(generated, data.generated)
  }
  return { outputs, generated }
}

function plan(state: ProjectState, executionId: string, workId: string) {
  if (state.tickets.retainsWork(workId)) return
  const owners = state.executions.workOwners(workId)
  const owner = owners.find((r) => r.state.execution.id === executionId)
  const work = owner?.runs.find(
    (r) => r.workId === workId && r.status === 'completed',
  )
  if (!owner || !work || state.integration.pending()) return
  const chain = owner.workChains?.[workId]
  if (chain && !chain.published) return
  const calls: ToolCallDetails[] = []
  const results: StoredResult[] = []
  const commits: string[] = []
  const replaced = new Set(
    owners.flatMap((r) =>
      Object.entries(r.repairs ?? {})
        .filter(([id]) =>
          r.runs.some((run) => run.workId === workId && run.id === id),
        )
        .map(([, repair]) => repair.original.stepRunId),
    ),
  )
  for (const record of owners) {
    if (record.ticketPasses?.some((pass) => pass.workId === workId)) return
    for (const run of [...record.runs].reverse()) {
      if (run.workId !== workId) continue
      if (
        run.executionId !== record.state.execution.id ||
        run.worktree !== work.worktree ||
        record.target.branch !== owner.target.branch
      )
        throw Error('Inconsistent work identity.')
      const data = result(state, run)
      if (!data?.commit) {
        // Obsolete attempts can share the checkout. An outstanding verifier
        // or live reporter still owns it even after the repair was approved.
        if (run.status !== 'skipped' && !replaced.has(run.id)) return
        if (
          run.status === 'running' ||
          data?.mergeState === 'pending' ||
          (record.state.steps[run.stepId]?.currentRunId === run.id &&
            record.state.execution.status !== 'superseded')
        )
          return
      } else {
        if (
          run.status !== 'completed' ||
          !data.result.approval ||
          data.executionId !== run.executionId ||
          data.workId !== workId ||
          !same(data.flow, record.flow.key) ||
          data.result.stepId !== run.stepId ||
          data.result.ref.stepRunId !== run.id ||
          data.result.approval.result.stepRunId !== run.id ||
          data.result.approval.result.revision !== data.result.ref.revision
        )
          throw Error('Inconsistent merged result.')
        commits.push(data.commit)
        results.push(data)
      }
      for (const invocation of state.tools.invocations(run.id)) {
        if (invocation.status === 'running') return
        for (const id of invocation.toolCallIds) {
          const call = state.tools.call(id)
          if (!call.endedAt) return
          if (
            call.id !== id ||
            call.taskInvocationId !== invocation.id ||
            call.executionId !== run.executionId ||
            call.stepId !== run.stepId ||
            call.worktree !== work.worktree
          )
            throw Error('Tool call identity changed.')
          calls.push(call)
        }
      }
    }
  }
  if (!commits.length) return
  if (
    chain &&
    (chain.steps.length === 0 ||
      chain.entries.length !== chain.steps.length ||
      chain.entries.at(-1)?.head !== chain.head ||
      !chain.entries.every((entry, index) => {
        const member = owner.runs.find(({ id }) => id === entry.ref.stepRunId)
        const data = results.find(
          ({ result }) => result.ref.stepRunId === entry.ref.stepRunId,
        )
        const prior = chain.entries[index - 1]
        const parent = prior?.head ?? chain.base
        const repair = owner.runs.find(({ id }) => id === prior?.ref.stepRunId)
        return (
          member?.workId === workId &&
          member.stepId === chain.steps[index] &&
          (entry.parent === undefined
            ? member.revision === parent
            : entry.parent === parent &&
              ((owner.repairs?.[member.id]?.intervention?.commit ===
                member.revision &&
                handbackEvidence(state, owner, member) === 'verified') ||
                (repair &&
                  owner.repairs?.[repair.id]?.verifier === member.id &&
                  handbackEvidence(state, owner, repair) === 'verified'))) &&
          data?.commit === entry.head &&
          isDeepStrictEqual(data.result.ref, entry.ref) &&
          isDeepStrictEqual(data.result.approval, entry.approval)
        )
      }))
  )
    throw Error('Inconsistent published work chain.')
  return {
    work,
    checkoutHead: chain?.head,
    branch: owner.target.branch,
    commits,
    results,
    calls,
  }
}

function recordCleanup(
  state: ProjectState,
  executionId: string,
  workId: string,
  next: Cleanup,
) {
  const record = state.executions.get(executionId)
  const prior = record.cleanup?.[workId]
  if (
    prior?.status === 'done' ||
    (prior?.status === next.status && prior.reason === next.reason)
  )
    return
  record.cleanup = { ...record.cleanup, [workId]: next }
  state.executions.save(record)
}

// Called only after publication is durable. A cleanup failure must not turn a
// successful approval into a failed one. A missing marker is retryable too.
export async function cleanupMerged(
  root: string,
  state: ProjectState,
  onlyWork?: string,
): Promise<void> {
  if (
    state.integration.pending() ||
    realpathSync(root) !== realpathSync(state.root)
  )
    return
  // Ticket completion retries only its assigned Work, even if its checkout
  // was shared across executions. Recovery still discovers all publications.
  const candidates =
    onlyWork === undefined
      ? state.executions.cleanupCandidates()
      : state.executions.workOwners(onlyWork).flatMap((record) => {
          if (record.cleanup?.[onlyWork]?.status === 'done') return []
          const published = record.runs.some(
            (run) => run.workId === onlyWork && result(state, run)?.commit,
          )
          if (!published) return []
          return [{ executionId: record.state.execution.id, workId: onlyWork }]
        })
  for (const { executionId, workId } of candidates) {
    const save = (entry: Cleanup) =>
      recordCleanup(state, executionId, workId, entry)
    try {
      const job = plan(state, executionId, workId)
      if (!job) {
        save({ status: 'pending' })
        continue
      }
      const { outputs, generated } = publishedFiles(root, job.results)
      await removeMergedWorktree(
        root,
        job.work,
        job.branch,
        job.commits,
        outputs,
        () => {
          const current = plan(state, executionId, workId)
          if (!current || JSON.stringify(current) !== JSON.stringify(job))
            throw new ApiError('CONFLICT', 'Work changed during cleanup.')
        },
        generated,
        job.checkoutHead,
      )
      if (state.tickets.retainsWork(workId)) {
        save({ status: 'pending' })
        continue
      }
      for (const call of job.calls) removeToolWork(root, call)
      save({ status: 'done' })
    } catch (error) {
      const reason =
        error instanceof ApiError && error.code === 'CONFLICT'
          ? error.message
          : 'Cannot safely clean up the merged checkout or tool working directories.'
      save({
        status: 'blocked',
        reason: `${reason} Inspect the retained work before retrying cleanup.`,
      })
    }
  }
}
