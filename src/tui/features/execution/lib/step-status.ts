import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { fa } from '@tui/lib/ui/nerd-fonts/sets/fa'
import { oct } from '@tui/lib/ui/nerd-fonts/sets/oct'
import type {
  ExecutionStatus,
  ExecutionSummary,
  ResultFreshness,
  StepStatus,
} from '../../../../api/execution'

const colors = {
  muted: '#A1A1AA',
  info: '#60A5FA',
  warning: '#FBBF24',
  error: '#FF6568',
  success: '#4ADE80',
}
export const stepStatus = {
  pending: { icon: cod.circle, color: colors.muted, label: 'Pending' },
  running: { icon: cod.play_circle, color: colors.info, label: 'Running' },
  waiting: { icon: oct.clock, color: colors.warning, label: 'Waiting' },
  blocked: { icon: cod.circle_slash, color: colors.error, label: 'Blocked' },
  paused: { icon: cod.debug_pause, color: colors.warning, label: 'Paused' },
  completed: { icon: cod.check, color: colors.success, label: 'Completed' },
  failed: { icon: cod.error, color: colors.error, label: 'Failed' },
  skipped: { icon: fa.forward, color: colors.muted, label: 'Skipped' },
} satisfies Record<StepStatus, { icon: string; color: string; label: string }>
export function freshnessMark(status: StepStatus, freshness: ResultFreshness) {
  if (freshness === 'stale') return { icon: cod.history, color: colors.warning }
  if (freshness === 'missing' && status === 'completed')
    return { icon: cod.question, color: colors.error }
}

export const executionStatus = {
  ...stepStatus,
  stale: { icon: cod.history, color: colors.warning, label: 'Stale' },
  superseded: {
    icon: cod.arrow_swap,
    color: colors.muted,
    label: 'Superseded',
  },
} satisfies Record<
  ExecutionStatus | StepStatus,
  { icon: string; color: string; label: string }
>

export function executionDetails(name: string, summary: ExecutionSummary) {
  const { scope, progress, reason, mode, status } = summary
  const range =
    scope.type === 'all'
      ? 'All'
      : scope.type === 'from'
        ? `From ${scope.from}`
        : scope.type === 'to'
          ? `To ${scope.to}`
          : scope.type === 'from-to'
            ? `${scope.from} → ${scope.to}`
            : scope.type === 'selected'
              ? 'Selected'
              : 'Definition update'
  const { total, ...counts } = progress
  return [
    name,
    `Mode    ${mode.charAt(0).toUpperCase() + mode.slice(1)}`,
    `Scope   ${range}`,
    `Status  ${executionStatus[status].label}`,
    ...(reason ? [reason] : []),
    '',
    ...Object.entries(counts)
      .filter(([, count]) => count > 0)
      .map(
        ([key, count]) =>
          `${(key.charAt(0).toUpperCase() + key.slice(1)).padEnd(13)}${count}`,
      ),
    `Total        ${total}`,
  ].join('\n')
}
