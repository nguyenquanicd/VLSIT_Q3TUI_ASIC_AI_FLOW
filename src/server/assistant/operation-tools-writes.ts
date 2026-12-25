/** One tool per change the user can delegate to the Assistant. */

import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createTwoFilesPatch } from 'diff'
import type { AssistantConfirmationDiff } from '../../api/assistant'
import type { FlowKey } from '../../api/common'
import { same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type {
  DefinitionUpdate,
  ExecutionPreview,
  ExecutionSummary,
} from '../../api/execution'
import type { RepairPreview, StepResult } from '../../api/review'
import type { SettingsRequest, SettingsView } from '../../api/settings'
import type { Question } from '../../api/tickets'
import type {
  DefinitionDocument,
  DefinitionKey,
  FlowSummary,
  Site,
  SiteChange,
  ValidationResult,
  WritableDefinitionKey,
} from '../../api/workflow'
import { ownsSlot } from '../engine/scheduler'
import { sanitize } from './context'
import {
  array,
  changed,
  choice,
  type Definition,
  Diagnosed,
  definitionKey,
  flag,
  flowKey,
  type Input,
  object,
  type Run,
  safe,
  text,
} from './operation-tools-base'
import { executeProperties, settingEdits } from './operation-tools-reads'

const revision = text('Revision exactly as reported by an earlier read.')
const content = text('Complete Markdown including YAML frontmatter.')

/** The change is current but its diff must not be shown. */
class Unshown extends ApiError {}

/** A change without a diff still applies; other failed checks still stop it. */
const optional = (diff: () => Promise<AssistantConfirmationDiff>) =>
  diff().catch((error) => {
    if (error instanceof Unshown) return undefined
    throw error
  })

function definitionDiff(
  { call }: Run,
  key: WritableDefinitionKey,
  next: string | null,
  expected?: string,
) {
  return async (): Promise<AssistantConfirmationDiff> => {
    let current: DefinitionDocument | undefined
    try {
      current = (await call(
        'GET /workflow/getDefinition',
        key,
      )) as DefinitionDocument
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
        throw error
    }
    if (
      expected === undefined
        ? current !== undefined
        : !current || current.revision !== expected || !same(current.key, key)
    )
      throw new ApiError(
        'CONFLICT',
        expected === undefined
          ? 'This definition already exists. Read it and save it instead.'
          : 'The definition changed. Read it again and retry with its revision.',
        { currentRevision: current?.revision },
      )
    if (current?.readOnly)
      throw new ApiError('PERMISSION_DENIED', 'Definition is read-only.')
    const path = `${key.source.kind}/${key.kind}s/${key.id}/${key.kind.toUpperCase()}.md`
    const before = current?.content ?? ''
    if (sanitize(before) !== before || sanitize(next) !== next)
      throw new Unshown(
        'PERMISSION_DENIED',
        'Cannot preview a definition containing credentials.',
      )
    const patch = createTwoFilesPatch(
      current ? `a/${path}` : '/dev/null',
      next === null ? '/dev/null' : `b/${path}`,
      before,
      next ?? '',
      undefined,
      undefined,
      { timeout: 1000 },
    )
    if (patch === undefined)
      throw new Unshown(
        'UNAVAILABLE',
        'Definition diff exceeded the preview time limit.',
      )
    return { path, patch }
  }
}

const named = ({ source, kind, id }: DefinitionKey) =>
  `${source.kind === 'site' ? `site ${source.siteId}` : source.kind}/${kind}/${id}`

async function validation(run: Run, key: DefinitionKey, draft: string) {
  const result = (await run.call('POST /workflow/validateDefinition', {
    key,
    content: draft,
  })) as ValidationResult
  return result.diagnostics
}

async function writeDefinition(run: Run, input: Input, create: boolean) {
  const key = input.key as WritableDefinitionKey
  const next = input.content as string
  const expected = create ? undefined : (input.revision as string)
  const route = create
    ? 'POST /workflow/createDefinition'
    : 'POST /workflow/saveDefinition'
  const diff = definitionDiff(run, key, next, expected)
  let applied = await optional(diff)
  try {
    let authorization = run.authorization
    // User definitions are outside the project.
    if (key.source.kind === 'user') {
      authorization = await run.confirm({
        title: create ? 'Create user definition' : 'Save user definition',
        reason: 'This changes definitions shared by your projects.',
        detail: `${create ? 'Create' : 'Replace'} ${named(key)}.`,
        destructive: false,
        diff,
      })
      applied = await optional(diff)
    }
    const document = (await run.call(
      route,
      { key, content: next, ...(expected && { revision: expected }) },
      authorization,
    )) as DefinitionDocument
    return {
      value: {
        saved: named(key),
        revision: document?.revision,
        diagnostics: await validation(run, key, next),
      },
      diff: applied,
    }
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'VALIDATION_ERROR')
      throw error
    throw new Diagnosed(error, await validation(run, key, next))
  }
}

