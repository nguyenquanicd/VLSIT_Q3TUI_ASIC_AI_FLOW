import { createHash } from 'node:crypto'
import { artifactConflict } from '../../api/artifact-claims'
import type { ArtifactFile, ArtifactRef } from '../../api/artifacts'
import { BranchConditionError } from '../../api/branch-condition'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { CheckResult, ReviewItem } from '../../api/review'
import type { ToolCallDetails } from '../../api/tools'
import type {
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedStep,
  ResolvedTask,
} from '../../api/workflow'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { branchDecision } from './branch-decision'
import { type ExtensionEvidence, evaluateChecks } from './checks'
import {
  capture,
  type Evidence,
  fingerprint,
  matchingPaths,
  readBlob,
} from './evidence'
import { selectionEvidence } from './manual'
import {
  isOmittedInput,
  projectedArtifact,
  projectSelectiveInputs,
} from './selective-inputs'
import { buildView } from './views'

export function artifact(flow: ResolvedFlow, id: string) {
  const found = projectedArtifact(flow, id)
  if (!found) throw new ApiError('NOT_FOUND', 'Unknown artifact.')
  return found
}

/** Supplied outputs are read-only evidence unless explicitly modified. */
export function protectedSuppliedOutputs(
  record: ExecutionRecord,
  runId: StepRun['id'],
  step: ResolvedStep,
): string[] {
  // A confirmed proposal only runs and records its specifically assigned artifact.
  if (record.repairs?.[runId]?.proposal) return []
  return step.outputs.filter(
    (id) =>
      artifact(record.flow, id).source.kind === 'supplied' &&
      !step.modifies.includes(id),
  )
}

export function checkSuppliedOutputs(
  directory: string,
  flow: ResolvedFlow,
  supplied: string[],
  inputs: Record<string, string>,
) {
  for (const id of supplied)
    if (
      !Object.hasOwn(inputs, id) ||
      fingerprint(directory, artifact(flow, id)) !== inputs[id]
    )
      throw new ApiError('CONFLICT', `Supplied output changed: ${id}`)
}

export function reader(root: string, evidence: Evidence[]) {
  return (path: string) => {
    for (const e of evidence) {
      if (Object.hasOwn(e.hashes, path)) {
        const hash = e.hashes[path]
        if (hash) return readBlob(root, hash)
      }
    }
    throw new ApiError('NOT_FOUND', 'File is outside this result.')
  }
}

export function recordInputs(
  root: string,
  state: ProjectState,
  run: StepRun,
  record: ExecutionRecord,
  step: ResolvedStep,
) {
  const inputs: Record<string, string> = Object.create(null)
  const { flow } = projectSelectiveInputs(record, step.id)
  const supplied = protectedSuppliedOutputs(record, run.id, step)
  for (const id of step.modifies) {
    inputs[id] = capture(root, run.worktree, artifact(record.flow, id)).revision
  }
  for (const input of step.inputs) {
    if (!input.required && !flow.artifacts.some((a) => a.id === input.id))
      continue
    const declaration = artifact(flow, input.id)
    if (isOmittedInput(declaration)) continue
    const data = capture(root, run.worktree, declaration)
    if (input.required && !data.files.length)
      throw new ApiError('BLOCKED', `Required input is missing: ${input.id}`)
    inputs[input.id] = data.revision
  }
  for (const id of supplied) {
    const data = capture(root, run.worktree, artifact(record.flow, id))
    if (!data.files.length)
      throw new ApiError('BLOCKED', `Supplied output is missing: ${id}`)
    inputs[id] = data.revision
  }
  const latest = state.executions.get(run.executionId)
  latest.inputs ??= {}
  const prior = latest.inputs[run.id]
  if (prior) {
    for (const id of supplied)
      if (inputs[id] !== prior[id])
        throw new ApiError('CONFLICT', `Supplied output changed: ${id}`)
    for (const { id } of step.inputs) {
      if (!step.modifies.includes(id) && prior[id] !== inputs[id])
        throw new ApiError(
          'CONFLICT',
          `Input changed since the step started: ${id}`,
        )
    }
    return prior
  }
  latest.outputPaths ??= {}
  latest.outputPaths[run.id] ??= [
    ...new Set([...step.outputs, ...step.modifies]),
  ]
    .filter((id) => !supplied.includes(id))
    .flatMap((id) => matchingPaths(run.worktree, artifact(record.flow, id)))
  latest.inputs[run.id] = inputs
  state.executions.save(latest)
  return inputs
}

export function captureToolInputs(
  flow: ResolvedFlow,
  run: StepRun,
  task: ResolvedTask,
) {
  return Object.fromEntries(
    task.read.map((id) => [id, fingerprint(run.worktree, artifact(flow, id))]),
  )
}

