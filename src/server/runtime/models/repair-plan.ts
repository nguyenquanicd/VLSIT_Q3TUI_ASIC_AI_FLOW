import { isDeepStrictEqual } from 'node:util'
import type { StepRun, TaskInvocation } from '../../../api/execution'
import type { Ticket } from '../../../api/tickets'
import type { ResolvedInvocation, ResolvedStep } from '../../../api/workflow'
import type { ExecutionRecord } from '../../persistence/execution-store'

export const repairCoordinator = '$repair'

export function precedesReporter(
  record: ExecutionRecord,
  recipient: StepRun['stepId'],
  reporter: StepRun['stepId'],
) {
  if (recipient === reporter) return false
  const reached = new Set([recipient])
  for (const stepId of reached)
    for (const edge of record.flow.dependencies)
      if (edge.from === stepId) reached.add(edge.to)
  return reached.has(reporter)
}

export function repairWritable(
  record: ExecutionRecord,
  step: ResolvedStep,
  artifactId: string,
) {
  const artifact = record.flow.artifacts.find(({ id }) => id === artifactId)
  return (
    artifact &&
    ((artifact.source.kind === 'output' &&
      artifact.source.stepId === step.id &&
      step.outputs.includes(artifactId)) ||
      (step.modifies.includes(artifactId) &&
        artifact.modifiers.includes(step.id) &&
        (artifact.source.kind === 'output' || artifact.source.writable)))
  )
}

export function proposalRepairScope(
  record: ExecutionRecord,
  run: StepRun,
  step: ResolvedStep,
  ticket: Ticket,
  proposal: NonNullable<Ticket['proposal']>,
) {
  const { artifactId } = proposal
  const reporter = record.runs.find((r) => r.id === ticket.context.stepRunId)
  if (
    proposal.recipient !== step.id ||
    (proposal.runId !== undefined && proposal.runId !== run.id) ||
    !reporter ||
    reporter.worktree !== run.worktree ||
    ticket.context.workId !== run.workId ||
    reporter.workId !== run.workId ||
    !repairWritable(record, step, artifactId) ||
    step.tasks.some((task) => task.id === repairCoordinator)
  )
    return
  const inputs = step.inputs
    .filter((input) => record.flow.artifacts.some((a) => a.id === input.id))
    .map((input) => input.id)
  return { artifactId, read: [...new Set([...inputs, artifactId])] }
}

export function repairPlan(
  step: ResolvedStep,
  invocations: ResolvedInvocation[],
  artifactId: string,
  read: string[],
) {
  const allowed = invocations.filter((entry) => {
    const task = step.tasks.find((t) => t.id === entry.taskId)
    return (
      entry.id !== 'finish' &&
      entry.id !== repairCoordinator &&
      task?.read.every((id) => read.includes(id)) &&
      task.write.every((w) => w.artifactId === artifactId)
    )
  })
  const coordinator: ResolvedInvocation = {
    id: repairCoordinator,
    taskId: repairCoordinator,
    arguments: {},
    next: ['finish', ...allowed.map((entry) => entry.id)],
  }
  const taskIds = new Set(allowed.map((entry) => entry.taskId))
  const scoped: ResolvedStep = {
    ...step,
    outputs: step.outputs.filter((id) => id === artifactId),
    modifies: step.modifies.filter((id) => id === artifactId),
    tasks: [
      {
        id: repairCoordinator,
        type: 'llm',
        read,
        write: [{ artifactId, from: 'direct' }],
        arguments: {},
        outputFormat: 'text',
        assets: [],
        skills: [],
      },
      ...step.tasks.filter((task) => taskIds.has(task.id)),
    ],
  }
  return {
    step: scoped,
    declarations: [
      coordinator,
      ...allowed.map((entry) => ({ ...entry, next: repairCoordinator })),
    ],
  }
}

export function repairDeclaration(
  declaration: ResolvedInvocation,
  visited: ReadonlySet<string>,
): ResolvedInvocation {
  return declaration.id === repairCoordinator && Array.isArray(declaration.next)
    ? {
        ...declaration,
        next: [
          'finish',
          ...declaration.next.slice(1).filter((id) => !visited.has(id)),
        ],
      }
    : declaration
}

/** Replay the authorized proposal plan up to the active invocation. */
export function matchesRepairPlan(
  plan: ReturnType<typeof repairPlan>,
  history: TaskInvocation[],
  invocationId: string,
  expected: ResolvedInvocation,
  choice: (id: string) => string | undefined,
) {
  let current: ResolvedInvocation | undefined = plan.declarations[0]
  const visited = new Set<string>()
  for (const invocation of history) {
    if (!current) return false
    const task = plan.step.tasks.find(({ id }) => id === current?.taskId)
    if (
      invocation.declarationId !== current.id ||
      invocation.taskId !== current.taskId ||
      invocation.type !== task?.type
    )
      return false
    const declaration = repairDeclaration(current, visited)
    if (invocation.id === invocationId)
      return isDeepStrictEqual(declaration, expected)
    if (invocation.status !== 'completed') return false
    visited.add(current.id)
    const next = Array.isArray(declaration.next)
      ? choice(invocation.id)
      : declaration.next
    if (
      Array.isArray(declaration.next) &&
      (!next || !declaration.next.includes(next))
    )
      return false
    current = plan.declarations.find(({ id }) => id === next)
  }
  return false
}
