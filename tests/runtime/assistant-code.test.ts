import { describe, expect, test } from 'bun:test'
import { RGBA, TextAttributes } from '@opentui/core'
import { messageCode } from '@tui/features/assistant/lib/message-code'
import { themes } from '@tui/lib/ui/styles'

const examples = [
  {
    language: ' SV ',
    source:
      "\tmodule m;\r\n/* x\r\n y */ assign flag = 4'b10xz;\r\nendmodule\n",
    keyword: 'module',
    number: "4'b10xz",
    comment: '/* x\r\n y */',
  },
  {
    language: 'verilog',
    source: 'assign y = a-1;\n// edge',
    keyword: 'assign',
    number: '1',
    comment: '// edge',
  },
  {
    language: 'Tcl',
    source: `set lanes 4; # comment\nreport_timing -max_paths 5 -delay_type max\nputs "\${lanes} # text"\nputs value#tag`,
    keyword: 'report_timing',
    number: '4',
    comment: '# comment',
    string: `"\${lanes} # text"`,
  },
  {
    language: 'py',
    source: 'def f():\n    """line\n    # text"""\n    return 0x2A # comment',
    keyword: 'def',
    number: '0x2A',
    comment: '# comment',
    string: '"""line\n    # text"""',
  },
  {
    language: 'sh',
    source: `#!/bin/bash\nif test \${count} -gt 0; then printf '%s # ok' value#tag; fi`,
    keyword: 'if',
    number: `\${count}`,
    comment: '#!/bin/bash',
    string: "'%s # ok'",
  },
  {
    language: 'yml',
    source: "build-mode: true\nlanes: 2\nmsg: 'it''s # text' # comment",
    keyword: 'build-mode',
    number: '2',
    comment: '# comment',
    string: "'it''s # text'",
  },
  {
    language: 'json',
    source: '\t{"enabled": true, "name": "α\\"β", "value": -1.2e+3}\n',
    keyword: 'true',
    number: '-1.2e+3',
    string: '"α\\"β"',
  },
  {
    language: 'MD',
    source: '# Title\n- ``literal ` tick``\n~~~sh\n# literal body\n~~~\n',
    keyword: '#',
    string: '``literal ` tick``',
  },
]

