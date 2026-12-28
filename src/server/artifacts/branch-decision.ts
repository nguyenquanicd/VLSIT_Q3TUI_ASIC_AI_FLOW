import {
  type BranchOperand,
  type BranchScalar,
  branchField,
  evaluateBranchCondition,
} from '../../api/branch-condition'
import { ApiError } from '../../api/error'
import type { BranchDecision } from '../../api/execution'
import type { ToolCallDetails } from '../../api/tools'
import type { ResolvedStep, StepInstanceId } from '../../api/workflow'
import { branchGraph } from '../engine/branch-routing'
import { admittedStep } from '../engine/selective-plan'
import type { ExecutionRecord } from '../persistence/execution-store'
import type {
  ResultBranchFeedback,
  ResultStore,
} from '../persistence/result-store'
import { type Evidence, readBlob } from './evidence'

type DecisionEvidence = {
  branch: BranchDecision
  self?: string[]
  indirect?: ResultBranchFeedback[]
}

/** Choose from the exact snapshots gathered for this result, never live paths. */
export function branchDecision(
  root: string,
  step: ResolvedStep,
  record: ExecutionRecord,
  captured: ReadonlyMap<string, Evidence>,
  writes: ReadonlyMap<string, Evidence>,
  calls: ReadonlyMap<string, ToolCallDetails>,
  results: ResultStore,
): DecisionEvidence | undefined {
  if (!step.next) return
  const actual: Record<string, BranchScalar> = Object.create(null)
  const documents = new Map<string, unknown>()
  function read(operand: BranchOperand): unknown {
    if (operand.scope === 'invocation')
      return (
        (operand.id ? calls.get(operand.id) : [...calls.values()].at(-1))
          ?.exitCode ?? undefined
      )
    if (operand.scope === 'parameters')
      return branchField(step.parameters, operand.fields)
    const id = operand.artifact
    if (!documents.has(id)) {
      const data = captured.get(id)
      const file = data?.files[0]
      const hash = file && data?.hashes[file.path]
      if (!hash || !file || data?.files.length !== 1 || file.binary)
        throw new ApiError(
          'VALIDATION_ERROR',
          `Branch artifact "${id}" requires one captured JSON file.`,
        )
      let document: unknown
      try {
        document = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            readBlob(root, hash),
          ),
        )
      } catch {
        throw new ApiError(
          'VALIDATION_ERROR',
          `Cannot read branch JSON evidence for "${id}".`,
        )
      }
      documents.set(id, document)
    }
    return branchField(documents.get(id), operand.fields)
  }
  const choice = step.next.find(
    ({ when }) =>
      when === undefined || evaluateBranchCondition(when, step, read, actual),
  )
  if (!choice)
    throw new ApiError('VALIDATION_ERROR', 'Branch has no matching choice.')
  if (!choice.returning) return { branch: { ...choice, actual } }
  const count =
    (record.branchLoops?.[JSON.stringify([step.id, choice.target])] ?? 0) + 1
  const configured = record.settings?.find(
    ([, { path }]) => path[0] === 'execution' && path[1] === 'max_flow_loops',
  )?.[1].value
  const limit =
    typeof configured === 'number' &&
    Number.isSafeInteger(configured) &&
    configured > 0
      ? configured
      : 5
  const feedback = new Map<string, ResultBranchFeedback | undefined>()
  const target = choice.target
  if (
    target !== '$end' &&
    target !== '$fail' &&
    admittedStep(record, target) &&
    record.preview.steps.some(({ stepId }) => stepId === target)
  ) {
    const graph = branchGraph(record)
    if (graph) {
      const writers = returnPath(record, graph, target, step.id)
      for (const recipient of graph.impacted(target)) {
        if (!admittedStep(record, recipient)) continue
        const inputs = graph.byId.get(recipient)?.inputs ?? []
        for (const { id, feedbackFrom } of inputs) {
          if (!feedbackFrom || feedback.has(id)) continue
          if (feedbackFrom === step.id) {
            if (writes.get(id)?.files.length) feedback.set(id, undefined)
          } else if (writers.has(feedbackFrom)) {
            const source = approvedOutput(record, results, feedbackFrom, id)
            if (source) feedback.set(id, { source, artifactId: id })
          }
        }
      }
    }
  }
  return {
    branch: {
      ...choice,
      actual,
      loop: { count, limit },
      ...(feedback.size ? { feedback: [...feedback.keys()] } : {}),
    },
    self: [...feedback.keys()].filter((id) => !feedback.get(id)),
    indirect: [...feedback.values()].flatMap((entry) => (entry ? [entry] : [])),
  }
}

