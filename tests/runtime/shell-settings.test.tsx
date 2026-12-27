import { afterEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { act } from 'react'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import type { ConnectionInfo } from '../../src/api/settings'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { projectRoutes } from '../../src/tui/start'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openTestProject } from '../fixtures/project'
import {
  fixtureApiKeyProvider,
  fixtureModelCatalog,
  openSettingsProject,
} from '../fixtures/settings'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('Settings edits one layer at a time and limits connections to User', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()

    await s.waitFor('Overridden by This session')
    await s.click('  4  ', 2)
    expect(s.screen()).toContain(
      'How many worktrees can run at once in this project.',
    )
    expect(s.screen()).toContain('Overridden by This session')
    await s.click('Use inherited value')
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    expect(s.screen()).toContain('User / Execution')
    await s.click('View')
    await s.click('Assistant')
    expect(s.screen()).toContain('User *')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).toBeUndefined()
    await s.click('Connections')
    act(() => s.ui.mockInput.pressArrow('down'))
    await s.frame()
    await s.click('New connection')
    await s.click('API key')
    await s.key('x')
    expect(s.screen()).toContain('\u2022')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('Command')
  } finally {
    await s.close()
  }
})

test('Settings refreshes all layers after removing an override without resaving or losing drafts', async () => {
  await using project = await openSettingsProject()
  const client = project.client
  const path = ['execution', 'max_parallel_worktrees'] as const
  for (const [layer, value] of [
    ['user', 2],
    ['project', 1],
    ['session', 4],
  ] as const) {
    await client.settings.apply({
      layer,
      revision: (await client.settings.get(layer)).revision,
      edits: [{ op: 'set', path: [...path], value }],
    })
  }
  const oldProject = await client.settings.get('project')
  const get = client.settings.get
  const apply = client.settings.apply
  const hold = Promise.withResolvers<typeof oldProject>()
  const mixed = Promise.withResolvers<typeof oldProject>()
  const heldRead = Promise.withResolvers<void>()
  const mixedRead = Promise.withResolvers<void>()
  const freshRead = Promise.withResolvers<void>()
  const requests: Parameters<typeof apply>[0][] = []
  let phase: 'initial' | 'held' | 'mixed' | 'fresh' = 'initial'
  let forwardEvents = true
  const uiClient: ProjectClient = {
    ...client,
    subscribe(listener) {
      return client.subscribe((event) => {
        if (forwardEvents) listener(event)
      })
    },
    settings: {
      ...client.settings,
      async apply(request) {
        requests.push(request)
        // This fixture drives post-commit reads through the ACK and Retry only.
        forwardEvents = false
        phase = 'held'
        return apply(request)
      },
      async get(layer, options) {
        if (layer === 'project') {
          if (phase === 'held') {
            heldRead.resolve()
            return hold.promise
          }
          if (phase === 'mixed') {
            mixedRead.resolve()
            return mixed.promise
          }
          if (phase === 'fresh') freshRead.resolve()
        }
        return get(layer, options)
      },
    },
  }
  const s = await renderShell(projectManifest(uiClient), 135, 42)
  async function chooseLayer(name: string, expanded = false) {
    const root = `${expanded ? cod.chevron_down : cod.chevron_right} ${name}${expanded ? ' *' : ''}`
    await s.waitFor(root)
    if (!expanded) await s.click(root)
    const row = s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes(`${cod.chevron_down} ${name}`))
    expect(row, s.screen()).toBeGreaterThanOrEqual(0)
    await s.click(`${cod.play} Execution`, 1, row + 1)
    await s.waitFor(`${name} / Execution`)
  }
  async function replace(value: string, next: string) {
    await s.click(`  ${value}  `, 2)
    await s.key('HOME')
    await s.key('DELETE')
    await s.key(next)
  }
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.waitFor('Overridden by This session · 4')
    await replace('2', '7')
    await s.waitFor('User *')
    await chooseLayer('Project')
    await replace('1', '3')
    await s.waitFor('Project *')
    await chooseLayer('This session')
    await s.click('Use inherited value')
    await s.click('Apply')
    await heldRead.promise
    await s.waitFor('Loading settings...')
    expect(s.screen()).not.toContain('Overridden by This session')
    expect(requests).toEqual([
      {
        layer: 'session',
        revision: oldProject.revision,
        edits: [{ op: 'remove', path: [...path] }],
      },
    ])

    // The operation committed; failed or mixed reads must not resubmit it.
    await act(async () => hold.reject(Error('Failed to read the saved views')))
    await s.waitFor('Unable to load settings. Retry.')
    phase = 'mixed'
    await s.click('Retry ')
    await mixedRead.promise
    await s.waitFor('Unable to load settings. Retry.', false)
    await act(async () => mixed.resolve(oldProject))
    await s.waitFor('Unable to load settings. Retry.')
    expect(s.screen()).not.toContain('Overridden by This session')
    phase = 'fresh'
    await s.click('Retry ')
    await freshRead.promise
    await s.waitFor('Inherited from Project')
    expect(requests).toHaveLength(1)

    await chooseLayer('User', true)
    await s.waitFor('Overridden by Project · 1')
    expect(s.screen()).toContain('  7  ')
    await s.click('Discard')
    expect(s.screen()).toContain('  2  ')
    await chooseLayer('Project', true)
    expect(s.screen()).toContain('  3  ')
    expect(s.screen()).not.toContain('Overridden by This session')
    await s.click('Discard')
    expect(s.screen()).toContain('  1  ')
    const views = await Promise.all([
      get('user'),
      get('project'),
      get('session'),
    ])
    expect(new Set(views.map(({ revision }) => revision)).size).toBe(1)
    expect(
      views.map(
        (view) => view.fields.find((field) => field.path[1] === path[1])?.value,
      ),
    ).toEqual([2, 1, undefined])
    expect(requests).toHaveLength(1)
  } finally {
    hold.resolve(oldProject)
    mixed.resolve(oldProject)
    await s.close()
  }
})

