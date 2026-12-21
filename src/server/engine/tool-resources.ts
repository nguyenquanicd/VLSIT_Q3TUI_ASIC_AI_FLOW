import { isAbsolute } from 'node:path'
import { ApiError } from '../../api/error'
import type { SettingsView } from '../../api/settings'
import type { ResolvedFlow } from '../../api/workflow'
import { effectiveTasks } from '../definitions/resources'
import type {
  ExecutionRecord,
  ExecutionStore,
} from '../persistence/execution-store'
import { splitCommand } from '../runtime/tools/command'
import { bindings, externalExecutable } from '../runtime/tools/environment'
import {
  checkScripts,
  type Source,
  script,
  scriptSource,
} from '../runtime/tools/source'

export type ToolResources = NonNullable<ExecutionRecord['toolResources']>

function read(root: string, source: string) {
  if (source.startsWith('worktree-script:') || source.startsWith('worktree:')) {
    const file = source.slice(source.indexOf(':') + 1)
    if (isAbsolute(file))
      throw new ApiError('BLOCKED', 'Expected a worktree resource.')
    return scriptSource(file, root, root)?.revision
  }
  return script(source.startsWith('script:') ? source.slice(7) : source)
    .revision
}

// Inspect the target without executing setup, importing addons or resolving
// artifact arguments in a checkout that does not yet exist.
export async function captureTools(
  root: string,
  home: string,
  flow: ResolvedFlow,
  config: SettingsView,
) {
  const result: ToolResources = Object.create(null)
  if (config.layer !== 'user') return result
  const tools = bindings(config.fields, root, home)
  const cache = new Map<string, Source>()
  for (const step of flow.stages.flatMap((stage) => stage.steps)) {
    const rows: Source[] = []
    const add = (item: Source) => {
      if (!rows.some((row) => row.source === item.source)) rows.push(item)
    }
    const capture = (source: string) => {
      const item = cache.get(source) ?? {
        source,
        revision: read(root, source) ?? '',
      }
      cache.set(source, item)
      add(item)
    }
    const ids = new Set(
      effectiveTasks(step).flatMap((task) =>
        task.type === 'tool' ? [task.tool] : [],
      ),
    )
    for (const id of ids) {
      const b = tools[id]
      if (!b?.cmd) continue
      try {
        if (b.setup) capture(b.setup)
        const name = splitCommand(b.cmd)[0]
        if (!name) continue
        if (name.includes('/') && !isAbsolute(name)) capture(`worktree:${name}`)
        else {
          const path = isAbsolute(name)
            ? name
            : !b.setup || b.env.PATH
              ? Bun.which(name, { PATH: b.env.PATH ?? process.env.PATH })
              : null
          if (!path && (!b.setup || b.env.PATH))
            throw new ApiError(
              'BLOCKED',
              `Executable unavailable for tool ${id}`,
            )
          if (path && externalExecutable(path)) capture(path)
        }
        await checkScripts(flow, step, id, b.cmd, b.cwd, undefined, add, {
          target: root,
        })
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        // A resource blocker is local to its step. Dispatch reports it again.
        add({ source: error.message, revision: '' })
      }
    }
    if (rows.length) result[step.id] = rows
  }
  return result
}

function changedResource(
  root: string,
  items: Source[] | undefined,
  strict = false,
) {
  for (const item of items ?? []) {
    if (!item.revision) continue
    try {
      if (read(root, item.source) !== item.revision) return item.source
    } catch (error) {
      if (strict) throw error
      return item.source
    }
  }
}

export function changedTools(
  root: string,
  record: ExecutionRecord,
  store: ExecutionStore,
) {
  for (const { stepId } of record.preview.steps) {
    const step = record.state.steps[stepId]
    const id = step?.currentRunId
    const run = record.runs.find((r) => r.id === id)
    const owner =
      step?.reused && id ? store.get(store.run(id).executionId) : record
    const actual = id ? owner.toolEvidence?.[id] : undefined
    const planned = record.toolResources?.[stepId]?.filter(
      (item) =>
        item.source.startsWith('worktree') ||
        !actual?.some((a) => a.source === item.source),
    )
    const checkout = run && run.status !== 'completed' ? run.worktree : root
    const changed =
      changedResource(checkout, actual, true) ||
      changedResource(root, planned, true)
    if (changed) return `Tool resource changed for ${stepId}: ${changed}`
  }
}

export function resourcesFresh(
  root: string,
  record: ExecutionRecord,
  runId: string,
  stepId: string,
  expected?: Source[],
) {
  const actual = record.toolEvidence?.[runId]
  const planned = record.toolResources?.[stepId] ?? []
  const recorded = actual
    ? [
        ...actual,
        ...planned.filter((p) => !actual.some((a) => a.source === p.source)),
      ]
    : planned
  if (
    expected?.some(
      (item) =>
        !item.revision ||
        !recorded.some(
          (old) => old.source === item.source && old.revision === item.revision,
        ),
    )
  )
    return false
  // Preview has already hashed known files for this checkout.
  return !changedResource(
    root,
    expected
      ? recorded.filter(
          (row) =>
            !expected.some(
              (item) =>
                item.source === row.source && item.revision === row.revision,
            ),
        )
      : recorded,
  )
}

export function recordTools(
  record: ExecutionRecord,
  runId: string,
  items: Source[],
) {
  record.toolEvidence ??= {}
  record.toolEvidence[runId] ??= []
  const rows = record.toolEvidence[runId]
  for (const item of items) {
    if (
      !rows.some(
        (row) => row.source === item.source && row.revision === item.revision,
      )
    )
      rows.push(item)
  }
}
