import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import type { FlowKey, SourceLocation } from '../../api/common'
import { diagnosticDefinition, same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type {
  ProblemApi,
  ProblemDetails,
  ProblemScope,
  ProblemTarget,
} from '../../api/problems'
import type {
  FieldPath,
  HeldModelRequest,
  SettingDiagnostic,
  SettingPath,
  SettingsApi,
  SettingsLayer,
  SettingsView,
} from '../../api/settings'
import { connectionProblem } from '../../api/settings'
import { decodeSettings, knownField } from '../../api/settings-validation'
import type {
  Diagnostic,
  ResolvedFlow,
  StepInstanceId,
} from '../../api/workflow'
import { selectedFlow, type workflow } from '../definitions/workflow'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import { environmentKey } from '../runtime/opencode/hosts'
import { bindings, environments } from '../runtime/tools/environment'
import { gitTarget } from '../workspace/git-target'

type Issue = Omit<ProblemDetails, 'id' | 'scope'>
type Report = (
  issue: Issue,
  steps?: StepInstanceId[],
  flowOnly?: boolean,
) => void
type Definitions = ReturnType<typeof workflow>
type UserSettings = Extract<SettingsView, { layer: 'user' }>

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid Problems filter or cursor.')
}

function identity(flow: FlowKey | null, issue: Issue) {
  const { target, code, location } = issue
  // A source revision is actionable. A change in affected steps or running
  // execution only updates the scope of the same diagnostic.
  const key =
    code === 'WORKTREE_CLEANUP'
      ? issue.detail
      : target.kind === 'source'
        ? [target.source, target.revision]
        : target
  return createHash('sha256')
    .update(
      JSON.stringify([
        flow,
        code,
        key,
        location,
        code === 'INVALID_SETTING' ? issue.affected : undefined,
      ]),
    )
    .digest('hex')
}

// Validation can identify an unknown key, while navigation only accepts
// supported fields. Keep the reported key in affected and open its group.
function destination(path: FieldPath): FieldPath {
  if (path[0] === 'llm' && path[1] === 'connections' && path[2])
    return ['llm', 'connections', path[2]]
  if (path.every(Boolean) && knownField(path as SettingPath)) return path
  switch (path[0]) {
    case 'tools':
      if (path[1]) return ['tools', path[1], 'cmd']
      break
    case 'tickets':
      return ['tickets', 'max_discussion_turns']
    case 'assistant':
      return ['assistant', 'llm_budget', 'amount']
    case 'execution':
      return ['execution', 'max_parallel_worktrees']
  }
  return ['llm', 'model']
}

function projectDiagnostics(path: string) {
  // The merged settings view omits ignored keys. Resolve their source only
  // when validation has actually reported a warning.
  try {
    if (lstatSync(path).isFile()) {
      const doc = parseDocument(readFileSync(path, 'utf8'), {
        prettyErrors: false,
        stringKeys: true,
      })
      return decodeSettings('project', doc.toJS({ maxAliasCount: 0 }))
        .diagnostics
    }
  } catch {
    // A concurrent replacement is picked up on the next refresh.
  }
  return []
}

