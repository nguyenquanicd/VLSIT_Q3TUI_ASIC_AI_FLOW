import { isDeepStrictEqual } from 'node:util'
import {
  type Dispatch,
  type SetStateAction,
  useId,
  useLayoutEffect,
} from 'react'
import type { Shortcut } from '@tui/lib/keymap'
import { createStrictContext } from '@tui/lib/ui/create-context'

export type FocusInfo = { path: readonly string[]; hints: readonly Shortcut[] }
export type OverlayFocus = { id: string; info: FocusInfo }
export const [FocusInfoProvider, useFocusInfo] = createStrictContext<
  FocusInfo & {
    setFocusInfo: (info: FocusInfo) => void
    setOverlays: Dispatch<SetStateAction<readonly OverlayFocus[]>>
  }
>('Focus info')

// Each mounted overlay owns one entry. Removing it reveals the previous context.
export function useOverlayFocus(info: FocusInfo | null) {
  const { setOverlays } = useFocusInfo()
  const id = useId()
  useLayoutEffect(() => {
    setOverlays((stack) => {
      const index = stack.findIndex((entry) => entry.id === id)
      if (!info)
        return index < 0 ? stack : stack.filter((entry) => entry.id !== id)
      if (index < 0) return [...stack, { id, info }]
      if (isDeepStrictEqual(stack[index]?.info, info)) return stack
      // Updating a covered dialog must not promote it above the active one.
      return stack.with(index, { id, info })
    })
  }, [id, info, setOverlays])
  useLayoutEffect(
    () => () =>
      setOverlays((stack) =>
        stack.some((entry) => entry.id === id)
          ? stack.filter((entry) => entry.id !== id)
          : stack,
      ),
    [id, setOverlays],
  )
}