for (const siblingDraft of [false, true]) {
  test(`Settings recovers after external file restoration ${siblingDraft ? 'with' : 'without'} another layer draft`, async () => {
    await using project = await openSettingsProject()
    const client = project.client
    const path = ['execution', 'max_parallel_worktrees'] as const
    for (const [layer, value] of [
      ['user', 2],
      ['project', 1],
    ] as const) {
      await client.settings.apply({
        layer,
        revision: (await client.settings.get(layer)).revision,
        edits: [{ op: 'set', path: [...path], value }],
      })
    }
    const configPath = join(project.root, '.q3studio', 'config.yaml')
    const originalBytes = await Bun.file(configPath).bytes()
    const original = await client.settings.get('project')
    const get = client.settings.get
    const apply = client.settings.apply
    const writes: Parameters<typeof apply>[0][] = []
    let failReads = false
    const uiClient: ProjectClient = {
      ...client,
      settings: {
        ...client.settings,
        async apply(request) {
          writes.push(request)
          const saved = await apply(request)
          failReads = true
          return saved
        },
        async get(layer, options) {
          if (failReads && layer === 'project')
            throw Error('Unable to refresh after Apply')
          return get(layer, options)
        },
      },
    }
    const s = await renderShell(projectManifest(uiClient), 135, 42)
    async function replace(value: string, next: string) {
      await s.click(`  ${value}  `, 2)
      await s.key('HOME')
      await s.key('DELETE')
      await s.key(next)
    }
    try {
      await s.click('Edit')
      await s.click('Settings')
      await s.waitFor('Overridden by Project · 1')
      if (siblingDraft) {
        await replace('2', '7')
        await s.waitFor('User *')
      }
      await s.click(`${cod.chevron_right} Project`)
      await s.key('ARROW_RIGHT')
      await s.waitFor('Project / Execution')
      await replace('1', '3')
      await s.click('Apply')
      await s.waitFor('Unable to load settings. Retry.')
      expect((await get('project')).revision).not.toBe(original.revision)
      await Bun.write(configPath, originalBytes)
      expect((await get('project')).revision).toBe(original.revision)
      failReads = false
      await s.click('Retry ')
      if (siblingDraft) {
        await s.waitFor('Settings changed. Reload discards all drafts.')
        expect(s.screen()).toContain('User *')
        await s.click('Reload all')
      }
      await s.waitFor('Loading settings...', false)
      await s.waitFor('  1  ')
      expect(s.screen()).not.toContain('Settings changed.')
      expect(s.screen()).not.toContain('User *')
      expect(s.screen()).not.toContain('Unable to load settings.')
      expect(writes).toEqual([
        {
          layer: 'project',
          revision: original.revision,
          edits: [{ op: 'set', path: [...path], value: 3 }],
        },
      ])
      expect((await get('project')).revision).toBe(original.revision)
    } finally {
      await s.close()
    }
  })
}

