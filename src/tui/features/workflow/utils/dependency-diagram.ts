import { layoutBlock } from '@tui/features/execution/utils/block'
import type {
  ResolvedFlow,
  ResolvedStage,
  ResolvedStep,
  StageDeclaration,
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
export type Target = {
  node: ResolvedStep | ResolvedStage | Block
  edge?: StepDependency | Link
  x: number
  y: number
}
export function targetId({ node, edge }: Target) {
  return JSON.stringify(
    edge
      ? ['edge', edge.from, edge.to]
      : ['steps' in node ? 'stage' : 'node', node.id],
  )
}
const label = (text: string) => text.replace(/["\p{Cc}]/gu, '_')
function standalone(data: StageDeclaration | StepDeclaration) {
  const blocks: Block[] = []
  const links: Link[] = []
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
      if (prev) links.push({ from: prev.id, to: s.id, reason: 'Sequence' })
    }
  } else {
    const tasks = new Map(data.tasks.map((t) => [t.id, t]))
    if (data.taskFlow.runner === 'extension') {
      for (const t of data.tasks)
        blocks.push({
          id: t.id,
          label: t.id,
          fields: { Task: t.id, Runner: 'Extension', Declaration: t },
        })
    } else
      for (const item of data.taskFlow.invocations) {
        const { id, taskId, next } = item
        blocks.push({
          id,
          label: id === taskId ? id : `${id} (${taskId})`,
          fields: {
            Invocation: id,
            Task: taskId,
            Arguments: item.arguments,
            Next: next ?? 'End',
            Declaration: tasks.get(taskId),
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
  const ids = new Map(blocks.map((b, i) => [b.id, `n${i}`]))
  const lines = [
    'block',
    'columns 1',
    ...blocks.map((b, i) => `n${i}["${label(b.label)}"]`),
  ]
  const pairs = new Map(
    links.map((link) => [`${ids.get(link.from)}:${ids.get(link.to)}`, link]),
  )
  return render(lines, blocks, [], pairs)
}
export function dependencyDiagram(flow: DiagramData) {
  if (!('stages' in flow)) return standalone(flow)
  const steps = flow.stages.flatMap((stage) => stage.steps)
  const ids = new Map(steps.map((s, i) => [s.id, `n${i}`]))
  const pairs = new Map<string, StepDependency>()
  const incoming = new Map(steps.map((step) => [step.id, 0]))
  const next = new Map(
    steps.map((step) => [step.id, new Set<ResolvedStep['id']>()]),
  )
  for (const edge of flow.dependencies) {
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
  return render(lines, steps, stages, pairs)
}
function render(
  lines: string[],
  steps: (Block | ResolvedStep)[],
  stages: ResolvedStage[],
  pairs: ReadonlyMap<string, StepDependency | Link>,
) {
  const ids = new Map(steps.map((s, i) => [s.id, `n${i}`]))
  for (const key of pairs.keys()) lines.push(key.replace(':', ' --> '))
  const source = lines.join('\n')
  try {
    const { art, nodes, links } = layoutBlock(source, { openGroups: true })
    const rows = art.split('\n')
    const width = Math.max(...rows.map((row) => Bun.stringWidth(row)))
    const targets: Target[] = []
    const cells = new Map<number, Target>()
    const ports = new Map<number, Target>()
    const byId = new Map(steps.map((s) => [s.id, s]))
    for (const [key, edge] of pairs) {
      const path = links.get(key)
      const mid = path?.[Math.floor(path.length / 2)]
      const step = byId.get(edge.from)
      if (!path || !mid || !step) continue
      const target = { node: step, edge, ...mid }
      targets.push(target)
      for (const p of path) cells.set(p.y * width + p.x, target)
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
