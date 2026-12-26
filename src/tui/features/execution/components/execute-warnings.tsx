import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ExecutionPreview } from '../../../../api/execution'
import type { StepInstanceId } from '../../../../api/workflow'
import { stepStatus } from '../lib/step-status'

export function hasPreviewErrors(preview: ExecutionPreview) {
  return preview.blockers.some(({ severity }) => severity === 'error')
}

export function ExecuteWarnings({
  preview,
  labels,
}: {
  preview: ExecutionPreview
  labels: Map<StepInstanceId, string>
}) {
  const theme = useTheme()
  const counts = { run: 0, reuse: 0, skipped: 0, blocked: 0 }
  const rows = preview.selection ?? []
  const blockers = new Map(
    preview.blockers.map((diagnostic) => [
      `${diagnostic.severity}:${diagnostic.code}:${diagnostic.message}`,
      diagnostic,
    ]),
  )
  for (const row of rows) counts[row.action]++
  return (
    <box flexDirection="column">
      {preview.selection && (
        <text>
          <strong>{`Run ${counts.run} · Reuse ${counts.reuse} · Skipped ${counts.skipped} · Blocked ${counts.blocked}`}</strong>
        </text>
      )}
      {Array.from(blockers, ([key, { message, severity }]) => (
        <text
          key={key}
          fg={
            severity === 'error'
              ? theme.destructive
              : severity === 'warning'
                ? stepStatus.waiting.color
                : theme.mutedForeground
          }
        >
          {severity === 'warning' ? `${cod.warning} ${message}` : message}
        </text>
      ))}
      {rows.map((row) => {
        const name = labels.get(row.stepId) ?? row.stepId
        const missing = row.artifacts.filter(
          ({ direction, required, status }) =>
            direction === 'input' && required && status === 'missing',
        )
        const runnable = row.action === 'run' || row.action === 'reuse'
        return (
          <box key={row.stepId} flexDirection="column">
            {row.action === 'blocked' &&
              (missing.length ? (
                missing.map(({ artifactId, producer }) => (
                  <text key={artifactId} fg={theme.destructive}>
                    {`${cod.warning} ${name} is blocked: missing ${artifactId}. ${producer ? `Select ${labels.get(producer) ?? producer} or restore the input.` : 'Restore the input before running this step.'}`}
                  </text>
                ))
              ) : (
                <text fg={theme.destructive}>
                  {`${cod.warning} ${name} is blocked. ${row.reason ?? 'Expand the step to review its inputs.'}`}
                </text>
              ))}
            {runnable &&
              row.artifacts
                .filter(
                  ({ direction, status }) =>
                    direction === 'input' && status === 'stale',
                )
                .map(({ artifactId, producer }) => (
                  <text key={artifactId} fg={stepStatus.waiting.color}>
                    {`${cod.warning} ${name} will use stale ${artifactId}. ${producer ? `Select ${labels.get(producer) ?? producer} to refresh it.` : 'Refresh the input to use a current version.'}`}
                  </text>
                ))}
          </box>
        )
      })}
      {!hasPreviewErrors(preview) && !preview.steps.length && (
        <text fg={theme.mutedForeground}>
          Nothing can run or be reused. Change the selection to continue.
        </text>
      )}
    </box>
  )
}
