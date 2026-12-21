import { join } from 'node:path'

type Case = {
  kind: string
  variant: string
  n: number
  trial: number
  error?: string
  scroll: number[]
  first: number
  resize: number
  leave: number
  reopen: number
  peak: number
  cpuMs: number
  delta: number
  retained: number
}
type Integration = {
  kind: 'integration'
  unrelatedReads: string[]
  update: number
  samples: { heapMiB: number; rssMiB: number }[]
  durations: { overview: number; output: number }[]
}
const groups = new Map<string, Case[]>()
const integration = new Map<number, Integration[]>()
const file = process.argv[2] ?? join(import.meta.dir, 'results.jsonl')
for (const line of (await Bun.file(file).text()).trim().split('\n')) {
  const r: Case | Integration = JSON.parse(line)
  if ('durations' in r) {
    const count = r.durations.length
    const records = integration.get(count) ?? []
    records.push(r)
    integration.set(count, records)
    continue
  }
  const label = [r.kind, r.variant, r.n].join('/')
  if (r.error) {
    console.log(label, r.error)
    continue
  }
  const key = label + '/' + r.scroll.length
  const records = groups.get(key) ?? []
  records.push(r)
  groups.set(key, records)
}
function median(xs: number[]) {
  xs.sort((a, b) => a - b)
  return (
    (xs[Math.floor((xs.length - 1) / 2)]! + xs[Math.floor(xs.length / 2)]!) /
    2
  ).toFixed(1)
}
function p95(xs: number[]) {
  return xs.sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!.toFixed(1)
}
console.log(
  'dataset/variant/size/keys trials open scrollP95 resize leave reopen cpuMs peakMiB mountDeltaMiB afterGcDeltaMiB',
)
for (const [name, rs] of groups) {
  const m = (
    field:
      | 'first'
      | 'resize'
      | 'leave'
      | 'reopen'
      | 'cpuMs'
      | 'peak'
      | 'delta'
      | 'retained',
  ) => median(rs.map((r) => r[field]))
  console.log(
    name,
    rs.length,
    m('first'),
    p95(rs.flatMap((r) => r.scroll)),
    m('resize'),
    m('leave'),
    m('reopen'),
    m('cpuMs'),
    m('peak'),
    m('delta'),
    m('retained'),
  )
}
for (const [count, rs] of integration) {
  const changes = rs.flatMap((r) => r.durations)
  console.log(
    'tab cycles',
    count,
    'trials',
    rs.length,
    'unrelated file reads',
    rs.map((r) => r.unrelatedReads.length),
    'update ms',
    median(rs.map((r) => r.update)),
    'overview p95',
    p95(changes.map((c) => c.overview)),
    'output p95',
    p95(changes.map((c) => c.output)),
  )
  for (let i = 0; i <= count; i += 20) {
    console.log(
      i,
      'cycles, median heap / RSS MiB',
      ...(['heapMiB', 'rssMiB'] as const).map((metric) =>
        median(rs.map((r) => r.samples[i / 5]![metric])),
      ),
    )
  }
}
