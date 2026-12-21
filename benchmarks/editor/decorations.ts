import { SyntaxStyle, type TextareaRenderable } from '@opentui/core'

// Fixed frontmatter boundary and ASCII columns for this edit trace.
export const boundary = 36
export function fixture(i: number) {
  const id = 'step_' + String(i).padStart(6, '0')
  if (i === 0 || i === boundary) return '---'
  if (i < boundary) return `${id}: { gate: manual, retries: 2, target: "rtl" }`
  return i % 2
    ? `## ${id} design notes`
    : `- **${id}** checks \`rtl\` and [report](output.md)`
}
export function painter(
  node: TextareaRenderable,
  owner: Parameters<typeof SyntaxStyle.create>[0],
) {
  const style = SyntaxStyle.create(owner)
  const key = style.registerStyle('key', { fg: '#ff6688' })
  const value = style.registerStyle('value', { fg: '#33ddaa' })
  node.syntaxStyle = style
  let top = -1
  const size = node.editBuffer.getLineCount()
  function paint(row: number) {
    const text = node.editBuffer.getTextRangeByCoords(row, 0, row + 1, 0)
    node.clearLineHighlights(row)
    const tokens =
      row <= boundary
        ? /---|[\w-]+(?=:)|"[^"]*"|\d+|manual/g
        : /^#+|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)/g
    for (const match of text.matchAll(tokens)) {
      const start = match.index,
        end = start + match[0].length
      node.addHighlight(row, {
        start,
        end,
        styleId: text[end] === ':' || match[0].startsWith('#') ? key : value,
      })
    }
  }
  return {
    style,
    update(dirty: boolean) {
      const next = node.scrollY
      if (top !== next) {
        for (let i = top; top >= 0 && i < top + node.height; i++)
          if (i < next || i >= next + node.height) node.clearLineHighlights(i)
        for (let i = next; i < Math.min(next + node.height, size); i++)
          if (top < 0 || i < top || i >= top + node.height) paint(i)
        top = next
      }
      if (dirty) paint(node.logicalCursor.row)
    },
  }
}
