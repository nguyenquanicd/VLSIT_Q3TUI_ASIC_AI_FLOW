import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { BranchDecision as Decision } from '../../../../api/execution'
import type { ArtifactId, StepBranch } from '../../../../api/workflow'

export function BranchDecision({
  options,
  decision,
  feedback,
}: {
  options?: StepBranch[]
  decision?: Decision
  feedback?: ArtifactId[]
}) {
  const theme = useTheme()
  if (!options?.length && !decision && !feedback?.length) return null
  const chosen =
    options?.findIndex(
      (option) =>
        !!decision &&
        option.target === decision.target &&
        option.when === decision.when,
    ) ?? -1
  const labels =
    options?.map(
      (option) =>
        `${option.when ?? (options.length === 1 ? 'Direct' : 'Otherwise')} → ${option.target}`,
    ) ?? []
  const before = labels.slice(0, chosen < 0 ? labels.length : chosen)
  const after = chosen < 0 ? [] : labels.slice(chosen + 1)
  return (
    <box flexShrink={0}>
      {(!!options?.length || decision) && (
        <>
          <text>
            <strong>Branch decision</strong>
          </text>
          {decision ? (
            <>
              <text>
                <strong>{`Chosen: ${decision.target}`}</strong>
              </text>
              {chosen < 0 && decision.when && (
                <text>{`When: ${decision.when}`}</text>
              )}
              {decision.reason && <text>{`Reason: ${decision.reason}`}</text>}
              {decision.loop && (
                <text>{`Return: ${decision.loop.count} / ${decision.loop.limit}`}</text>
              )}
              {Object.entries(decision.actual).map(([operand, value]) => (
                <text
                  key={operand}
                >{`Actual: ${operand} = ${JSON.stringify(value)}`}</text>
              ))}
              {!!decision.feedback?.length && (
                <text>{`Return feedback: ${decision.feedback.join(', ')}`}</text>
              )}
            </>
          ) : (
            <text fg={theme.mutedForeground}>No decision recorded.</text>
          )}
          {!!before.length && (
            <text fg={theme.mutedForeground}>{`  ${before.join('\n  ')}`}</text>
          )}
          {chosen >= 0 && (
            <text fg={theme.foreground}>{`› ${labels[chosen]}`}</text>
          )}
          {!!after.length && (
            <text fg={theme.mutedForeground}>{`  ${after.join('\n  ')}`}</text>
          )}
        </>
      )}
      {!!feedback?.length && (
        <text>{`Bound feedback: ${feedback.join(', ')}`}</text>
      )}
    </box>
  )
}
