import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { problems } from '../../src/server/application/problems'
import { workflow } from '../../src/server/definitions/workflow'
import { executionPreviews } from '../../src/server/engine/previews'
import { scheduler } from '../../src/server/engine/scheduler'
import { ProjectState } from '../../src/server/persistence/project-state'
import type {
  DiscussionJob,
  Thread,
} from '../../src/server/persistence/ticket-store'
import { settings } from '../../src/server/workspace/settings'

const flow = { id: 'chip', source: { kind: 'project' } } as const
const step = 'verify.lint'
let root: string, home: string, project: string
let state: ProjectState
let definitions: ReturnType<typeof workflow>
let api: ReturnType<typeof problems>
let previous: string | undefined
let gates: string[]
const absent = expect.objectContaining({ code: 'NOT_FOUND' })
const invalid = expect.objectContaining({ code: 'VALIDATION_ERROR' })

function discussion(id: string, actor: DiscussionJob['actor']): Thread {
  return {
    ticket: {
      id,
      flow,
      executionId: 'previous',
      title: 'Review',
      description: 'Review lint',
      context: { stepRunId: 'run', workId: 'work', revision: 'v1' },
      requester: { type: 'user' },
      recipient: { type: 'step', stepId: step },
      status: 'open',
      blocking: false,
      needsUserReply: false,
      createdAt: 'now',
      updatedAt: 'now',
      queuedAt: null,
      evidence: [],
      openQuestions: [],
      discussionTurns: 0,
      repairRounds: 0,
      escalation: null,
    },
    messages: [],
    questions: [],
    resolutions: [],
    discussion: [
      {
        actor,
        messageId: id,
        status: 'unavailable',
        held: {
          requestId: id,
          connectionId: 'shared',
          model: 'shared/model',
          action: 'reconnect',
          reason: 'Authentication required',
        },
      },
    ],
  }
}

test('reports only actionable Group Chat heads for the selected flow', async () => {
  await select()
  state.assistant.model('private/model')
  const chat = discussion('chat', { type: 'assistant' })
  const head = chat.discussion?.[0]
  if (!head?.held) throw Error('Missing held request')
  const other = discussion('other', { type: 'step', stepId: step })
  other.ticket.flow = { ...flow, source: { kind: 'user' } }
  state.tickets.put(other)
  const closed = discussion('closed', { type: 'step', stepId: step })
  closed.ticket.status = 'resolved'
  state.tickets.put(closed)
  const queued = discussion('queued', { type: 'step', stepId: step })
  queued.discussion?.unshift({ ...head, status: 'budget' })
  state.tickets.put(queued)
  state.tickets.put(chat)
  const connections = async () =>
    (await api.refresh()).filter((p) => p.target.kind === 'connection')
  const rows = await connections()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    affected: 'Group Chat: Assistant',
    target: { kind: 'connection', connectionId: 'shared' },
    actions: ['reconnect', 'open_settings'],
  })
  expect(rows[0]?.scope).toEqual({ flow })
  head.held.action = 'wait'
  state.tickets.put(chat)
  expect(await connections()).toEqual([])
  head.held.action = 'select_model'
  head.held.connectionId = ''
  state.tickets.put(chat)
  expect(
    (await api.refresh()).find((p) => p.code === 'MODEL_MISSING'),
  ).toMatchObject({
    affected: 'Group Chat: Assistant',
    actions: ['select_model', 'open_settings'],
  })
})

test('unknown settings keep separate IDs and valid layer navigation before flow selection', async () => {
  writeFileSync(project, 'execution:\n  typo: 1\n  other: 2\n')
  const warnings = await api.list({ severity: 'warning' })
  expect(warnings.items.map((p) => p.affected)).toEqual([
    'execution.typo',
    'execution.other',
  ])
  expect(new Set(warnings.items.map((p) => p.id)).size).toBe(2)
  expect(warnings.items[0]).toMatchObject({
    target: {
      kind: 'setting',
      layer: 'project',
      path: ['execution', 'max_parallel_worktrees'],
    },
    location: { path: project },
  })
  writeFileSync(project, '')
  expect((await api.list()).items).toEqual([])
})

