import { expect, test } from 'bun:test'
import { RGBA, TextAttributes } from '@opentui/core'
import {
  act,
  type ComponentProps,
  createRef,
  type Ref,
  useImperativeHandle,
  useState,
} from 'react'
import { AssistantMessage as Message } from '../../src/tui/features/assistant/components/assistant-message'
import { AssistantTable } from '../../src/tui/features/assistant/components/assistant-table'
import {
  type MessageTable,
  textChunk,
} from '../../src/tui/features/assistant/lib/message-markdown'
import { themes } from '../../src/tui/lib/ui/styles'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { renderTui } from './render-tui'

async function renderReply(text: string, width: number) {
  const message = {
    role: 'assistant',
    text,
    state: { status: 'completed' },
  } as const
  const ui = await renderTui(
    <ThemeProvider theme="dark">
      <Message {...message} />
    </ThemeProvider>,
    { width, height: 32 },
  )
  async function frame() {
    // A resize may first update the measured width and then the table layout.
    for (let pass = 0; pass < 3; pass++) await act(() => ui.renderOnce())
    return ui.captureCharFrame()
  }
  return { ui, frame, close: () => act(() => ui.dispose()) }
}

function bubbleRows(ui: Awaited<ReturnType<typeof renderTui>>, height: number) {
  const muted = RGBA.fromHex(themes.dark.muted).toInts().join(',')
  const lines = ui.captureCharFrame().split('\n')
  return ui
    .captureSpans()
    .lines.slice(0, height)
    .map(({ spans }, row) => ({
      text: lines[row]?.trimEnd(),
      background: spans
        .map(({ bg, width }) =>
          (bg.toInts().join(',') === muted ? '#' : '.').repeat(width),
        )
        .join(''),
    }))
}

function renderConversation(
  messages: ComponentProps<typeof Message>[],
  width: number,
) {
  return renderTui(
    <ThemeProvider theme="dark">
      {messages.map((message) => (
        <Message key={message.text} {...message} />
      ))}
    </ThemeProvider>,
    { width, height: 12 },
  )
}

test('Assistant pads a short literal user bubble without coloring the message gaps', async () => {
  const width = 24
  const text = '**UART** &amp;'
  const bubbleWidth = text.length + 2
  const outside = '.'.repeat(width)
  const bubble = '.'.repeat(width - bubbleWidth) + '#'.repeat(bubbleWidth)
  const ui = await renderConversation(
    [
      { role: 'assistant', text: 'Before', state: { status: 'completed' } },
      { role: 'user', text, state: { status: 'completed' } },
      { role: 'assistant', text: 'After', state: { status: 'completed' } },
    ],
    width,
  )
  try {
    expect(bubbleRows(ui, 7)).toEqual([
      { text: 'Before', background: outside },
      { text: '', background: outside },
      { text: '', background: bubble },
      { text: text.padStart(width - 1), background: bubble },
      { text: '', background: bubble },
      { text: '', background: outside },
      { text: 'After', background: outside },
    ])
  } finally {
    await act(() => ui.dispose())
  }
})