function siteChange(input: Input): SiteChange {
  const { scope, action, id, version, source, commit } = input as Record<
    string,
    string
  >
  const invalid = (message: string): never => {
    throw new ApiError('VALIDATION_ERROR', message)
  }
  const require = (value: string | undefined, name: string) =>
    value ?? invalid(`input.${name} is required to ${action} a site.`)
  const base = { scope: scope as 'project' | 'user', id: id as string }
  if (!/^\w[\w.-]*$/.test(base.id) || base.id.endsWith('.'))
    invalid('input.id is not a valid site ID.')
  if (action === 'uninstall' || action === 'restore')
    return { ...base, action, commit: require(commit, 'commit') }
  const wanted = require(version, 'version')
  if (
    !/^\w[\w./+-]{0,254}$/.test(wanted) ||
    wanted.includes('..') ||
    safe(wanted) !== wanted
  )
    invalid('input.version is not a valid version.')
  if (action === 'update')
    return {
      ...base,
      action,
      version: wanted,
      commit: require(commit, 'commit'),
    }
  const from = require(source, 'source')
  if (
    safe(from) !== from ||
    (!(isAbsolute(from) && !/^[\\/]{2}/.test(from)) &&
      !/^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)\w[\w.-]*(?::\d+)?\/|git@\w[\w.-]*:)[\w~][\w.~+/-]*$/.test(
        from,
      ))
  )
    invalid('input.source must be an absolute path or an HTTPS or SSH Git URL.')
  return { ...base, action: 'install', source: from, version: wanted }
}

async function changeSite(run: Run, input: Input) {
  const change = siteChange(input)
  const { scope, id, action } = change
  const lookup = async () =>
    ((await run.call('GET /workflow/listSites')) as Site[]).find(
      (s) => s.scope === scope && s.id === id,
    )
  const site = await lookup()
  if (change.action === 'install' ? !!site : site?.commit !== change.commit)
    changed()
  const origin = change.action === 'install' ? change.source : site?.source
  if (!origin || safe(origin) !== origin)
    throw new ApiError('PERMISSION_DENIED', 'Cannot show this site source.')
  const effect =
    'version' in change
      ? `Resolve ${change.version} and ${action === 'install' ? 'create' : 'refresh'} managed links.`
      : action === 'restore'
        ? 'Restore the pinned checkout and links.'
        : 'Remove the checkout, registration and managed links.'
  const authorization = await run.confirm({
    title: 'Change site',
    reason: 'Site changes need your confirmation.',
    detail: `${action} ${scope} site ${id} from ${origin}${site ? ` at ${site.commit} (${site.links.length} links)` : ''}. ${effect} No code trust is granted.`,
    destructive: action === 'uninstall' || action === 'update',
  })
  if (!isDeepStrictEqual(site, await lookup())) changed()
  await run.call('POST /workflow/changeSite', change, authorization)
  return { value: { changed: `${scope}/${id}`, action } }
}

async function duplicate(run: Run, input: Input) {
  const source = input.source as DefinitionKey
  const destination = input.destination as WritableDefinitionKey
  if (source.kind !== destination.kind)
    throw new ApiError(
      'VALIDATION_ERROR',
      'input.destination.kind must equal input.source.kind.',
    )
  const read = async () =>
    (await run.call(
      'GET /workflow/getDefinition',
      source,
    )) as DefinitionDocument
  const document = await read()
  const preview = definitionDiff(run, destination, document.content)
  const diff = async () => {
    if (!isDeepStrictEqual(await read(), document)) changed()
    return preview()
  }
  const applied = await optional(diff)
  // The application accepts copies only with a confirmation.
  const authorization = await run.confirm({
    title: 'Duplicate definition',
    reason: 'Copying a definition needs your confirmation.',
    detail: `Copy ${named(source)} at revision ${document.revision} to new ${named(destination)}.`,
    destructive: false,
    diff,
  })
  await optional(diff)
  await run.call(
    'POST /workflow/duplicateDefinition',
    { source, destination },
    authorization,
    document.revision,
  )
  return { value: { created: named(destination) }, diff: applied }
}

