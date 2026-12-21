import type { DefinitionKind } from '../../../../api/workflow'
import { sequenceField } from './definition-completions'

export function editorIndentation(
  kind: DefinitionKind,
  line: string,
  frontmatter?: string,
) {
  const indent = line.match(/^ */)?.[0] ?? ''
  const value = line
    .slice(indent.length)
    .replace(/\s+#.*$/, '')
    .trimEnd()
  if (!frontmatter || value.startsWith('#')) return indent
  if (/^(?:- +)?[\w.-]+:$/.test(value)) {
    const nested = indent + (value.startsWith('- ') ? '    ' : '  ')
    return nested + (sequenceField(kind, frontmatter) ? '- ' : '')
  }
  if (value.startsWith('- ')) return `${indent}- `
  return indent
}
