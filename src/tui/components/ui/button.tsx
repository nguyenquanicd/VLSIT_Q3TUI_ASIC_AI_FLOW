import { TextAttributes } from '@opentui/core'
import { type Ref, useImperativeHandle } from 'react'
import { useFocusRing } from '@tui/lib/ui/focus/focus-ring'
import type { FocusableHandle } from '@tui/lib/ui/focus/use-focusable'
import type { IconGlyph } from '@tui/lib/ui/icons'
import { useComponentStyles } from '@tui/lib/ui/style-review'
import {
  type ButtonVariant,
  buttonDefaults,
  buttonStyles,
} from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { usePressable } from '@tui/lib/ui/use-press'

export type ButtonHandle = FocusableHandle
type SharedProps = {
  id?: string
  ref?: Ref<ButtonHandle>
  variant?: ButtonVariant
  disabled?: boolean
  autoFocus?: boolean
  focusRing?: boolean
  onPress?: () => void
  onFocus?: () => void
  onBlur?: () => void
  styleSource?: string
  stylePart?: string
  paddingX?: number
  width?: number | 'auto' | `${number}%`
}
export type ButtonProps = SharedProps &
  (
    | { children: string; icon?: IconGlyph; label?: string }
    | { children?: never; icon: IconGlyph; label: string }
  )

export function Button({
  id,
  ref,
  children,
  icon,
  label,
  variant = 'default',
  disabled = false,
  autoFocus = false,
  focusRing = true,
  onPress,
  onFocus,
  onBlur,
  styleSource = 'button',
  stylePart = `Button.${variant}`,
  paddingX = buttonDefaults.paddingX,
  width,
}: ButtonProps) {
  const componentStyle = useComponentStyles(styleSource)

  const theme = useTheme()
  const name = label ?? children ?? ''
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
    onPress,
    onFocus,
    onBlur,
    label: name,
  })
  const content = icon ? `${icon}${children ? ` ${children}` : ''}` : children
  const styles = buttonStyles(theme, variant, !disabled && (hovered || pressed))

  useFocusRing(focusProps.ref, focusRing && focused && !disabled, theme.ring)

  useImperativeHandle(ref, () => handle, [handle])

  return (
    <box
      {...focusProps}
      {...pressProps}
      height={1}
      width={width}
      flexDirection="row"
      alignSelf="flex-start"
      maxWidth="100%"
      flexShrink={1}
      paddingX={paddingX}
      paddingY={buttonDefaults.paddingY}
      overflow="visible"
      backgroundColor={styles.background}
      opacity={disabled ? 0.45 : 1}
      zIndex={focused && !disabled ? 10 : 0}
      {...componentStyle(
        stylePart,
        {
          height: 1,
          width,
          paddingX,
          paddingY: buttonDefaults.paddingY,
          backgroundColor: styles.background,
        },
        'box',
      )}
    >
      <text
        fg={styles.foreground}
        height={1}
        flexShrink={1}
        wrapMode="none"
        truncate
        selectable={false}
        attributes={
          variant === 'link' ? TextAttributes.UNDERLINE : TextAttributes.NONE
        }
        {...componentStyle(
          `${stylePart}.text`,
          { fg: styles.foreground, height: 1 },
          'text',
        )}
      >
        {content}
      </text>
    </box>
  )
}
