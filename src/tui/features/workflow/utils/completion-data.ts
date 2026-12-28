import type { ProjectClient } from '../../../../api/client'
import { stageParameters, stageSelected } from '../../../../api/stage-condition'
import type {
  DefinitionKind,
  DefinitionSummary,
} from '../../../../api/workflow'
import type { Completion } from './definition-completions'
import { editorDrafts, newDocuments } from './editor-drafts'

type Fields = Record<string, unknown>
type Reference = 'step' | 'stage'
type Parse = (text: string) => Promise<unknown>
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Fields)
    : {}
}
type Instance = { key: string; id: string; options: Fields }
const collections = new WeakMap<unknown[], Instance[]>()
function list(value: unknown): Instance[] {
  if (!Array.isArray(value)) return []
  const cached = collections.get(value)
  if (cached) return cached
  const instances = value.flatMap((item: unknown) => {
    const key = typeof item === 'string' ? item : Object.keys(fields(item))[0]
    if (!key) return []
    const options = fields(fields(item)[key])
    return [
      {
        key,
        id: typeof options.as === 'string' ? options.as : key,
        options,
      },
    ]
  })
  collections.set(value, instances)
  return instances
}
function ids(value: unknown) {
  return list(value).map((v) => v.key)
}
function memo<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined
  return () =>
    (pending ??= load().catch((error) => {
      pending = undefined
      throw error
    }))
}
function yaml(source: string) {
  return source.split(/^---\s*$/m)[1] ?? ''
}
export function completionCatalog(client: ProjectClient, parse: Parse) {
  function definitions(kind: Reference) {
    return memo(async () => {
      const files = new Map<string, DefinitionSummary>()
      const rows = [
        ...(await client.workflow.listDefinitions(kind)),
        ...newDocuments(client).filter((d) => d.key.kind === kind),
      ]
      for (const source of ['site', 'user', 'project'])
        for (const file of rows)
          if (file.key.source.kind === source) files.set(file.key.id, file)
      return files
    })
  }
  const catalog = { stage: definitions('stage'), step: definitions('step') }
  const documents = new Map<DefinitionSummary, Promise<Fields>>()
  async function read(kind: Reference, name: string) {
    const file = (await catalog[kind]()).get(name)
    if (!file) return {}
    let pending = documents.get(file)
    if (!pending) {
      pending = (async () => {
        const draft = [...editorDrafts(client).values()].find(
          (d) =>
            d.key.kind === kind &&
            d.key.id === name &&
            d.key.source.kind === file.key.source.kind,
        )
        const content =
          draft?.content ??
          (await client.workflow.getDefinition(file.key)).content
        return fields(await parse(yaml(content)))
      })()
      documents.set(file, pending)
      void pending.catch(() => documents.delete(file))
    }
    return pending
  }
  const settings = memo(async () => {
    const view = await client.settings.get('session')
    const tools = new Set<string>()
    const models = new Set<string>()
    for (const { path, effective } of view.fields) {
      if (path[0] === 'tools' && path[2] === 'cmd' && effective?.value)
        tools.add(path[1])
      if (path[0] === 'llm' && typeof effective?.value === 'string')
        models.add(effective.value)
    }
    return { tools, models }
  })
  const models = memo(async () => {
    const values = new Set((await settings()).models)
    const connections = await client.connections.list().catch(() => [])
    await Promise.all(
      connections.map(async (c) => {
        for (const model of await client.connections
          .listModels(c.id)
          .catch(() => []))
          values.add(model)
      }),
    )
    return [...values]
  })
  return { catalog, read, settings, models, parse }
}
type Catalog = ReturnType<typeof completionCatalog>
export type DataContext = {
  path: string[]
  index: number
  keys: boolean
  used: string[]
}

function selected(stage: Fields, options: Fields) {
  const params = stageParameters(fields(stage.params), fields(options.with))
  const dropped = new Set(ids(options.drop))
  return list(stage.steps).filter((s) => {
    if (dropped.has(s.id)) return false
    if (s.options.when === undefined) return true
    try {
      return stageSelected(
        typeof s.options.when === 'string' ? s.options.when : undefined,
        params,
      )
    } catch {
      return false
    }
  })
}