async function remove(run: Run, input: Input) {
  const key = input.key as WritableDefinitionKey
  const expected = input.revision as string
  const diff = definitionDiff(run, key, null, expected)
  const applied = await optional(diff)
  const references = async () => {
    const found = (await run.call(
      'GET /workflow/getDefinitionDependents',
      key,
    )) as { key: DefinitionKey }[]
    if (found.length)
      throw new ApiError(
        'BLOCKED',
        `Definition is still referenced by ${found.map((item) => named(item.key)).join(', ')}.`,
      )
  }
  await references()
  const authorization = await run.confirm({
    title: 'Delete definition',
    reason: 'Deleting a definition cannot be undone.',
    detail: `Permanently delete ${named(key)} at revision ${expected}.`,
    destructive: true,
    diff,
  })
  await references()
  await optional(diff)
  await run.call(
    'POST /workflow/deleteDefinition',
    key,
    authorization,
    expected,
  )
  return { value: { deleted: named(key) }, diff: applied }
}

/** The execution of another flow that holds the project slot. */
async function conflicting(run: Run, flow: FlowKey) {
  const flows = (await run.call('GET /workflow/listFlows')) as FlowSummary[]
  for (const { key } of flows) {
    if (same(key, flow)) continue
    const { items } = (await run.call('GET /execution/listExecutions', {
      flow: { source: key.source, id: key.id },
    })) as { items: ExecutionSummary[] }
    const active = items.find((item) => ownsSlot(item.status))
    if (active) return active
  }
}

async function selectFlow(run: Run, input: Input) {
  const flow = input.flow as FlowKey
  const active = await conflicting(run, flow)
  let authorization = run.authorization
  if (active) {
    authorization = await run.confirm({
      title: 'Pause and switch',
      reason: 'An execution of another flow is active.',
      detail: `Pause execution ${active.id} of ${active.flow.id} and switch to ${flow.source.kind} flow ${flow.id}.`,
      destructive: false,
    })
    if ((await conflicting(run, flow))?.id !== active.id) changed()
    await run.call('POST /execution/pause', active.id, authorization)
  }
  await run.call('POST /workflow/selectFlow', flow, authorization)
  return {
    value: { selected: flow, ...(active && { paused: active.id }) },
  }
}

async function start(run: Run, preview: ExecutionPreview, force: boolean) {
  const blocker = preview.blockers.find((b) => b.severity === 'error')
  if (blocker)
    return {
      value: preview,
      failed: safe(blocker.message) || 'Execution is blocked.',
    }
  const authorization = force
    ? await run.confirm({
        title: 'Force run',
        reason: 'A forced run replaces results that are still fresh.',
        detail: `Force run ${preview.flow.source.kind}/${preview.flow.id}: ${preview.steps.map((s) => s.stepId).join(', ')}.`,
        destructive: true,
      })
    : run.authorization
  const result = await run.call(
    'POST /execution/execute',
    { previewId: preview.id },
    authorization,
  )
  return {
    value: {
      result,
      note: 'Accepted is not finished. Observe the execution.',
      steps: preview.steps,
    },
  }
}

const amounts = ['execution', 'assistant']

/** Refuses edits reserved for the user and describes the others. */
function reviewEdits(edits: SettingsRequest['edits'], view: SettingsView) {
  const refuse = (message: string): never => {
    throw new ApiError('PERMISSION_DENIED', message)
  }
  // The layer's own value matters even where a higher layer overrides it.
  const current = (owner: string, key: string) => {
    const field = view.fields.find(
      (f) => f.path.join('.') === `${owner}.llm_budget.${key}`,
    )
    return [field?.value, field?.effective?.value].filter(
      (value) => value !== undefined && value !== null,
    )
  }
  return edits.map((edit) => {
    const path: string[] = edit.path
    const name = path.join('.')
    if (path.includes('connections') || path.includes('env'))
      refuse(`Only the user changes ${name}: it concerns credentials.`)
    if (path[0] === 'assistant' && path[1] === 'permissions')
      refuse('Only the user changes assistant.permissions.')
    const value = edit.op === 'set' ? edit.value : undefined
    if (
      amounts.includes(path[0] ?? '') &&
      (path.length < 2 || path[1] === 'llm_budget')
    ) {
      const owner = path[0] as string
      const limits = current(owner, 'amount').map(Number)
      const raises =
        path[2] === 'amount'
          ? limits.length > 0 &&
            !(typeof value === 'number' && value <= Math.min(...limits))
          : limits.length > 0 &&
            current(owner, 'currency').some((currency) => currency !== value)
      if (raises || path.length !== 3)
        refuse(
          `Only the user increases or removes a budget. ${name} is refused.`,
        )
    }
    if (edit.op === 'remove') return `remove ${name}`
    return value === null ||
      typeof value === 'number' ||
      (typeof value === 'string' && /^[\w./:+-]+$/.test(value))
      ? `set ${name} to ${value === null ? 'nothing' : safe(String(value))}`
      : `set ${name}`
  })
}

