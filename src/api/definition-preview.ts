import Ajv from 'ajv/dist/2020'
import { parse } from 'yaml'
import { artifactConflict } from './artifact-claims'
import { validateBranchCondition } from './branch-condition'
import type { FlowKey } from './common'
import {
  parseBranchDeclaration,
  resolveBranches,
  validateBranchGraph,
} from './definition-branches'
import { isResourcePath } from './definition-resource-path'
import { definitionSchemas } from './definition-schemas'
import { stageParameters, stageSelected } from './stage-condition'
import type {
  AuthoredNext,
  DefinitionDocument,
  DefinitionDraft,
  DefinitionKey,
  Diagnostic,
  Parameters,
  ParameterValue,
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedInvocation,
  ResolvedStep,
  ResolvedTask,
  StageDeclaration,
  StepDeclaration,
  StepDependency,
  StepInstanceId,
} from './workflow'

export function same(a: FlowKey, b: FlowKey): boolean {
  return (
    a.id === b.id &&
    a.source.kind === b.source.kind &&
    (a.source.kind !== 'site' ||
      (b.source.kind === 'site' && a.source.siteId === b.source.siteId))
  )
}

const validator = new Ajv({ strict: false })
for (const [kind, schema] of Object.entries(definitionSchemas)) {
  validator.addSchema(schema, `${kind}.schema.json`)
}

type Fields = Record<string, unknown>
function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
// Keep the resolved source local to the collector without changing the wire format.
const owners = new WeakMap<Diagnostic, DefinitionKey>()
export function diagnosticDefinition(diagnostic: Diagnostic) {
  return owners.get(diagnostic)
}

class DefinitionProblem extends Error {
  constructor(
    message: string,
    readonly definition: DefinitionKey,
    readonly location: Diagnostic['location'],
  ) {
    super(message)
  }
}

function fieldProblem(
  message: string,
  doc:
    | (Pick<DefinitionDocument, 'content' | 'key'> & { path?: string })
    | undefined,
  field: string,
): never {
  if (!doc) problem(message)
  const row = doc.content
    .split(/\r?\n/)
    .findIndex((line) => line.startsWith(`${field}:`))
  throw new DefinitionProblem(message, doc.key, {
    path: doc.path ?? doc.key.id,
    line: Math.max(1, row + 1),
    column: 1,
  })
}

function validatePrompts(
  doc: DefinitionDocument,
  ids: string[],
  owner: string,
) {
  if (!ids.length) return
  const rows = doc.content.split(/\r?\n/)
  const bodyStart = rows.findIndex((s, i) => i > 0 && s.trimEnd() === '---') + 1
  const body = rows.slice(bodyStart).join('\n')
  const fail = (id: string, reason: string, offset: number): never => {
    const message = `${owner}: ${reason} prompt block for ${id}.`
    if (offset < 0)
      fieldProblem(message, doc, doc.key.kind === 'stage' ? 'steps' : 'tasks')
    const lines = body.slice(0, offset).split('\n')
    throw new DefinitionProblem(message, doc.key, {
      path: doc.path,
      line: bodyStart + lines.length,
      column: (lines.at(-1)?.length ?? 0) + 1,
    })
  }
  const blocks = ids.map((id) => {
    // Use the exact delimiters recognized by the model runner.
    const start = `<!-- ${id} -->`
    const end = `<!-- /${id} -->`
    const open = body.indexOf(start)
    const close = body.indexOf(end)
    if (open < 0 || close < 0)
      fail(
        id,
        open < 0 && close < 0 ? 'Missing' : 'Unpaired',
        Math.max(open, close),
      )
    const duplicateOpen = body.indexOf(start, open + start.length)
    const duplicateClose = body.indexOf(end, close + end.length)
    if (duplicateOpen >= 0 || duplicateClose >= 0)
      fail(id, 'Duplicate', duplicateOpen >= 0 ? duplicateOpen : duplicateClose)
    if (close < open) fail(id, 'Misordered', close)
    if (!body.slice(open + start.length, close).trim()) fail(id, 'Empty', open)
    return { id, open, end: close + end.length }
  })
  blocks.sort((a, b) => a.open - b.open)
  let previousEnd = 0
  for (const { id, open, end } of blocks) {
    if (open < previousEnd) fail(id, 'Overlapping', open)
    previousEnd = end
  }
}

