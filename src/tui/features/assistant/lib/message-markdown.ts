import {
  TextAttributes as A,
  RGBA,
  StyledText,
  type TextChunk,
} from '@opentui/core'
import { Lexer, type Links, lexer, type MarkedToken, type Token } from 'marked'
import {
  type Diagram,
  renderMarkdownDiagram,
} from '@tui/features/execution/utils/markdown'
import type { ThemeTokens } from '@tui/lib/ui/styles'
import { messageCode } from './message-code'

export type MessageTable = {
  rows: readonly TextChunk[][][]
  align: readonly ('left' | 'center' | 'right' | null)[]
  prefix: string
}
type Block =
  | { kind: 'text'; content: StyledText }
  | { kind: 'rule'; prefix: string }
  | { kind: 'table'; table: MessageTable }
  | { kind: 'diagram'; diagram: Diagram }

export function textChunk(text: string, attributes = 0, fg?: RGBA): TextChunk {
  return { __isChunk: true, text, attributes, fg }
}

// Decode CommonMark numeric references and common named entities once.
// Unrecognized names remain literal; HTML tags are never interpreted.
const named = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['copy', '©'],
  ['gt', '>'],
  ['hellip', '…'],
  ['ldquo', '“'],
  ['lsquo', '‘'],
  ['lt', '<'],
  ['mdash', '—'],
  ['nbsp', '\u00a0'],
  ['ndash', '–'],
  ['quot', '"'],
  ['rdquo', '”'],
  ['reg', '®'],
  ['rsquo', '’'],
  ['trade', '™'],
])
function entities(text: string) {
  return text.replace(
    /&(#(?:[0-9]{1,7}|[xX][\da-fA-F]{1,6})|[A-Za-z][\dA-Za-z]+);/g,
    (raw, key: string) => {
      if (!key.startsWith('#')) return named.get(key) ?? raw
      const value = Number(key.replace(/^#[xX]/, '0x').replace(/^#/, ''))
      return value === 0 ||
        value > 0x10ffff ||
        (value >= 0xd800 && value <= 0xdfff)
        ? '\ufffd'
        : String.fromCodePoint(value)
    },
  )
}

export function messageReferences(source: string): Readonly<Links> | undefined {
  if (!source.includes(']:')) return
  // Marked recognizes definitions only in Markdown prose, not code or HTML.
  // Collect first definitions at reply scope using just the block pass.
  const reader = new Lexer()
  reader.blockTokens(source.replace(/\r\n?/g, '\n'))
  const links = reader.tokens.links
  if (Object.keys(links).length) return links
}

export function messageMarkdown(
  source: string,
  theme: ThemeTokens,
  running: boolean,
  references?: Readonly<Links>,
) {
  const blocks: Block[] = []
  let chunks: TextChunk[] = []
  let lineStart = true
  const accent = RGBA.fromHex(theme.chart2)
  const heading = RGBA.fromHex(theme.primary)
  const subdued = RGBA.fromHex(theme.mutedForeground)
  function write(text: string, prefix: string, attributes = 0, fg?: RGBA) {
    let start = 0
    while (start < text.length) {
      if (lineStart && prefix) chunks.push(textChunk(prefix, 0, subdued))
      const end = text.indexOf('\n', start)
      if (end < 0) {
        chunks.push(textChunk(text.slice(start), attributes, fg))
        lineStart = false
        return
      }
      if (end > start)
        chunks.push(textChunk(text.slice(start, end), attributes, fg))
      chunks.push(textChunk('\n'))
      lineStart = true
      start = end + 1
    }
  }
  function newline() {
    if (!lineStart) write('\n', '')
  }
  function flush() {
    while (chunks.at(-1)?.text === '\n') chunks.pop()
    if (chunks.length)
      blocks.push({ kind: 'text', content: new StyledText(chunks) })
    chunks = []
    lineStart = true
  }
  function inline(tokens: Token[], attributes: number, fg?: RGBA): TextChunk[] {
    const parts: TextChunk[] = []
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        case 'strong':
        case 'em':
        case 'del':
        case 'link': {
          const attr = {
            strong: A.BOLD,
            em: A.ITALIC,
            del: A.STRIKETHROUGH,
            link: A.UNDERLINE,
          }[token.type]
          parts.push(...inline(token.tokens, attributes | attr, fg))
          if (token.type === 'link' && token.href !== token.text)
            parts.push(textChunk(` (${entities(token.href)})`, attributes, fg))
          break
        }
        case 'br':
          parts.push(textChunk('\n'))
          break
        case 'codespan':
          parts.push(textChunk(token.text, attributes, accent))
          break
        case 'text':
          if (token.tokens) parts.push(...inline(token.tokens, attributes, fg))
          else parts.push(textChunk(entities(token.text), attributes, fg))
          break
        case 'escape':
          parts.push(textChunk(token.text, attributes, fg))
          break
        case 'image':
          parts.push(...inline(token.tokens, attributes, fg))
          break
        case 'checkbox':
          break // The list marker already represents the task.
        default:
          parts.push(textChunk(token.raw, attributes, fg))
      }
    }
    return parts
  }
  function writeInline(
    tokens: Token[],
    prefix: string,
    attributes = 0,
    fg?: RGBA,
  ) {
    for (const chunk of inline(tokens, attributes, fg))
      write(chunk.text, prefix, chunk.attributes, chunk.fg)
  }
  function visit(tokens: Token[], prefix = '') {
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        case 'space':
          newline()
          if (chunks.length && token.raw.includes('\n\n')) write('\n', prefix)
          break
        case 'def':
          break
        case 'heading': {
          newline()
          const inset = `${prefix}${'  '.repeat(token.depth - 1)}`
          writeInline(
            token.tokens,
            inset,
            A.BOLD,
            token.depth === 1 ? heading : accent,
          )
          newline()
          break
        }
        case 'paragraph':
          writeInline(token.tokens, prefix)
          newline()
          break
        case 'blockquote':
          newline()
          visit(token.tokens, `${prefix}│ `)
          newline()
          break
        case 'list':
          newline()
          for (const [index, item] of token.items.entries()) {
            const marker = item.task
              ? item.checked
                ? '☑ '
                : '☐ '
              : token.ordered
                ? `${Number(token.start) + index}. `
                : '• '
            write(marker, prefix, 0, item.task ? accent : undefined)
            const continuation = prefix + ' '.repeat(Bun.stringWidth(marker))
            visit(item.tokens, continuation)
            newline()
          }
          break
        case 'table':
          flush()
          blocks.push({
            kind: 'table',
            table: {
              align: token.align,
              prefix,
              rows: [token.header, ...token.rows].map((row) =>
                row.map((cell) =>
                  inline(cell.tokens, cell.header ? A.BOLD : 0),
                ),
              ),
            },
          })
          break
        case 'hr':
          flush()
          blocks.push({ kind: 'rule', prefix })
          break
        case 'code': {
          const language = token.lang?.trim().toLowerCase() ?? ''
          if (!running && (language === 'mermaid' || language === 'wavedrom')) {
            flush()
            blocks.push({
              kind: 'diagram',
              diagram: renderMarkdownDiagram(token.text, language),
            })
            break
          }
          newline()
          if (running || token.codeBlockStyle === 'indented') {
            write(token.text, prefix, 0, accent)
            newline()
          } else if (prefix) {
            for (const chunk of messageCode(token.text, language, theme).chunks)
              write(chunk.text, prefix, chunk.attributes, chunk.fg)
            newline()
          } else {
            flush()
            blocks.push({
              kind: 'text',
              content: messageCode(token.text, language, theme),
            })
          }
          break
        }
        case 'text':
          writeInline([token], prefix)
          if (token.tokens) newline()
          break
        default:
          writeInline([token], prefix)
          if (token.type === 'html' && token.block) newline()
      }
    }
  }
  if (source.trim()) {
    if (references) {
      const reader = new Lexer()
      Object.assign(reader.tokens.links, references)
      visit(reader.lex(source))
    } else visit(lexer(source))
  }
  flush()
  return blocks
}
