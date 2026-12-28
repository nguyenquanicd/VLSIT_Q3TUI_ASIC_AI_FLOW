import type { ResolvedStep } from './workflow'

export type BranchScalar = string | number | boolean | null
type ScalarType = 'string' | 'number' | 'boolean' | 'null'
type ArtifactScope = 'inputs' | 'outputs' | 'modifies'

export type BranchOperand =
  | { scope: ArtifactScope; artifact: string; fields: string[] }
  | { scope: 'parameters'; fields: string[] }
  | { scope: 'invocation'; id?: string }

type ReadOperand = (operand: BranchOperand) => unknown
type Predicate = (
  read: ReadOperand,
  actual: Record<string, BranchScalar>,
) => boolean
type Value = {
  type?: ScalarType
  get: (read: ReadOperand, actual: Record<string, BranchScalar>) => BranchScalar
}

export class BranchConditionError extends Error {}

function invalid(message: string): never {
  throw new BranchConditionError(`Branch condition: ${message}`)
}

function scalarType(value: unknown): ScalarType | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number' && Number.isFinite(value)) return 'number'
  if (typeof value === 'boolean') return 'boolean'
}

export function branchField(
  value: unknown,
  fields: readonly string[],
): unknown {
  for (const field of fields) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !Object.hasOwn(value, field)
    )
      return undefined
    value = (value as Record<string, unknown>)[field]
  }
  return value
}

const field = '[A-Za-z_][A-Za-z0-9_-]*'
const reference = new RegExp(`^${field}(?:\\.${field})*$`)
const tokenPattern = String.raw`\s+|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[a-fA-F0-9]{4}))*"|(?:==|!=|<=|>=|[<>()[\],])|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|${field}(?:\.${field})*`

function tokens(expression: string) {
  if (typeof expression !== 'string' || expression.length > 4096)
    invalid('Expected an expression of at most 4096 characters.')
  const pattern = new RegExp(tokenPattern, 'y')
  const parts: string[] = []
  for (let offset = 0; offset < expression.length; ) {
    pattern.lastIndex = offset
    const match = pattern.exec(expression)
    if (!match) invalid(`Invalid token at character ${offset + 1}.`)
    if (match[0].trim()) parts.push(match[0])
    offset = pattern.lastIndex
  }
  return parts
}

function parse(expression: string, step: ResolvedStep): Predicate {
  const parts = tokens(expression)
  let index = 0
  const peek = () => parts[index]
  const take = () => parts[index++]
  function accept(value: string) {
    if (peek() !== value) return false
    index++
    return true
  }
  function expect(value: string) {
    if (!accept(value)) invalid(`Expected "${value}".`)
  }
  function literal(text: string | undefined): BranchScalar {
    if (text === 'true') return true
    if (text === 'false') return false
    if (text === 'null') return null
    if (text?.startsWith('"')) return JSON.parse(text)
    if (text && /^[-0-9]/.test(text)) {
      const number = Number(text)
      if (Number.isFinite(number)) return number
    }
    return invalid('Expected a finite JSON scalar.')
  }
  function value(): Value {
    const text = take()
    if (
      !text ||
      !reference.test(text) ||
      ['true', 'false', 'null'].includes(text)
    ) {
      const constant = literal(text)
      return { type: scalarType(constant), get: () => constant }
    }
    const operand = resolveOperand(text, step)
    const type =
      operand.scope === 'invocation'
        ? 'number'
        : operand.scope === 'parameters'
          ? scalarType(branchField(step.parameters, operand.fields))
          : undefined
    if (operand.scope === 'parameters' && !type)
      invalid(`Parameter "${text}" is missing or not a scalar.`)
    return {
      type,
      get: (read, actual) => {
        const evidence = Object.hasOwn(actual, text)
          ? actual[text]
          : read(operand)
        if (!scalarType(evidence))
          return invalid(`Evidence "${text}" is missing or not a scalar.`)
        const scalar = evidence as BranchScalar
        actual[text] = scalar
        return scalar
      },
    }
  }
  function comparison(): Predicate {
    const left = value()
    const op = take()
    if (op === 'in') {
      expect('[')
      const list: BranchScalar[] = []
      if (!accept(']')) {
        do {
          list.push(literal(take()))
        } while (accept(','))
        expect(']')
      }
      const type = list.length ? scalarType(list[0]) : undefined
      if (
        list.some((item) => scalarType(item) !== type) ||
        (type && left.type && type !== left.type)
      )
        invalid('Membership requires matching scalar types.')
      return (read, actual) => {
        const item = left.get(read, actual)
        if (type && type !== scalarType(item))
          invalid('Membership requires matching scalar types.')
        return list.includes(item)
      }
    }
    if (
      op !== '==' &&
      op !== '!=' &&
      op !== '<' &&
      op !== '<=' &&
      op !== '>' &&
      op !== '>='
    )
      return invalid('Expected a comparison operator.')
    const right = value()
    const ordered = op !== '==' && op !== '!='
    const isOrdered = (type: ScalarType | undefined) =>
      type === 'number' || type === 'string'
    if (
      (left.type && right.type && left.type !== right.type) ||
      (ordered &&
        ((left.type && !isOrdered(left.type)) ||
          (right.type && !isOrdered(right.type))))
    )
      invalid('Comparison requires compatible scalar types.')
    return (read, actual) => {
      const a = left.get(read, actual)
      const b = right.get(read, actual)
      if (scalarType(a) !== scalarType(b))
        invalid('Comparison requires matching scalar types.')
      if (op === '==') return a === b
      if (op === '!=') return a !== b
      if (
        (typeof a !== 'number' && typeof a !== 'string') ||
        (typeof b !== 'number' && typeof b !== 'string')
      )
        return invalid('Ordered comparison requires numbers or strings.')
      switch (op) {
        case '<':
          return a < b
        case '<=':
          return a <= b
        case '>':
          return a > b
        case '>=':
          return a >= b
      }
    }
  }
  function unary(depth: number): Predicate {
    if (depth > 64) invalid('Expression nesting exceeds 64 levels.')
    if (accept('not')) {
      const inner = unary(depth + 1)
      return (read, actual) => !inner(read, actual)
    }
    if (accept('(')) {
      const inner = disjunction(depth + 1)
      expect(')')
      return inner
    }
    return comparison()
  }
  function conjunction(depth: number): Predicate {
    const predicates = [unary(depth)]
    while (accept('and')) predicates.push(unary(depth))
    return (read, actual) => predicates.every((test) => test(read, actual))
  }
  function disjunction(depth: number): Predicate {
    const predicates = [conjunction(depth)]
    while (accept('or')) predicates.push(conjunction(depth))
    return (read, actual) => predicates.some((test) => test(read, actual))
  }
  const predicate = disjunction(0)
  if (index !== parts.length) invalid('Unexpected trailing tokens.')
  return predicate
}

