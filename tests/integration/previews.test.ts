import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workflow } from '../../src/server/definitions/workflow'
import { executionPreviews } from '../../src/server/engine/previews'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { setup, flow as testFlow } from './runtime-fixture'

test('manager confirmation checks the original definitions, branch, commit, settings and session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-plan-'))
  const home = join(root, 'user')
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    )
  await initializeProject(root)
  const state = ProjectState.open(root)
  try {
    const store = workflow(root, home)
    const config = settings(root, home, state)
    const source = { kind: 'project' as const }
    const flow = { source, id: 'chip' }
    const step = { kind: 'step' as const, source, id: 'lint' }
    for (const key of [
      step,
      { kind: 'stage' as const, source, id: 'verify' },
      { kind: 'flow' as const, ...flow },
    ])
      await store.createDefinition({
        key,
        content: await store.getDefinitionTemplate(key.kind),
      })
    const plans = executionPreviews(root, store, config)
    const preview = async (manager = true) =>
      (await plans.preview({ flow }, manager)).id
    const conflict = async (id: string) => {
      await expect(plans.confirm(id)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
    }
    await expect(plans.confirm(await preview())).rejects.toMatchObject({
      code: 'BLOCKED',
    })
    git('init', '-q', '-b', 'main')
    git('commit', '--allow-empty', '-qm', 'base')
    await conflict(await preview(false))
    const approved = await preview()
    const result = await plans.confirm(approved)
    expect(result.target.branch).toBe('main')
    expect(result.documents).toHaveLength(3)
    expect(result.preview.id).toBe(approved)
    await conflict(approved)
    const branch = await preview()
    git('switch', '-qc', 'second')
    await conflict(branch)
    const commit = await preview()
    git('commit', '--allow-empty', '-qm', 'second')
    await conflict(commit)
    const document = await preview()
    appendFileSync(
      (await store.getDefinition(step)).path,
      '\nUpdated instructions.\n',
    )
    await conflict(document)
    const changed = await preview()
    await config.apply({
      layer: 'session',
      revision: (await config.get('session')).revision,
      edits: [{ op: 'set', path: ['tickets', 'max_repair_rounds'], value: 11 }],
    })
    await conflict(changed)
    const session = await preview()
    state.endSession(state.session.id)
    state.startSession()
    await conflict(session)
  } finally {
    state.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 30000)

test.skipIf(process.platform !== 'linux')(
  'preview fingerprints setup and executable bytes without launching either',
  async () => {
    const t = await setup('/bin/true', '    setup_script: env.sh\n')
    try {
      const executable = join(t.root, 'check')
      const marker = join(t.root, 'ran')
      const body = `touch "${marker}"`
      writeFileSync(t.script, body)
      writeFileSync(executable, `#!/bin/sh\n${body}`, { mode: 0o755 })
      writeFileSync(
        join(t.root, '.q3studio', 'config.yaml'),
        `tools:\n  lint:\n    cmd: ${executable}\n    setup_script: env.sh\n`,
      )
      const preview = () => t.c.execution.preview({ flow: testFlow })
      for (const file of [t.script, executable]) {
        const { id } = await preview()
        appendFileSync(file, '\n# change')
        await expect(
          t.c.execution.execute({ previewId: id }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
      }
      expect(t.state.executions.latest()).toBeNull()
      const { id } = await preview()
      utimesSync(t.script, 100, 100)
      await t.c.execution.execute({ previewId: id })
      expect(existsSync(marker)).toBe(false)
    } finally {
      await t.close()
    }
  },
  30000,
)
