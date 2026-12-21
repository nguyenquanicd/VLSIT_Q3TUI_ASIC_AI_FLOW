import { useState } from 'react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useExecutionContext } from '../hooks/use-execution-controls'
import { executionFocus } from '../lib/focus-info'
import { modes } from '../lib/modes'

export function ModeSelector() {
  const [open, setOpen] = useState(false)
  const { mode: value, setMode } = useExecutionContext()
  const mode = modes.find((item) => item.value === value) ?? modes[0]
  useOverlayFocus(open ? executionFocus.selector : null)
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const selected = modes.find((item) => item.value === next)
        if (selected) setMode(selected.value)
      }}
      open={open}
      onOpenChange={setOpen}
    >
      <SelectTrigger label="Mode">{`${mode.icon} ${mode.label}`}</SelectTrigger>
      <SelectContent>
        {modes.map((item) => (
          <SelectItem
            key={item.value}
            value={item.value}
          >{`${item.icon} ${item.label}`}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
