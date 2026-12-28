import { expect, test } from 'bun:test'
import { RGBA, TextAttributes } from '@opentui/core'
import { act } from 'react'
import { AssistantMarkdown } from '@tui/features/assistant/components/assistant-markdown'
import { messageMarkdown } from '@tui/features/assistant/lib/message-markdown'
import { themes } from '@tui/lib/ui/styles'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import { renderTui } from './render-tui'

async function mount(
  text: string,
  width: number,
  theme: 'dark' | 'light' = 'dark',
  running = false,
) {
  const ui = await renderTui(
    <ThemeProvider theme={theme}>
      <AssistantMarkdown offset={0} text={text} running={running} />
    </ThemeProvider>,
    { width, height: 38 },
  )
  async function frame() {
    for (let i = 0; i < 3; i++) await act(() => ui.renderOnce())
    return ui
      .captureCharFrame()
      .split('\n')
      .map((line) => line.trimEnd())
  }
  return { ui, frame, close: () => act(() => ui.dispose()) }
}

for (const theme of ['dark', 'light'] as const) {
  test(`V3 headings, named links and inline code keep their styles in ${theme}`, async () => {
    const headings = Array.from({ length: 6 }, (_, i) => {
      return `${'#'.repeat(i + 1)} Level ${i + 1}`
    })
    const s = await mount(
      `\n${headings.join('\n\n')}\n\nUse \`core_clk\` and [**timing report**](https://example.invalid/timing).\n\n`,
      42,
      theme,
    )
    try {
      const rows = await s.frame()
      expect(rows.slice(0, 13)).toEqual([
        ...headings.flatMap((heading) => [heading, '']),
        'Use core_clk and timing report.',
      ])
      const spans = s.ui.captureSpans().lines
      for (let i = 0; i < headings.length; i++) {
        const line = spans[i * 2]?.spans ?? []
        const title = line.find((span) => span.text.includes('Level'))
        expect((title?.attributes ?? 0) & TextAttributes.BOLD).toBe(
          TextAttributes.BOLD,
        )
      }
      const body = spans[12]?.spans ?? []
      const prose = body.find((span) => span.text.includes('Use'))
      const code = body.find((span) => span.text === 'core_clk')
      const link = body.find((span) => span.text === 'timing report')
      expect(code?.fg).toBeDefined()
      expect(link?.fg).toBeDefined()
      expect(code?.fg).not.toEqual(prose?.fg)
      expect(link?.fg).not.toEqual(code?.fg)
      expect((link?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(
        TextAttributes.UNDERLINE,
      )
      expect(link?.attributes && link.attributes & TextAttributes.BOLD).toBe(
        TextAttributes.BOLD,
      )
    } finally {
      await s.close()
    }
  })
}

test('V3 keeps hanging list and quote prefixes through Unicode wraps and resize', async () => {
  const s = await mount(
    [
      '## Tasks',
      '9. Check a word wrapping here 界界 e\u0301',
      '10. Check the next timing constraint',
      '    - [x] Nested checkbox body wraps',
      '    - Nested ordinary body wraps',
      '',
      '## Notes',
      '> Keep a long quote wrapping here',
      '>> Nested quote has a wrapped body',
      '',
      'After the quote.',
    ].join('\n'),
    24,
  )
  try {
    const narrow = await s.frame()
    expect(narrow.join('\n')).toMatch(
      /^9\. Check a word wrapping\n {3}here 界界 é$/m,
    )
    expect(narrow.join('\n')).toMatch(
      /^10\. Check the next\n {4}timing constraint$/m,
    )
    expect(narrow.join('\n')).toMatch(
      /^ {4}☑ Nested checkbox\n {6}body wraps$/m,
    )
    expect(narrow.join('\n')).toMatch(
      /^ {4}◦ Nested ordinary\n {6}body wraps$/m,
    )
    expect(narrow.join('\n')).toMatch(/^│ Keep a long quote\n│ wrapping here$/m)
    expect(narrow.join('\n')).toMatch(
      /^│ │ Nested quote has a\n│ │ wrapped body\n\nAfter the quote\.$/m,
    )
    await act(() => s.ui.resize(54, 38))
    const wide = await s.frame()
    expect(wide).toContain('10. Check the next timing constraint')
    expect(wide).toContain('    ☑ Nested checkbox body wraps')
    expect(wide).toContain('│ │ Nested quote has a wrapped body')
    await act(() => s.ui.resize(24, 38))
    expect(await s.frame()).toEqual(narrow)
  } finally {
    await s.close()
  }
})

test('a full quote line wraps without a blank rail and preserves a hard break', async () => {
  const s = await mount('> 1234567890 next  \n> Another line.', 12)
  try {
    expect((await s.frame()).slice(0, 4)).toEqual([
      '│ 1234567890',
      '│ next',
      '│ Another',
      '│ line.',
    ])
  } finally {
    await s.close()
  }
})

test('a table stays attached to its heading with exactly one row before following prose', async () => {
  const s = await mount(
    '## Results\n\n| Step | State |\n| --- | --- |\n| STA | ready |\n\nNext group.',
    32,
  )
  try {
    const rows = await s.frame()
    expect(rows[0]).toBe('## Results')
    expect(rows[1]).toMatch(/^╭/)
    const bottom = rows.findIndex((row) => row.startsWith('╰'))
    expect(bottom).toBeGreaterThan(1)
    expect(rows.slice(bottom + 1, bottom + 3)).toEqual(['', 'Next group.'])
  } finally {
    await s.close()
  }
})

test('code panels label wrapped Tcl, tint diff rows and leave unsupported fences literal', async () => {
  const s = await mount(
    [
      'Before.',
      '```tcl\nreport_timing -max_paths 5 -delay_type max\n```',
      '```diff timing.tcl\n- set max_paths 3\n+ set max_paths 5\n```',
      '```unsupported\n**not bold**\n| still | literal |\n```',
      'After.',
    ].join('\n\n'),
    32,
  )
  try {
    const rows = await s.frame()
    expect(rows.slice(0, 14)).toEqual([
      'Before.',
      '',
      ' Tcl',
      ' report_timing -max_paths 5',
      ' -delay_type max',
      '',
      ' diff · timing.tcl',
      ' - set max_paths 3',
      ' + set max_paths 5',
      '',
      ' unsupported',
      ' **not bold**',
      ' | still | literal |',
      '',
    ])
    expect(rows[14]).toBe('After.')
    const spans = s.ui.captureSpans().lines
    const command = spans[3]?.spans.find(
      (span) => span.text === 'report_timing',
    )
    expect(command?.fg).toEqual(RGBA.fromHex(themes.dark.chart1))
    const surface = command?.bg
    const diffBackgrounds = [7, 8].map(
      (row) =>
        spans[row]?.spans.find((span) => span.text.includes('set max'))?.bg,
    )
    expect(surface).toBeDefined()
    expect(diffBackgrounds[0]).toBeDefined()
    expect(diffBackgrounds[1]).toBeDefined()
    expect(diffBackgrounds[0]).not.toEqual(surface)
    expect(diffBackgrounds[1]).not.toEqual(surface)
    expect(diffBackgrounds[0]).not.toEqual(diffBackgrounds[1])
    await act(() => s.ui.mockMouse.drag(1, 3, 15, 3))
    expect(s.ui.renderer.getSelection()?.getSelectedText()).toContain(
      'report_timing',
    )
  } finally {
    await s.close()
  }
})

test('an open streaming fence presents literal source without syntax colors', async () => {
  const s = await mount(
    '```tcl\nreport_timing -max_paths 5\n**not bold**',
    32,
    'dark',
    true,
  )
  try {
    const rows = await s.frame()
    expect(rows.slice(0, 3)).toEqual([
      ' Tcl',
      ' report_timing -max_paths 5',
      ' **not bold**',
    ])
    const spans = s.ui.captureSpans().lines
    const code = spans[1]?.spans.find((span) =>
      span.text.includes('report_timing'),
    )
    expect(code?.text).toContain('-max_paths')
    expect(code?.fg).not.toEqual(RGBA.fromHex(themes.dark.chart1))
  } finally {
    await s.close()
  }
})

test('link labels have no terminal hyperlink metadata, and bare URLs stay visible', () => {
  const blocks = messageMarkdown(
    [
      '[safe](<https://example.invalid/a?q=1&amp;r=2>)',
      '[local](file:///private/notes)',
      '[relative](./README.md)',
      '[script](javascript:alert%281%29)',
      '[credential](https://user:pass@example.invalid)',
      '[control](<https://example.invalid/&#27;>)',
      'https://example.invalid/bare',
    ].join(' '),
    themes.dark,
    false,
  )
  const block = blocks[0]
  expect(block?.kind).toBe('text')
  if (block?.kind !== 'text') return
  const { chunks } = block.content
  expect(chunks.map((chunk) => chunk.text).join('')).toBe(
    'safe local relative script credential control https://example.invalid/bare',
  )
  expect(chunks.some((chunk) => chunk.link !== undefined)).toBe(false)
})
