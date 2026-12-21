import { createHash } from 'node:crypto'
import { diagramKind, render } from 'grok-mermaid'
import { lexer, type MarkedToken } from 'marked'
import type {
  ArtifactFile,
  MarkdownSection,
  OutputView,
} from '../../api/artifacts'
import { ApiError } from '../../api/error'
import type { ReviewItem } from '../../api/review'
import type { ParameterValue, ResolvedArtifact } from '../../api/workflow'
import { jsonFile, select } from './checks'

type Item = Omit<ReviewItem, 'result'>
type Reader = (path: string) => Buffer
function invalid(path: string, reason: string): never {
  throw new ApiError('VALIDATION_ERROR', `${path}: ${reason}`)
}
function revision(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
          return item
        return Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      }),
    )
    .digest('hex')
}

function diagram(path: string, index: number, lang: string, source: string) {
  const error = (reason: string) =>
    invalid(path, `${lang} block ${index}: ${reason}`)
  if (lang === 'wavedrom') {
    let data: unknown
    try {
      data = Bun.JSON5.parse(source)
    } catch {
      return error('Invalid WaveDrom JSON5.')
    }
    if (
      !data ||
      typeof data !== 'object' ||
      !['signal', 'reg', 'assign'].some(
        (k) => Object.hasOwn(data, k) && Array.isArray(Reflect.get(data, k)),
      )
    )
      error('Expected a signal, reg or assign array.')
  } else {
    // Layout warnings (for example unroutable edges) do not invalidate syntax.
    if (!diagramKind(source)) {
      if (
        !/^\s*(?:%%|---|(?:block|architecture|packet|kanban|mindmap|timeline|journey|gantt|pie|gitGraph|quadrantChart|requirementDiagram|C4\w+|sankey|xychart|zenuml|radar|treemap|venn|ishikawa)\b)/i.test(
          source,
        )
      )
        error('Invalid Mermaid diagram header.')
      return
    }
    let warnings: readonly string[]
    try {
      warnings = render(source)?.warnings ?? []
    } catch (cause) {
      if (cause instanceof SyntaxError) error('Invalid Mermaid statement.')
      return
    }
    if (
      warnings.some((w) =>
        /link has no target|missing its closing|syntax error/i.test(w),
      )
    )
      error('Invalid Mermaid statement.')
  }
}

function markdown(file: ArtifactFile, read: Reader) {
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(read(file.path))
  } catch {
    return invalid(file.path, 'Cannot read Markdown.')
  }
  const tokens = lexer(source) as MarkedToken[]
  let block = 0
  for (const token of tokens) {
    if (token.type !== 'code') continue
    const lang = token.lang?.trim().toLowerCase().split(/\s+/)[0]
    if (lang === 'wavedrom' || lang === 'mermaid')
      diagram(file.path, ++block, lang, token.text)
  }
  return tokens
}

function sections(
  path: string,
  tokens: MarkedToken[],
  review: boolean,
  ids: Set<string>,
) {
  const entries: MarkdownSection[] = []
  let title = '',
    level = 0,
    id = '',
    body = '',
    pending = ''
  function finish() {
    const content = body.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
    if (!level && !content.trim()) return
    if (review && content.trim() && !id)
      invalid(
        path,
        level
          ? `Missing section marker for "${title}".`
          : 'Reviewed content precedes the first heading.',
      )
    const direct = content.trim() ? content : ''
    entries.push({
      id,
      title,
      level,
      content: direct,
      revision: revision([title, direct]),
    })
  }
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'heading') {
      finish()
      id = pending
      pending = ''
      title = token.text
      level = token.depth
      body = ''
      continue
    }
    if (token.type === 'html') {
      const marker = /^<!--\s*section:[ \t]*([^\n]*?)-->$/.exec(
        token.raw.trim(),
      )
      if (marker) {
        const name = marker[1]?.trim()
        const attached =
          tokens[index + 1]?.type === 'heading' && !/\n[ \t]*\n/.test(token.raw)
        if (!name || !attached || ids.has(name)) {
          if (review)
            invalid(
              path,
              !name
                ? 'Empty section marker.'
                : !attached
                  ? `Unattached section marker "${name}".`
                  : `Duplicate section marker "${name}".`,
            )
        } else {
          ids.add(name)
          pending = name
          continue
        }
      }
    }
    body += token.raw
  }
  finish()
  return entries
}

export function buildView(
  artifact: ResolvedArtifact,
  files: ArtifactFile[],
  read: Reader,
): { view: OutputView; items: Item[] } {
  const items: Item[] = []
  const spec = artifact.view
  const title = spec?.title ?? artifact.id
  const sorted = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )
  const ids = new Set<string>()
  function review(
    path: string,
    itemId: string,
    itemRevision: string,
    label: string,
  ) {
    items.push({
      artifactId: artifact.id,
      itemId,
      itemRevision,
      label,
      path,
      confirmedAt: null,
      tickets: [],
    })
  }
  if (spec?.kind === 'table') {
    const rows: {
      id: string
      revision: string
      values: Record<string, ParameterValue>
    }[] = []
    for (const file of sorted) {
      const selected = select(jsonFile(file, read), spec.rows)
      if (!Array.isArray(selected))
        invalid(file.path, `Expected a list at ${spec.rows}.`)
      for (const row of selected) {
        if (
          !row ||
          typeof row !== 'object' ||
          Array.isArray(row) ||
          !Object.hasOwn(row, spec.id)
        )
          invalid(file.path, `Missing row ID field "${spec.id}".`)
        const key = row[spec.id]
        if (
          (typeof key !== 'string' && typeof key !== 'number') ||
          !String(key).trim()
        )
          invalid(file.path, 'Invalid row ID.')
        const id = String(key)
        if (ids.has(id)) invalid(file.path, `Duplicate row ID "${id}".`)
        ids.add(id)
        const hash = revision(row)
        const values = Object.fromEntries(
          spec.columns
            .filter((k) => Object.hasOwn(row, k))
            .map((k) => [k, row[k]]),
        )
        rows.push({ id, revision: hash, values })
        if (spec.review) review(file.path, id, hash, id)
      }
    }
    return {
      view: {
        kind: 'table',
        title,
        columns: spec.columns,
        rows: { items: rows },
      },
      items,
    }
  }
  if (spec?.kind === 'sections') {
    const entries: MarkdownSection[] = []
    for (const file of sorted) {
      if (file.binary) invalid(file.path, 'Expected a Markdown file.')
      for (const entry of sections(
        file.path,
        markdown(file, read),
        !!spec.review,
        ids,
      )) {
        entries.push(entry)
        if (spec.review && entry.content)
          review(file.path, entry.id, entry.revision, entry.title)
      }
    }
    let index = 0
    for (const entry of entries) {
      if (entry.id) continue
      do {
        entry.id = `heading-${index++}`
      } while (ids.has(entry.id))
    }
    return {
      view: { kind: 'sections', title, sections: { items: entries } },
      items,
    }
  }
  for (const file of sorted)
    if (!file.binary && /\.(?:md|markdown)$/i.test(file.path))
      markdown(file, read)
  if (spec?.kind === 'files' || (!spec && sorted.length !== 1))
    return { view: { kind: 'files', title, files: { items: sorted } }, items }
  const file = sorted[0]
  if (!file || sorted.length !== 1)
    invalid(artifact.id, 'A document requires exactly one file.')
  return { view: { kind: 'document', title, file }, items }
}