test('Settings keeps ticket descriptions and budget errors visible across focus changes', async () => {
  const s = await renderShell(routeManifest, 135, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tickets')
    await s.waitFor('  6  ')
    await s.click('  6  ', 2)
    expect(s.screen()).toContain('Limit automated discussion turns per ticket.')
    expect(s.screen()).toContain('Inherited from Defaults')
    await s.click('Models')
    await s.click('Unset', 1, 10)
    await s.key('1')
    expect(s.screen()).toContain('Amount *')
    await s.click('Apply')
    await s.waitFor('Set both amount and currency')
    function expectBudgetError() {
      const body = s.screen().split('\n').slice(0, -5).join('\n')
      expect(body).toContain('Currency (e.g. USD)')
      expect(body).toContain('Set both amount and currency')
    }
    expectBudgetError()
    await s.key('TAB')
    expectBudgetError()
  } finally {
    await s.close()
  }
})

test('Compact Settings validates edits and keeps the saved values on error', async () => {
  await using project = await openTestProject()
  const c = project.client
  const s = await renderShell(projectRoutes(c), 65, 24)
  const scopes = ['user', 'project', 'session'] as const
  const field = 'Maximum parallel worktrees'
  const saved = () => Promise.all(scopes.map((scope) => c.settings.get(scope)))
  const parallel = (view: Awaited<ReturnType<typeof c.settings.get>>) =>
    view.fields.find(
      ({ path }) =>
        path[0] === 'execution' && path[1] === 'max_parallel_worktrees',
    )
  let selected = 'User'
  async function chooseLayer(name: string) {
    if (selected !== name) {
      await s.click(`${cod.chevron_down} ${selected}`)
      await s.click(`${cod.chevron_right} ${name}`)
      const row = s
        .screen()
        .split('\n')
        .findIndex((line) => line.includes(`${cod.chevron_down} ${name}`))
      if (row < 0) throw Error(`Missing expanded ${name} settings`)
      await s.click(`${cod.play} Execution`, 1, row + 1)
      selected = name
    }
    await s.waitFor(`${name} / Execution`)
    await s.waitFor(field)
  }
  const fieldRow = () =>
    s
      .screen()
      .split('\n')
      .findIndex((line) => line.includes(field))
  async function edit(value: number, next: string) {
    const row = fieldRow()
    if (row < 0) throw Error('Missing parallel-worktree field')
    await s.click(`  ${value}  `, 2, row + 1)
    await s.key('HOME')
    await s.key('DELETE')
    await s.key(next)
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(next)
  }
  const expectLayers = async (
    values: (number | undefined)[],
    source: 'project' | 'session',
    value: number,
  ) => {
    const fields = (await saved()).map(parallel)
    expect(fields.map((entry) => entry?.value)).toEqual(values)
    expect(fields.map((entry) => entry?.effective)).toEqual(
      scopes.map(() => ({ source, value })),
    )
  }
  try {
    await s.click('Edit')
    await s.click('Settings')

    for (const [name, scope, inherited, value] of [
      ['User', 'user', 2, 2],
      ['Project', 'project', 2, 1],
      ['This session', 'session', 1, 4],
    ] as const) {
      await chooseLayer(name)
      await edit(inherited, String(value))
      await s.waitFor(`${field} *`)
      await s.click('Apply')
      await s.waitFor(`${field} *`, false)
      await s.waitFor(field)
      expect(parallel(await c.settings.get(scope))?.value).toBe(value)
    }
    await expectLayers([2, 1, 4], 'session', 4)
    for (const [name, value] of [
      ['User', 2],
      ['Project', 1],
    ] as const) {
      await chooseLayer(name)
      await s.waitFor('Overridden by This session · 4')
      await s.waitFor(`  ${value}  `)
    }
    await chooseLayer('This session')
    const beforeInvalid = await saved()
    await edit(4, '0')
    await s.click('Apply')
    await s.waitFor('must be >= 1')
    expect(s.screen()).toContain(`${field} *`)
    expect(await saved()).toEqual(beforeInvalid)
    await s.click('Discard')
    await s.waitFor('must be >= 1', false)
    await s.waitFor('  4  ')

    const row = fieldRow()
    if (row < 0) throw Error('Missing session override control')
    await s.click('Use inherited value', 1, row)
    await s.click('Apply')
    await s.waitFor('Inherited from Project')
    await s.waitFor(`${field} *`, false)
    await s.waitFor('  1  ')
    await expectLayers([2, 1, undefined], 'project', 1)
    await chooseLayer('User')
    await s.waitFor('Overridden by Project · 1')
    await s.waitFor('  2  ')
    await chooseLayer('Project')
    await s.waitFor('  1  ')
    expect(s.screen()).not.toContain('Overridden by This session')
    await chooseLayer('This session')
    await s.click('Models')
    await s.waitFor('Default model')
  } finally {
    await s.close()
  }
}, 15000)
test('Settings protects a draft when another project updates User', async () => {
  await using project = await openTestProject()
  await using sibling = await openTestProject({ home: project.home })
  const other = sibling.client
  const s = await renderShell(projectRoutes(project.client))
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await act(async () => {
      await other.settings.apply({
        layer: 'user',
        revision: (await other.settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 7,
          },
        ],
      })
    })
    await s.waitFor('Settings changed')
    await s.click('Reload all')
    await s.waitFor('Use inherited value')
    expect(s.screen()).not.toContain('Settings changed')
    expect(s.screen()).toContain('Use inherited value')
  } finally {
    await s.close()
  }
})

