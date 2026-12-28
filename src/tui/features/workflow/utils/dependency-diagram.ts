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
        label: s.when ? `${s.id} (when)` : s.id,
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
          label: id === taskId ? id : `${id} (${taskId})`,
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
  const ids = new Map(blocks.map((b, i) => [b.id, `n${i}`]))
  const lines = [
    'block',
    'columns 1',
    ...blocks.map((b, i) => `n${i}["${label(b.label)}"]`),
  ]
  const pairs = new Map(
    links.map((link) => [`${ids.get(link.from)}:${ids.get(link.to)}`, link]),
  )
  return renderRoutes(lines, blocks, [], pairs, routes)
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
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to)
      continue
    const key = `${ids.get(edge.from)}:${ids.get(edge.to)}`
    if (pairs.has(key)) continue
    pairs.set(key, edge)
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
  return renderRoutes(lines, steps, stages, pairs, routes)
}
function renderRoutes(
  lines: string[],
  steps: (Block | ResolvedStep)[],
  stages: ResolvedStage[],
  dependencies: ReadonlyMap<string, DiagramEdge>,
  routes: RoutingEdge[],
) {
  const ids = new Map(steps.map((s, i) => [s.id, `n${i}`]))
  const pairs = new Map(dependencies)
  for (const edge of routes) {
    const from = ids.get(edge.from)
    const to = ids.get(edge.to)
    if (!from || !to || from === to) continue
    const key = `${from}:${to}`
    if (!pairs.has(key)) pairs.set(key, edge)
  }
  const diagram = render(lines, steps, stages, pairs, routes)
  // Optional routing overlays can make dense diagrams impossible to wire.
  // Keep their independently selectable links even when only the DAG fits.
  return diagram.error && pairs.size > dependencies.size
    ? render(lines, steps, stages, dependencies, routes)
    : diagram
}
function render(
  lines: string[],
  steps: (Block | ResolvedStep)[],
  stages: ResolvedStage[],
  pairs: ReadonlyMap<string, DiagramEdge>,
  routes: RoutingEdge[] = [],
) {
  const ids = new Map(steps.map((s, i) => [s.id, `n${i}`]))
  const source = [
    ...lines,
    ...Array.from(pairs.keys(), (key) => key.replace(':', ' --> ')),
  ].join('\n')
  try {
    const { art, nodes, links } = layoutBlock(source, { openGroups: true })
    const rows = art.split('\n')
    // Parallel meanings, terminals and self-returns need independent hit targets
    // even when there is no distinct spatial wire for each one.
    const routeRows = routes.map((edge) => {
      const choice = edge.kind === 'branch' ? ` [${edge.order + 1}]` : ''
      return label(`${routeLabel(edge)}: ${edge.from} → ${edge.to}${choice}`)
    })
    if (routeRows.length) rows.push('', ...routeRows)
    const width = rows.reduce(
      (widest, row) => Math.max(widest, Bun.stringWidth(row)),
      0,
    )
    const targets: Target[] = []
    const cells = new Map<number, Target>()
    const ports = new Map<number, Target>()
    const byId = new Map(steps.map((s) => [s.id, s]))
    const routeTargets = new Map<RoutingEdge, Target>()
    for (const [i, edge] of routes.entries()) {
      const node = byId.get(edge.from)
      if (!node) continue
      const y = rows.length - routes.length + i
      const target = { node, edge, x: 0, y }
      routeTargets.set(edge, target)
      for (let x = 0; x < Bun.stringWidth(rows[y] ?? ''); x++)
        cells.set(y * width + x, target)
    }
    for (const [key, edge] of pairs) {
      const path = links.get(key)
      const mid = path?.[Math.floor(path.length / 2)]
      const step = byId.get(edge.from)
      if (!path || !mid || !step) continue
      const target =
        'kind' in edge ? routeTargets.get(edge) : { node: step, edge, ...mid }
      if (!target) continue
      if (!('kind' in edge)) targets.push(target)
      for (const p of path) cells.set(p.y * width + p.x, target)
    }
    for (const target of routeTargets.values()) targets.push(target)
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
      for (let dy = 0; dy < h; dy++)
        for (let dx = 0; dx < w; dx++) {
          const pos = (y + dy) * width + x + dx
          // A connector belongs to the wire for clicks and the block for fill.
          if (cells.has(pos)) ports.set(pos, target)
          else cells.set(pos, target)
        }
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
      const mark = (x: number, y: number) => {
        const pos = y * width + x
        if (!cells.has(pos)) cells.set(pos, target)
      }
      for (let i = 0; i < w; i++) {
        mark(x + i, y)
        mark(x + i, y + h - 1)
      }
      for (let i = 1; i < h - 1; i++) {
        mark(x, y + i)
        mark(x + w - 1, y + i)
      }
    }
    const runs = rows.flatMap((row, y) => {
      const parts: {
        text: string
        position: number
        target?: Target
        block?: Target
      }[] = []
      let x = 0
      for (const char of row) {
        const position = y * width + x
        const target = cells.get(position)
        const block = ports.get(position)
        const last = parts.at(-1)
        if (last && last.target === target && last.block === block)
          last.text += char
        else parts.push({ text: char, position, target, block })
        x += Bun.stringWidth(char)
      }
      if (y < rows.length - 1) parts.push({ text: '\n', position: -y - 1 })
      return parts
    })
    return { rows, width, targets, cells, source, runs }
  } catch (error) {
    return { source, error: String(error) }
  }
}
export type DependencyDiagram = Extract<
  ReturnType<typeof dependencyDiagram>,
  { width: number }
>
