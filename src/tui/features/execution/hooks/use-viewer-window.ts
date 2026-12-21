import { type BoxRenderable, ScrollBoxRenderable } from '@opentui/core'
import { useLayoutEffect, useRef, useState } from 'react'

// Render two viewport-sized blocks, advancing one block at a time.
export function useViewerWindow(rowHeight: number) {
  const root = useRef<BoxRenderable>(null)
  const header = useRef<BoxRenderable>(null)
  const [range, setRange] = useState({ start: 0, count: 48 / rowHeight })
  useLayoutEffect(() => {
    let parent = root.current?.parent
    while (parent && !(parent instanceof ScrollBoxRenderable))
      parent = parent.parent
    if (!parent) return
    const scroll = parent
    function update() {
      if (header.current) header.current.top = scroll.scrollTop
      const size = Math.ceil(Math.max(24, scroll.viewport.height) / rowHeight)
      const start = Math.floor(scroll.scrollTop / (size * rowHeight)) * size
      setRange((old) =>
        old.start === start && old.count === 2 * size
          ? old
          : { start, count: 2 * size },
      )
    }
    update()
    scroll.verticalScrollBar.on('change', update)
    scroll.viewport.on('resize', update)
    return () => {
      scroll.verticalScrollBar.off('change', update)
      scroll.viewport.off('resize', update)
    }
  }, [rowHeight])
  return { root, header, ...range }
}
