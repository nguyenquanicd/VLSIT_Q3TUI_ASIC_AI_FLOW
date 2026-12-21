import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { definitionSchemas } from '../../src/api/definition-schemas'
import { ApiError } from '../../src/api/error'
import type { DefinitionDraft, DefinitionKey } from '../../src/api/workflow'
import {
  context,
  reference,
  sanitize,
} from '../../src/server/assistant/context'
import type { Call } from '../../src/server/assistant/types'
import { workflow } from '../../src/server/definitions/workflow'
import { ProjectState } from '../../src/server/persistence/project-state'

let root: string
let state: ProjectState
const flow = { source: { kind: 'project' }, id: 'chip' } as const
const run = {
  id: 'run',
  executionId: 'e',
  stepId: 'stage.lint',
  revision: 'git',
  workId: 'work',
  worktree: 'checkout',
  status: 'waiting',
}
const ref = { stepRunId: run.id, revision: 'result' }
const conflict = expect.objectContaining({ code: 'CONFLICT' })
test('sanitizes nested observations, tool environment edits and credential text without mutating input', () => {
  const source = {
    key: flow,
    messages: [
      {
        text: 'API key: PRIVATE\nAuthorization: Bearer PRIVATE\n--token PRIVATE\nhttps://example.invalid/?code=PRIVATE',
      },
    ],
    signIn: { url: 'PRIVATE' },
    auth: { type: 'key', key: 'PRIVATE' },
    nested: [
      {
        access_token: 'PRIVATE',
        clientSecret: 'PRIVATE',
        OPENAI_API_KEY: 'PRIVATE',
      },
    ],
    edits: [{ path: ['tools', 'lint', 'env', 'CUSTOM'], value: 'PRIVATE' }],
    description: 'Review token count',
  }
  const safe = sanitize(source)
  expect(JSON.stringify(safe)).not.toContain('PRIVATE')
  expect(safe).toMatchObject({ key: flow, description: 'Review token count' })
  expect(source.auth.key).toBe('PRIVATE')
})
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-context-'))
  state = ProjectState.open(root)
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function operations(
  handlers: Record<string, (input: unknown) => unknown>,
): Call {
  return async (route, input) => {
    const handle = handlers[route]
    if (!handle) throw new Error(`Unexpected operation ${route}`)
    return handle(input)
  }
}

test('Home keeps the submitted flow and its diagnostics when Problems is unavailable', async () => {
  const diagnostic = {
    severity: 'error',
    code: 'UNKNOWN_STAGE',
    message: 'Unknown stage',
  }
  const binding = {
    workbench: 'home' as const,
    flow: structuredClone(flow) as { source: { kind: 'project' }; id: string },
  }
  const captured = context(
    state,
    binding,
    operations({
      'GET /problems/list': () => {
        throw new ApiError('NOT_FOUND', 'Unknown operation.')
      },
      'POST /workflow/previewFlow': (input) => {
        expect(input).toEqual({ flow })
        return { resolved: null, diagnostics: [diagnostic] }
      },
    }),
  )
  binding.flow.id = 'another'
  expect(await captured).toMatchObject({
    project: root,
    flow,
    diagnostics: [diagnostic],
  })
})

test('Home uses the filtered Problems page and propagates access failures', async () => {
  const problems = { items: [{ id: 'p', message: 'Missing tool' }] }
  const view = await context(
    state,
    { workbench: 'home', flow },
    operations({
      'GET /problems/list': (input) => {
        expect(input).toMatchObject({ flow })
        return problems
      },
      'POST /workflow/previewFlow': () => ({ diagnostics: [] }),
    }),
  )
  expect(view).toMatchObject({ problems })
  await expect(
    context(state, { workbench: 'home' }, async () => {
      throw new ApiError('PERMISSION_DENIED', 'denied')
    }),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
})

test('Settings includes effective sources, diagnostics and status without connection data or environment values', async () => {
  const model = ['llm', 'model']
  const view = await context(
    state,
    { workbench: 'settings', layer: 'user' },
    operations({
      'GET /settings/get': (layer) => ({
        layer,
        revision: 'r',
        connections: {
          internal: { credential_env: 'PRIVATE', apiKey: 'PRIVATE' },
        },
        fields: [
          {
            path: model,
            effective: { source: 'project', value: 'local/selected' },
          },
          {
            path: ['tools', 'lint', 'env', 'CUSTOM'],
            effective: { value: 'PRIVATE', source: 'user' },
          },
        ],
      }),
      'POST /settings/validate': (input) => {
        expect(input).toEqual({ layer: 'user', revision: 'r', edits: [] })
        return { diagnostics: [{ path: model, message: 'Choose a model' }] }
      },
      'GET /connections/list': () => [
        {
          id: 'local',
          status: 'connecting',
          signIn: { url: 'PRIVATE' },
          reason: 'Bearer PRIVATE',
        },
      ],
    }),
  )
  expect(view).toMatchObject({
    fields: [
      {
        path: model,
        effective: { source: 'project', value: 'local/selected' },
      },
      { redacted: true },
    ],
    connections: [{ id: 'local', status: 'connecting' }],
    diagnostics: [{ message: 'Choose a model' }],
  })
  expect(JSON.stringify(view)).not.toContain('PRIVATE')
})

test('Flow Manager without a selection lists available flows', async () => {
  const view = await context(
    state,
    { workbench: 'flow_manager' },
    operations({
      'GET /workflow/listFlows': () =>
        workflow(root, join(root, 'home')).listFlows(),
      'GET /workflow/listSites': () =>
        workflow(root, join(root, 'home')).listSites(),
    }),
  )
  expect(view).toMatchObject({ flows: expect.any(Array), sites: [] })
})

test('Flow Manager resolves the selected site by scope and pin', async () => {
  const site = { scope: 'user' as const, id: 'library', commit: 'a'.repeat(40) }
  const call = operations({
    'GET /workflow/listSites': () => [{ ...site, scope: 'project' }, site],
  })
  const binding = { workbench: 'flow_manager' as const, site }
  expect(await context(state, binding, call)).toMatchObject({ site })
  await expect(
    context(
      state,
      { ...binding, site: { ...site, commit: 'b'.repeat(40) } },
      call,
    ),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('Flow Manager previews the exact unsaved step and returns official validation diagnostics', async () => {
  const store = workflow(root, join(root, 'home'))
  const key: DefinitionKey = { ...flow, kind: 'step' }
  const draft: DefinitionDraft = {
    key,
    content: await store.getDefinitionTemplate('step'),
  }
  const call = operations({
    'POST /workflow/previewStep': (input) => {
      expect(input).toEqual({ step: key, drafts: [draft] })
      return store.previewStep({ step: key, drafts: [draft] })
    },
  })
  const binding = {
    workbench: 'flow_manager' as const,
    definition: key,
    nodeId: 'selected',
    draft,
  }
  const view = await context(state, binding, call)
  expect(view).toMatchObject({
    nodeId: 'selected',
    document: draft,
    preview: { diagnostics: [], resolved: expect.anything() },
  })
  draft.content = '---\nschema_version: 99\n---\n'
  expect(await context(state, binding, call)).toMatchObject({
    preview: {
      resolved: null,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ severity: 'error' }),
      ]),
    },
  })
  await expect(
    context(state, { ...binding, definition: { ...key, id: 'other' } }, call),
  ).rejects.toEqual(conflict)
})

