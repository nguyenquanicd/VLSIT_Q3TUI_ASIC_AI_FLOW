import { layoutBlock } from '@tui/features/execution/utils/block'
import type {
  ResolvedFlow,
  ResolvedStage,
  ResolvedStep,
  StageDeclaration,
  StepBranch,
  StepDeclaration,
  StepDependency,
} from '../../../../api/workflow'

export type DiagramData = ResolvedFlow | StageDeclaration | StepDeclaration
type Block = { id: string; label: string; fields: Record<string, unknown> }
type Link = {
  from: string
  to: string
  reason: 'Sequence' | 'Next' | 'Choice'
}
export type RoutingEdge = {
  from: string
  to: string
} & (
  | {
      kind: 'branch'
      rule: Omit<StepBranch, 'target'>
      order: number
      otherwise: boolean
    }
  | { kind: 'feedback'; artifacts: string[] }
)
type DiagramEdge = StepDependency | Link | RoutingEdge
export type Target = {
  node: ResolvedStep | ResolvedStage | Block
  edge?: DiagramEdge
  x: number
  y: number
}
export function targetId({ node, edge }: Target) {
  return JSON.stringify(
    edge
      ? [
          'edge',
          edge.from,
          edge.to,
          'kind' in edge ? edge.kind : undefined,
          'kind' in edge && edge.kind === 'branch' ? edge.order : undefined,
        ]
      : ['steps' in node ? 'stage' : 'node', node.id],
  )
}
export function routeLabel(edge: RoutingEdge): string {
  if (edge.kind === 'feedback') return 'Feedback'
  if (edge.rule.returning) return 'Loop return'
  if (edge.to === '$end') return 'End'
  if (edge.to === '$fail') return 'Fail'
  if (edge.rule.when !== undefined) return 'Conditional'
  return edge.otherwise ? 'Otherwise' : 'Next'
}
export function routeCriterion(edge: RoutingEdge): string | undefined {
  if (edge.kind !== 'branch') return undefined
  return edge.rule.when ?? (edge.otherwise ? 'Otherwise' : 'Always')
}

