import { expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import { workflow } from '../../src/server/definitions/workflow'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StepWebTransportDependencies } from '../../src/server/runtime/models/step-web-effects'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { initializeProject } from '../../src/server/workspace/project'
import { restoreUserHome } from '../fixtures/home'

export const flow = { source: { kind: 'project' as const }, id: 'chip' }
export async function setup(
  cmd: string,
  extra = '',
  stepContent?: string,
  consumer: boolean | string = false,
  consumerArgs = '',
  send?: ModelSend,
  stepWeb?: StepWebTransportDependencies,
) {
  const root = mkdtempSync(join(tmpdir(), 'q3-tool-flow-'))
  const home = join(root, 'user')
  const old = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = home
  const project = await initializeProject(root)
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
        cwd: root,
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'base')
  const store = workflow(root, home)
  const script = join(root, '.q3studio', 'env.sh')
  const config = join(root, '.q3studio', 'config.yaml')
  writeFileSync(
    config,
    `tools:\n  lint:\n    cmd: ${JSON.stringify(cmd)}\n${extra}`,
  )
  for (const kind of ['step', 'stage', 'flow'] as const) {
    const content =
      kind === 'step'
        ? (stepContent ??
          '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\ntasks:\n  - verify:\n      type: tool\n      tool: lint\n---\n')
        : await store.getDefinitionTemplate(kind)
    await store.createDefinition({
      key: { ...flow, kind },
      content:
        typeof consumer === 'string' && kind === 'flow'
          ? content.replace('\n---\n', '\n  - verify\n---\n')
          : consumer === true && kind === 'stage'
            ? content.replace('\n---\n', '\n  - verify\n---\n')
            : content,
    })
    if (typeof consumer === 'string' && kind === 'stage') {
      await store.createDefinition({
        key: { ...flow, kind, id: 'verify' },
        content: content.replace('"chip"', '"verify"'),
      })
    }
    if (consumer && kind === 'step') {
      await store.createDefinition({
        key: { ...flow, kind, id: 'verify' },
        content:
          typeof consumer === 'string'
            ? consumer
            : `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Consumer\ninputs: [report]\ntasks:\n  - read:\n      type: tool\n      tool: lint\n      read: [report]\n${consumerArgs}---\n`,
      })
    }
  }
  await store.selectFlow(flow)
  const state = ProjectState.open(root)
  const socket = join(root, 'test.sock')
  const server = serveProject(
    socket,
    project,
    state,
    () => {},
    15000,
    send,
    undefined,
    stepWeb,
  )
  const c = await connectProject(socket)
  const observer = await connectProject(socket)
  async function trust() {
    const [check] = await c.tools.check()
    if (check?.status !== 'untrusted') throw Error(JSON.stringify(check))
    await expect(
      observer.workspace.trustExternalSource(check.source, check.revision),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await c.workspace.trustExternalSource(check.source, check.revision)
  }
  async function start() {
    const preview = await c.execution.preview({ flow })
    return (await c.execution.execute({ previewId: preview.id })).executionId
  }
  return {
    root,
    git,
    script,
    state,
    c,
    observer,
    trust,
    start,
    async close() {
      await Promise.allSettled([c.close(), observer.close()])
      await server.stop(true)
      state.close()
      restoreUserHome(old)
      rmSync(root, { recursive: true, force: true })
    },
  }
}
export async function until(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw Error('Runtime did not reach expected status.')
}
