import { afterEach, beforeEach, expect, test } from 'bun:test'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientEvent } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { launcher, projectEndpoint } from '../../src/cli/launcher'
import { serveProject } from '../../src/server/ipc/server'
import { serverMain } from '../../src/server/main'
import { ProjectState } from '../../src/server/persistence/project-state'
import { restoreUserHome } from '../fixtures/home'
import { openTestProject } from '../fixtures/project'

let home: string
let previous: string | undefined
beforeEach(async () => {
  previous = process.env.Q3STUDIO_HOME
  home = await mkdtemp(join(tmpdir(), 'q3-server-home-'))
  process.env.Q3STUDIO_HOME = home
})
afterEach(async () => {
  restoreUserHome(previous)
  await rm(home, { recursive: true, force: true })
})
const linux = test.skipIf(process.platform !== 'linux')

linux('composes Linux daemon STEP web transport without egress', async () => {
  await mkdir(join(home, 'project', '.q3studio'), { recursive: true })
  // Keep module replacements out of the rest of the server suite. Intercept
  // the serve boundary to observe composition without binding a socket.
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--no-install',
      '-e',
      `
        import assert from 'node:assert/strict'
        import { mock } from 'bun:test'
        import { realpath } from 'node:fs/promises'
        import * as dns from 'node:dns/promises'
        import * as https from 'node:https'

        const root = await realpath('project')
        const socket = root + '/daemon.sock'
        const lookup = mock(() => { throw Error('Unexpected startup DNS.') })
        const request = mock(() => { throw Error('Unexpected startup HTTPS.') })
        const guardedDns = { ...dns, lookup }
        const guardedHttps = { ...https, request }
        const serveProject = mock((_socket, _project, state) => {
          state.close()
        })
        mock.module('node:dns/promises', () => guardedDns)
        mock.module('node:https', () => guardedHttps)
        mock.module(process.env.Q3_TEST_LAUNCHER, () => ({
          projectEndpoint: async () => ({ socket }),
        }))
        mock.module(process.env.Q3_TEST_IPC, () => ({ serveProject }))

        const { serverMain } = await import(process.env.Q3_TEST_MAIN)
        await serverMain(root)

        const { resolveHost } = await import(process.env.Q3_TEST_STEP_WEB)
        assert.equal(serveProject.mock.calls.length, 1)
        const [actualSocket, project, , , idleMs, send, agent, web] =
          serveProject.mock.calls[0]
        assert.equal(actualSocket, socket)
        assert.equal(project.path, root)
        assert.deepEqual([idleMs, send, agent], [undefined, undefined, undefined])
        assert.deepEqual(web, { resolve: resolveHost, send: request })
        assert.equal(lookup.mock.calls.length, 0)
        assert.equal(request.mock.calls.length, 0)
      `,
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        Q3STUDIO_HOME: home,
        Q3_TEST_LAUNCHER: import.meta.resolve('../../src/cli/launcher'),
        Q3_TEST_IPC: import.meta.resolve('../../src/server/ipc/server'),
        Q3_TEST_MAIN: import.meta.resolve('../../src/server/main'),
        Q3_TEST_STEP_WEB: import.meta.resolve(
          '../../src/server/runtime/models/step-web',
        ),
      },
      stderr: 'inherit',
      timeout: 4_000,
    },
  )
  expect(await child.exited).toBe(0)
})

async function waitFor(check: () => boolean) {
  for (let n = 0; n < 150; n++) {
    if (check()) return
    await Bun.sleep(30)
  }
  throw Error('Project event did not arrive.')
}