test('Settings creates a connection, assigns its model and configures a tool', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  c.connections.authenticate = fixtureApiKeyProvider(c)
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('a')
    expect(s.screen()).not.toContain('Apply')
    expect(s.screen()).not.toContain('Model options')
    expect((await c.connections.list()).some((item) => item.id === 'a')).toBe(
      false,
    )
    await s.click('API key')
    await s.key('z')
    await s.key('RETURN')
    await s.waitFor('API key saved')
    expect(
      (await c.connections.list()).find((item) => item.id === 'a')?.status,
    ).toBe('connected')
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.click('demo/uart')
    for (const k of ['a', '/', 'm']) await s.key(k)
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('a/m')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Unset')
    await s.key('t')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[2] === 'cmd')
        ?.value,
    ).toBe('t')
  } finally {
    await s.close()
  }
})

test('Settings Assistant uses the selected scope and preserves pending edits', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 100, 30)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('This session')
    await s.click('Tickets')
    await s.click('  6  ', 2)
    await s.key('9')
    await s.click('Settings   Assistant', 13)
    expect(s.screen()).toContain('Ask Assistant')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    expect(context).toEqual({
      workbench: 'settings',
      layer: 'session',
      setting: 'tickets',
    })
    await s.click('Settings   Assistant')
    expect(s.screen()).toContain('This session *')
    expect(s.screen()).toContain('Discussion turns *')
    expect(s.screen()).toContain('This session / Tickets')
    await s.click('View')
    // The settings tree also has an Assistant row, above the menu item.
    await s.click(' Assistant', 2, 12)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Subscription login retrieves a delayed private link, cancels and confirms removal without applying a settings draft', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('b')
    await s.click('OpenAI')
    await s.click('ChatGPT')
    expect(s.screen()).not.toContain('API key')
    const list = c.connections.list
    let waiting = false
    c.connections.list = async () =>
      (await list()).map((c) =>
        waiting && c.id === 'b' ? { ...c, status: 'connecting' as const } : c,
      )
    c.connections.authenticate = async (req) => {
      expect(req.method).toBe('chatgpt')
      waiting = true
      const info = (await c.connections.list()).find(
        (c) => c.id === req.connectionId,
      )
      if (!info) throw Error('Missing saved connection')
      return info
    }
    c.connections.cancelAuthentication = async (id) => {
      expect(id).toBe('b')
      waiting = false
    }
    c.connections.reconnect = async (id) => {
      const info = (await c.connections.list()).find((item) => item.id === id)
      if (!info) throw Error('Missing saved connection')
      return {
        ...info,
        signIn: {
          url: 'https://auth.openai.com/example',
          instructions: 'Continue in browser',
        },
      }
    }
    await s.click('Sign in')
    await act(async () => {
      await Bun.sleep(550)
    })
    await s.frame()
    expect(s.screen()).toContain('Continue in browser')
    expect(s.screen()).toContain('https://auth.openai.com/example')
    await s.click('Cancel sign-in')
    await s.frame()
    expect(s.screen()).not.toContain('https://auth.openai.com/example')
    expect(
      (await c.connections.list()).find((item) => item.id === 'b')?.status,
    ).not.toBe('connecting')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete connection "b"?')
    expect(s.screen()).toContain('Settings › Delete connection')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete connection "b"?')
    await s.key('RETURN')
    expect(s.screen()).toContain('Delete connection "b"?')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Settings › Delete connection')
    await s.key('RETURN')
    await s.click('Cancel')
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      true,
    )
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Delete connection "b"?', false)
    expect((await c.connections.list()).some((item) => item.id === 'b')).toBe(
      false,
    )
    expect(s.screen()).not.toContain('Settings changed')
    await s.click('Execution')
    expect(s.screen()).toContain('Maximum parallel worktrees *')
    expect(
      (await c.settings.get('user')).fields.find(
        (f) => f.path[1] === 'max_parallel_worktrees',
      )?.value,
    ).not.toBe(3)
  } finally {
    await s.close()
  }
})

