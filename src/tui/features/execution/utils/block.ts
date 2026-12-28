type Group = { columns: number; items: Item[] }
type Item = { id: string; label: string; span: number; group?: Group }
type Edge = { from: string; to: string; arrow: boolean; label: string }
type Rect = { x: number; y: number; w: number; h: number }
type Layout = {
  w: number
  h: number
  children: { item: Item; box: Layout; x: number; y: number }[]
}
type BlockOptions = {
  openGroups?: boolean
  roomy?: boolean | 'wide'
  indexedLinks?: boolean
  outboardLinks?: ReadonlySet<number>
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error('Missing block layout data')
  return value
}

function parse(source: string) {
  check(source.length <= 65536, 'Block source too large')
  const lines = source.trim().split(/\r?\n/)
  check(
    /^block(?:-beta)?$/.test(lines.shift()?.trim() ?? ''),
    'Invalid block header',
  )
  const root: Group = { columns: 0, items: [] }
  const stack = [root]
  const edges: Edge[] = []
  const ids = new Set<string>()
  let count = 0
  for (const raw of lines) {
    let line = raw.trim()
    if (!line || line.startsWith('%%')) continue
    const group = required(stack.at(-1))
    if (line === 'end') {
      check(stack.length > 1, 'Unexpected end')
      stack.pop()
      continue
    }
    const columns = /^columns\s+(auto|[1-9]\d*)$/.exec(line)
    if (columns) {
      check(!group.items.length, 'Late column declaration')
      group.columns = columns[1] === 'auto' ? 0 : Number(columns[1])
      check(group.columns <= 128, 'Too many columns')
      continue
    }
    const link = /^(\w+)\s*(?:--\s*"([^"]*)"\s*)?(-->|---)\s*(\w+)$/.exec(line)
    if (link) {
      check(edges.length < 512, 'Too many links')
      edges.push({
        from: required(link[1]),
        to: required(link[4]),
        arrow: link[3] === '-->',
        label: link[2] ?? '',
      })
      continue
    }
    while (line) {
      const match =
        /^(?:(block):)?(\w+)(?:\[(?:"([^"]*)"|([^[\]"]+))\])?(?::([1-9]\d*))?(?:\s+|$)/.exec(
          line,
        )
      check(match, 'Unsupported block syntax')
      const [, nested, id, quoted, plain, size] = match
      const span = Number(size ?? 1)
      check(++count <= 512 && span <= 128 && id, 'Block limit exceeded')
      line = line.slice(match[0].length)
      const label = quoted ?? plain ?? id
      check(label.length <= 128 && !/\p{Cc}/u.test(label), 'Invalid label')
      if (id === 'space') {
        check(
          !nested && quoted === undefined && plain === undefined,
          'Invalid space',
        )
      } else {
        check(!ids.has(id), `Duplicate block ${id}`)
        ids.add(id)
      }
      const item: Item = { id, label, span }
      group.items.push(item)
      if (nested) {
        check(!line && stack.length < 10, 'Invalid nested block')
        item.group = { columns: 0, items: [] }
        stack.push(item.group)
      }
    }
  }
  check(stack.length === 1 && ids.size, 'Incomplete diagram')
  return { root, edges }
}