function problem(message: string): never {
  throw Error(message)
}
function text(v: unknown, label: string) {
  return typeof v === 'string' && v.trim() ? v : problem(`Expected ${label}.`)
}
function entries(value: unknown, label: string, checkDuplicates = true) {
  if (!Array.isArray(value)) problem(`Expected a ${label} list.`)
  const seen = new Set<string>()
  return value.map((v: unknown) => {
    const name =
      typeof v === 'string'
        ? v
        : record(v) && Object.keys(v).length === 1
          ? Object.keys(v)[0]
          : undefined
    if (!name) problem(`Invalid ${label} entry.`)
    const fields: unknown = record(v) ? (v[name] ?? {}) : {}
    if (!record(fields)) problem(`Invalid settings for ${name}.`)
    const id =
      fields.as === undefined ? name : text(fields.as, 'an instance ID')
    if (checkDuplicates) {
      if (seen.has(id)) problem(`Duplicate ${label} ID: ${id}.`)
      seen.add(id)
    }
    return { id, name, fields }
  })
}
function settings(value: unknown): Parameters {
  if (value === undefined) return {}
  if (!record(value)) problem('Expected a parameter mapping.')
  return value as Record<string, ParameterValue>
}
function parameters(declarations: Fields, assigned: Parameters) {
  const values = stageParameters(declarations, assigned)
  for (const name of Object.keys(assigned)) {
    if (!values.has(name)) problem(`Unknown parameter: ${name}.`)
  }
  for (const [name, value] of values) {
    const config = declarations[name]
    if (!record(config)) problem(`Invalid parameter: ${name}.`)
    if (value === undefined) {
      if (config.required) problem(`Missing parameter: ${name}.`)
      values.delete(name)
      continue
    }
    if (config.required && Object.hasOwn(config, 'default'))
      problem(`Required parameter has a default: ${name}.`)
    const schema = parameterSchema(config)
    const valid = validator.validate(schema, value)
    validator.removeSchema(schema)
    if (!valid) problem(`Invalid parameter: ${name}.`)
  }
  return values as Map<string, ParameterValue>
}

function parameterSchema(config: Fields): Fields {
  const schema = { ...config }
  delete schema.required
  if (record(config.items)) schema.items = parameterSchema(config.items)
  if (record(config.properties)) {
    const fields = Object.entries(config.properties)
    schema.properties = Object.fromEntries(
      fields.map(([id, value]) => [id, parameterSchema(settings(value))]),
    )
    schema.required = fields
      .filter(([, value]) => record(value) && value.required)
      .map(([id]) => id)
  }
  return schema
}

function forward(values: Parameters, params: Map<string, ParameterValue>) {
  const result = new Map<string, ParameterValue>()
  for (const [name, value] of Object.entries(values)) {
    const ref =
      typeof value === 'string' && /^\{\{([^{}]+)\}\}$/.exec(value)?.[1]
    const resolved = ref ? params.get(ref) : value
    if (resolved !== undefined) result.set(name, resolved)
  }
  return Object.fromEntries(result)
}

function stage(fields: Fields): StageDeclaration {
  return {
    steps: entries(fields.steps, 'steps').map(({ id, name, fields: f }) => {
      const gate = f.gate === undefined ? undefined : text(f.gate, 'a gate')
      return {
        id,
        step: name,
        with: settings(f.with),
        gate,
        when: f.when === undefined ? undefined : text(f.when, 'a condition'),
        ...(f.next === undefined ? {} : { next: parseNext(f.next, id) }),
      }
    }),
  }
}
function parseNext(
  value: unknown,
  id: string,
  doc?: DefinitionDocument,
  field = 'steps',
) {
  try {
    return parseBranchDeclaration(value)
  } catch (error) {
    return fieldProblem(
      `${id}.next: ${error instanceof Error ? error.message : 'Invalid next.'}`,
      doc,
      field,
    )
  }
}
function step(
  fields: Fields,
  doc: DefinitionDocument,
  base?: StepDeclaration,
  context?: { stepId: StepInstanceId; values: Map<string, ParameterValue> },
): StepDeclaration {
  const internetAccess = fields.internet_access === true
  const tasks = entries(fields.tasks ?? [], 'tasks').map(
    ({ name: id, fields: f }): ResolvedTask => {
      const prev = base?.tasks.find((t) => t.id === id)
      const common = {
        id,
        read: Array.isArray(f.read) ? f.read.map(String) : (prev?.read ?? []),
        write:
          f.write === undefined
            ? (prev?.write ?? [])
            : entries(f.write, 'write').map(({ name, fields }) => ({
                artifactId: name,
                from:
                  fields.from === 'response'
                    ? ('response' as const)
                    : ('direct' as const),
              })),
        arguments: settings(f.with),
      }
      if (f.type === 'tool')
        return { ...common, type: 'tool', tool: text(f.tool, 'a tool ID') }
      return {
        ...common,
        type: 'llm',
        assets: Array.isArray(f.assets) ? f.assets.map(String) : [],
        skills: Array.isArray(f.skills) ? f.skills.map(String) : [],
        outputSchema:
          typeof f.output_schema === 'string' ? f.output_schema : undefined,
        outputFormat:
          f.output_format === 'json'
            ? 'json'
            : f.output_format === 'text'
              ? 'text'
              : 'markdown',
      }
    },
  )
  validatePrompts(
    doc,
    tasks.filter((task) => task.type === 'llm').map((task) => task.id),
    `Step ${context?.stepId ?? doc.key.id}`,
  )
  if (fields.runner === 'extension')
    return { tasks, taskFlow: { runner: 'extension' }, internetAccess }
  const declared = entries(
    fields.run === undefined ? tasks.map((t) => t.id) : fields.run,
    'run',
    false,
  )
  const runProblem = (id: string, message: string): never =>
    fieldProblem(
      `${context ? `${context.stepId} ` : ''}run.${id}: ${message}`,
      doc,
      'run',
    )
  const run = context
    ? declared.filter(({ id, fields }) => {
        try {
          return stageSelected(
            typeof fields.when === 'string' ? fields.when : undefined,
            context.values,
          )
        } catch (error) {
          return runProblem(
            id,
            error instanceof Error ? error.message : 'Invalid condition.',
          )
        }
      })
    : declared
  // A standalone preview shows declarations, not a parameterized execution.
  // Only flow resolution knows which conditional entries to validate together.
  const needsValidation = (fields: Fields) =>
    context !== undefined || fields.when === undefined
  const seen = new Set<string>()
  for (const { id, fields } of run) {
    if (!needsValidation(fields)) continue
    if (seen.has(id)) runProblem(id, `Duplicate run ID: ${id}.`)
    seen.add(id)
  }
  const targets = new Set(run.map(({ id }) => id))
  const invocations = run.map(
    ({ id, name, fields: f }, i): ResolvedInvocation => {
      const next = f.next === undefined ? (run[i + 1]?.id ?? null) : f.next
      if (needsValidation(f)) {
        const task = tasks.find((t) => t.id === name)
        if (!task) runProblem(id, `Unknown task: ${name}.`)
        else if (Array.isArray(next) && task.type !== 'llm')
          runProblem(id, 'Only an LLM task may declare a successor list.')
        if (f.next !== undefined)
          for (const to of Array.isArray(f.next) ? f.next : [f.next])
            if (typeof to !== 'string' || !targets.has(to))
              runProblem(id, `Unknown successor: ${String(to)}.`)
      }
      return {
        id,
        taskId: name,
        arguments: settings(f.with),
        next: next as ResolvedInvocation['next'],
      }
    },
  )
  return { tasks, taskFlow: { runner: 'builtin', invocations }, internetAccess }
}