test('scopes current diagnostics to the matching execution and leaves run failures in Activities', async () => {
  await select()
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
  try {
    const record = await engine.manualRecord(
      await definitions.resolveFlow(flow),
      step,
      { branch: 'main', commit: 'base' },
    )
    const executionId = record.state.execution.id
    record.state.execution.status = 'waiting'
    record.activities.push({
      id: 'a',
      executionId,
      level: 'error',
      message: 'Failed lint check',
      timestamp: 'now',
    })
    const before = await api.refresh()
    state.executions.start(record)
    const current = await api.list({ executionId, flow })
    expect(current.items.map((p) => p.id)).toEqual(before.map((p) => p.id))
    expect(current.items.length).toBeGreaterThan(0)
    expect(JSON.stringify(current)).not.toContain('Failed lint check')
    const chat = discussion('lint', { type: 'step', stepId: step })
    state.tickets.put(chat)
    const issue = (await api.refresh()).find(
      (p) => p.target.kind === 'connection',
    )
    if (!issue) throw Error('Missing discussion diagnostic')
    expect(issue.scope).toEqual({ flow, stepIds: [step] })
    expect(issue.affected).toBe(`Group Chat: ${step}`)
    const active = discussion('active', { type: 'assistant' })
    active.ticket.executionId = executionId
    state.tickets.put(active)
    expect((await api.get(issue.id)).scope.executionId).toBe(executionId)
    record.state.execution.status = 'failed'
    state.executions.save(record)
    expect((await api.list({ executionId })).items).toEqual([])
    expect((await api.get(issue.id)).affected).toBe(
      `Group Chat: Assistant, Group Chat: ${step}`,
    )
    for (const thread of [active, chat]) {
      delete thread.discussion
      state.tickets.put(thread)
    }
    await expect(api.get(issue.id)).rejects.toEqual(absent)
  } finally {
    await engine.close()
  }
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-problems-'))
  home = join(root, 'user')
  mkdirSync(home)
  previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = home
  state = ProjectState.open(root)
  definitions = workflow(root, home)
  project = join(root, '.q3studio', 'config.yaml')
  gates = []
  api = problems(
    root,
    state,
    definitions,
    settings(root, home, state),
    () => gates,
  )
})
afterEach(() => {
  state.close()
  if (previous === undefined) delete process.env.Q3STUDIO_HOME
  else process.env.Q3STUDIO_HOME = previous
  rmSync(root, { recursive: true, force: true })
})
function git(...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        SystemRoot: process.env.SystemRoot,
      },
    },
  ).trim()
}
function md(body: string) {
  return `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n${body}\n---\n`
}
async function select(gate = 'manual') {
  for (const [kind, id, body] of [
    [
      'step',
      'lint',
      `gate: ${gate}\ntasks:\n  - check:\n      type: tool\n      tool: linter`,
    ],
    ['stage', 'verify', 'steps: [lint]'],
    ['flow', 'chip', 'stages: [verify]'],
  ] as const)
    await definitions.createDefinition({
      key: { ...flow, id, kind },
      content: md(body),
    })
  await definitions.selectFlow(flow)
}

test('lists stable scoped summaries, pages by ID, and clears repaired Git and tool blockers', async () => {
  await select()
  const first = await api.list({ flow, limit: 1, severity: 'error' })
  expect(first.items).toHaveLength(1)
  expect(first.items[0]).not.toHaveProperty('actions')
  expect(first.nextCursor).toBe(first.items[0]?.id)
  const second = await api.list({ flow, cursor: first.nextCursor, limit: 1 })
  expect(second.nextCursor).toBeUndefined()
  const details = await api.refresh()
  expect([...first.items, ...second.items].map((p) => p.id)).toEqual(
    details.map((p) => p.id),
  )
  const tool = details.find((p) => p.target.kind === 'tool')
  expect(tool).toMatchObject({
    code: 'TOOL_BLOCKED',
    scope: { flow, stepIds: [step] },
    actions: ['check_tools', 'open_settings'],
  })
  const missing = details.find((p) => p.code === 'GIT_REPOSITORY_MISSING')
  if (!missing) throw new Error('Missing repository diagnosis')
  expect(await api.get(missing.id)).toEqual(missing)
  expect(
    (await api.list({ flow: { ...flow, source: { kind: 'user' } } })).items,
  ).toEqual([])
  expect((await api.list({ executionId: 'other' })).items).toEqual([])
  await expect(api.list({ limit: 0 })).rejects.toEqual(invalid)
  await expect(api.list({ cursor: 'unknown' })).rejects.toEqual(invalid)
  git('init', '-qb', 'main')
  await expect(api.get(missing.id)).rejects.toEqual(absent)
  expect((await api.refresh()).map((p) => p.code)).toContain(
    'GIT_COMMIT_MISSING',
  )
  const commit = git('commit-tree', git('write-tree'), '-m', 'test fixture')
  git('update-ref', 'refs/heads/main', commit)
  expect((await api.refresh()).some((p) => p.code.startsWith('GIT_'))).toBe(
    false,
  )
  writeFileSync(project, 'tools:\n  linter:\n    cmd: missing-linter\n')
  await expect(api.get(tool?.id ?? '')).rejects.toEqual(absent)
}, 60000)

