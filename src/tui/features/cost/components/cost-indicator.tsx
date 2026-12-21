import { useTerminalDimensions } from '@opentui/react'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '@tui/lib/ui/nerd-fonts/sets/md'

export function CostIndicator() {
  const session = '$0.00'
  const project = '$0.00'
  const { width } = useTerminalDimensions()
  const summary =
    width < 83
      ? `${md.clock_outline}${session} ${cod.folder}${project}`
      : `${md.clock_outline} ${session}  ${cod.folder} ${project}`
  return (
    <Tooltip>
      <TooltipTrigger label="Cost">{summary}</TooltipTrigger>
      <TooltipContent width="auto">{`Session ${session}\nProject ${project}`}</TooltipContent>
    </Tooltip>
  )
}