function resolveOperand(text: string, step: ResolvedStep): BranchOperand {
  const [head = '', ...rest] = text.split('.')
  const [name, ...fields] = rest
  const artifactScopes = ['modifies', 'outputs', 'inputs'] as const
  const ids = (scope: ArtifactScope) =>
    scope === 'inputs' ? step.inputs.map(({ id }) => id) : step[scope]
  const artifactOperands = (path: string, scope: ArtifactScope) =>
    ids(scope).flatMap((artifact) =>
      path.startsWith(`${artifact}.`)
        ? [
            {
              scope,
              artifact,
              fields: path.slice(artifact.length + 1).split('.'),
            },
          ]
        : [],
    )
  const candidates: BranchOperand[] = []
  const explicit = artifactScopes.find((scope) => scope === head)
  if (explicit) {
    const [match] = artifactOperands(rest.join('.'), explicit).sort(
      (a, b) => b.artifact.length - a.artifact.length,
    )
    if (match) return match
  }
  if (head === 'parameters' && name && Object.hasOwn(step.parameters, name))
    return { scope: 'parameters', fields: rest }
  if (head === 'invocation' && name === 'exit_code' && !fields.length)
    return { scope: 'invocation' }

  // An input and output with the same ID share the completion snapshot;
  // different matching IDs are distinct evidence, not implicit precedence.
  const matchedArtifacts = new Set<string>()
  for (const scope of artifactScopes) {
    for (const operand of artifactOperands(text, scope)) {
      if (matchedArtifacts.has(operand.artifact)) continue
      matchedArtifacts.add(operand.artifact)
      candidates.push(operand)
    }
  }
  if (Object.hasOwn(step.parameters, head))
    candidates.push({ scope: 'parameters', fields: [head, ...rest] })
  if (
    name === 'exit_code' &&
    !fields.length &&
    step.taskFlow.runner === 'builtin' &&
    step.taskFlow.invocations.some(
      (invocation) =>
        invocation.id === head &&
        step.tasks.some(
          ({ id, type }) => id === invocation.taskId && type === 'tool',
        ),
    )
  )
    candidates.push({ scope: 'invocation', id: head })
  if (candidates.length > 1) invalid(`Ambiguous operand "${text}".`)
  const operand = candidates[0]
  if (!operand) return invalid(`Unknown operand "${text}".`)
  return operand
}

export function validateBranchCondition(
  expression: string,
  step: ResolvedStep,
): void {
  parse(expression, step)
}

export function evaluateBranchCondition(
  expression: string,
  step: ResolvedStep,
  read: ReadOperand,
  actual: Record<string, BranchScalar>,
): boolean {
  return parse(expression, step)(read, actual)
}
