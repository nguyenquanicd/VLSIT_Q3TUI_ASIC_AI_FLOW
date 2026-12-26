import type {
  ResolvedArtifact,
  ResolvedFlow,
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

export function projectSelectiveInputs(
  record: ExecutionRecord,
  stepId: StepInstanceId,
): ExecutionRecord {
  if (record.preview.scope.type !== 'selected') return record
  const omitted = new Set(
    record.selectiveEvidence?.[stepId]?.flatMap(({ artifactId, omitted }) =>
      omitted ? [artifactId] : [],
    ),
  )
  if (!omitted.size) return record
  const step = record.flow.stages
    .flatMap(({ steps }) => steps)
    .find(({ id }) => id === stepId)
  if (!step) return record
  const ids = new Set(
    step.inputs.flatMap(({ id, required }) =>
      !required &&
      omitted.has(id) &&
      !step.outputs.includes(id) &&
      !step.modifies.includes(id)
        ? [id]
        : [],
    ),
  )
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