// A later failed or incomplete invocation supersedes earlier successful calls.
export function applicableTools(
  state: ProjectState,
  run: StepRun,
  flow: ResolvedFlow,
  step: ResolvedStep,
  inputs: Record<string, string>,
) {
  const calls = new Map<string, ToolCallDetails>()
  for (const invocation of state.tools.invocations(run.id)) {
    const name = invocation.declarationId
    if (!name) continue
    calls.delete(name)
    const id = invocation.toolCallIds.at(-1)
    if (!id || invocation.type !== 'tool' || invocation.status !== 'completed')
      continue
    const task = step.tasks.find((task) => task.id === invocation.taskId)
    const call = state.tools.call(id)
    if (
      task?.type !== 'tool' ||
      task.tool !== call.tool ||
      call.taskInvocationId !== invocation.id ||
      call.executionId !== run.executionId ||
      call.stepId !== run.stepId ||
      call.worktree !== run.worktree ||
      call.status !== 'completed' ||
      call.exitCode === null
    )
      continue
    const revisions = call.inputRevisions ?? inputs
    if (
      task.read.every(
        (key) =>
          Object.hasOwn(revisions, key) &&
          revisions[key] === fingerprint(run.worktree, artifact(flow, key)),
      )
    )
      calls.set(name, call)
  }
  return calls
}

