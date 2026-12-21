import type { BoxRenderable } from '@opentui/core'
import {
  type Ref,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useFocusRing } from '@tui/lib/ui/focus/focus-ring'
import type { FocusableHandle } from '@tui/lib/ui/focus/use-focusable'
import { fa } from '@tui/lib/ui/nerd-fonts/sets/fa'
import { useComponentStyles } from '@tui/lib/ui/style-review'
import { checkboxDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { usePressable } from '@tui/lib/ui/use-press'

export type CheckedState = boolean | 'indeterminate'
export type CheckboxHandle = FocusableHandle
type CheckboxStateProps =
  | { checked: CheckedState; defaultChecked?: never }
  | { checked?: never; defaultChecked?: CheckedState }
type CheckboxLabelProps =
  | { children: string; label?: string }
  | { children?: never; label: string }
export type CheckboxProps = CheckboxStateProps &
  CheckboxLabelProps & {
    id?: string
    ref?: Ref<CheckboxHandle>
    disabled?: boolean
    autoFocus?: boolean
    focusRing?: boolean
    onCheckedChange?: (checked: CheckedState) => void
  }
const activationKeys = ['space'] as const

export function Checkbox({
  id,
  ref,
  children,
  label,
  checked,
  defaultChecked = false,
  disabled = false,
  autoFocus = false,
  focusRing = true,
  onCheckedChange,
}: CheckboxProps) {
  const componentStyle = useComponentStyles('checkbox')

  const theme = useTheme()
  const controlled = checked !== undefined
  const [internal, setInternal] = useState<CheckedState>(defaultChecked)
  const state = controlled ? checked : internal
  const current = useRef(state)
  useLayoutEffect(() => {
    current.current = state
  }, [state])
  const {
    hovered,
    pressed,
    focused,
    handle,
    props: focusProps,
    events: pressProps,
  } = usePressable({
    id,
    autoFocus,
    disabled,
    label: label ?? children ?? 'Checkbox',
    activationKeys,
    onPress: () => {
      const next = current.current === 'indeterminate' || !current.current
      if (!controlled) {
        current.current = next
        setInternal(next)
      }
      onCheckedChange?.(next)
    },
  })
  useImperativeHandle(ref, () => handle, [handle])

  const indicatorRef = useRef<BoxRenderable>(null)
  useFocusRing(indicatorRef, focusRing && focused && !disabled, theme.ring)
  const selected = state !== false
  const active = !disabled && (hovered || pressed)
  const backgroundColor = selected
    ? theme.primary
    : active
      ? theme.accent
      : theme.muted
  const indicator =
    state === 'indeterminate' ? fa.minus : state ? fa.check : ' '

  return (
    <box
      {...focusProps}
      {...pressProps}
      height={1}
      flexDirection="row"
      alignSelf="flex-start"
      maxWidth="100%"
      flexShrink={1}
      {...checkboxDefaults}
      overflow="visible"
      opacity={disabled ? 0.45 : 1}
      zIndex={focused ? 10 : 0}
      {...componentStyle('Checkbox', { height: 1, ...checkboxDefaults }, 'box')}
    >
      <box
        ref={indicatorRef}
        id={`${focusProps.id}:indicator`}
        width={3}
        height={1}
        flexShrink={0}
        justifyContent="center"
        flexDirection="row"
        alignItems="center"
        backgroundColor={backgroundColor}
        {...componentStyle(
          'Checkbox.box2',
          {
            width: 3,
            height: 1,
            backgroundColor,
          },
          'box',
        )}
      >
        <text
          height={1}
          selectable={false}
          fg={selected ? theme.primaryForeground : theme.foreground}
          {...componentStyle(
            'Checkbox.text',
            {
              height: 1,
              fg: selected ? theme.primaryForeground : theme.foreground,
            },
            'text',
          )}
        >
          {indicator}
        </text>
      </box>
      {children !== undefined && (
        <text
          height={1}
          flexShrink={1}
          wrapMode="none"
          truncate
          selectable={false}
          fg={theme.foreground}
          {...componentStyle(
            'Checkbox.text2',
            { height: 1, fg: theme.foreground },
            'text',
          )}
        >
          {children}
        </text>
      )}
    </box>
  )
}
