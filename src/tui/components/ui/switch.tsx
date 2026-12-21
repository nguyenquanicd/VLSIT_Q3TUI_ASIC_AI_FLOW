import { ple } from '@tui/lib/ui/nerd-fonts/sets/ple'
import { Pressable } from '@tui/lib/ui/pressable'
import { useComponentStyles } from '@tui/lib/ui/style-review'
import { switchDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useControllable } from '@tui/lib/ui/use-controllable'
export type SwitchProps = {
  checked?: boolean
  defaultChecked?: boolean
  onCheckedChange?: (checked: boolean) => void
  disabled?: boolean
  autoFocus?: boolean
  focusRing?: boolean
  label: string
  id?: string
}
export function Switch({
  checked,
  defaultChecked = false,
  onCheckedChange,
  label,
  ...props
}: SwitchProps) {
  const [on, setOn] = useControllable(checked, defaultChecked, onCheckedChange)
  const theme = useTheme()
  const componentStyle = useComponentStyles('switch')
  const trackStyle = componentStyle(
    'Track',
    { width: 4, height: 1, backgroundColor: on ? theme.primary : theme.muted },
    'box',
  )
  const thumbStyle = componentStyle('Thumb', { fg: theme.foreground }, 'text')
  const track =
    typeof trackStyle.backgroundColor === 'string'
      ? trackStyle.backgroundColor
      : on
        ? theme.primary
        : theme.muted
  const thumb =
    typeof thumbStyle.fg === 'string' ? thumbStyle.fg : theme.foreground
  return (
    <Pressable
      styleSource="switch"
      stylePart="Switch"
      {...props}
      label={label}
      selected={on}
      paddingX={0}
      gap={switchDefaults.gap}
      highlight={false}
      onPress={() => setOn(!on)}
    >
      <box width={4} minWidth={4} height={1} flexDirection="row" flexShrink={0}>
        <text width={1} height={1} fg={on ? track : thumb} selectable={false}>
          {ple.left_half_circle_thick}
        </text>
        <text width={2} height={1} fg={thumb} bg={track} selectable={false}>
          {on
            ? ` ${ple.left_half_circle_thick}`
            : `${ple.right_half_circle_thick} `}
        </text>
        <text width={1} height={1} fg={on ? thumb : track} selectable={false}>
          {ple.right_half_circle_thick}
        </text>
      </box>
      <text
        height={1}
        flexShrink={1}
        wrapMode="none"
        truncate
        selectable={false}
        fg={theme.foreground}
        {...componentStyle(
          'Switch.text',
          { height: 1, fg: theme.foreground },
          'text',
        )}
      >
        {label}
      </text>
    </Pressable>
  )
}
