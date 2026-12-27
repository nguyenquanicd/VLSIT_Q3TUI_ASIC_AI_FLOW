import {
  TextAttributes as A,
  RGBA,
  StyledText,
  type TextChunk,
} from '@opentui/core'
import { render } from 'grok-mermaid'
import { lexer, type MarkedToken, type Token } from 'marked'
import type { ThemeTokens } from '@tui/lib/ui/styles'
import type { MarkdownSection } from '../../../../api/artifacts'
import { renderBlock } from './block'
import { parseWaveform, type WaveformData } from './waveform'

export type Diagram =
  | { kind: 'wave'; wave: WaveformData }
  | { kind: 'mermaid'; art: string; width: number; height: number }
  | { kind: 'failure'; source: string; diagnostic: string; contribute: boolean }

export function renderMarkdownDiagram(
  source: string,
  language: string,
): Diagram {
  const wave = language === 'wavedrom'
  const block = /^block(?:-beta)?[ \t]*(?:\n|$)/.test(source.trim())
  try {
    if (wave) return { kind: 'wave', wave: parseWaveform(source) }
    if (source.length > 65536)
      throw Error('Mermaid source exceeds the viewer limit.')
    let art: string
    if (block) art = renderBlock(source)
    else {
      const result = render(source)
      if (!result) throw Error('Unsupported diagram or invalid Mermaid syntax.')
      if (result.warnings?.length) throw Error(result.warnings.join('\n'))
      art = result.plain.join('\n')
    }
    const lines = art.split('\n')
    const width = lines.reduce(
      (n, line) => Math.max(n, Bun.stringWidth(line)),
      0,
    )
    if (
      !width ||
      width > 4096 ||
      lines.length > 4096 ||
      width * lines.length > 500000
    )
      throw Error('Diagram exceeds the viewer limit.')
    return { kind: 'mermaid', art, width, height: lines.length }
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : 'Unable to draw diagram.'
    return {
      kind: 'failure',
      source,
      diagnostic: `${wave ? 'WaveDrom' : 'Mermaid'} — ${detail}`,
      contribute:
        !(error instanceof SyntaxError) &&
        /^(Unsupported|No clear path|No room|Too many|Grid too large|Block limit|Waveform too|Block source too|Diagram exceeds|Mermaid source exceeds)/.test(
          detail,
        ),
    }
  }
}

export function markdownBlocks(source: string, theme: ThemeTokens) {
  const blocks: (
    | { offset: number; text: StyledText }
    | { offset: number; diagram: Diagram }
  )[] = []
  let start = 0
  function flush(end: number) {
    const part = source.slice(start, end).trim()
    if (part) blocks.push({ offset: start, text: renderMarkdown(part, theme) })
  }
  if (/(?:`{3,}|~{3,})\s*(?:wavedrom|mermaid)/i.test(source)) {
    source = source.replace(/\r\n?/g, '\n')
    let offset = 0
    for (const token of lexer(source) as MarkedToken[]) {
      if (token.type === 'code') {
        const lang = token.lang?.trim().toLowerCase()
        if (lang === 'wavedrom' || lang === 'mermaid') {
          flush(offset)
          blocks.push({
            offset,
            diagram: renderMarkdownDiagram(token.text, lang),
          })
          start = offset + token.raw.length
        }
      }
      offset += token.raw.length
    }
  }
  flush(source.length)
  return blocks
}

// Use block tokens so fenced examples and nested lists cannot create TOC entries.
export function documentSections(source: string) {
  const entries: MarkdownSection[] = []
  let title = ''
  let level = 0
  let body = ''
  function finish() {
    const content = body.trim()
    if (level || content)
      entries.push({
        id: `heading-${entries.length}`,
        title,
        level,
        content,
        revision: '',
      })
    body = ''
  }
  for (const token of lexer(source) as MarkedToken[]) {
    if (token.type === 'heading') {
      finish()
      title = token.text
      level = token.depth
    } else if (
      token.type !== 'html' ||
      !/^<!--\s*section:\s*[^\n]+-->$/.test(token.raw.trim())
    ) {
      body += token.raw
    }
  }
  finish()
  return entries
}

// Keep a single text buffer per document or section, including nested blocks.
export function renderMarkdown(source: string, theme: ThemeTokens) {
  const chunks: TextChunk[] = []
  const accent = RGBA.fromHex(theme.chart2)
  const heading = RGBA.fromHex(theme.primary)
  function write(text: string, attributes = 0, fg?: RGBA) {
    if (text) chunks.push({ __isChunk: true, text, attributes, fg })
  }
  function newline() {
    if (chunks.length && !chunks.at(-1)?.text.endsWith('\n')) write('\n')
  }
  function visit(tokens: Token[], attributes = 0, fg?: RGBA, depth = 0) {
    // The built-in lexer runs without custom token extensions.
    for (const t of tokens as MarkedToken[]) {
      switch (t.type) {
        case 'heading':
        case 'paragraph':
        case 'blockquote':
          newline()
          if (t.type === 'blockquote') write('│ ')
          visit(
            t.tokens,
            attributes | (t.type === 'heading' ? A.BOLD : 0),
            t.type === 'heading' ? heading : fg,
            depth,
          )
          newline()
          break
        case 'space':
          newline()
          if (chunks.length && t.raw.includes('\n\n')) write('\n')
          break
        case 'br':
          write('\n')
          break
        case 'strong':
        case 'em':
        case 'del':
        case 'link': {
          const style = {
            strong: A.BOLD,
            em: A.ITALIC,
            del: A.STRIKETHROUGH,
            link: A.UNDERLINE,
          }[t.type]
          visit(t.tokens, attributes | style, fg, depth)
          if (t.type === 'link' && t.href !== t.text) write(` (${t.href})`)
          break
        }
        case 'code':
          newline()
          write(t.text, attributes, accent)
          newline()
          break
        case 'codespan':
          write(t.text, attributes, accent)
          break
        case 'list': {
          const list = t
          newline()
          for (const [index, item] of list.items.entries()) {
            write(
              '  '.repeat(depth) +
                (list.ordered ? `${Number(list.start) + index}. ` : '• '),
            )
            visit(item.tokens, attributes, fg, depth + 1)
            newline()
          }
          break
        }
        case 'table': {
          const table = t
          newline()
          for (const row of [table.header, ...table.rows]) {
            for (const [index, cell] of row.entries()) {
              if (index) write(' │ ')
              visit(cell.tokens, cell.header ? A.BOLD : attributes, fg, depth)
            }
            newline()
          }
          break
        }
        default:
          if ('tokens' in t && t.tokens) visit(t.tokens, attributes, fg, depth)
          else write(t.raw, attributes, fg)
      }
    }
  }
  visit(lexer(source))
  while (chunks.at(-1)?.text === '\n') chunks.pop()
  return new StyledText(chunks)
}