export function finishResult(
  root: string,
  state: ProjectState,
  run: StepRun,
  storedRecord: ExecutionRecord,
  step: ResolvedStep,
  inputs: Record<string, string>,
  failure?: string,
  manual = false,
  unselected: string[] = [],
  extensions?: Map<number, ExtensionEvidence>,
) {
  const record = projectSelectiveInputs(storedRecord, step.id)
  const flow = record.flow.key
  const gate =
    record.preview.steps.find((row) => row.stepId === step.id)?.gate ??
    step.gate
  const latest = state.executions.get(run.executionId)
  const baseline = latest.outputPaths?.[run.id] ?? []
  const currentPaths = new Set<string>()
  const writes = new Map<string, Evidence>()
  const outputs: ArtifactRef[] = []
  const checks: CheckResult[] = []
  const rows: Omit<ReviewItem, 'result'>[] = []
  const calls = manual
    ? new Map<string, ToolCallDetails>()
    : applicableTools(state, run, record.flow, step, inputs)
  const files = new Map<string, ArtifactFile[]>()
  const declarations: ResolvedArtifact[] = []
  const supplied = protectedSuppliedOutputs(record, run.id, step)
  const protectedPaths = new Set<string>()
  let decision: ReturnType<typeof branchDecision>
  try {
    for (const id of new Set([...step.outputs, ...step.modifies])) {
      const declaration = artifact(record.flow, id)
      let data = capture(root, run.worktree, declaration)
      if (unselected.length) {
        const prior = state.results.get(run.id)
        const original =
          prior.evidence[
            prior.result.outputs.findIndex((output) => output.artifactId === id)
          ]
        if (!original)
          throw new ApiError('CONFLICT', 'Missing prior output revision.')
        data = selectionEvidence(original, data, unselected)
      }
      if (supplied.includes(id)) {
        if (data.revision !== inputs[id])
          throw new ApiError('CONFLICT', `Supplied output changed: ${id}`)
        for (const file of data.files) protectedPaths.add(file.path)
      } else {
        for (const file of data.files) currentPaths.add(file.path)
      }
      declarations.push(declaration)
      writes.set(id, data)
      files.set(id, data.files)
      outputs.push({ flow, artifactId: id, revision: data.revision })
    }
    if ([...protectedPaths].some((path) => currentPaths.has(path)))
      throw new ApiError(
        'CONFLICT',
        'Generated output overlaps supplied files.',
      )
    const conflict = artifactConflict(
      record.flow.artifacts,
      new Set([...baseline, ...currentPaths]),
      run.stepId,
    )
    if (conflict) throw new ApiError('CONFLICT', conflict.message)
    const sources = [...writes.values()]
    const captured = step.next ? new Map(writes) : undefined
    for (const { id } of step.inputs) {
      if (files.has(id) || !Object.hasOwn(inputs, id)) continue
      const data = capture(root, run.worktree, artifact(record.flow, id))
      if (inputs[id] !== data.revision)
        throw new ApiError(
          'CONFLICT',
          `Input was modified during execution: ${id}`,
        )
      files.set(id, data.files)
      sources.push(data)
      captured?.set(id, data)
    }
    const read = reader(root, sources)
    for (const declaration of declarations) {
      const list = files.get(declaration.id) ?? []
      if (!list.length)
        throw new ApiError(
          'VALIDATION_ERROR',
          `Missing output: ${declaration.id}`,
        )
      rows.push(...buildView(declaration, list, read).items)
    }
    if (!failure) {
      if (!manual && extensions) {
        for (const { evidence } of extensions.values()) {
          for (const ref of evidence) {
            if (
              ref.kind === 'artifact' &&
              ref.revision !==
                (writes.get(ref.id)?.revision ??
                  inputs[ref.id] ??
                  omittedRevision(ref.id))
            )
              throw new ApiError(
                'CONFLICT',
                'Artifact changed during extension checks.',
              )
            if (
              ref.kind === 'tool_call' &&
              ![...calls.values()].some((call) => call.id === ref.id)
            )
              throw new ApiError(
                'CONFLICT',
                'Tool evidence changed during extension checks.',
              )
          }
        }
      }
      checks.push(
        ...evaluateChecks(
          step,
          declarations,
          files,
          read,
          calls,
          manual ? undefined : extensions,
          record.flow,
        ),
      )
      const bad = checks.find(
        (c) => c.status === 'failed' || c.status === 'pending',
      )
      if (bad) failure = bad.reason ?? 'Required check did not pass.'
      if (!failure && captured)
        decision = branchDecision(
          root,
          step,
          latest,
          captured,
          writes,
          calls,
          state.results,
        )
    }
  } catch (error) {
    failure ??=
      error instanceof ApiError || error instanceof BranchConditionError
        ? error.message
        : 'Could not validate step outputs.'
  }
  function omittedRevision(id: string) {
    const declaration = projectedArtifact(record.flow, id)
    if (declaration && isOmittedInput(declaration))
      return fingerprint(run.worktree, declaration)
  }
  const deleted = baseline.filter(
    (path) => !currentPaths.has(path) && !protectedPaths.has(path),
  )
  const branch = decision?.branch
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        run.id,
        gate,
        inputs,
        outputs,
        deleted,
        manual,
        record.manualCommits?.[run.id],
        checks,
        [...calls.values()].map((c) => c.id),
        failure,
        ...(branch ? [branch] : []),
        ...(decision?.indirect?.length ? [decision.indirect] : []),
      ]),
    )
    .digest('hex')
  const ref = { stepRunId: run.id, revision }
  // Self evidence uses this final revision; its artifact IDs and contents
  // already contributed to the hash through branch and outputs.
  const branchFeedback = [
    ...(decision?.self?.map((artifactId) => ({ source: ref, artifactId })) ??
      []),
    ...(decision?.indirect ?? []),
  ]
  const items = rows.map((row) => ({ ...row, result: ref }))
  const pending = state.tickets
    .all(flow)
    .filter(
      ({ ticket }) =>
        ticket.context.stepRunId === run.id &&
        ticket.status !== 'done' &&
        (ticket.feedback ||
          (ticket.evidence[0]?.kind === 'step_ticket' &&
            ticket.blocking &&
            ticket.status !== 'resolved')),
    )
  state.tickets.atomic(() => {
    for (const thread of pending) {
      if (
        !thread.ticket.evidence.some(
          (e) => e.kind === 'result' && e.id === run.id,
        )
      ) {
        thread.ticket.evidence.push({ kind: 'result', id: run.id, revision })
        state.tickets.put(thread)
      }
    }
    const generated = record.generated?.[run.id]
    state.results.put({
      generated,
      ...(branchFeedback.length ? { branchFeedback } : {}),
      flow,
      workId: run.workId,
      executionId: run.executionId,
      inputs,
      items,
      checks,
      evidence: [...writes.values()],
      approvable: !failure,
      deleted,
      manual,
      result: {
        ref,
        ...(branch ? { branch } : {}),
        stepId: step.id,
        gate,
        outputs,
        blockingTickets: pending
          .filter(({ ticket }) => ticket.blocking)
          .map(({ ticket }) => ticket.id),
        review: {
          total: items.length,
          remaining: items.length,
          byArtifact: [],
        },
        approval: null,
        canApprove: false,
        repairStarted: false,
      },
    })
  })
  if (failure) return { status: 'failed' as const, reason: failure }
  return {
    status: 'waiting' as const,
    reason:
      gate === 'manual'
        ? 'Awaiting gate approval.'
        : 'Awaiting delegated gate approval.',
  }
}

export function fresh(
  directory: string,
  flow: ResolvedFlow,
  data: StoredResult,
  approved: StoredResult[] = [],
) {
  const step = flow.stages
    .flatMap((s) => s.steps)
    .find((s) => s.id === data.result.stepId)
  if (!step) return false
  for (const { id, invalidateOnChange } of step.inputs) {
    if (
      !invalidateOnChange ||
      step.modifies.includes(id) ||
      !Object.hasOwn(data.inputs, id)
    )
      continue
    if (fingerprint(directory, artifact(flow, id)) !== data.inputs[id])
      return false
  }
  for (const output of data.result.outputs) {
    const declaration = artifact(flow, output.artifactId)
    const current = fingerprint(directory, declaration)
    if (current === output.revision) continue
    const index = declaration.modifiers.indexOf(step.id)
    if (
      !approved.some(
        (other) =>
          other.commit &&
          other.result.approval &&
          declaration.modifiers.indexOf(other.result.stepId) > index &&
          other.result.outputs.some(
            (o) => o.artifactId === output.artifactId && o.revision === current,
          ),
      )
    )
      return false
  }
  return true
}
