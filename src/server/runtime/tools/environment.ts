import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { ApiError } from '../../../api/error'
import type { SettingField } from '../../../api/settings'
import type { ToolCheck } from '../../../api/tools'
import type { ResolvedFlow, StepInstanceId } from '../../../api/workflow'
import type { ToolStore } from '../../persistence/tool-store'
import { invokeAddon } from '../extensions/host'
import { addonSource, needsAddon } from '../extensions/source'
import { splitCommand } from './command'
import { runProcess } from './process'
import {
  checkScripts,
  type Source,
  script,
  scriptArgument,
  scriptSource,
} from './source'

export function bindings(fields: SettingField[], root: string, home: string) {
  const result: Record<string, Binding> = Object.create(null)
  for (const { path, effective } of fields) {
    if (!effective || path[0] !== 'tools') continue
    const [, id, key] = path
    const b: Binding = result[id] ?? {
      cmd: '',
      cwd: null,
      setup: null,
      env: Object.create(null),
      codes: [0],
      parser: null,
      external: false,
    }
    result[id] = b
    const { source, value } = effective
    if (source === 'project') b.external = true
    if (key === 'cmd' && typeof value === 'string') b.cmd = value
    if (key === 'cwd' && typeof value === 'string') b.cwd = value
    if (key === 'setup_script' && typeof value === 'string')
      b.setup = resolve(
        source === 'user' ? home : join(root, '.q3studio'),
        value,
      )
    if (key === 'env' && typeof value === 'string') b.env[path[3]] = value
    if (key === 'ok_returncodes' && Array.isArray(value)) b.codes = value
    if (key === 'parse' && typeof value === 'string') b.parser = value
  }
  return result
}
export interface Binding {
  cmd: string
  cwd: string | null
  setup: string | null
  env: Record<string, string>
  codes: number[]
  parser: string | null
  external: boolean
}

