import type {
  AuthoredNext,
  BranchTarget,
  ResolvedFlow,
  ResolvedStep,
  StepBranch,
  StepDependency,
  StepInstanceId,
} from './workflow'

export function parseBranchDeclaration(value: unknown): AuthoredNext {
  function nonblank(value: unknown, field: string) {
    if (typeof value !== 'string' || !value.trim())
      throw Error(`Expected a nonempty ${field}.`)
    return value
  }
  if (typeof value === 'string') return nonblank(value, 'next target')
  if (!Array.isArray(value) || !value.length)
    throw Error('Expected a next target or an ordered branch list.')
  return value.map((choice, i) => {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice))
      throw Error('Expected a branch mapping.')
    const last = i === value.length - 1
    const allowed = last ? ['otherwise', 'reason'] : ['when', 'step', 'reason']
    if (!Object.keys(choice).every((key) => allowed.includes(key)))
      throw Error('Branch conditions must precede the final otherwise.')
    const { reason } = choice
    const metadata =
      reason === undefined ? {} : { reason: nonblank(reason, 'reason') }
    return last
      ? {
          otherwise: nonblank(choice.otherwise, 'final otherwise'),
          ...metadata,
        }
      : {
          when: nonblank(choice.when, 'when condition'),
          step: nonblank(choice.step, 'branch target'),
          ...metadata,
        }
  })
}

export function resolveBranches(
  declaration: AuthoredNext,
  target: (ref: string) => BranchTarget,
): StepBranch[] {
  if (typeof declaration === 'string') return [{ target: target(declaration) }]
  return declaration.map(({ reason, ...choice }) => ({
    ...('otherwise' in choice
      ? { target: target(choice.otherwise) }
      : { target: target(choice.step), when: choice.when }),
    ...(reason === undefined ? {} : { reason }),
  }))
}

/** Control successors only. Prerequisites are never implicit branch choices. */
export function branchSuccessors(
  flow: ResolvedFlow,
  id: StepInstanceId,
): StepBranch[] {
  const stageId = id.slice(0, id.indexOf('.'))
  const step = flow.stages
    .find(({ id }) => id === stageId)
    ?.steps.find((step) => step.id === id)
  return (
    step?.next ??
    flow.dependencies
      .filter((edge) => edge.reason === 'stage_order' && edge.from === id)
      .map(({ to }) => ({ target: to }))
  )
}

type Link = Pick<StepDependency, 'from' | 'to'>
type ArtifactLink = Extract<StepDependency, { reason: 'artifact' }>

function closure(
  edges: ReadonlyMap<StepInstanceId, readonly Link[]>,
  roots: Iterable<StepInstanceId>,
  omit?: StepInstanceId,
) {
  const seen = new Set([...roots].filter((id) => id !== omit))
  for (const id of seen)
    for (const { to } of edges.get(id) ?? []) if (to !== omit) seen.add(to)
  return seen
}

function isStep(target: BranchTarget): target is StepInstanceId {
  return target !== '$end' && target !== '$fail'
}

