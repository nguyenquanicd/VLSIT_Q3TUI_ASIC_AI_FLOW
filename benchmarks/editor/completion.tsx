import type { TextareaRenderable } from '@opentui/core'
import { act, useLayoutEffect, useState } from 'react'
import {
  CompletionPopup,
  type Suggestions,
} from '@tui/features/workflow/components/completion-popup'
import { ranked } from '@tui/features/workflow/utils/definition-completions'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import { renderTui } from '../../tests/runtime/render-tui'

const labels = Array.from({ length: 500 }, (_, i) => `stage_${i}_rtl`)
const details = new Map(
  labels.map((key) => [key, 'Generate the selected module.']),
)
const noop = () => {}
const stats = (times: number[]) =>
  [0.5, 0.95].map((p) =>
    times
      .toSorted((a, b) => a - b)
      [Math.ceil(times.length * p) - 1]?.toFixed(3),
  )
const filters = []
for (let i = 0; i < 600; i++) {
  const start = performance.now()
  const r = ranked(labels, i % 2 ? 'srt' : 'st')
  if (r.length !== labels.length) throw Error('Incomplete result')
  if (i >= 100) filters.push(performance.now() - start)
}
console.log('filter', stats(filters))
for (const show of [false, true]) {
  let node!: TextareaRenderable
  function Case() {
    const [list, set] = useState<Suggestions>()
    useLayoutEffect(() => {
      node.focus()
    }, [])
    return (
      <ThemeProvider theme="dark">
        <textarea
          ref={(v) => {
            if (v) node = v
          }}
          height={12}
          width={70}
          onContentChange={() => {
            if (!show) return
            const { row, col } = node.logicalCursor
            const prefix = node.getTextRangeByCoords(row, 0, row, col)
            set({
              prefix,
              category: 'Stage',
              options: ranked(labels, prefix),
              x: node.screenX + col,
              y: node.screenY + row,
              index: 0,
              details,
            })
          }}
        />
        {list && (
          <CompletionPopup
            list={list}
            close={noop}
            select={noop}
            accept={noop}
          />
        )}
      </ThemeProvider>
    )
  }
  const ui = await renderTui(<Case />, {
    width: 100,
    height: 24,
    kittyKeyboard: true,
    nativeSceneVerify: false,
  })
  const times = []
  try {
    for (let i = 0; i < 120; i++) {
      const start = performance.now()
      await act(async () => ui.mockInput.pressKey(i % 2 ? 'BACKSPACE' : 's'))
      await act(async () => {
        await ui.renderOnce()
      })
      if (i >= 20) times.push(performance.now() - start)
      if (i === 23 && show && !ui.captureCharFrame().includes('stage_7_rtl'))
        throw Error(ui.captureCharFrame())
    }
    if (node.plainText !== '' || !node.focused)
      throw Error('Lost editor focus or edits')
    console.log(show ? 'popup' : 'baseline', stats(times))
  } finally {
    act(() => ui.renderer.destroy())
  }
}
