import type { TextareaRenderable, TextRenderable } from '@opentui/core'
import { useKeyboard } from '@opentui/react'
import { act, useLayoutEffect, useState } from 'react'
import { Textarea } from '@tui/components/ui/textarea'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import { renderTui } from '../../tests/runtime/render-tui'
import { fixture, painter } from './decorations'

const [mode, count] = process.argv.slice(2)
const n = Number(count)
const decorated = mode?.startsWith('view-')
const compact = mode === 'view-compact'
let rail: TextRenderable | null = null
let lastTop = -1
const gutter = compact || mode === 'view-lines' || mode === 'view-both'
const color = compact || mode === 'view-color' || mode === 'view-both'
let paint: ReturnType<typeof painter> | undefined
let dirty = false
const source = decorated
  ? Array.from({ length: n }, (_, i) => fixture(i)).join('\n')
  : Array.from(
      { length: n },
      (_, i) =>
        `- step_${String(i).padStart(6, '0')}: { gate: manual, with: { target: rtl } }`,
    ).join('\n')
let read!: () => string
let native: TextareaRenderable | null = null
let draft = source
const height = 24
function WindowEditor() {
  const [lines] = useState(() => source.split('\n'))
  const [row, move] = useState(0)
  const [col, setCol] = useState(0)
  read = () => lines.join('\n')
  useKeyboard((key) => {
    const line = lines[row]!
    if (key.name === 'down') move(row + 1)
    if (key.name === 'x') {
      lines[row] = line.slice(0, col) + 'x' + line.slice(col)
      setCol(col + 1)
    }
    if (key.name === 'backspace' && col) {
      lines[row] = line.slice(0, col - 1) + line.slice(col)
      setCol(col - 1)
    }
  })
  const start = Math.max(0, row - height + 1)
  return (
    <text wrapMode="none">
      {lines
        .slice(start, start + height)
        .map((s, i) =>
          i + start === row ? s.slice(0, col) + '|' + s.slice(col) : s,
        )
        .join('\n')}
    </text>
  )
}
function Editor() {
  useLayoutEffect(() => {
    if (native) {
      native.setText(source)
      native.focus()
      read = () => native!.plainText
    }
  }, [])
  if (mode === 'window') return <WindowEditor />
  if (mode === 'tcn') {
    read = () => draft
    return (
      <Textarea
        width={80}
        height={height}
        autoFocus
        defaultValue={source}
        onValueChange={(v) => {
          draft = v
        }}
      />
    )
  }
  const area = (
    <textarea
      width={decorated ? 70 : 78}
      wrapMode={decorated ? 'none' : undefined}
      height={height}
      ref={(node) => {
        native = node
      }}
      onContentChange={() => {
        if (color) dirty = true
        if (mode === 'copy' && native) draft = native.plainText
      }}
    />
  )
  if (compact)
    return (
      <box height={height} flexDirection="row">
        <text
          width={9}
          height={height}
          fg="#888888"
          ref={(node) => {
            rail = node
          }}
        />
        {area}
      </box>
    )
  return gutter ? (
    <line-number height={height} width={80} paddingRight={1}>
      {area}
    </line-number>
  ) : (
    area
  )
}
let mount!: (v: boolean) => void
function Host() {
  const [visible, set] = useState(false)
  mount = set
  return <ThemeProvider theme="dark">{visible && <Editor />}</ThemeProvider>
}
const ui = await renderTui(<Host />, {
  width: 80,
  height,
  kittyKeyboard: true,
  nativeSceneVerify: false,
})
async function frame(fn: () => void) {
  const start = performance.now()
  await act(async () => {
    fn()
  })
  await act(async () => {
    if (rail && native && lastTop !== native.scrollY) {
      lastTop = native.scrollY
      rail.content = Array.from(
        { length: Math.min(height, n - lastTop) },
        (_, i) => String(lastTop + i + 1).padStart(7),
      ).join('\n')
    }
    if (color && native) {
      paint ??= painter(native, ui.renderer.nativeScene)
      paint.update(dirty)
      dirty = false
    }
    await ui.renderOnce()
  })
  return performance.now() - start
}
const open = await frame(() => mount(true))
const type: number[] = [],
  scroll: number[] = []
for (let i = 0; i < 70; i++) {
  const down = await frame(() => ui.mockInput.pressKey('ARROW_DOWN'))
  const insert = await frame(() => ui.mockInput.pressKey('x'))
  if (i === 9 || i === 69) {
    const at = source.split('\n', i + 1).join('\n').length + 1
    if (decorated) {
      const index = ui
        .captureCharFrame()
        .split('\n')
        .findIndex((l) => l.includes('step_' + String(i + 1).padStart(6, '0')))
      const spans = ui.captureSpans().lines[index]?.spans ?? []
      const line = spans.map((s) => s.text).join('')
      if (gutter && !line.trimStart().startsWith(String(i + 2) + ' '))
        throw Error('Wrong gutter ' + line)
      if (
        color &&
        !spans.some(
          (s) =>
            s.text.includes('step_') &&
            s.fg.buffer[1] === (i === 9 ? 102 : 221),
        )
      )
        throw Error('Wrong token color ' + line)
    }
    if (
      read() !== source.slice(0, at) + 'x' + source.slice(at) ||
      !ui.captureCharFrame().includes('step_' + String(i + 1).padStart(6, '0'))
    )
      throw Error(
        mode + ' wrong frame ' + i + ' ' + ui.captureCharFrame().slice(0, 160),
      )
  }
  const del = await frame(() => ui.mockInput.pressKey('BACKSPACE'))
  if (i >= 10) {
    type.push(insert, del)
    if (i >= 25) scroll.push(down)
  }
}
const start = performance.now()
const saved = read()
const snapshot = performance.now() - start
if (saved !== source || (mode === 'copy' && draft !== source))
  throw Error('Edit mismatch')
act(() => ui.renderer.destroy())
paint?.style.destroy()
console.log(
  JSON.stringify({
    mode,
    n,
    bytes: source.length,
    open,
    type,
    scroll,
    snapshot,
  }),
)
