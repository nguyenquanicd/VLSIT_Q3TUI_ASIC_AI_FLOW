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
import type {
  ConnectionConfig,
  SettingPath,
  SettingsApi,
  SettingsRequest,
  SettingsView,
} from '../../src/api/settings'
import { connectProject } from '../../src/api/transport/project-client'
import { createOperations } from '../../src/server/application/operations'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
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
          await save(['execution', 'max_parallel_worktrees'], 1)
          await until(() => areas.has('settings') && areas.has('execution'))
          expect(execution().status).toBe('stale')
          expect(execution().reason).toContain(
            'execution.max_parallel_worktrees',
          )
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
