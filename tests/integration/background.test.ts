import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientEvent } from '../../src/api/sync'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  ModelFailure,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import { initializeProject } from '../../src/server/workspace/project'

async function until(check: () => boolean) {
  for (let n = 0; n < 300; n++) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw Error('Expected IPC transition did not occur.')
}

const reply = { text: 'Report', tokens: { input: 1, output: 1 } }

async function fixture(send: ModelSend = async () => reply) {
  const root = await mkdtemp(join(tmpdir(), 'q3-bg-'))
  const home = join(root, 'user')
  const old = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = home
  const project = await initializeProject(root)
  const state = ProjectState.open(root)
  const socket = join(root, 's')
  let idle = 0
  const start = () =>
    serveProject(
      socket,
      project,
      state,
      () => {
        idle++
      },
      100,
      send,
    )
  let server = start()
  const clients: Awaited<ReturnType<typeof connectProject>>[] = []
  async function connect() {
    const client = await connectProject(socket)
    clients.push(client)
    return client
  }
  return {
    root,
    home,
    state,
    connect,
    idle: () => idle,
    async restart() {
      await server.stop(true)
      server = start()
    },
    async close() {
      await Promise.allSettled(clients.map((c) => c.close()))
      await server.stop(true)
      state.close()
      if (old === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = old
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('problem events match snapshots across reconnect and clear only resolved IDs', async () => {
  const t = await fixture()
  try {
    const manager = await t.connect()
    const observer = await t.connect()
    const events: ClientEvent[] = []
    observer.subscribe((e) => events.push(e))
    const initial = await observer.getSnapshot()
    const config = join(t.root, '.q3studio', 'config.yaml')
    await writeFile(config, 'execution: {max_step_loops: 0}')
    const key = {
      source: { kind: 'project' },
      id: 'chip',
      kind: 'step',
    } as const
    const content = await manager.workflow.getDefinitionTemplate('step')
    await manager.workflow.createDefinition({ key, content })
    await until(() => events.some((e) => e.type === 'problems.updated'))
    const updated = events.find((e) => e.type === 'problems.updated')
    if (!updated) throw Error('Missing problem')
    const { id } = updated.problem
    expect(updated.problem).not.toHaveProperty('actions')
    const current = await observer.getSnapshot()
    expect(current.problems).toEqual(updated.counts)
    expect(current.problems.errors).toBeGreaterThan(initial.problems.errors)
    expect(current.revision).toBeGreaterThanOrEqual(updated.revision)
    expect((await observer.problems.list()).items).toContainEqual(
      updated.problem,
    )
    expect((await manager.problems.get(id)).actions).toContain('open_settings')
    expect((await observer.getSnapshot()).revision).toBe(current.revision)
    await writeFile(config, '{}')
    await manager.workflow.deleteDefinition(key)
    await until(() =>
      events.some((e) => e.type === 'problems.cleared' && e.id === id),
    )
    const cleared = await observer.getSnapshot()
    expect(cleared.problems).toEqual(initial.problems)
    await expect(observer.problems.get(id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await manager.close()
    await t.restart()
    await until(() =>
      events.some(
        (e) => e.type === 'connection.changed' && e.state === 'connected',
      ),
    )
    const restored = await observer.getSnapshot()
    expect(restored.session.id).toBe(initial.session.id)
    expect(restored.access).toBe('manager')
    expect(restored.problems).toEqual(cleared.problems)
    expect(restored.revision).toBe(cleared.revision)
  } finally {
    await t.close()
  }
}, 15000)

test('a detached Assistant keeps the server alive until the model finishes', async () => {
  let started = false
  const gate = Promise.withResolvers<void>()
  const t = await fixture(async ({ onText }) => {
    started = true
    await gate.promise
    onText(reply.text)
    return reply
  })
  try {
    const client = await t.connect()
    const { id } = await client.assistant.setModel('local/provider/model')
    await client.assistant.send({
      sessionId: id,
      message: 'Inspect',
      context: { workbench: 'home' },
    })
    await until(() => started)
    await client.close()
    await Bun.sleep(300)
    expect(t.idle()).toBe(0)
    gate.resolve()
    await until(() => t.idle() === 1)
    expect(
      t.state.assistant
        .messages(id)
        .some((m) => m.state.status === 'completed'),
    ).toBe(true)
  } finally {
    gate.resolve()
    await t.close()
  }
})

test.skipIf(process.platform !== 'linux')(
  'detached execution survives a scheduled quota retry and idles at manual approval',
  async () => {
    let calls = 0
    const gate = Promise.withResolvers<void>()
    const t = await fixture(async () => {
      if (++calls === 1)
        throw new ModelFailure(
          'quota',
          new Date(Date.now() + 800).toISOString(),
        )
      await gate.promise
      return reply
    })
    try {
      const client = await t.connect()
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            ...args,
          ],
          {
            cwd: t.root,
            env: {
              PATH: process.env.PATH,
              HOME: t.home,
              GIT_CONFIG_NOSYSTEM: '1',
            },
          },
        )
      git('init', '-qb', 'main')
      git('commit', '--allow-empty', '-qm', 'base')
      await mkdir(t.home, { recursive: true })
      await writeFile(
        join(t.home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const flow = { source: { kind: 'project' }, id: 'chip' } as const
      for (const kind of ['step', 'stage', 'flow'] as const) {
        const content =
          kind === 'step'
            ? `---
schema_version: 1
version: "1.0.0"
description: Test retry
gate: manual
model: team/vendor/model
outputs:
  report:
    paths: [report.md]
tasks:
  - draft:
      type: llm
      output_format: markdown
      write:
        - report: {from: response}
pass:
  - kind: exists
    artifact: report
---
<!-- draft -->
Generate the report.
<!-- /draft -->
`
            : await client.workflow.getDefinitionTemplate(kind)
        await client.workflow.createDefinition({
          key: { ...flow, kind },
          content,
        })
      }
      await client.workflow.selectFlow(flow)
      const preview = await client.execution.preview({ flow })
      const { executionId } = await client.execution.execute({
        previewId: preview.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(
        () => calls === 1 && current().state.execution.status !== 'running',
      )
      await client.close()
      await Bun.sleep(300)
      expect(t.idle()).toBe(0)
      await until(() => calls === 2)
      await Bun.sleep(250)
      expect(t.idle()).toBe(0)
      gate.resolve()
      await until(() => t.idle() === 1)
      expect(calls).toBe(2)
      expect(current().state.execution.status).toBe('waiting')
      const reopened = await t.connect()
      expect((await reopened.getSnapshot()).pendingApprovals).toHaveLength(1)
    } finally {
      gate.resolve()
      await t.close()
    }
  },
  15000,
)
