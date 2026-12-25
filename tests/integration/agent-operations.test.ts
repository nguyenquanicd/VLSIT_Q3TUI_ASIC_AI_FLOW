import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DetailRef } from '../../src/api/common'
import { ApiError } from '../../src/api/error'
import type { StepRun } from '../../src/api/execution'
import type { SettingsView } from '../../src/api/settings'
import type { DefinitionDocument } from '../../src/api/workflow'
import { createOperations } from '../../src/server/application/operations'
import { resultRequest } from '../../src/server/application/result-requests'
import { ticketRequest } from '../../src/server/application/ticket-requests'
import { capture } from '../../src/server/artifacts/evidence'
import { resultService } from '../../src/server/artifacts/service'
import type {
  Confirmation,
  ConfirmRequest,
  ToolContext,
} from '../../src/server/assistant/agent'
import { reference } from '../../src/server/assistant/context'
import { operationTools } from '../../src/server/assistant/operation-tools'
import type { Call, Decisions } from '../../src/server/assistant/types'
import { workflow } from '../../src/server/definitions/workflow'
import { executionPreviews } from '../../src/server/engine/previews'
import { scheduler } from '../../src/server/engine/scheduler'
import { ProjectState } from '../../src/server/persistence/project-state'
import * as agentModule from '../../src/server/runtime/opencode/agent'
import { askQuestion, submitAnswer } from '../../src/server/tickets/questions'
import { tickets } from '../../src/server/tickets/service'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { prepareWorktree } from '../../src/server/workspace/worktrees'
import { type Script, scriptedAgent } from '../fixtures/agent'
import { restoreUserHome } from '../fixtures/home'
import { definition } from '../fixtures/workflow'
import { until } from './runtime-fixture'

const project = { kind: 'project' } as const
const specKey = { kind: 'step', source: project, id: 'spec' }
const spec = definition('outputs:\n  requirements: {paths: [spec.md]}')
const confirmation: DetailRef = {
  kind: 'assistant_confirmation',
  id: 'confirmation',
  revision: 'message',
}
const request: DetailRef = {
  kind: 'assistant_request',
  id: 'turn',
  revision: 'session',
}

/** A tool catalog over one `call`, with a scripted user. */
function agent(call: Call, decisions?: Decisions) {
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected decision')
  }
  const tools = operationTools(
    call,
    decisions ?? { approve: unexpected, answer: unexpected },
    reference,
  )
  const asked: ConfirmRequest[] = []
  const questions: string[] = []
  const user = {
    answer: async (): Promise<Confirmation> => ({
      allowed: true,
      authorization: confirmation,
    }),
  }
  const context: ToolContext = {
    signal: new AbortController().signal,
    sessionId: 'session',
    turnId: 'turn',
    async confirm(details) {
      asked.push(details)
      return user.answer()
    },
    clarify: (question) => questions.push(question),
  }
  function find(name: string) {
    const found = tools.find((t) => t.name === name)
    if (!found) throw new Error(`Missing tool ${name}`)
    return found
  }
  return {
    tools,
    asked,
    questions,
    user,
    find,
    run: (name: string, input: unknown = {}) => find(name).run(input, context),
  }
}

/** Records every operation and answers reads from a table. */
function scripted(answers: Record<string, unknown> = {}) {
  const calls: { route: string; input: unknown; auth?: DetailRef }[] = []
  const call: Call = async (route, input, auth) => {
    calls.push({ route, input, auth })
    const answer = answers[route]
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer(input) : answer
  }
  const writes = () => calls.filter((c) => c.auth)
  return { calls, writes, ...agent(call) }
}

describe('catalog', () => {
  const { tools } = scripted()

  test('every tool has a closed object schema and a description', () => {
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length)
    for (const tool of tools) {
      expect(tool.name).toStartWith('q3_')
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.input).toMatchObject({
        type: 'object',
        additionalProperties: false,
      })
    }
  })

  test('offers nothing reserved for the user', () => {
    const names = tools.map((t) => t.name).join(' ')
    expect(names).not.toMatch(
      /trust|deny|authenticat|reconnect|credential|increase|permission|session|confirm_item|confirm_all|decide|manual_edit_confirm|confirm_manual/,
    )
  })

  test('labels a call with its target', () => {
    const tool = tools.find((t) => t.name === 'q3_get_definition')
    expect(tool?.describe?.({ key: specKey })).toEqual({
      label: 'Read definition project/spec',
      detail: 'project/spec',
    })
  })
})

