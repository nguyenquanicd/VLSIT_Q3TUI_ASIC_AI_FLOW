import { createHash } from 'node:crypto'
import { same } from '../../api/definition-preview'
import type { DefinitionUpdate } from '../../api/execution'
import type { SettingField } from '../../api/settings'
import type { ResolvedFlow, StepInstanceId } from '../../api/workflow'
import { type CapturedDocument, effectiveTasks } from '../definitions/resources'
import type { ExecutionStore } from '../persistence/execution-store'

function instructions(doc: CapturedDocument | undefined) {
  return doc?.content.replace(
    /^---\s*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,
    '',
  )
}
function prompt(doc: CapturedDocument | undefined, id: string) {
  const body = instructions(doc)
  const parts = body?.split(`<!-- ${id} -->`)
  const block = parts?.[1]?.split(`<!-- /${id} -->`)
  return parts?.length === 2 && block?.length === 2 ? block[0]?.trim() : null
}
export function signature(
  flow: ResolvedFlow,
  documents: CapturedDocument[],
  fields: SettingField[],
  id: string,
) {
  const resolved = flow.stages.flatMap((s) => s.steps).find((s) => s.id === id)
  if (!resolved) return null
  const { description, displayName, internetAccess, ...step } = resolved
  const stage = flow.stages.find((s) => s.steps.includes(resolved))
  const doc = documents.find(
    (d) => d.key.kind === 'step' && same(d.key, step.definition),
  )
  const system =
    stage &&
    documents.find(
      (d) => d.key.kind === 'stage' && same(d.key, stage.definition),
    )
  const tasks = effectiveTasks(resolved)
  const prompts = tasks.flatMap((t) =>
    t.type === 'llm' ? [prompt(doc, t.id)] : [],
  )
  const tools = new Set(
    tasks.flatMap((task) => (task.type === 'tool' ? [task.tool] : [])),
  )
  const bindings = fields
    .filter((f) => f.path[0] === 'tools' && tools.has(f.path[1]))
    .map(({ path, effective }) => [path, effective])
  const used = new Set([
    ...step.inputs.map((i) => i.id),
    ...step.outputs,
    ...step.modifies,
  ])
  const declarations = flow.artifacts
    .filter((a) => used.has(a.id))
    .map(({ consumers, modifiers, ...a }) => a)
  return JSON.stringify([
    { ...step, tasks, ...(internetAccess === true && { internetAccess }) },
    (doc?.resourceHashes?.[id] ?? doc?.resourceHash) || null,
    prompts.length
      ? [
          prompt(system, 'SYSTEM PROMPT'),
          { ...stage?.parameters, ...step.parameters },
          prompts,
        ]
      : null,
    bindings,
    declarations,
    flow.dependencies.filter((e) => e.to === id),
  ])
}

// A plan may skip or never reach a step. Only actual runs establish a baseline.
export function definitionUpdate(
  store: ExecutionStore,
  flow: ResolvedFlow,
  documents: CapturedDocument[],
): DefinitionUpdate | null {
  const ids = flow.stages.flatMap((stage) => stage.steps.map((step) => step.id))
  const pending = new Set(ids)
  const changes = new Map<StepInstanceId, string>()
  for (const record of store.history(flow.key)) {
    for (const { stepId } of record.runs) {
      if (!pending.delete(stepId)) continue
      const previous = signature(
        record.flow,
        record.documents ?? [],
        [],
        stepId,
      )
      const current = signature(flow, documents, [], stepId)
      if (current && previous !== current) changes.set(stepId, current)
    }
    if (!pending.size) break
  }
  if (!changes.size) return null
  const affectedSteps = ids.filter((id) => changes.has(id))
  const revision = createHash('sha256')
    .update(JSON.stringify(affectedSteps.map((id) => [id, changes.get(id)])))
    .digest('hex')
  return store.deferred(flow.key) === revision
    ? null
    : { flow: flow.key, revision, affectedSteps }
}