function activeTasks({ tasks, taskFlow }: StepDeclaration) {
  if (taskFlow.runner === 'extension') return tasks
  const active = new Set(taskFlow.invocations.map(({ taskId }) => taskId))
  return tasks.filter((task) => active.has(task.id))
}

function checkPartialSubstitution(
  step: ResolvedStep,
  artifacts: ReadonlyMap<string, ResolvedArtifact>,
  doc: DefinitionDocument | undefined,
) {
  if (step.taskFlow.runner !== 'builtin') return
  const replaced = new Set(
    step.outputs.filter((id) => artifacts.get(id)?.source.kind === 'supplied'),
  )
  if (replaced.size === 0 || replaced.size === step.outputs.length) return
  const remaining = new Set(step.outputs.filter((id) => !replaced.has(id)))
  const { invocations } = step.taskFlow
  const entry = invocations[0]
  if (!entry) return
  const byId = new Map(
    invocations.map((invocation) => [invocation.id, invocation]),
  )
  function canFinish(start: string, omit?: string) {
    const visited = new Set<string>()
    const pending = [start]
    for (const id of pending) {
      if (id === omit || visited.has(id)) continue
      visited.add(id)
      const invocation = byId.get(id)
      if (!invocation) continue
      const { next } = invocation
      if (next === null) return true
      if (Array.isArray(next)) pending.push(...next)
      else pending.push(next)
    }
    return false
  }
  const terminates = canFinish(entry.id)
  const predecessors = new Map<string, string[]>()
  const successorCounts = new Map<string, number>()
  if (!terminates)
    for (const { id, next } of invocations) {
      const successors = Array.isArray(next) ? next : next ? [next] : []
      successorCounts.set(id, successors.length)
      for (const target of successors) {
        const incoming = predecessors.get(target)
        if (incoming) incoming.push(id)
        else predecessors.set(target, [id])
      }
    }
  // In a nonterminating graph, an invocation is unavoidable only if every
  // route leads to it. Seed only that writer: bypass cycles and terminals
  // never enter this set by vacuous propagation.
  function unavoidable(start: string, writer: string) {
    const pending = [writer]
    const seen = new Set(pending)
    const counts = new Map(successorCounts)
    for (const id of pending) {
      if (id === start) return true
      for (const source of predecessors.get(id) ?? []) {
        if (seen.has(source)) continue
        const count = (counts.get(source) ?? 0) - 1
        counts.set(source, count)
        if (count === 0) {
          seen.add(source)
          pending.push(source)
        }
      }
    }
    return false
  }
  for (const invocation of invocations) {
    const task = step.tasks.find(({ id }) => id === invocation.taskId)
    if (!task?.write.some(({ artifactId }) => remaining.has(artifactId)))
      continue
    const supplied = task.write.find(({ artifactId }) =>
      replaced.has(artifactId),
    )
    if (
      supplied &&
      (terminates
        ? !canFinish(entry.id, invocation.id)
        : unavoidable(entry.id, invocation.id))
    )
      fieldProblem(
        `${step.id} run.${invocation.id}: Cannot write supplied artifact ${supplied.artifactId} while generating remaining outputs.`,
        doc,
        'run',
      )
  }
}