describe('project operations', () => {
  let dir: string
  let root: string
  let home: string
  let previousHome: string | undefined
  let state: ProjectState
  let operations: ReturnType<typeof createOperations>
  let call: Call
  let t: ReturnType<typeof agent>

  beforeEach(async () => {
    dir = await realpath(mkdtempSync(join(tmpdir(), 'q3-operations-')))
    previousHome = process.env.Q3STUDIO_HOME
    home = join(dir, 'home')
    process.env.Q3STUDIO_HOME = home
    root = (await initializeProject(join(dir, 'project'))).path
    state = ProjectState.open(root)
    operations = createOperations(
      root,
      state,
      () => {},
      () => {},
      async () => {
        throw new Error('No model calls expected')
      },
    )
    // The dispatcher as the application's Assistant call uses it.
    call = async (route, input, _authorization, expected) => {
      const [method, path] = route.split(' ')
      const url = new URL(`http://localhost${path}`)
      if (method === 'GET' && input !== undefined)
        url.searchParams.set('input', JSON.stringify(input))
      const response = await operations.dispatch(
        new Request(url, {
          method,
          body: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
        }),
        'manager',
        () => true,
        expected,
      )
      return response.value
    }
    t = agent(call)
  })

  afterEach(async () => {
    await operations.close()
    state.close()
    restoreUserHome(previousHome)
    rmSync(dir, { recursive: true, force: true })
  })

  const read = async () =>
    (await call('GET /workflow/getDefinition', specKey)) as DefinitionDocument
  const create = () =>
    t.run('q3_create_definition', { key: specKey, content: spec })

  test('corrects a source passed as a string on the next call', async () => {
    const wrong = await t.run('q3_create_definition', {
      key: { ...specKey, source: 'project' },
      content: spec,
    })
    expect(wrong.failed).toContain('input.key.source')
    expect(wrong.failed).toContain('{"kind":"project"}')
    const right = await create()
    expect(right.failed).toBeUndefined()
    expect(right.diff?.patch).toContain('+schema_version: 1')
    expect((await read()).content).toBe(spec)
    expect(t.asked).toHaveLength(0)
  })

  test.each([
    [{}, 'input is missing "key"'],
    [{ key: specKey, content: spec, extra: 1 }, 'unknown field "extra"'],
    [
      { key: { ...specKey, source: { kind: 'site' } }, content: spec },
      'input.key.source',
    ],
  ])('rejects invalid input %#', async (input, message) => {
    const outcome = await t.run('q3_create_definition', input)
    expect(outcome.failed).toContain(message)
  })

  test('returns diagnostics for an invalid definition', async () => {
    const outcome = await t.run('q3_create_definition', {
      key: specKey,
      content: '---\nschema_version: 1\nunknown_field: true\n---\n',
    })
    expect(outcome.content).toContain('diagnostics')
    expect(outcome.content).toContain('"severity":"error"')
  })

  test('saves only the revision that was read', async () => {
    await create()
    const { revision } = await read()
    const next = spec.replace('Example', 'Changed')
    const stale = await t.run('q3_save_definition', {
      key: specKey,
      revision: 'stale',
      content: next,
    })
    expect(stale.failed).toContain('changed')
    expect(JSON.parse(stale.content).error).toMatchObject({
      code: 'CONFLICT',
      currentRevision: revision,
    })
    expect((await read()).content).toBe(spec)
    const saved = await t.run('q3_save_definition', {
      key: specKey,
      revision,
      content: next,
    })
    expect(saved.failed).toBeUndefined()
    expect(saved.diff?.patch).toContain('+description: Changed')
    expect((await read()).content).toBe(next)
  })

  test('deletes only after an unchanged confirmation', async () => {
    await create()
    const document = await read()
    const input = { key: specKey, revision: document.revision }
    t.user.answer = async () => ({ allowed: false, message: 'Keep it.' })
    const declined = await t.run('q3_delete_definition', input)
    expect(declined.cancelled).toBe(true)
    expect(declined.content).toContain('Keep it.')
    expect(t.asked[0]).toMatchObject({ destructive: true })
    expect((await read()).content).toBe(spec)

    const file = join(root, '.q3studio', 'steps', 'spec', 'STEP.md')
    expect(readFileSync(file, 'utf8')).toBe(spec)
    t.user.answer = async () => {
      writeFileSync(file, spec.replace('Example', 'Edited meanwhile'))
      return { allowed: true, authorization: confirmation }
    }
    const moved = await t.run('q3_delete_definition', input)
    expect(moved.failed).toContain('changed')
    expect((await read()).content).toContain('Edited meanwhile')

    t.user.answer = async () => ({
      allowed: true,
      authorization: confirmation,
    })
    const removed = await t.run('q3_delete_definition', {
      key: specKey,
      revision: (await read()).revision,
    })
    expect(removed.failed).toBeUndefined()
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  test('confirms copies and user definitions', async () => {
    await create()
    const copied = await t.run('q3_duplicate_definition', {
      source: specKey,
      destination: { ...specKey, id: 'copy' },
    })
    expect(copied.failed).toBeUndefined()
    const shared = await t.run('q3_create_definition', {
      key: { ...specKey, source: { kind: 'user' } },
      content: spec,
    })
    expect(shared.failed).toBeUndefined()
    expect(t.asked.map((a) => a.title)).toEqual([
      'Duplicate definition',
      'Create user definition',
    ])
  })

  test('selects a flow without a confirmation when nothing runs', async () => {
    for (const [kind, id, body] of [
      ['step', 'spec', 'outputs:\n  requirements: {paths: [spec.md]}'],
      ['stage', 'rtl', 'steps: [spec]'],
      ['flow', 'uart', 'stages: [rtl]'],
    ] as const)
      await t.run('q3_create_definition', {
        key: { kind, id, source: project },
        content: definition(body),
      })
    const flow = { source: project, id: 'uart' }
    const outcome = await t.run('q3_select_flow', { flow })
    expect(outcome.failed).toBeUndefined()
    expect(t.asked).toHaveLength(0)
    expect((await operations.selected())?.flow.key.id).toBe('uart')
  })

  async function view(layer: string) {
    return (await call('GET /settings/get', layer)) as SettingsView
  }
  async function apply(layer: string, edits: unknown[]) {
    const { revision } = await view(layer)
    return t.run('q3_apply_settings', { layer, revision, edits })
  }
  const loops = ['execution', 'max_step_loops']
  const amount = ['assistant', 'llm_budget', 'amount']
  const currency = ['assistant', 'llm_budget', 'currency']

  test('applies project settings directly and confirms user settings', async () => {
    const applied = await apply('project', [
      { path: loops, op: 'set', value: 3 },
    ])
    expect(applied.failed).toBeUndefined()
    expect(t.asked).toHaveLength(0)
    await apply('user', [{ path: loops, op: 'set', value: 7 }])
    expect(t.asked.map((a) => a.detail)).toEqual([
      `Update user settings: set execution.max_step_loops to 7.`,
    ])
    const field = (await view('session')).fields.find(
      (f) => f.path.join('.') === loops.join('.'),
    )
    expect(field?.effective).toEqual({ source: 'project', value: 3 })
  })

  test('lowers a budget but never raises or removes it', async () => {
    const set = await apply('project', [
      { path: currency, op: 'set', value: 'USD' },
      { path: amount, op: 'set', value: 10 },
    ])
    expect(set.failed).toBeUndefined()
    for (const edit of [
      { path: amount, op: 'set', value: 11 },
      { path: amount, op: 'set', value: null },
      { path: amount, op: 'remove' },
      { path: currency, op: 'set', value: 'JPY' },
      { path: currency, op: 'remove' },
    ]) {
      const outcome = await apply('project', [edit])
      expect(outcome.failed).toContain('budget')
    }
    const lowered = await apply('project', [
      { path: amount, op: 'set', value: 5 },
    ])
    expect(lowered.failed).toBeUndefined()
  })

  test('never raises the own limit of a layer that another overrides', async () => {
    const limit = (value: number) => [
      { path: currency, op: 'set', value: 'USD' },
      { path: amount, op: 'set', value },
    ]
    await apply('user', limit(5))
    await apply('project', limit(10))
    for (const edit of [
      { path: amount, op: 'set', value: 8 },
      { path: amount, op: 'remove' },
      { path: currency, op: 'set', value: 'JPY' },
    ]) {
      const outcome = await apply('user', [edit])
      expect(outcome.failed).toContain('budget')
    }
    const lowered = await apply('user', [{ path: amount, op: 'set', value: 4 }])
    expect(lowered.failed).toBeUndefined()
  })

  test.each([
    { path: ['assistant', 'permissions'], op: 'set', value: 'full' },
    { path: ['llm', 'connections', 'x'], op: 'remove' },
    { path: ['tools', 'sim', 'env', 'KEY'], op: 'set', value: 'v' },
  ])('refuses the user-only setting %#', async (edit) => {
    const before = await view('user')
    const outcome = await apply('user', [edit])
    expect(outcome.failed).toContain('Only the user')
    expect(t.asked).toHaveLength(0)
    expect((await view('user')).revision).toBe(before.revision)
  })

  test('never returns a credential value', async () => {
    const secret = 'sk-test-0123456789abcdef'
    const { revision } = await view('project')
    await call('POST /settings/apply', {
      layer: 'project',
      revision,
      edits: [
        { path: ['tools', 'sim', 'env', 'TOKEN'], op: 'set', value: secret },
      ],
    })
    await create()
    for (const [name, input] of [
      ['q3_get_settings', { layer: 'project' }],
      ['q3_get_settings', { layer: 'session' }],
      ['q3_list_connections', {}],
    ] as const) {
      const outcome = await t.run(name, input)
      expect(outcome.failed).toBeUndefined()
      expect(outcome.content).not.toContain(secret)
    }
  })

  test('reads every project listing', async () => {
    for (const [name, input] of [
      ['q3_list_sites', {}],
      ['q3_list_flows', {}],
      ['q3_list_definitions', { kind: 'step' }],
      ['q3_get_definition_template', { kind: 'flow' }],
      ['q3_list_tool_calls', {}],
      ['q3_list_tool_history', { limit: 5 }],
      ['q3_list_problems', {}],
      ['q3_list_manual_edits', {}],
      ['q3_get_usage_summary', {}],
      ['q3_get_usage_breakdown', { scope: 'project' }],
      ['q3_list_usage_calls', { scope: 'session' }],
      ['q3_get_budget', { owner: 'assistant' }],
      ['q3_reference', {}],
    ] as const) {
      const outcome = await t.run(name, input)
      expect([name, outcome.failed]).toEqual([name, undefined])
    }
  })
})

describe('decisions on a waiting result', () => {
  const flow = { source: project, id: 'chip' }
  const stepId = 'dv.lint'
  const ref = { stepRunId: 'run', revision: 'result' }
  const time = '2026-12-18T00:00:00Z'
  let root: string
  let state: ProjectState
  let run: StepRun
  let t: ReturnType<typeof agent>

  function git(...args: string[]) {
    return execFileSync(
      'git',
      ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
      },
    ).trim()
  }

  beforeEach(async () => {
    root = await realpath(mkdtempSync(join(tmpdir(), 'q3-decide-')))
    state = ProjectState.open(root)
    git('init', '-qb', 'main')
    git('commit', '--allow-empty', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    const worktree = await prepareWorktree(root, 'work', base)
    const home = join(root, 'home')
    const definitions = workflow(root, home)
    const config = settings(root, home, state)
    const plans = executionPreviews(root, definitions, config)
    const engine = scheduler(
      root,
      state.executions,
      plans,
      definitions,
      config,
      () => {},
    )
    const service = resultService(root, state, engine, async () => null)
    run = {
      id: ref.stepRunId,
      stepId,
      workId: 'work',
      executionId: 'exec',
      worktree,
      status: 'waiting',
      startedAt: time,
      finishedAt: null,
      revision: base,
      freshness: 'fresh',
    }
    const artifact = {
      id: 'report',
      paths: ['report.txt'],
      excludes: [],
      source: {
        kind: 'output' as const,
        stepId: stepId as 'dv.lint',
        mode: 'create' as const,
      },
      modifiers: [],
      consumers: [],
    }
    writeFileSync(join(worktree, 'report.txt'), 'passed\n')
    const output = capture(root, worktree, artifact)
    state.executions.start({
      version: 0,
      capacity: 1,
      settingsHash: 'settings',
      definitionsHash: 'defs',
      activities: [],
      runs: [run],
      state: {
        execution: {
          id: 'exec',
          flow,
          mode: 'default',
          scope: { type: 'all' },
          status: 'waiting',
          startedAt: time,
          finishedAt: null,
          progress: {
            total: 1,
            waiting: 1,
            completed: 0,
            failed: 0,
            paused: 0,
            pending: 0,
            skipped: 0,
            running: 0,
            blocked: 0,
          },
        },
        steps: {
          [stepId]: {
            currentRunId: run.id,
            freshness: 'fresh',
            status: 'waiting',
            reused: false,
          },
        },
        delegation: [
          { stepId, gate: 'manual', approval: false, questions: false },
        ],
      },
      flow: {
        key: flow,
        displayName: 'Chip',
        stages: [
          {
            id: 'dv',
            displayName: 'DV',
            definition: { kind: 'stage', source: project, id: 'dv' },
            parameters: {},
            steps: [
              {
                id: stepId,
                displayName: 'Lint',
                definition: { kind: 'step', source: project, id: 'lint' },
                path: 'STEP.md',
                parameters: {},
                inputs: [],
                outputs: ['report'],
                modifies: [],
                gate: 'manual',
                model: null,
                tasks: [],
                taskFlow: { runner: 'builtin', invocations: [] },
                checks: [],
              },
            ],
          },
        ],
        dependencies: [],
        artifacts: [artifact],
      },
      target: { branch: 'main', commit: base },
      preview: {
        id: 'plan',
        mode: 'default',
        flow,
        scope: { type: 'all' },
        force: false,
        steps: [],
        blockers: [],
      },
    })
    state.results.put({
      flow,
      executionId: run.executionId,
      workId: run.workId,
      approvable: true,
      items: [],
      checks: [],
      inputs: {},
      evidence: [output],
      result: {
        ref,
        stepId,
        gate: 'manual',
        outputs: [{ flow, artifactId: 'report', revision: output.revision }],
        blockingTickets: [],
        review: { total: 0, remaining: 0, byArtifact: [] },
        approval: null,
        canApprove: true,
        repairStarted: false,
      },
    })
    const call: Call = async (route, input, authorization) =>
      route.includes('/tickets/')
        ? ticketRequest(route, input, {
            tickets: tickets(root, state, authorization),
            review: {
              previewRepair: async () => {
                throw new Error('unused')
              },
              confirmRepair: async () => {
                throw new Error('unused')
              },
            },
          })
        : resultRequest(route, input, service)
    t = agent(call, {
      approve: (target, auth) => service.approveAsAssistant(target, auth),
      answer: async (answer, auth) => submitAnswer(state, answer, auth),
    })
  }, 30000)

  afterEach(() => {
    state.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('approves the exact result as the Assistant', async () => {
    const stale = await t.run('q3_approve_result', {
      ...ref,
      revision: 'old',
    })
    expect(stale.failed).toBeDefined()
    const outcome = await t.run('q3_approve_result', ref)
    expect(outcome.failed).toBeUndefined()
    expect(state.results.get(run.id).result.approval).toMatchObject({
      actor: 'assistant',
      authorization: request,
    })
    expect(t.asked).toHaveLength(0)
  }, 30000)

  test('opens feedback, messages and answers as the Assistant', async () => {
    const opened = await t.run('q3_open_feedback', {
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      target: { kind: 'step' },
      intent: 'discuss',
      content: 'Why is reset active low?',
    })
    expect(opened.failed).toBeUndefined()
    const ticketId = JSON.parse(opened.content).id as string
    const sent = await t.run('q3_send_ticket_message', {
      ticketId,
      content: 'Please confirm.',
    })
    expect(sent.failed).toBeUndefined()
    expect(
      state.tickets.get(ticketId).messages.map((m) => m.sender.type),
    ).toEqual(['assistant', 'assistant'])
    const question = askQuestion(state, ticketId, {
      asker: { type: 'step', stepId },
      recipient: { type: 'user' },
      blocking: true,
      content: 'Active low?',
    })
    const answered = await t.run('q3_answer_question', {
      questionId: question.id,
      content: 'Yes.',
    })
    expect(answered.failed).toBeUndefined()
    expect(state.tickets.get(ticketId).questions[0]?.answer).toMatchObject({
      author: { type: 'assistant' },
      authorization: request,
    })
    const again = await t.run('q3_answer_question', {
      questionId: question.id,
      content: 'No.',
    })
    expect(again.failed).toContain('not open')
  }, 30000)
})

describe('composed Assistant', () => {
  const flow = { source: project, id: 'chip' }
  let dir: string
  let root: string
  let home: string
  let previousHome: string | undefined
  let state: ProjectState
  let operations: ReturnType<typeof createOperations>
  let scripts: ReturnType<typeof scriptedAgent>['scripts']

  async function user(route: string, input?: unknown) {
    const [method, path] = route.split(' ')
    const url = new URL(`http://localhost${path}`)
    if (method === 'GET' && input !== undefined)
      url.searchParams.set('input', JSON.stringify(input))
    const response = await operations.dispatch(
      new Request(url, {
        method,
        body: method === 'POST' ? JSON.stringify(input) : undefined,
      }),
      'manager',
      () => true,
    )
    return response.value
  }

  beforeEach(async () => {
    dir = await realpath(mkdtempSync(join(tmpdir(), 'q3-composed-')))
    previousHome = process.env.Q3STUDIO_HOME
    home = join(dir, 'home')
    process.env.Q3STUDIO_HOME = home
    root = (await initializeProject(join(dir, 'project'))).path
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args],
        {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
        },
      )
    git('init', '-qb', 'main')
    git('commit', '--allow-empty', '-qm', 'base')
    writeFileSync(
      join(root, '.q3studio', 'config.yaml'),
      'tools:\n  lint:\n    cmd: "/bin/true"\n    cwd: .\n',
    )
    const definitions = workflow(root, home)
    for (const kind of ['step', 'stage', 'flow'] as const)
      await definitions.createDefinition({
        key: { ...flow, kind },
        content:
          kind === 'step'
            ? definition(
                'gate: manual\ntasks:\n  - verify: {type: tool, tool: lint}',
              )
            : await definitions.getDefinitionTemplate(kind),
      })
    await definitions.selectFlow(flow)
    state = ProjectState.open(root)
    const scripted = scriptedAgent()
    scripts = scripted.scripts
    const runtime = spyOn(agentModule, 'agentRuntime').mockReturnValue({
      ...scripted.agent,
      close: async () => {},
    })
    operations = createOperations(
      root,
      state,
      () => {},
      () => {},
    )
    runtime.mockRestore()
    await user('POST /assistant/setModel', 'team/model')
  }, 30000)

  afterEach(async () => {
    await operations.close()
    state.close()
    restoreUserHome(previousHome)
    rmSync(dir, { recursive: true, force: true })
  })

  const message = () =>
    state.assistant
      .messages(state.assistant.session().id)
      .filter((m) => m.role === 'assistant')
      .at(-1)

  /** Runs one Assistant turn and returns when it ends or asks the user. */
  async function turn(script: Script) {
    let failure: unknown
    scripts.push(async (run) => {
      try {
        await script(run)
      } catch (error) {
        failure = error
        throw error
      }
    })
    await user('POST /assistant/send', {
      sessionId: state.assistant.session().id,
      message: 'Do it',
      context: { workbench: 'home' },
    })
    await until(() => {
      const status = message()?.state.status
      return !!status && status !== 'running' && status !== 'queued'
    })
    if (failure) throw failure
    return message()?.state.status
  }

  async function trust() {
    const [check] = (await user('POST /tools/check', {})) as {
      source: string
      revision: string
    }[]
    if (!check) throw new Error('Missing tool check')
    await user('POST /workspace/trustExternalSource', {
      source: check.source,
      revision: check.revision,
    })
  }

  test('corrects a string source within one turn', async () => {
    const results: string[] = []
    const key = { kind: 'step', id: 'extra', source: project }
    const content = definition('gate: manual')
    await turn(async ({ call }) => {
      results.push(
        await call('q3_create_definition', {
          key: { ...key, source: 'project' },
          content,
        }),
      )
      results.push(await call('q3_create_definition', { key, content }))
    })
    expect(results[0]).toContain('input.key.source')
    expect(results[1]).toContain('saved')
    expect(await user('GET /workflow/getDefinition', key)).toMatchObject({
      content,
    })
  })

  test('acts as the Assistant through the application and refuses stale targets', async () => {
    await trust()
    const results: string[] = []
    let stepRunId = ''
    await turn(async ({ call }) => {
      const started = JSON.parse(await call('q3_execute_flow', { flow }))
      const executionId = started.result.executionId as string
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      await call('q3_pause_execution', { executionId })
      expect(current().state.execution.status).toBe('paused')
      await call('q3_resume_execution', { executionId })
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw new Error('Missing step run')
      stepRunId = run.id
      const { ref } = state.results.get(run.id).result
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const opened = JSON.parse(
        await call('q3_open_feedback', {
          context,
          target: { kind: 'step' },
          intent: 'discuss',
          content: 'Why?',
        }),
      )
      await call('q3_send_ticket_message', {
        ticketId: opened.id,
        content: 'Please explain.',
      })
      const ask = (content: string) =>
        askQuestion(state, opened.id, {
          asker: { type: 'step', stepId: run.stepId },
          recipient: { type: 'user' },
          blocking: false,
          content,
        })
      const first = ask('Active low?')
      await call('q3_answer_question', {
        questionId: first.id,
        content: 'Yes.',
      })
      const second = ask('Synchronous?')
      await call('q3_get_question', { questionId: second.id })
      await user('POST /tickets/submitAnswer', {
        questions: [
          {
            questionId: second.id,
            workId: second.context.workId,
            revision: second.context.revision,
          },
        ],
        content: 'The user answered.',
      })
      results.push(
        await call('q3_answer_question', {
          questionId: second.id,
          content: 'No.',
        }),
      )
      results.push(
        await call('q3_approve_result', { ...ref, revision: 'stale' }),
      )
      await call('q3_approve_result', ref)
      const [thread] = state.tickets.all()
      // The feedback and the reply; later ones are the step's own questions.
      expect(thread?.messages.slice(0, 2).map((m) => m.sender.type)).toEqual([
        'assistant',
        'assistant',
      ])
      expect(thread?.questions[0]?.answer).toMatchObject({
        author: { type: 'assistant' },
        authorization: { kind: 'assistant_request' },
      })
      expect(thread?.questions[1]?.answer?.author.type).toBe('user')
    })
    expect(results[0]).toContain('not open')
    expect(results[1]).toContain('error')
    expect(state.results.get(stepRunId).result.approval).toMatchObject({
      actor: 'assistant',
      authorization: { kind: 'assistant_request' },
    })
  }, 30000)

  test('confirms a deletion with the authorization the application requires', async () => {
    const key = { kind: 'step', id: 'extra', source: project }
    await user('POST /workflow/createDefinition', {
      key,
      content: definition('gate: manual'),
    })
    const { revision } = (await user(
      'GET /workflow/getDefinition',
      key,
    )) as DefinitionDocument
    expect(
      await turn(async ({ call }) => {
        await call('q3_delete_definition', { key, revision })
      }),
    ).toBe('confirmation')
    const pending = message()?.state
    if (pending?.status !== 'confirmation') throw new Error('Not asked')
    await user('POST /assistant/confirm', {
      confirmationId: pending.confirmationId,
      decision: 'once',
    })
    await until(() => message()?.state.status === 'completed')
    await expect(
      user('GET /workflow/getDefinition', key),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  async function permissions(mode: 'ask' | 'full') {
    const view = (await user('GET /settings/get', 'session')) as SettingsView
    await user('POST /settings/apply', {
      layer: 'session',
      revision: view.revision,
      edits: [{ path: ['assistant', 'permissions'], op: 'set', value: mode }],
    })
  }

  test.each(['ask', 'full'] as const)(
    'refuses protected targets and asks for outside writes in %s mode',
    async (mode) => {
      await permissions(mode)
      const worktree = join(root, '.q3studio', 'state', 'worktrees', 'w')
      const secret = join(home, 'credentials', 'opencode', 'x', 'accounts.db')
      const outside = join(dir, 'outside.txt')
      const effects: Record<string, string> = {}
      await turn(async ({ host }) => {
        let calls = 0
        async function evaluate(
          name: string,
          action: string,
          resource: string,
          input: unknown,
        ) {
          const id = `p${++calls}`
          host.toolStart({ id, name: action, input })
          const verdict = await host.evaluate(
            { action, resources: [resource] },
            id,
          )
          effects[name] = verdict.effect
          host.toolEnd({ id, status: 'completed' })
        }
        const edit = (name: string, path: string) =>
          evaluate(name, 'edit', path, { path })
        await edit('state', join(root, '.q3studio', 'state', 'project.db'))
        await edit('worktree', join(worktree, 'a.sv'))
        await edit('userSettings', join(home, 'config.yaml'))
        await edit('projectSettings', '.q3studio/config.yaml')
        await edit('userFlow', join(home, 'flows', 'a', 'FLOW.md'))
        await edit('projectEdit', 'rtl/a.sv')
        await edit('outside', outside)
        await evaluate('directory', 'external_directory', `${dir}/*`, {})
        await evaluate('credential', 'read', secret, { path: secret })
        await evaluate('credentialSearch', 'grep', 'key', {
          pattern: 'key',
          path: home,
        })
        await evaluate('credentialGlob', 'glob', '*', {
          pattern: `${home}/credentials/**`,
        })
        await evaluate('status', 'shell', 'git status --short', {
          command: 'git status --short',
        })
        await evaluate('unknown', 'mystery', '*', {})
        // Only the reported temporary directory is exempt from asking.
        const scratch = join(dir, 'scratch')
        await edit('unreported', join(scratch, 'a'))
        host.scratch(scratch)
        await edit('scratch', join(scratch, 'a'))
        await evaluate('scratchRemoval', 'shell', 'rm', {
          command: `rm -rf ${scratch}/a`,
        })
      })
      const full = mode === 'full'
      expect(effects).toEqual({
        state: 'deny',
        worktree: 'deny',
        userSettings: 'deny',
        projectSettings: 'deny',
        userFlow: full ? 'allow' : 'ask',
        projectEdit: 'allow',
        outside: full ? 'allow' : 'ask',
        directory: 'allow',
        credential: 'deny',
        credentialSearch: 'deny',
        credentialGlob: 'deny',
        status: 'allow',
        unknown: full ? 'allow' : 'ask',
        unreported: full ? 'allow' : 'ask',
        scratch: 'allow',
        scratchRemoval: 'allow',
      })
    },
  )

  test('full permissions never raise a budget or change permissions', async () => {
    const view = async () =>
      (await user('GET /settings/get', 'project')) as SettingsView
    await user('POST /settings/apply', {
      layer: 'project',
      revision: (await view()).revision,
      edits: [
        {
          path: ['assistant', 'llm_budget', 'currency'],
          op: 'set',
          value: 'USD',
        },
        { path: ['assistant', 'llm_budget', 'amount'], op: 'set', value: 10 },
      ],
    })
    await permissions('full')
    const before = (await view()).revision
    const results: string[] = []
    await turn(async ({ call }) => {
      for (const path of [
        ['assistant', 'llm_budget', 'amount'],
        ['assistant', 'permissions'],
      ])
        results.push(
          await call('q3_apply_settings', {
            layer: 'project',
            revision: before,
            edits: [{ path, op: 'remove' }],
          }),
        )
    })
    for (const result of results) expect(result).toContain('PERMISSION_DENIED')
    expect((await view()).revision).toBe(before)
  })
})

describe('routing, confirmation and limits', () => {
  const flow = { source: project, id: 'uart' }
  const preview = {
    id: 'plan',
    flow,
    force: false,
    steps: [],
    blockers: [],
  }

  test.each([
    ['q3_pause_execution', { executionId: 'e' }, 'POST /execution/pause', 'e'],
    [
      'q3_resume_execution',
      { executionId: 'e' },
      'POST /execution/resume',
      'e',
    ],
    ['q3_retry_tool_call', { toolCallId: 'c' }, 'POST /tools/retry', 'c'],
    [
      'q3_interrupt_tool_call',
      { toolCallId: 'c' },
      'POST /tools/interrupt',
      'c',
    ],
  ])('%s submits its operation', async (name, input, route, wire) => {
    const s = scripted()
    expect((await s.run(name, input)).failed).toBeUndefined()
    expect(s.calls).toEqual([{ route, input: wire, auth: request }])
    expect(s.asked).toHaveLength(0)
  })

  test('confirms only a forced run and reports blockers', async () => {
    for (const force of [false, true]) {
      const s = scripted({ 'POST /execution/preview': { ...preview, force } })
      await s.run('q3_execute_flow', { flow, force })
      expect(s.asked).toHaveLength(force ? 1 : 0)
      expect(s.calls.at(-1)).toMatchObject({
        route: 'POST /execution/execute',
        input: { previewId: 'plan' },
        auth: force ? confirmation : request,
      })
    }
    const blocked = scripted({
      'POST /execution/preview': {
        ...preview,
        blockers: [{ severity: 'error', code: 'X', message: 'No flow.' }],
      },
    })
    expect((await blocked.run('q3_execute_flow', { flow })).failed).toBe(
      'No flow.',
    )
    expect(blocked.calls).toHaveLength(1)
  })

  test('reruns a definition update only at the reported revision', async () => {
    const answers = {
      'GET /execution/getDefinitionUpdate': { revision: 'r' },
      'POST /execution/resolveDefinitionUpdate': preview,
    }
    const s = scripted(answers)
    const input = { flow, revision: 'r', action: 'rerun' }
    await s.run('q3_resolve_definition_update', input)
    expect(s.calls.at(-1)?.route).toBe('POST /execution/execute')
    const stale = scripted(answers)
    const outcome = await stale.run('q3_resolve_definition_update', {
      ...input,
      revision: 'old',
    })
    expect(outcome.failed).toContain('changed')
    expect(stale.writes()).toHaveLength(0)
  })

  test('confirms pausing another flow before switching', async () => {
    const other = { source: project, id: 'spi' }
    const s = scripted({
      'GET /workflow/listFlows': [{ key: flow }, { key: other }],
      'GET /execution/listExecutions': {
        items: [{ id: 'e', flow: other, status: 'running' }],
      },
    })
    await s.run('q3_select_flow', { flow })
    expect(s.asked[0]?.title).toBe('Pause and switch')
    expect(s.writes().map((c) => c.route)).toEqual([
      'POST /execution/pause',
      'POST /workflow/selectFlow',
    ])
  })

  test('confirms a site change and rechecks the pin', async () => {
    const site = {
      scope: 'user',
      id: 'tools',
      source: '/repo',
      commit: 'abc',
      links: [],
    }
    let sites = [site]
    const s = scripted({ 'GET /workflow/listSites': () => sites })
    const input = {
      scope: 'user',
      id: 'tools',
      action: 'uninstall',
      commit: 'abc',
    }
    await s.run('q3_change_site', input)
    expect(s.writes()).toHaveLength(1)
    expect(s.asked[0]).toMatchObject({ destructive: true })
    s.user.answer = async () => {
      sites = [{ ...site, source: '/other' }]
      return { allowed: true, authorization: confirmation }
    }
    expect((await s.run('q3_change_site', input)).failed).toContain('changed')
    expect(s.writes()).toHaveLength(1)
    const unsafe = await s.run('q3_change_site', {
      ...input,
      action: 'install',
      source: 'https://user:pass@example.com/x',
      version: 'main',
    })
    expect(unsafe.failed).toContain('input.source')
  })

  test('confirms a repair only when running steps are affected', async () => {
    const plan = {
      id: 'p',
      ticketId: 't',
      repair: { kind: 'active', executionId: 'e' },
      affectedRuns: [] as unknown[],
    }
    const quiet = scripted({ 'GET /review/previewRepair': plan })
    await quiet.run('q3_confirm_repair', { ticketId: 't' })
    expect(quiet.asked).toHaveLength(0)
    expect(quiet.writes()[0]?.input).toEqual({ previewId: 'p' })
    const busy = scripted({
      'GET /review/previewRepair': {
        ...plan,
        affectedRuns: [{ stepId: 'dv.lint', stepRunId: 'r' }],
      },
    })
    expect(
      (await busy.run('q3_confirm_repair', { ticketId: 't' })).failed,
    ).toContain('Ask the user')
    await busy.run('q3_confirm_repair', {
      ticketId: 't',
      affectedRuns: 'stop',
    })
    expect(busy.asked[0]).toMatchObject({ destructive: true })
    expect(busy.writes()[0]?.input).toEqual({
      previewId: 'p',
      affectedRuns: 'stop',
    })
  })

  test('pages logs with cursors and cuts long results', async () => {
    const text = 'x'.repeat(60_000)
    const s = scripted({
      'GET /tools/readLog': { text, previous: 'p', next: 'n' },
    })
    const first = await s.run('q3_read_tool_log', { toolCallId: 'c', tail: 50 })
    expect(s.calls[0]?.input).toEqual({ id: 'c', read: { tail: 50 } })
    expect(first.content).toContain('Call again with offset 40000')
    const rest = await s.run('q3_read_tool_log', {
      toolCallId: 'c',
      before: 'p',
      offset: 40_000,
    })
    expect(s.calls[1]?.input).toEqual({ id: 'c', read: { before: 'p' } })
    expect(rest.content).toContain('"previous":"p","next":"n"')
  })

  test('sanitizes errors and binary content', async () => {
    const s = scripted({
      'GET /usage/getSummary': new ApiError(
        'UNAVAILABLE',
        'Refused Bearer abc.def.ghi',
      ),
      'GET /artifacts/getFileContent': { encoding: 'base64', content: 'c2s=' },
    })
    const failed = await s.run('q3_get_usage_summary')
    expect(failed.failed).not.toContain('abc.def')
    expect(failed.content).not.toContain('abc.def')
    const binary = await s.run('q3_get_artifact_file', {
      flow,
      artifactId: 'a',
      revision: 'r',
      path: 'a.bin',
    })
    expect(binary.content).toContain('binary content omitted')
  })

  test('propagates unexpected errors and asks questions', async () => {
    const s = scripted({ 'GET /usage/getSummary': new Error('bug') })
    await expect(s.run('q3_get_usage_summary')).rejects.toThrow('bug')
    await s.run('q3_ask_user', { question: 'Which result?' })
    expect(s.questions).toEqual(['Which result?'])
  })
})