test('inspects revision-specific trust without sourcing a trusted setup script', async () => {
  await select()
  const marker = join(root, 'unexpected')
  const script = join(home, 'setup.sh')
  writeFileSync(script, `touch "${marker}"\n`)
  writeFileSync(
    join(home, 'config.yaml'),
    'tools:\n  linter:\n    cmd: missing-linter\n    setup_script: setup.sh\n',
  )
  const issue = (await api.refresh()).find((p) => p.target.kind === 'source')
  if (issue?.target.kind !== 'source')
    throw new Error('Expected a source blocker')
  expect(issue.target).toMatchObject({ source: script, stepIds: [step] })
  expect(issue.actions).toEqual(['trust', 'deny'])
  const { source, revision } = issue.target
  state.tools.decide(source, revision, true)
  await expect(api.get(issue.id)).rejects.toEqual(absent)
  const pending = (await api.list({ severity: 'info' })).items.find(
    (p) => p.target.kind === 'tool',
  )
  expect(pending?.code).toBe('TOOL_UNCHECKED')
  expect(existsSync(marker)).toBe(false)
  writeFileSync(script, 'exit 1\n')
  const changed = (await api.refresh()).find((p) => p.target.kind === 'source')
  expect(changed?.id).not.toBe(issue.id)
  expect(changed?.target).not.toMatchObject({ revision })
})

test('opens the declaring stage for invalid stages and missing step references', async () => {
  await select()
  const stage = await definitions.getDefinition({
    ...flow,
    kind: 'stage',
    id: 'verify',
  })
  for (const body of [
    'steps: invalid',
    'steps: [gone]',
    'steps:\n  - lint:\n      when: missing == true',
  ]) {
    writeFileSync(stage.path, md(body))
    const issue = (await api.refresh()).find(
      (p) => p.code === 'INVALID_DEFINITION',
    )
    expect(issue).toMatchObject({
      scope: { flow },
      affected: 'verify',
      target: { kind: 'definition', definition: stage.key },
      location: { path: stage.path, line: 5, column: 1 },
      actions: ['open_definition'],
    })
  }
})

test('opens the resolved User step for syntax and input errors through an alias', async () => {
  await select()
  const stage = await definitions.getDefinition({
    ...flow,
    kind: 'stage',
    id: 'verify',
  })
  const doc = await definitions.createDefinition({
    key: { source: { kind: 'user' }, kind: 'step', id: 'review' },
    content: md('gate: manual'),
  })
  writeFileSync(stage.path, md('steps:\n  - review:\n      as: alternate'))
  writeFileSync(doc.path, md('tasks: [broken'))
  const direct = await definitions.previewStep({ step: doc.key })
  const issue = (await api.refresh()).find(
    (p) => p.code === 'INVALID_DEFINITION',
  )
  const target = { kind: 'definition', definition: doc.key }
  expect(issue).toMatchObject({
    affected: 'review',
    target,
    location: direct.diagnostics[0]?.location,
  })
  writeFileSync(doc.path, md('inputs: [unavailable]'))
  const missing = (await api.refresh()).find(
    (p) => p.code === 'INVALID_DEFINITION',
  )
  expect(missing).toMatchObject({
    target,
    location: { path: doc.path, line: 5, column: 1 },
  })
  expect(missing?.message).toContain('Missing input')
  writeFileSync(doc.path, doc.content)
  await expect(api.get(missing?.id ?? '')).rejects.toEqual(absent)
})