export function inspect<T>(
  doc: DefinitionDraft & { path?: string },
  read: (fields: Fields) => T,
  validateSchema = true,
) {
  const location = { path: doc.path ?? doc.key.id, line: 1, column: 1 }
  const diagnostics: Diagnostic[] = []
  try {
    const rows = doc.content.split(/\r?\n/)
    if (rows[0]?.trimEnd() !== '---')
      problem('Expected opening --- for YAML frontmatter.')
    const end = rows.findIndex((s, i) => i > 0 && s.trimEnd() === '---')
    if (end < 0) {
      location.line = rows.length
      problem('Missing closing --- for YAML frontmatter.')
    }
    let data: unknown
    try {
      data = parse(rows.slice(1, end).join('\n'), { maxAliasCount: 50 })
    } catch (e) {
      const pos = (e as { linePos?: { line: number; col: number }[] })
        .linePos?.[0]
      const line = pos?.line
      location.column = pos?.col ?? 1
      location.line = Math.min(end, Math.max(2, (line || 1) + 1))
      problem('Invalid YAML frontmatter.')
    }
    if (!record(data)) problem('Expected a YAML mapping.')
    if (validateSchema && doc.key.kind === 'step') {
      for (const kind of ['assets', 'skills'] as const) {
        const declarations = data[kind]
        if (!record(declarations)) continue // The schema checks the mapping.
        for (const [id, path] of Object.entries(declarations)) {
          if (!isResourcePath(kind, path))
            fieldProblem(
              `${kind}.${id}: Expected ${
                kind === 'skills'
                  ? 'skills/<directory>/SKILL.md with one safe directory'
                  : 'a safe relative file path'
              }.`,
              doc,
              kind,
            )
        }
      }
    }
    const validate = validator.getSchema(`${doc.key.kind}.schema.json`)
    if (!validate) problem('Missing definition schema.')
    if (validateSchema && !validate(data)) {
      const error = validate.errors?.toSorted(
        (a, b) => b.instancePath.length - a.instancePath.length,
      )[0]
      const path = error?.instancePath.slice(1).split('/').filter(Boolean) ?? []
      const key =
        error?.params.additionalProperty ?? error?.params.missingProperty
      if (typeof key === 'string') path.push(key)
      const row = rows.findIndex((s) => s.startsWith(`${path[0]}:`))
      if (row > 0) location.line = row + 1
      problem(
        [path.join('.'), error?.message ?? 'Invalid frontmatter.']
          .filter(Boolean)
          .join(' '),
      )
    }
    const field = { flow: 'stages', stage: 'steps', step: 'tasks' }[
      doc.key.kind
    ]
    location.line = Math.max(
      2,
      rows.findIndex((s) => s.startsWith(`${field}:`)) + 1,
    )
    return { resolved: read(data), diagnostics }
  } catch (e) {
    const diagnostic: Diagnostic = {
      severity: 'error',
      code: 'INVALID_DEFINITION',
      message: e instanceof Error ? e.message : 'Invalid definition',
      location: e instanceof DefinitionProblem ? e.location : location,
    }
    if (e instanceof DefinitionProblem) owners.set(diagnostic, e.definition)
    diagnostics.push(diagnostic)
    return { resolved: null, diagnostics }
  }
}
export function overlay(
  doc: DefinitionDocument,
  drafts: DefinitionDraft[] = [],
) {
  const draft = drafts.find(
    (d) => d.key.kind === doc.key.kind && same(d.key, doc.key),
  )
  return draft ? { ...doc, content: draft.content } : doc
}
export function previewStage(doc: DefinitionDocument, ids: Set<string>) {
  return inspect(doc, (data) => {
    const result = stage(data)
    for (const item of result.steps)
      if (!ids.has(item.step)) problem(`Unknown step: ${item.step}.`)
    return result
  })
}
export function previewStep(doc: DefinitionDocument, base?: StepDeclaration) {
  return inspect(doc, (data) => step(data, doc, base))
}
function lookup(
  files: DefinitionDocument[],
  owner: DefinitionKey,
  kind: 'stage' | 'step',
  name: string,
) {
  const options = files.filter((d) => d.key.kind === kind && d.key.id === name)
  const source = owner.source
  if (source.kind === 'site') {
    const local = files.find(
      (d) =>
        d.key.kind === kind &&
        d.key.source.kind === 'site' &&
        d.key.source.siteId === source.siteId &&
        (d.siteName !== undefined
          ? d.siteName === name && d.key.id !== name
          : d.key.id === name || d.key.id === `${source.siteId}-${name}`),
    )
    if (local) return local
  }
  return (
    options.find(
      (d) =>
        d.key.source.kind === 'project' ||
        (d.key.source.kind === 'site' &&
          d.key.source.siteId.startsWith('project:')),
    ) ?? options[0]
  )
}
export function dependentsOf(files: DefinitionDocument[], key: DefinitionKey) {
  if (key.kind === 'flow') return []
  const kind = key.kind
  return files.filter((doc) => {
    if (doc.key.kind !== (kind === 'stage' ? 'flow' : 'stage')) return false
    const field = kind === 'stage' ? 'stages' : 'steps'
    return (
      inspect(
        doc,
        (data) =>
          entries(data[field], field).some(({ name }) => {
            const target = lookup(files, doc.key, kind, name)
            return target && same(target.key, key)
          }),
        false,
      ).resolved === true
    )
  })
}
export function previewFlow(
  doc: DefinitionDocument,
  base: ResolvedFlow,
  files: DefinitionDocument[],
  drafts?: DefinitionDraft[],
) {
  const flowDoc = overlay(doc, drafts)
  return inspect(flowDoc, (fields) => {
    const after: StepDependency[] = []
    const order: StepDependency[] = []
    const outputs = new Map<StepInstanceId, Fields>()
    const declaredInputs = new Set<StepInstanceId>()
    const explicitInvalidation = new Map<StepInstanceId, Set<string>>()
    const stepFiles = new Map<StepInstanceId, DefinitionDocument>()
    const branches = new Map<
      StepInstanceId,
      { next: AuthoredNext; doc: DefinitionDocument; field: string }
    >()
    const stages = entries(fields.stages, 'stages').map(
      ({ name, id, fields: f }) => {
        const file = lookup(files, doc.key, 'stage', name)
        const original = base.stages.find(
          (s) => file && same(s.definition, file.key),
        )
        if (!file) problem(`Missing stage: ${name}.`)
        const stageDoc = overlay(file, drafts)
        const declared = inspect(stageDoc, (data) => {
          const { steps } = stage(data)
          const params = parameters(settings(data.params), settings(f.with))
          return {
            name: String(data.display_name ?? name),
            steps,
            params,
            selected: steps.filter((s) => stageSelected(s.when, params)),
          }
        })
        if (!declared.resolved)
          throw new DefinitionProblem(
            `Invalid stage: ${name}. ${declared.diagnostics[0]?.message ?? ''}`,
            file.key,
            declared.diagnostics[0]?.location,
          )
        const drop = f.drop ?? []
        if (
          !Array.isArray(drop) ||
          drop.some((v) => !declared.resolved?.steps.some((s) => s.id === v))
        )
          problem(`Invalid drop in ${id}.`)
        const { params } = declared.resolved
        const activeSteps = declared.resolved.selected.filter(
          (s) => !drop.includes(s.id),
        )
        if (record(f.overrides))
          for (const key of Object.keys(f.overrides)) {
            if (!activeSteps.some((s) => s.id === key))
              problem(`Inactive override: ${key}`)
          }
        const steps = activeSteps.map((s): ResolvedStep => {
          const stepFile = lookup(files, file.key, 'step', s.step)
          if (!stepFile)
            fieldProblem(`Missing step: ${s.step}.`, stageDoc, 'steps')
          const item: ResolvedStep = original?.steps.find((t) =>
            same(t.definition, stepFile.key),
          ) ?? {
            id: `${name}.${s.step}`,
            definition: { ...stepFile.key, kind: 'step' },
            path: stepFile.path,
            displayName: stepFile.displayName,
            parameters: {},
            inputs: [],
            outputs: [],
            modifies: [],
            checks: [],
            gate: 'manual',
            model: null,
            tasks: [],
            taskFlow: { runner: 'builtin', invocations: [] },
          }
          const stepId: StepInstanceId = `${id}.${s.id}`
          const draft = overlay(stepFile, drafts)
          stepFiles.set(stepId, draft)
          const override = record(f.overrides) ? f.overrides[s.id] : undefined
          const info = inspect(draft, (data) => {
            const values = parameters(settings(data.params), {
              ...forward(s.with ?? {}, params),
              ...(record(override) ? settings(override.with) : {}),
            })
            const active = (fields: Fields) =>
              stageSelected(
                typeof fields.when === 'string' ? fields.when : undefined,
                values,
              )
            function artifact(name: string) {
              if (!name.includes('{{')) return name
              const ref = /^\{\{([^{}]+)\}\}$/.exec(name)?.[1]
              return text(
                ref && values.get(ref),
                `artifact parameter ${name} in ${stepId}`,
              )
            }
            const declaration = step(data, draft, item, { stepId, values })
            const generated = new Map<string, Fields>()
            if (record(data.outputs)) {
              for (const [key, output] of Object.entries(data.outputs)) {
                if (!record(output) || !active(output)) continue
                const id = artifact(key)
                if (generated.has(id))
                  problem(`Duplicate output ${id} in ${stepId}.`)
                generated.set(id, {
                  ...output,
                  paths: (output.paths as string[]).map(artifact),
                })
              }
              outputs.set(stepId, Object.fromEntries(generated))
            }
            const inputs =
              data.inputs === undefined
                ? item.inputs.map(({ id, required, invalidateOnChange }) => ({
                    id,
                    required,
                    invalidateOnChange,
                  }))
                : entries(data.inputs, 'inputs')
                    .filter((e) => active(e.fields))
                    .map(({ name, fields }) => {
                      const id = artifact(name)
                      if (fields.invalidate_on_change === true) {
                        const declared =
                          explicitInvalidation.get(stepId) ?? new Set<string>()
                        declared.add(id)
                        explicitInvalidation.set(stepId, declared)
                      }
                      return {
                        id,
                        required: fields.required !== false,
                        invalidateOnChange:
                          fields.invalidate_on_change !== false,
                      }
                    })
            const outputIds = record(data.outputs)
              ? [...generated.keys()]
              : item.outputs
            const modifies =
              data.modifies === undefined
                ? item.modifies
                : entries(data.modifies, 'modifies')
                    .filter((e) => active(e.fields))
                    .map((e) => artifact(e.name))
            const writable = new Set([...outputIds, ...modifies])
            const readable = new Set([
              ...writable,
              ...inputs.map((input) => input.id),
            ])
            for (const task of activeTasks(declaration)) {
              const resolveAccess = (name: string, field: 'read' | 'write') => {
                const label = `${stepId} tasks.${task.id}.${field}`
                let id: string
                try {
                  id = artifact(name)
                } catch (error) {
                  fieldProblem(
                    `${label}: ${error instanceof Error ? error.message : 'Invalid artifact parameter.'}`,
                    draft,
                    'tasks',
                  )
                }
                const scope = field === 'read' ? readable : writable
                if (!scope.has(id))
                  fieldProblem(
                    `${label}: Artifact ${id} is outside the step's ${field} scope.`,
                    draft,
                    'tasks',
                  )
                return id
              }
              task.read = task.read.map((name) => resolveAccess(name, 'read'))
              task.write = task.write.map((write) => ({
                ...write,
                artifactId: resolveAccess(write.artifactId, 'write'),
              }))
            }
            if (data.inputs !== undefined) declaredInputs.add(stepId)
            return {
              displayName: String(data.display_name ?? item.displayName),
              description: String(data.description ?? item.description ?? ''),
              ...declaration,
              parameters: { ...item.parameters, ...Object.fromEntries(values) },
              checks: Array.isArray(data.pass)
                ? (data.pass
                    .filter(active)
                    .map(({ when, on_fail, ...check }) => ({
                      ...check,
                      onFail: on_fail ?? 'fail',
                      ...(typeof check.artifact === 'string'
                        ? { artifact: artifact(check.artifact) }
                        : {}),
                      ...(['tool', 'json'].includes(check.kind)
                        ? { measure: check.measure ?? 'value' }
                        : {}),
                    })) as ResolvedStep['checks'])
                : item.checks,
              gate: (data.gate ?? item.gate) as ResolvedStep['gate'],
              model: typeof data.model === 'string' ? data.model : item.model,
              inputs,
              outputs: outputIds,
              modifies,
            }
          })
          if (!info.resolved)
            throw new DefinitionProblem(
              `Invalid step: ${s.step}. ${info.diagnostics[0]?.message ?? ''}`,
              stepFile.key,
              info.diagnostics[0]?.location,
            )
          if (record(override) && override.run_after !== undefined) {
            if (!Array.isArray(override.run_after))
              problem('Expected a run_after list.')
            for (const ref of override.run_after) {
              const from = text(ref, 'a step reference')
              after.push({
                from: from as StepInstanceId,
                to: stepId,
                reason: 'run_after',
              })
            }
          }
          const gate = record(override) ? (override.gate ?? s.gate) : s.gate
          if (record(override) && override.next !== undefined)
            branches.set(stepId, {
              next: parseNext(override.next, stepId, flowDoc, 'stages'),
              doc: flowDoc,
              field: 'stages',
            })
          else if (s.next !== undefined)
            branches.set(stepId, {
              next: s.next,
              doc: stageDoc,
              field: 'steps',
            })
          const { next: _previousNext, ...prior } = item
          return {
            ...prior,
            ...info.resolved,
            id: stepId,
            gate: (gate ?? info.resolved.gate) as ResolvedStep['gate'],
            model:
              record(override) && typeof override.model === 'string'
                ? override.model
                : info.resolved.model,
          }
        })
        if (
          steps.some((step) =>
            activeTasks(step).some((task) => task.type === 'llm'),
          )
        )
          validatePrompts(stageDoc, ['SYSTEM PROMPT'], `Stage ${id}`)
        // Retain the parallel lanes of a seeded stage. Authored sequences
        // and edits to the order use the surviving adjacent instances.
        const declaredOrder =
          !original?.steps.every(
            (item, i) =>
              item.definition.id === declared.resolved?.steps[i]?.step,
          ) || original.steps.length !== declared.resolved.steps.length
        const sequential =
          declaredOrder ||
          !original ||
          base.dependencies.some(
            (edge) =>
              edge.reason === 'stage_order' &&
              edge.from.startsWith(`${original.id}.`),
          )
        if (sequential)
          for (const [i, current] of steps.entries()) {
            const previous = steps[i - 1]
            if (previous)
              order.push({
                from: previous.id,
                to: current.id,
                reason: 'stage_order',
              })
          }
        return {
          ...original,
          parameters: {
            ...original?.parameters,
            ...Object.fromEntries(params),
          },
          definition: { ...file.key, kind: 'stage' as const },
          id,
          displayName: declared.resolved.name,
          steps,
        }
      },
    )
    const steps = stages.flatMap((stage) => stage.steps)
    if (!steps.length) problem('A flow needs at least one active step.')
    const ids = new Set(steps.map((step) => step.id))
    const short = Map.groupBy([...ids], (id) => id.slice(id.indexOf('.') + 1))
    for (const step of steps) {
      const declaration = branches.get(step.id)
      if (!declaration) continue
      try {
        step.next = resolveBranches(declaration.next, (ref) => {
          if (ref === '$end' || ref === '$fail') return ref
          if (ref.includes('.') && ids.has(ref as StepInstanceId))
            return ref as StepInstanceId
          const matches = short.get(ref) ?? []
          if (matches.length > 1)
            problem(`Ambiguous target ${ref}: ${matches.join(', ')}.`)
          return matches[0] ?? problem(`Unknown or inactive target ${ref}.`)
        })
        for (const branch of step.next)
          if (branch.when !== undefined)
            validateBranchCondition(branch.when, step)
      } catch (error) {
        fieldProblem(
          `${step.id}.next: ${error instanceof Error ? error.message : 'Invalid next.'}`,
          declaration.doc,
          declaration.field,
        )
      }
    }
    for (const edge of after) {
      if (!edge.from.includes('.')) {
        const matches = short.get(edge.from) ?? []
        if (matches.length > 1)
          problem(`Ambiguous run_after ${edge.from}: ${matches.join(', ')}.`)
        edge.from = matches[0] ?? edge.from
      }
      if (!ids.has(edge.from) || edge.from === edge.to)
        problem(`Invalid run_after: ${edge.from}.`)
    }
    const producers = new Map<string, StepInstanceId>()
    for (const step of steps)
      for (const output of step.outputs) {
        const conflict = producers.get(output)
        if (conflict)
          problem(`Duplicate output ${output}: ${conflict}, ${step.id}.`)
        producers.set(output, step.id)
      }
    const artifacts = new Map<string, ResolvedArtifact>()
    if (record(fields.sources))
      for (const [id, value] of Object.entries(fields.sources)) {
        if (!record(value)) continue
        artifacts.set(id, {
          id,
          paths: value.paths as string[],
          excludes: (value.excludes ?? []) as string[],
          source: { kind: 'supplied', writable: value.writable === true },
          modifiers: [],
          consumers: [],
        })
      }
    for (const [id, stepId] of producers) {
      const output =
        outputs.get(stepId)?.[id] ?? base.artifacts.find((a) => a.id === id)
      if (!record(output)) continue
      const supplied = artifacts.get(id)
      if (supplied) {
        if (typeof output.schema === 'string') supplied.schema = output.schema
        if (output.view) supplied.view = output.view as ResolvedArtifact['view']
        continue
      }
      artifacts.set(id, {
        id,
        paths: output.paths as string[],
        excludes: (output.excludes ?? []) as string[],
        schema: typeof output.schema === 'string' ? output.schema : undefined,
        view: output.view as ResolvedArtifact['view'],
        source: {
          kind: 'output',
          stepId,
          mode: output.mode === 'seed' ? 'seed' : 'create',
        },
        modifiers: [],
        consumers: [],
      })
    }
    const dependencies: StepDependency[] = []
    const validators = new Map<string, StepInstanceId>()
    for (const step of steps) {
      checkPartialSubstitution(step, artifacts, stepFiles.get(step.id))
      // The declaring step validates these bytes without owning their writes.
      for (const id of step.outputs)
        if (
          artifacts.get(id)?.source.kind === 'supplied' &&
          !step.modifies.includes(id)
        )
          validators.set(id, step.id)
      for (const id of step.modifies) {
        const artifact = artifacts.get(id)
        if (!artifact)
          fieldProblem(
            `Missing modified artifact ${id} for ${step.id}.`,
            stepFiles.get(step.id),
            'modifies',
          )
        if (artifact.source.kind === 'supplied' && !artifact.source.writable)
          fieldProblem(
            `Cannot modify read-only artifact ${id} in ${step.id}.`,
            stepFiles.get(step.id),
            'modifies',
          )
        artifact.modifiers.push(step.id)
      }
      for (const input of step.inputs) {
        const artifact = artifacts.get(input.id)
        if (!artifact && input.required && declaredInputs.has(step.id))
          fieldProblem(
            `Missing input ${input.id} for ${step.id}.`,
            stepFiles.get(step.id),
            'inputs',
          )
        artifact?.consumers.push(step.id)
      }
    }
    dependencies.push(...order, ...after)
    for (const artifact of artifacts.values()) {
      const validator = validators.get(artifact.id)
      const from =
        artifact.source.kind === 'output' ? artifact.source.stepId : validator
      if (!from) continue
      for (const to of new Set([
        ...artifact.modifiers,
        ...artifact.consumers,
      ])) {
        if (to === validator) continue
        dependencies.push({
          from,
          to,
          reason: 'artifact',
          artifactId: artifact.id,
        })
      }
    }
    orderModifiers(artifacts.values(), dependencies, validators)
    validateBranchGraph(steps, dependencies, {
      feedback(step, id, from) {
        const input = step.inputs.find((input) => input.id === id)
        if (!input || input.required || step.modifies.includes(id))
          fieldProblem(
            `Feedback ${id} from ${from} to ${step.id} must be an optional input.`,
            stepFiles.get(step.id),
            'inputs',
          )
        if (explicitInvalidation.get(step.id)?.has(id))
          fieldProblem(
            `Feedback ${id} in ${step.id} cannot set invalidate_on_change: true.`,
            stepFiles.get(step.id),
            'inputs',
          )
        input.invalidateOnChange = false
        // Last-modifier edges are appended after the initial producer edge;
        // graph validation visits them first.
        input.feedbackFrom ??= from
      },
      bypass(source, consumer, id, from) {
        const branch = branches.get(source)
        fieldProblem(
          `${source}.next can bypass ${from}, which supplies required input ${id} for ${consumer}.`,
          branch?.doc,
          branch?.field ?? 'stages',
        )
      },
    })
    // Traverse incoming and outgoing constraints in declaration order.
    const positions = new Map(steps.map((step, i) => [step.id, i]))
    dependencies.sort(
      (left, right) =>
        (positions.get(left.to) ?? 0) - (positions.get(right.to) ?? 0),
    )
    checkCycles(ids, dependencies)
    const conflict = artifactConflict(artifacts.values())
    if (conflict)
      fieldProblem(
        conflict.message,
        stepFiles.get(conflict.writer),
        conflict.field,
      )
    return {
      ...base,
      displayName: String(fields.display_name ?? doc.key.id),
      stages,
      artifacts: [...artifacts.values()],
      dependencies,
    }
  })
}

