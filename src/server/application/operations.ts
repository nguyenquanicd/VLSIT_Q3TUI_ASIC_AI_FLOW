import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AssistantEvent } from '../../api/assistant'
import type { FlowKey } from '../../api/common'
import {
  isCompanionContent,
  isCompanionPath,
} from '../../api/definition-companion'
import { same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type { ExecuteRequest, ExecutionScope } from '../../api/execution'
import type { ClientAccess } from '../../api/project'
import type {
  AuthenticationRequest,
  SettingsLayer,
  SettingsRequest,
} from '../../api/settings'
import { isAuthenticationAttempt } from '../../api/settings'
import type { ChangedArea, ProjectSnapshot } from '../../api/sync'
import type { LogRead } from '../../api/tools'
import type {
  CompanionRef,
  DefinitionDraft,
  DefinitionKey,
  DefinitionKind,
  DuplicateDefinitionRequest,
  SiteChange,
  StepInstanceId,
  WritableDefinitionKey,
} from '../../api/workflow'
import { edits as manualEdits } from '../artifacts/manual'
import {
  recoverIntegration,
  resultService,
  reusable,
} from '../artifacts/service'
import type { Agent } from '../assistant/agent'
import { instructions } from '../assistant/agent-format'
import { reference } from '../assistant/context'
import { delegation } from '../assistant/delegation'
import {
  agentMeter,
  assistantModel,
  configuredAssistantModel,
} from '../assistant/model'
import { operationTools } from '../assistant/operation-tools'
import { permissionPolicy } from '../assistant/policy'
import { assistant } from '../assistant/service'
import type { Call, Decisions } from '../assistant/types'
import {
  definitionTarget,
  selectedFlow,
  workflow,
} from '../definitions/workflow'
import { isBranchTicket } from '../engine/branch-ticket'
import { definitionUpdate } from '../engine/definition-update'
import { executionPreviews } from '../engine/previews'
import { verifyTicketEdit } from '../engine/repair-run'
import { ownsSlot, scheduler } from '../engine/scheduler'
import { validateSelection } from '../engine/selective-plan'
import type { ProjectState } from '../persistence/project-state'
import type { StepWebTransportDependencies } from '../runtime/models/step-web-effects'
import type { ModelSend } from '../runtime/models/types'
import { agentRuntime } from '../runtime/opencode/agent'
import { connections } from '../runtime/opencode/connections'
import { modelSender } from '../runtime/opencode/model'
import { bindings } from '../runtime/tools/environment'
import { readLog } from '../runtime/tools/log'
import { tools } from '../runtime/tools/runner'
import { usage } from '../runtime/usage'
import { discussion } from '../tickets/discussion'
import { discussionModel } from '../tickets/discussion-model'
import { submitAnswer } from '../tickets/questions'
import { repairs } from '../tickets/repair'
import { tickets } from '../tickets/service'
import { fileStamp, settings } from '../workspace/settings'
import { prepareTicketRevision } from '../workspace/worktrees'
import { assistantRequest } from './assistant-requests'
import { problemRequest } from './problem-requests'
import { problems } from './problems'
import { resultRequest } from './result-requests'
import { stepModelRequests } from './step-model-requests'
import { stepWebRequests } from './step-web-requests'
import { ticketRequest } from './ticket-requests'
import { usageRequest } from './usage-requests'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid request.')
}
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function connectionId(v: unknown): string {
  return typeof v === 'string' && v.trim() ? v : invalid()
}
function attempt(input: unknown): [string, string?] {
  if (typeof input === 'string') return [connectionId(input)]
  if (
    !record(input) ||
    Object.keys(input).length !== 2 ||
    !isAuthenticationAttempt(input.attemptId)
  )
    return invalid()
  return [connectionId(input.connectionId), input.attemptId]
}
function authentication(v: unknown): AuthenticationRequest {
  if (!record(v)) return invalid()
  const id = connectionId(v.connectionId)
  const method = v.method
  if (
    method === 'api_key' &&
    typeof v.apiKey === 'string' &&
    v.apiKey.trim() &&
    Object.keys(v).length === 3
  )
    return { connectionId: id, method, apiKey: v.apiKey }
  if (
    (method === 'chatgpt' || method === 'claude') &&
    Object.keys(v).length === 2
  )
    return { connectionId: id, method }
  if (Object.keys(v).length === 3) {
    const variant = v.variant
    if (
      method === 'chatgpt' &&
      (variant === 'chatgpt-token-sharing' ||
        variant === 'chatgpt-browser' ||
        variant === 'chatgpt-headless')
    )
      return { connectionId: id, method, variant }
    if (method === 'claude' && (variant === 'local' || variant === 'isolated'))
      return { connectionId: id, method, variant }
  }
  return invalid()
}
function kind(v: unknown): DefinitionKind {
  if (v === 'flow' || v === 'stage' || v === 'step') return v
  return invalid()
}
function flowKey(v: unknown): FlowKey {
  if (!record(v) || typeof v.id !== 'string' || !record(v.source))
    return invalid()
  const source = v.source
  if (source.kind === 'user' || source.kind === 'project')
    return { source: { kind: source.kind }, id: v.id }
  if (source.kind === 'site' && typeof source.siteId === 'string')
    return { source: { kind: 'site', siteId: source.siteId }, id: v.id }
  return invalid()
}
function stepId(v: unknown): v is StepInstanceId {
  return typeof v === 'string' && /^[^.\s]+\.[^.\s]+$/.test(v)
}
function selectedStepIds(v: unknown): StepInstanceId[] {
  if (!Array.isArray(v) || !v.every(stepId) || new Set(v).size !== v.length)
    return invalid()
  return v
}
function executionScope(v: unknown): ExecutionScope {
  if (v === undefined) return { type: 'all' }
  if (!record(v)) return invalid()
  const { type, from, to } = v
  const keys = Object.keys(v).length
  if (type === 'all' && keys === 1) return { type }
  if (type === 'from' && stepId(from) && keys === 2) return { type, from }
  if (type === 'to' && stepId(to) && keys === 2) return { type, to }
  if (type === 'from-to' && stepId(from) && stepId(to) && keys === 3)
    return { type, from, to }
  if (type === 'selected' && keys === 2)
    return { type, stepIds: selectedStepIds(v.stepIds) }
  return invalid()
}
function executionRequest(v: Record<string, unknown>): ExecuteRequest {
  const { mode, force } = v
  if (
    mode !== undefined &&
    mode !== 'default' &&
    mode !== 'manual' &&
    mode !== 'auto' &&
    mode !== 'unattended'
  )
    return invalid()
  if (force !== undefined && typeof force !== 'boolean') return invalid()
  return { flow: flowKey(v.flow), scope: executionScope(v.scope), mode, force }
}
function key(v: unknown): DefinitionKey {
  if (!record(v)) return invalid()
  return { ...flowKey(v), kind: kind(v.kind) }
}
function companionKey(value: unknown): DefinitionKey {
  if (
    !record(value) ||
    Object.keys(value).length !== 3 ||
    !record(value.source) ||
    Object.keys(value.source).length !== (value.source.kind === 'site' ? 2 : 1)
  )
    return invalid()
  const target = key(value)
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(target.id) ||
    target.id.endsWith('.') ||
    (target.source.kind === 'site' && !target.source.siteId.trim())
  )
    return invalid()
  return target
}
function companionRef(value: unknown, fields: number): CompanionRef {
  if (
    !record(value) ||
    Object.keys(value).length !== fields ||
    !isCompanionPath(value.path)
  )
    return invalid()
  return { key: companionKey(value.key), path: value.path }
}
function companionWritable(
  key: DefinitionKey,
  revision: string | null,
): WritableDefinitionKey {
  if (key.source.kind === 'site')
    throw new ApiError('PERMISSION_DENIED', 'Site definitions are read-only.', {
      target: definitionTarget(key, revision ?? undefined),
    })
  return { ...key, source: key.source }
}
function editTarget(
  route: string,
  input: unknown,
  obj: Record<string, unknown>,
) {
  const revision =
    typeof obj.revision === 'string' && obj.revision.trim()
      ? obj.revision
      : undefined
  switch (route) {
    case 'POST /settings/apply':
      return { kind: 'settings', id: layer(obj.layer), revision }
    case 'POST /workflow/saveDefinition':
    case 'POST /workflow/createDefinition':
      return definitionTarget(key(obj.key), revision)
    case 'POST /workflow/saveCompanion':
    case 'POST /workflow/deleteCompanion':
      return definitionTarget(companionKey(obj.key), revision)
    case 'POST /workflow/changeSite':
      if (obj.scope !== 'user' && obj.scope !== 'project') return invalid()
      return {
        kind: 'site',
        id: `${obj.scope}/${identifier(obj.id)}`,
        revision: typeof obj.commit === 'string' ? obj.commit : undefined,
      }
    case 'POST /workflow/duplicateDefinition':
      return definitionTarget(key(obj.destination))
    case 'POST /workflow/deleteDefinition':
      return definitionTarget(key(input))
    case 'POST /workflow/selectFlow':
      return definitionTarget({ ...flowKey(input), kind: 'flow' })
    case 'POST /execution/resolveDefinitionUpdate':
      return definitionTarget({ ...flowKey(obj.flow), kind: 'flow' }, revision)
    case 'POST /execution/decideStepWebAccess':
      if (typeof obj.executionId === 'string' && obj.executionId.trim())
        return { kind: 'execution', id: obj.executionId }
      break
  }
}
function writable(v: unknown, revision?: string): WritableDefinitionKey {
  const k = key(v)
  if (k.source.kind === 'site')
    throw new ApiError('PERMISSION_DENIED', 'Site definitions are read-only.', {
      target: definitionTarget(k, revision),
    })
  return { ...k, source: k.source }
}
function draft(v: unknown): DefinitionDraft {
  if (!record(v) || typeof v.content !== 'string') return invalid()
  return { key: key(v.key), content: v.content }
}
function drafts(v: unknown) {
  if (v === undefined) return
  if (!Array.isArray(v)) return invalid()
  return v.map(draft)
}
function layer(v: unknown): SettingsLayer {
  if (v === 'user' || v === 'project' || v === 'session') return v
  return invalid()
}
function edits(v: unknown): SettingsRequest {
  if (!record(v) || typeof v.revision !== 'string' || !Array.isArray(v.edits))
    return invalid()
  const scope = layer(v.layer)
  for (const edit of v.edits) {
    if (
      !record(edit) ||
      !Array.isArray(edit.path) ||
      edit.path.length < 2 ||
      edit.path.length > 4 ||
      !edit.path.every((p) => typeof p === 'string' && p.length)
    )
      return invalid()
    if (edit.op !== 'set' && edit.op !== 'remove') return invalid()
    const [group, field] = edit.path
    if (group === 'llm' && field === 'connections') {
      if (scope !== 'user')
        throw new ApiError('PERMISSION_DENIED', 'User settings only.')
      if (edit.path.length !== 3 || (edit.op === 'set' && !record(edit.value)))
        return invalid()
    } else if (edit.op === 'set') {
      const x = edit.value
      if (
        x !== null &&
        typeof x !== 'string' &&
        typeof x !== 'number' &&
        !(Array.isArray(x) && x.every((i) => typeof i === 'number'))
      )
        return invalid()
    }
  }
  return v as SettingsRequest
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return invalid()
  return value
}
function page<T extends { id: string }>(
  items: T[],
  input: Record<string, unknown>,
) {
  const { cursor, limit = 50 } = input
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 500
  )
    return invalid()
  const start =
    cursor === undefined ? 0 : items.findIndex((item) => item.id === cursor) + 1
  if (cursor !== undefined && !start) return invalid()
  const rows = items.slice(start, start + limit)
  return {
    items: rows,
    nextCursor: start + limit < items.length ? rows.at(-1)?.id : undefined,
  }
}
export function createOperations(
  root: string,
  state: ProjectState,
  notify: (areas?: ChangedArea[]) => void,
  toolEvent: (callId?: string) => void,
  send?: ModelSend,
  emit: (event: AssistantEvent) => void = () => {},
  /** Replaces the SDK agent of the Assistant chat in tests. */
  injected?: Agent,
  stepWebTransport?: StepWebTransportDependencies,
) {
  const home = resolve(
    process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio'),
  )
  const config = settings(root, home, state)
  let settingsStamp = config.changeStamp()
  function siteStamp(base: string) {
    // Restore can replace the local copy without rewriting its registry.
    return [
      fileStamp(join(base, 'sites.yaml')),
      fileStamp(join(base, 'sites')),
    ].join('/')
  }
  const siteRoots = { user: home, project: join(root, '.q3studio') }
  const siteStamps = {
    user: siteStamp(home),
    project: siteStamp(siteRoots.project),
  }
  const definitions = workflow(root, home, () =>
    bindings(config.effectiveFields(), root, home),
  )
  const accounts = connections(
    home,
    config,
    undefined,
    (info) => {
      if (!delegated) return
      const changed: ChangedArea[] = ['connections']
      if (info.status === 'connected') recoverConnection(info.id, changed)
      notify(changed)
    },
    state.assistantCatalog,
  )
  const store = state.executions
  const stepModels = stepModelRequests(state, accounts)
  const stepWeb = stepWebRequests(state)
  function requireUpdate(
    { flow, documents }: ReturnType<typeof definitions.captureFlow>,
    revision: string,
  ) {
    const update = definitionUpdate(store, flow, documents)
    if (!update || update.revision !== revision)
      throw new ApiError('CONFLICT', 'Definition update changed.', {
        target: definitionTarget({ ...flow.key, kind: 'flow' }, revision),
        currentRevision: update?.revision,
      })
    return update
  }
  const plans = executionPreviews(
    root,
    definitions,
    config,
    (flow, docs, settings, request, resources) =>
      reusable(root, state, flow, docs, settings, request, resources),
    (flow, documents, revision) => requireUpdate({ flow, documents }, revision),
    home,
    state,
  )
  const recovered = recoverIntegration(root, state)
  const accounting = usage(state, config)
  const sender = send ?? modelSender(home, config)
  const runtime = tools(
    root,
    home,
    state,
    toolEvent,
    sender,
    (questionPosted) => {
      if (!questionPosted) return notify()
      notify(['tickets', 'execution', 'usage'])
      group.scan()
      delegated?.scan()
    },
    stepWebTransport,
  )
  const group = discussion(
    state,
    discussionModel(
      state,
      config,
      accounting,
      sender,
      notify,
      stepWebTransport,
    ),
    () => {
      engine.answersChanged()
      notify(['tickets', 'usage', 'execution'])
      delegated?.scan()
    },
    () => engine.ticketsChanged(),
  )
  let delegated: ReturnType<typeof delegation> | undefined
  let scheduleMerge: (() => void) | undefined
  function changedExecution() {
    scheduleMerge?.()
    notify()
    delegated?.scan()
  }
  const engine = scheduler(
    root,
    store,
    plans,
    definitions,
    config,
    changedExecution,
    runtime.dispatch,
    state,
    group.runTicket,
  )
  if (!recovered) {
    const pending = store.latest()
    if (pending && pending.state.execution.status === 'paused') {
      pending.state.execution.reason =
        'Unfinished integration. Resolve the conflicting Git checkout or index before resuming.'
      store.save(pending)
    }
  }
  const results = resultService(
    root,
    state,
    engine,
    async () => {
      const key = await selectedFlow(root)
      if (!key) return null
      return definitions.resolveFlow(key)
    },
    (ref) => delegated?.reviewReason(ref),
  )
  // Coalesce state transitions. No background publication while paused.
  let merging: Promise<void> | undefined
  let checkoutRetry: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let closing = false
  function retryMerges() {
    if (closing) return
    dirty = true
    if (!merging)
      merging = Promise.resolve()
        .then(async () => {
          while (dirty && !closing) {
            dirty = false
            const retry = await results.retryPending()
            clearTimeout(checkoutRetry)
            if (retry) {
              if (retry.blocked && !closing)
                checkoutRetry = setTimeout(() => scheduleMerge?.(), 2000)
              notify(['execution', 'review', 'artifacts', 'tickets'])
              delegated?.scan()
            }
          }
        })
        .finally(() => {
          merging = undefined
        })
    return merging
  }
  scheduleMerge = () => {
    void retryMerges()
  }
  const startup = runtime.recover(true).then(async () => {
    await engine.checkStale()
    if (recovered) await results.collect()
  })
  let ticketCleanup: Promise<void> | undefined
  const stopWatchingDone = state.tickets.watchDone((workId) => {
    if (closing || state.tickets.retainsWork(workId)) return
    // The write is already durable. Do not turn a cleanup failure into a
    // failed ticket decision. Startup will retry unfinished cleanup.
    ticketCleanup = results.collect(workId).catch(() => {})
  })
  const ticketService = tickets(root, state)
  const conversations = {
    tickets: {
      ...ticketService,
      async submitAnswer(
        request: Parameters<typeof ticketService.submitAnswer>[0],
      ) {
        if (request.intervention?.kind === 'verify') {
          const commit = request.intervention.commit?.toLowerCase()
          const { questionId } = request.questions[0]
          const thread = state.tickets.question(questionId)
          const target = thread.questions.find((q) => q.id === questionId)
          if (!target || thread.ticket.escalation?.questionId !== questionId)
            throw new ApiError('CONFLICT', 'Question changed.')
          const run = state.executions.run(target.context.stepRunId)
          state.tools.assertWritable(run.worktree)
          const selection = commit
            ? await prepareTicketRevision(
                root,
                run.workId,
                run.revision,
                commit,
              )
            : undefined
          let answer: ReturnType<typeof submitAnswer>
          try {
            answer = submitAnswer(state, request, undefined, (current) => {
              selection?.apply()
              verifyTicketEdit(state, current, commit)
            })
          } catch (error) {
            selection?.rollback()
            throw error
          }
          engine.ticketsChanged()
          return answer
        }
        const answer = await ticketService
          .submitAnswer(request)
          .catch(async (error: unknown) => {
            // An external commit can invalidate an open comparison between events.
            if (error instanceof ApiError && error.code === 'CONFLICT')
              await retryMerges()
            throw error
          })
        engine.answersChanged()
        const released = new Map<string, Set<string>>()
        const branchExecutions = new Set<string>()
        for (const target of answer.targets) {
          const { ticket, questions } = state.tickets.question(
            target.questionId,
          )
          if (
            ticket.status !== 'done' ||
            questions[0]?.id !== target.questionId
          )
            continue
          if (isBranchTicket(ticket)) branchExecutions.add(ticket.executionId)
          if (ticket.evidence[0]?.kind !== 'step_loop') continue
          const runs = released.get(ticket.executionId) ?? new Set<string>()
          runs.add(ticket.context.stepRunId)
          released.set(ticket.executionId, runs)
        }
        for (const [id, runs] of released) engine.releaseWaiting(id, runs)
        for (const id of branchExecutions) engine.resumeBranches(id)
        await retryMerges()
        return answer
      },
    },
    review: repairs(root, state, engine, definitions),
  }
  const call: Call = async (route, input, authorization, expectedRevision) => {
    if (
      /^[A-Z]+ \/workflow\/(?:listCompanions|getCompanion|saveCompanion|deleteCompanion)$/.test(
        route,
      )
    )
      throw new ApiError(
        'PERMISSION_DENIED',
        'Companions are managed in Flow Manager.',
      )
    if (
      [
        'POST /workflow/changeSite',
        'POST /workflow/deleteDefinition',
        'POST /workflow/duplicateDefinition',
      ].includes(route) &&
      authorization?.kind !== 'assistant_confirmation'
    )
      throw new ApiError(
        'PERMISSION_DENIED',
        'Assistant confirmation required.',
      )
    if (
      authorization &&
      (route === 'POST /tickets/createFeedback' ||
        route === 'POST /tickets/sendMessage')
    ) {
      const value = await ticketRequest(route, input, {
        ...conversations,
        tickets: tickets(root, state, authorization),
      })
      changedExecution()
      group.scan()
      return value
    }
    const [method, path] = route.split(' ')
    const url = new URL(`http://localhost${path}`)
    if (method === 'GET' && input !== undefined)
      url.searchParams.set('input', JSON.stringify(input))
    const request = new Request(url, {
      method,
      body: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
    })
    const { value, changed } = await dispatch(
      request,
      'manager',
      () => true,
      expectedRevision,
    )
    if (changed?.length) {
      if (changed.includes('settings') || changed.includes('workflow'))
        await engine.checkStale()
      notify(changed)
      if (changed.includes('tickets')) group.scan()
      delegated?.scan()
    }
    return value
  }
  const decisions: Decisions = {
    approve: async (ref, authorization) => {
      const result = await results.approveAsAssistant(ref, authorization)
      notify()
      return result
    },
    answer: async (request, authorization) => {
      const answer = submitAnswer(state, request, authorization)
      engine.answersChanged()
      await retryMerges()
      group.scan()
      notify()
      return answer
    },
  }
  const ask = assistantModel(state, config, accounting, sender, notify)
  // Starts no worker before the first turn.
  const agent: Agent & { close?(): Promise<void> } =
    injected ??
    agentRuntime(home, root, config, undefined, accounts.withdrawReasoning)
  async function permissionMode() {
    try {
      // The effective value. Project settings never grant permissions.
      const { fields } = await config.get('session')
      const field = fields.find(
        (f) => f.path.join('.') === 'assistant.permissions',
      )
      return field?.effective?.value === 'full' ? 'full' : 'ask'
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      return 'ask'
    }
  }
  const projectState = join(root, '.q3studio', 'state')
  const policy = permissionPolicy({
    mode: permissionMode,
    rules: () => state.assistant.rules(),
    paths: () => ({
      projectRoot: root,
      projectState,
      // User definitions beside it stay available.
      credentialStores: [
        join(home, 'credentials'),
        join(homedir(), '.claude'),
        join(homedir(), '.claude.json'),
      ],
      stepWorktrees:
        store
          .latest()
          ?.runs.filter((run) => run.status !== 'completed')
          .map((run) => run.worktree) ?? [],
      settingsFiles: [
        join(home, 'config.yaml'),
        join(root, '.q3studio', 'config.yaml'),
      ],
    }),
  })
  const chat = assistant(
    state,
    call,
    {
      agent,
      meter: agentMeter(state, accounting, notify),
      policy,
      mode: permissionMode,
      instructions: instructions(root, home),
      tools: operationTools(call, decisions, reference),
    },
    emit,
    {
      inherited() {
        try {
          return configuredAssistantModel(config.effectiveFields())
        } catch (error) {
          if (!(error instanceof ApiError)) throw error
          return undefined
        }
      },
      variants: (model, options) => accounts.reasoningVariants(model, options),
      cachedModels: (id, options) => accounts.cachedModels(id, options),
      reasoningChanged: () => notify(['assistant', 'assistant_selection']),
    },
  )
  delegated = delegation(state, ask, decisions, emit, notify)
  const settingsAreas: ChangedArea[] = [
    'settings',
    'connections',
    'assistant',
    'assistant_selection',
    'usage',
    'tools',
  ]
  function settingsChanged() {
    chat.settingsChanged()
    chat.resumeBudget()
    group.scan('settings')
    delegated?.retryFailed()
  }
  async function refreshSharedFiles() {
    await startup
    const changed: ChangedArea[] = []
    const stamp = config.changeStamp()
    if (stamp !== settingsStamp) {
      changed.push(...settingsAreas)
      // An external editor can leave invalid YAML. Still invalidate open views.
      try {
        config.effectiveFields()
        settingsChanged()
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
      }
    }
    for (const scope of ['user', 'project'] as const) {
      const base = siteRoots[scope]
      const next = siteStamp(base)
      if (
        next === siteStamps[scope] ||
        fileStamp(join(base, 'sites', '.lock')) !== 'missing'
      )
        continue
      siteStamps[scope] = next
      if (!changed.includes('workflow')) changed.push('workflow')
    }
    if (!changed.length) return
    await engine.checkStale()
    notify(changed)
    settingsStamp = stamp
  }
  function recoverConnection(id: string, changed: ChangedArea[]) {
    group.scan({ connectionId: id })
    if (engine.reconnected(id)) changed.push('execution')
    if (chat.reconnected(id)) changed.push('assistant')
    delegated?.retryFailed()
  }
  const diagnostics = problems(
    root,
    state,
    definitions,
    config,
    () => delegated?.problems() ?? [],
  )
  delegated.scan()
  group.scan()
  function visibleTools() {
    const current = store.latest()?.state.execution
    return state.tools.visible(
      current && ownsSlot(current.status) ? current.id : undefined,
    )
  }
  async function checks(inspect: boolean | { source: string }) {
    const flow = await selectedFlow(root)
    if (!flow) throw new ApiError('BLOCKED', 'Select a flow.')
    const current = store.latest()
    const trees = new Map<StepInstanceId, string>()
    const blockedSources = new Map<StepInstanceId, string>()
    const executionId =
      current && same(current.flow.key, flow)
        ? current.state.execution.id
        : undefined
    if (current && executionId) {
      for (const run of current.runs) {
        const step = current.state.steps[run.stepId]
        if (
          step?.currentRunId === run.id &&
          (run.status === 'blocked' || typeof inspect === 'object') &&
          run.worktree ===
            join(root, '.q3studio', 'state', 'worktrees', run.workId)
        ) {
          trees.set(run.stepId, run.worktree)
          const source = current.trustBlocks?.[run.id]?.source
          if (source) blockedSources.set(run.stepId, source)
        }
      }
    }
    const items = await runtime.check(
      await definitions.resolveFlow(flow),
      bindings((await config.get('user')).fields, root, home),
      inspect,
      trees,
      blockedSources,
    )
    return { items, executionId }
  }
  async function selected(): Promise<ProjectSnapshot['selectedFlow']> {
    await startup
    const current = await selectedFlow(root)
    if (!current) return null
    const flow = (await definitions.listFlows()).find((f) =>
      same(f.key, current),
    )
    if (!flow) return null
    const preview = await definitions.previewFlow({ flow: current })
    if (preview.resolved) {
      const tools = await runtime.check(
        preview.resolved,
        bindings((await config.get('user')).fields, root, home),
        true,
      )
      for (const tool of tools) {
        if (tool.status === 'ready') continue
        const reason =
          tool.status === 'blocked'
            ? tool.reason
            : tool.status === 'untrusted'
              ? `Trust required for ${tool.source}`
              : 'Pending environment or worktree check.'
        preview.diagnostics.push({
          severity: 'warning',
          code: `TOOL_${tool.status.toUpperCase()}`,
          message: [tool.tool, tool.stepIds.join(', '), reason].join(' - '),
        })
      }
    }
    return {
      flow,
      validation: {
        valid: !!preview.resolved,
        diagnostics: preview.diagnostics,
      },
    }
  }
  async function dispatch(
    request: Request,
    access: ClientAccess,
    stillAttached: () => boolean,
    expectedRevision?: string,
    signal = request.signal,
  ): Promise<{ value: unknown; changed?: ChangedArea[] }> {
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    const raw = url.searchParams.get('input')
    let input: unknown
    try {
      input =
        request.method === 'POST'
          ? await request.json()
          : raw === null
            ? undefined
            : JSON.parse(raw)
    } catch {
      return invalid()
    }
    await startup
    const attached = () => {
      if (!stillAttached())
        throw new ApiError('PERMISSION_DENIED', 'Disconnected client.')
    }
    attached()
    if (route.startsWith('GET /problems/'))
      return { value: await problemRequest(route, input, diagnostics) }
    if (route.startsWith('GET /assistant/'))
      return {
        value: await assistantRequest(route, input, chat.api, {
          signal,
        }),
      }
    if (route.startsWith('GET /usage/'))
      return { value: await usageRequest(route, input, accounting) }
    if (route === 'GET /review/previewRepair' && access !== 'manager')
      throw new ApiError(
        'PERMISSION_DENIED',
        'Only the manager can plan repairs.',
      )
    if (
      route.startsWith('GET /tickets/') ||
      route === 'GET /review/previewRepair'
    )
      return { value: await ticketRequest(route, input, conversations) }
    if (route.startsWith('GET /artifacts/') || route.startsWith('GET /review/'))
      return { value: await resultRequest(route, input, results) }
    const obj = record(input) ? input : {}
    switch (route) {
      case 'GET /execution/listInvocations': {
        const id = identifier(obj.stepRunId)
        store.run(id)
        return { value: page(state.tools.invocations(id), obj) }
      }
      case 'GET /tools/listCalls':
        return { value: visibleTools() }
      case 'GET /tools/listHistory':
        return {
          value: page(
            state.tools.calls().filter((c) => c.endedAt),
            obj,
          ),
        }
      case 'GET /tools/getCall':
        return { value: state.tools.call(identifier(input)) }
      case 'GET /tools/readLog': {
        const call = state.tools.call(identifier(obj.id))
        const r = obj.read
        if (
          r !== undefined &&
          (!record(r) ||
            Object.keys(r).length !== 1 ||
            !(
              typeof r.after === 'string' ||
              typeof r.before === 'string' ||
              typeof r.tail === 'number'
            ))
        )
          return invalid()
        return {
          value: await readLog(
            root,
            call.executionId,
            call.id,
            r as LogRead | undefined,
          ),
        }
      }
      case 'GET /execution/getState':
        return { value: results.executionState(identifier(input)) }
      case 'GET /execution/getSelection':
        return { value: store.selection(flowKey(input)) }
      case 'GET /execution/getStepModel':
        return { value: stepModels.get(input, access) }
      case 'GET /execution/getStepModelVariants':
        return { value: await stepModels.variants(input, signal, attached) }
      case 'GET /execution/getStepWebAccess':
        return { value: stepWeb.get(input, access) }
      case 'GET /execution/getResolvedFlow':
        return { value: store.get(identifier(input)).flow }
      case 'GET /execution/getStepRun':
        return { value: store.run(identifier(input)) }
      case 'GET /execution/listExecutions':
        return { value: page(store.list(flowKey(obj.flow)), obj) }
      case 'GET /execution/listActivities':
        return {
          value: page(store.get(identifier(obj.executionId)).activities, obj),
        }
      case 'GET /execution/listStepRuns': {
        if (obj.stepId !== undefined && !stepId(obj.stepId)) return invalid()
        const runs = store.get(identifier(obj.executionId)).runs
        return {
          value: page(
            runs.filter(
              (r) => obj.stepId === undefined || r.stepId === obj.stepId,
            ),
            obj,
          ),
        }
      }
      case 'GET /execution/getDefinitionUpdate': {
        const key = flowKey(input)
        const selected = await selectedFlow(root)
        if (!selected || !same(key, selected)) return { value: null }
        const { flow, documents } = definitions.captureFlow(key)
        return { value: definitionUpdate(store, flow, documents) }
      }
      case 'POST /execution/preview':
        return {
          value: await plans.preview(
            executionRequest(obj),
            access === 'manager',
          ),
        }
      case 'GET /connections/list':
        return { value: await accounts.list({ signal }) }
      case 'GET /connections/listModels':
        return {
          value: await accounts.listModels(connectionId(input), {
            signal,
          }),
        }
      case 'GET /settings/get':
        return { value: await config.get(layer(input)) }
      case 'POST /settings/validate':
        return { value: await config.validate(edits(input)) }
      case 'GET /workflow/listSites':
        return { value: await definitions.listSites() }
      case 'GET /workflow/listFlows':
        return { value: await definitions.listFlows() }
      case 'GET /workflow/listDefinitions':
        return { value: await definitions.listDefinitions(kind(input)) }
      case 'GET /workflow/resolveFlow':
        return { value: await definitions.resolveFlow(flowKey(input)) }
      case 'GET /workflow/getDefinitionTemplate':
        return { value: await definitions.getDefinitionTemplate(kind(input)) }
      case 'GET /workflow/getDefinition':
        return { value: await definitions.getDefinition(key(input)) }
      case 'GET /workflow/listCompanions':
        return { value: await definitions.listCompanions(companionKey(input)) }
      case 'GET /workflow/getCompanion': {
        const value = await definitions.getCompanion(companionRef(input, 2))
        return {
          value: access === 'manager' ? value : { ...value, readOnly: true },
        }
      }
      case 'GET /workflow/getDefinitionDependents':
        return { value: await definitions.getDefinitionDependents(key(input)) }
      case 'POST /workflow/validateDefinition':
        return { value: await definitions.validateDefinition(draft(input)) }
      case 'POST /workflow/previewFlow':
        return {
          value: await definitions.previewFlow({
            flow: flowKey(obj.flow),
            drafts: drafts(obj.drafts),
          }),
        }
      case 'POST /workflow/previewStage':
        return {
          value: await definitions.previewStage({
            stage: key(obj.stage),
            drafts: drafts(obj.drafts),
          }),
        }
      case 'POST /workflow/previewStep':
        return {
          value: await definitions.previewStep({
            step: key(obj.step),
            drafts: drafts(obj.drafts),
          }),
        }
    }
    if (access !== 'manager')
      throw new ApiError(
        'PERMISSION_DENIED',
        'Only the manager can edit this project.',
        { target: editTarget(route, input, obj) },
      )
    if (route === 'POST /execution/setStepModel') {
      await stepModels.set(input, signal, attached)
      return { value: undefined, changed: ['execution'] }
    }
    if (route === 'POST /execution/decideStepWebAccess') {
      stepWeb.decide(input, signal, attached)
      return { value: undefined, changed: ['execution'] }
    }
    if (route.startsWith('POST /assistant/')) {
      const value = await assistantRequest(route, input, chat.api, {
        setReasoning: (input) =>
          chat.setReasoning(input, { signal: request.signal }, attached),
      })
      if (route.endsWith('/setModel')) delegated?.retryFailed()
      const selection =
        route === 'POST /assistant/setModel' ||
        route === 'POST /assistant/setReasoning' ||
        route === 'POST /assistant/newSession' ||
        route === 'POST /assistant/switchSession'
      return {
        value,
        changed: selection
          ? ['assistant', 'assistant_selection']
          : ['assistant'],
      }
    }
    if (route === 'POST /execution/saveSelection') {
      if (Object.keys(obj).length !== 2) return invalid()
      const key = flowKey(obj.flow)
      const stepIds = selectedStepIds(obj.stepIds)
      const { flow } = definitions.captureFlow(key)
      validateSelection(
        stepIds,
        new Set(flow.stages.flatMap(({ steps }) => steps.map(({ id }) => id))),
      )
      if (!stillAttached())
        throw new ApiError('PERMISSION_DENIED', 'Disconnected client.')
      store.saveSelection({ flow: key, stepIds })
      return { value: undefined }
    }
    if (state.integration.pending()) {
      if (results.publishing() || !recoverIntegration(root, state))
        throw new ApiError(
          'CONFLICT',
          'Unfinished integration. Resolve the conflicting Git checkout or index first.',
        )
      await results.collect()
    }
    if (
      route.startsWith('POST /tickets/') ||
      route === 'POST /review/confirmRepair'
    )
      return {
        value: await ticketRequest(route, input, conversations),
        changed:
          route === 'POST /review/confirmRepair' ||
          route === 'POST /tickets/submitAnswer'
            ? ['tickets', 'review', 'execution', 'artifacts']
            : ['tickets', 'review', 'execution'],
      }
    if (route === 'POST /artifacts/confirmManualEdit') {
      if (obj.action === 'commit' && state.tools.unresolved().length) {
        const flow = await selectedFlow(root)
        if (!flow)
          throw new ApiError('CONFLICT', 'Select the edited flow first.')
        const edits = await manualEdits(
          root,
          state,
          await definitions.resolveFlow(flow),
        )
        const edit = edits.find(
          (item) => item.id === obj.id && item.revision === obj.revision,
        )
        if (!edit)
          throw new ApiError('CONFLICT', 'The edited worktree changed.')
        if (edit.source.kind === 'worktree')
          state.tools.assertWritable(
            join(root, '.q3studio', 'state', 'worktrees', edit.source.workId),
          )
      }
      return {
        value: await resultRequest(route, input, results),
        changed: ['execution', 'artifacts', 'review'],
      }
    }
    if (route === 'POST /review/approve' && typeof obj.stepRunId === 'string')
      state.tools.assertWritable(state.executions.run(obj.stepRunId).worktree)
    if (route.startsWith('POST /review/'))
      return {
        value: await resultRequest(route, input, results),
        changed:
          route === 'POST /review/approve'
            ? ['execution', 'review', 'artifacts', 'tickets']
            : ['review'],
      }
    const changed: ChangedArea[] = ['workflow']
    switch (route) {
      case 'POST /tools/check':
        return { value: (await checks(false)).items }
      case 'POST /workspace/trustExternalSource':
      case 'POST /workspace/denyExternalSource': {
        const source = identifier(obj.source),
          revision = identifier(obj.revision)
        const grant = route === 'POST /workspace/trustExternalSource'
        const { items: pending, executionId } = await checks(
          grant ? true : { source },
        )
        const revisions = pending.flatMap((check) =>
          check.status === 'untrusted' && check.source === source
            ? [check.revision]
            : [],
        )
        if (!revisions.includes(revision))
          throw new ApiError(
            'CONFLICT',
            'Source revision changed. Check tools again.',
            {
              target: { kind: 'source', id: source, revision },
              currentRevision: revisions[0],
            },
          )
        if (!stillAttached())
          throw new ApiError('PERMISSION_DENIED', 'Disconnected client.')
        state.tools.decide(source, revision, grant)
        if (
          grant &&
          executionId &&
          (source.startsWith('worktree-script:') ||
            source.startsWith('script:'))
        ) {
          const current = store.get(executionId)
          let changed = false
          for (const run of current.runs) {
            const block = current.trustBlocks?.[run.id]
            if (block?.source !== source || block.revision === revision)
              continue
            if (
              !pending.some(
                (item) =>
                  item.status === 'untrusted' &&
                  item.source === source &&
                  item.revision === revision &&
                  item.stepIds.includes(run.stepId),
              )
            )
              continue
            block.revision = revision
            changed = true
          }
          if (changed) store.save(current)
        }
        const areas: ChangedArea[] = ['tools', 'workflow']
        if (
          grant &&
          executionId &&
          engine.releaseTrust(executionId, source, revision)
        )
          areas.push('execution')
        return { value: undefined, changed: areas }
      }
      case 'POST /tools/interrupt':
        return { value: await runtime.interrupt(identifier(input), engine) }
      case 'POST /tools/retry':
        return { value: await runtime.retry(identifier(input), engine) }
      case 'POST /execution/resolveDefinitionUpdate': {
        const key = flowKey(obj.flow)
        const revision = identifier(obj.revision)
        if (obj.action !== 'later' && obj.action !== 'rerun') return invalid()
        const selected = await selectedFlow(root)
        if (!selected || !same(key, selected))
          throw new ApiError('CONFLICT', 'Selected flow changed.', {
            target: definitionTarget({ ...key, kind: 'flow' }, revision),
          })
        if (obj.action === 'rerun')
          return { value: await plans.preview({ flow: key }, true, revision) }
        requireUpdate(definitions.captureFlow(key), revision)
        store.defer(key, revision)
        return { value: null, changed: ['workflow'] }
      }
      case 'POST /execution/execute': {
        const result = await engine.execute(
          identifier(obj.previewId),
          stillAttached,
        )
        return {
          value: result,
          changed: result.outcome === 'started' ? ['execution'] : [],
        }
      }
      case 'POST /execution/pause':
        await merging
        return {
          value: await engine.pause(identifier(input)),
          changed: ['execution'],
        }
      case 'POST /execution/resume':
        await runtime.recover()
        await engine.resume(identifier(input))
        await retryMerges()
        return {
          value: undefined,
          changed: ['execution'],
        }
      case 'POST /usage/increaseBudget': {
        const value = await usageRequest(route, input, accounting)
        const id = identifier(obj.executionId)
        const budget = await accounting.getBudget({
          owner: 'execution',
          executionId: id,
        })
        if (budget && !budget.held) engine.releaseWaiting(id)
        return { value, changed: ['usage', 'tickets', 'execution'] }
      }
      case 'POST /connections/retryRequest': {
        const requestId = identifier(input)
        if (chat.retry(requestId))
          return { value: undefined, changed: ['assistant', 'usage'] }
        state.tickets.atomic(() => {
          const id = state.models.retry(requestId)
          const work = state.tools.invocation(id)
          if (work.heldRequest?.action !== 'retry')
            throw new ApiError('BLOCKED', 'This request does not offer Retry.')
          if (
            work.heldRequest?.requestId !== requestId ||
            work.status !== 'waiting'
          )
            throw new ApiError(
              'CONFLICT',
              'Model request is no longer waiting.',
            )
          engine.retry(work.stepRunId)
        })
        return { value: undefined, changed: ['execution', 'usage'] }
      }
      case 'POST /connections/authenticate':
        return {
          value: await accounts.authenticate(authentication(input)),
          changed: ['connections'],
        }
      case 'POST /connections/cancelAuthentication':
        return {
          value: await accounts.cancelAuthentication(...attempt(input)),
          changed: ['connections'],
        }
      case 'POST /connections/reconnect': {
        const [id, attemptId] = attempt(input)
        const value = await accounts.reconnect(id, attemptId)
        return attemptId || value.status === 'connecting'
          ? { value }
          : { value, changed: ['connections'] }
      }
      case 'POST /settings/apply': {
        const value = await config.apply(edits(input))
        settingsStamp = config.changeStamp()
        settingsChanged()
        return { value, changed: [...settingsAreas] }
      }
      case 'POST /workflow/changeSite': {
        const { scope, id, action, version, source, commit } = obj
        if (scope !== 'project' && scope !== 'user') return invalid()
        const site = { scope, id: identifier(id) } as const
        let change: SiteChange
        if (action === 'install')
          change = {
            ...site,
            action,
            source: identifier(source),
            version: identifier(version),
          }
        else if (action === 'update')
          change = {
            ...site,
            action,
            version: identifier(version),
            commit: identifier(commit),
          }
        else if (action === 'uninstall' || action === 'restore')
          change = { ...site, action, commit: identifier(commit) }
        else return invalid()
        await definitions.changeSite(change)
        siteStamps[scope] = siteStamp(siteRoots[scope])
        return { value: undefined, changed }
      }
      case 'POST /workflow/selectFlow': {
        const flow = flowKey(input)
        const current = store.latest()?.state.execution
        if (current && ownsSlot(current.status) && !same(current.flow, flow))
          throw new ApiError(
            'CONFLICT',
            'Pause the active execution before switching flows.',
          )
        return { value: await definitions.selectFlow(flow), changed }
      }
      case 'POST /workflow/createDefinition':
        return {
          value: await definitions.createDefinition({
            ...draft(input),
            key: writable(obj.key),
          }),
          changed,
        }
      case 'POST /workflow/saveDefinition':
        if (typeof obj.revision !== 'string') return invalid()
        return {
          value: await definitions.saveDefinition({
            ...draft(input),
            key: writable(obj.key, obj.revision),
            revision: obj.revision,
          }),
          changed,
        }
      case 'POST /workflow/saveCompanion': {
        const ref = companionRef(input, 4)
        const { content, revision } = obj
        if (
          !isCompanionContent(content) ||
          (revision !== null &&
            (typeof revision !== 'string' || !revision.trim()))
        )
          return invalid()
        return {
          value: await definitions.saveCompanion({
            ...ref,
            key: companionWritable(ref.key, revision),
            content,
            revision,
          }),
          changed,
        }
      }
      case 'POST /workflow/deleteCompanion': {
        const ref = companionRef(input, 3)
        const { revision } = obj
        if (typeof revision !== 'string' || !revision.trim()) return invalid()
        return {
          value: await definitions.deleteCompanion({
            ...ref,
            key: companionWritable(ref.key, revision),
            revision,
          }),
          changed,
        }
      }
      case 'POST /workflow/deleteDefinition': {
        const target = writable(input)
        if (
          expectedRevision !== undefined &&
          (await definitions.getDefinition(target)).revision !==
            expectedRevision
        )
          throw new ApiError(
            'CONFLICT',
            'Definition changed. Request a new proposal.',
          )
        return { value: await definitions.deleteDefinition(target), changed }
      }
      case 'POST /workflow/duplicateDefinition': {
        const source = key(obj.source)
        const destination = writable(obj.destination)
        if (source.kind !== destination.kind) return invalid()
        if (
          expectedRevision !== undefined &&
          (await definitions.getDefinition(source)).revision !==
            expectedRevision
        )
          throw new ApiError(
            'CONFLICT',
            'Definition changed. Request a new proposal.',
          )
        return {
          value: await definitions.duplicateDefinition({
            source,
            destination,
          } as DuplicateDefinitionRequest),
          changed,
        }
      }
      default:
        throw new ApiError('NOT_FOUND', 'Unknown operation.')
    }
  }
  return {
    selected,
    refreshSharedFiles,
    executionState: results.executionState,
    visibleTools,
    async dispatch(...args: Parameters<typeof dispatch>) {
      const response = await dispatch(...args)
      if (
        response.changed?.includes('review') &&
        !args[0].url.endsWith('/tickets/submitAnswer')
      )
        scheduleMerge?.()
      if (
        response.changed?.includes('connections') &&
        record(response.value) &&
        response.value.status === 'connected' &&
        typeof response.value.id === 'string' &&
        args[1] === 'manager' &&
        args[2]()
      ) {
        recoverConnection(response.value.id, response.changed)
      }
      const path = new URL(args[0].url).pathname
      if (
        // These STEP edits only invalidate the UI; they do not dispatch work.
        path !== '/execution/setStepModel' &&
        path !== '/execution/decideStepWebAccess' &&
        response.changed?.some(
          (area) =>
            area === 'execution' ||
            area === 'review' ||
            area === 'tickets' ||
            area === 'connections',
        )
      )
        delegated?.scan()
      if (response.changed?.includes('tickets')) group.scan()
      return response
    },
    background: () =>
      !!merging ||
      engine.background() ||
      group.background() ||
      chat.background() ||
      !!delegated?.background(),
    refreshProblems: () => diagnostics.refresh(),
    assistantProblems: () => delegated?.problems() ?? [],
    engine,
    async close() {
      closing = true
      stopWatchingDone()
      clearTimeout(checkoutRetry)
      await Promise.all([startup, merging, ticketCleanup])
      const pending = delegated
      delegated = undefined
      // Abort scheduler-owned ticket turns before shutting down their responder.
      await Promise.all([
        engine.close(),
        group.close(),
        chat.close(),
        agent.close?.(),
        pending?.close(),
      ])
      await Promise.all([
        accounts.close(),
        'close' in sender && typeof sender.close === 'function'
          ? sender.close()
          : undefined,
      ])
    },
  }
}
