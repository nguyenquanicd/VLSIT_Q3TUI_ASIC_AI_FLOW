import type { BoxRenderable, PasteEvent } from '@opentui/core'
import { createContext, type RefObject, useRef } from 'react'
import { useFocusRing } from './focus/focus-ring'
import { useTheme } from './theme/use-theme'

/** Visual ownership only. Native editors keep their existing focus and input logic. */
export const EditorGroupContext = createContext<{
  surface: RefObject<BoxRenderable | null>
  background: string
  disabled: boolean
  invalid: boolean
  focusRing: boolean
} | null>(null)

export function useEditorSurface({
  group,
  focused,
  focusRing,
  invalid,
  disabled,
  readOnly,
}: {
  group: React.ContextType<typeof EditorGroupContext>
  focused: boolean
  focusRing: boolean
  invalid: boolean
  disabled: boolean
  readOnly: boolean
}) {
  const surface = useRef<BoxRenderable>(null)
  const theme = useTheme()
  const showRing = invalid || (focusRing && group?.focusRing !== false)
  useFocusRing(
    group?.surface ?? surface,
    showRing && focused && !disabled,
    invalid ? theme.destructive : theme.ring,
  )
  function onPaste(event: PasteEvent) {
    if (disabled || readOnly) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  return { surface, onPaste }
}