for (const [mode, theme] of Object.entries(themes)) {
  const light = mode === 'light'
  describe(`Assistant code in the ${mode} theme`, () => {
    for (const example of examples) {
      test(`styles ${example.language.trim()} without changing its source`, () => {
        const { chunks } = messageCode(example.source, example.language, theme)
        expect(chunks.map(({ text }) => text).join('')).toBe(example.source)
        const token = (value: string) =>
          chunks.find(({ text }) => text === value)
        expect(token(example.keyword)?.fg).toEqual(
          RGBA.fromHex(light ? theme.chart4 : theme.chart1),
        )
        if (example.number) {
          expect(token(example.number)?.fg).toEqual(
            RGBA.fromHex(light ? theme.chart3 : theme.foreground),
          )
          if (!light)
            expect(token(example.number)?.attributes).toBe(TextAttributes.BOLD)
        }
        if (example.comment)
          expect(token(example.comment)?.fg).toEqual(
            RGBA.fromHex(theme.mutedForeground),
          )
        if (example.string)
          expect(token(example.string)?.fg).toEqual(
            RGBA.fromHex(light ? theme.chart5 : theme.chart2),
          )
        if (example.source.includes('value#tag'))
          expect(
            chunks.some(({ fg, text }) => !fg && text.includes('value#tag')),
          ).toBe(true)
        if (example.language === 'MD')
          expect(
            chunks.some(
              ({ fg, text }) => !fg && text.includes('# literal body'),
            ),
          ).toBe(true)
        if (example.language === 'Tcl') {
          expect(token('-max_paths')?.fg).toBeDefined()
          expect(token('-delay_type')?.fg).toEqual(token('-max_paths')?.fg)
          expect(token('-max_paths')?.fg).not.toEqual(
            token('report_timing')?.fg,
          )
        }
      })
    }

    test('styles unified patch metadata, hunk boundaries and changes', () => {
      const source = [
        '--- a/first',
        '+++ b/first',
        '@@ -1,2 +1,2 @@',
        ' context\t ',
        '--- removed line starting with two minuses',
        '+++ added line starting with two pluses',
        '\\ No newline at end of file',
        '--- a/next',
        '+++ b/next',
      ].join('\r\n')
      const { chunks } = messageCode(source, 'patch', theme)
      expect(chunks.map(({ text }) => text).join('')).toBe(source)
      const color = (text: string) =>
        chunks.find((chunk) => chunk.text === text)?.fg
      expect(color('--- a/first')).toEqual(RGBA.fromHex(theme.mutedForeground))
      expect(color('+++ b/next')).toEqual(RGBA.fromHex(theme.mutedForeground))
      expect(color('@@ -1,2 +1,2 @@')).toEqual(
        RGBA.fromHex(light ? theme.chart4 : theme.chart1),
      )
      expect(color('--- removed line starting with two minuses')).toEqual(
        RGBA.fromHex(theme.destructive),
      )
      expect(color('+++ added line starting with two pluses')).toEqual(
        RGBA.fromHex(light ? '#16733B' : '#4ADE80'),
      )
      const background = (text: string) =>
        chunks.find((chunk) => chunk.text === text)?.bg
      expect(background('--- a/first')).toBeUndefined()
      const removed = background('--- removed line starting with two minuses')
      const added = background('+++ added line starting with two pluses')
      expect(removed).toBeDefined()
      expect(added).toBeDefined()
      expect(removed).not.toEqual(added)
      expect(
        chunks.some(({ fg, text }) => !fg && text.includes(' context\t ')),
      ).toBe(true)
    })

    test('leaves absent, unknown and non-code fence languages literal', () => {
      const source = "\tmodule 4'd0 # café 🧪\r\n\n"
      for (const language of [
        '',
        'plaintext',
        'unsupported',
        'constructor',
        'mermaid',
        'wavedrom',
      ])
        expect(messageCode(source, language, theme).chunks).toEqual([
          { __isChunk: true, text: source },
        ])
      expect(messageCode('', 'json', theme).chunks).toEqual([])
    })
  })
}

test('recovers line coloring after an unterminated string and retains an open RTL comment', () => {
  const json = '"unclosed\r\nfalse'
  const { chunks } = messageCode(json, 'json', themes.dark)
  expect(chunks.map(({ text }) => text).join('')).toBe(json)
  expect(chunks.find(({ text }) => text === 'false')?.fg).toEqual(
    RGBA.fromHex(themes.dark.chart1),
  )
  const rtl = '\t/* never closed\r\n  module\t '
  expect(messageCode(rtl, 'v', themes.dark).chunks).toEqual([
    { __isChunk: true, text: '\t' },
    {
      __isChunk: true,
      text: rtl.slice(1),
      fg: RGBA.fromHex(themes.dark.mutedForeground),
      attributes: undefined,
    },
  ])
})

test('long and densely tokenized fences stay intact at highlight budget boundaries', () => {
  const atLimit = 'true'.padEnd(64 * 1024)
  expect(messageCode(atLimit, 'json', themes.dark).chunks[0]?.fg).toBeDefined()
  const beyondLimit = `${atLimit}\n`
  expect(messageCode(beyondLimit, 'json', themes.dark).chunks).toEqual([
    { __isChunk: true, text: beyondLimit },
  ])
  const dense = 'true '.repeat(3000)
  const { chunks } = messageCode(dense, 'json', themes.dark)
  expect(chunks.map(({ text }) => text).join('')).toBe(dense)
  expect(chunks[0]?.fg).toBeDefined()
  expect(chunks.at(-1)?.fg).toBeUndefined()
  expect(chunks.length).toBeLessThan(2100)
})
