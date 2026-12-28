import { RGBA, StyledText, TextAttributes, type TextChunk } from '@opentui/core'
import { useMemo } from 'react'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import { type MessageTable, textChunk } from '../lib/message-markdown'

const graphemes = new Intl.Segmenter()
type Line = { chunks: TextChunk[]; width: number }
type Cell = ReturnType<typeof measure>

function measure(chunks: TextChunk[]) {
  let text = chunks.map((chunk) => chunk.text).join('')
  if (text.includes('\t')) {
    // Bun measures tabs as zero cells, but OpenTUI expands them at the screen
    // column. Treat each tab as one cell-local space before measuring or slicing.
    text = text.replaceAll('\t', ' ')
    chunks = chunks.map((chunk) =>
      chunk.text.includes('\t')
        ? { ...chunk, text: chunk.text.replaceAll('\t', ' ') }
        : chunk,
    )
  }
  const width = text
    .split('\n')
    .reduce((max, line) => Math.max(max, Bun.stringWidth(line)), 0)
  let min = 1
  // ASCII cannot contain a wide grapheme. Scan only cells that need Unicode
  // width measurement, and never allocate less than one whole cluster.
  if (/[^\n -~]/.test(text))
    for (const { segment } of graphemes.segment(text))
      min = Math.max(min, Bun.stringWidth(segment))
  return { chunks, text, width, min }
}

const emptyCell = measure([])

// Wrap by words where possible, otherwise by whole grapheme clusters. Slice
// the original styled runs only after finding the boundaries in combined text.
function wrap(cell: Cell, max: number): Line[] {
  if (cell.width <= max && !cell.text.includes('\n'))
    return [{ chunks: cell.chunks, width: cell.width }]
  const lines: Line[] = []
  let start = 0,
    runStart = 0,
    run = 0
  function line(end: number, next: number) {
    const chunks: TextChunk[] = []
    for (let chunk = cell.chunks[run]; chunk; chunk = cell.chunks[run]) {
      const runEnd = runStart + chunk.text.length
      if (runStart >= end) break
      const text = chunk.text.slice(
        Math.max(0, start - runStart),
        end - runStart,
      )
      if (text) chunks.push({ ...chunk, text })
      if (runEnd > end) break
      run++
      runStart = runEnd
    }
    lines.push({ chunks, width: Bun.stringWidth(cell.text.slice(start, end)) })
    start = next
  }
  let width = 0,
    breakEnd = 0,
    breakNext = 0,
    breakWidth = 0
  for (const { segment, index } of graphemes.segment(cell.text)) {
    if (segment === '\n') {
      line(index, index + 1)
      width = 0
      breakEnd = start
      continue
    }
    const cells = Bun.stringWidth(segment)
    if (width + cells > max && index > start) {
      if (segment === ' ') {
        line(index, index + segment.length)
        width = 0
        breakEnd = start
        continue
      }
      if (breakEnd > start && width - breakWidth + cells <= max) {
        line(breakEnd, breakNext)
        width -= breakWidth
      } else {
        line(index, index)
        width = 0
      }
      breakEnd = start
    }
    width += cells
    if (segment === ' ') {
      breakEnd = index
      breakNext = index + segment.length
      breakWidth = width
    }
  }
  if (!lines.length || start < cell.text.length || cell.text.endsWith('\n'))
    line(cell.text.length, cell.text.length)
  return lines
}

function columnWidths(natural: number[], minimum: number[], available: number) {
  const spare = available - natural.reduce((total, n) => total + n, 0)
  if (spare >= 0) {
    const each = Math.floor(spare / natural.length)
    return natural.map((n, i) => n + each + Number(i < spare % natural.length))
  }
  // Cap wider columns first, without sacrificing any column's widest cluster.
  const capped = (n: number, i: number, cap: number) =>
    Math.max(minimum[i] ?? 1, Math.min(cap, n))
  let low = 0,
    high = available + 1
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    const total = natural.reduce((sum, n, i) => sum + capped(n, i, mid), 0)
    if (total <= available) low = mid
    else high = mid
  }
  const widths = natural.map((n, i) => capped(n, i, low))
  let extra = available - widths.reduce((sum, n) => sum + n, 0)
  return widths.map((n, i) =>
    capped(natural[i] ?? n, i, low + 1) > n && extra-- > 0 ? n + 1 : n,
  )
}

