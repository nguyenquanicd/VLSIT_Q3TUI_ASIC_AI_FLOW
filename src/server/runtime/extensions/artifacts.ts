import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import type { StepRun } from '../../../api/execution'
import type { ResolvedFlow, ResolvedStep } from '../../../api/workflow'
import { matchingPaths } from '../../artifacts/evidence'
import { matchesArtifact } from '../../artifacts/manual'
import { projectedArtifact } from '../../artifacts/selective-inputs'
import { readText } from '../models/plugin'

function deny(): never {
  throw new ApiError(
    'PERMISSION_DENIED',
    'Operation outside the assigned artifact scope.',
  )
}

function safe(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    !/[\\:\p{Cc}*?[{]/u.test(name) &&
    name
      .split('/')
      .every(
        (part) =>
          part &&
          !/[. ]$/.test(part) &&
          !/^(?:\.git(?:attributes)?|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(rsa|ed25519|ecdsa)|.*\.(pem|p12|pfx|key)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(
            part,
          ),
      )
  )
}

function change(root: string, name: string, content?: string) {
  let directory = root
  for (const part of name.split('/').slice(0, -1)) {
    directory = join(directory, part)
    if (!lstatSync(directory, { throwIfNoEntry: false })) {
      if (content === undefined) return
      mkdirSync(directory, { mode: 0o700 })
    }
    if (!lstatSync(directory).isDirectory()) deny()
  }
  const path = join(root, name)
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) deny()
  if (content === undefined) {
    if (entry) unlinkSync(path)
    return
  }
  const temp = join(dirname(path), crypto.randomUUID())
  writeFileSync(temp, content, { flag: 'wx', mode: entry?.mode ?? 0o600 })
  try {
    renameSync(temp, path)
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
}

export async function artifactOperation(
  step: ResolvedStep,
  flow: ResolvedFlow,
  run: StepRun,
  method: string,
  args: unknown[],
  writable: boolean,
): Promise<unknown> {
  const [id, name, content] = args
  const artifact =
    typeof id === 'string' ? projectedArtifact(flow, id) : undefined
  if (!artifact || typeof id !== 'string' || run.stepId !== step.id) deny()
  const owner =
    step.outputs.includes(id) &&
    artifact.source.kind === 'output' &&
    artifact.source.stepId === step.id
  const modifier =
    step.modifies.includes(id) && artifact.modifiers.includes(step.id)
  const suppliedOutput =
    step.taskFlow.runner === 'extension' &&
    step.outputs.includes(id) &&
    artifact.source.kind === 'supplied'
  if (
    !owner &&
    !modifier &&
    !suppliedOutput &&
    !step.inputs.some((input) => input.id === id)
  )
    deny()
  try {
    const root = resolve(run.worktree)
    if (!lstatSync(root).isDirectory() || relative(root, realpathSync(root)))
      deny()
    if (method === 'artifacts.write' || method === 'artifacts.remove') {
      const writing = method === 'artifacts.write'
      if (
        !writable ||
        run.status !== 'running' ||
        (!owner && !modifier) ||
        (artifact.source.kind === 'supplied' && !artifact.source.writable) ||
        !safe(name) ||
        args.length !== (writing ? 3 : 2) ||
        (writing && typeof content !== 'string') ||
        !matchesArtifact(artifact)(name) ||
        flow.artifacts.some((a) => a !== artifact && matchesArtifact(a)(name))
      )
        deny()
      return change(
        root,
        name,
        typeof content === 'string' ? content : undefined,
      )
    }
    if (
      method !== 'artifacts.files' &&
      method !== 'artifacts.text' &&
      method !== 'artifacts.json'
    )
      deny()
    const files = matchingPaths(root, artifact)
    if (!files.every(safe)) deny()
    if (method === 'artifacts.files') {
      if (args.length !== 1) deny()
      return files
    }
    const path = name === undefined && files.length === 1 ? files[0] : name
    if (args.length > 2 || typeof path !== 'string' || !files.includes(path))
      deny()
    const text = readText(root, path)
    if (method === 'artifacts.text') return text
    try {
      return JSON.parse(text)
    } catch {
      throw new ApiError('VALIDATION_ERROR', 'Invalid artifact JSON.')
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    deny()
  }
}
