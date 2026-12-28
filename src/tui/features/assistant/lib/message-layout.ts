import { type RGBA, StyledText, type TextChunk } from '@opentui/core'
import { type MessagePosition, textChunk } from './message-markdown'

const graphemes = new Intl.Segmenter()

/** Leave room for the content even if a reply nests past the viewport. */
export function fitPosition(position: MessagePosition, width: number) {
  // All generated prefix glyphs are one cell wide.
  const cap = Math.max(0, width - 2)
  return {
    first: cap ? position.first.slice(-cap) : '',
    rest: cap ? position.rest.slice(-cap) : '',
  }
}

/** Keep each continuation at the same inset and preserve style/link runs. */
export function layoutMessageText(
  content: StyledText,
  position: MessagePosition,
  width: number,
  prefixColor: RGBA,
  literal = false,
) {
  if (!width) return content
  const positioned = Boolean(position.first || position.rest)
  const tinted = content.chunks.some((chunk) => chunk.bg)
  if (!positioned && !tinted && !literal) return content
  const { first, rest } = fitPosition(position, width)
  const limit = Math.max(1, width - rest.length)
  const source = content.chunks.map((chunk) => chunk.text).join('')
  if (!source) return content
  // Preserve native selection (including source newlines) unless the line
  // needs reflow. Native word wrapping may split a Tcl option at its hyphen.
  if (
    !positioned &&
    !tinted &&
    source
      .split('\n')
      .every((line) => Bun.stringWidth(line.replaceAll('\t', '    ')) <= limit)
  )
    return content
  const result: TextChunk[] = []
  let from = 0
  let run = 0
  let runStart = 0
  let lineStart = true
  function line(end: number, next: number, cells: number) {
    if (!lineStart) result.push(textChunk('\n'))
    const prefix = lineStart ? first : rest
    lineStart = false
    if (prefix) result.push(textChunk(prefix, 0, prefixColor))
    let bg: RGBA | undefined
    for (let chunk = content.chunks[run]; chunk; chunk = content.chunks[run]) {
      if (runStart >= end) break
      const runEnd = runStart + chunk.text.length
      const text = chunk.text.slice(
        Math.max(0, from - runStart),
        end - runStart,
      )
      if (text) {
        result.push({ ...chunk, text })
        bg = chunk.bg
      }
      if (runEnd > end) break
      run++
      runStart = runEnd
    }
    if (bg && cells < limit)
      result.push({ ...textChunk(' '.repeat(limit - cells)), bg })
    from = next
  }

  let cells = 0
  let wordEnd = 0
  let wordCells = 0
  let afterWord = 0
  let afterWordCells = 0
  let trailingSpace = -1
  for (const { index, segment } of graphemes.segment(source)) {
    if (segment === '\n' || segment === '\r\n') {
      line(
        trailingSpace < 0 ? index : trailingSpace,
        index + segment.length,
        cells,
      )
      cells = 0
      wordEnd = from
      trailingSpace = -1
      continue
    }
    const size = segment === '\t' ? 4 : Bun.stringWidth(segment)
    if (cells + size > limit && index > from) {
      if (!literal && segment === ' ') {
        // Keep a potential break, but let a manual newline end the line
        // instead of adding a wrapped empty row just for trailing spaces.
        if (trailingSpace < 0) trailingSpace = index
        wordEnd = trailingSpace
        wordCells = cells
        afterWord = index + 1
        afterWordCells = cells
        continue
      }
      if (wordEnd > from && cells - afterWordCells + size <= limit) {
        line(wordEnd, afterWord, wordCells)
        cells -= afterWordCells
      } else {
        line(index, index, cells)
        cells = 0
      }
      wordEnd = from
    }
    trailingSpace = -1
    if (segment === ' ') {
      wordEnd = literal ? index + 1 : index
      wordCells = literal ? cells + size : cells
      afterWord = index + 1
      afterWordCells = cells + size
    }
    cells += size
  }
  line(trailingSpace < 0 ? source.length : trailingSpace, source.length, cells)
  return new StyledText(result)
}