async function configuration(
  root: string,
  config: SettingsApi,
  report: Report,
) {
  let view: UserSettings | undefined
  const project = join(root, '.q3studio', 'config.yaml')
  let warnings: SettingDiagnostic[] | undefined
  function diagnostic(d: SettingDiagnostic, location?: SourceLocation) {
    const { path, message, severity } = d
    if (!location && severity === 'warning') {
      warnings ??= projectDiagnostics(project)
      if (
        warnings.some(
          (w) =>
            JSON.stringify(w.path) === JSON.stringify(path) &&
            w.message === message,
        )
      )
        location = { path: project }
    }
    const effective = view?.fields.find(
      (f) => f.path.join('.') === path.join('.'),
    )?.effective?.source
    const layer: SettingsLayer =
      location?.path === 'session'
        ? 'session'
        : location
          ? location.path === project
            ? 'project'
            : 'user'
          : effective && effective !== 'defaults'
            ? effective
            : 'user'
    report({
      severity,
      code: 'INVALID_SETTING',
      message,
      location,
      affected: path.join('.') || layer,
      target: { kind: 'setting', layer, path: destination(path) },
      actions: ['open_settings'],
    })
  }
  try {
    const user = await config.get('user')
    if (user.layer !== 'user')
      throw new ApiError('UNAVAILABLE', 'User settings unavailable.')
    view = user
    const validation = await config.validate({
      layer: 'user',
      revision: view.revision,
      edits: [],
    })
    for (const d of validation.diagnostics) diagnostic(d)
    return view
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    const { settingsDiagnostics, location } = error.details
    if (settingsDiagnostics?.length)
      for (const d of settingsDiagnostics) diagnostic(d, location)
    else {
      // A document parse failure has no field. Open its layer and retain the
      // actual file location for navigation.
      const layer =
        location?.path === join(root, '.q3studio', 'config.yaml')
          ? 'project'
          : 'user'
      report({
        severity: 'error',
        code: 'SETTINGS_UNAVAILABLE',
        message: 'Cannot read settings. Check the configuration file.',
        location,
        affected: location?.path ?? layer,
        target: { kind: 'setting', layer, path: ['llm', 'model'] },
        actions: ['open_settings'],
      })
    }
    return undefined
  }
}

async function preview(
  definitions: Definitions,
  flow: FlowKey,
  report: Report,
) {
  function show(d: Diagnostic) {
    const definition = diagnosticDefinition(d) ?? {
      ...flow,
      kind: 'flow' as const,
    }
    report({
      ...d,
      target: { kind: 'definition', definition },
      affected: definition.id,
      actions: ['open_definition'],
    })
  }
  try {
    const result = await definitions.previewFlow({ flow })
    for (const diagnostic of result.diagnostics) show(diagnostic)
    return result.resolved
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    show({
      severity: 'error',
      code: 'DEFINITION_UNAVAILABLE',
      message: error.message,
      location: error.details.location,
    })
    return null
  }
}

function worktrees(root: string, current: ExecutionRecord | null) {
  const trees = new Map<StepInstanceId, string>()
  for (const run of current?.runs ?? []) {
    if (
      run.status === 'blocked' &&
      current?.state.steps[run.stepId]?.currentRunId === run.id &&
      run.worktree === join(root, '.q3studio', 'state', 'worktrees', run.workId)
    )
      trees.set(run.stepId, run.worktree)
  }
  return trees
}

