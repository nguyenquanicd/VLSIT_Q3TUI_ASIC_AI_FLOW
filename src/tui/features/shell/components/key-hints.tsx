import { Kbd } from '@tui/components/ui/kbd'
import type { Shortcut } from '@tui/lib/keymap'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { formatShortcut } from '@tui/utils/format-shortcut'

export function KeyHints({ items }: { items: readonly Shortcut[] }) {
  const theme = useTheme()
  return (
    <box
      height={1}
      flexGrow={1}
      minWidth={0}
      paddingLeft={1}
      gap={1}
      flexDirection="row"
      overflow="hidden"
    >
      {items.map(({ key, label }) => (
        <box key={key} flexDirection="row" gap={1} flexShrink={0}>
          <Kbd>{formatShortcut(key)}</Kbd>
          <text fg={theme.mutedForeground} wrapMode="none">
            {label}
          </text>
        </box>
      ))}
    </box>
  )
}
