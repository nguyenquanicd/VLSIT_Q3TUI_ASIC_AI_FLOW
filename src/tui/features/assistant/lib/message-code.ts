import { RGBA, StyledText, TextAttributes, type TextChunk } from '@opentui/core'
import type { ThemeTokens } from '@tui/lib/ui/styles'

const languages = new Map(
  Object.entries({
    verilog: 'rtl',
    v: 'rtl',
    vh: 'rtl',
    systemverilog: 'rtl',
    sv: 'rtl',
    svh: 'rtl',
    tcl: 'tcl',
    python: 'python',
    py: 'python',
    bash: 'bash',
    sh: 'bash',
    shell: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
    json: 'json',
    markdown: 'markdown',
    md: 'markdown',
    diff: 'diff',
    patch: 'diff',
  } as const),
)

function words(value: string) {
  return new Set(value.split(' '))
}

// Use the artifact viewer's RTL vocabulary and JSON literals, but not its
// line index: Assistant fences must retain tabs, CRLF and trailing newlines.
const keywords = {
  rtl: words(
    'module endmodule input output inout wire reg logic bit int integer signed unsigned localparam parameter typedef enum struct always always_ff always_comb always_latch initial begin end assign if else case endcase default for while generate endgenerate posedge negedge or function endfunction task endtask interface endinterface package endpackage import return assert property endproperty',
  ),
  json: words('true false null'),
  yaml: words('true false null True False Null TRUE FALSE NULL'),
  tcl: words(
    'proc set unset variable global if elseif else for foreach while switch return break continue expr puts source package namespace lappend dict list string report_timing report_clock create_clock create_generated_clock set_input_delay set_output_delay get_clocks get_ports get_pins get_cells',
  ),
  python: words(
    'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield',
  ),
  bash: words(
    'if then elif else fi for in do done while until case esac select function return break continue export local readonly set unset source',
  ),
}
type CodeLanguage = keyof typeof keywords
type Shade =
  'keyword' | 'string' | 'number' | 'comment' | 'option' | 'added' | 'removed'
type Paint = (start: number, end: number, shade: Shade) => void

// Highlight synchronously only within a bounded input and chunk budget.
const sourceLimit = 64 * 1024
const chunkLimit = 2048

function commentStart(source: string, i: number, language: CodeLanguage) {
  if (language === 'python') return true
  if (language === 'bash')
    return i === 0 || /[\s;|&()]/.test(source[i - 1] ?? '')
  if (language === 'yaml') return i === 0 || /\s/.test(source[i - 1] ?? '')
  if (language !== 'tcl') return false
  let before = i - 1
  while (source[before] === ' ' || source[before] === '\t') before--
  return before < 0 || /[\r\n;{]/.test(source[before] ?? '')
}

function lineEnd(source: string, start: number) {
  let end = start
  while (end < source.length && source[end] !== '\n' && source[end] !== '\r')
    end++
  return end
}

function quotedEnd(
  source: string,
  start: number,
  quote: string,
  language: CodeLanguage,
) {
  const multiline = quote.length === 3 || language === 'bash'
  const yamlSingle = language === 'yaml' && quote === "'"
  const escapes = !yamlSingle && !(language === 'bash' && quote === "'")
  let end = start + quote.length
  while (end < source.length) {
    const char = source[end]
    if (yamlSingle && source.startsWith("''", end)) {
      end += 2
    } else if (source.startsWith(quote, end)) {
      return end + quote.length
    } else if (!multiline && (char === '\r' || char === '\n')) {
      break
    } else if (escapes && char === '\\' && end + 1 < source.length) {
      end += source.startsWith('\r\n', end + 1) ? 3 : 2
    } else {
      end++
    }
  }
  return end
}

function paintCode(source: string, language: CodeLanguage, paint: Paint) {
  const name =
    language === 'yaml' || language === 'bash'
      ? /[$A-Za-z_][\w$-]*/y
      : /[$A-Za-z_][\w$]*/y
  const variable = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/y
  const option = /-[A-Za-z_][\w-]*/y
  const number =
    language === 'rtl'
      ? /(?:\d[\d_]*)?'(?:[sS]?[bBoOdDhH][\da-fA-FxXzZ?_]+|[01xXzZ])|\d[\d_]*(?:\.\d[\d_]*)?/y
      : /-?(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)/y
  const keyEnd = /[ \t]*:(?=[ \t\r\n,\]}]|$)/y
  let i = 0
  while (i < source.length) {
    const char = source[i] ?? ''
    const next = source[i + 1]
    const rtl = language === 'rtl'
    let end = i + 1
    let shade: Shade | undefined
    if (rtl && char === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2)
      end = close < 0 ? source.length : close + 2
      shade = 'comment'
    } else if (
      (rtl && char === '/' && next === '/') ||
      (char === '#' && commentStart(source, i, language))
    ) {
      end = lineEnd(source, i)
      shade = 'comment'
    } else if (
      char === '"' ||
      (char === "'" && !rtl && language !== 'json' && language !== 'tcl')
    ) {
      const triple = char.repeat(3)
      const quote =
        language === 'python' && source.startsWith(triple, i) ? triple : char
      end = quotedEnd(source, i, quote, language)
      shade = 'string'
    } else if (char === '\\' && next && language !== 'json') {
      end++
    } else if (char === '$' && (language === 'bash' || language === 'tcl')) {
      variable.lastIndex = i
      if (variable.test(source)) {
        end = variable.lastIndex
        shade = 'number'
      }
    } else {
      number.lastIndex = i
      name.lastIndex = i
      option.lastIndex = i
      if (number.test(source)) {
        end = number.lastIndex
        shade = 'number'
      } else if (
        language === 'tcl' &&
        char === '-' &&
        (i === 0 || /\s/.test(source[i - 1] ?? '')) &&
        option.test(source)
      ) {
        end = option.lastIndex
        shade = 'option'
      } else if (name.test(source)) {
        end = name.lastIndex
        const token = source.slice(i, end)
        keyEnd.lastIndex = end
        if (
          keywords[language].has(token) ||
          (language === 'yaml' && keyEnd.test(source))
        ) {
          shade = 'keyword'
        }
      }
    }
    if (shade) paint(i, end, shade)
    i = end
  }
}