linux('validates optional workflow diagnostic origins', async () => {
  await using project = await openTestProject()
  const unix = join(project.root, 'origins.sock')
  const diagnostic = {
    severity: 'error' as const,
    code: 'INVALID_DEFINITION',
    message: 'Invalid definition.',
    location: { path: 'STEP.md', line: 1, column: 1 },
  }
  const source = { kind: 'project' } as const
  const step = { kind: 'step', id: 'lint', source } as const
  const origin = { key: step, revision: 'fixture-revision' }
  let wireOrigin: unknown
  const proxy = Bun.serve({
    unix,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const validation = pathname === '/workflow/validateDefinition'
      if (validation || pathname.startsWith('/workflow/preview')) {
        return Response.json({
          ...(validation ? { valid: false } : { resolved: null }),
          diagnostics: [
            wireOrigin === undefined
              ? diagnostic
              : { ...diagnostic, origin: wireOrigin },
          ],
        })
      }
      return fetch(request, { unix: project.socket })
    },
  })
  try {
    const client = await connectProject(unix)
    try {
      const checks = [
        () => client.workflow.validateDefinition({ key: step, content: '' }),
        () => client.workflow.previewStep({ step }),
        () =>
          client.workflow.previewStage({
            stage: { kind: 'stage', id: 'verify', source },
          }),
        () => client.workflow.previewFlow({ flow: { id: 'chip', source } }),
      ]
      for (const check of checks) {
        wireOrigin = undefined
        expect((await check()).diagnostics).toEqual([diagnostic])
        for (const target of [
          origin,
          {
            ...origin,
            key: { ...step, source: { kind: 'site', siteId: 'user:tools' } },
          },
        ] as const) {
          wireOrigin = target
          expect((await check()).diagnostics).toEqual([
            { ...diagnostic, origin: target },
          ])
        }
        for (const invalid of [
          null,
          { revision: origin.revision },
          { ...origin, key: [] },
          { ...origin, key: { ...step, id: ' ' } },
          { ...origin, key: { ...step, kind: 'task' } },
          { ...origin, key: { ...step, source: null } },
          { ...origin, key: { ...step, source: { kind: 'remote' } } },
          { ...origin, key: { ...step, source: { kind: 'site' } } },
          { ...origin, key: { ...step, source: { kind: 'site', siteId: '' } } },
          { key: step },
          { ...origin, revision: ' ' },
          { ...origin, revision: 1 },
        ]) {
          wireOrigin = invalid
          await expect(check()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        }
      }
    } finally {
      await client.close()
    }
  } finally {
    await proxy.stop(true)
  }
})

linux(
  'an offline observer cannot reconnect to the replacement session',
  async () => {
    await using project = await openTestProject()
    const observerSocket = join(project.root, 'observer.sock')
    const forward = () =>
      Bun.serve({
        unix: observerSocket,
        fetch: (request) => fetch(request, { unix: project.socket }),
      })
    let proxy: ReturnType<typeof forward> | undefined = forward()
    let observer: Awaited<ReturnType<typeof connectProject>> | undefined
    try {
      const connected = await connectProject(observerSocket)
      observer = connected
      const oldSession = connected.project.session.id
      const terminal: string[] = []
      connected.subscribe((event) => {
        if (event.type === 'session.ended') terminal.push(event.sessionId)
      })
      await proxy.stop(true)
      proxy = undefined
      await waitFor(() => connected.connectionState === 'reconnecting')

      await project.client.project.endSession({ sessionId: oldSession })
      const replacement = await project.connect()
      const nextEvents: ClientEvent[] = []
      replacement.subscribe((event) => nextEvents.push(event))
      expect(replacement.project.session.id).not.toBe(oldSession)
      expect(replacement.info.access).toBe('manager')
      expect((await replacement.getSnapshot()).revision).toBe(0)

      proxy = forward()
      await waitFor(() => connected.connectionState === 'disconnected')
      expect(terminal).toEqual([oldSession])
      await expect(connected.getSnapshot()).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      })
      expect(
        nextEvents.filter((event) => event.type !== 'connection.changed'),
      ).toEqual([])
      await replacement.assistant.newSession()
      await waitFor(() =>
        nextEvents.some((event) => event.type === 'project.changed'),
      )
      expect(nextEvents.some((event) => event.type === 'session.ended')).toBe(
        false,
      )
      expect(terminal).toEqual([oldSession])
    } finally {
      await observer?.close()
      await proxy?.stop(true)
    }
  },
)