function routingEdges(steps: ResolvedStep[]): RoutingEdge[] {
  const edges: RoutingEdge[] = []
  for (const step of steps) {
    const otherwise = step.next?.some((choice) => choice.when !== undefined)
    for (const [order, rule] of (step.next ?? []).entries())
      edges.push({
        kind: 'branch',
        from: step.id,
        to: rule.target,
        rule,
        order,
        otherwise: !!otherwise,
      })
    for (const [from, inputs] of Map.groupBy(
      step.inputs,
      (input) => input.feedbackFrom,
    )) {
      if (!from) continue
      edges.push({
        kind: 'feedback',
        from,
        to: step.id,
        artifacts: inputs.map((input) => input.id),
      })
    }
  }
  return edges
}
const label = (text: string) => text.replace(/["\p{Cc}]/gu, '_')
function standalone(data: StageDeclaration | StepDeclaration) {
  const blocks: Block[] = []
  const links: Link[] = []
  const routes: RoutingEdge[] = []
  if ('steps' in data) {
    for (const [i, s] of data.steps.entries()) {
      blocks.push({
        id: s.id,
        label: s.id,
        fields: {
          Instance: s.id,
          Step: s.step,
          When: s.when,
          Parameters: s.with,
          Gate: s.gate,
        },
      })
      const prev = data.steps[i - 1]
      if (prev && prev.next === undefined)
        links.push({ from: prev.id, to: s.id, reason: 'Sequence' })
      const rules =
        typeof s.next === 'string' ? [{ otherwise: s.next }] : (s.next ?? [])
      const otherwise = rules.some((rule) => 'when' in rule)
      for (const [order, rule] of rules.entries())
        routes.push({
          kind: 'branch',
          from: s.id,
          to: 'step' in rule ? rule.step : rule.otherwise,
          rule: 'when' in rule ? rule : { reason: rule.reason },
          order,
          otherwise,
        })
    }
  } else {
    if (data.taskFlow.runner === 'extension') {
      for (const { id, ...declaration } of data.tasks)
        blocks.push({
          id,
          label: id,
          fields: { Runner: 'Extension', Declaration: declaration },
        })
    } else {
      // Details already shows the invocation ID as Name and a distinct task ID as Task.
      const declarations = new Map(
        data.tasks.map(({ id, ...declaration }) => [id, declaration]),
      )
      for (const item of data.taskFlow.invocations) {
        const { id, taskId, next } = item
        blocks.push({
          id,
          label: id,
          fields: {
            ...(id === taskId ? {} : { Task: taskId }),
            Arguments: item.arguments,
            Next: next ?? 'End',
            Declaration: declarations.get(taskId),
          },
        })
        if (next)
          for (const to of typeof next === 'string' ? [next] : next)
            links.push({
              from: id,
              to,
              reason: typeof next === 'string' ? 'Next' : 'Choice',
            })
      }
    }
  }
  const lines = [
    'block',
    'columns 1',
    ...blocks.map((b, i) => `n${i}["${label(b.label)}"]`),
  ]
  return renderRoutes(lines, blocks, [], links, routes)
}
export function dependencyDiagram(flow: DiagramData) {
  if (!('stages' in flow)) return standalone(flow)
  const steps = flow.stages.flatMap((stage) => stage.steps)
  const ids = new Map<string, string>(steps.map((s, i) => [s.id, `n${i}`]))
  const pairs = new Map<string, DiagramEdge>()
  const routes = routingEdges(steps)
  const incoming = new Map(steps.map((step) => [step.id, 0]))
  const next = new Map(
    steps.map((step) => [step.id, new Set<ResolvedStep['id']>()]),
  )
  for (const edge of flow.dependencies) {
    if (!ids.has(edge.from) && !ids.has(edge.to)) continue
    const key = JSON.stringify([edge.from, edge.to])
    if (pairs.has(key)) continue
    pairs.set(key, edge)
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to)
      continue
    next.get(edge.from)?.add(edge.to)
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  }
  const depth = new Map<ResolvedStep['id'], number>()
  const queue = steps.filter((s) => !incoming.get(s.id)).map((s) => s.id)
  for (const id of queue) {
    for (const to of next.get(id) ?? []) {
      depth.set(to, Math.max(depth.get(to) ?? 0, (depth.get(id) ?? 0) + 1))
      const count = (incoming.get(to) ?? 0) - 1
      incoming.set(to, count)
      if (!count) queue.push(to)
    }
  }
  const stages = flow.stages.filter((stage) => stage.steps.length)
  const lines = ['block', 'columns 1']
  for (const [index, stage] of stages.entries()) {
    const grouped = Map.groupBy(stage.steps, (step) => depth.get(step.id) ?? 0)
    const layers = [...grouped.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, row]) => row)
    const columns = Math.max(...layers.map((row) => row.length))
    const repeated = stages.some(
      (other) => other !== stage && other.displayName === stage.displayName,
    )
    const title = repeated
      ? `${stage.displayName} (${stage.id})`
      : stage.displayName
    lines.push(`block:g${index}["${label(title)}"]`, `columns ${columns}`)
    for (const row of layers) {
      const before = Math.floor((columns - row.length) / 2)
      if (before) lines.push(`space:${before}`)
      for (const step of row)
        lines.push(`${ids.get(step.id)}["${label(step.id)}"]`)
      const after = columns - row.length - before
      if (after) lines.push(`space:${after}`)
    }
    lines.push('end')
  }
  return renderRoutes(lines, steps, stages, [...pairs.values()], routes)
}

const feedback = (edge: DiagramEdge | undefined) =>
  !!edge && 'kind' in edge && edge.kind === 'feedback'

type DiagramFailure = { source: string; error: string } & Partial<
  Record<keyof ReturnType<typeof render>, never>
>