export async function resolveCompletion(
  source: Catalog,
  kind: DefinitionKind,
  request: Completion,
  document: string,
): Promise<Completion> {
  if (request.reference) {
    const files = await source.catalog[request.reference]()
    const details = new Map(
      [...files].map(([id, file]) => [id, file.displayName]),
    )
    return { ...request, options: [...details.keys()], details }
  }
  if (!request.data) return request
  const { path, index, keys, used } = request.data
  const field = path.at(-1)
  function result(
    values: string[],
    category: Completion['category'],
    skip: string[] = [],
  ): Completion {
    const exclude = new Set([...skip, ...used])
    const options = [...new Set(values)]
      .filter((v) => !exclude.has(v))
      .map((v) => (keys ? `${v}:` : v))
    return { ...request, category, options }
  }
  if (field === 'model') return result(await source.models(), 'Model')
  if (field === 'tool')
    return result([...(await source.settings()).tools], 'Tool')
  const doc = fields(await source.parse(document))
  const entries = list(doc[kind === 'flow' ? 'stages' : 'steps'])
  const owner = entries[index]
  const routeTargets = ['$end', '$fail']
  if (kind === 'stage' && path[0] === 'steps' && path[2] === 'next')
    return result([...entries.map((step) => step.id), ...routeTargets], 'Step')
  if (
    kind === 'flow' &&
    path[0] === 'stages' &&
    path[2] === 'overrides' &&
    path[4] === 'next'
  ) {
    const stageSteps = await Promise.all(
      entries.map(async (entry) => {
        const stage = await source.read('stage', entry.key)
        return selected(stage, entry.options).map(
          (step) => `${entry.id}.${step.id}`,
        )
      }),
    )
    return result([...stageSteps.flat(), ...routeTargets], 'Step')
  }
  if (kind === 'flow' && owner) {
    const stage = await source.read('stage', owner.key)
    const overrides = fields(owner.options.overrides)
    if (field === 'drop')
      return result(
        list(stage.steps).map((s) => s.id),
        'Step',
        ids(owner.options.drop),
      )
    if (field === 'overrides') {
      const exclude = new Set([...Object.keys(overrides), ...used])
      const options: string[] = []
      for (const step of selected(stage, owner.options)) {
        if (!exclude.has(step.id)) options.push(`${step.id}:`)
      }
      return { ...request, options, category: 'Step' }
    }
    if (field === 'run_after') {
      const values: string[] = []
      const current = `${owner.id}.${path[3]}`
      for (const entry of entries) {
        const def = await source.read('stage', entry.key)
        for (const step of selected(def, entry.options)) {
          const id = `${entry.id}.${step.id}`
          if (id !== current) values.push(id)
        }
      }
      return result(values, 'Step')
    }
    if (path[2] === 'with') return parameters(stage, path.slice(3))
    const step = selected(stage, owner.options).find((s) => s.id === path[3])
    if (step)
      return parameters(await source.read('step', step.key), path.slice(5))
  }
  function parameters(definition: Fields, rest: string[]) {
    const params = fields(definition.params)
    if (keys) return result(Object.keys(params), 'Parameter')
    const param = fields(params[rest[0] ?? ''])
    const choices = Array.isArray(param.enum)
      ? param.enum.map(String)
      : param.type === 'boolean'
        ? ['true', 'false']
        : []
    return result(choices, 'Enum')
  }
  if (kind === 'stage' && owner)
    return parameters(await source.read('step', owner.key), path.slice(3))
  if (kind !== 'step') return request
  const tasks = list(doc.tasks)
  const run = list(doc.run)
  if (field === 'run')
    return result(
      tasks.map((t) => t.key),
      'Task',
    )
  if (field === 'next')
    return result(
      run.map((t) => t.id),
      'Invocation',
    )
  if (field === 'assets' || field === 'skills')
    return result(
      Object.keys(fields(doc[field])),
      field === 'assets' ? 'Asset' : 'Skill',
    )
  const outputs = Object.keys(fields(doc.outputs))
  const modifies = ids(doc.modifies)
  if (field === 'read') {
    const available = new Set([...ids(doc.inputs), ...modifies])
    const task = path[1]
    const order = run.length ? run : tasks
    const byId = new Map(tasks.map((t) => [t.key, t]))
    const writable = new Set(outputs)
    for (const call of order) {
      if (call.key === task) break
      const earlier = byId.get(call.key)
      for (const id of ids(earlier?.options.write))
        if (writable.has(id)) available.add(id)
    }
    return result([...available], 'Artifact')
  }
  if (field === 'write') return result([...outputs, ...modifies], 'Artifact')
  if (field === 'artifact')
    return result([...outputs, ...modifies, ...ids(doc.inputs)], 'Artifact')
  return request
}