linux(
  'concurrent opens share one daemon and end the same session once',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'q3 launch '))
    const clients: Awaited<ReturnType<typeof launcher.openProject>>[] = []
    try {
      const project = await launcher.initializeProject(root)
      // A killed daemon may leave a Unix socket inode without a listener.
      const { socket } = await projectEndpoint(project.path)
      const orphan = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          "Bun.serve({unix:process.env.TEST_SOCKET,fetch(){return new Response()}});process.kill(process.pid,'SIGKILL')",
        ],
        { env: { TEST_SOCKET: socket } },
      )
      expect(orphan.signalCode).toBe('SIGKILL')
      expect((await lstat(socket)).isSocket()).toBe(true)
      const [a, b] = await Promise.all([
        launcher.openProject(root),
        launcher.openProject(join(root, '.q3studio')),
      ])
      clients.push(a, b)
      const [manager, observer] = a.info.access === 'manager' ? [a, b] : [b, a]
      expect(manager.info.access).toBe('manager')
      expect(observer.info.access).toBe('read_only')
      expect(observer.project.session).toEqual(manager.project.session)
      await expect(serverMain(project.path)).rejects.toThrow('already running')
      const peer = await connectProject(socket)
      clients.push(peer)
      expect(peer.info.access).toBe('read_only')
      await peer.close()
      expect((await observer.getSnapshot()).access).toBe('read_only')
      expect(await observer.connections.list()).toEqual([])
      await expect(
        observer.connections.authenticate({
          connectionId: 'example',
          method: 'api_key',
          apiKey: 'offline-test',
        }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(
        observer.connections.reconnect('example'),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(
        manager.connections.authenticate({
          connectionId: 'example',
          method: 'api_key',
          apiKey: ' ',
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      const sessionId = manager.project.session.id
      await expect(
        observer.project.endSession({ sessionId }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      const seen: number[] = []
      observer.subscribe((e) => {
        if (e.type === 'project.changed') seen.push(e.revision)
      })
      const view = await manager.settings.get('project')
      const edit = {
        layer: 'project' as const,
        revision: view.revision,
        edits: [
          {
            op: 'set' as const,
            path: ['execution', 'max_step_loops'] as [
              'execution',
              'max_step_loops',
            ],
            value: 7,
          },
        ],
      }
      await expect(observer.settings.apply(edit)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        details: {
          target: { kind: 'settings', id: edit.layer, revision: edit.revision },
        },
      })
      expect((await observer.settings.validate(edit)).diagnostics).toEqual([])
      await manager.settings.apply(edit)
      await expect(manager.settings.apply(edit)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await waitFor(() => seen.length === 1)
      expect(seen).toEqual([(await observer.getSnapshot()).revision])
      expect(
        (await observer.settings.get('session')).fields.find(
          (f) => f.path[1] === 'max_step_loops',
        )?.effective?.value,
      ).toBe(7)
      const key = {
        kind: 'step' as const,
        id: 'example',
        source: { kind: 'project' as const },
      }
      const content = await manager.workflow.getDefinitionTemplate('step')
      await expect(
        observer.workflow.createDefinition({ key, content }),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        details: { target: { kind: 'definition', id: 'project/step/example' } },
      })
      const created = await manager.workflow.createDefinition({ key, content })
      await waitFor(() => seen.length === 2)
      expect((await observer.workflow.getDefinition(key)).revision).toBe(
        created.revision,
      )
      const stage = { kind: 'stage' as const, id: 'review', source: key.source }
      const flow = { kind: 'flow' as const, id: 'demo', source: key.source }
      for (const target of [stage, flow]) {
        const content = await manager.workflow.getDefinitionTemplate(
          target.kind,
        )
        expect(
          (await observer.workflow.validateDefinition({ key: target, content }))
            .valid,
        ).toBe(true)
        await manager.workflow.createDefinition({ key: target, content })
      }
      expect(
        (await observer.workflow.previewStep({ step: key })).resolved?.tasks[0]
          ?.type,
      ).toBe('llm')
      expect(
        (await observer.workflow.previewStage({ stage })).resolved?.steps[0]
          ?.step,
      ).toBe(key.id)
      const preview = await observer.workflow.previewFlow({ flow })
      expect(preview.resolved?.stages[0]?.steps[0]?.id).toBe('review.example')
      expect(preview.resolved).toEqual(await manager.workflow.resolveFlow(flow))
      const revision = (await manager.getSnapshot()).revision
      const plan = await observer.execution.preview({
        flow,
        mode: 'unattended',
        scope: { type: 'from', from: 'review.example' },
      })
      expect(plan.steps).toMatchObject([
        {
          stepId: 'review.example',
          gate: 'unattended',
          approval: true,
          questions: true,
          action: 'run',
        },
      ])
      expect(plan.blockers).toContainEqual(
        expect.objectContaining({ code: 'GIT_REPOSITORY_MISSING' }),
      )
      await expect(
        manager.execution.preview({
          flow,
          scope: { type: 'to', to: 'bad.missing' },
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      await expect(
        manager.execution.preview({
          flow,
          scope: { type: 'all', from: 'bad' } as never,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect((await manager.getSnapshot()).revision).toBe(revision)
      await manager.workflow.selectFlow(flow)
      await waitFor(() => seen.length === 5)
      expect((await observer.getSnapshot()).selectedFlow?.flow.key).toEqual(
        flow,
      )
      expect(
        (await observer.workflow.getDefinitionDependents(key)).map(
          (d) => d.key,
        ),
      ).toContainEqual(stage)
      await expect(
        manager.workflow.deleteDefinition(key),
      ).rejects.toMatchObject({ code: 'BLOCKED' })
      const duplicate = { ...key, id: 'copy' }
      const copy = await manager.workflow.duplicateDefinition({
        source: key,
        destination: duplicate,
      })
      await manager.workflow.saveDefinition({
        key: duplicate,
        revision: copy.revision,
        content: `${copy.content}Extra notes`,
      })
      await expect(
        manager.workflow.saveDefinition({
          key: duplicate,
          revision: copy.revision,
          content: copy.content,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await manager.workflow.deleteDefinition(duplicate)
      const user = await manager.settings.get('user')
      await manager.settings.apply({
        layer: 'user',
        revision: user.revision,
        edits: ['personal', 'company'].map((id) => ({
          op: 'set',
          path: ['llm', 'connections', id],
          value: { provider: 'openai' },
        })),
      })
      expect(
        (await observer.connections.list()).map((x) => x.id).sort(),
      ).toEqual(['company', 'personal'])
      await expect(lstat(join(home, 'credentials'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await manager.close()
      const next = await launcher.openProject(root)
      clients.push(next)
      expect(next.info.access).toBe('manager')
      expect((await observer.getSnapshot()).access).toBe('read_only')
      expect(next.project.session.id).toBe(sessionId)
      await expect(
        next.project.endSession({ sessionId: 'outdated' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(
        next.project.endSession({ sessionId, pauseExecutionId: 'missing' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const events: string[] = []
      next.subscribe((event) => {
        if (event.type === 'session.ended') throw Error('Broken listener')
      })
      for (const c of [observer, next])
        c.subscribe((e) => {
          if (e.type === 'session.ended') events.push(e.sessionId)
        })
      await next.project.endSession({ sessionId })
      await waitFor(() => events.length >= 2)
      expect(events).toEqual([sessionId, sessionId])
      const fresh = await launcher.openProject(root)
      clients.push(fresh)
      expect(fresh.project.info).toEqual(project)
      expect((await fresh.getSnapshot()).revision).toBe(0)
      expect((await fresh.workflow.listFlows())[0]?.key).toEqual(flow)
      expect(
        (await fresh.workflow.listDefinitions('step')).map((d) => d.key),
      ).toContainEqual(key)
      expect(
        (await fresh.settings.get('project')).fields.find(
          (f) => f.path[1] === 'max_step_loops',
        )?.value,
      ).toBe(7)
      expect(fresh.info.access).toBe('manager')
      expect(fresh.project.session.id).not.toBe(sessionId)
    } finally {
      await Promise.allSettled(clients.map((c) => c.close()))
      await rm(root, { recursive: true, force: true })
    }
  },
  25000,
)

test('socket loss refreshes identity and restores the durable session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-reopen-'))
  const project = await launcher.initializeProject(root)
  const socket = join(root, 's')
  let state = ProjectState.open(root)
  let server = serveProject(socket, project, state, () => {})
  const c = await connectProject(socket)
  try {
    const session = c.project.session
    const original = c.info.id
    const events: string[] = []
    const ended: string[] = []
    c.subscribe((e) => {
      if (e.type === 'connection.changed') events.push(e.state)
      if (e.type === 'session.ended') ended.push(e.sessionId)
    })
    const view = await c.settings.get('session')
    await c.settings.apply({
      layer: 'session',
      revision: view.revision,
      edits: [{ op: 'set', path: ['tickets', 'max_repair_rounds'], value: 11 }],
    })
    const before = (await c.getSnapshot()).revision
    expect(before).toBeGreaterThan(0)
    await server.stop(true)
    state.close()
    await waitFor(() => c.connectionState === 'reconnecting')
    state = ProjectState.open(root)
    const missed = state.advanceEvent()
    server = serveProject(socket, project, state, () => {})
    await waitFor(() => c.connectionState === 'connected')
    expect(events).toEqual(['reconnecting', 'connected'])
    expect(c.info.id).not.toBe(original)
    expect(missed).toBe(before + 1)
    expect(await c.getSnapshot()).toMatchObject({ session, revision: missed })
    expect(
      (await c.settings.get('session')).fields.find(
        (f) => f.path[1] === 'max_repair_rounds',
      )?.value,
    ).toBe(11)
    await server.stop(true)
    await waitFor(() => c.connectionState === 'reconnecting')
    state.endSession(session.id)
    const replacement = state.startSession()
    server = serveProject(socket, project, state, () => {})
    await waitFor(() => c.connectionState === 'disconnected')
    expect(ended).toEqual([session.id])
    expect(c.project.session).toEqual(session)
    const fresh = await connectProject(socket)
    try {
      expect(fresh.project.session).toEqual(replacement)
      expect(fresh.info.access).toBe('manager')
    } finally {
      await fresh.close()
    }
  } finally {
    await c.close()
    await server.stop(true)
    state.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

linux(
  'invalid project settings report the source and allow correction',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'q3-invalid-'))
    try {
      await launcher.initializeProject(root)
      const config = join(root, '.q3studio', 'config.yaml')
      await writeFile(config, 'execution: {max_step_loops: 0}')
      await expect(launcher.openProject(root)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { location: { path: config } },
      })
      await writeFile(config, '{}')

      const c = await launcher.openProject(root)
      try {
        expect(c.info.access).toBe('manager')
      } finally {
        await c.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  25000,
)

linux(
  'quiet event streams keep the same manager across the idle timeout',
  async () => {
    const root = await mkdtemp(join(home, 'quiet-'))
    const project = await launcher.initializeProject(root)
    const socket = join(home, 's')
    const state = ProjectState.open(root)
    const server = serveProject(socket, project, state, () => {})
    try {
      const client = await connectProject(socket)
      try {
        const id = client.info.id
        const revision = (await client.getSnapshot()).revision
        const changes: string[] = []
        client.subscribe((event) => {
          if (event.type === 'connection.changed') changes.push(event.state)
        })
        await Bun.sleep(11500)
        expect((await client.getSnapshot()).revision).toBe(revision)
        expect(client.info.id).toBe(id)
        expect(changes).toEqual([])
      } finally {
        await client.close()
      }
    } finally {
      await server.stop(true)
      state.close()
    }
  },
  20000,
)
