import { useRef, useState } from 'react'
import type { ScrollAreaHandle } from '@tui/components/ui/scroll-area'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { commonKeymap, treeNavigation as keys } from '@tui/lib/keymap'
import type { PressableHandle } from '@tui/lib/ui/pressable'

type Row = {
  key: string
  parent?: string
  leaf?: boolean
  initiallyClosed?: boolean
}
export function useTreeNavigation<T extends Row>(
  rows: T[],
  selectedKey: string | undefined,
  open?: () => void,
) {
  const scroll = useRef<ScrollAreaHandle>(null)
  const [cursor, setCursor] = useState<string>()
  const handles = useRef(new Map<string, PressableHandle>())
  const [collapsed, setCollapsed] = useState(
    () =>
      new Set(rows.filter((row) => row.initiallyClosed).map((row) => row.key)),
  )
  const hidden = new Set(collapsed)
  const visible = rows.filter((row) => {
    if (!row.parent || !hidden.has(row.parent)) return true
    hidden.add(row.key)
    return false
  })
  const active =
    visible.find((row) => row.key === cursor) ??
    visible.find((row) => row.key === selectedKey) ??
    visible[0]
  const leaf = active?.leaf ?? !!active?.parent
  const index = active ? visible.indexOf(active) : -1
  function focus(row?: Row) {
    if (row) handles.current.get(row.key)?.focus()
  }
  function toggle(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => focus(visible[index - 1]) },
      { shortcut: keys.down, run: () => focus(visible[index + 1]) },
      { shortcut: keys.first, run: () => focus(visible[0]) },
      { shortcut: keys.last, run: () => focus(visible.at(-1)) },
      {
        shortcut: keys.left,
        run: () => {
          if (!leaf && active && !collapsed.has(active.key)) toggle(active.key)
          else if (active?.parent)
            focus(visible.find((row) => row.key === active.parent))
        },
      },
      {
        shortcut: keys.right,
        run: () => {
          if (!active || leaf) return
          if (collapsed.has(active.key)) toggle(active.key)
          else if (visible[index + 1]?.parent === active.key)
            focus(visible[index + 1])
        },
      },
      {
        shortcut: leaf ? commonKeymap.open : keys.toggle,
        run: () => {
          if (leaf) open?.()
          else if (active) toggle(active.key)
        },
      },
    ],
    () => !!active && !!handles.current.get(active.key)?.getNode()?.focused,
  )
  function revealSelection() {
    if (selectedKey && index >= 0)
      scroll.current?.scrollTo(Math.max(0, index - 1))
  }
  return {
    scroll,
    revealSelection,
    visible,
    active,
    handles,
    setCursor,
    collapsed,
    setCollapsed,
    toggle,
  }
}
