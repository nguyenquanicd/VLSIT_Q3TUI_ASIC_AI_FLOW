import type { BoxRenderable } from '@opentui/core'
import { useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { useFocusable } from '@tui/lib/ui/focus/use-focusable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
export function ApiKeyInput({
  submit,
  disabled,
  label,
}: {
  submit: (key: string) => Promise<boolean>
  disabled: boolean
  label: string
}) {
  const [secret, set] = useState('')
  const sending = useRef(false)
  const focus = useFocusable<BoxRenderable>({ label: 'API key' })
  const theme = useTheme()
  async function send() {
    if (disabled || sending.current || !secret.trim()) return
    sending.current = true
    try {
      if (await submit(secret.trim()))
        set((current) => (current === secret ? '' : current))
    } finally {
      sending.current = false
    }
  }
  return (
    <box flexDirection="row" gap={1}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The terminal focus scope routes keyboard and paste events to this masked input. */}
      <box
        {...focus.getFocusProps()}
        flexGrow={1}
        flexBasis={0}
        height={1}
        paddingX={1}
        backgroundColor={focus.focused ? theme.accent : theme.muted}
        onPaste={(e) => {
          e.preventDefault()
          e.stopPropagation()
          set(new TextDecoder().decode(e.bytes).trim())
        }}
        onKeyDown={(e) => {
          if (e.ctrl || e.meta || e.eventType === 'release') return
          if (e.name === 'backspace') set((v) => v.slice(0, -1))
          else if (e.name === 'return') void send()
          else if (e.name === 'escape') set('')
          else if (e.sequence.length === 1 && e.sequence > ' ')
            set((v) => v + e.sequence)
          else return
          e.preventDefault()
          e.stopPropagation()
        }}
      >
        <text fg={secret ? theme.foreground : theme.mutedForeground}>
          {secret ? '\u2022'.repeat(Math.min(secret.length, 16)) : 'API key'}
        </text>
      </box>
      <Button disabled={disabled || !secret.trim()} onPress={send}>
        {label}
      </Button>
    </box>
  )
}
