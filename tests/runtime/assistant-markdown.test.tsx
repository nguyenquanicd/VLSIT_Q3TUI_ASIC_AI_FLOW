import { expect, test } from 'bun:test'
import { TextAttributes } from '@opentui/core'
import { act } from 'react'
import { AssistantMessage as Message } from '../../src/tui/features/assistant/components/assistant-message'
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

test('Assistant compact tables align cells, resize and retain styled Unicode text', async () => {
  const content = [
    '| Name | State | Value |',
    '| :--- | :---: | ---: |',
    '| **Alpha** | ready | `4` |',
    '| 表界 | in progress | 120 |',
    '| e\u0301 | 👩‍💻 | 9000 |',
    '| Wide | preservethislongword | 2 |',
  ].join('\n')
  const s = await renderReply(content, 62)
  try {
    const wide = await s.frame()
    const lines = wide.split('\n').map((line) => line.trimEnd())
    expect(lines[0]).toMatch(/^Name {2,}State {2,}Value$/)
    expect(lines[1]).toMatch(/^─+ {2}─+ {2}─+$/)
    expect(lines.filter((line) => line.includes('─'))).toHaveLength(1)
    expect(lines[2]).toMatch(/^Alpha {2,}ready {2,}4$/)
    expect(lines[2]?.length).toBe(lines[0]?.length)
    expect(Bun.stringWidth(lines[3] ?? '')).toBe(lines[0]?.length ?? 0)
    expect(Bun.stringWidth(lines[4] ?? '')).toBe(lines[0]?.length ?? 0)
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        ({ text, attributes }) =>
          text.includes('Alpha') && Boolean(attributes & TextAttributes.BOLD),
      ),
    ).toBe(true)
    await act(() => s.ui.resize(24, 32))
    const narrow = await s.frame()
    expect(narrow).toContain('表界')
    expect(narrow).toContain('e\u0301')
    expect(narrow).toContain('👩‍💻')
    expect(narrow).toContain('9000')
    expect(narrow.replace(/\s|\d/g, '')).toContain('Widepreservethislongword')
    expect(narrow).not.toContain('│')
    await act(() => s.ui.resize(8, 32))
    const stacked = await s.frame()
    expect(stacked).toContain('State:')
    expect(stacked).toContain('120')
    await act(() => s.ui.resize(62, 32))
    expect(await s.frame()).toBe(wide)
  } finally {
    await s.close()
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
    expect(frame).toMatch(/^Main heading/m)
    expect(frame).toMatch(/^ {4}Deep heading/m)
    expect(frame).toContain('│ First quote')
    expect(frame).toContain('│ Next line')
    expect(frame).toContain('│ │ Nested quote')
    expect(frame).toContain('☐ Pending task')
    expect(frame).toContain('☑ Done task')
    expect(frame).toMatch(/^ {2}• Child item/m)
    expect(frame).toMatch(/^─{60,}/m)
    expect(frame).toContain('*asterisk*, & © —')
    expect(frame).toContain('Reference (https://example.invalid/ref)')
    expect(frame).not.toContain('[destination]:')
    expect(frame).toContain('<b>literal HTML</b>')
    expect(frame).toContain('| Literal | Example |')
    expect(frame).toContain('| --- | --- |')
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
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
