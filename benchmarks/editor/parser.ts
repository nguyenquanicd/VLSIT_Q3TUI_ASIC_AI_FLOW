import { join } from 'node:path'
import { Language, Parser, Query, type Tree } from 'web-tree-sitter'

const [kind = 'markdown'] = process.argv.slice(2)
const n = Number(process.argv[3] ?? (kind === 'markdown_inline' ? 24 : 1000)),
  yaml = kind === 'yaml'
if (kind === 'markdown_inline' && n > 24)
  throw Error('Use bounded inline fragments')
const path = yaml
  ? process.env.YAML_PACKAGE!
  : join(import.meta.dir, '../../node_modules/@opentui/core/assets', kind)
const start = performance.now()
await Parser.init()
const lang = await Language.load(
  await Bun.file(join(path, `tree-sitter-${kind}.wasm`)).bytes(),
)
const query = new Query(
  lang,
  await Bun.file(join(path, yaml ? 'queries' : '', 'highlights.scm')).text(),
)
const parser = new Parser()
parser.setLanguage(lang)
const init = performance.now() - start
const rows = Array.from({ length: n }, (_, i) => {
  const id = String(i).padStart(6, '0')
  if (yaml)
    return i % 8 === 0
      ? `note_${id}: |`
      : i % 8 === 1
        ? '  first line'
        : i % 8 === 2
          ? '  second line'
          : `step_${id}: { gate: manual, retries: 2 }`
  if (kind === 'markdown_inline')
    return `**step_${id}** with \`rtl\` [file](a.md)`
  return [
    '## Step ' + id,
    '',
    '**Check** `rtl` [file](a.md)',
    '',
    '~~~yaml',
    'gate: auto',
    '~~~',
    '',
  ][i % 8]!
})
const source = rows.join('\n')
function timed<T>(fn: () => T): [T, number] {
  const t = performance.now(),
    result = fn()
  return [result, performance.now() - t]
}
function visible(tree: Tree, row: number) {
  return query
    .captures(tree.rootNode, {
      startPosition: { row: Math.max(0, row - 12), column: 0 },
      endPosition: { row: row + 12, column: 0 },
    })
    .map((c) => [c.name, c.node.startIndex, c.node.endIndex])
}
if (kind === 'markdown_inline') {
  const blocks = Array.from({ length: 30 }, () => {
    const [tokens, ms] = timed(() => {
      const part = parser.parse(rows[0]!)!
      const hits = query.captures(part.rootNode).length
      part.delete()
      return hits
    })
    if (!tokens) throw Error('Missing inline captures')
    return ms
  })
  console.log(
    'inline fragment p50/p95',
    blocks.sort((a, b) => a - b)[14],
    blocks[28],
  )
} else {
  const before = yaml
    ? 'note: |\n  first\n  second\ngate: auto'
    : '~~~yaml\n## hidden\n~~~\n## visible'
  const offset = yaml ? 6 : 0
  const after = before.slice(0, offset) + before.slice(offset + 1)
  const old = parser.parse(before)!
  const original = JSON.stringify(visible(old, 0))
  old.edit({
    startIndex: offset,
    oldEndIndex: offset + 1,
    newEndIndex: offset,
    startPosition: { row: 0, column: offset },
    oldEndPosition: { row: 0, column: offset + 1 },
    newEndPosition: { row: 0, column: offset },
  })
  const changed = parser.parse(after, old)!,
    reference = parser.parse(after)!
  const actual = JSON.stringify(visible(changed, 0))
  if (
    actual === original ||
    actual !== JSON.stringify(visible(reference, 0)) ||
    changed.rootNode.toString() !== reference.rootNode.toString()
  )
    throw Error('Multiline mismatch')
  old.delete()
  changed.delete()
  reference.delete()
}
const [tree, full] = timed(() => parser.parse(source)!)
const [count, all] = timed(() => query.captures(tree.rootNode).length)
if (!count) throw Error('Empty query')
const samples = []
for (const ratio of [0, 0.5, 0.96]) {
  const row = Math.floor((n * ratio) / 8) * 8 + (yaml ? 3 : 0)
  const column = yaml ? 5 : kind === 'markdown' ? 4 : 3
  const offset =
    rows.slice(0, row).reduce((s, l) => s + l.length + 1, 0) + column
  const text = source.slice(0, offset) + 'x' + source.slice(offset)
  const [fresh, parse] = timed(() => parser.parse(text)!)
  const expected = JSON.stringify(visible(fresh, row))
  if (expected === '[]') throw Error('No visible tokens')
  const edits = [],
    queries = []
  for (let i = 0; i < 7; i++) {
    const prev = tree.copy()
    const [next, edit] = timed(() => {
      prev.edit({
        startIndex: offset,
        oldEndIndex: offset,
        newEndIndex: offset + 1,
        startPosition: { row, column },
        oldEndPosition: { row, column },
        newEndPosition: { row, column: column + 1 },
      })
      return parser.parse(text, prev)!
    })
    const [got, ms] = timed(() => visible(next, row))
    if (JSON.stringify(got) !== expected) throw Error('Capture mismatch')
    if (i) {
      edits.push(edit)
      queries.push(ms)
    }
    next.delete()
    prev.delete()
  }
  fresh.delete()
  const median = (a: number[]) => +a.sort((x, y) => x - y)[3]!.toFixed(3)
  samples.push([row, +parse.toFixed(2), median(edits), median(queries)])
}
console.log(
  JSON.stringify({
    kind,
    n,
    init: Math.round(init),
    full: Math.round(full),
    count,
    all: Math.round(all),
    samples,
  }),
)
tree.delete()
query.delete()
parser.delete()
