import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { MentionCandidate } from '../../../../api/tickets'
import { participant } from '../utils/ticket'

export function MentionPicker({
  items,
  index,
  choose,
}: {
  items: MentionCandidate[]
  index: number
  choose: (name: string) => void
}) {
  const theme = useTheme()
  const first = Math.max(0, index - 3)
  return (
    <box flexShrink={0}>
      {items.slice(first, first + 4).map((c, i) => {
        const name = participant(c.participant)
        const active = i + first === index
        return (
          <Pressable
            key={name}
            label={`Mention ${name}`}
            tabStop={false}
            focusRing={false}
            selected={active}
            width="100%"
            onPress={() => choose(name)}
          >
            <text
              selectable={false}
              fg={active ? theme.primaryForeground : theme.foreground}
            >
              @{name}
            </text>
          </Pressable>
        )
      })}
    </box>
  )
}