type Demand = { degree: number; parallel: number }
function layout(
  group: Group,
  demand: Map<string, Demand>,
  openGroups = false,
  roomy: BlockOptions['roomy'] = false,
): Layout {
  const gap = roomy === 'wide' ? 15 : roomy ? 8 : 5
  const rowGap = roomy ? 4 : 2
  const cols = group.columns || group.items.reduce((a, b) => a + b.span, 0)
  check(cols > 0 && cols <= 128, 'Invalid grid width')
  const widths = Array<number>(cols).fill(3)
  const heights: number[] = []
  let col = 0,
    row = 0
  const cells = group.items.map((item) => {
    check(item.span <= cols, 'Span exceeds columns')
    if (col + item.span > cols) {
      row++
      col = 0
    }
    const box: Layout = item.group
      ? layout(item.group, demand, openGroups, roomy)
      : { w: 0, h: 0, children: [] }
    const { degree, parallel } = demand.get(item.id) ?? {
      degree: 0,
      parallel: 0,
    }
    const slots = Math.max(parallel, Math.ceil(degree / 4), 1)
    const innerWidth = box.w
    box.w = Math.max(
      box.w + (item.group ? 4 : 0),
      Bun.stringWidth(item.label) + 4,
      2 * slots + 1,
    )
    if (openGroups && item.group) {
      box.w = Math.max(
        innerWidth + (roomy === 'wide' ? 18 : roomy ? 12 : 8),
        2 * Bun.stringWidth(item.label) + 10,
      )
      for (const child of box.children)
        child.x += Math.floor((box.w - innerWidth) / 2)
    }
    box.h += item.group ? (openGroups && roomy ? 6 : 4) : 3
    box.h = Math.max(box.h, 2 * slots + 1)
    heights[row] = Math.max(heights[row] ?? 1, item.id === 'space' ? 1 : box.h)
    const cell = { item, box, row, col }
    col += item.span
    return cell
  })
  const width = (start: number, n: number) =>
    widths.slice(start, start + n).reduce((x, y) => x + y, 0) + (n - 1) * gap
  for (const { item, box, col } of [...cells].sort(
    (a, b) => a.item.span - b.item.span,
  )) {
    if (item.id === 'space') continue
    const extra = Math.ceil((box.w - width(col, item.span)) / item.span)
    if (extra > 0)
      for (let i = col; i < col + item.span; i++)
        widths[i] = required(widths[i]) + extra
  }
  const children = cells
    .filter((c) => c.item.id !== 'space')
    .map(({ item, box, col, row }) => {
      const available = width(col, item.span)
      if (item.span > 1) box.w = available
      const y =
        heights.slice(0, row).reduce((a, b) => a + b + rowGap, 0) +
        Math.floor((required(heights[row]) - box.h) / 2)
      return {
        item,
        box,
        x:
          width(0, col) +
          gap +
          Math.floor(available / 2) -
          Math.floor(box.w / 2),
        y,
      }
    })
  return {
    w: width(0, cols),
    h: heights.reduce((a, b) => a + b + rowGap, -rowGap),
    children,
  }
}

export function renderBlock(
  source: string,
  allowCrossings = true,
  retry = true,
) {
  return drawBlock(source, allowCrossings, retry).art
}

export function layoutBlock(source: string, options?: BlockOptions) {
  const paths = new Map<string, number[]>()
  const { art, nodes, stride, offset, top } = drawBlock(
    source,
    true,
    true,
    paths,
    options,
  )
  for (const rect of nodes.values()) {
    rect.x -= offset
    rect.y -= top
  }
  const links = new Map<string, { x: number; y: number }[]>()
  for (const [key, path] of paths)
    links.set(
      key,
      path.map((p) => ({
        x: (p % stride) - offset,
        y: Math.floor(p / stride) - top,
      })),
    )
  return { art, nodes, links }
}

