import { MenubarItem, MenubarShortcut } from '@tui/components/ui/menubar'
import type { Shortcut } from '@tui/lib/keymap'
import { formatShortcut } from '@tui/utils/format-shortcut'

type Props = {
  label: string
  shortcut: Shortcut
  onSelect: () => void
}

export function MenuCommand({ label, shortcut, onSelect }: Props) {
  return (
    <MenubarItem textValue={label} onSelect={onSelect}>
      <box width="100%" flexDirection="row" gap={1}>
        <text selectable={false}>{label}</text>
        <box flexGrow={1} />
        <MenubarShortcut>{formatShortcut(shortcut.key)}</MenubarShortcut>
      </box>
    </MenubarItem>
  )
}