function orderModifiers(
  artifacts: Iterable<ResolvedArtifact>,
  edges: StepDependency[],
  validators: ReadonlyMap<string, StepInstanceId>,
) {
  const outgoing = Map.groupBy(edges, (edge) => edge.from)
  function precedes(from: StepInstanceId, to: StepInstanceId) {
    const seen = new Set([from])
    for (const id of seen) {
      for (const edge of outgoing.get(id) ?? []) {
        if (edge.to === to) return true
        seen.add(edge.to)
      }
    }
    return false
  }
  for (const { id, modifiers, consumers } of artifacts) {
    modifiers.sort((a, b) => (precedes(a, b) ? -1 : precedes(b, a) ? 1 : 0))
    for (const [i, current] of modifiers.entries()) {
      const before = modifiers[i - 1]
      if (before && !precedes(before, current))
        problem(`Unordered modifiers of ${id}: ${before}, ${current}.`)
    }
    const last = modifiers.at(-1)
    if (!last) continue
    for (const to of consumers) {
      // A supplied output's validator reads the selection before modification.
      if (to !== validators.get(id) && !modifiers.includes(to))
        edges.push({ from: last, to, reason: 'artifact', artifactId: id })
    }
  }
}

function checkCycles(ids: Set<StepInstanceId>, edges: StepDependency[]) {
  const outgoing = Map.groupBy(edges, (edge) => edge.from)
  const incoming = new Map([...ids].map((id) => [id, 0]))
  for (const edge of edges)
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  const ready = [...ids].filter((id) => incoming.get(id) === 0)
  for (const id of ready) {
    for (const edge of outgoing.get(id) ?? []) {
      const next = (incoming.get(edge.to) ?? 0) - 1
      incoming.set(edge.to, next)
      if (!next) ready.push(edge.to)
    }
  }
  if (ready.length !== ids.size) problem('Dependency cycle in flow.')
}
