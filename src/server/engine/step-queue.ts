import type { ExecutionRecord } from '../persistence/execution-store'
import type { StepQueueEntry } from '../persistence/ticket-store'

type Pass = NonNullable<ExecutionRecord['ticketPasses']>[number]

// A waiting pass retains priority over flow work but occupies no slot.
// Only selected turns exclude later tickets for the same recipient.
export function selectTickets(
  queue: StepQueueEntry[],
  active: Pass[],
  running: string[],
  capacity: number,
  activeWorktrees: readonly string[] = [],
) {
  const busy = new Set([...running, ...active.map((p) => p.stepId)])
  const held = new Set([
    ...active.map((p) => p.stepId),
    ...queue.flatMap((q) => (q.actor ? [q.stepId, q.actor] : [q.stepId])),
  ])
  const selected: Pass[] = []
  const worktrees = new Set([
    ...activeWorktrees,
    ...active.map((p) => p.workId),
  ])
  let available = capacity - running.length - active.length
  for (const q of queue) {
    if (available <= 0) break
    if (q.status !== 'pending' && q.status !== 'running') continue
    const stepId = q.actor ?? q.stepId
    if (
      busy.has(stepId) ||
      worktrees.has(q.workId) ||
      active.some((p) => p.id === q.id)
    )
      continue
    selected.push({ id: q.id, stepId, workId: q.workId })
    busy.add(stepId)
    worktrees.add(q.workId)
    available--
  }
  return { selected, held, available: Math.max(0, available) }
}

// A confirmed repair owns its ticket's turn. Do not start another
// investigation for that step until the repair yields its slot.
export function repairOwners(record: ExecutionRecord) {
  const owners = new Set<string>()
  for (const [id, entry] of Object.entries(record.repairs ?? {})) {
    if (!entry.proposal || entry.verifier) continue
    const step = record.state.steps[entry.proposal.recipient]
    if (
      step?.currentRunId === id &&
      (step.status === 'pending' || step.status === 'running')
    )
      owners.add(entry.proposal.recipient)
  }
  return owners
}
