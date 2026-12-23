import { readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { CheckResult as AddonVerdict } from '@q3studio/sdk'
import Ajv, { type ValidateFunction } from 'ajv'
import Ajv2019 from 'ajv/dist/2019'
import Ajv2020 from 'ajv/dist/2020'
import type { ArtifactFile } from '../../api/artifacts'
import { ApiError } from '../../api/error'
import type { CheckResult } from '../../api/review'
import type { ToolCall, ToolCallDetails } from '../../api/tools'
import type {
  ParameterValue,
  PassCheck,
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedStep,
} from '../../api/workflow'
import { readSuppliedOutputSchema } from '../definitions/resources'

export function jsonFile(
  file: ArtifactFile,
  read: (path: string) => Buffer,
): ParameterValue {
  try {
    if (!file.binary)
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(read(file.path)),
      )
  } catch {
    // Do not forward source text or filesystem errors.
  }
  throw new ApiError('VALIDATION_ERROR', `Cannot read JSON from ${file.path}.`)
}

// Missing is distinct from JSON null and from a wildcard over an empty array.
export function select(root: unknown, selector: string): unknown {
  if (!selector.startsWith('$')) return undefined
  const token = /\.([^.[\]\r\n]+)|\[(\d+|\*)\]/y
  let values = [root],
    multiple = false
  for (let index = 1; index < selector.length; ) {
    token.lastIndex = index
    const part = token.exec(selector)
    if (!part) return undefined
    index = token.lastIndex
    const [, field, subscript] = part
    const next: unknown[] = []
    for (const value of values) {
      if (field !== undefined) {
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          !Object.hasOwn(value, field)
        )
          return undefined
        next.push((value as Record<string, unknown>)[field])
      } else {
        if (!Array.isArray(value)) return undefined
        if (subscript === '*') {
          multiple = true
          for (const item of value) next.push(item)
        } else {
          const i = Number(subscript)
          if (i >= value.length) return undefined
          next.push(value[i])
        }
      }
    }
    values = next
  }
  return multiple ? values : values[0]
}

function validateOutput(
  step: ResolvedStep,
  artifact: ResolvedArtifact,
  files: ArtifactFile[],
  read: (path: string) => Buffer,
  flow?: ResolvedFlow,
) {
  if (!artifact.schema) return
  let validate: ValidateFunction
  try {
    const content =
      artifact.source.kind === 'supplied'
        ? flow && readSuppliedOutputSchema(flow, artifact)
        : readFileSync(
            resolve(dirname(realpathSync(step.path)), artifact.schema),
            'utf8',
          )
    if (content === undefined) throw new Error()
    const schema = JSON.parse(content)
    const dialect = String(schema?.$schema ?? '')
    const Validator = dialect.includes('2020-12')
      ? Ajv2020
      : dialect.includes('2019-09')
        ? Ajv2019
        : Ajv
    if (schema?.$async) throw new Error()
    validate = new Validator({
      ownProperties: true,
      strict: false,
      strictNumbers: true,
      logger: false,
    }).compile(schema)
  } catch {
    throw new ApiError(
      'VALIDATION_ERROR',
      `Invalid or unreadable schema for ${artifact.id}.`,
    )
  }
  for (const file of files) {
    const data = jsonFile(file, read)
    if (!validate(data)) {
      const issue = validate.errors?.[0]
      throw new ApiError(
        'VALIDATION_ERROR',
        `Schema mismatch in ${file.path} at ${issue?.instancePath || '/'} (${issue?.keyword ?? 'invalid'}).`,
      )
    }
  }
}

type Comparison = Extract<PassCheck, { kind: 'tool' | 'json' }>
function compare(check: Comparison, source: unknown) {
  let actual = select(source, check.select)
  if (check.measure === 'length') {
    if (typeof actual !== 'string' && !Array.isArray(actual)) return undefined
    actual = actual.length
  }
  if (actual === undefined) return undefined
  const expected = check.value
  if (check.operator === 'eq' || check.operator === 'ne') {
    const equal = isDeepStrictEqual(actual, expected)
    return check.operator === 'eq' ? equal : !equal
  }
  if (typeof actual !== 'number' || typeof expected !== 'number')
    return undefined
  switch (check.operator) {
    case 'lt':
      return actual < expected
    case 'le':
      return actual <= expected
    case 'gt':
      return actual > expected
    case 'ge':
      return actual >= expected
  }
}

function toolEvidence(call: ToolCall & Partial<ToolCallDetails>) {
  const { exitCode, errors, warnings } = call
  return {
    ...(exitCode != null ? { exit_code: exitCode } : {}),
    ...(errors != null ? { errors } : {}),
    ...(warnings != null ? { warnings } : {}),
    ...(Array.isArray(call.diagnostics)
      ? { diagnostics: call.diagnostics }
      : {}),
  }
}

export interface ExtensionEvidence {
  verdict: AddonVerdict
  evidence: CheckResult['evidence']
}

function extensionCheck(
  check: Extract<PassCheck, { kind: 'extension' }>,
  result: ExtensionEvidence | undefined,
): CheckResult {
  const evidence = result?.evidence ?? []
  const fail = (reason: string): CheckResult => ({
    check,
    evidence,
    reason,
    status: check.onFail === 'warn' ? 'warning' : 'failed',
  })
  if (!result) return fail('Missing extension check evidence.')
  const { verdict } = result
  if (!verdict.passed) return fail(verdict.reason)
  return { check, evidence, status: 'passed' }
}

// The caller supplies the latest applicable invocation for this run and worktree.
export function evaluateChecks(
  step: ResolvedStep,
  artifacts: ResolvedArtifact[],
  files: Map<string, ArtifactFile[]>,
  read: (path: string) => Buffer,
  calls: Map<string, ToolCall>,
  extensions?: Map<number, ExtensionEvidence>,
  flow?: ResolvedFlow,
): CheckResult[] {
  for (const artifact of artifacts) {
    if (
      step.outputs.includes(artifact.id) ||
      step.modifies.includes(artifact.id)
    )
      validateOutput(step, artifact, files.get(artifact.id) ?? [], read, flow)
  }
  return step.checks.map((check, index): CheckResult => {
    const evidence: CheckResult['evidence'] = []
    function result(pass?: boolean): CheckResult {
      if (pass) return { check, evidence, status: 'passed' }
      return {
        check,
        evidence,
        status: check.onFail === 'warn' ? 'warning' : 'failed',
        reason: pass === false ? 'Comparison failed.' : 'Missing evidence.',
      }
    }
    if (check.kind === 'extension')
      return extensionCheck(check, extensions?.get(index))
    if (check.kind === 'tool') {
      const call = calls.get(check.call)
      if (call?.status !== 'completed' || call.stepId !== step.id)
        return result()
      evidence.push({ kind: 'tool_call', id: call.id })
      return result(compare(check, toolEvidence(call)))
    }
    const selected = files.get(check.artifact)
    if (!selected?.length) return result()
    evidence.push({ kind: 'artifact', id: check.artifact })
    if (check.kind === 'exists') return result(true)
    let passed = true
    for (const file of selected) {
      try {
        const match = compare(check, jsonFile(file, read))
        if (match === undefined) return result()
        if (!match) passed = false
      } catch {
        return result()
      }
    }
    return result(passed)
  })
}