function layout(
  table: MessageTable,
  cells: Cell[][],
  width: number,
  muted: RGBA,
) {
  const output: TextChunk[] = []
  const columns = table.align.length
  if (!columns || !cells.length) return new StyledText(output)
  const prefixWidth = Bun.stringWidth(table.prefix)
  const available = width - prefixWidth - columns - 1
  const minimum = Array.from({ length: columns }, () => 1)
  const natural = [...minimum]
  for (const row of cells)
    for (const [i, cell] of row.entries()) {
      minimum[i] = Math.max(minimum[i] ?? 1, cell.min)
      natural[i] = Math.max(natural[i] ?? 1, cell.width, cell.min)
    }
  const minTotal = minimum.reduce((sum, n) => sum + n, 0)
  const grid = available >= minTotal
  const widest = minimum.reduce((max, n) => Math.max(max, n), 1)
  const prefix = grid || width - prefixWidth >= widest ? table.prefix : ''
  const rule = (text: string) => textChunk(text, 0, muted)
  function startLine() {
    if (output.length) output.push(textChunk('\n'))
    if (prefix) output.push(rule(prefix))
  }
  function writeCell(chunks: TextChunk[], header: boolean) {
    for (const chunk of chunks)
      output.push(
        header
          ? {
              ...chunk,
              attributes: (chunk.attributes ?? 0) | TextAttributes.BOLD,
            }
          : chunk,
      )
  }
  if (!grid) {
    // A grid is impossible even without padding. Keep fields and their labels
    // in order, repeating the quote/indent prefix on wrapped lines if it fits.
    const [header, ...rows] = cells
    const fieldWidth = Math.max(1, width - Bun.stringWidth(prefix))
    for (const [index, row] of (rows.length ? rows : cells).entries()) {
      if (index) startLine()
      for (const [column, cell] of row.entries()) {
        const label = header?.[column]
        const field =
          rows.length && label?.text
            ? measure([...label.chunks, textChunk(': '), ...cell.chunks])
            : cell
        for (const line of wrap(field, fieldWidth)) {
          startLine()
          writeCell(line.chunks, !rows.length)
        }
      }
    }
    return new StyledText(output)
  }
  const naturalTotal = natural.reduce((sum, n) => sum + n, 0)
  const padding = Math.min(
    2,
    Math.max(0, Math.floor((available - naturalTotal) / columns)),
  )
  const padLeft = Number(padding > 0)
  const padRight = Number(padding > 1)
  const widths = columnWidths(natural, minimum, available - columns * padding)
  const segments = widths.map((n) => '─'.repeat(n + padding))
  function border(left: string, joint: string, right: string) {
    startLine()
    output.push(rule(`${left}${segments.join(joint)}${right}`))
  }
  const wall = rule('│')
  border('╭', '┬', '╮')
  for (const [rowIndex, row] of cells.entries()) {
    if (rowIndex) border('├', '┼', '┤')
    const wrapped = widths.map((n, i) => wrap(row[i] ?? emptyCell, n))
    const height = wrapped.reduce(
      (max, lines) => Math.max(max, lines.length),
      0,
    )
    for (let y = 0; y < height; y++) {
      startLine()
      output.push(wall)
      for (const [i, lines] of wrapped.entries()) {
        const line = lines[y]
        const free = Math.max(0, (widths[i] ?? 0) - (line?.width ?? 0))
        const left =
          table.align[i] === 'right'
            ? free
            : table.align[i] === 'center'
              ? Math.floor(free / 2)
              : 0
        if (padLeft + left) output.push(textChunk(' '.repeat(padLeft + left)))
        if (line) writeCell(line.chunks, rowIndex === 0)
        if (padRight + free - left)
          output.push(textChunk(' '.repeat(padRight + free - left)))
        output.push(wall)
      }
    }
  }
  border('╰', '┴', '╯')
  return new StyledText(output)
}

export function AssistantTable({ table }: { table: MessageTable }) {
  const { ref, width, onSizeChange, renderBefore } = useBoxSize()
  const { mutedForeground } = useTheme()
  const cells = useMemo(
    () => table.rows.map((row) => row.map(measure)),
    [table],
  )
  const content = useMemo(
    () =>
      width
        ? layout(table, cells, width, RGBA.fromHex(mutedForeground))
        : undefined,
    [table, cells, width, mutedForeground],
  )
  return (
    <box
      ref={ref}
      width="100%"
      flexShrink={0}
      onSizeChange={onSizeChange}
      renderBefore={renderBefore}
    >
      {/* The layout already wraps; native wrapping can add rows at the edge. */}
      {content && <text selectable wrapMode="none" content={content} />}
    </box>
  )
}

export function AssistantRule({ prefix }: { prefix: string }) {
  const { ref, width, onSizeChange, renderBefore } = useBoxSize()
  const theme = useTheme()
  const cells = Math.max(1, width - Bun.stringWidth(prefix))
  return (
    <box
      ref={ref}
      width="100%"
      flexShrink={0}
      onSizeChange={onSizeChange}
      renderBefore={renderBefore}
    >
      <text selectable fg={theme.mutedForeground}>
        {prefix + '─'.repeat(cells)}
      </text>
    </box>
  )
}