test('Execution pins review reads to the result even though the UI binds a Git revision', async () => {
  const binding = {
    workbench: 'execution' as const,
    executionId: 'e',
    stepRunId: run.id,
    revision: 'git',
  }
  const call = operations({
    'GET /execution/getState': (id) => ({ execution: { id } }),
    'GET /execution/getStepRun': () => run,
    'GET /review/getResult': (input) => {
      if ((input as { revision?: string }).revision)
        throw new ApiError('CONFLICT', 'Stale result')
      expect(input).toEqual({ stepRunId: run.id })
      return { ref, stepId: run.stepId, review: { total: 1 } }
    },
    'GET /review/getChecks': (input) => {
      expect(input).toEqual(ref)
      return [{ status: 'passed' }]
    },
    'GET /review/getReviewItems': (input) => {
      expect(input).toMatchObject({ result: ref })
      return { items: [{ itemId: 'issue' }] }
    },
  })
  expect(await context(state, binding, call)).toMatchObject({
    run,
    result: { ref },
    checks: [{ status: 'passed' }],
    reviewItems: { items: [{ itemId: 'issue' }] },
  })
  await expect(
    context(state, { ...binding, executionId: 'other' }, call),
  ).rejects.toEqual(conflict)
  await expect(
    context(state, { ...binding, revision: 'stale' }, call),
  ).rejects.toEqual(conflict)
})

test('Group Chat finds a selected message after pagination and rejects mixed threads', async () => {
  const ticketId = 'ticket'
  const target = {
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  }
  const message = {
    ticketId,
    id: 'message',
    content: 'Review warning',
    context: target,
  }
  const call = operations({
    'GET /tickets/getTicket': (id) => ({ id, context: target }),
    'GET /tickets/getQuestion': () => ({ id: 'q', ticketId, context: target }),
    'GET /tickets/listMessages': (input) =>
      (input as { cursor?: string }).cursor
        ? { items: [message] }
        : {
            items: [{ ticketId, id: 'older', content: 'unrelated' }],
            nextCursor: 'older',
          },
    'GET /execution/getStepRun': () => run,
    'GET /tickets/listParticipants': () => [{ participant: { type: 'user' } }],
  })
  const binding = {
    workbench: 'group_chat' as const,
    questionId: 'q',
    messageId: 'message',
  }
  expect(await context(state, binding, call)).toMatchObject({
    messages: [message],
    question: { id: 'q' },
    ticket: { id: ticketId },
    run,
    participants: [{ participant: { type: 'user' } }],
  })
  await expect(
    context(state, { ...binding, ticketId: 'other' }, call),
  ).rejects.toEqual(conflict)
})

test('Task Manager preserves process measurements and bounds and redacts the log tail', async () => {
  const tool = { id: 'call', status: 'running', cpuCores: 0.3, ramBytes: 10 }
  const view = await context(
    state,
    { workbench: 'task_manager', toolCallId: tool.id },
    operations({
      'GET /tools/getCall': () => tool,
      'GET /tools/readLog': (input) => {
        expect(input).toEqual({ id: tool.id, read: { tail: 80 } })
        return {
          text: `old evidence${'x'.repeat(13000)}\nAPI_KEY=PRIVATE\nissue in top.v`,
        }
      },
    }),
  )
  expect(view).toMatchObject({
    tool,
    log: expect.stringContaining('issue in top.v'),
  })
  expect(JSON.stringify(view)).not.toMatch(/PRIVATE|old evidence/)
})

test('authoring reference bundles all current schemas, official examples and prompt syntax', () => {
  const text = reference()
  for (const schema of Object.values(definitionSchemas))
    expect(text).toContain(JSON.stringify(schema))
  for (const path of [
    'flows/vlsit/FLOW.md',
    'stages/dv/STAGE.md',
    'steps/lint_and_summarize/STEP.md',
    '<!-- summarize -->',
  ])
    expect(text).toContain(path)
})
