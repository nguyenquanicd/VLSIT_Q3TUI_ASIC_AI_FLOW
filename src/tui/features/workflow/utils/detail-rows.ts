import type {
  DefinitionDocument,
  ResolvedFlow,
  ResolvedStage,
  ResolvedStep,
  StepDependency,
} from '../../../../api/workflow'

export type Details = {
  fields?: Record<string, unknown>
  doc: DefinitionDocument
  flow?: ResolvedFlow | null
  stageFile?: DefinitionDocument
  node?: ResolvedStage | ResolvedStep
  edges?: StepDependency[]
}
export type DetailRow = {
  key: string
  label: string
  value: string
  depth: number
  parent?: string
  leaf: boolean
  initiallyClosed: boolean
  path?: string
}
const kinds = { flow: 'Flow', stage: 'Stage', step: 'Step' }
const gates = { manual: 'Manual', auto: 'Auto', unattended: 'Unattended' }
export function detailRows({
  fields,
  doc,
  node,
  edges,
  flow,
  stageFile,
}: Details) {
  const rows: DetailRow[] = []
  function add(
    label: string,
    value: unknown,
    parent?: DetailRow,
    unit?: string,
    path?: string,
  ): boolean {
    if (value == null || value === '') return false
    const depth = parent ? parent.depth + 1 : 0
    const row: DetailRow = {
      key: parent ? `${parent.key}/${rows.length}` : label,
      parent: parent?.key,
      label,
      depth,
      leaf: typeof value !== 'object',
      initiallyClosed: false,
      value: '',
      path,
    }
    if (row.leaf) {
      row.value = String(value)
      rows.push(row)
      return true
    }
    rows.push(row)
    const list = Array.isArray(value)
    let count = 0
    for (const [key, child] of Object.entries(value as object)) {
      const name = list
        ? typeof child?.id === 'string'
          ? child.id
          : `[${Number(key) + 1}]`
        : key
      if (add(name, child, row)) count++
    }
    if (!count) {
      rows.pop()
      return false
    }
    const noun = unit ?? (list ? 'item' : 'property')
    row.value = `${count} ${count === 1 ? noun : noun === 'property' ? 'properties' : `${noun}s`}`
    row.initiallyClosed = depth > 0
    return true
  }
  if (fields) {
    for (const [name, value] of Object.entries(fields)) add(name, value)
    return rows
  }
  const edge = edges?.[0]
  if (edge) {
    const names = new Map(
      flow?.stages.flatMap((stage) =>
        stage.steps.map((step) => [step.id, step.displayName] as const),
      ),
    )
    const endpoint = (id: ResolvedStep['id']) =>
      names.has(id) ? `${names.get(id)} (${id})` : id
    add('Type', 'Dependency')
    add('Name', `${edge.from} \u2192 ${edge.to}`)
    add('From', endpoint(edge.from))
    add('To', endpoint(edge.to))
    add(
      'Reasons',
      edges?.map((e) =>
        e.reason === 'artifact'
          ? `Artifact: ${e.artifactId}`
          : e.reason === 'stage_order'
            ? 'Stage order'
            : 'run_after',
      ),
    )
    return rows
  }
  const key = node?.definition ?? doc.key
  const source =
    key.source.kind === 'site'
      ? `Site / ${key.source.siteId}`
      : key.source.kind === 'project'
        ? 'Project'
        : 'User'
  const step = node && 'gate' in node ? node : undefined
  const stage = node && 'steps' in node ? node : undefined
  const file = stage ? stageFile : node ? undefined : doc
  add('Type', kinds[key.kind])
  add('Name', node?.displayName ?? doc.displayName)
  add('Description', step?.description ?? file?.description)
  if (node && node.id !== key.id) add('Instance', node.id)
  add('Definition', key.id)
  add(
    'Source',
    source +
      (file?.readOnly || key.source.kind === 'site' ? ' (read-only)' : ''),
    undefined,
    undefined,
    step?.path ?? file?.path,
  )
  add('Version', file?.version)
  if (step) {
    add('Gate', gates[step.gate])
    add('Runner', step.taskFlow.runner === 'builtin' ? 'Built-in' : 'Extension')
    add('Model', step.model)
    const artifacts = new Map(
      flow?.artifacts.map((a) => [a.id, a.view?.title ?? a.paths.join(', ')]),
    )
    const names = (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, artifacts.get(id) || id]))
    add('Inputs', names(step.inputs.map((i) => i.id)), undefined, 'item')
    add('Outputs', names(step.outputs), undefined, 'item')
    add('Modifies', names(step.modifies), undefined, 'item')
  }
  if (stage)
    add(
      'Steps',
      Object.fromEntries(stage.steps.map((s) => [s.id, s.displayName])),
      undefined,
      'item',
    )
  if (!node && flow)
    add(
      'Stages',
      Object.fromEntries(flow.stages.map((s) => [s.id, s.displayName])),
      undefined,
      'item',
    )
  add('Parameters', node?.parameters)
  add('Tasks', step?.tasks)
  add('Checks', step?.checks)
  return rows
}
