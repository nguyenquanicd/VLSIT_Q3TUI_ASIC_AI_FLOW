import { useKeyboard } from '@opentui/react'
import type { Shortcut } from '@tui/lib/keymap'
import { useFocusScope } from '@tui/lib/ui/focus/focus-scope'

type Binding = { shortcut: Shortcut; run: () => void }

export function useShortcuts(
  bindings: readonly Binding[],
  enabled?: () => boolean,
) {
  const scope = useFocusScope()
  useKeyboard((key) => {
    if (
      key.defaultPrevented ||
      key.eventType === 'release' ||
      key.repeated ||
      !scope?.canFocus() ||
      (enabled && !enabled())
    )
      return
    const binding = bindings.find(({ shortcut }) => {
      const parts = shortcut.key.toLowerCase().split('+')
      const name = parts.pop()
      return (
        key.name === (name === 'enter' ? 'return' : name) &&
        key.ctrl === parts.includes('ctrl') &&
        key.shift === parts.includes('shift') &&
        Boolean(key.meta || key.option) === parts.includes('alt')
      )
    })
    if (!binding) return
    key.preventDefault()
    key.stopPropagation()
    binding.run()
  })
}

export function useShortcut(
  shortcut: Shortcut,
  action: (() => void) | undefined,
) {
  useShortcuts(action ? [{ shortcut, run: action }] : [])
}