test('Failed connection authentication leaves a retryable record and no visible key', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const auth = fixtureApiKeyProvider(c)
  const s = await renderShell(projectManifest(c), 85, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.click('New connection')
    await s.click('Connection ID')
    await s.key('x')
    c.connections.authenticate = async () => {
      throw Error('private failure details')
    }
    await s.click('API key')
    for (const ch of 'xyz') await s.key(ch)
    await s.key('RETURN')
    await s.waitFor('Connection saved.')
    expect(s.screen()).not.toContain('private failure details')
    expect(s.screen()).not.toContain('xyz')
    expect((await c.connections.list()).find((i) => i.id === 'x')?.status).toBe(
      'unauthenticated',
    )
    c.connections.authenticate = auth
    await s.click('API key')
    await s.key('y')
    await s.key('RETURN')
    await s.waitFor('API key saved')
  } finally {
    await s.close()
  }
})

for (const result of ['models', 'empty', 'failed', 'late'] as const) {
  test(`Settings refreshes saved ChatGPT status after ${result} discovery`, async () => {
    await using project = await openSettingsProject(true)
    const client = project.client
    const list = client.connections.list
    const catalog = fixtureModelCatalog(client)
    const release = Promise.withResolvers<void>()
    let lateSignal: AbortSignal | undefined
    let discoveries = 0
    client.connections.list = async (options) => {
      const stale = result === 'late' && discoveries > 0 && !lateSignal
      if (stale) lateSignal = options?.signal
      const status: ConnectionInfo['status'] =
        stale || (result === 'failed' && discoveries)
          ? 'unavailable'
          : discoveries
            ? 'connected'
            : 'unauthenticated'
      const snapshot = (await list()).map((item) =>
        item.id === 'personal' ? { ...item, status } : item,
      )
      // Resolve despite abort to exercise rejection of a late client reply.
      if (stale) await release.promise
      return snapshot
    }
    client.connections.listModels = async (id) => {
      if (id !== 'personal') throw Error('Unexpected model discovery target')
      discoveries++
      if (result === 'failed') throw Error('Private provider error')
      return result === 'empty' ? [] : catalog(id)
    }
    const authenticate = spyOn(
      client.connections,
      'authenticate',
    ).mockRejectedValue(Error('Unexpected authentication'))
    const reconnect = spyOn(client.connections, 'reconnect').mockRejectedValue(
      Error('Unexpected reconnect'),
    )
    const s = await renderShell(projectManifest(client), 110, 36)
    try {
      await s.click('Edit')
      await s.click('Settings')
      await s.click('Connections')
      expect(discoveries).toBe(0)
      await s.click('personal')
      if (result === 'late') {
        await s.waitFor('demo-chat')
        expect(lateSignal?.aborted).toBe(false)
        await s.click('Execution')
        expect(lateSignal?.aborted).toBe(true)
        await s.click('personal')
        await s.waitFor('Status      Connected')
        await act(async () => release.resolve())
        await s.frame()
      }
      await s.waitFor(
        result === 'failed'
          ? 'Status      Unavailable'
          : 'Status      Connected',
      )
      expect(discoveries).toBe(result === 'late' ? 2 : 1)
      expect(s.screen().includes('demo-chat')).toBe(
        result === 'models' || result === 'late',
      )
      expect(s.screen()).not.toContain('Private provider error')
      expect(authenticate).not.toHaveBeenCalled()
      expect(reconnect).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await s.close()
    }
  })
}

