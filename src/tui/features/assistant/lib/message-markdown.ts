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
  | { kind: 'text'; content: StyledText; position: MessagePosition }
  | {
      kind: 'code'
      label: string
      content: StyledText
      position: MessagePosition
    }
  | { kind: 'rule'; prefix: string }
  | { kind: 'table'; table: MessageTable }
  | { kind: 'diagram'; diagram: Diagram }

export type MessagePosition = { first: string; rest: string }
type PositionedBlock = Block & { spaceBefore: boolean }
type Prefix = { take(): string; rest: string; quoted: boolean; depth: number }
const root: Prefix = { take: () => '', rest: '', quoted: false, depth: 0 }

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
  const blocks: PositionedBlock[] = []
  const light = theme.background === '#FFFFFF'
  const accent = RGBA.fromHex(light ? theme.chart4 : theme.chart1)
  const foreground = RGBA.fromHex(theme.foreground)
  const subdued = RGBA.fromHex(theme.mutedForeground)
  const codeColor = RGBA.fromHex(light ? '#006279' : '#7DD3FC')
  const linkColor = RGBA.fromHex(light ? '#005B9F' : '#93C5FD')

  function inline(tokens: Token[], attributes: number, fg?: RGBA): TextChunk[] {
    const parts: TextChunk[] = []
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        case 'strong':
        case 'em':
        case 'del': {
          const attr = {
            strong: A.BOLD,
            em: A.ITALIC,
            del: A.STRIKETHROUGH,
          }[token.type]
          parts.push(...inline(token.tokens, attributes | attr, fg))
          break
        }
        case 'link':
          // The lexer resolves the destination; the terminal gets styled
          // label text only, not a hyperlink or an action.
          parts.push(
            ...inline(token.tokens, attributes | A.UNDERLINE, linkColor),
          )
          break
        case 'br':
          parts.push(textChunk('\n', attributes, fg))
          break
        case 'codespan':
          parts.push(textChunk(token.text, attributes, codeColor))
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
  function emit(block: Block, spaced: boolean) {
    blocks.push({ ...block, spaceBefore: spaced && blocks.length > 0 })
  }
  function text(chunks: TextChunk[], prefix: Prefix, spaced: boolean) {
    if (!chunks.some((chunk) => chunk.text)) return
    emit(
      {
        kind: 'text',
        content: new StyledText(chunks),
        position: { first: prefix.take(), rest: prefix.rest },
      },
      spaced,
    )
  }
  function uniformPrefix(prefix: Prefix, spaced: boolean) {
    const first = prefix.take()
    if (first === prefix.rest) return spaced
    text([textChunk(' ')], { ...prefix, take: () => first }, spaced)
    return false
  }
  function visit(tokens: Token[], prefix = root, firstSpace = false) {
    const start = blocks.length
    let previous = ''
    let blank = false
    const attrs = prefix.quoted ? A.ITALIC : 0
    const color = prefix.quoted ? subdued : undefined
    for (const token of tokens as MarkedToken[]) {
      const groupBoundary =
        token.type === 'table' ||
        token.type === 'code' ||
        token.type === 'hr' ||
        previous === 'table' ||
        previous === 'code' ||
        previous === 'hr'
      const attached =
        previous === 'heading' &&
        (token.type === 'list' ||
          token.type === 'blockquote' ||
          token.type === 'table')
      const spaced =
        blocks.length === start
          ? firstSpace
          : !attached && (groupBoundary || prefix === root || blank)
      const before = blocks.length
      switch (token.type) {
        case 'space':
          blank ||= token.raw.includes('\n\n')
          continue
        case 'def':
          continue
        case 'heading': {
          text(
            [
              textChunk(`${'#'.repeat(token.depth)} `, A.BOLD, accent),
              ...inline(
                token.tokens,
                A.BOLD | attrs,
                token.depth <= 2 ? foreground : accent,
              ),
            ],
            prefix,
            spaced,
          )
          break
        }
        case 'paragraph':
          text(inline(token.tokens, attrs, color), prefix, spaced)
          break
        case 'blockquote':
          visit(
            token.tokens,
            {
              ...prefix,
              take: () => `${prefix.take()}│ `,
              rest: `${prefix.rest}│ `,
              quoted: true,
            },
            spaced,
          )
          break
        case 'list':
          for (const [index, item] of token.items.entries()) {
            const marker = item.task
              ? item.checked
                ? '☑ '
                : '☐ '
              : token.ordered
                ? `${Number(token.start) + index}. `
                : prefix.depth % 2
                  ? '◦ '
                  : '• '
            const rest = prefix.rest + ' '.repeat(Bun.stringWidth(marker))
            let used = false
            const child: Prefix = {
              ...prefix,
              rest,
              depth: prefix.depth + 1,
              take() {
                if (used) return rest
                used = true
                return prefix.take() + marker
              },
            }
            const itemSpace = index === 0 ? spaced : token.loose
            visit(item.tokens, child, itemSpace)
            if (!used) text([textChunk(' ')], child, itemSpace)
          }
          break
        case 'table':
        case 'hr': {
          // The existing table/rule contracts take a uniform prefix. Retain
          // a list marker on its own line if it cannot share that prefix.
          const spaceBefore = uniformPrefix(prefix, spaced)
          if (token.type === 'hr')
            emit({ kind: 'rule', prefix: prefix.rest }, spaceBefore)
          else
            emit(
              {
                kind: 'table',
                table: {
                  align: token.align,
                  prefix: prefix.rest,
                  rows: [token.header, ...token.rows].map((row) =>
                    row.map((cell) =>
                      inline(cell.tokens, cell.header ? A.BOLD : 0),
                    ),
                  ),
                },
              },
              spaceBefore,
            )
          break
        }
        case 'code': {
          const info = token.lang?.trim() ?? ''
          const [name = '', ...details] = info.split(/\s+/)
          const language = name.toLowerCase()
          if (!running && (language === 'mermaid' || language === 'wavedrom')) {
            const spaceBefore = uniformPrefix(prefix, spaced)
            emit(
              {
                kind: 'diagram',
                diagram: renderMarkdownDiagram(token.text, language),
              },
              spaceBefore,
            )
            break
          }
          const label = [
            language === 'tcl' ? 'Tcl' : name || 'text',
            details.join(' '),
          ]
            .filter(Boolean)
            .join(' · ')
            .replace(/\p{Cc}/gu, '')
          emit(
            {
              kind: 'code',
              label,
              position: { first: prefix.take(), rest: prefix.rest },
              content: running
                ? new StyledText([textChunk(token.text)])
                : messageCode(token.text, language, theme),
            },
            spaced,
          )
          break
        }
        default:
          text(inline([token], attrs, color), prefix, spaced)
      }
      if (blocks.length > before) {
        previous = token.type
        blank = false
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
  return blocks
}
