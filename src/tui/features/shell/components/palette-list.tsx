import { useTerminalDimensions } from '@opentui/react'
import {
  CommandEmpty,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@tui/components/ui/command'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import type { Shortcut } from '@tui/lib/keymap'
import { formatShortcut } from '@tui/utils/format-shortcut'
import { shellKeymap } from '../lib/keymap'

export type PaletteProps = {
  commands: readonly { label: string; shortcut?: Shortcut; run: () => void }[]
  onClose: () => void
}

export function PaletteList({ commands, onClose }: PaletteProps) {
  const { height } = useTerminalDimensions()
  // CommandDialog caps at 18 rows. Reserve two borders, the input and its gap.
  const listHeight = Math.max(1, Math.min(height, 18) - 4)
  function select(run: () => void) {
    onClose()
    run()
  }
  // Bind inside the dialog scope. The runtime already handles Quit.
  useShortcuts(
    commands.flatMap(({ shortcut, run }) =>
      shortcut && shortcut !== shellKeymap.quit
        ? [{ shortcut, run: () => select(run) }]
        : [],
    ),
  )
  return (
    <CommandList height={listHeight}>
      <CommandEmpty>No matching commands</CommandEmpty>
      {commands.map(({ label, shortcut, run }) => (
        <CommandItem
          key={label}
          value={label}
          textValue={label}
          onSelect={() => select(run)}
        >
          {label}
          {shortcut && (
            <CommandShortcut>{formatShortcut(shortcut.key)}</CommandShortcut>
          )}
        </CommandItem>
      ))}
    </CommandList>
  )
}
