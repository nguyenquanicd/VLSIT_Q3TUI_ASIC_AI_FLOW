import { StyledText, type TextChunk } from '@opentui/core'
import { useMemo } from 'react'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import { type MessageTable, textChunk } from '../lib/message-markdown'

const graphemes = new Intl.Segmenter()
const gap = '  '
type Line = { chunks: TextChunk[]; width: number }
type Cell = ReturnType<typeof measure>

function measure(chunks: TextChunk[]) {
  const text = chunks.map((chunk) => chunk.text).join('')
  const width = text
    .split('\n')
    .reduce((max, line) => Math.max(max, Bun.stringWidth(line)), 0)
  return { chunks, text, width }
}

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
    breakAt = 0,
    breakWidth = 0
  for (const { segment, index } of graphemes.segment(cell.text)) {
    if (segment === '\n') {
      line(index, index + 1)
      width = 0
      breakAt = start
      continue
    }
    const cells = Bun.stringWidth(segment)
    if (width + cells > max && index > start) {
      if (breakAt > start && width - breakWidth + cells <= max) {
        line(breakAt, breakAt)
        width -= breakWidth
      } else {
        line(index, index)
        width = 0
      }
      breakAt = start
    }
    width += cells
    if (segment === ' ') {
      breakAt = index + segment.length
      breakWidth = width
    }
  }
  line(cell.text.length, cell.text.length)
  return lines
}

function columnWidths(intrinsic: number[], available: number) {
  // Give each column its natural width up to a shared cap, distributing
  // leftover cells in display order. Recompute only when content or width changes.
  if (intrinsic.reduce((total, n) => total + n, 0) <= available)
    return intrinsic
  let low = 0,
    high = available + 1
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    const total = intrinsic.reduce((sum, n) => sum + Math.min(mid, n), 0)
    if (total <= available) low = mid
    else high = mid
  }
  const widths = intrinsic.map((n) => Math.min(low, n))
  let extra = available - widths.reduce((sum, n) => sum + n, 0)
  return intrinsic.map((n) => {
    if (n <= low) return n
    return extra-- > 0 ? low + 1 : low
  })
}

function layout(table: MessageTable, cells: Cell[][], width: number) {
  const output: TextChunk[] = []
  const columns = table.align.length
  if (!columns) return new StyledText(output)
  const available =
    width - Bun.stringWidth(table.prefix) - (columns - 1) * gap.length
  function startLine() {
    if (output.length) output.push(textChunk('\n'))
    if (table.prefix) output.push(textChunk(table.prefix))
  }
  if (available < columns * 2) {
    // When even two cells per column don't fit, keep all data in order as
    // labeled fields. The text renderable can wrap these on its own.
    const [header, ...rows] = cells
    for (const [index, row] of (rows.length ? rows : cells).entries()) {
      if (index) startLine()
      for (const [column, cell] of row.entries()) {
        startLine()
        if (rows.length)
          output.push(...(header?.[column]?.chunks ?? []), textChunk(': '))
        output.push(...cell.chunks)
      }
    }
    return new StyledText(output)
  }
  const natural = Array.from({ length: columns }, () => 2)
  for (const row of cells)
    for (const [i, cell] of row.entries())
      natural[i] = Math.max(natural[i] ?? 2, cell.width)
  const widths = columnWidths(natural, available)
  for (const [rowIndex, row] of cells.entries()) {
    const wrapped = widths.map((n, i) => wrap(row[i] ?? measure([]), n))
    const height = wrapped.reduce(
      (max, lines) => Math.max(max, lines.length),
      0,
    )
    for (let y = 0; y < height; y++) {
      startLine()
      for (const [i, lines] of wrapped.entries()) {
        if (i) output.push(textChunk(gap))
        const line = lines[y]
        const free = Math.max(0, (widths[i] ?? 0) - (line?.width ?? 0))
        const left =
          table.align[i] === 'right'
            ? free
            : table.align[i] === 'center'
              ? Math.floor(free / 2)
              : 0
        if (left) output.push(textChunk(' '.repeat(left)))
        if (line) output.push(...line.chunks)
        if (i !== columns - 1 && free > left)
          output.push(textChunk(' '.repeat(free - left)))
      }
    }
    if (rowIndex === 0) {
      startLine()
      output.push(textChunk(widths.map((n) => '─'.repeat(n)).join(gap)))
    }
  }
  return new StyledText(output)
}

export function AssistantTable({ table }: { table: MessageTable }) {
  const { ref, width, onSizeChange, renderBefore } = useBoxSize()
  const cells = useMemo(
    () => table.rows.map((row) => row.map(measure)),
    [table],
  )
  const content = useMemo(
    () => (width ? layout(table, cells, width) : undefined),
    [table, cells, width],
  )
  return (
    <box
      ref={ref}
      width="100%"
      flexShrink={0}
      onSizeChange={onSizeChange}
      renderBefore={renderBefore}
    >
      {content && <text selectable content={content} />}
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
