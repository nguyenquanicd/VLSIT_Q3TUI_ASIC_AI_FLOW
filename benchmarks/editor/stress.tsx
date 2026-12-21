import type { TextareaRenderable } from '@opentui/core'
import { act } from 'react'
import { renderTui } from '../../tests/runtime/render-tui'

let node!: TextareaRenderable
const ui = await renderTui(
  <textarea
    width={42}
    height={16}
    wrapMode="none"
    ref={(ref) => {
      if (ref) node = ref
    }}
  />,
  { width: 42, height: 16, kittyKeyboard: true, nativeSceneVerify: false },
)
async function frame(fn: () => unknown) {
  const start = performance.now()
  await act(async () => {
    await fn()
  })
  await act(async () => {
    await ui.renderOnce()
  })
  return performance.now() - start
}
function check(ok: boolean, label: string) {
  if (!ok) throw Error(label + ' ' + ui.captureCharFrame().slice(-190))
}
async function edits() {
  const samples = []
  for (let i = 0; i < 34; i++) {
    const a = await frame(() => ui.mockInput.pressKey('x'))
    if (i === 0) check(ui.captureCharFrame().includes('x'), 'Insertion hidden')
    const b = await frame(() => ui.mockInput.pressKey('BACKSPACE'))
    if (i >= 4) samples.push(a, b)
  }
  samples.sort((a, b) => a - b)
  return [samples[29], samples[56]].map((t) => Number(t!.toFixed(3)))
}
try {
  await frame(() => node.focus())
  const deep = Array.from(
    { length: 50000 },
    (_, i) => `row_${i} gate: manual, retries: 2`,
  ).join('\n')
  await frame(() => node.setText(deep))
  for (const row of [0, 25000, 49999]) {
    const jump = await frame(() => node.setCursor(row, 0))
    check(ui.captureCharFrame().includes('row_' + row), 'Jump')
    console.log('deep', row, jump.toFixed(2), await edits())
    check(node.plainText === deep, 'Round trip')
  }
  for (const length of [1000, 10000, 100000]) {
    const text = 'HEAD' + 'a'.repeat(length) + 'TAIL'
    await frame(() => node.setText(text))
    const end = await frame(() => node.gotoLineEnd())
    check(ui.captureCharFrame().includes('TAIL'), 'End')
    const edit = await edits()
    const left = []
    for (let i = 0; i < 50; i++)
      left.push(await frame(() => ui.mockInput.pressKey('ARROW_LEFT')))
    const home = await frame(() => node.gotoLineStart())
    check(
      node.plainText === text && ui.captureCharFrame().includes('HEAD'),
      'Home',
    )
    console.log(
      'long',
      length,
      end.toFixed(2),
      edit,
      left.sort((a, b) => a - b)[47]!.toFixed(2),
      home.toFixed(2),
    )
  }
  for (const text of [
    'Ti\u1ebfng Vi\u1ec7t',
    'e\u0301',
    '\u8a2d\u8a08',
    '\u{1f600}',
    '\u{1f469}\u200d\u{1f4bb}',
  ]) {
    await frame(() => node.setText(''))
    await frame(() => ui.mockInput.pasteBracketedText(text))
    check(node.plainText === text, 'Unicode paste')
    await frame(() => ui.mockInput.pressKey('BACKSPACE'))
    const expected = Array.from(
      new Intl.Segmenter().segment(text),
      (s) => s.segment,
    )
      .slice(0, -1)
      .join('')
    console.log(
      'unicode',
      text,
      JSON.stringify(node.plainText),
      node.plainText === expected,
    )
  }
  const paste = '## Title\n~~~yaml\ngate: auto\n~~~\n'.repeat(500)
  await frame(() => node.setText(''))
  const ms = await frame(() => ui.mockInput.pasteBracketedText(paste))
  check(node.plainText === paste, 'Paste')
  const undo = await frame(() => node.undo())
  check(node.plainText === '', 'Undo')
  const redo = await frame(() => node.redo())
  check(node.plainText === paste, 'Redo')
  console.log('paste', paste.length, ms, undo, redo)
} finally {
  act(() => ui.renderer.destroy())
}
