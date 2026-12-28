import { ApiError } from '../../api/error'
import type {
  DefinitionUpdate,
  ExecuteRequest,
  ExecutionPreview,
  StepExecutionPlan,
  StepStatus,
} from '../../api/execution'
import type {
  Gate,
  ResolvedFlow,
  ResolvedStep,
  StepInstanceId,
} from '../../api/workflow'
import { isOptionalInput } from '../artifacts/selective-inputs'

type Graph = Pick<ResolvedFlow, 'key' | 'dependencies'> & {
  stages: {
    steps: (Pick<ResolvedStep, 'id' | 'gate' | 'next'> &
      Partial<Pick<ResolvedStep, 'inputs' | 'outputs' | 'modifies'>>)[]
  }[]
}

function forwardChoices(flow: Graph, includeReturns = false) {
  return flow.stages.flatMap(({ steps }) =>
    steps.flatMap(({ id: from, next }) =>
      (next ?? []).flatMap(({ target: to, returning }) =>
        to === '$end' || to === '$fail' || (returning && !includeReturns)
          ? []
          : [{ from, to }],
      ),
    ),
  )
}

// An earlier approval cannot stand in for a fresh choice or for the work
// reached by that choice. Include returns here, but not in range traversal.
export function choiceAffectedSteps(flow: Graph): ReadonlySet<string> {
  const sources = new Set(
    flow.stages.flatMap(({ steps }) =>
      steps.filter(({ next }) => next !== undefined).map(({ id }) => id),
    ),
  )
  if (!sources.size) return sources
  const outgoing = Map.groupBy(
    [...flow.dependencies, ...forwardChoices(flow, true)],
    ({ from }) => from,
  )
  for (const id of sources)
    for (const { to } of outgoing.get(id) ?? []) sources.add(to)
  return sources
}

function invalid(message: string): never {
  throw new ApiError('VALIDATION_ERROR', message)
}

function traverse(
  edges: Map<StepInstanceId, Set<StepInstanceId>>,
  start: StepInstanceId,
) {
  if (!edges.has(start)) invalid(`Unknown step instance: ${start}`)
  const seen = new Set([start])
  for (const id of seen)
    for (const adjacent of edges.get(id) ?? []) seen.add(adjacent)
  return seen
}

export function delegation(
  stepId: StepInstanceId,
  gate: Gate,
  action: 'run' | 'reuse',
): StepExecutionPlan {
  switch (gate) {
    case 'manual':
      return { stepId, action, gate, approval: false, questions: false }
    case 'auto':
      return { stepId, action, gate, approval: true, questions: false }
    case 'unattended':
      return { stepId, action, gate, approval: true, questions: true }
  }
}

export function planExecution(
  flow: Graph,
  request: ExecuteRequest,
  usable: ReadonlySet<string> = new Set(),
  update?: DefinitionUpdate,
) {
  const { scope = { type: 'all' }, mode = 'default', force = false } = request
  if (scope.type === 'selected')
    invalid('Selected execution requires artifact evidence.')
  const steps = flow.stages.flatMap((stage) => stage.steps)
  const incoming = new Map<StepInstanceId, Set<StepInstanceId>>()
  const outgoing = new Map<StepInstanceId, Set<StepInstanceId>>()
  for (const { id } of steps) {
    if (incoming.has(id)) invalid(`Ambiguous step instance: ${id}`)
    incoming.set(id, new Set())
    outgoing.set(id, new Set())
  }
  for (const { from, to } of [...flow.dependencies, ...forwardChoices(flow)]) {
    if (!incoming.has(to) || !outgoing.has(from))
      invalid('Unresolved dependency.')
    incoming.get(to)?.add(from)
    outgoing.get(from)?.add(to)
  }
  const after = 'from' in scope ? traverse(outgoing, scope.from) : null
  const before = 'to' in scope ? traverse(incoming, scope.to) : null
  const selected = update
    ? new Set(update.affectedSteps)
    : new Set(
        steps
          .filter(
            ({ id }) =>
              (!after || after.has(id)) && (!before || before.has(id)),
          )
          .map((s) => s.id),
      )
  if (!selected.size) invalid('No reachable steps in the requested range.')
  const required = new Set(selected)
  const affected = choiceAffectedSteps(flow)
  const reuse = (id: StepInstanceId) =>
    !affected.has(id) &&
    usable.has(id) &&
    !((force || update) && selected.has(id))
  // A usable prerequisite already represents validated upstream evidence.
  for (const id of required) {
    if (reuse(id)) continue
    for (const parent of incoming.get(id) ?? []) required.add(parent)
  }
  const preview: ExecutionPreview = {
    id: crypto.randomUUID(),
    flow: flow.key,
    mode,
    scope: update
      ? {
          type: 'update',
          revision: update.revision,
          affectedSteps: update.affectedSteps,
        }
      : scope,
    force,
    blockers: [],
    steps: steps
      .filter((s) => required.has(s.id))
      .map(({ id, gate }) => {
        const effective = selected.has(id)
          ? mode === 'default'
            ? gate
            : mode
          : 'manual'
        const row = delegation(id, effective, reuse(id) ? 'reuse' : 'run')
        if (!selected.has(id))
          row.reason = 'Required prerequisite outside the requested range.'
        return row
      }),
  }
  return preview
}

