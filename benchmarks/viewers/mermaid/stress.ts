import { renderBlock } from '../../../src/tui/features/execution/utils/block'

type Edge = [number, number]
const retry = !Bun.argv.includes('--no-retry')
const crossings = !Bun.argv.includes('--no-crossings')
const id = (i: number) => 'N' + String(i).padStart(3, '0')
function source(n: number, cols: number, edges: Edge[]) {
  return [
    'block',
    'columns ' + cols,
    Array.from({ length: n }, (_, i) => id(i)).join(' '),
    ...edges.map(([a, b]) => id(a) + ' --> ' + id(b)),
  ].join('\n')
}

// Follow each line from its source junction to its actual arrowhead.
// Locate the border around each centered ID independently of routing.
function verify(art: string, n: number, edges: Edge[]) {
  const rows = art.split('\n')
  const stride = Math.max(...rows.map((s) => s.length)) + 2
  const cells = rows.map((s) => s.padEnd(stride)).join('')
  const dirs = [1, stride, -1, -stride]
  const ports = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    const x = cells.indexOf(id(i))
    if (x < 0) throw Error('missing ' + id(i))
    let left = x - 1,
      right = x + 4
    while (cells[left] === ' ') left--
    while (cells[right] === ' ') right++
    let top = left,
      bottom = left
    while (top >= 0 && cells[top] !== '┌') top -= stride
    while (bottom < cells.length && cells[bottom] !== '└') bottom += stride
    if (
      top < 0 ||
      bottom >= cells.length ||
      cells[top + right - left] !== '┐' ||
      cells[bottom + right - left] !== '┘'
    )
      throw Error('broken border')
    for (let j = 1; j < right - left; j++) {
      ports.set(top + j, i)
      ports.set(bottom + j, i)
    }
    for (let p = top + stride; p < bottom; p += stride) {
      ports.set(p, i)
      ports.set(p + right - left, i)
    }
  }
  const expected = new Set(edges.map((e) => e.join(':')))
  const passes = new Map<number, number>()
  const bends: Record<string, number[]> = {
    '─': [0, 2],
    '│': [1, 3],
    '┌': [0, 1],
    '┐': [1, 2],
    '┘': [2, 3],
    '└': [0, 3],
  }
  for (const [start, a] of ports) {
    let dir = '├┬┤┴'.indexOf(cells[start]!)
    if (dir < 0) continue
    let p = start
    for (let step = 0; step < cells.length; step++) {
      p += dirs[dir]!
      const glyph = cells[p]!
      if (glyph === '╪') {
        const axis = 1 << (dir % 2)
        const seen = passes.get(p) ?? 0
        if (seen & axis) throw Error('shared segment')
        passes.set(p, seen | axis)
        continue
      }
      if (glyph === '▶▼◀▲'[dir]) {
        if (!expected.delete(a + ':' + ports.get(p)))
          throw Error('unexpected destination')
        break
      }
      const pair = bends[glyph]
      const back = (dir + 2) % 4
      if (!pair?.includes(back)) throw Error('broken line')
      dir = pair[0] === back ? pair[1]! : pair[0]!
    }
  }
  if (
    passes.size !== (art.match(/╪/g)?.length ?? 0) ||
    [...passes.values()].some((mask) => mask !== 3)
  )
    throw Error('incomplete crossing')
  if (
    expected.size ||
    (art.match(/[▶▼◀▲]/g)?.length !== edges.length && edges.length > 0)
  )
    throw Error('missing edge')
}
function probe(n: number, cols: number, edges: Edge[]) {
  const input = source(n, cols, edges)
  const start = performance.now()
  let art: string
  try {
    art = renderBlock(input, crossings, retry)
  } catch (e) {
    if (!(e instanceof Error)) throw e
    return { error: e.message, ms: performance.now() - start, art: '' }
  }
  const ms = performance.now() - start
  verify(art, n, edges)
  return { error: '', ms, art }
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
function mesh(n: number, cols: number) {
  const edges: Edge[] = []
  for (const i of range(n)) {
    if ((i + 1) % cols && i + 1 < n) edges.push([i, i + 1])
    if (i + cols < n) edges.push([i, i + cols])
  }
  return edges
}
function measure(name: string, n: number, cols: number, edges: Edge[]) {
  const r = probe(n, cols, edges)
  if (r.error) {
    console.log(name, n, edges.length, r.error)
    return
  }
  const times = range(21)
    .map(() => probe(n, cols, edges).ms)
    .sort((a, b) => a - b)
  console.log(
    name,
    n,
    edges.length,
    'p50/p95 ms',
    times[10]!.toFixed(3),
    times[19]!.toFixed(3),
  )
}
const crossingCase: Edge[] = [
  [0, 3],
  [0, 1],
  [1, 2],
  [2, 3],
]
measure('crossing', 4, 2, crossingCase)
if (crossings && Bun.argv.includes('--preview'))
  console.log(probe(4, 2, crossingCase).art)
for (const n of [64, 256, 512, 513]) measure('grid', n, 16, [])
for (const n of [64, 256, 512])
  measure(
    'chain',
    n,
    1,
    range(n - 1).map((i) => [i, i + 1]),
  )
for (const n of [8, 16, 17]) measure('mesh', n * n, n, mesh(n * n, n))
for (const k of [512, 513])
  measure('mesh limit', 289, 17, mesh(289, 17).slice(0, k))
const fan: Edge[] = [
  [4, 1],
  [4, 5],
  [4, 7],
  [4, 3],
  [4, 0],
  [4, 2],
  [4, 6],
  [4, 8],
]
for (const k of [4, 5, 6, 7, 8]) measure('fan', 9, 3, fan.slice(0, k))
if (Bun.argv.includes('--preview')) console.log(probe(9, 3, fan).art)
for (const n of [2, 3, 4, 5, 8]) {
  const reverse: Edge[] = range(n).map((i) => [i, 2 * n - 1 - i])
  measure('reverse', 2 * n, n, reverse)
}

let seed = 1234567
function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const j = seed % (i + 1)
    const v = a[i]!
    a[i] = a[j]!
    a[j] = v
  }
  return a
}
const pairs = (n: number) =>
  range(n).flatMap((i) => range(i).map((j): Edge => [j, i]))