export function validateBranchGraph(
  steps: ResolvedStep[],
  dependencies: StepDependency[],
  diagnostics: {
    feedback(step: ResolvedStep, id: string, from: StepInstanceId): void
    bypass(
      branch: StepInstanceId,
      consumer: StepInstanceId,
      id: string,
      from: StepInstanceId,
    ): never
  },
) {
  const branches = steps.flatMap((step) =>
    (step.next ?? []).flatMap((branch) =>
      isStep(branch.target)
        ? [{ from: step.id, to: branch.target, branch }]
        : [],
    ),
  )
  if (!steps.some((step) => step.next)) return

  const byId = new Map(steps.map((step) => [step.id, step]))
  const structural = dependencies.filter(({ reason }) => reason !== 'artifact')
  const order = structural.filter(({ reason }) => reason === 'stage_order')
  const implicit = order.filter(
    ({ from }) => byId.get(from)?.next === undefined,
  )
  const actualOrder = [
    ...implicit,
    ...structural.filter(({ reason }) => reason === 'run_after'),
  ]
  const declared = Map.groupBy(structural, ({ from }) => from)
  for (const { from, to, branch } of branches) {
    if (closure(declared, [to]).has(from)) branch.returning = true
  }

  // Orient rooted control before consulting data. Otherwise a report flowing
  // back to the entry can be mistaken for the forward route.
  const control = [
    ...implicit,
    ...branches.filter(({ branch }) => !branch.returning),
  ]
  const incoming = new Set([...order, ...control].map(({ to }) => to))
  const roots = steps.map(({ id }) => id).filter((id) => !incoming.has(id))
  const outgoingControl = Map.groupBy(control, ({ from }) => from)
  const entered = closure(outgoingControl, roots)
  for (const { from, to, branch } of branches) {
    if (
      !branch.returning &&
      entered.has(from) &&
      !closure(declared, [from]).has(to) &&
      !closure(outgoingControl, roots, to).has(from)
    )
      branch.returning = true
  }

  const artifacts = dependencies.filter(
    (edge): edge is ArtifactLink => edge.reason === 'artifact',
  )
  const rootedReturns = branches.filter(({ branch }) => branch.returning)
  const rootedForward = Map.groupBy(
    [...actualOrder, ...branches.filter(({ branch }) => !branch.returning)],
    ({ from }) => from,
  )
  // Data can still establish a cross-stage forward route. Exclude edges
  // opposing an established return route, including its intermediate readers.
  const data = Map.groupBy(
    [
      ...actualOrder,
      ...artifacts.filter(
        ({ from: writer, to: reader }) =>
          !rootedReturns.some(
            ({ from, to }) =>
              (from === writer && to === reader) ||
              (closure(rootedForward, [to]).has(reader) &&
                closure(rootedForward, [reader]).has(writer) &&
                closure(rootedForward, [writer]).has(from)),
          ),
      ),
    ],
    ({ from }) => from,
  )
  for (const { from, to, branch } of branches)
    if (
      !branch.returning &&
      !closure(declared, [from]).has(to) &&
      closure(data, [to]).has(from)
    )
      branch.returning = true

  const forward = branches.filter(({ branch }) => !branch.returning)
  const returns = branches.filter(({ branch }) => branch.returning)
  const ahead = Map.groupBy([...actualOrder, ...forward], ({ from }) => from)
  const reachability = (data: readonly ArtifactLink[]) =>
    Map.groupBy([...actualOrder, ...forward, ...data], ({ from }) => from)

  // A reverse data edge may feed any reader after the loop entry. The reader
  // must occur before its writer on a forward route, and the writer must be
  // able to reach the return source without doubling back through the reader.
  function inLoop(
    edge: ArtifactLink,
    graph: ReadonlyMap<StepInstanceId, readonly Link[]>,
  ) {
    const writer = edge.from
    const reader = edge.to
    const self = writer === reader
    return (
      (self || !closure(ahead, [writer]).has(reader)) &&
      closure(graph, [reader]).has(writer) &&
      returns.some(
        ({ from, to }) =>
          closure(graph, [to], self ? undefined : writer).has(reader) &&
          closure(graph, [writer], self ? undefined : reader).has(from),
      )
    )
  }
  const candidates = reachability(artifacts)
  const feedback = new Set(artifacts.filter((edge) => inLoop(edge, candidates)))
  const actual = reachability(artifacts.filter((edge) => !feedback.has(edge)))
  for (const { from, to, branch } of branches) {
    if (branch.returning && !closure(actual, [to]).has(from))
      throw Error(`${from}.next has no reachable return path from ${to}.`)
  }

  for (let i = dependencies.length - 1; i >= 0; i--) {
    const edge = dependencies[i]
    if (
      edge?.reason !== 'artifact' ||
      !feedback.has(edge) ||
      !inLoop(edge, actual)
    )
      continue
    const step = byId.get(edge.to)
    if (!step) continue
    diagnostics.feedback(step, edge.artifactId, edge.from)
    dependencies.splice(i, 1)
  }

  // The execution planner keeps declared stage order. A forward branch cannot
  // contradict those constraints or another forward choice.
  const constraints = [...dependencies, ...forward]
  const outgoing = Map.groupBy(constraints, ({ from }) => from)
  const counts = new Map<StepInstanceId, number>()
  for (const { to } of constraints) counts.set(to, (counts.get(to) ?? 0) + 1)
  const ready = steps.map(({ id }) => id).filter((id) => !counts.has(id))
  for (const id of ready)
    for (const { to } of outgoing.get(id) ?? []) {
      const count = (counts.get(to) ?? 0) - 1
      counts.set(to, count)
      if (count === 0) ready.push(to)
    }
  if (ready.length !== steps.length)
    throw Error('Dependency or branch cycle in flow.')

  validateBranchBypass(
    steps,
    dependencies,
    order,
    [...implicit, ...forward],
    ready,
    diagnostics.bypass,
  )
}

function validateBranchBypass(
  steps: ResolvedStep[],
  dependencies: StepDependency[],
  order: readonly Link[],
  control: readonly Link[],
  topological: StepInstanceId[],
  bypass: Parameters<typeof validateBranchGraph>[2]['bypass'],
) {
  // A later stage or another lane with no control predecessor is independent,
  // even if an artifact prerequisite will make it wait for a particular result.
  const possible = [...order, ...control]
  const incoming = new Set(possible.map(({ to }) => to))
  const roots = steps.map(({ id }) => id).filter((id) => !incoming.has(id))
  const byId = new Map(steps.map((step) => [step.id, step]))
  const actual = Map.groupBy(control, ({ from }) => from)
  const potential = Map.groupBy(possible, ({ from }) => from)
  const required = dependencies.filter((edge): edge is ArtifactLink => {
    if (edge.reason !== 'artifact') return false
    const step = byId.get(edge.to)
    return (
      step?.inputs.some(
        ({ id, required }) => id === edge.artifactId && required,
      ) === true || step?.modifies.includes(edge.artifactId) === true
    )
  })
  const reverse = topological.toReversed()
  for (const edge of required) {
    // Compute all paths that cannot bypass this producer. Real choices use
    // OR reachability; implicit fan-out runs all eligible children. Checking
    // one branch at a time misses a producer that two lanes can both bypass.
    const unavoidable = new Set([edge.from])
    for (const id of reverse) {
      const next = byId.get(id)?.next?.filter((branch) => !branch.returning)
      const alwaysRunsProducer = next
        ? next.length > 0 &&
          next.every(({ target }) => isStep(target) && unavoidable.has(target))
        : actual.get(id)?.some(({ to }) => unavoidable.has(to))
      if (alwaysRunsProducer) unavoidable.add(id)
    }
    if (roots.some((id) => unavoidable.has(id))) continue
    const avoiding = Map.groupBy(
      control.filter(({ to }) => !unavoidable.has(to)),
      ({ from }) => from,
    )
    const reached = closure(avoiding, roots)
    if (!reached.has(edge.to)) continue
    const source = steps.find(
      ({ id, next }) =>
        next?.some(({ returning }) => !returning) &&
        reached.has(id) &&
        closure(potential, [id]).has(edge.from),
    )
    if (source) bypass(source.id, edge.to, edge.artifactId, edge.from)
  }
}