test('Assistant keeps multiline queued bubbles within the width cap and the label below the padding', async () => {
  const ui = await renderConversation(
    [
      {
        role: 'user',
        text: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ\n- final',
        state: { status: 'queued' },
      },
      { role: 'assistant', text: 'Next', state: { status: 'completed' } },
    ],
    20,
  )
  try {
    function expectBubble(width: number, bubbleWidth: number, body: string[]) {
      const outside = '.'.repeat(width)
      const left = ' '.repeat(width - bubbleWidth + 1)
      const bubble = '.'.repeat(width - bubbleWidth) + '#'.repeat(bubbleWidth)
      expect(bubbleRows(ui, body.length + 5)).toEqual([
        { text: '', background: bubble },
        ...body.map((text) => ({ text: left + text, background: bubble })),
        { text: '', background: bubble },
        { text: 'Queued'.padStart(width), background: outside },
        { text: '', background: outside },
        { text: 'Next', background: outside },
      ])
    }
    expectBubble(20, 17, ['ABCDEFGHIJKLMNO', 'PQRSTUVWXYZ', '- final'])
    await act(() => ui.resize(40, 12))
    await act(() => ui.renderOnce())
    expectBubble(40, 28, ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', '- final'])
  } finally {
    await act(() => ui.dispose())
  }
})

test('Assistant tables keep a muted aligned grid through wrapping and resize', async () => {
  const content = [
    '| Name | State | Value |',
    '| :--- | :---: | ---: |',
    '| **Alpha** | ready | `4` |',
    '| **表界** | in full progress now | 120 |',
    '| e\u0301 | 👩‍💻 | 9000 |',
    '| Wide | *preservethislongword* | 2 |',
  ].join('\n')
  const s = await renderReply(content, 56)
  function grid(frame: string, width: number) {
    const lines = frame.split('\n').map((line) => line.trimEnd())
    const bottom = lines.findIndex((line) => line.startsWith('╰'))
    const table = lines.slice(0, bottom + 1)
    expect(table[0]).toMatch(/^╭─+┬─+┬─+╮$/)
    expect(table.at(-1)).toMatch(/^╰─+┴─+┴─+╯$/)
    expect(table.filter((line) => /^├─+┼─+┼─+┤$/.test(line))).toHaveLength(4)
    const columns = (table[0] ?? '')
      .split(/[╭┬╮]/)
      .slice(1, -1)
      .map((cell) => Bun.stringWidth(cell))
    for (const row of table) {
      expect(Bun.stringWidth(row)).toBe(width)
      expect(
        row
          .split(/[╭┬╮│├┼┤╰┴╯]/)
          .slice(1, -1)
          .map((cell) => Bun.stringWidth(cell)),
      ).toEqual(columns)
    }
    return table
  }
  try {
    const wide = await s.frame()
    const lines = grid(wide, 56)
    expect(lines).toHaveLength(11)
    const alpha = lines[3]?.split('│')
    expect(alpha?.[1]).toMatch(/^ Alpha +$/)
    const centered = /^(\s+)ready(\s+)$/.exec(alpha?.[2] ?? '')
    expect(centered).not.toBeNull()
    expect(
      Math.abs((centered?.[1]?.length ?? 0) - (centered?.[2]?.length ?? 0)),
    ).toBeLessThanOrEqual(1)
    expect(alpha?.[3]).toMatch(/^ {2,}4 $/)
    const frame = s.ui.captureSpans()
    const spans = frame.lines.flatMap((line) => line.spans)
    const find = (text: string) =>
      spans.find((span) => span.text.includes(text))
    const header = find('Name')
    expect((header?.attributes ?? 0) & TextAttributes.BOLD).toBeTruthy()
    const body = find('ready')
    expect(body).toBeDefined()
    expect(header?.bg.toInts()).toEqual(body?.bg.toInts())
    expect(header?.bg.toInts()).toEqual(
      frame.lines.at(-1)?.spans[0]?.bg.toInts(),
    )
    expect(find('╭')?.fg.toInts()).toEqual(find('│')?.fg.toInts())
    expect(find('╭')?.fg.toInts()).not.toEqual(body?.fg.toInts())

    for (const width of [32, 28]) {
      await act(() => s.ui.resize(width, 32))
      const narrow = await s.frame()
      const rows = grid(narrow, width)
      expect(narrow).toContain('表界')
      expect(narrow).toContain('e\u0301')
      expect(narrow).toContain('👩‍💻')
      expect(narrow).toContain('9000')
      expect(rows.slice(5, 7).map((row) => row.split('│')[2]?.trim())).toEqual(
        width === 28
          ? ['in full', 'progress now']
          : ['in full progress', 'now'],
      )
      const wrapped = rows.slice(-3, -1).map((row) => row.split('│')[2]?.trim())
      expect(wrapped.join('')).toBe('preservethislongword')
      const styled = s.ui.captureSpans().lines.flatMap((line) => line.spans)
      for (const fragment of ['表界', ...wrapped]) {
        expect(fragment).toBeTruthy()
        const style =
          fragment === '表界' ? TextAttributes.BOLD : TextAttributes.ITALIC
        expect(
          styled.some(
            ({ text, attributes }) =>
              fragment &&
              text.includes(fragment) &&
              Boolean(attributes & style),
          ),
        ).toBe(true)
      }
    }
    await act(() => s.ui.resize(56, 32))
    expect(await s.frame()).toBe(wide)
  } finally {
    await s.close()
  }
})

test('Assistant tables keep a decoded tab from clipping a narrow row', async () => {
  const s = await renderReply(
    [
      '| A | B |',
      '| --- | ---: |',
      '| a&#9;b | XY |',
      '| **c&#9;d** | ZW |',
      '| *e\tf* | QR |',
    ].join('\n'),
    7,
  )
  async function lines() {
    return (await s.frame()).split('\n').map((line) => line.trimEnd())
  }
  function expectStyled(text: string, style: number) {
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        (span) => span.text.includes(text) && Boolean(span.attributes & style),
      ),
    ).toBe(true)
  }
  try {
    const narrow = await lines()
    expect(narrow.slice(0, 12)).toEqual([
      '╭──┬──╮',
      '│A │ B│',
      '├──┼──┤',
      '│a │XY│',
      '│b │  │',
      '├──┼──┤',
      '│c │ZW│',
      '│d │  │',
      '├──┼──┤',
      '│e │QR│',
      '│f │  │',
      '╰──┴──╯',
    ])
    for (const text of ['c', 'd']) expectStyled(text, TextAttributes.BOLD)
    for (const text of ['e', 'f']) expectStyled(text, TextAttributes.ITALIC)

    await act(() => s.ui.resize(16, 32))
    expect((await lines()).slice(0, 9)).toEqual([
      '╭───────┬──────╮',
      '│ A     │    B │',
      '├───────┼──────┤',
      '│ a b   │   XY │',
      '├───────┼──────┤',
      '│ c d   │   ZW │',
      '├───────┼──────┤',
      '│ e f   │   QR │',
      '╰───────┴──────╯',
    ])
    expectStyled('c d', TextAttributes.BOLD)
    expectStyled('e f', TextAttributes.ITALIC)

    await act(() => s.ui.resize(7, 32))
    expect(await lines()).toEqual(narrow)
  } finally {
    await s.close()
  }
})

