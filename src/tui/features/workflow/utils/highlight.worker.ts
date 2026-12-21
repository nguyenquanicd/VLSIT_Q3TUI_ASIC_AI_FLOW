import { resolve } from 'node:path'
import { Language, Parser, type Point, Query, type Tree } from 'web-tree-sitter'
import runtime from 'web-tree-sitter/tree-sitter.wasm' with { type: 'file' }
import mdQuery from '../../../../../node_modules/@opentui/core/assets/markdown/highlights.scm' with {
  type: 'file',
}
import md from '../../../../../node_modules/@opentui/core/assets/markdown/tree-sitter-markdown.wasm' with {
  type: 'file',
}
import inlineQuery from '../../../../../node_modules/@opentui/core/assets/markdown_inline/highlights.scm' with {
  type: 'file',
}
import inline from '../../../../../node_modules/@opentui/core/assets/markdown_inline/tree-sitter-markdown_inline.wasm' with {
  type: 'file',
}

// Bun loads this module as a file asset, keeping parsing outside the UI thread.
export default import.meta.path
export type HighlightRequest = {
  version: number
  top: number
  height: number
  source?: string
  yaml: string
  query: string
}
export type Token = { row: number; start: number; end: number; scope: string }
type Grammar = { parser: Parser; query: Query; tree?: Tree; text: string }
async function grammar(wasm: string, scm: string): Promise<Grammar> {
  const lang = await Language.load(
    await Bun.file(resolve(import.meta.dir, wasm)).bytes(),
  )
  const parser = new Parser()
  parser.setLanguage(lang)
  const query = new Query(
    lang,
    await Bun.file(resolve(import.meta.dir, scm)).text(),
  )
  return { parser, query, text: '' }
}
async function setup(request: HighlightRequest) {
  await Parser.init({
    wasmBinary: await Bun.file(resolve(import.meta.dir, runtime)).bytes(),
  })
  return Promise.all([
    grammar(request.yaml, request.query),
    grammar(md, mdQuery),
    grammar(inline, inlineQuery),
  ])
}
function point(text: string, index: number): Point {
  const head = text.slice(0, index)
  return {
    row: head.split('\n').length - 1,
    column: index - head.lastIndexOf('\n') - 1,
  }
}
function update(g: Grammar, text: string) {
  const old = g.tree,
    was = g.text
  if (old && was === text) return
  if (old) {
    let start = 0,
      a = was.length,
      b = text.length
    while (start < a && start < b && was[start] === text[start]) start++
    while (a > start && b > start && was[a - 1] === text[b - 1]) {
      a--
      b--
    }
    old.edit({
      startIndex: start,
      oldEndIndex: a,
      newEndIndex: b,
      startPosition: point(was, start),
      oldEndPosition: point(was, a),
      newEndPosition: point(text, b),
    })
  }
  g.tree = g.parser.parse(text, old) ?? undefined
  g.text = text
  old?.delete()
}
let lines: string[] = [],
  body = 0
const cache = new Map<string, Token[]>()
function inlineTokens(g: Grammar, line: string) {
  const hit = cache.get(line)
  if (hit) return hit
  const tree = g.parser.parse(line)
  if (!tree) return []
  const tokens = g.query
    .captures(tree.rootNode)
    .filter(({ name }) => name !== 'spell' && name !== 'nospell')
    .map(({ node, name }) => ({
      row: 0,
      start: node.startIndex,
      end: node.endIndex,
      scope: name,
    }))
  tree.delete()
  if (cache.size >= 256) cache.clear()
  cache.set(line, tokens)
  return tokens
}
function highlight(
  [yaml, md, inline]: [Grammar, Grammar, Grammar],
  req: HighlightRequest,
) {
  if (req.source !== undefined) {
    lines = req.source.split('\n')
    const front = lines[0]?.trim() === '---'
    const end = front
      ? lines.findIndex((s, i) => i > 0 && s.trimEnd() === '---')
      : -1
    body = front ? (end < 0 ? lines.length : end + 1) : 0
    update(yaml, body ? lines.slice(0, body).join('\n') : '')
    update(md, lines.slice(body).join('\n'))
  }
  const result: Token[] = []
  const first = req.top,
    last = Math.min(lines.length, first + req.height)
  const raw = new Set<number>()
  for (const [g, offset, limit] of [
    [yaml, 0, body],
    [md, body, lines.length],
  ] as const) {
    if (!g.tree || first >= limit || last <= offset) continue
    const captures = g.query.captures(g.tree.rootNode, {
      startPosition: { row: Math.max(first - offset, 0), column: 0 },
      endPosition: { row: last - offset, column: 0 },
    })
    for (const { node, name } of captures) {
      if (name === 'spell' || name === 'nospell') continue
      const a = node.startPosition,
        b = node.endPosition
      for (
        let row = Math.max(first, a.row + offset);
        row <= Math.min(last - 1, b.row + offset);
        row++
      ) {
        const start = row === a.row + offset ? a.column : 0
        const end =
          row === b.row + offset ? b.column : (lines[row]?.length ?? 0)
        if (end > start) result.push({ row, start, end, scope: name })
        if (
          node.type === 'code_fence_content' ||
          node.type === 'fenced_code_block'
        )
          raw.add(row)
      }
    }
  }
  for (let row = Math.max(first, body); row < last; row++) {
    const line = lines[row] ?? ''
    if (raw.has(row) || line.length > 1024 || !/[\x60*_[~]/.test(line)) continue
    for (const token of inlineTokens(inline, line))
      result.push({ ...token, row })
  }
  return result.map((t) => {
    const line = lines[t.row] ?? ''
    if (!/[^\p{ASCII}]/u.test(line)) return t
    return {
      ...t,
      start: Bun.stringWidth(line.slice(0, t.start)),
      end: Bun.stringWidth(line.slice(0, t.end)),
    }
  })
}
let ready: ReturnType<typeof setup> | undefined
const worker = self as unknown as {
  onmessage: (e: MessageEvent<HighlightRequest>) => void
  postMessage: (v: unknown) => void
}
worker.onmessage = async ({ data }) => {
  if ('parseId' in data && 'text' in data && typeof data.text === 'string') {
    let value: unknown
    try {
      value = Bun.YAML.parse(data.text)
    } catch {
      value = undefined
    }
    worker.postMessage({ parseId: data.parseId, value })
    return
  }
  try {
    ready ??= setup(data)
    const tokens = highlight(await ready, data)
    worker.postMessage({ version: data.version, tokens, body })
  } catch (error) {
    worker.postMessage({ version: data.version, error: String(error) })
  }
}
