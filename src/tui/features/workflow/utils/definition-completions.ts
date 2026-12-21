import { definitionSchemas } from '../../../../api/definition-schemas'
import type { DefinitionKind } from '../../../../api/workflow'
import type { DataContext } from './completion-data'

type Schema = {
  if?: Schema
  then?: Schema
  else?: Schema
  not?: Schema
  allOf?: Schema[]
  dependentSchemas?: Record<string, Schema>
  [keyword: string]: unknown
  $ref?: string
  $defs?: Record<string, Schema>
  type?: string
  description?: string
  enum?: unknown[]
  const?: unknown
  properties?: Record<string, Schema | boolean | undefined>
  additionalProperties?: boolean | Schema
  items?: Schema
  oneOf?: Schema[]
  anyOf?: Schema[]
  required?: string[]
}
const schemas: Record<string, Schema> = definitionSchemas
function expand(schema: Schema, kind: string): Schema[] {
  if (schema.$ref) {
    const [file, id] = schema.$ref.split('#/$defs/')
    const owner = file ? file.replace('.schema.json', '') : kind
    const target = id && schemas[owner]?.$defs?.[id]
    return target ? expand(target, owner) : []
  }
  const branches = schema.oneOf ?? schema.anyOf
  if (!branches) return [schema]
  return branches.flatMap((branch) =>
    expand(branch, kind).map((part) => ({
      ...part,
      properties: { ...schema.properties, ...part.properties },
    })),
  )
}
function children(nodes: Schema[], key: string, kind: string) {
  return nodes.flatMap((node) => {
    const child = node.properties?.[key] ?? node.additionalProperties
    return child && typeof child === 'object' ? expand(child, kind) : []
  })
}
function items(nodes: Schema[], kind: string) {
  return nodes.flatMap((node) =>
    node.items ? expand(node.items, kind) : [node],
  )
}
function values(nodes: Schema[]) {
  return [
    ...new Set(
      nodes
        .flatMap(
          (node) =>
            node.enum ??
            ('const' in node
              ? [node.const]
              : node.type === 'boolean'
                ? [true, false]
                : []),
        )
        .map(String),
    ),
  ]
}
export type CompletionKind =
  | 'Invocation'
  | 'Parameter'
  | 'Model'
  | 'Tool'
  | 'Asset'
  | 'Skill'
  | 'Property'
  | 'Enum'
  | 'Stage'
  | 'Step'
  | 'Task'
  | 'Artifact'
