import { branchSuccessors } from '../../api/definition-branches'
import type { StepInstanceId } from '../../api/workflow'
import type { ExecutionRecord } from '../persistence/execution-store'

export function branchGraph(record: ExecutionRecord) {
  const steps = record.flow.stages.flatMap(({ steps }) => steps)
  if (!steps.some(({ next }) => next)) return
  const byId = new Map(steps.map((step) => [step.id, step]))
  const planned = new Set(record.preview.steps.map(({ stepId }) => stepId))
  const order = Map.groupBy(
    record.flow.dependencies.filter(({ reason }) => reason === 'stage_order'),
    ({ from }) => from,
  )
  const successors = Map.groupBy(record.flow.dependencies, ({ from }) => from)
  const outgoing = new Map(
    steps.map(({ id }) => [
      id,
      branchSuccessors(record.flow, id).flatMap(({ target, returning }) =>
        returning || target === '$fail' || target === '$end' ? [] : [target],
      ),
    ]),
  )
  const structural = (id: StepInstanceId) => [
    ...(outgoing.get(id) ?? []),
    // A jump replaces stage order; it does not promote a bypassed lane to a root.
    ...(order.get(id) ?? []).map(({ to }) => to),
  ]
  const omitted = new Set<StepInstanceId>()
  for (const step of steps) {
    if (!step.next || planned.has(step.id)) continue
    for (const target of structural(step.id)) omitted.add(target)
  }
  // A selected lane may cross unchecked ordinary steps, but not an unchecked
  // decision or an explicit jump to an unchecked target.
  function throughOrdinary(entries: Iterable<StepInstanceId>) {
    const seen = new Set(entries)
    const found = new Set<StepInstanceId>()
    for (const id of seen) {
      if (planned.has(id)) found.add(id)
      else if (!byId.get(id)?.next)
        for (const { to } of order.get(id) ?? []) seen.add(to)
    }
    return found
  }
  const orderedFrom = (id: StepInstanceId) =>
    (order.get(id) ?? []).map(({ to }) => to)
  const incoming = new Set<StepInstanceId>()
  for (const id of planned) {
    if (byId.get(id)?.next)
      for (const to of outgoing.get(id) ?? []) incoming.add(to)
    for (const to of throughOrdinary(orderedFrom(id))) incoming.add(to)
  }
  // The explicit target itself is not traversable if unchecked. Its ordered
  // descendants are still downstream of that unauthorized entry, not roots.
  for (const { id, next } of steps) {
    if (!next || !planned.has(id)) continue
    for (const to of outgoing.get(id) ?? []) {
      if (planned.has(to)) continue
      omitted.add(to)
    }
  }
  for (const id of omitted)
    for (const target of structural(id)) omitted.add(target)
  for (const target of omitted) incoming.add(target)
  const namedTargets = new Set(
    steps.flatMap(({ id, next }) => (next ? (outgoing.get(id) ?? []) : [])),
  )
  const runs = new Map(record.runs.map((run) => [run.id, run]))
  function chosen(id: StepInstanceId) {
    const runId = record.state.steps[id]?.currentRunId
    const run = runId ? runs.get(runId) : undefined
    const outcome = run && record.branchApplied?.[run.id]
    const decision = run?.branch
    const target = decision?.target
    if (
      !run ||
      outcome !== 'taken' ||
      record.branchBypasses?.[run.id] ||
      !decision ||
      decision.returning ||
      !target ||
      target === '$end' ||
      target === '$fail' ||
      !planned.has(target)
    )
      return
    return { runId: run.id, target }
  }
  function reach(possible: boolean) {
    const visited = new Set(
      [...planned].filter(
        (id) => !incoming.has(id) || record.branchEntries?.[id],
      ),
    )
    for (const id of visited) {
      const row = record.state.steps[id]
      const run = row?.currentRunId ? runs.get(row.currentRunId) : undefined
      const applied = run && record.branchApplied?.[run.id]
      let next: StepInstanceId[]
      if (byId.get(id)?.next) {
        if (applied) {
          const edge = chosen(id)
          next = edge ? [edge.target] : []
        } else if (possible) {
          next = [
            ...(outgoing.get(id) ?? []).filter((to) => planned.has(to)),
            ...throughOrdinary(
              orderedFrom(id).filter((to) => !namedTargets.has(to)),
            ),
          ]
        } else next = []
      } else next = [...throughOrdinary(orderedFrom(id))]
      for (const target of next) if (planned.has(target)) visited.add(target)
    }
    return visited
  }
  function impacted(target: StepInstanceId) {
    const seen = new Set([target])
    for (const id of seen) {
      for (const next of outgoing.get(id) ?? [])
        if (planned.has(next)) seen.add(next)
      for (const next of throughOrdinary(orderedFrom(id))) seen.add(next)
      for (const { to } of successors.get(id) ?? [])
        if (planned.has(to)) seen.add(to)
    }
    return seen
  }
  function supersedeBypasses(source: StepInstanceId, target: StepInstanceId) {
    const affected = impacted(target)
    function canReach(
      start: StepInstanceId,
      end: StepInstanceId,
      outgoing: (id: StepInstanceId) => Iterable<StepInstanceId>,
    ) {
      const seen = new Set([start])
      for (const id of seen) {
        if (id === end) return true
        for (const next of outgoing(id)) seen.add(next)
      }
      return false
    }
    const chosenPath = (id: StepInstanceId) => {
      const choice = chosen(id)
      return byId.get(id)?.next
        ? choice
          ? [choice.target]
          : []
        : throughOrdinary(orderedFrom(id))
    }
    const structuralPath = (id: StepInstanceId) =>
      !planned.has(id) && byId.get(id)?.next ? [] : structural(id)
    const passesTarget = canReach(target, source, chosenPath)
    // Retire only an older choice that could have led to the reentry target,
    // but instead bypassed it along the selected path that produced this
    // return. Its first hop need not be inside the region being reset.
    // Paths already passing through the target and independent ingress to a
    // shared join do not lose their authorization.
    const superseded = [...planned].flatMap((id) => {
      const edge = chosen(id)
      return edge &&
        !affected.has(id) &&
        edge.target !== target &&
        canReach(id, target, structuralPath) &&
        !(passesTarget && canReach(edge.target, target, chosenPath)) &&
        canReach(edge.target, source, (id) =>
          [...chosenPath(id)].filter((next) => next !== target),
        )
        ? [edge.runId]
        : []
    })
    for (const id of superseded) {
      record.branchBypasses ??= {}
      record.branchBypasses[id] = true
    }
  }
  return { byId, reach, impacted, omitted, supersedeBypasses }
}