async function applySettings(run: Run, input: Input) {
  const request = input as unknown as SettingsRequest
  const read = async () =>
    (await run.call('GET /settings/get', request.layer)) as SettingsView
  const view = await read()
  if (view.revision !== request.revision)
    throw new ApiError('CONFLICT', 'Settings changed. Read them again.', {
      currentRevision: view.revision,
    })
  const summary = reviewEdits(request.edits, view)
  let authorization = run.authorization
  if (request.layer === 'user') {
    authorization = await run.confirm({
      title: 'Change user settings',
      reason: 'User settings apply to all your projects.',
      detail: `Update user settings: ${summary.join(' • ')}.`,
      destructive: false,
    })
    if ((await read()).revision !== request.revision) changed()
  }
  const result = (await run.call(
    'POST /settings/apply',
    request,
    authorization,
  )) as { diagnostics: unknown; staleExecutions: unknown }
  return {
    value: {
      applied: summary,
      diagnostics: result?.diagnostics,
      staleExecutions: result?.staleExecutions,
    },
  }
}

async function confirmRepair(run: Run, input: Input) {
  const ticketId = input.ticketId as string
  const choice = input.affectedRuns as string | undefined
  const preview = async () =>
    (await run.call('GET /review/previewRepair', ticketId)) as RepairPreview
  let plan = await preview()
  if (plan.repair.kind === 'blocked')
    return {
      value: plan,
      failed: 'Pause the conflicting execution before repairing.',
    }
  let authorization = run.authorization
  if (plan.affectedRuns.length) {
    if (!choice)
      return {
        value: plan,
        failed:
          'Running steps are affected. Ask the user whether to stop them or keep them running.',
      }
    authorization = await run.confirm({
      title: 'Confirm repair',
      reason: 'This repair affects running steps.',
      detail: `Repair ticket ${ticketId}; ${choice === 'stop' ? 'stop' : 'keep running'} ${plan.affectedRuns.map((r) => r.stepId).join(', ')}.`,
      destructive: choice === 'stop',
    })
    const next = await preview()
    const identity = ({ id, ...rest }: RepairPreview) => rest
    if (!isDeepStrictEqual(identity(next), identity(plan))) changed()
    plan = next
  }
  return {
    value: await run.call(
      'POST /review/confirmRepair',
      {
        previewId: plan.id,
        ...(plan.affectedRuns.length && { affectedRuns: choice }),
      },
      authorization,
    ),
  }
}

const post =
  (route: string, field?: string) => async (run: Run, input: Input) => ({
    value: await run.call(
      `POST /${route}`,
      field ? input[field] : input,
      run.authorization,
    ),
  })

const executionId = text('Execution ID.')
const toolCallId = text('Tool call ID.')
const context = object(
  { stepRunId: text(), workId: text(), revision },
  ['stepRunId', 'workId', 'revision'],
  '{"stepRunId":...,"workId":...,"revision":...} from q3_get_step_run.',
)
const participant = object(
  { type: choice(['user', 'assistant', 'step']), stepId: text() },
  ['type'],
  '{"type":"user"} or {"type":"step","stepId":"rtl.generate"}.',
)

