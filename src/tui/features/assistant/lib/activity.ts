import type { AssistantOperation } from '../../../../api/assistant'

export type ReplyPart =
  | { kind: 'text'; offset: number; text: string }
  /** Rows in order. Each row holds one operation or a run of reads and searches. */
  | { kind: 'activity'; offset: number; rows: AssistantOperation[][] }

const exploring = (operation: AssistantOperation) =>
  operation.kind === 'read' || operation.kind === 'search'

/** A split inside a code fence would break both halves, so move past it. */
function fences(text: string) {
  const ranges: [number, number][] = []
  let open: { start: number; marker: string } | undefined
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
    const [line, marker = '', info = ''] = match
    if (!open) open = { start: match.index, marker }
    else if (marker.startsWith(open.marker) && !info.trim()) {
      ranges.push([open.start, match.index + line.length])
      open = undefined
    }
  }
  if (open) ranges.push([open.start, text.length])
  return ranges
}

/** Interleaves reply text and operations by their position in the text. */
export function replyParts(
  text: string,
  operations: readonly AssistantOperation[] = [],
): ReplyPart[] {
  const ranges = fences(text)
  const placed = operations
    .map((operation) => {
      // Activity can arrive before the text delta that precedes it.
      let offset = Math.min(operation.textOffset, text.length)
      for (const [start, end] of ranges)
        if (offset > start && offset < end) offset = end
      return { operation, offset }
    })
    .sort((a, b) => a.offset - b.offset)
  const parts: ReplyPart[] = []
  let start = 0
  let rows: AssistantOperation[][] | undefined
  function prose(end: number) {
    const value = text.slice(start, end)
    if (!value.trim()) return
    parts.push({ kind: 'text', offset: start, text: value })
    rows = undefined
  }
  for (const { operation, offset } of placed) {
    prose(offset)
    start = offset
    if (!rows) {
      rows = []
      parts.push({ kind: 'activity', offset, rows })
    }
    const last = rows.at(-1)
    if (last?.[0] && exploring(last[0]) && exploring(operation))
      last.push(operation)
    else rows.push([operation])
  }
  prose(text.length)
  return parts
}

export function groupLabel(operations: readonly AssistantOperation[]) {
  const reads = operations.filter((op) => op.kind === 'read').length
  const searches = operations.length - reads
  return [
    reads && `${reads} ${reads === 1 ? 'read' : 'reads'}`,
    searches && `${searches} ${searches === 1 ? 'search' : 'searches'}`,
  ]
    .filter(Boolean)
    .join(', ')
}

export function groupStatus(
  operations: readonly AssistantOperation[],
): AssistantOperation['status'] {
  const has = (status: AssistantOperation['status']) =>
    operations.some((op) => op.status === status)
  return has('running')
    ? 'running'
    : has('confirmation')
      ? 'confirmation'
      : has('failed')
        ? 'failed'
        : has('cancelled')
          ? 'cancelled'
          : 'completed'
}
