import { CommandDialog, CommandInput } from '@tui/components/ui/command'
import { PaletteList, type PaletteProps } from './palette-list'

export function CommandPalette({ commands, onClose }: PaletteProps) {
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <CommandInput placeholder="Search commands…" />
      <PaletteList commands={commands} onClose={onClose} />
    </CommandDialog>
  )
}