test('Assistant tables keep quoted fields readable when a grid cannot fit', async () => {
  const s = await renderReply(
    '> | A | B | C |\n> | --- | --- | --- |\n> | 表 | y | z |\n> | a | b | c |',
    10,
  )
  try {
    const grid = (await s.frame()).split('\n').map((line) => line.trimEnd())
    expect(grid.slice(0, 7)).toEqual([
      '│ ╭──┬─┬─╮',
      '│ │A │B│C│',
      '│ ├──┼─┼─┤',
      '│ │表│y│z│',
      '│ ├──┼─┼─┤',
      '│ │a │b│c│',
      '│ ╰──┴─┴─╯',
    ])
    await act(() => s.ui.resize(9, 32))
    const stacked = (await s.frame()).split('\n').map((line) => line.trimEnd())
    expect(stacked.slice(0, 7)).toEqual([
      '│ A: 表',
      '│ B: y',
      '│ C: z',
      '│',
      '│ A: a',
      '│ B: b',
      '│ C: c',
    ])
  } finally {
    await s.close()
  }
})

function StreamingTable({ ref }: { ref: Ref<() => void> }) {
  const [rows, setRows] = useState<MessageTable['rows']>([
    [[textChunk('Item')], [textChunk('Value')]],
  ])
  useImperativeHandle(
    ref,
    () => () => setRows((rows) => [...rows, [[textChunk('A')], []]]),
    [],
  )
  return (
    <ThemeProvider theme="dark">
      <AssistantTable table={{ rows, align: ['left', 'right'], prefix: '' }} />
      <text>After table</text>
    </ThemeProvider>
  )
}

test('Assistant tables update streamed rows without a phantom row at full width', async () => {
  const append = createRef<() => void>()
  const ui = await renderTui(<StreamingTable ref={append} />, {
    width: 16,
    height: 12,
  })
  async function frame() {
    for (let pass = 0; pass < 3; pass++) await act(() => ui.renderOnce())
    return ui
      .captureCharFrame()
      .split('\n')
      .map((line) => line.trimEnd())
  }
  try {
    expect((await frame()).slice(0, 4)).toEqual([
      '╭──────┬───────╮',
      '│ Item │ Value │',
      '╰──────┴───────╯',
      'After table',
    ])
    await act(() => append.current?.())
    expect((await frame()).slice(0, 6)).toEqual([
      '╭──────┬───────╮',
      '│ Item │ Value │',
      '├──────┼───────┤',
      '│ A    │       │',
      '╰──────┴───────╯',
      'After table',
    ])
  } finally {
    await act(() => ui.dispose())
  }
})

test('Assistant rich replies distinguish headings, quotes, tasks, rules and literal HTML', async () => {
  const s = await renderReply(
    [
      '# Main heading',
      '### Deep heading',
      '> First quote\n> Next line\n>\n>> Nested quote',
      '- [ ] Pending task\n- [x] Done task\n  - Child item',
      '---',
      'Escaped \\*asterisk\\*, &amp; &#169; &mdash; [Reference][destination] and ~~gone~~.',
      '[destination]: https://example.invalid/ref',
      '<b>literal HTML</b>',
      '```markdown\n| Literal | Example |\n| --- | --- |\n| A | B |\n```',
    ].join('\n\n'),
    72,
  )
  try {
    const frame = await s.frame()
    expect(frame).toMatch(/^# Main heading/m)
    expect(frame).toMatch(/^### Deep heading/m)
    expect(frame).toContain('│ First quote')
    expect(frame).toContain('│ Next line')
    expect(frame).toContain('│ │ Nested quote')
    expect(frame).toContain('☐ Pending task')
    expect(frame).toContain('☑ Done task')
    expect(frame).toMatch(/^ {2}◦ Child item/m)
    expect(frame).toMatch(/^─{60,}/m)
    expect(frame).toContain('*asterisk*, & © —')
    expect(frame).toContain('Reference and gone.')
    expect(frame).not.toContain('https://example.invalid/ref')
    expect(frame).not.toContain('[destination]:')
    expect(frame).toContain('<b>literal HTML</b>')
    expect(frame).toContain('| Literal | Example |')
    expect(frame).toContain('| --- | --- |')
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        ({ text, attributes }) =>
          text.includes('Reference') &&
          Boolean(attributes & TextAttributes.UNDERLINE),
      ),
    ).toBe(true)
    expect(
      spans.some(
        ({ text, attributes }) =>
          text.includes('gone') &&
          Boolean(attributes & TextAttributes.STRIKETHROUGH),
      ),
    ).toBe(true)
  } finally {
    await s.close()
  }
})