export const skippedByBranch = 'Not selected by the approved branch.'
export const omittedController =
  'Required branch decision is outside this execution.'

export function skipBranches(
  record: ExecutionRecord,
  possible: ReadonlySet<StepInstanceId>,
  omitted: ReadonlySet<StepInstanceId>,
) {
  const excluded = new Set(
    record.preview.steps.flatMap(({ stepId }) =>
      possible.has(stepId) || omitted.has(stepId) ? [] : [stepId],
    ),
  )
  const dependencies = Map.groupBy(record.flow.dependencies, ({ from }) => from)
  const steps = record.flow.stages.flatMap(({ steps }) => steps)
  const byId = new Map(steps.map((step) => [step.id, step]))
  for (const id of excluded) {
    for (const edge of dependencies.get(id) ?? []) {
      if (edge.reason === 'run_after') excluded.add(edge.to)
      if (
        edge.reason === 'artifact' &&
        !byId
          .get(edge.to)
          ?.inputs.some(
            ({ id, required }) => id === edge.artifactId && !required,
          )
      )
        excluded.add(edge.to)
    }
  }
  for (const { stepId } of record.preview.steps) {
    const step = record.state.steps[stepId]
    if (!step || step.currentRunId || step.reused) continue
    if (step.status === 'pending' && excluded.has(stepId)) {
      step.status = 'skipped'
      step.reason = skippedByBranch
    } else if (
      step.status === 'pending' &&
      omitted.has(stepId) &&
      !possible.has(stepId)
    ) {
      step.status = 'blocked'
      step.reason = omittedController
    } else if (
      (step.reason === skippedByBranch || step.reason === omittedController) &&
      possible.has(stepId) &&
      !excluded.has(stepId)
    ) {
      step.status = 'pending'
      delete step.reason
    }
  }
}
