// @ts-expect-error Bun embeds Markdown as text in the server executable.
import flow from '../../../spec/flow.md' with { type: 'text' }
// @ts-expect-error Bun embeds Markdown as text in the server executable.
import stage from '../../../spec/stage.md' with { type: 'text' }
// @ts-expect-error Bun embeds Markdown as text in the server executable.
import step from '../../../spec/step.md' with { type: 'text' }
import type { AssistantContext } from '../../api/assistant'
import type { Page } from '../../api/common'
import { same } from '../../api/definition-preview'
import { definitionSchemas } from '../../api/definition-schemas'
import { ApiError } from '../../api/error'
import type { ExecutionState, StepRun } from '../../api/execution'
import type { StepResult } from '../../api/review'
import type {
  ConnectionInfo,
  SettingsValidation,
  SettingsView,
} from '../../api/settings'
import type { Message, Question, Ticket } from '../../api/tickets'
import type { LogChunk, ToolCallDetails } from '../../api/tools'
import type { DefinitionKey, FlowPreview, Site } from '../../api/workflow'
import type { ProjectState } from '../persistence/project-state'
import type { Call } from './types'

export function reference(): string {
  const chapters: string[] = [flow, stage, step]
  return chapters
    .map((text, index) => {
      const kind = (['flow', 'stage', 'step'] as const)[index]
      if (!kind) throw new Error('Missing definition kind.')
      const sections = text.replaceAll('\r', '').split(/^(?=## )/m)
      const reference = sections
        .filter(
          (s) => !s.startsWith('## Acceptance') && !s.startsWith('## Example'),
        )
        .map((s) => s.split('\n\n').slice(0, 2).join('\n\n'))
        .join('\n')
      return [
        reference,
        JSON.stringify(definitionSchemas[kind]),
        sections.find((s) => s.startsWith('## Example')),
      ].join('\n\n')
    })
    .join('\n\n')
}

type Binding<K extends AssistantContext['workbench']> = Extract<
  AssistantContext,
  { workbench: K }
>

function conflict(): never {
  throw new ApiError(
    'CONFLICT',
    'The selected items do not share the specified context.',
  )
}

async function optional<T>(request: Promise<T>) {
  try {
    return await request
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') return null
    throw error
  }
}

// Project evidence is untrusted. Do not forward credential fields, sign-in
// prompts, or common credential literals embedded in diagnostics and logs.
export function sanitize(value: unknown): unknown {
  if (typeof value === 'string')
    return value
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
        '[redacted]',
      )
      .replace(
        /\b(?:Bearer|Basic)[ \t]+[^\s"']+|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}/gi,
        '[redacted]',
      )
      .replace(
        /https?:\/\/[^\s"'<>]*[?&](?:code|state|access_token|client_id)=[^\s"'<>]*/gi,
        '[redacted]',
      )
      .replace(/(https?:\/\/)[^/\s]+@/gi, '$1[redacted]@')
      .replace(
        /((?:(?:api[ _-]?key|password|secret|token|authorization|cookie|private[_-]?key)["']?[ \t]*[:=][ \t]*|--(?:api-key|password|secret|token)[ \t]+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}]+)/gi,
        '$1[redacted]',
      )
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') {
    if (
      'path' in value &&
      Array.isArray(value.path) &&
      value.path[0] === 'tools' &&
      value.path[2] === 'env'
    )
      return { path: sanitize(value.path), redacted: true }
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, v]) =>
            !/(?:authorization|apikey|secret|password|credentials?|credentialenv|token|signin|privatekey|cookie|^env)$/i.test(
              key.replace(/[_-]/g, ''),
            ) &&
            !(
              key === 'key' &&
              typeof v === 'string' &&
              'type' in value &&
              value.type === 'key'
            ),
        )
        .map(([key, v]) => [key, sanitize(v)]),
    )
  }
  return value
}

async function settingsView(
  { layer, setting }: Binding<'settings'>,
  call: Call,
) {
  const view = (await call('GET /settings/get', layer)) as SettingsView
  if (view.layer !== layer) conflict()
  const selected = (path: string[]) =>
    !setting ||
    path.join('.') === setting ||
    path.join('.').startsWith(`${setting}.`)
  const fields = view.fields
    .filter((f) => selected(f.path))
    .map(({ path, effective }) =>
      path[0] === 'tools' && path[2] === 'env'
        ? { path, source: effective?.source, redacted: true }
        : { path, effective },
    )
  const validation = (await call('POST /settings/validate', {
    layer,
    revision: view.revision,
    edits: [],
  })) as SettingsValidation
  const connections = (await call('GET /connections/list')) as ConnectionInfo[]
  return {
    revision: view.revision,
    fields,
    diagnostics: validation.diagnostics.filter((d) => selected(d.path)),
    connections: connections
      .filter(
        (c) =>
          !setting ||
          setting === 'llm.model' ||
          selected(['llm', 'connections', c.id]),
      )
      .map(({ id, provider, method, status, reason }) => ({
        id,
        provider,
        method,
        status,
        reason,
      })),
  }
}

async function definitionView(
  { draft, definition, nodeId, site }: Binding<'flow_manager'>,
  call: Call,
) {
  const key = definition ?? draft?.key
  if (site) {
    const sites = (await call('GET /workflow/listSites')) as Site[]
    const current = sites.find(
      (s) => s.scope === site.scope && s.id === site.id,
    )
    if (key || nodeId || !current || current.commit !== site.commit) conflict()
    return { site: current }
  }
  if (!key)
    return {
      flows: await call('GET /workflow/listFlows'),
      sites: await call('GET /workflow/listSites'),
    }
  if (draft && (key.kind !== draft.key.kind || !same(key, draft.key)))
    conflict()
  const document = draft ?? (await call('GET /workflow/getDefinition', key))
  const drafts = draft ? [draft] : undefined
  const routes: Record<DefinitionKey['kind'], string> = {
    flow: 'POST /workflow/previewFlow',
    stage: 'POST /workflow/previewStage',
    step: 'POST /workflow/previewStep',
  }
  const target = key.kind === 'flow' ? { id: key.id, source: key.source } : key
  const preview = await call(routes[key.kind], { [key.kind]: target, drafts })
  return { document, nodeId, preview }
}

async function executionView(
  { executionId, stepRunId, revision }: Binding<'execution'>,
  call: Call,
) {
  const state = (await call(
    'GET /execution/getState',
    executionId,
  )) as ExecutionState
  if (state.execution.id !== executionId || (!stepRunId && revision)) conflict()
  if (!stepRunId) return { state }
  const run = (await call('GET /execution/getStepRun', stepRunId)) as StepRun
  if (run.id !== stepRunId || run.executionId !== executionId) conflict()
  // Step Inspect binds the Git revision. A historical result can instead
  // specify its own revision, which must never fall back to the latest.
  const exact = revision && revision !== run.revision
  const result = (await optional(
    call(
      'GET /review/getResult',
      exact ? { stepRunId, revision } : { stepRunId },
    ),
  )) as StepResult | null
  if (!result) {
    if (exact) conflict()
    return {
      state,
      run,
      result,
      invocations: await call('GET /execution/listInvocations', {
        stepRunId,
        limit: 20,
      }),
    }
  }
  if (
    result.stepId !== run.stepId ||
    result.ref.stepRunId !== stepRunId ||
    (exact && result.ref.revision !== revision)
  )
    conflict()
  const checks = await call('GET /review/getChecks', result.ref)
  const reviewItems = result.review.total
    ? await call('GET /review/getReviewItems', {
        result: result.ref,
        limit: 20,
      })
    : undefined
  return { state, run, result, checks, reviewItems }
}

async function messages(
  ticketId: string,
  messageId: string | undefined,
  call: Call,
) {
  let cursor: string | undefined
  let recent: Message[] = []
  do {
    const page = (await call('GET /tickets/listMessages', {
      ticketId,
      cursor,
      limit: 100,
    })) as Page<Message>
    if (page.items.some((m) => m.ticketId !== ticketId)) conflict()
    const selected = page.items.find((m) => m.id === messageId)
    if (selected) return [selected]
    if (!messageId) recent = recent.concat(page.items).slice(-10)
    if (page.nextCursor && page.nextCursor === cursor) conflict()
    cursor = page.nextCursor
  } while (cursor)
  if (messageId)
    throw new ApiError(
      'NOT_FOUND',
      'Selected message not found in this thread.',
    )
  return recent
}

async function chat(
  state: ProjectState,
  binding: Binding<'group_chat'>,
  call: Call,
) {
  const { messageId, questionId } = binding
  const question = questionId
    ? ((await call('GET /tickets/getQuestion', questionId)) as Question)
    : undefined
  let ticketId = binding.ticketId ?? question?.ticketId
  if (!ticketId && messageId) {
    // The operation only lists messages by thread or flow. Locate the owning
    // thread, then read its public view through the same manager operations.
    const matches = state.tickets
      .all()
      .filter((t) => t.messages.some((m) => m.id === messageId))
    if (matches.length > 1) conflict()
    ticketId = matches[0]?.ticket.id
    if (!ticketId)
      throw new ApiError('NOT_FOUND', 'Selected message not found.')
  }
  if (!ticketId) return {}
  if (
    question &&
    (question.id !== questionId || question.ticketId !== ticketId)
  )
    conflict()
  const ticket = (await call('GET /tickets/getTicket', ticketId)) as Ticket
  if (ticket.id !== ticketId) conflict()
  const thread = await messages(ticketId, messageId, call)
  const context =
    question?.context ??
    (messageId ? thread[0]?.context : undefined) ??
    ticket.context
  const run = (await call(
    'GET /execution/getStepRun',
    context.stepRunId,
  )) as StepRun
  if (run.id !== context.stepRunId || run.workId !== context.workId) conflict()
  return {
    ticket,
    question,
    messages: thread,
    run,
    participants: await call('GET /tickets/listParticipants', ticketId),
  }
}

async function resolve(
  state: ProjectState,
  binding: AssistantContext,
  call: Call,
) {
  switch (binding.workbench) {
    case 'home': {
      const { flow } = binding
      const problems = await optional(
        call('GET /problems/list', { flow, limit: 30 }),
      )
      if (!flow)
        return { flows: await call('GET /workflow/listFlows'), problems }
      const preview = (await call('POST /workflow/previewFlow', {
        flow,
      })) as FlowPreview
      return { flow, diagnostics: preview.diagnostics, problems }
    }
    case 'settings':
      return settingsView(binding, call)
    case 'flow_manager':
      return definitionView(binding, call)
    case 'execution':
      return executionView(binding, call)
    case 'group_chat':
      return chat(state, binding, call)
    case 'task_manager': {
      const id = binding.toolCallId
      if (!id) return { calls: await call('GET /tools/listCalls') }
      const tool = (await call('GET /tools/getCall', id)) as ToolCallDetails
      if (tool.id !== id) conflict()
      const log = (await optional(
        call('GET /tools/readLog', { id, read: { tail: 80 } }),
      )) as LogChunk | null
      return { tool, log: log?.text.slice(-12000) ?? null }
    }
    default:
      throw new ApiError('VALIDATION_ERROR', 'Unknown Assistant workbench.')
  }
}

export async function context(
  state: ProjectState,
  binding: AssistantContext,
  call: Call,
): Promise<unknown> {
  const selection = structuredClone(binding)
  const view = await resolve(state, selection, call)
  return sanitize({ project: state.root, binding: selection, ...view })
}