// Only validated, completed or explicitly reused results unblock a dependency.
// The caller supplies free slots after accounting for existing reservations.
export function readySteps(
  flow: Graph,
  plan: ExecutionPreview,
  states: ReadonlyMap<string, StepStatus>,
  slots: number,
  reusedPrerequisites: ReadonlySet<string> = new Set(),
) {
  if (slots <= 0 || plan.blockers.some((b) => b.severity === 'error')) return []
  const satisfied = new Set(
    plan.steps
      .filter(
        (s) => s.action === 'reuse' || states.get(s.stepId) === 'completed',
      )
      .map((s) => s.stepId),
  )
  const planned = new Set(plan.steps.map(({ stepId }) => stepId))
  const definitions = new Map(
    flow.stages.flatMap(({ steps }) => steps.map((step) => [step.id, step])),
  )
  const branched = [...definitions.values()].some(({ next }) => next)
  const blocked = new Set(
    flow.dependencies
      .filter((edge) => {
        const { from, to, reason } = edge
        if (satisfied.has(from)) return false
        if (
          branched &&
          states.get(from) === 'skipped' &&
          (reason === 'stage_order' ||
            (edge.reason === 'artifact' &&
              isOptionalInput(definitions.get(to), edge.artifactId)))
        )
          return false
        return plan.scope.type === 'selected'
          ? reason !== 'artifact' && planned.has(from)
          : planned.has(from) || !reusedPrerequisites.has(from)
      })
      .map((edge) => edge.to),
  )
  if (plan.scope.type === 'selected') {
    // Contract a lane's stage-order edges across omitted or reused steps.
    // Do not infer edges from display order: seeded lanes can run in parallel.
    const after = Map.groupBy(
      flow.dependencies.filter(({ reason }) => reason === 'stage_order'),
      ({ from }) => from,
    )
    const runners = new Set(
      plan.steps
        .filter(({ action }) => action === 'run')
        .map(({ stepId }) => stepId),
    )
    for (const start of runners) {
      if (satisfied.has(start) || (branched && states.get(start) === 'skipped'))
        continue
      const next = new Set([start])
      for (const id of next)
        for (const { to } of after.get(id) ?? []) {
          if (runners.has(to)) blocked.add(to)
          else next.add(to)
        }
    }
    for (const row of plan.selection ?? [])
      if (
        row.artifacts.some(
          ({ direction, status, producer, required }) =>
            direction === 'input' &&
            status === 'pending' &&
            producer !== undefined &&
            !satisfied.has(producer) &&
            (required || !branched || states.get(producer) !== 'skipped'),
        )
      )
        blocked.add(row.stepId)
  }
  return plan.steps
    .filter(
      (s) =>
        s.action === 'run' &&
        (states.get(s.stepId) ?? 'pending') === 'pending' &&
        !blocked.has(s.stepId),
    )
    .slice(0, slots)
    .map((s) => s.stepId)
}

export function isForkReader(flow: Graph, producer: string, reader: string) {
  // Publication can invalidate a reused prerequisite outside this fork.
  const incoming = flow.dependencies.filter(({ to }) => to === reader)
  const affected = choiceAffectedSteps(flow)
  return (
    !affected.has(producer) &&
    !affected.has(reader) &&
    incoming.some(({ reason }) => reason === 'artifact') &&
    incoming.every(({ from }) => from === producer)
  )
}

export function linearWork(
  flow: Graph,
  preview: ExecutionPreview,
  first: StepInstanceId,
): StepInstanceId[] {
  if (preview.scope.type === 'selected') return [first]
  const planned = new Map(preview.steps.map((row) => [row.stepId, row.action]))
  const steps = [first]
  for (const producer of steps) {
    const children = new Set(
      flow.dependencies
        .filter(({ from, to }) => from === producer && planned.has(to))
        .map(({ to }) => to),
    )
    const [child] = children
    if (
      children.size !== 1 ||
      !child ||
      planned.get(child) !== 'run' ||
      steps.includes(child) ||
      !isForkReader(flow, producer, child)
    )
      break
    steps.push(child)
  }
  return steps
}

// This is a local fork, not a grant to bypass other dependencies.
export function forkReaders(
  flow: Graph,
  plan: ExecutionPreview,
  states: ReadonlyMap<string, StepStatus>,
  producer: string,
  slots: number,
  eligible: (reader: StepInstanceId) => boolean = () => true,
) {
  if (
    plan.scope.type === 'selected' ||
    slots < 2 ||
    states.get(producer) !== 'waiting'
  )
    return []
  const projected = new Map(states)
  projected.set(producer, 'completed')
  const readers = readySteps(flow, plan, projected, plan.steps.length)
    .filter((id) => isForkReader(flow, producer, id) && eligible(id))
    .slice(0, slots)
  return readers.length >= 2 ? readers : []
}