export type Completion = {
  prefix: string
  options: string[]
  category: CompletionKind
  reference?: 'stage' | 'step'
  data?: DataContext
  details?: Map<string, string>
}
export function ranked(options: readonly string[], prefix: string) {
  if (!prefix) return [...options]
  const search = prefix.toLowerCase()
  const matches: { item: string; score: number }[] = []
  for (const item of options) {
    const lower = item.toLowerCase()
    let last = -1,
      score = 0
    for (const c of search) {
      const index = lower.indexOf(c, last + 1)
      if (index < 0) {
        score = -1
        break
      }
      score += index === last + 1 ? 8 : lower[index - 1] === '_' ? 6 : 1
      last = index
    }
    if (score >= 0)
      matches.push({
        item,
        score: score + (lower.startsWith(search) ? 1000 : 0),
      })
  }
  return matches.sort((a, b) => b.score - a.score).map((m) => m.item)
}
export function sequenceField(kind: DefinitionKind, before: string) {
  const rows = before.trimEnd().split('\n')
  const path: string[] = []
  let depth = Infinity
  for (let i = rows.length - 1; i > 0 && depth > 0; i--) {
    const pair = rows[i]?.match(/^( *)(?:- +)?([\w.-]+):\s*$/)
    if (!pair?.[2] || pair[1] === undefined || pair[1].length >= depth) continue
    path.unshift(pair[2])
    depth = pair[1].length
  }
  let nodes: Schema[] = [definitionSchemas[kind]]
  for (const key of path) nodes = children(items(nodes, kind), key, kind)
  return nodes.length > 0 && nodes.every((node) => node.type === 'array')
}
export function completions(
  kind: DefinitionKind,
  before: string,
  after = '',
): Completion | undefined {
  const rows = before.split(/\r?\n/)
  const line = rows.pop() ?? ''
  if (
    rows.shift()?.trim() !== '---' ||
    rows.some((s) => s.trimEnd() === '---') ||
    line.includes('#')
  )
    return
  const prefix = line.match(/[\w./-]*$/)?.[0] ?? ''
  const start = line.slice(0, line.length - prefix.length)
  const parents: string[] = []
  let owner = -1
  let indent = line.length - line.trimStart().length
  for (let i = rows.length - 1; i >= 0 && indent > 0; i--) {
    const match = rows[i]?.match(/^( *)(?:- +)?([\w.-]+):/)
    if (!match || (match[1]?.length ?? 0) >= indent) continue
    if (rows[i]?.trimStart().startsWith('- ')) owner = i
    parents.push(match[2] ?? '')
    indent = match[1]?.length ?? 0
  }
  const field = start.match(/([\w-]+):\s*(?:\[[^\]]*)?$/)?.[1]
  const section = field ?? parents[0]
  let nodes: Schema[] = [definitionSchemas[kind]]
  for (const key of parents.toReversed()) {
    nodes = children(items(nodes, kind), key, kind)
  }
  if (/^\s*-\s+/.test(start)) nodes = items(nodes, kind)
  const target = field ? children(nodes, field, kind) : nodes
  if (!target.length && !parents.includes('with')) return
  if (field || /^\s*-\s+/.test(start)) {
    const choices = values(items(target, kind))
    if (choices.length)
      return { prefix, category: 'Enum', options: ranked(choices, prefix) }
  }
  const tail = after.split(/\r?\n/)
  const siblings = new Map<string, string>()
  const keys = !field && /^\s*$/.test(start)
  const depth = start.length
  function scan(lines: string[], from: number, step: number) {
    for (let i = from; i >= 0 && i < lines.length; i += step) {
      const row = lines[i] ?? ''
      if (row.trimEnd() === '---') break
      if (!row.trim() || row.trimStart().startsWith('#')) continue
      const indent = row.length - row.trimStart().length
      if (indent < depth) break
      const pair = row.match(/^\s*([\w.-]+):\s*(.*)$/)
      if (indent === depth && pair?.[1])
        siblings.set(
          pair[1],
          (pair[2] ?? '').replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, ''),
        )
    }
  }
  if (keys) {
    scan(rows, rows.length - 1, -1)
    scan(tail, 0, 1)
  }
  const sequence = /^\s*-\s*$/.test(start) || /\[[^\]]*$/.test(start)
  if (
    sequence &&
    (section === 'stages' || section === 'steps') &&
    parents.length <= 1
  ) {
    return {
      prefix,
      options: [],
      category: section === 'stages' ? 'Stage' : 'Step',
      reference: section === 'stages' ? 'stage' : 'step',
    }
  }
  const path = parents.toReversed()
  if (field) path.push(field)
  const name = path.at(-1)
  const withParams =
    (kind === 'stage' && path[0] === 'steps' && path[2] === 'with') ||
    (kind === 'flow' &&
      path[0] === 'stages' &&
      (path[2] === 'with' || (path[2] === 'overrides' && path[4] === 'with')))
  const dynamic = keys
    ? (name === 'overrides' && kind === 'flow') ||
      (name === 'with' && withParams)
    : withParams ||
      name === 'model' ||
      name === 'tool' ||
      name === 'artifact' ||
      name === 'next' ||
      (sequence &&
        (['drop', 'run_after', 'run', 'read', 'write'].includes(name ?? '') ||
          (path[0] === 'tasks' && (name === 'assets' || name === 'skills'))))
  if (dynamic) {
    let index = -1
    if (owner >= 0) {
      const level = rows[owner]?.match(/^ */)?.[0].length
      for (let i = owner; i >= 0; i--) {
        const row = rows[i] ?? ''
        if (/^\w/.test(row)) break
        if (row.match(/^( *)- /)?.[1]?.length === level) index++
      }
    }
    const used = keys
      ? [...siblings.keys()]
      : start.includes('[')
        ? (start
            .split('[')
            .at(-1)
            ?.split(',')
            .map((s) => s.trim()) ?? [])
        : []
    return {
      prefix,
      options: [],
      category: 'Property',
      data: { path, index, keys, used },
    }
  }
  if (field || !/^\s*(?:-\s+)?$/.test(start)) return
  const details = new Map<string, string>()
  for (const node of nodes) {
    const fields = node.properties ?? {}
    if (
      Object.entries(fields).some(
        ([key, schema]) =>
          typeof schema === 'object' &&
          'const' in schema &&
          siblings.has(key) &&
          siblings.get(key) !== String(schema.const),
      )
    )
      continue
    const forbidden = new Set<string>()
    const required = new Set(node.required)
    for (const rule of [
      node,
      ...(node.allOf ?? []),
      ...Object.entries(node.dependentSchemas ?? {}).flatMap(([key, schema]) =>
        siblings.has(key) ? [schema] : [],
      ),
    ]) {
      const test = rule.if
      const match =
        test?.required?.every((k) => siblings.has(k)) !== false &&
        Object.entries(test?.properties ?? {}).every(
          ([key, v]) =>
            !v ||
            typeof v === 'boolean' ||
            !('const' in v) ||
            siblings.get(key) === String(v.const),
        )
      const active = test ? (match ? rule.then : rule.else) : rule
      for (const k of active?.required ?? []) required.add(k)
      const banned = active?.not?.required ?? []
      for (const k of banned)
        if (banned.every((other) => k === other || siblings.has(other)))
          forbidden.add(k)
    }
    for (const [key, fieldSchema] of Object.entries(fields)) {
      if (!fieldSchema) continue
      const schema = fieldSchema === true ? {} : fieldSchema
      if (siblings.has(key) || forbidden.has(key)) continue
      const variants = expand(schema, kind)
      const types =
        values(variants).join(' | ') ||
        [...new Set(variants.map((v) => v.type).filter(Boolean))].join(' | ')
      const text =
        schema.description ??
        variants.find((v) => v.description)?.description ??
        types
      details.set(
        `${key}:`,
        [required.has(key) ? 'Required' : '', text].filter(Boolean).join(' - '),
      )
    }
  }
  if (!details.size) return
  return {
    prefix,
    category: 'Property',
    options: ranked([...details.keys()], prefix),
    details,
  }
}