function drawBlock(
  source: string,
  allowCrossings: boolean,
  retry: boolean,
  paths?: Map<string, number[]>,
  {
    openGroups = false,
    roomy = false,
    indexedLinks = false,
    outboardLinks,
  }: BlockOptions = {},
) {
  const { root, edges } = parse(source)
  const demand = new Map<string, Demand>()
  const pairs = new Map<string, Edge[]>()
  const offsets = new Map<Edge, number>()
  const indices = new Map<Edge, number>()
  for (const [i, edge] of edges.entries()) {
    if (indexedLinks || outboardLinks) indices.set(edge, i)
    const { from, to } = edge
    const pair = [from, to].sort().join(':')
    const links = pairs.get(pair) ?? []
    const count = links.push(edge)
    pairs.set(pair, links)
    for (const id of [from, to]) {
      const d = demand.get(id) ?? { degree: 0, parallel: 0 }
      d.degree++
      d.parallel = Math.max(d.parallel, count)
      demand.set(id, d)
    }
  }
  for (const links of pairs.values()) {
    if (links.length > 1)
      links.forEach((link, i) => {
        offsets.set(link, 2 * i + 1 - links.length)
      })
  }
  const grid = layout(root, demand, openGroups, roomy)
  check(
    grid.w <= 4096 && grid.h <= 4096 && grid.w * grid.h <= 500000,
    'Grid too large',
  )
  const canvas = Array.from({ length: grid.h + 2 }, () =>
    Array<string>(grid.w + 2).fill(' '),
  )
  const nodes = new Map<string, Rect>()
  function write(x: number, y: number, text: string) {
    for (const char of text) {
      const n = Bun.stringWidth(char)
      check(n === 1 || n === 2, 'Unsupported character width')
      required(canvas[y])[x++] = char
      if (n === 2) required(canvas[y])[x++] = ''
    }
  }
  const frames = new Map<string, Rect>()
  function paint(box: Layout, left: number, top: number) {
    for (const child of box.children) {
      const { item, box } = child
      const x = left + child.x,
        y = top + child.y,
        { w, h } = box
      nodes.set(item.id, { x, y, w, h })
      if (openGroups && item.group) {
        frames.set(item.id, { x, y, w, h })
        // Reserve the title, including its spaces, but leave the rails routable.
        const title = ` ${item.label} `.replaceAll(' ', '\u00a0')
        write(x + 2, y, title)
        paint(box, x, y + (roomy ? 3 : 2))
        continue
      }
      const rail = '─'.repeat(w - 2)
      write(x, y, `┌${rail}┐`)
      write(x, y + h - 1, `└${rail}┘`)
      for (let i = 1; i < h - 1; i++) {
        write(x, y + i, '│')
        write(x + w - 1, y + i, '│')
      }
      write(
        x + Math.floor((w - Bun.stringWidth(item.label)) / 2),
        y + (item.group ? 1 : Math.floor(h / 2)),
        item.label,
      )
      if (item.group) paint(box, x + 2, y + 3)
    }
  }
  paint(grid, 1, 1)
  const stride = grid.w + 2
  const steps = [1, stride, -1, -stride]
  const at = (p: number) => canvas[Math.floor(p / stride)]?.[p % stride]
  const set = (p: number, c: string) => {
    required(canvas[Math.floor(p / stride)])[p % stride] = c
  }
  function ports(a: Rect, b: Rect, offset: number) {
    // Prefer the shared center of overlapping sides, including spanning buses.
    function center(
      start: number,
      size: number,
      other: number,
      length: number,
    ) {
      const lo = Math.max(start, other),
        hi = Math.min(start + size, other + length)
      const middle =
        hi - lo >= 3 ? Math.floor((lo + hi) / 2) : start + Math.floor(size / 2)
      return Math.max(start + 1, Math.min(middle + offset, start + size - 2))
    }
    const x = center(a.x, a.w, b.x, b.w),
      y = center(a.y, a.h, b.y, b.h)
    return [
      y * stride + a.x + a.w - 1,
      (a.y + a.h - 1) * stride + x,
      y * stride + a.x,
      a.y * stride + x,
    ]
  }
  function alternatives(a: Rect, preferred: number[]) {
    const x = required(preferred[1]) % stride,
      y = Math.floor(required(preferred[0]) / stride)
    return preferred.map((p, side) => {
      const step = side % 2 ? 1 : stride
      const length = side % 2 ? a.w : a.h
      const pos = side % 2 ? x - a.x : y - a.y
      const options = [p]
      for (let d = 1; d < length - 1; d++) {
        if (pos - d > 0) options.push(p - d * step)
        if (pos + d < length - 1) options.push(p + d * step)
      }
      const rail = side % 2 ? '─' : '│'
      const free = options.filter((q) => at(q) === rail)
      const separated: number[] = [],
        adjacent: number[] = []
      for (const q of free) {
        const busy = [at(q - step), at(q + step)].some(
          (c) => c && '├┬┤┴▶▼◀▲'.includes(c),
        )
        if (busy) adjacent.push(q)
        else separated.push(q)
      }
      return separated.concat(adjacent)
    })
  }
  // Only wire interiors may be crossed. Borders and labels use the same glyphs.
  const wires = new Map<number, number>()
  function route(a: Rect, b: Rect, offset: number, outboard: boolean) {
    const origins = ports(a, b, offset),
      destinations = ports(b, a, offset)
    // Backward links can bypass the whole fan-out instead of threading back
    // through its forward paths. Group frames are painted behind links.
    if (outboard && a.y >= b.y + b.h) {
      let left = Math.min(a.x, b.x)
      let right = Math.max(a.x + a.w - 1, b.x + b.w - 1)
      for (const [id, box] of nodes) {
        if (frames.has(id) || box.y >= a.y + a.h || box.y + box.h <= b.y)
          continue
        left = Math.min(left, box.x)
        right = Math.max(right, box.x + box.w - 1)
      }
      const leftReach = a.x + b.x - 2 * left
      const rightReach = 2 * right - (a.x + a.w - 1) - (b.x + b.w - 1)
      // Opposite port offsets let parallel returns nest without crossing.
      const opposite = ports(b, a, -offset)
      for (const side of leftReach <= rightReach ? [2, 0] : [0, 2]) {
        for (const inset of [3, 5, 7]) {
          const track = side === 2 ? left - inset : right + inset
          if (track < 0 || track >= stride) continue
          const path = via(
            side,
            side,
            track,
            required(origins[side]),
            required(opposite[side]),
          )
          if (path) return path
        }
      }
    }
    for (let i = 0; i < 4; i++) {
      const start = required(origins[i]),
        end = required(destinations[(i + 2) % 4]),
        step = required(steps[i])
      if (
        (end - start) * step <= 0 ||
        at(start) !== '│─│─'[i] ||
        at(end) !== '│─│─'[i]
      )
        continue
      if (
        i % 2
          ? start % stride !== end % stride
          : Math.floor(start / stride) !== Math.floor(end / stride)
      )
        continue
      const path = [start]
      for (let p = start + step; at(p) === ' '; p += step) path.push(p)
      if (required(path.at(-1)) + step === end) return [...path, end]
    }
    const starts = alternatives(a, origins),
      ends = alternatives(b, destinations)
    for (let i = 0; i < 4; i++) {
      origins[i] = required(starts[i])[0] ?? -1
      destinations[i] = required(ends[i])[0] ?? -1
    }
    // Prefer aligned links and centered elbows before searching around obstacles.
    function via(
      i: number,
      j: number,
      track: number,
      start = required(origins[i]),
      end = required(destinations[j]),
    ) {
      if (at(start) !== '│─│─'[i] || at(end) !== '│─│─'[j]) return
      const project = (p: number) =>
        i % 2
          ? track * stride + (p % stride)
          : Math.floor(p / stride) * stride + track
      const path = [start]
      for (const stop of [project(start), project(end), end]) {
        const diff = stop - required(path.at(-1))
        const step = Math.sign(diff) * (Math.abs(diff) >= stride ? stride : 1)
        while (path.at(-1) !== stop) {
          const next = required(path.at(-1)) + step
          if (next !== end && at(next) !== ' ') return
          path.push(next)
        }
      }
      if (
        required(path[1]) - start === steps[i] &&
        required(path.at(-2)) - end === steps[j]
      )
        return path
    }
    for (const i of [0, 1, 2, 3]) {
      const j = (i + 2) % 4
      const first = required(origins[i]),
        last = required(destinations[j])
      const delta =
        i % 2
          ? Math.floor(last / stride) - Math.floor(first / stride)
          : (last % stride) - (first % stride)
      if (delta * (i < 2 ? 1 : -1) < 2) continue
      const mid = Math.floor(
        (i % 2 ? Math.floor(first / stride) : first % stride) + delta / 2,
      )
      const path = via(i, j, mid)
      if (path) return path
    }
    if (a.y === b.y || a.x === b.x) {
      for (const i of a.y === b.y ? [1, 3] : [0, 2]) {
        const track = required(
          [
            Math.max(a.x + a.w, b.x + b.w),
            Math.max(a.y + a.h, b.y + b.h),
            Math.min(a.x, b.x) - 1,
            Math.min(a.y, b.y) - 1,
          ][i],
        )
        const path = via(i, i, track)
        if (path) return path
      }
    }
    const path =
      search(starts, ends, false) ??
      (allowCrossings ? search(starts, ends, true) : undefined)
    return path
  }
  function search(
    origins: number[][],
    destinations: number[][],
    cross: boolean,
  ) {
    const free = (p: number, dir: number) =>
      at(p) === ' ' || (cross && wires.get(p) === 1 - (dir % 2))
    const targets = new Map<number, number>()
    const prev = new Map<number, number>()
    const queue: number[] = []
    destinations.forEach((side, i) => {
      for (const p of side) targets.set(p + required(steps[i]), p)
    })
    origins.forEach((side, i) => {
      for (const p of side) {
        const outside = p + required(steps[i])
        if (at(p) === '│─│─'[i] && free(outside, i)) {
          prev.set(outside, p)
          queue.push(outside)
        }
      }
    })
    // Breadth-first search. Continue straight first for equally short routes.
    for (let i = 0; i < queue.length; i++) {
      const p = required(queue[i])
      const target = targets.get(p)
      const incoming = p - required(prev.get(p))
      const crossing = cross && wires.has(p)
      if (target !== undefined && (!crossing || target - p === incoming)) {
        const path = [target, p]
        let cursor = p
        while (prev.has(cursor)) {
          cursor = required(prev.get(cursor))
          path.push(cursor)
        }
        return path.reverse()
      }
      const direction = steps.indexOf(incoming)
      for (const turn of crossing ? [0] : [0, 1, 3]) {
        const dir = (direction + turn) % 4
        if (
          (dir === 0 && p % stride === stride - 1) ||
          (dir === 2 && p % stride === 0)
        )
          continue
        const next = p + required(steps[dir])
        if (free(next, dir) && !prev.has(next)) {
          prev.set(next, p)
          queue.push(next)
        }
      }
    }
    return undefined
  }
  function connect(edge: Edge) {
    const a = nodes.get(edge.from),
      b = nodes.get(edge.to)
    check(a && b && a !== b, 'Unknown or repeated block')
    const index = indices.get(edge)
    const path = route(
      a,
      b,
      offsets.get(edge) ?? 0,
      roomy === 'wide' && index !== undefined && !!outboardLinks?.has(index),
    )
    if (!path) return 'No clear path between blocks'
    paths?.set(indexedLinks ? String(index) : `${edge.from}:${edge.to}`, path)
    const last = path.length - 1
    const firstDir = steps.indexOf(required(path[1]) - required(path[0]))
    const finalDir = steps.indexOf(
      required(path[last]) - required(path[last - 1]),
    )
    set(required(path[0]), required('├┬┤┴'[firstDir]))
    set(
      required(path[last]),
      required((edge.arrow ? '▶▼◀▲' : '┤┴├┬')[finalDir]),
    )
    const straight: number[] = []
    for (let i = 1; i < last; i++) {
      const p = required(path[i])
      const back = steps.indexOf(required(path[i - 1]) - p),
        forward = steps.indexOf(required(path[i + 1]) - p)
      // Bits represent right, down, left and up.
      const mask = (1 << back) | (1 << forward)
      const glyphs: Record<number, string> = {
        3: '┌',
        5: '─',
        6: '┐',
        9: '└',
        10: '│',
        12: '┘',
      }
      if (wires.delete(p)) {
        set(p, '╪')
      } else {
        set(p, required(glyphs[mask]))
        if (mask === 5 || mask === 10) {
          straight.push(p)
          if (allowCrossings) wires.set(p, forward % 2)
        }
      }
    }
    if (edge.label) {
      const n = Bun.stringWidth(edge.label)
      const mid = required(path[Math.floor(last / 2)])
      const placed = straight
        .sort((u, v) => Math.abs(u - mid) - Math.abs(v - mid))
        .some((p) => {
          const vertical = at(p) === '│'
          const left = (p % stride) + (vertical ? 1 : -Math.floor(n / 2))
          const top = Math.floor(p / stride) - (vertical ? 0 : 1)
          if (
            left < 0 ||
            top < 0 ||
            left + n > stride ||
            !required(canvas[top])
              .slice(left, left + n)
              .every((c) => c === ' ')
          )
            return false
          write(left, top, edge.label)
          return true
        })
      if (!placed) return 'No room for link label'
    }
    return undefined
  }
  // Leave the first successful layout untouched. Repaint only after a failed attempt.
  let order = edges
  // Limit repeated work on large canvases.
  const retries =
    retry && edges.length > 1
      ? Math.min(3, Math.floor(120000 / (grid.w * grid.h)))
      : 0
  for (let attempt = 0; ; attempt++) {
    let blocked: Edge | undefined
    for (const edge of order) {
      const failure = connect(edge)
      if (!failure) continue
      if (attempt >= retries)
        throw Error(`${failure}: ${edge.from} → ${edge.to}.`)
      blocked = edge
      break
    }
    if (!blocked) break
    const failed = blocked
    order =
      attempt === 1
        ? [...edges].reverse()
        : [failed, ...order.filter((edge) => edge !== failed)]
    wires.clear()
    for (const row of canvas) row.fill(' ')
    paint(grid, 1, 1)
  }
  // Draw group rails behind wires so cross-group links keep their endpoints.
  for (const { x, y, w, h } of frames.values()) {
    const put = (a: number, b: number, c: string) => {
      const row = required(canvas[b])
      if (row[a] === ' ') row[a] = c
      else if (row[a] === '\u00a0') row[a] = ' '
    }
    for (let i = 0; i < w; i++) {
      put(x + i, y, i === 0 ? '\u256d' : i === w - 1 ? '\u256e' : '\u2500')
      put(
        x + i,
        y + h - 1,
        i === 0 ? '\u2570' : i === w - 1 ? '\u256f' : '\u2500',
      )
    }
    for (let i = 1; i < h - 1; i++) {
      put(x, y + i, '\u2502')
      put(x + w - 1, y + i, '\u2502')
    }
  }
  // Only keep the outside gutter when a detour uses it.
  const top = required(canvas[0]).every((c) => c === ' ') ? 1 : 0
  if (top) canvas.shift()
  if (required(canvas.at(-1)).every((c) => c === ' ')) canvas.pop()
  const offset = canvas.every((row) => row[0] === ' ') ? 1 : 0
  const art = canvas
    .map((row) => row.slice(offset).join('').trimEnd())
    .join('\n')
  return { art, nodes, stride, offset, top }
}
