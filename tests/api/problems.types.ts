import type { ProjectClient } from '../../src/api/client'
import type {
  Problem,
  ProblemDetails,
  ProblemEvent,
  ProblemId,
} from '../../src/api/problems'

export function updateProblems(
  current: Map<ProblemId, Problem>,
  event: ProblemEvent,
) {
  if (event.type === 'problems.cleared') current.delete(event.id)
  else current.set(event.problem.id, event.problem)
  return event.counts
}

export function inspect(problem: Problem) {
  const { target, location } = problem
  if (target.kind === 'definition')
    return { definition: target.definition, location }
  return problem.detail
}

export function remedy(
  client: ProjectClient,
  { target, actions }: ProblemDetails,
) {
  if (target.kind === 'connection' && actions.includes('reconnect'))
    return () => client.connections.reconnect(target.connectionId)
  if (target.kind === 'source' && actions.includes('trust'))
    return () =>
      client.workspace.trustExternalSource(target.source, target.revision)
}