function paintLines(
  source: string,
  language: 'diff' | 'markdown',
  paint: Paint,
) {
  let oldLines = 0
  let newLines = 0
  let fence = ''
  let fenceWidth = 0
  for (let start = 0; start < source.length; ) {
    const end = lineEnd(source, start)
    const line = source.slice(start, end)
    if (language === 'diff') {
      if (line.startsWith('diff ') || line.startsWith('Index: '))
        oldLines = newLines = 0
      if (line.startsWith('@@')) {
        const range = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
        oldLines = range ? Number(range[1] ?? 1) : 0
        newLines = range ? Number(range[2] ?? 1) : 0
        paint(start, end, 'keyword')
      } else if (
        oldLines <= 0 &&
        newLines <= 0 &&
        /^(?:--- |\+\+\+ |diff |index |Index: )/.test(line)
      ) {
        paint(start, end, 'comment')
      } else if (line.startsWith('+')) {
        newLines--
        paint(start, end, 'added')
      } else if (line.startsWith('-')) {
        oldLines--
        paint(start, end, 'removed')
      } else if (line.startsWith(' ')) {
        oldLines--
        newLines--
      }
    } else {
      const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)
      const run = delimiter?.[1]
      if (run && !fence) {
        fence = run[0] ?? ''
        fenceWidth = run.length
        paint(start, end, 'keyword')
      } else if (fence) {
        if (
          run?.startsWith(fence) &&
          run.length >= fenceWidth &&
          /^ {0,3}(?:`+|~+)[ \t]*$/.test(line)
        ) {
          fence = ''
          paint(start, end, 'keyword')
        }
      } else {
        const marker =
          /^ {0,3}(?:#{1,6}(?=\s|$)|>|[-+*](?=\s)|\d{1,9}[.)](?=\s))/.exec(line)
        if (marker) paint(start, start + marker[0].length, 'keyword')
        const ticks = /`+/g
        ticks.lastIndex = marker?.[0].length ?? 0
        let open = -1
        let width = 0
        for (const run of line.matchAll(ticks)) {
          if (open < 0) {
            open = run.index
            width = run[0].length
          } else if (width === run[0].length) {
            paint(start + open, start + run.index + width, 'string')
            open = -1
          }
        }
      }
    }
    start = end + (source.startsWith('\r\n', end) ? 2 : 1)
  }
}

/** Offline coloring for settled fences; the chunks always join to source. */
export function messageCode(
  source: string,
  language: string,
  theme: ThemeTokens,
): StyledText {
  const kind = languages.get(language.trim().toLowerCase())
  const chunks: TextChunk[] = []
  let offset = 0
  if (kind && source.length <= sourceLimit) {
    const light = theme.background === '#FFFFFF'
    const palette = {
      keyword: RGBA.fromHex(light ? theme.chart4 : theme.chart1),
      string: RGBA.fromHex(light ? theme.chart5 : theme.chart2),
      number: RGBA.fromHex(light ? theme.chart3 : theme.foreground),
      comment: RGBA.fromHex(theme.mutedForeground),
      option: RGBA.fromHex(light ? '#006279' : '#7DD3FC'),
      added: RGBA.fromHex(light ? '#16733B' : '#4ADE80'),
      removed: RGBA.fromHex(theme.destructive),
    }
    const addedBg = RGBA.fromHex(light ? '#E4F5E9' : '#142C22')
    const removedBg = RGBA.fromHex(light ? '#FCE7E9' : '#351D23')
    const paint: Paint = (start, end, shade) => {
      if (chunks.length >= chunkLimit || start === end) return
      if (start > offset)
        chunks.push({ __isChunk: true, text: source.slice(offset, start) })
      chunks.push({
        __isChunk: true,
        text: source.slice(start, end),
        fg: palette[shade],
        ...(shade === 'added' ? { bg: addedBg } : {}),
        ...(shade === 'removed' ? { bg: removedBg } : {}),
        attributes:
          shade === 'number' && !light ? TextAttributes.BOLD : undefined,
      })
      offset = end
    }
    if (kind === 'diff' || kind === 'markdown') paintLines(source, kind, paint)
    else paintCode(source, kind, paint)
  }
  if (offset < source.length)
    chunks.push({ __isChunk: true, text: source.slice(offset) })
  return new StyledText(chunks)
}