export function writeDefinitions(): Definition[] {
  return [
    {
      name: 'q3_create_definition',
      label: 'Create definition',
      description:
        'Create a new project or user flow, stage or step definition. Target: {"key":{"kind":"step","source":{"kind":"project"},"id":"spec"},"content":"---\\n..."}. Returns the revision and diagnostics; fix reported errors with q3_save_definition. Create supporting files with the file tools, before or after the definition.',
      properties: { key: definitionKey(true), content },
      required: ['key', 'content'],
      run: (input, run) => writeDefinition(run, input, true),
    },
    {
      name: 'q3_save_definition',
      label: 'Save definition',
      description:
        'Replace an existing project or user definition. Give the revision from q3_get_definition; a changed definition is refused. Returns the new revision, diagnostics and a diff.',
      properties: { key: definitionKey(true), revision, content },
      required: ['key', 'revision', 'content'],
      run: (input, run) => writeDefinition(run, input, false),
    },
    {
      name: 'q3_duplicate_definition',
      label: 'Duplicate definition',
      description:
        'Copy a saved definition, including a site definition, to a new project or user definition of the same kind. The user confirms.',
      properties: {
        source: definitionKey(),
        destination: definitionKey(true),
      },
      required: ['source', 'destination'],
      run: (input, run) => duplicate(run, input),
    },
    {
      name: 'q3_delete_definition',
      label: 'Delete definition',
      description:
        'Permanently delete an unreferenced project or user definition at the revision read. The user confirms.',
      properties: { key: definitionKey(true), revision },
      required: ['key', 'revision'],
      run: (input, run) => remove(run, input),
    },
    {
      name: 'q3_change_site',
      label: 'Change site',
      description:
        'Install (source, version), update (version, commit), restore (commit) or uninstall (commit) a definition site. Take commit from q3_list_sites. The user confirms. Never grants code trust.',
      properties: {
        scope: choice(['project', 'user']),
        id: text('Site ID.'),
        action: choice(['install', 'update', 'restore', 'uninstall']),
        source: text('Git URL or absolute path, for install.'),
        version: text('Branch, tag or commit, for install and update.'),
        commit: text('Currently pinned commit.'),
      },
      required: ['scope', 'id', 'action'],
      run: (input, run) => changeSite(run, input),
    },
    {
      name: 'q3_select_flow',
      label: 'Select flow',
      description:
        'Make a flow the selected flow of the project. If another flow is executing, the user confirms pausing it.',
      properties: { flow: flowKey },
      required: ['flow'],
      run: (input, run) => selectFlow(run, input),
    },
    {
      name: 'q3_execute_flow',
      label: 'Execute flow',
      description:
        'Start or continue a flow, like the Execute control. Use scope {"type":"to","to":"dv.lint"} to run to a step. Returns once accepted; observe it with q3_get_execution. Blockers are reported without starting.',
      properties: executeProperties,
      required: ['flow'],
      async run(input, run) {
        const preview = (await run.call(
          'POST /execution/preview',
          input,
        )) as ExecutionPreview
        return start(run, preview, preview.force)
      },
    },
    {
      name: 'q3_pause_execution',
      label: 'Pause execution',
      description: 'Pause an execution. Resume it with q3_resume_execution.',
      properties: { executionId },
      required: ['executionId'],
      run: (input, run) => post('execution/pause', 'executionId')(run, input),
    },
    {
      name: 'q3_resume_execution',
      label: 'Resume execution',
      description: 'Resume a paused or eligible execution.',
      properties: { executionId },
      required: ['executionId'],
      run: (input, run) => post('execution/resume', 'executionId')(run, input),
    },
    {
      name: 'q3_resolve_definition_update',
      label: 'Resolve definition update',
      description:
        'Act on changed definitions reported by q3_get_definition_update: rerun the affected steps now, or decide later.',
      properties: {
        flow: flowKey,
        revision,
        action: choice(['rerun', 'later']),
      },
      required: ['flow', 'revision', 'action'],
      async run(input, run) {
        const update = (await run.call(
          'GET /execution/getDefinitionUpdate',
          input.flow,
        )) as DefinitionUpdate | null
        if (update?.revision !== input.revision) changed()
        const preview = (await run.call(
          'POST /execution/resolveDefinitionUpdate',
          input,
          run.authorization,
        )) as ExecutionPreview | null
        return preview
          ? start(run, preview, false)
          : { value: { deferred: input.revision } }
      },
    },
    {
      name: 'q3_retry_tool_call',
      label: 'Retry tool call',
      description:
        'Run a failed or interrupted tool call again. Only calls whose actions include retry.',
      properties: { toolCallId },
      required: ['toolCallId'],
      run: (input, run) => post('tools/retry', 'toolCallId')(run, input),
    },
    {
      name: 'q3_interrupt_tool_call',
      label: 'Interrupt tool call',
      description:
        'Interrupt a running tool call. Only calls whose actions include interrupt.',
      properties: { toolCallId },
      required: ['toolCallId'],
      run: (input, run) => post('tools/interrupt', 'toolCallId')(run, input),
    },
    {
      name: 'q3_apply_settings',
      label: 'Apply settings',
      description:
        'Change settings at one layer, using the revision from q3_get_settings. User layer changes are confirmed by the user. Permissions, credentials, connections and budget increases are refused.',
      properties: {
        layer: choice(['user', 'project', 'session']),
        revision,
        edits: settingEdits,
      },
      required: ['layer', 'revision', 'edits'],
      run: (input, run) => applySettings(run, input),
    },
    {
      name: 'q3_approve_result',
      label: 'Approve result',
      description:
        'Approve one exact result revision, only when the user asked for it or it is delegated. Check q3_get_result first.',
      properties: { stepRunId: text('Step run ID.'), revision },
      required: ['stepRunId', 'revision'],
      async run(input, run) {
        const ref = input as { stepRunId: string; revision: string }
        const result = (await run.call(
          'GET /review/getResult',
          ref,
        )) as StepResult
        if (!result.canApprove)
          return {
            value: result,
            failed: 'This result is not eligible for approval.',
          }
        return {
          value: await run.decisions.approve(ref, run.authorization),
        }
      },
    },
    {
      name: 'q3_answer_question',
      label: 'Answer question',
      description:
        'Answer an open question addressed to the user, only when the user asked for it or it is delegated. Budget and authorization questions belong to the user.',
      properties: {
        questionId: text('Question ID.'),
        content: text('The answer.'),
      },
      required: ['questionId', 'content'],
      async run(input, run) {
        const question = (await run.call(
          'GET /tickets/getQuestion',
          input.questionId,
        )) as Question
        if (question.status !== 'open' || question.recipient.type !== 'user')
          throw new ApiError(
            'CONFLICT',
            'This question is not open for the user.',
          )
        const { workId, revision } = question.context
        return {
          value: await run.decisions.answer(
            {
              questions: [{ questionId: question.id, workId, revision }],
              content: input.content as string,
            },
            run.authorization,
          ),
        }
      },
    },
    {
      name: 'q3_send_ticket_message',
      label: 'Send message',
      description:
        'Post to one ticket thread as the Assistant. Share only what the user asked to share, never the private conversation.',
      properties: {
        ticketId: text('Ticket ID.'),
        content: text('Message text.'),
        replyTo: text('Message ID.'),
        recipients: array(participant),
        mentions: array(
          object({ participant, workId: text() }, ['participant']),
        ),
      },
      required: ['ticketId', 'content'],
      run: (input, run) => post('tickets/sendMessage')(run, input),
    },
    {
      name: 'q3_open_feedback',
      label: 'Open feedback ticket',
      description:
        'Open a discussion with a step or request changes to its work, as the Assistant. Use this instead of editing a step output.',
      properties: {
        context,
        target: object(
          {
            kind: choice(['step', 'log', 'output']),
            invocationId: text(),
            toolCallId,
            artifactId: text(),
            artifactRevision: text(),
            path: text(),
            item: object({ itemId: text(), itemRevision: text() }, [
              'itemId',
              'itemRevision',
            ]),
          },
          ['kind'],
          '{"kind":"step"}, {"kind":"log","invocationId":...} or {"kind":"output","artifactId":...,"artifactRevision":...,"path":...}.',
        ),
        selection: object(
          {
            kind: choice(['text', 'lines']),
            text: text(),
            first: { type: 'integer', minimum: 1 },
            last: { type: 'integer', minimum: 1 },
          },
          ['kind'],
        ),
        intent: choice(['discuss', 'request_changes']),
        blocking: flag('Block approval until resolved.'),
        content: text('The feedback.'),
      },
      required: ['context', 'target', 'intent', 'content'],
      run: (input, run) => post('tickets/createFeedback')(run, input),
    },
    {
      name: 'q3_confirm_repair',
      label: 'Confirm repair',
      description:
        'Schedule the repair a ticket calls for, as previewed by q3_preview_repair. Give affectedRuns only when running steps are affected; the user then confirms.',
      properties: {
        ticketId: text('Ticket ID.'),
        affectedRuns: choice(['stop', 'keep_running']),
      },
      required: ['ticketId'],
      run: (input, run) => confirmRepair(run, input),
    },
  ]
}