test('Models groups by connection and keeps the complete selected reference until Apply', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  c.connections.listModels = fixtureModelCatalog(c)
  const s = await renderShell(projectManifest(c), 110, 36)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Models')
    await s.frame()
    expect(s.screen()).not.toContain('vendor/demo')
    await s.click('Browse')
    await s.frame()
    expect(s.screen()).toContain('Search connections or models')
    expect(s.screen()).toContain('Settings \u203a Default model')
    for (const k of 'gateway') await s.key(k)
    await s.waitFor('vendor/demo')
    expect(s.screen()).not.toContain('demo-chat')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('gateway/vendor/demo')
    const model = async () =>
      (await c.settings.get('user')).fields.find((f) => f.path[0] === 'llm')
        ?.value
    expect(await model()).toBe('demo/uart')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(await model()).toBe('gateway/vendor/demo')
    await s.click('Browse')
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Search connections or models')
    await s.click('Browse')
    for (const k of 'chat') await s.key(k)
    await s.click('demo-chat')
    expect(s.screen()).toContain('personal/demo-chat')
    await s.click('Discard')
    expect(s.screen()).toContain('gateway/vendor/demo')
  } finally {
    await s.close()
  }
})
test('Models allows manual entry and retry after discovery fails', async () => {
  await using project = await openSettingsProject()
  const c = project.client
  const list = fixtureModelCatalog(c)
  let calls = 0
  c.connections.listModels = async () => {
    calls++
    throw Error('provider detail')
  }
  const s = await renderShell(projectManifest(c), 80, 26)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    expect(calls).toBe(0)
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Models')
    await s.frame()
    await s.waitFor('Could not load models from demo.')
    expect(s.screen()).not.toContain('provider detail')
    await s.click('demo/uart')
    await s.key('x')
    await s.click('Use inherited value')
    expect(s.screen()).not.toContain('Default model *')
    expect(s.screen()).toContain('Inherited from User')
    await s.click('demo/uart')
    for (const k of 'demo/other') await s.key(k)
    expect(s.screen()).toContain('demo/other')
    c.connections.listModels = list
    await s.click('Retry')
    await s.waitFor('Could not load', false)
    expect(s.screen()).toContain('demo/other')
    await s.click('Apply')
    await s.waitFor('Applied')
    expect(
      (await c.settings.get('project')).fields.find((f) => f.path[0] === 'llm')
        ?.value,
    ).toBe('demo/other')
    await s.click('Use inherited value')
    expect(s.screen()).toContain('Default model *')
    await s.click('Apply')
    await s.waitFor('Inherited from User')
  } finally {
    await s.close()
  }
})

test('Gateway setup rejects credentials in URLs and keeps nested model identifiers', async () => {
  await using project = await openTestProject()
  const { client } = project
  const request = (base_url: string) => ({
    layer: 'user' as const,
    revision: '',
    edits: [
      {
        op: 'set' as const,
        path: ['llm', 'connections', 'gateway'] as [
          'llm',
          'connections',
          string,
        ],
        value: {
          provider: 'openai-compatible' as const,
          base_url,
          models: { 'vendor/model': {} },
        },
      },
    ],
  })
  const revision = (await client.settings.get('user')).revision
  const invalid = await client.settings.validate({
    ...request('https://name:private-value@example.invalid'),
    revision,
  })
  expect(invalid.diagnostics.some((issue) => issue.severity === 'error')).toBe(
    true,
  )
  expect(JSON.stringify(invalid.diagnostics)).not.toContain('private-value')
  await client.settings.apply({
    ...request('https://example.invalid/v1'),
    revision,
  })
  const s = await renderShell(projectManifest(client), 120, 38)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Connections')
    await s.waitFor('gateway')
    await s.click('gateway')
    await s.waitFor('https://example.invalid/v1')
    await s.click('Advanced')
    await s.waitFor('vendor/model')
    expect(s.screen()).toContain('vendor/model')
    expect(s.screen()).toContain('API key')
    expect(s.screen()).not.toContain('Authentication is unavailable')
  } finally {
    await s.close()
  }
})
