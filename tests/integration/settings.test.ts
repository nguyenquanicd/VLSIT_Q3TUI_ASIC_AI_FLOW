import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestOptions } from '../../src/api/common'
import type { BranchDecision, StepRun } from '../../src/api/execution'
import type { StepResult } from '../../src/api/review'
import type {
  ConnectionConfig,
  SettingPath,
  SettingsApi,
  SettingsRequest,
  SettingsView,
} from '../../src/api/settings'
import { connectProject } from '../../src/api/transport/project-client'
import type {
  DefinitionPreview,
  ResolvedFlow,
  ResolvedStep,
  StageDeclaration,
} from '../../src/api/workflow'
import { createOperations } from '../../src/server/application/operations'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { ModelFailure } from '../../src/server/runtime/models/types'
import * as accounts from '../../src/server/runtime/opencode/connections'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { restoreUserHome } from '../fixtures/home'
import { setup, until } from './runtime-fixture'

let dir: string, root: string, home: string, user: string, project: string
let state: ProjectState, api: SettingsApi
const path: SettingPath = ['execution', 'max_step_loops']
function field(view: SettingsView, key: SettingPath = path) {
  return view.fields.find((f) => JSON.stringify(f.path) === JSON.stringify(key))
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'q3-settings-'))
  root = join(dir, 'project')
  home = join(dir, 'home')
  mkdirSync(home)
  user = join(home, 'config.yaml')
  project = join(root, '.q3studio', 'config.yaml')
  state = ProjectState.open(root)
  api = settings(root, home, state)
})
afterEach(() => {
  state.close()
  rmSync(dir, { recursive: true, force: true })
})