function renderRoutes(
  lines: string[],
  steps: (Block | ResolvedStep)[],
  stages: ResolvedStage[],
  dependencies: DiagramEdge[],
  routes: RoutingEdge[],
): DependencyDiagram | DiagramFailure {
  const ids = new Map(steps.map((s, i) => [s.id, `n${i}`]))
  const edges = [...dependencies, ...routes]
  const routable = edges.filter(
    ({ from, to }) => from !== to && ids.has(from) && ids.has(to),
  )
  const base = routable.filter((edge) => !('kind' in edge))
  // Give parallel meanings separate paths when they fit. If adding the
  // optional routes overfills the grid, keep base paths and use inline stubs.
  const plans = [
    routable,
    ...(base.length && base.length < routable.length ? [base] : []),
    ...(routable.length ? [[]] : []),
  ].map((wired) => ({
    wired,
    outboardLinks: new Set(
      wired.flatMap((edge, index) =>
        'kind' in edge && (edge.kind === 'feedback' || edge.rule.returning)
          ? [index]
          : [],
      ),
    ),
    source: [
      ...lines,
      ...wired.map((edge) => `${ids.get(edge.from)} --> ${ids.get(edge.to)}`),
    ].join('\n'),
  }))
  let failure: DiagramFailure | undefined
  // Prefer complete wiring at tighter spacing to replacing wires with stubs.
  // Keep both prior spacings for graphs near a routing or grid limit.
  for (const { source, wired, outboardLinks } of plans) {
    for (const roomy of ['wide', true, false] as const) {
      let layout: ReturnType<typeof layoutBlock>
      try {
        layout = layoutBlock(source, {
          openGroups: true,
          roomy,
          indexedLinks: true,
          outboardLinks,
        })
      } catch (error) {
        failure = { source, error: String(error) }
        continue
      }
      return { source, ...render(layout, ids, steps, stages, edges, wired) }
    }
  }
  return failure ?? { source: '', error: 'No diagram layout' }
}