type Inspection = boolean | { source: string }
function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}
function blocked(message: string): never {
  throw new ApiError('BLOCKED', message)
}
function baseEnv() {
  const env: Record<string, string> = Object.create(null)
  for (const name of [
    'HOME',
    'USER',
    'PATH',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TZ',
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}
function commandSource(flow: ResolvedFlow, tool: string, b: Binding) {
  const tasks = flow.stages
    .flatMap((s) => s.steps)
    .filter((s) => s.tasks.some((t) => t.type === 'tool' && t.tool === tool))
    .map((s) => [s.id, s.tasks, s.taskFlow])
  return {
    source: `tool:${tool}`,
    revision: digest(JSON.stringify([b, tasks])),
  }
}
export function externalExecutable(path: string) {
  return !path.startsWith('/usr/bin/') && !path.startsWith('/bin/')
}

export function environments(store: ToolStore) {
  const prepared = new Map<string, Record<string, string>>()
  function requireTrust(source: Source, checkOnly: Inspection = false) {
    // A revocation must see the current revision even if it is trusted.
    if (
      (typeof checkOnly === 'object' && checkOnly.source === source.source) ||
      !store.trusted(source.source, source.revision)
    )
      throw new Untrusted(source)
  }

  function authorize(argv: string[], cwd: string, worktree: string) {
    const file = scriptArgument(argv)
    if (!file) return
    const source = scriptSource(file, cwd, worktree)
    if (!source) blocked('Script location unavailable.')
    requireTrust(source)
    return source
  }
  async function prepare(
    flow: ResolvedFlow,
    tool: string,
    b: Binding | undefined,
    signal: AbortSignal,
    worktree?: string,
    checkOnly: Inspection = false,
  ) {
    if (!b?.cmd) return blocked(`No command configured for tool ${tool}`)
    const words = splitCommand(b.cmd)
    const name = words[0]
    if (!name) return blocked('Missing executable.')
    if (b.external) requireTrust(commandSource(flow, tool, b), checkOnly)
    if (!worktree) {
      for (const stage of flow.stages)
        for (const step of stage.steps) {
          if (step.taskFlow.runner !== 'builtin') continue
          for (const invocation of step.taskFlow.invocations) {
            const task = step.tasks.find((t) => t.id === invocation.taskId)
            if (task?.type !== 'tool' || task.tool !== tool) continue
            const values = { ...task.arguments, ...invocation.arguments }
            for (const word of words.slice(1))
              for (const match of word.matchAll(/\{([^{}\s]+)\}/g)) {
                const key = match[1]
                if (!key || !Object.hasOwn(values, key))
                  return blocked(
                    `Missing tool argument in ${step.id}: ${match[0]}`,
                  )
                if (Array.isArray(values[key]) && word !== match[0])
                  return blocked(
                    `List argument requires a whole word in ${step.id}`,
                  )
              }
          }
        }
    }
    const resources: Source[] = []
    let env = baseEnv()
    if (b.setup) {
      const source = script(b.setup)
      requireTrust(source, checkOnly)
      resources.push(source)
      const key = JSON.stringify(source)
      const cached = prepared.get(key)
      if (cached) env = cached
      else {
        if (checkOnly) return null
        const output: Buffer[] = []
        let size = 0
        const result = await runProcess({
          argv: [
            '/bin/bash',
            '--noprofile',
            '--norc',
            '-c',
            'source "$1" >/dev/null 2>&1 && /usr/bin/env -0',
            'setup',
            b.setup,
          ],
          env,
          cwd: resolve(b.setup, '..'),
          signal,
          output(bytes) {
            size += bytes.length
            if (size <= 4194304) output.push(Buffer.from(bytes))
          },
        })
        if (
          size > 4194304 ||
          result.exitCode !== 0 ||
          result.interrupted ||
          script(b.setup).revision !== source.revision
        )
          return blocked('Tool setup failed or changed.')
        const pairs = Buffer.concat(output)
          .toString()
          .split(String.fromCharCode(0))
          .filter((v) => v.includes('='))
        env = Object.fromEntries(
          pairs.map((pair) => [
            pair.slice(0, pair.indexOf('=')),
            pair.slice(pair.indexOf('=') + 1),
          ]),
        )
        prepared.set(key, env)
      }
    }
    env = { ...env, ...b.env }
    if (
      Object.entries(env).some(
        ([key, value]) =>
          !key ||
          key.includes('=') ||
          key.includes('\0') ||
          value.includes('\0'),
      )
    )
      return blocked('Invalid tool environment.')
    if (!isAbsolute(name) && name.includes('/') && !worktree) return null
    if (
      !isAbsolute(name) &&
      !name.includes('/') &&
      env.PATH?.split(':').some((dir) => !isAbsolute(dir))
    )
      return blocked('Tool PATH must use absolute directories.')
    const candidate = name.includes('/') ? resolve(worktree ?? '/', name) : name
    const executable = Bun.which(candidate, {
      PATH: env.PATH ?? '/usr/bin:/bin',
    })
    if (!executable) return blocked(`Executable unavailable for tool ${tool}`)
    if (name.includes('/') && !isAbsolute(name) && worktree) {
      const relative = resolve(worktree, name)
      if (!realpathSync(relative).startsWith(`${worktree}/`))
        return blocked('Executable outside the worktree.')
    }
    if (externalExecutable(executable)) {
      const file = script(executable)
      if (worktree && !isAbsolute(name) && name.includes('/'))
        file.source = `worktree:${name}`
      requireTrust(file, checkOnly)
      resources.push(file)
    }
    return { executable, env, resources }
  }
  async function check(
    flow: ResolvedFlow,
    configs: Record<string, Binding>,
    inspect: Inspection = false,
    worktrees = new Map<StepInstanceId, string>(),
    blockedSources = new Map<StepInstanceId, string>(),
  ) {
    const groups = new Map<string, Set<StepInstanceId>>()
    const results: ToolCheck[] = []
    const unavailable = new Set<StepInstanceId>()
    for (const stage of flow.stages)
      for (const step of stage.steps) {
        const parsers = new Map<string, string>()
        for (const task of step.tasks) {
          if (task.type !== 'tool') continue
          const parser = configs[task.tool]?.parser
          if (parser) parsers.set(task.tool, parser)
          const ids = groups.get(task.tool) ?? new Set<StepInstanceId>()
          ids.add(step.id)
          groups.set(task.tool, ids)
        }
        if (!needsAddon(step, configs)) continue
        const stepIds = [step.id]
        const base = { tool: 'addons.ts', stepIds }
        try {
          const addon = await addonSource(step)
          if (!addon) blocked(`Missing addons.ts for ${step.id}`)
          const { source, revision } = addon
          if (
            (typeof inspect === 'object' && inspect.source === source) ||
            !store.trusted(source, revision)
          )
            throw new Untrusted({ source, revision })
          // Flow selection, Problems and trust decisions must never load code.
          if (!inspect) {
            const registered = (await invokeAddon(
              addon,
              { kind: 'inspect' },
              new AbortController().signal,
            )) as {
              runner: boolean
              parsers: string[]
              checks: string[]
            }
            if (step.taskFlow.runner === 'extension' && !registered.runner)
              blocked(`Missing addon runner for ${step.id}`)
            for (const check of step.checks)
              if (
                check.kind === 'extension' &&
                !registered.checks.includes(check.check)
              )
                blocked(`Missing check ${check.check} for ${step.id}.`)
            for (const [tool, parser] of parsers)
              if (!registered.parsers.includes(parser)) {
                groups.get(tool)?.delete(step.id)
                results.push({
                  tool,
                  stepIds,
                  status: 'blocked',
                  reason: `Missing parser ${parser} for ${step.id}.`,
                })
              }
          }
          if (!parsers.size) results.push({ ...base, status: 'ready' })
        } catch (error) {
          unavailable.add(step.id)
          for (const tool of parsers.size ? parsers.keys() : [base.tool]) {
            if (error instanceof Untrusted)
              results.push({
                tool,
                stepIds,
                status: 'untrusted',
                ...error.item,
              })
            else
              results.push({
                tool,
                stepIds,
                status: 'blocked',
                reason:
                  error instanceof ApiError
                    ? error.message
                    : 'Addon unavailable.',
              })
          }
        }
      }
    for (const [tool, ids] of groups) {
      if (!ids.size) continue
      const base = { tool, stepIds: [...ids] }
      try {
        const ready = await prepare(
          flow,
          tool,
          configs[tool],
          new AbortController().signal,
          undefined,
          inspect,
        )
        if (!ready) {
          for (const id of ids) {
            const worktree = worktrees.get(id)
            if (worktree)
              await prepare(
                flow,
                tool,
                configs[tool],
                new AbortController().signal,
                worktree,
                inspect,
              )
          }
        }
        const binding = configs[tool]
        if (!binding) continue
        if (binding.parser)
          base.stepIds = base.stepIds.filter((id) => !unavailable.has(id))
        const steps = flow.stages.flatMap((stage) => stage.steps)
        const checked: StepInstanceId[] = []
        const pending: StepInstanceId[] = []
        for (const id of base.stepIds) {
          const step = steps.find((s) => s.id === id)
          if (!step) continue
          try {
            const scripts = await checkScripts(
              flow,
              step,
              tool,
              binding.cmd,
              binding.cwd,
              worktrees.get(id),
              (item) => requireTrust(item, inspect),
              { blockedSource: blockedSources.get(id) },
            )
            if (ready && scripts) checked.push(id)
            else pending.push(id)
          } catch (error) {
            if (error instanceof Untrusted)
              results.push({
                tool,
                stepIds: [id],
                status: 'untrusted',
                ...error.item,
              })
            else if (error instanceof ApiError)
              results.push({
                tool,
                stepIds: [id],
                status: 'blocked',
                reason: error.message,
              })
            else throw error
          }
        }
        if (checked.length)
          results.push({ tool, stepIds: checked, status: 'ready' })
        if (pending.length)
          results.push({ tool, stepIds: pending, status: 'pending_worktree' })
      } catch (error) {
        if (error instanceof Untrusted)
          results.push({ ...base, status: 'untrusted', ...error.item })
        else
          results.push({
            ...base,
            status: 'blocked',
            reason:
              error instanceof ApiError ? error.message : 'Tool unavailable.',
          })
      }
    }
    return results
  }
  return { prepare, check, authorize }
}
class Untrusted extends ApiError {
  constructor(readonly item: Source) {
    super('PERMISSION_DENIED', `Trust required for ${item.source}`, {
      target: { kind: 'source', id: item.source, revision: item.revision },
    })
  }
}
