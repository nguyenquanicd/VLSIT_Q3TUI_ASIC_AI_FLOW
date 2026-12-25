/**
 * The patch tool asks as an edit of its paths, even when a hunk deletes or
 * moves a file. Those hunks are judged like the shell command doing the same.
 */

export interface PatchChange {
  path: string
  /** Set for a move. */
  to?: string
  kind: 'add' | 'update' | 'delete'
}

const heredoc = /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/

const boundary = (line: string) =>
  line === '*** End Patch' || /^\*\*\* (Add|Delete|Update) File: /.test(line)

/**
 * Follows the grammar of the SDK's patch parser, which is not exported: file
 * headers count only where a hunk can start and prefixed lines are content.
 * Undefined when the patch is not understood.
 */
export function patchChanges(patch: string): PatchChange[] | undefined {
  const source = patch.trim()
  const lines = (heredoc.exec(source)?.[3] ?? source)
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const end = lines.length - 1
  if (
    end < 1 ||
    lines[0]?.trim() !== '*** Begin Patch' ||
    lines[end]?.trim() !== '*** End Patch'
  )
    return
  const line = (at: number) => lines[at] ?? ''
  const changes: PatchChange[] = []
  let index = 1
  while (index < end) {
    const header = line(index).trim()
    if (index === 1 && /^\*\*\* Environment ID:\s*\S/.test(header)) {
      index++
      continue
    }
    const file = /^\*\*\* (Add|Delete|Update) File: ([\s\S]+)$/.exec(header)
    if (!file?.[1] || !file[2]) return
    const change: PatchChange = {
      kind: file[1].toLowerCase() as PatchChange['kind'],
      path: file[2].trim(),
    }
    changes.push(change)
    index++
    if (change.kind === 'add') {
      for (; index < end && !boundary(line(index).trim()); index++)
        if (!line(index).startsWith('+')) return
    } else if (change.kind === 'update') {
      while (line(index).trimEnd() === '*** End of File') index++
      const move = line(index).trimEnd()
      if (move === '*** Move to:' || move.startsWith('*** Move to: ')) {
        change.to = move.slice('*** Move to: '.length).trim()
        if (!change.to) return
        index++
      }
      for (; index < end && !boundary(line(index).trimEnd()); index++) {
        const text = line(index).trimEnd()
        if (
          text !== '' &&
          text !== '*** End of File' &&
          !/^@@( |$)/.test(text) &&
          !/^[ +-]/.test(line(index))
        )
          return
      }
    }
    // A delete hunk has no body, so anything but a header fails above.
  }
  return changes.length ? changes : undefined
}

export const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`
