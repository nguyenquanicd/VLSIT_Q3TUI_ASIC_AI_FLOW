import type {
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedStep,
  StepDependency,
  StepInstanceId,
} from '../../api/workflow'
import type { ExecutionRecord } from '../persistence/execution-store'

// The projected declarations retain their selectors for write-conflict checks.
// The in-memory mark only changes reads, and is never serialized.
const absent = new WeakSet<ResolvedArtifact>()
const declaredAbsent = new WeakMap<
  ResolvedFlow,
  Map<string, ResolvedArtifact>
>()

export function isOmittedInput(artifact: ResolvedArtifact) {
  return absent.has(artifact)
}

export function projectedArtifact(flow: ResolvedFlow, id: string) {
  return (
    flow.artifacts.find((artifact) => artifact.id === id) ??
    declaredAbsent.get(flow)?.get(id)
  )
}

export function isOptionalInput(
  step:
    | Partial<Pick<ResolvedStep, 'inputs' | 'outputs' | 'modifies'>>
    | undefined,
  id: string,
) {
  return (
    step?.inputs?.some((input) => input.id === id && !input.required) ===
      true &&
    !step.outputs?.includes(id) &&
    !step.modifies?.includes(id)
  )
}

export function projectSelectiveInputs(
  record: ExecutionRecord,
  stepId: StepInstanceId,
): ExecutionRecord {
  const steps = record.flow.stages.flatMap(({ steps }) => steps)
  const step = steps.find(({ id }) => id === stepId)
  if (!step) return record
  const selected = record.preview.scope.type === 'selected'
  const selection = selected ? record.selectiveEvidence?.[stepId] : undefined
  const branched = steps.some(({ next }) => next)
  if (!branched && !selection?.some(({ omitted }) => omitted)) return record
  const currentId = record.state.steps[stepId]?.currentRunId
  const run = record.runs.find(
    (run) =>
      run.id === currentId &&
      run.stepId === stepId &&
      run.executionId === record.state.execution.id,
  )
  const incoming = branched
    ? record.flow.dependencies.filter(
        (edge): edge is Extract<StepDependency, { reason: 'artifact' }> =>
          edge.reason === 'artifact' && edge.to === stepId,
      )
    : []
  const ids = new Set(
    step.inputs.flatMap(({ id, feedbackFrom }) => {
      if (!isOptionalInput(step, id)) return []
      // The only grant for feedback is the binding on this receiving run.
      // In particular, committed bytes from a prior execution do not count.
      if (feedbackFrom) return run?.feedback?.includes(id) ? [] : [id]
      const binding = selection?.find(({ artifactId }) => artifactId === id)
      if (binding?.omitted) return [id]
      const candidates =
        selected && binding?.pending
          ? [binding.pending]
          : incoming.flatMap((edge) =>
              !selected && edge.artifactId === id ? [edge.from] : [],
            )
      if (!candidates.length) return []
      // Once input evidence was captured, future choices must not change
      // what a suspended or still-running invocation was allowed to see.
      const captured = run && record.inputs?.[run.id]
      if (captured) return Object.hasOwn(captured, id) ? [] : [id]
      const skipped = candidates.some((from) => {
        const producer = record.state.steps[from]
        return producer?.status === 'skipped' && !producer.reused
      })
      return skipped ? [id] : []
    }),
  )
  if (!ids.size) return record
  const missing = new Map<string, ResolvedArtifact>()
  const flow = {
    ...record.flow,
    artifacts: record.flow.artifacts.map((artifact) => {
      if (!ids.delete(artifact.id) || isOmittedInput(artifact)) return artifact
      const projected = { ...artifact }
      absent.add(projected)
      return projected
    }),
  }
  for (const id of ids) {
    // A declared optional input can lack a source. It grants an empty read,
    // not a path or a writable artifact, and never enters the resolved flow.
    const artifact: ResolvedArtifact = {
      id,
      paths: [],
      excludes: [],
      consumers: [stepId],
      modifiers: [],
      source: { kind: 'supplied', writable: false },
    }
    absent.add(artifact)
    missing.set(id, artifact)
  }
  declaredAbsent.set(flow, missing)
  return { ...record, flow }
}