function readiness(
  state: ProjectState,
  selectedKey: FlowKey | null,
  flow: ResolvedFlow | null,
  current: ExecutionRecord | null,
  view: UserSettings,
  issues: string[],
  report: Report,
) {
  const model = view.fields.find(
    (f) => f.path[0] === 'llm' && f.path[1] === 'model',
  )?.effective?.value
  const fallback = typeof model === 'string' ? model : ''
  const faults = new Map<
    string,
    {
      steps: Set<StepInstanceId>
      reconnect: boolean
      assistant: boolean
      chat: Set<string>
      current: boolean
    }
  >()
  function fault(
    id: string,
    stepId?: StepInstanceId,
    reconnect = false,
    assistant = false,
    chatExecution?: string,
  ) {
    const item = faults.get(id) ?? {
      steps: new Set<StepInstanceId>(),
      reconnect: false,
      assistant: false,
      chat: new Set<string>(),
      current: false,
    }
    if (stepId) item.steps.add(stepId)
    item.reconnect ||= reconnect
    if (chatExecution !== undefined) item.chat.add(stepId ?? 'Assistant')
    else item.assistant ||= assistant
    item.current ||=
      chatExecution === undefined ||
      chatExecution === current?.state.execution.id
    faults.set(id, item)
  }
  function inspect(
    ref: string,
    stepId: StepInstanceId | undefined,
    assistant: boolean,
  ) {
    const slash = ref.indexOf('/')
    if (slash < 1 || slash === ref.length - 1)
      return fault('', stepId, false, assistant)
    const id = ref.slice(0, slash)
    const connection = Object.hasOwn(view.connections, id)
      ? view.connections[id]
      : undefined
    if (
      !connection ||
      connectionProblem(connection) ||
      ('credential_env' in connection &&
        connection.credential_env &&
        !environmentKey(connection))
    )
      fault(id, stepId, false, assistant)
  }
  const session = state.assistant.session()
  const selected = session.modelOverride ?? fallback
  const gates = new Set<StepInstanceId>()
  for (const step of flow?.stages.flatMap((s) => s.steps) ?? []) {
    if (step.tasks.some((t) => t.type === 'llm'))
      inspect(step.model ?? fallback, step.id, false)
    if (step.gate !== 'manual') gates.add(step.id)
  }
  for (const grant of current?.state.delegation ?? [])
    if (grant.gate !== 'manual') gates.add(grant.stepId)
  for (const id of gates) inspect(selected, id, true)
  function held(
    request?: HeldModelRequest,
    step?: StepInstanceId,
    chatExecution?: string,
  ) {
    if (request?.action === 'reconnect' || request?.action === 'select_model')
      fault(
        request.connectionId,
        step,
        request.action === 'reconnect',
        !step,
        chatExecution,
      )
  }
  for (const run of current?.runs ?? []) {
    if (
      current?.state.steps[run.stepId]?.currentRunId !== run.id ||
      !['waiting', 'blocked', 'running'].includes(run.status)
    )
      continue
    for (const invocation of state.tools.invocations(run.id))
      held(invocation.heldRequest, run.stepId)
  }
  for (const message of state.assistant.messages(session.id)) {
    if (message.state.status === 'held') held(message.state.request)
  }
  // Discussion can outlive its execution and uses its own model selection.
  if (selectedKey) {
    for (const id of state.tickets.pendingDiscussions()) {
      const { ticket, discussion } = state.tickets.get(id)
      const job = discussion?.[0]
      if (
        job?.status !== 'unavailable' ||
        !same(ticket.flow, selectedKey) ||
        ticket.status === 'done' ||
        ticket.status === 'resolved' ||
        ticket.escalation ||
        ticket.action
      )
        continue
      held(
        job.held,
        job.actor.type === 'step' ? job.actor.stepId : undefined,
        ticket.executionId,
      )
    }
  }
  if (issues.length) {
    const id = selected.includes('/') ? (selected.split('/')[0] ?? '') : ''
    if (!gates.size) fault(id, undefined, false, true)
    for (const stepId of gates) fault(id, stepId, false, true)
  }
  for (const [id, item] of faults) {
    const stepIds = [...item.steps].sort()
    const target: ProblemTarget = id
      ? { kind: 'connection', connectionId: id }
      : { kind: 'setting', layer: 'user', path: ['llm', 'model'] }
    const description = item.reconnect
      ? 'Reconnect the model connection.'
      : id
        ? 'The selected model or connection is unavailable.'
        : 'Select a model before requesting model work.'
    const affected = [
      ...(item.assistant ? ['Assistant'] : []),
      ...stepIds.filter((step) => !item.chat.has(step)),
      ...[...item.chat].sort().map((actor) => `Group Chat: ${actor}`),
    ].join(', ')
    report(
      {
        severity: 'error',
        code: id ? 'CONNECTION_UNAVAILABLE' : 'MODEL_MISSING',
        target,
        affected: affected || id,
        message:
          item.assistant && issues.length
            ? [description, ...issues].join(' ')
            : description,
        actions: item.reconnect
          ? ['reconnect', 'open_settings']
          : ['select_model', 'open_settings'],
      },
      stepIds,
      !item.current,
    )
  }
}