for (const [n, cols] of [
  [3, 3],
  [4, 2],
] as const) {
  const pool = pairs(n)
  const totals = range(pool.length + 1).fill(0)
  const successes = totals.slice()
  function enumerate(prefix: Edge[], remaining: Edge[]) {
    for (const edge of remaining) {
      const next = [...prefix, edge]
      const k = next.length
      totals[k] = totals[k]! + 1
      if (!probe(n, cols, next).error) successes[k] = successes[k]! + 1
      enumerate(
        next,
        remaining.filter((other) => other !== edge),
      )
    }
  }
  enumerate([], pool)
  console.log(
    'all forward orders',
    n,
    totals.slice(1).map((v, i) => successes[i + 1] + '/' + v),
  )
}
let example = false
for (const [n, cols] of [
  [4, 2],
  [9, 3],
  [16, 4],
] as const) {
  const levels = [2, 3, 4, 5, 6, 8, 10, 12, 16].filter((k) => k <= n * 1.5)
  const counts = levels.map(() => 0)
  const times = levels.map((): number[] => [])
  const crossed: number[] = []
  const pool = pairs(n)
  for (let sample = 0; sample < 100; sample++) {
    const degree = range(n).fill(0)
    const edges: Edge[] = []
    for (const [a, b] of shuffle([...pool])) {
      if (degree[a]! >= 3 || degree[b]! >= 3) continue
      degree[a] = degree[a]! + 1
      degree[b] = degree[b]! + 1
      edges.push([a, b])
    }
    if (edges.length < levels.at(-1)!) {
      sample--
      continue
    }
    for (const [i, k] of levels.entries()) {
      const prefix = edges.slice(0, k)
      const r = probe(n, cols, prefix)
      times[i]!.push(r.ms)
      if (r.art.includes('╪')) crossed.push(r.ms)
      if (!r.error) counts[i] = counts[i]! + 1
      else {
        if (!r.error.startsWith('No clear path between blocks:')) throw Error(r.error)
        if (!example && Bun.argv.includes('--preview')) {
          const flipped = probe(n, cols, [...prefix].reverse())
          if (!flipped.error) {
            console.log(
              'Failed declaration order',
              prefix,
              'reverse succeeds\n' + flipped.art,
            )
            example = true
          }
        }
        // A longer prefix can trigger a different retry order and succeed.
      }
    }
  }
  console.log(
    n + ' nodes, edges:successes/100',
    levels.map((k, i) => k + ':' + counts[i]).join(' '),
  )
  for (const [i, list] of times.entries()) {
    list.sort((a, b) => a - b)
    if (levels[i]! >= 10)
      console.log(
        levels[i],
        'links, all attempts p50/p95 ms',
        list[49]!.toFixed(3),
        list[94]!.toFixed(3),
      )
  }
  if (crossed.length) {
    crossed.sort((a, b) => a - b)
    console.log(
      'crossed prefixes',
      crossed.length,
      'p50/p95 ms',
      ...[0.5, 0.95].map((p) =>
        crossed[Math.ceil(p * crossed.length) - 1]!.toFixed(3),
      ),
    )
  }
}