test('uses definition and settings locations, refreshes after edits and avoids exposing values', async () => {
  await select()
  const file = join(root, '.q3studio', 'flows', 'chip', 'FLOW.md')
  writeFileSync(file, md('stages: [missing]'))
  writeFileSync(
    project,
    'execution:\n  max_step_loops: invalid-private-value\n',
  )
  const rows = await api.refresh()
  const definition = rows.find((p) => p.code === 'INVALID_DEFINITION')
  const setting = rows.find((p) => p.code === 'INVALID_SETTING')
  expect(definition).toMatchObject({
    target: { kind: 'definition', definition: { ...flow, kind: 'flow' } },
    actions: ['open_definition'],
    location: { path: file },
  })
  expect(setting).toMatchObject({
    target: {
      kind: 'setting',
      layer: 'project',
      path: ['execution', 'max_step_loops'],
    },
    actions: ['open_settings'],
  })
  expect(JSON.stringify(rows)).not.toContain('invalid-private-value')
  writeFileSync(project, 'execution: [\n')
  expect(
    (await api.refresh()).find((p) => p.code === 'SETTINGS_UNAVAILABLE'),
  ).toMatchObject({ location: { path: project, line: expect.any(Number) } })
  writeFileSync(file, md('stages: [verify]'))
  writeFileSync(project, '')
  await expect(api.get(definition?.id ?? '')).rejects.toEqual(absent)
  await expect(api.get(setting?.id ?? '')).rejects.toEqual(absent)
})

test('groups affected Assistant gates, clears restored readiness and ignores quota waits', async () => {
  await select('auto')
  const missing = (await api.refresh()).find((p) => p.code === 'MODEL_MISSING')
  expect(missing).toMatchObject({
    scope: { stepIds: [step] },
    actions: ['select_model', 'open_settings'],
  })
  state.assistant.model('account/model')
  await expect(api.get(missing?.id ?? '')).rejects.toEqual(absent)
  gates = [
    'Assistant unavailable for verify.lint',
    'Another gate on this connection',
  ]
  const issues = (await api.refresh()).filter(
    (p) => p.target.kind === 'connection',
  )
  expect(issues).toHaveLength(1)
  expect(issues[0]?.target).toEqual({
    kind: 'connection',
    connectionId: 'account',
  })
  expect(issues[0]?.message).toContain(gates[0] ?? '')
  writeFileSync(
    join(home, 'config.yaml'),
    'llm:\n  connections:\n    account:\n      provider: openai\n',
  )
  gates = []
  const sessionId = state.assistant.session().id
  const request = {
    connectionId: 'account',
    model: 'account/model',
    reason: 'quota',
    requestId: 'r',
  }
  const message = {
    id: 'm',
    turnId: 'turn',
    sessionId,
    createdAt: 'now',
    role: 'assistant' as const,
    text: '',
  }
  state.assistant.put({
    ...message,
    state: { status: 'held', request: { ...request, action: 'wait' } },
  })
  expect(
    (await api.refresh()).some((p) => p.target.kind === 'connection'),
  ).toBe(false)
  state.assistant.put({
    ...message,
    state: { status: 'held', request: { ...request, action: 'reconnect' } },
  })
  const reconnect = (await api.refresh()).find(
    (p) => p.target.kind === 'connection',
  )
  expect(reconnect?.actions).toContain('reconnect')
  state.assistant.put({ ...message, state: { status: 'completed' } })
  await expect(api.get(reconnect?.id ?? '')).rejects.toEqual(absent)
})

test('configured gateways resolve nested model IDs without a false connection problem', async () => {
  await select('auto')
  state.assistant.model('gateway/vendor/model')
  const issues = async () =>
    (await api.refresh()).filter((row) => row.target.kind === 'connection')
  expect(await issues()).toHaveLength(1)
  const path = join(home, 'config.yaml')
  const config =
    'llm:\n  connections:\n    gateway:\n      provider: openai-compatible\n      base_url: https://gateway.example.invalid/v1\n'
  writeFileSync(path, config)
  expect(await issues()).toHaveLength(0)
  writeFileSync(
    path,
    `${config}      credential_env: Q3_MISSING_TEST_GATEWAY_CREDENTIAL_4736\n`,
  )
  expect(await issues()).toHaveLength(1)
})
