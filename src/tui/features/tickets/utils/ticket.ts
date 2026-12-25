import { isDeepStrictEqual } from 'node:util'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Page } from '../../../../api/common'
import type {
  AgentActivity,
  Answer,
  MentionCandidate,
  Participant,
  Question,
  Ticket,
  TicketStatus,
} from '../../../../api/tickets'

export const status = {
  open: { icon: cod.circle, label: 'Open' },
  'in-progress': { icon: cod.play_circle, label: 'In progress' },
  resolved: { icon: cod.check, label: 'Resolved' },
  're-open': { icon: cod.issue_reopened, label: 'Reopened' },
  done: { icon: cod.pass, label: 'Done' },
} satisfies Record<TicketStatus, { icon: string; label: string }>

export function participant(p: Participant) {
  return p.type === 'step' ? p.stepId : p.type === 'user' ? 'User' : 'Assistant'
}

export function sourceLabel(ticket: Ticket) {
  const feedback = ticket.feedback
  if (!feedback) return ''
  const { target, selection } = feedback
  return [
    feedback.intent === 'discuss' ? 'Discuss' : 'Request Changes',
    target.kind === 'output'
      ? target.path
      : target.kind === 'log'
        ? target.invocationId
        : null,
    target.kind === 'output' ? target.item?.itemId : null,
    selection?.kind === 'lines'
      ? `Lines ${selection.first}-${selection.last}`
      : selection?.text,
  ]
    .filter(Boolean)
    .join(' / ')
}

export async function collect<T>(
  read: (cursor?: string) => Promise<Page<T>>,
  signal: AbortSignal,
) {
  const items: T[] = []
  let cursor: string | undefined
  do {
    signal.throwIfAborted()
    const page = await read(cursor)
    items.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return items
}

export function canAnswer(q: Question) {
  return q.status === 'open' && q.recipient.type === 'user'
}

export function applicationBadge(
  answer: Answer,
  theme: ReturnType<typeof useTheme>,
) {
  const required = answer.targets.filter(
    (t) => t.application !== 'not_required',
  )
  if (!required.length) return
  const applied = required.filter((t) => t.application === 'applied').length
  if (!applied) return { icon: cod.watch, label: 'Pending', fg: theme.chart1 }
  if (applied === required.length)
    return { icon: cod.pass, label: 'Applied', fg: theme.chart2 }
  return {
    icon: cod.pie_chart,
    label: `Applied ${applied}/${required.length}`,
    fg: theme.chart1,
  }
}

export function mentionTokens(text: string) {
  return text.matchAll(/(?<![\w@])@([\w-]+(?:\.[\w-]+)*)/g)
}

export function mentioned(
  text: string,
  candidates: MentionCandidate[],
  choices: Record<string, string>,
  assigned: string,
) {
  const names = new Set(Array.from(mentionTokens(text), (match) => match[1]))
  return candidates
    .filter(
      (c) =>
        c.participant.type !== 'user' && names.has(participant(c.participant)),
    )
    .map((candidate) => {
      const name = participant(candidate.participant)
      const trees = candidate.worktrees
      const selected = choices[name] ?? assigned
      const workId =
        trees.find((tree) => tree.workId === selected)?.workId ??
        (trees.length === 1 ? trees[0]?.workId : undefined)
      return { ...candidate, name, workId }
    })
}

export function resolutionAction(ticket: Ticket) {
  const { feedback, proposal, status } = ticket
  if (status === 'done' || status === 'resolved' || ticket.escalation) return
  if (proposal) {
    if (proposal.mode === 'manual' && !proposal.runId) return 'Preview repair'
    return
  }
  if (!feedback) return
  if (!feedback.decision) return 'Resolve'
  if (
    feedback.decision.outcome === 'repair' &&
    (!feedback.repairRunId || status === 're-open')
  )
    return 'Preview repair'
}

/** Whether a decision offered for one read of a ticket still fits another. */
export function sameDecision(shown: Ticket, fresh?: Ticket) {
  return (
    !!fresh &&
    shown.id === fresh.id &&
    shown.executionId === fresh.executionId &&
    sameFlow(shown.flow, fresh.flow) &&
    shown.status === fresh.status &&
    resolutionAction(shown) === resolutionAction(fresh) &&
    isDeepStrictEqual(shown.context, fresh.context) &&
    isDeepStrictEqual(shown.feedback, fresh.feedback) &&
    isDeepStrictEqual(shown.proposal, fresh.proposal) &&
    isDeepStrictEqual(shown.evidence, fresh.evidence) &&
    isDeepStrictEqual(shown.openQuestions, fresh.openQuestions) &&
    isDeepStrictEqual(shown.recipient, fresh.recipient) &&
    isDeepStrictEqual(shown.requester, fresh.requester)
  )
}

export function agentStatus(
  activity: AgentActivity,
  theme: ReturnType<typeof useTheme>,
) {
  const actor = participant(activity.actor)
  switch (activity.status) {
    case 'running':
      return {
        icon: cod.loading,
        fg: theme.primary,
        label: `${actor} is responding\u2026`,
      }
    case 'pending':
      return {
        icon: cod.watch,
        fg: theme.mutedForeground,
        label: `${actor} is queued`,
      }
    case 'budget':
      return {
        icon: cod.debug_pause,
        fg: theme.chart1,
        label: `${actor} is waiting for budget`,
      }
    case 'unavailable':
      return {
        icon: cod.warning,
        fg: theme.destructive,
        label: `${actor} needs a model or connection`,
      }
  }
}
