import { Button } from '@tui/components/ui/button'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { Problem } from '../../../../api/problems'
export function ProblemCounts({
  open,
  items,
  onToggle,
}: {
  open: boolean
  items: readonly Problem[]
  onToggle: () => void
}) {
  const errors = items.filter((p) => p.severity === 'error').length
  const warnings = items.filter((p) => p.severity === 'warning').length
  return (
    <Button
      label="Problems"
      paddingX={1}
      variant={open ? 'secondary' : 'ghost'}
      onPress={onToggle}
    >{`${cod.error} ${errors} ${cod.warning} ${warnings}`}</Button>
  )
}