test('layers resolve across files, SQLite reopen and explicit session replacement', async () => {
  const defaults = await api.get('user')
  expect(field(defaults, ['llm', 'model'])?.effective).toBeUndefined()
  expect(field(defaults)?.effective).toEqual({
    source: 'defaults',
    value: 5,
  })
  for (const [layer, value] of [
    ['user', 8],
    ['project', 6],
    ['session', 4],
  ] as const) {
    const { revision } = await api.get(layer)
    await api.apply({ layer, revision, edits: [{ path, op: 'set', value }] })
  }
  expect(readFileSync(user, 'utf8')).toContain('max_step_loops: 8')
  expect(readFileSync(project, 'utf8')).toContain('max_step_loops: 6')
  state.close()
  state = ProjectState.open(root)
  api = settings(root, home, state)
  const before = await api.get('project')
  expect(field(before)).toMatchObject({
    value: 6,
    inherited: { source: 'user', value: 8 },
    effective: { source: 'session', value: 4 },
  })
  state.endSession(state.session.id)
  state.startSession()
  expect(field(await api.get('session'))?.effective).toEqual({
    source: 'project',
    value: 6,
  })
  await expect(
    api.apply({ layer: 'project', revision: before.revision, edits: [] }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('branch settings default, persist, inherit, and reject invalid batches atomically', async () => {
  const limit: SettingPath = ['execution', 'max_flow_loops']
  const policy: SettingPath = ['execution', 'branch_return_policy']
  const view = await api.get('project')
  expect(field(view, limit)?.effective).toEqual({
    source: 'defaults',
    value: 5,
  })
  expect(field(view, policy)?.effective).toEqual({
    source: 'defaults',
    value: 'keep_running',
  })
  for (const [layer, value, action] of [
    ['user', Number.MAX_SAFE_INTEGER, 'stop'],
    ['project', 2, 'wait'],
    ['session', 1, 'ask'],
  ] as const) {
    const saved = await api.apply({
      layer,
      revision: (await api.get(layer)).revision,
      edits: [
        { path: limit, op: 'set', value },
        { path: policy, op: 'set', value: action },
      ],
    })
    expect(field(saved.settings, limit)?.effective).toEqual({
      source: layer,
      value,
    })
    expect(field(saved.settings, policy)?.effective).toEqual({
      source: layer,
      value: action,
    })
  }
  expect(readFileSync(user, 'utf8')).toContain('branch_return_policy: stop')
  const disk = readFileSync(project, 'utf8')
  expect(disk).toContain('max_flow_loops: 2')
  state.close()
  state = ProjectState.open(root)
  api = settings(root, home, state)
  const session = await api.get('session')
  expect(field(session, limit)).toMatchObject({
    inherited: { source: 'project', value: 2 },
    effective: { source: 'session', value: 1 },
  })
  expect(field(session, policy)).toMatchObject({
    inherited: { source: 'project', value: 'wait' },
    effective: { source: 'session', value: 'ask' },
  })
  for (const value of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    const request: SettingsRequest = {
      layer: 'project',
      revision: session.revision,
      edits: [
        { path: limit, op: 'set', value },
        { path: policy, op: 'set', value: 'keep-running' },
      ],
    }
    const validation = await api.validate(request)
    expect(validation.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: limit, severity: 'error' }),
        expect.objectContaining({ path: policy, severity: 'error' }),
      ]),
    )
    await expect(api.apply(request)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    expect(readFileSync(project, 'utf8')).toBe(disk)
  }
  const removed = await api.apply({
    layer: 'session',
    revision: session.revision,
    edits: [
      { path: limit, op: 'remove' },
      { path: policy, op: 'remove' },
    ],
  })
  expect(field(removed.settings, limit)?.effective).toEqual({
    source: 'project',
    value: 2,
  })
  expect(field(removed.settings, policy)?.effective).toEqual({
    source: 'project',
    value: 'wait',
  })
})

test.skipIf(process.platform !== 'linux')(
  'branch settings and execution evidence survive socket reads; malformed replies are rejected',
  async () => {
    const now = new Date().toISOString()
    const branch: BranchDecision = {
      target: 'rtl.lint',
      when: 'invocation.exit_code == 0',
      reason: 'Recheck RTL',
      returning: true,
      actual: { 'invocation.exit_code': 0, flag: true, report: null },
      loop: { count: 1, limit: 5 },
      feedback: ['report'],
    }
    const run: StepRun = {
      id: 'run',
      executionId: 'execution',
      workId: 'work',
      worktree: root,
      freshness: 'fresh',
      stepId: 'rtl.lint',
      status: 'completed',
      revision: 'run-revision',
      startedAt: now,
      finishedAt: now,
      branch,
      feedback: ['seed'],
    }
    const result: StepResult = {
      ref: { stepRunId: run.id, revision: 'result-revision' },
      stepId: run.stepId,
      branch,
      gate: 'manual',
      outputs: [],
      blockingTickets: [],
      review: { total: 0, remaining: 0, byArtifact: [] },
      approval: null,
      canApprove: true,
      repairStarted: false,
    }
    const source = { kind: 'project' } as const
    const step: ResolvedStep = {
      id: run.stepId,
      definition: { id: 'lint', source, kind: 'step' },
      displayName: 'Lint',
      path: 'STEP.md',
      parameters: {},
      inputs: [
        {
          id: 'report',
          required: false,
          invalidateOnChange: false,
          feedbackFrom: 'rtl.check',
        },
      ],
      next: [
        { target: 'rtl.check', when: 'invocation.exit_code == 0' },
        { target: '$fail', reason: 'Checks failed' },
      ],
      outputs: [],
      modifies: [],
      gate: 'manual',
      model: null,
      tasks: [],
      taskFlow: { runner: 'extension' },
      checks: [],
    }
    const flow: ResolvedFlow = {
      key: { id: 'chip', source },
      displayName: 'Chip',
      stages: [
        {
          id: 'rtl',
          definition: { id: 'rtl', source, kind: 'stage' },
          displayName: 'RTL',
          parameters: {},
          steps: [
            { ...step, id: 'rtl.check', inputs: [], next: undefined },
            step,
          ],
        },
      ],
      dependencies: [],
      artifacts: [],
    }
    const view = await api.get('session')
    const stageKey = { id: 'rtl', source, kind: 'stage' } as const
    const stage: DefinitionPreview<StageDeclaration> = {
      diagnostics: [],
      resolved: {
        steps: [
          { id: 'prepare', step: 'prepare', next: 'lint' },
          {
            id: 'lint',
            step: 'lint',
            next: [
              { when: 'invocation.exit_code == 0', step: 'rtl.check' },
              { otherwise: '$fail', reason: 'Checks failed' },
            ],
          },
        ],
      },
    }
    const unix = join(dir, 'branch.sock')
    const replies = new Map<string, unknown>([
      ['/settings/get', view],
      ['/workflow/previewStage', stage],
      ['/execution/getResolvedFlow', flow],
      ['/execution/getStepRun', run],
      ['/execution/listStepRuns', { items: [run] }],
      ['/review/getResult', result],
    ])
    const socket = Bun.serve({
      unix,
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === '/events')
          return new Response(
            new ReadableStream({
              start(controller) {
                const hello = {
                  project: { id: 'project', name: 'Chip', path: root },
                  session: { id: 'session', startedAt: now },
                  info: { id: 'client', access: 'manager' },
                  token: 'local-test',
                }
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify(hello)}\n\n`,
                  ),
                )
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        if (pathname === '/close') return new Response(null, { status: 204 })
        if (!replies.has(pathname)) return new Response(null, { status: 404 })
        return Response.json(replies.get(pathname))
      },
    })
    try {
      const client = await connectProject(unix)
      try {
        expect(await client.settings.get('session')).toEqual(view)
        const previewStage = () =>
          client.workflow.previewStage({ stage: stageKey })
        expect(await previewStage()).toEqual(stage)
        expect(await client.execution.getResolvedFlow(run.executionId)).toEqual(
          JSON.parse(JSON.stringify(flow)),
        )
        expect(await client.execution.getStepRun(run.id)).toEqual(run)
        expect(
          await client.execution.listStepRuns({
            executionId: run.executionId,
          }),
        ).toEqual({ items: [run] })
        expect(await client.review.getResult(result.ref)).toEqual(result)

        const limit: SettingPath = ['execution', 'max_flow_loops']
        const high: SettingsView = {
          ...view,
          fields: [
            {
              path: limit,
              effective: { source: 'session', value: Number.MAX_SAFE_INTEGER },
            },
          ],
        }
        replies.set('/settings/get', high)
        expect(await client.settings.get('session')).toEqual(high)

        const invalid = { code: 'UNAVAILABLE' }
        for (const [key, value] of [
          ['max_flow_loops', 0],
          ['max_flow_loops', Number.MAX_SAFE_INTEGER + 1],
          ['branch_return_policy', 'unknown'],
        ]) {
          replies.set('/settings/get', {
            ...view,
            fields: [
              {
                path: ['execution', key],
                effective: { source: 'defaults', value },
              },
            ],
          })
          await expect(client.settings.get('session')).rejects.toMatchObject(
            invalid,
          )
        }
        replies.set('/workflow/previewStage', {
          diagnostics: [],
          resolved: {
            steps: [
              {
                id: 'lint',
                step: 'lint',
                next: [{ otherwise: '$end' }, { when: 'true', step: 'check' }],
              },
            ],
          },
        })
        await expect(previewStage()).rejects.toMatchObject(invalid)
        for (const malformed of [
          { ...step, next: [] },
          { ...step, next: [{ target: 'lint' }] },
          { ...step, next: [{ target: '$end', when: 'true' }] },
          { ...step, inputs: [{ ...step.inputs[0], feedbackFrom: 'check' }] },
        ]) {
          replies.set('/execution/getResolvedFlow', {
            ...flow,
            stages: [{ ...flow.stages[0], steps: [malformed] }],
          })
          await expect(
            client.execution.getResolvedFlow(run.executionId),
          ).rejects.toMatchObject(invalid)
        }
        replies.set('/execution/getStepRun', { ...run, feedback: [1] })
        await expect(client.execution.getStepRun(run.id)).rejects.toMatchObject(
          invalid,
        )
        replies.set('/execution/listStepRuns', {
          items: [
            { ...run, branch: { ...branch, loop: { count: -1, limit: 5 } } },
          ],
        })
        await expect(
          client.execution.listStepRuns({ executionId: run.executionId }),
        ).rejects.toMatchObject(invalid)
        replies.set('/review/getResult', {
          ...result,
          branch: { ...branch, actual: { report: { nested: true } } },
        })
        await expect(client.review.getResult(result.ref)).rejects.toMatchObject(
          invalid,
        )
      } finally {
        await client.close()
      }
    } finally {
      await socket.stop(true)
    }
  },
)

test('dotted tool IDs, null, list replacement, removal and unrelated YAML content', async () => {
  writeFileSync(
    user,
    'tools:\n  sim.v2:\n    setup_script: setup.sh\n    ok_returncodes: [0, 2]\n',
  )
  writeFileSync(project, '# keep\ncustom: yes\n')
  const script: SettingPath = ['tools', 'sim.v2', 'setup_script']
  const codes: SettingPath = ['tools', 'sim.v2', 'ok_returncodes']
  const { settings: view, diagnostics } = await api.apply({
    layer: 'project',
    revision: (await api.get('project')).revision,
    edits: [
      { op: 'set', path: script, value: null },
      { op: 'set', path: codes, value: [1] },
    ],
  })
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ severity: 'warning' }),
  )
  expect(field(view, script)?.effective?.value).toBeNull()
  expect(field(view, codes)?.effective?.value).toEqual([1])
  const result = await api.apply({
    layer: 'project',
    revision: view.revision,
    edits: [{ op: 'remove', path: script }],
  })
  expect(field(result.settings, script)?.effective).toEqual({
    source: 'user',
    value: 'setup.sh',
  })
  expect(readFileSync(project, 'utf8')).toContain('# keep\ncustom: yes')
})

test('removing tool leaves in one apply restores inheritance and preserves siblings', async () => {
  writeFileSync(
    user,
    'tools:\n  sim.v2:\n    cmd: base\n    env:\n      ROOT: base\n',
  )
  writeFileSync(
    project,
    '# keep\ntools:\n  other:\n    cmd: other\n  sim.v2:\n    cmd: local\n    env:\n      ROOT: local\n',
  )
  const cmd: SettingPath = ['tools', 'sim.v2', 'cmd']
  const env: SettingPath = ['tools', 'sim.v2', 'env', 'ROOT']
  const { settings: view } = await api.apply({
    layer: 'project',
    revision: (await api.get('project')).revision,
    edits: [
      { op: 'remove', path: cmd },
      { op: 'remove', path: env },
      { op: 'remove', path: env },
      { op: 'set', path, value: 9 },
    ],
  })
  for (const key of [cmd, env])
    expect(field(view, key)?.effective).toEqual({
      source: 'user',
      value: 'base',
    })
  expect(field(view)?.effective?.value).toBe(9)
  const yaml = readFileSync(project, 'utf8')
  expect(yaml).toContain('# keep\ntools:\n  other:\n    cmd: other')
  expect(yaml).not.toContain('sim.v2')
  await api.apply({
    layer: 'project',
    revision: view.revision,
    edits: [{ op: 'remove', path: ['tools', 'other', 'cmd'] }],
  })
  expect(readFileSync(project, 'utf8')).not.toContain('tools:')
})

test('missing tool leaves do not create files or advance session revisions', async () => {
  for (const layer of ['user', 'project', 'session'] as const) {
    const { revision } = await api.get(layer)
    const result = await api.apply({
      layer,
      revision,
      edits: [{ op: 'remove', path: ['tools', 'missing', 'env', 'ROOT'] }],
    })
    expect(result.settings.revision).toBe(revision)
  }
  expect(readdirSync(home)).not.toContain('config.yaml')
  expect(readdirSync(join(root, '.q3studio'))).not.toContain('config.yaml')
})

test('invalid batches provide typed diagnostics without changing files or SQLite', async () => {
  const before = await api.get('project')
  const request: SettingsRequest = {
    layer: 'project',
    revision: before.revision,
    edits: [
      { op: 'set', path: ['tickets', 'max_repair_rounds'], value: 7 },
      { op: 'set', path, value: 0 },
      { op: 'set', path: ['execution', 'max_parallel_worktrees'], value: 0 },
      { op: 'set', path: ['execution', 'llm_budget', 'amount'], value: 2 },
      { op: 'set', path: ['tools', 'sim', 'cmd'], value: "sim 'oops" },
      { op: 'set', path: ['llm', 'model'], value: 'bad' },
    ],
  }
  const result = await api.validate(request)
  expect(result.diagnostics.map((d) => d.path.join('.')).sort()).toEqual([
    'execution.llm_budget.currency',
    'execution.max_parallel_worktrees',
    'execution.max_step_loops',
    'llm.model',
    'tools.sim.cmd',
  ])
  await expect(api.apply(request)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
    details: { settingsDiagnostics: result.diagnostics },
  })
  expect(await api.get('project')).toEqual(before)
  expect(readdirSync(join(root, '.q3studio'))).toEqual(['state'])
  expect(state.readSessionOverrides().values).toEqual({})
})

test('external YAML and SQLite changes invalidate all layer revisions', async () => {
  const request: SettingsRequest = {
    layer: 'user',
    revision: (await api.get('user')).revision,
    edits: [{ op: 'set', path, value: 3 }],
  }
  expect(await api.validate(request)).toEqual({
    diagnostics: [],
    staleExecutions: [],
  })
  expect(readdirSync(home)).toEqual([])
  writeFileSync(project, 'execution: {max_step_loops: 10}')
  const { revision } = await api.get('user')
  await expect(api.apply(request)).rejects.toMatchObject({
    code: 'CONFLICT',
    details: { currentRevision: revision },
  })
  await api.apply({
    layer: 'session',
    revision,
    edits: [{ op: 'set', path, value: 8 }],
  })
  await expect(api.validate({ ...request, revision })).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(readdirSync(home)).toEqual([])
})

test('user changes are visible in other projects and invalidate their drafts', async () => {
  const otherRoot = join(dir, 'second')
  const otherState = ProjectState.open(otherRoot)
  try {
    const other = settings(otherRoot, home, otherState)
    const before = await other.get('user')
    await api.apply({
      layer: 'user',
      revision: (await api.get('user')).revision,
      edits: [{ op: 'set', path, value: 9 }],
    })
    expect(field(await other.get('project'))?.inherited).toEqual({
      source: 'user',
      value: 9,
    })
    await expect(
      other.apply({
        layer: 'user',
        revision: before.revision,
        edits: [{ op: 'remove', path }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  } finally {
    otherState.close()
  }
})

test('external settings and registry edits invalidate views once per change', async () => {
  const old = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = home
  try {
    const events: string[][] = []
    const ops = createOperations(
      root,
      state,
      (areas) => {
        if (areas) events.push(areas)
      },
      () => {},
    )
    try {
      await ops.refreshSharedFiles()
      events.length = 0
      writeFileSync(project, 'execution: [')
      await ops.refreshSharedFiles()
      expect(events[0]).toContain('settings')
      writeFileSync(project, 'execution: {max_step_loops: 7}')
      await ops.refreshSharedFiles()
      expect(events[1]).toContain('settings')
      writeFileSync(join(home, 'sites.yaml'), 'sites: []\n')
      await ops.refreshSharedFiles()
      await ops.refreshSharedFiles()
      expect(events[2]).toEqual(['workflow'])
      expect(events).toHaveLength(3)
    } finally {
      await ops.close()
    }
  } finally {
    restoreUserHome(old)
  }
})

test.skipIf(process.platform !== 'linux')(
  'shared user saves refresh another server and stale only effective changes to paused work',
  async () => {
    const t = await setup('/bin/echo hello')
    try {
      const socket = join(root, 'settings.sock')
      const server = serveProject(
        socket,
        await initializeProject(root),
        state,
        () => {},
      )
      try {
        const writer = await connectProject(socket)
        try {
          const override = await t.c.settings.apply({
            layer: 'session',
            revision: (await t.c.settings.get('session')).revision,
            edits: [{ op: 'set', path, value: 7 }],
          })
          const id = await t.start()
          const execution = () => t.state.executions.get(id).state.execution
          expect(t.state.executions.get(id).settings).toEqual(
            expect.arrayContaining([
              [
                '["execution","max_flow_loops"]',
                { path: ['execution', 'max_flow_loops'], value: 5 },
              ],
              [
                '["execution","branch_return_policy"]',
                {
                  path: ['execution', 'branch_return_policy'],
                  value: 'keep_running',
                },
              ],
            ]),
          )
          await until(() => execution().status === 'blocked')
          await t.c.execution.pause(id)
          const areas = new Set<string>()
          t.observer.subscribe((event) => {
            if (event.type === 'project.changed')
              for (const area of event.areas) areas.add(area)
          })
          async function save(key: SettingPath, value: number) {
            await writer.settings.apply({
              layer: 'user',
              revision: (await writer.settings.get('user')).revision,
              edits: [{ op: 'set', path: key, value }],
            })
          }
          // Permissions are not captured by executions.
          const permitted = await writer.settings.apply({
            layer: 'user',
            revision: (await writer.settings.get('user')).revision,
            edits: [
              { op: 'set', path: ['assistant', 'permissions'], value: 'full' },
            ],
          })
          expect(permitted.staleExecutions).toEqual([])
          await until(() => areas.has('settings'))
          expect(execution().status).toBe('paused')
          areas.clear()
          await save(path, 8)
          await until(() => areas.has('settings'))
          expect(areas.has('connections')).toBe(true)
          expect(field(await t.observer.settings.get('session'))).toMatchObject(
            {
              inherited: { source: 'user', value: 8 },
              effective: { source: 'session', value: 7 },
            },
          )
          expect(execution().status).toBe('paused')
          await expect(
            t.c.settings.apply({
              layer: 'session',
              revision: override.settings.revision,
              edits: [],
            }),
          ).rejects.toMatchObject({ code: 'CONFLICT' })
          areas.clear()
          await writer.settings.apply({
            layer: 'user',
            revision: (await writer.settings.get('user')).revision,
            edits: [
              { op: 'set', path: ['execution', 'max_flow_loops'], value: 1 },
              {
                op: 'set',
                path: ['execution', 'branch_return_policy'],
                value: 'wait',
              },
            ],
          })
          await until(() => areas.has('settings') && areas.has('execution'))
          expect(execution().status).toBe('stale')
          expect(execution().reason).toContain('execution.max_flow_loops')
          expect(execution().reason).toContain('execution.branch_return_policy')
          await expect(t.c.execution.resume(id)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          areas.clear()
          writeFileSync(join(t.root, 'user', 'sites.yaml'), 'sites: []\n')
          await until(() => areas.has('workflow'))
          expect(areas.has('settings')).toBe(false)
        } finally {
          await writer.close()
        }
      } finally {
        await server.stop(true)
      }
    } finally {
      await t.close()
    }
  },
  30000,
)

test('full permissions are effective from User and Session settings only', async () => {
  const permissions: SettingPath = ['assistant', 'permissions']
  const effective = async () =>
    field(await api.get('session'), permissions)?.effective
  expect(await effective()).toEqual({ source: 'defaults', value: 'ask' })
  writeFileSync(project, 'assistant: {permissions: full}\n')
  expect(await effective()).toEqual({ source: 'defaults', value: 'ask' })
  const ignored = {
    path: permissions,
    severity: 'warning',
    message: 'Permissions are ignored in Project settings.',
  } as const
  const edit = { op: 'set', path: permissions, value: 'full' } as const
  const request = async (layer: 'user' | 'project' | 'session') => ({
    layer,
    revision: (await api.get(layer)).revision,
    edits: [edit],
  })
  const applied = await api.apply(await request('project'))
  expect(applied.diagnostics).toEqual([ignored])
  expect(field(applied.settings, permissions)?.value).toBeUndefined()
  expect(await effective()).toEqual({ source: 'defaults', value: 'ask' })
  for (const layer of ['user', 'session'] as const) {
    await api.apply(await request(layer))
    expect(await effective()).toEqual({ source: layer, value: 'full' })
  }
  await expect(
    api.apply({
      ...(await request('session')),
      edits: [{ ...edit, value: 'always' }],
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  writeFileSync(user, 'assistant: {permissions: none}\n')
  expect(() => settings(root, home, state)).toThrow(
    expect.objectContaining({ code: 'VALIDATION_ERROR' }),
  )
})

test('budget validation considers inherited currency and rejects its removal', async () => {
  writeFileSync(user, 'execution: {llm_budget: {currency: USD, amount: 2}}')
  const amount: SettingPath = ['execution', 'llm_budget', 'amount']
  const currency: SettingPath = ['execution', 'llm_budget', 'currency']
  const result = await api.apply({
    layer: 'session',
    revision: (await api.get('session')).revision,
    edits: [{ op: 'set', path: amount, value: 3 }],
  })
  expect(field(result.settings, currency)?.effective).toEqual({
    source: 'user',
    value: 'USD',
  })
  await expect(
    api.apply({
      layer: 'user',
      revision: result.settings.revision,
      edits: [{ op: 'remove', path: currency }],
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(await api.get('session')).toEqual(result.settings)
})

test('rejects malformed or invalid lower layers during open', () => {
  writeFileSync(project, 'execution: {max_step_loops: 10}')
  for (const text of [
    'execution: [invalid',
    'execution: {max_step_loops: 0}',
    'execution: null',
    'tools: []',
  ]) {
    writeFileSync(user, text)
    expect(() => settings(root, home, state)).toThrow(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        details: expect.objectContaining({
          location: expect.objectContaining({ path: user }),
        }),
      }),
    )
  }
})

test('Claude profile is explicit user metadata, never inferred for old connections', async () => {
  const revision = (await api.get('user')).revision
  const request = (value: unknown): SettingsRequest => ({
    layer: 'user',
    revision,
    edits: [
      {
        op: 'set',
        path: ['llm', 'connections', 'claude'],
        value: value as ConnectionConfig,
      },
    ],
  })
  for (const value of [
    { provider: 'claude-agent', claude_profile: 'path' },
    { provider: 'chatgpt', claude_profile: 'local' },
    { provider: 'anthropic', claude_profile: 'local' },
  ])
    await expect(api.apply(request(value))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  const local = { provider: 'claude-agent', claude_profile: 'local' } as const
  const update = request(local)
  await api.apply({
    ...update,
    edits: [
      ...update.edits,
      {
        op: 'set',
        path: ['llm', 'connections', 'legacy'],
        value: { provider: 'claude-agent' },
      },
    ],
  } as SettingsRequest)
  const saved = await api.get('user')
  if (saved.layer !== 'user') throw new Error('Expected user settings')
  expect(saved.connections).toEqual({
    claude: local,
    legacy: { provider: 'claude-agent' },
  })
})

test.skipIf(process.platform !== 'linux')(
  'subscription attempts reject malformed or unauthorized socket requests before starting a worker',
  async () => {
    const t = await setup('/bin/echo hello')
    try {
      const id = 'missing'
      const attemptId = crypto.randomUUID()
      const manager = t.c.connections
      const observer = t.observer.connections
      const request = {
        connectionId: id,
        method: 'chatgpt',
        variant: 'chatgpt-headless',
      } as const
      for (const action of [
        () => observer.authenticate(request),
        () => observer.reconnect(id, attemptId),
        () => observer.cancelAuthentication(id, attemptId),
      ])
        await expect(action()).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
        })
      for (const action of [
        () => manager.reconnect(id, ''),
        () => manager.cancelAuthentication(id, 'not-an-attempt'),
        () =>
          manager.authenticate({
            ...request,
            variant: 'local',
          } as unknown as typeof request),
      ])
        await expect(action()).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        })
      for (const action of [
        () => manager.authenticate(request),
        () =>
          manager.authenticate({
            connectionId: id,
            method: 'claude',
            variant: 'local',
          }),
        () => manager.reconnect(id, attemptId),
        () => manager.cancelAuthentication(id, attemptId),
      ])
        await expect(action()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      await t.close()
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'manager socket keeps omitted variants wire-compatible without dropping the explicit attempt on reuse',
  async () => {
    const attemptId = crypto.randomUUID()
    const signIn = {
      url: 'https://auth.openai.com/example?state=fixture',
      instructions: 'Use your browser.',
    }
    const factory = subscriptions.subscriptionSessions
    const worker = spyOn(
      subscriptions,
      'subscriptionSessions',
    ).mockImplementation((...args) => ({
      ...factory(...args),
      async begin(info, _config, login) {
        expect(login).toBe(true)
        return {
          ...info,
          status: 'connecting',
          attemptId,
          ...(info.method === 'chatgpt' ? { signIn } : {}),
        }
      },
    }))
    try {
      const t = await setup('/bin/echo hello')
      try {
        await t.c.settings.apply({
          layer: 'user',
          revision: (await t.c.settings.get('user')).revision,
          edits: [
            {
              op: 'set',
              path: ['llm', 'connections', 'chat'],
              value: { provider: 'chatgpt' },
            },
            {
              op: 'set',
              path: ['llm', 'connections', 'claude'],
              value: { provider: 'claude-agent' },
            },
          ],
        })
        for (const request of [
          {
            connectionId: 'chat',
            method: 'chatgpt',
            variant: 'chatgpt-token-sharing',
          },
          { connectionId: 'claude', method: 'claude', variant: 'isolated' },
        ] as const) {
          const { connectionId, method } = request
          const legacy = {
            id: connectionId,
            provider: method === 'chatgpt' ? 'chatgpt' : 'claude-agent',
            method,
            status: 'connecting',
            ...(method === 'chatgpt' ? { signIn } : {}),
          } as const
          const authenticate = t.c.connections.authenticate
          const legacyRequest = { connectionId, method }
          expect(await authenticate(legacyRequest)).toEqual(legacy)
          expect(await authenticate(request)).toEqual({ ...legacy, attemptId })
          expect(await authenticate(legacyRequest)).toEqual(legacy)
        }
      } finally {
        await t.close()
      }
    } finally {
      worker.mockRestore()
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'the manager socket preserves an exact private device attempt and refuses mismatched replies',
  async () => {
    const attemptId = crypto.randomUUID()
    const connectionId = 'private'
    const request = {
      connectionId,
      method: 'chatgpt',
      variant: 'chatgpt-headless',
    } as const
    const pending = {
      id: connectionId,
      provider: 'chatgpt',
      method: 'chatgpt',
      status: 'connecting',
      attemptId,
    } as const
    const signIn = {
      url: 'https://auth.openai.com/codex/device',
      instructions: 'Enter code: TEST-ONLY',
    }
    const calls: unknown[] = []
    const mock = spyOn(accounts, 'connections').mockImplementation(() => ({
      list: async () => [],
      listModels: async () => [],
      cachedModels: async () => [],
      reasoningVariants: async () => [],
      withdrawReasoning() {},
      close: async () => {},
      authenticate: async (input) => {
        calls.push(input)
        return pending
      },
      reconnect: async (id, attempt) => {
        calls.push([id, attempt])
        return { ...pending, signIn }
      },
      cancelAuthentication: async (id, attempt) => {
        calls.push([id, attempt])
      },
    }))
    try {
      const t = await setup('/bin/echo hello')
      try {
        const client = t.c.connections
        expect(await client.authenticate(request)).toEqual(pending)
        expect(await client.reconnect(connectionId, attemptId)).toEqual({
          ...pending,
          signIn,
        })
        const other = crypto.randomUUID()
        await expect(
          client.reconnect(connectionId, other),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        await client.cancelAuthentication(connectionId, attemptId)
        expect(calls).toEqual([
          request,
          [connectionId, attemptId],
          [connectionId, other],
          [connectionId, attemptId],
        ])
      } finally {
        await t.close()
      }
    } finally {
      mock.mockRestore()
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'connection catalog requests over the project socket are independent and cancellable',
  async () => {
    const previous = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = home
    const calls = new Map<
      string,
      {
        started: PromiseWithResolvers<AbortSignal | undefined>
        cancelled: PromiseWithResolvers<void>
      }
    >()
    for (const route of ['list', 'slow', 'detached'])
      calls.set(route, {
        started: Promise.withResolvers(),
        cancelled: Promise.withResolvers(),
      })
    const stop = new AbortController()
    const waitForAbort = async (route: string, options?: RequestOptions) => {
      const call = calls.get(route)
      if (!call) throw Error('Unexpected catalog request')
      call.started.resolve(options?.signal)
      const signal = AbortSignal.any([
        stop.signal,
        ...(options?.signal ? [options.signal] : []),
      ])
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      if (options?.signal?.aborted) call.cancelled.resolve()
      signal.throwIfAborted()
    }
    function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(message)), 2000)
        promise.then(resolve, reject).finally(() => clearTimeout(deadline))
      })
    }
    const unexpected = async () => {
      throw new Error('Unexpected account mutation')
    }
    const mock = spyOn(accounts, 'connections').mockImplementation(() => ({
      list: async (options) => {
        if (options) await waitForAbort('list', options)
        return []
      },
      listModels: async (id, options) => {
        if (id === 'fast') return ['fast/model']
        await waitForAbort(id, options)
        return []
      },
      cachedModels: async () => ['fast/cached'],
      reasoningVariants: async () => [],
      withdrawReasoning() {},
      close: async () => {},
      authenticate: unexpected,
      reconnect: unexpected,
      cancelAuthentication: unexpected,
    }))
    try {
      const socket = join(dir, 's')
      const project = await initializeProject(root)
      const server = serveProject(socket, project, state, () => {}, 15000)
      try {
        const client = await connectProject(socket)
        try {
          for (const [route, call] of calls) {
            const controller = new AbortController()
            const options = { signal: controller.signal }
            const response =
              route === 'list'
                ? client.connections.list(options)
                : client.connections.listModels(route, options)
            const settled = response.then(
              () => null,
              (error: unknown) => error,
            )
            try {
              const signal = await bounded(
                call.started.promise,
                `${route} did not reach accounts`,
              )
              expect(signal?.aborted).toBe(false)
              if (route === 'slow') {
                expect(
                  await bounded(
                    client.connections.listModels('fast'),
                    'Fast catalog was blocked by a pending slow catalog',
                  ),
                ).toEqual(['fast/model'])
                expect(
                  await bounded(
                    client.assistant.cachedModels('fast'),
                    'Cached catalog was blocked by a pending slow catalog',
                  ),
                ).toEqual(['fast/cached'])
                const { id } = await bounded(
                  client.assistant.setModel('fast/model'),
                  'Model selection was blocked by a pending slow catalog',
                )
                expect(
                  await bounded(
                    client.assistant.getReasoning(id),
                    'Reasoning read was blocked by a pending slow catalog',
                  ),
                ).toMatchObject({ model: 'fast/model', variant: null })
              }
              if (route === 'detached') {
                const peerClose = client.close()
                await bounded(
                  call.cancelled.promise,
                  'Client close did not cancel catalog',
                )
                await bounded(peerClose, 'Client close stalled')
              } else {
                controller.abort()
                expect(
                  await bounded(settled, `${route} client abort stalled`),
                ).toMatchObject({ name: 'AbortError' })
                await bounded(
                  call.cancelled.promise,
                  `${route} server did not abort`,
                )
              }
            } finally {
              controller.abort()
            }
          }
        } finally {
          stop.abort()
          await client.close()
        }
      } finally {
        stop.abort()
        await server.stop(true)
      }
    } finally {
      mock.mockRestore()
      restoreUserHome(previous)
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'STEP selection catalog waits do not serialize reads or allow stale and detached writes',
  async () => {
    const gates = ['stale', 'replaced', 'detached'].map((id) => ({
      id,
      entered: Promise.withResolvers<AbortSignal | undefined>(),
      release: Promise.withResolvers<void>(),
      delivered: Promise.withResolvers<void>(),
    }))
    const [stale, replaced, detached] = gates
    if (!stale || !replaced || !detached) throw Error('Missing catalog gate.')
    const unexpected = async () => {
      throw Error('Unexpected account mutation.')
    }
    const mock = spyOn(accounts, 'connections').mockImplementation(() => ({
      list: async () => [],
      listModels: async (id) => [`${id}/model`],
      cachedModels: async () => [],
      reasoningVariants: async (model, options) => {
        const gate = gates.find(({ id }) => model === `${id}/model`)
        if (gate) {
          gate.entered.resolve(options?.signal)
          // Deliberately ignore cancellation so the operation must reauthorize
          // after the catalog resolves, even if the provider did not stop.
          await gate.release.promise
          gate.delivered.resolve()
        }
        return ['high']
      },
      withdrawReasoning() {},
      close: async () => {},
      authenticate: unexpected,
      reconnect: unexpected,
      cancelAuthentication: unexpected,
    }))
    const started = Promise.withResolvers<void>()
    let t: Awaited<ReturnType<typeof setup>> | undefined
    try {
      t = await setup(
        '/bin/true',
        '',
        `---
schema_version: 1
version: "1.0.0"
description: Delay the STEP model catalog
gate: manual
model: original/model
outputs:
  report: {paths: [report.md]}
tasks:
  - draft: {type: llm, output_format: markdown, write: [{report: {from: response}}]}
---
<!-- draft -->
Write a report.
<!-- /draft -->
`,
        true,
        '',
        async ({ signal }) => {
          started.resolve()
          return new Promise((_, reject) => {
            const stop = () => reject(new ModelFailure('interrupted'))
            if (signal.aborted) stop()
            else signal.addEventListener('abort', stop, { once: true })
          })
        },
      )
      const { c, observer, state } = t
      const executionId = await t.start()
      await started.promise
      await c.execution.pause(executionId)
      const target = { executionId, stepId: 'chip.chip' } as const
      const tool = { executionId, stepId: 'chip.verify' } as const
      const choice = { model: 'fast/model', variant: null }
      expect(await c.execution.getStepModel(tool)).toMatchObject({
        editable: false,
      })
      await expect(
        c.execution.setStepModel({
          ...tool,
          selection: choice,
          expected: null,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      const extra = {
        ...target,
        selection: choice,
        expected: null,
        extra: true,
      }
      const nestedExtra = {
        ...target,
        selection: { ...choice, extra: true },
        expected: null,
      }
      for (const request of [
        extra,
        nestedExtra,
        { ...extra, extra: undefined, stepId: 'chip. ' } as const,
        {
          ...target,
          selection: { ...choice, model: 'fast/unknown' },
          expected: null,
        },
      ]) {
        await expect(c.execution.setStepModel(request)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        })
      }
      await expect(
        c.execution.getStepModel({
          ...target,
          stepId: 'chip.missing',
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })

      const pending = (id: string, ref = target) =>
        c.execution
          .setStepModel({
            ...ref,
            selection: { model: `${id}/model`, variant: 'high' },
            expected: null,
          })
          .then(
            () => null,
            (error: unknown) => error,
          )
      const staleResult = pending(stale.id)
      await stale.entered.promise
      expect(await observer.execution.getStepModel(target)).toMatchObject({
        selection: null,
        editable: false,
      })
      expect((await observer.getSnapshot()).execution?.execution.status).toBe(
        'paused',
      )
      await c.execution.setStepModel({
        ...target,
        selection: choice,
        expected: null,
      })
      stale.release.resolve()
      expect(await staleResult).toMatchObject({ code: 'CONFLICT' })
      expect(state.models.stepSelection(executionId, target.stepId)).toEqual(
        choice,
      )
      await c.execution.setStepModel({
        ...target,
        selection: null,
        expected: choice,
      })

      const replacedResult = pending(replaced.id)
      await replaced.entered.promise
      const replacement = await t.start()
      expect(replacement).not.toBe(executionId)
      replaced.release.resolve()
      expect(await replacedResult).toMatchObject({ code: 'CONFLICT' })
      expect(await c.execution.getStepModel(target)).toMatchObject({
        selection: null,
        editable: false,
      })
      await c.execution.pause(replacement)

      const latest = { ...target, executionId: replacement }
      const detachedResult = pending(detached.id, latest)
      const signal = await detached.entered.promise
      expect(signal?.aborted).toBe(false)
      await c.close()
      await until(() => signal?.aborted === true)
      detached.release.resolve()
      await detached.delivered.promise
      expect(await detachedResult).not.toBeNull()
      expect(await observer.execution.getStepModel(latest)).toMatchObject({
        selection: null,
        editable: false,
      })
      expect(state.models.stepSelection(replacement, target.stepId)).toBeNull()
    } finally {
      for (const gate of gates) gate.release.resolve()
      try {
        await t?.close()
      } finally {
        mock.mockRestore()
      }
    }
  },
  30000,
)

test('only user connections persist and unknown connection properties are filtered', async () => {
  const request: SettingsRequest = {
    layer: 'user',
    revision: (await api.get('user')).revision,
    edits: [
      {
        op: 'set',
        path: ['llm', 'connections', 'team.dev'],
        value: {
          provider: 'openai',
          ...{ unsupported: 'ignored' },
          models: { 'org/model': { json: true } },
        },
      },
    ],
  }
  const invalid = {
    provider: 'chatgpt' as const,
    base_url: 'https://example.invalid',
  }
  await expect(
    api.apply({
      ...request,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'team.dev'],
          value: invalid,
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  const result = await api.apply(request)
  expect(result.settings).toMatchObject({
    connections: {
      'team.dev': {
        provider: 'openai',
        models: { 'org/model': { json: true } },
      },
    },
  })
  expect(readFileSync(user, 'utf8')).not.toContain('ignored')
  await expect(
    api.apply({
      ...request,
      layer: 'project',
      revision: result.settings.revision,
    } as SettingsRequest),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
})