function render(
  { art, nodes, links }: ReturnType<typeof layoutBlock>,
  ids: Map<string, string>,
  steps: (Block | ResolvedStep)[],
  stages: ResolvedStage[],
  edges: DiagramEdge[],
  wired: DiagramEdge[],
) {
  const rows = art.split('\n')
  const hits = rows.map(() => new Map<number, readonly Target[]>())
  const targets: Target[] = []
  const byId = new Map(steps.map((s) => [s.id, s]))
  const edgeTargets = new Map<DiagramEdge, Target>()
  const stubs = new Map<string, Target[]>()
  const paths = new Map(wired.map((edge, i) => [edge, links.get(String(i))]))
  for (const edge of edges) {
    const node = byId.get(edge.from) ?? byId.get(edge.to)
    if (!node) continue
    const path = paths.get(edge)
    const mid = path?.[Math.floor(path.length / 2)]
    const target = { node, edge, x: mid?.x ?? 0, y: mid?.y ?? 0 }
    edgeTargets.set(edge, target)
    targets.push(target)
    if (!mid) {
      const pending = stubs.get(node.id) ?? []
      pending.push(target)
      stubs.set(node.id, pending)
    }
  }
  for (const [edge, path] of paths) {
    const target = edgeTargets.get(edge)
    if (!path || !target) continue
    const choices = [target]
    for (const { x, y } of path) {
      const entry = hits[y]?.get(x)
      hits[y]?.set(x, entry ? [...entry, target] : choices)
    }
  }
  function mark(x: number, y: number, choices: readonly Target[]) {
    const row = hits[y]
    if (!row?.has(x)) row?.set(x, choices)
  }
  for (const step of steps) {
    const rect = nodes.get(ids.get(step.id) ?? '')
    if (!rect) continue
    const { x, y, w, h } = rect
    const target = {
      node: step,
      x: x + Math.floor(w / 2),
      y: y + Math.floor(h / 2),
    }
    targets.push(target)
    const choices = [target]
    for (let dy = 0; dy < h; dy++)
      for (let dx = 0; dx < w; dx++) mark(x + dx, y + dy, choices)
    appendStubs(rect, stubs.get(step.id) ?? [])
  }
  for (const [index, stage] of stages.entries()) {
    const rect = nodes.get(`g${index}`)
    if (!rect) continue
    const { x, y, w, h } = rect
    const target = {
      node: stage,
      x: x + 3 + Math.floor(Bun.stringWidth(stage.displayName) / 2),
      y,
    }
    targets.push(target)
    const choices = [target]
    for (let i = 0; i < w; i++) {
      mark(x + i, y, choices)
      mark(x + i, y + h - 1, choices)
    }
    for (let i = 1; i < h - 1; i++) {
      mark(x, y + i, choices)
      mark(x + w - 1, y + i, choices)
    }
  }
  function appendStubs(
    rect: { x: number; y: number; w: number; h: number },
    pending: Target[],
  ) {
    if (!pending.length) return
    // Keep dense diagrams compact: a shared arrow cycles through the exact
    // targets in Details. Keep dashed and solid paths separately selectable.
    const groups = Map.groupBy(pending, ({ node, edge }) =>
      JSON.stringify([
        feedback(edge),
        edge?.to === node.id && edge.from !== node.id,
        pending.length > 3 &&
        edge?.to !== '$end' &&
        edge?.to !== '$fail' &&
        edge?.from !== edge?.to
          ? ''
          : [edge?.from, edge?.to],
      ]),
    )
    const y = rect.y + Math.floor(rect.h / 2)
    const port = rect.x + rect.w - 1
    for (const choices of groups.values()) {
      const first = choices[0]
      const edge = first?.edge
      if (!edge) continue
      const incoming = edge.to === first.node.id && edge.from !== first.node.id
      const other = incoming ? edge.from : edge.to
      const endpoint = choices.every(
        (t) => t.edge?.from === edge.from && t.edge?.to === edge.to,
      )
        ? shortId(other)
        : '…'
      const line = feedback(edge) ? '┄┄' : '──'
      const arrow = incoming ? `◀${line}` : `${line}▶`
      const row = rows[y] ?? ''
      const end = port + 1 + Bun.stringWidth(`${arrow} ${endpoint}`)
      const attached =
        Bun.sliceAnsi(row, port, port + 1) === '│' &&
        !Bun.sliceAnsi(row, port + 1, end).trim()
      const x = attached ? port : Bun.stringWidth(row) + 2
      const text = attached
        ? `├${arrow} ${endpoint}`
        : `${shortId(first.node.id)} ${arrow} ${endpoint}`
      const count = Bun.stringWidth(text)
      rows[y] =
        Bun.sliceAnsi(row, 0, x) +
        ' '.repeat(Math.max(0, x - Bun.stringWidth(row))) +
        text +
        Bun.sliceAnsi(row, x + count)
      for (const target of choices) {
        target.x =
          x + (attached ? 2 : Bun.stringWidth(shortId(first.node.id)) + 2)
        target.y = y
      }
      for (let i = 0; i < count; i++) hits[y]?.set(x + i, choices)
    }
  }
  const width = rows.reduce(
    (max, row) => Math.max(max, Bun.stringWidth(row)),
    0,
  )
  const cells = new Map<number, readonly Target[]>()
  for (const [y, row] of hits.entries())
    for (const [x, choices] of row) cells.set(y * width + x, choices)
  const runs = rows.flatMap((row, y) => {
    const parts: {
      text: string
      position: number
      choices?: readonly Target[]
    }[] = []
    let x = 0
    let painted = ''
    for (const glyph of row) {
      const position = y * width + x
      const choices = hits[y]?.get(x)
      const dash = choices?.length === 1 && feedback(choices[0]?.edge)
      const text =
        dash && glyph === '─' ? '┄' : dash && glyph === '│' ? '┆' : glyph
      painted += text
      const last = parts.at(-1)
      if (last && last.choices === choices) last.text += text
      else parts.push({ text, position, choices })
      x += Bun.stringWidth(glyph)
    }
    rows[y] = painted
    if (y < rows.length - 1) parts.push({ text: '\n', position: -y - 1 })
    return parts
  })
  return { rows, width, targets, cells, runs }
}

function shortId(id: string) {
  const text = label(id)
  return Bun.stringWidth(text) <= 20 ? text : `${Bun.sliceAnsi(text, 0, 19)}…`
}
export type DependencyDiagram = ReturnType<typeof render> & {
  source: string
  error?: never
}