export function problems(
  root: string,
  state: ProjectState,
  definitions: Definitions,
  config: SettingsApi,
  assistant: () => string[],
): ProblemApi & { refresh(): Promise<ProblemDetails[]> } {
  const home = resolve(
    process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio'),
  )
  const inspector = environments(state.tools)
  async function refresh() {
    const flow = await selectedFlow(root)
    const latest = state.executions.latest()
    const current =
      latest &&
      flow &&
      same(latest.flow.key, flow) &&
      ['running', 'waiting', 'blocked', 'paused'].includes(
        latest.state.execution.status,
      )
        ? latest
        : null
    const rows = new Map<string, ProblemDetails>()
    const report: Report = (issue, steps = [], flowOnly = false) => {
      const id = identity(flow, issue)
      const scope: ProblemScope = {}
      if (flow) scope.flow = flow
      if (current && !flowOnly) scope.executionId = current.state.execution.id
      const ids = [
        ...new Set([...(rows.get(id)?.scope.stepIds ?? []), ...steps]),
      ].sort()
      if (ids.length) scope.stepIds = ids
      if (issue.target.kind === 'source') issue.target.stepIds = ids
      rows.set(id, { ...issue, id, scope })
    }
    const settings = await configuration(root, config, report)
    const resolved = flow ? await preview(definitions, flow, report) : null
    if (flow) {
      for (const {
        executionId,
        workId,
        reason,
      } of state.executions.cleanupWarnings(flow)) {
        const issue: Issue = {
          code: 'WORKTREE_CLEANUP',
          severity: 'warning',
          affected: `Merged work ${workId}`,
          message: reason,
          detail: { kind: 'worktree', id: workId },
          target: { kind: 'definition', definition: { ...flow, kind: 'flow' } },
          actions: [],
        }
        const id = identity(flow, issue)
        rows.set(id, { ...issue, id, scope: { flow, executionId } })
      }
      const git = await gitTarget(root)
      if ('blocker' in git)
        report({
          ...git.blocker,
          affected: 'Git working tree',
          target: { kind: 'definition', definition: { ...flow, kind: 'flow' } },
          detail: { kind: 'git', id: root },
          actions: [],
        })
    }
    if (settings) {
      readiness(state, flow, resolved, current, settings, assistant(), report)
      if (resolved) {
        // Inspection never sources setup scripts, even after trust was granted.
        const checks = await inspector.check(
          resolved,
          bindings(settings.fields, root, home),
          true,
          worktrees(root, current),
        )
        for (const check of checks) {
          const { tool, stepIds } = check
          if (check.status === 'ready') continue
          if (check.status === 'untrusted') {
            const { source, revision } = check
            report(
              {
                severity: 'error',
                code: 'SOURCE_UNTRUSTED',
                message: 'Trust is required for this source revision.',
                affected: source,
                target: { kind: 'source', source, revision, stepIds },
                actions: ['trust', 'deny'],
              },
              stepIds,
            )
          } else {
            const pending = check.status === 'pending_worktree'
            report(
              {
                severity: pending ? 'info' : 'error',
                code: pending ? 'TOOL_UNCHECKED' : 'TOOL_BLOCKED',
                message:
                  check.status === 'blocked'
                    ? check.reason
                    : 'Executable check requires the prepared environment or worktree.',
                affected: tool,
                target: { kind: 'tool', tool },
                actions: ['check_tools', 'open_settings'],
              },
              stepIds,
            )
          }
        }
      }
    }
    return [...rows.values()]
  }
  return {
    refresh,
    async get(id, options) {
      options?.signal?.throwIfAborted()
      const row = (await refresh()).find((p) => p.id === id)
      options?.signal?.throwIfAborted()
      if (!row) throw new ApiError('NOT_FOUND', 'Problem no longer exists.')
      return row
    },
    async list(filter = {}, options) {
      options?.signal?.throwIfAborted()
      const { flow, executionId, severity, cursor, limit = 50 } = filter
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        (severity !== undefined &&
          !['info', 'warning', 'error'].includes(severity))
      )
        invalid()
      const rows = (await refresh()).filter(
        ({ scope, severity: level }) =>
          (!flow || (scope.flow && same(flow, scope.flow))) &&
          (executionId === undefined || scope.executionId === executionId) &&
          (!severity || severity === level),
      )
      options?.signal?.throwIfAborted()
      const start =
        cursor === undefined
          ? 0
          : rows.findIndex((row) => row.id === cursor) + 1
      if (cursor !== undefined && !start) invalid()
      const items = rows
        .slice(start, start + limit)
        .map(({ actions, ...problem }) => problem)
      return {
        items,
        nextCursor: start + limit < rows.length ? items.at(-1)?.id : undefined,
      }
    },
  }
}
