import { RGBA, StyledText, type TextChunk } from '@opentui/core'
import { stringWidth } from 'bun'
import type { ThemeTokens } from '@tui/lib/ui/styles'

const keywords = new Set(
  'module endmodule input output inout wire reg logic bit int integer signed unsigned localparam parameter typedef enum struct always always_ff always_comb always_latch initial begin end assign if else case endcase default for while generate endgenerate posedge negedge or function endfunction task endtask interface endinterface package endpackage import return assert property endproperty'.split(
    ' ',
  ),
)
const tokens =
  /\/\/.*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"?|(?:\d+)?'[sS]?[bodhBODH][\da-fA-FxXzZ?_]+|\d[\d_]*(?:\.\d+)?|[$a-zA-Z_][\w$]*/g

export function indexCode(source: string, path: string) {
  const lines = source.replaceAll('\t', '    ').split(/\r?\n/)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  const rtl = /\.(?:svh?|vh?)$/i.test(path)
  const json = /\.json$/i.test(path)
  const digits = String(lines.length).length
  let width = 0
  const comments = new Set<number>()
  let block = false
  for (const [i, line] of lines.entries()) {
    width = Math.max(width, stringWidth(line))
    if (!rtl) continue
    // Carry block comments across arbitrary scroll jumps, ignoring quoted delimiters.
    if (block) comments.add(i)
    if (!line.includes('/') && !block) continue
    let offset = 0
    while (offset < line.length) {
      if (block) {
        const end = line.indexOf('*/', offset)
        if (end < 0) break
        block = false
        offset = end + 2
      } else {
        const match = /\/\/|\/\*|"(?:\\.|[^"\\])*"?/.exec(line.slice(offset))
        if (!match || match[0] === '//') break
        block = match[0] === '/*'
        offset += match.index + match[0].length
      }
    }
  }
  return { lines, width: width + digits + 2, digits, comments, rtl, json }
}

export function codeWindow(
  code: ReturnType<typeof indexCode>,
  start: number,
  count: number,
  theme: ThemeTokens,
) {
  const chunks: TextChunk[] = []
  const muted = RGBA.fromHex(theme.mutedForeground)
  const keyword = RGBA.fromHex(theme.chart1)
  const string = RGBA.fromHex(theme.chart2)
  const number = RGBA.fromHex(theme.chart3)
  function write(text: string, fg?: RGBA) {
    if (text) chunks.push({ __isChunk: true, text, fg })
  }
  for (let i = start; i < Math.min(start + count, code.lines.length); i++) {
    const line = code.lines[i] ?? ''
    const label = String(i + 1).padStart(code.digits)
    write(`${i === start ? '' : '\n'}${label}  `, muted)
    let offset = 0
    if (code.comments.has(i)) {
      const end = line.indexOf('*/')
      offset = end < 0 ? line.length : end + 2
      write(line.slice(0, offset), muted)
    }
    if (code.rtl || code.json) {
      tokens.lastIndex = offset
      for (let m = tokens.exec(line); m; m = tokens.exec(line)) {
        const word = m[0]
        let fg: RGBA
        if (word.startsWith('/')) fg = muted
        else if (word.startsWith('"')) fg = string
        else if (/^[\d']/.test(word)) fg = number
        else if (
          code.rtl ? keywords.has(word) : /^(true|false|null)$/.test(word)
        )
          fg = keyword
        else continue
        write(line.slice(offset, m.index))
        write(word, fg)
        offset = tokens.lastIndex
      }
    }
    write(line.slice(offset))
  }
  return new StyledText(chunks)
}