/** Intersect the taken forward path from the return target with the deciding
 * step's prerequisites. A completed sibling is not a source for this return. */
function returnPath(
  record: ExecutionRecord,
  graph: NonNullable<ReturnType<typeof branchGraph>>,
  target: StepInstanceId,
  decider: StepInstanceId,
) {
  const dependencies = Map.groupBy(record.flow.dependencies, ({ from }) => from)
  const reachable = graph.reach(false)
  const planned = new Set(record.preview.steps.map(({ stepId }) => stepId))
  const seen = new Set([target])
  const parents = new Map<StepInstanceId, StepInstanceId[]>()
  const runs = new Map(record.runs.map((run) => [run.id, run]))
  for (const from of seen) {
    if (from === decider) continue
    const next = graph.byId.get(from)?.next
    const current = record.state.steps[from]?.currentRunId
    const run = current ? runs.get(current) : undefined
    const taken =
      next && run && record.branchApplied?.[run.id] === 'taken'
        ? run.branch
        : undefined
    const destinations = (dependencies.get(from) ?? []).flatMap(
      ({ to, reason }) => {
        if (reason === 'stage_order' && next) return []
        if (!reachable.has(to) && to !== decider) {
          // Match routing through unchecked ordinary stage entries only.
          if (
            reason !== 'stage_order' ||
            planned.has(to) ||
            graph.byId.get(to)?.next
          )
            return []
        }
        return [to]
      },
    )
    if (
      taken &&
      !taken.returning &&
      taken.target !== '$end' &&
      taken.target !== '$fail' &&
      admittedStep(record, taken.target) &&
      (reachable.has(taken.target) || taken.target === decider)
    )
      destinations.push(taken.target)
    for (const to of destinations) {
      if (graph.omitted.has(to)) continue
      const incoming = parents.get(to)
      if (incoming) incoming.push(from)
      else parents.set(to, [from])
      seen.add(to)
    }
  }
  const path = new Set<StepInstanceId>(seen.has(decider) ? [decider] : [])
  for (const id of path)
    for (const from of parents.get(id) ?? []) path.add(from)
  return path
}

function approvedOutput(
  record: ExecutionRecord,
  results: ResultStore,
  producer: StepInstanceId,
  artifactId: string,
) {
  if (
    !admittedStep(record, producer) ||
    !record.preview.steps.some(({ stepId }) => stepId === producer)
  )
    return
  const step = record.state.steps[producer]
  const run = record.runs.find(({ id }) => id === step?.currentRunId)
  if (
    !step ||
    !run ||
    step.reused ||
    step.status !== 'completed' ||
    step.freshness !== 'fresh' ||
    run.status !== 'completed' ||
    run.freshness !== 'fresh' ||
    run.stepId !== producer ||
    run.executionId !== record.state.execution.id
  )
    return
  let stored: ReturnType<ResultStore['get']>
  try {
    stored = results.get(run.id)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') return
    throw error
  }
  const { result } = stored
  const index = result.outputs.findIndex(
    (output) => output.artifactId === artifactId,
  )
  const evidence = stored.evidence[index]
  const output = result.outputs[index]
  if (
    stored.executionId !== run.executionId ||
    stored.workId !== run.workId ||
    result.stepId !== producer ||
    !stored.approvable ||
    result.repairStarted ||
    !result.approval ||
    result.approval.result.stepRunId !== run.id ||
    result.approval.result.revision !== result.ref.revision ||
    !output ||
    evidence?.revision !== output.revision ||
    !evidence.files.length
  )
    return
  return result.ref
}
