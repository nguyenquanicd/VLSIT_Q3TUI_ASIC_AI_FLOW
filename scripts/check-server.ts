import { strict as assert } from 'node:assert'
import { execFileSync, fork } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { ProjectClient } from '../src/api/client'
import { ApiError } from '../src/api/error'
import { connectProject } from '../src/api/transport/project-client'
import { projectEndpoint } from '../src/cli/launcher'

// Only the transport client runs from source. Never let the launcher start
// a development server in place of the binary under test.
const source = resolve(process.argv[2] ?? 'dist/q3studio-server')
const release = basename(source) === 'q3studio'
const dir = import.meta.main
  ? realpathSync(mkdtempSync(join(tmpdir(), 'q3-server-check-')))
  : ''
const exe = join(dir, basename(source))
const env = {
  HOME: dir,
  TMPDIR: dir,
  PATH: '/usr/bin:/bin',
  Q3STUDIO_HOME: join(dir, 'home'),
  XDG_CONFIG_HOME: join(dir, 'config'),
  XDG_DATA_HOME: join(dir, 'data'),
  XDG_CACHE_HOME: join(dir, 'cache'),
  LANG: 'C.UTF-8',
}

async function checkModel() {
  const child = fork('--internal-model', [], {
    execPath: exe,
    execArgv: [],
    cwd: dir,
    env: {
      ...env,
      Q3_MODEL_DATABASE: join(dir, 'empty.sqlite'),
    },
    silent: true,
  })
  child.stdout?.resume()
  child.stderr?.resume()
  let received = false
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30000)
  try {
    const closed = new Promise<number | null>((done, fail) => {
      child.once('close', done)
      child.once('error', fail)
    })
    child.once('message', (message: unknown) => {
      received =
        !!message &&
        typeof message === 'object' &&
        'kind' in message &&
        message.kind === 'auth' &&
        'id' in message &&
        message.id === 'probe'
      if (child.connected) child.disconnect()
    })
    child.send({
      id: 'probe',
      cancel: false,
      config: { provider: 'openai' },
      input: { connectionId: 'fixture', modelId: 'fixture', prompt: 'fixture' },
    })
    const code = await closed
    if (!received || code !== 0)
      throw Error(
        'The standalone model worker did not return the expected authentication hold.',
      )
    console.log('Standalone model worker passed the isolated startup check.')
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
  }
}

async function checkAddon() {
  const result = Promise.withResolvers<unknown>()
  const child = Bun.spawn([exe, '--internal-addon'], {
    cwd: dir,
    env,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    ipc(message: unknown) {
      result.resolve(message)
    },
  })
  const timer = setTimeout(
    () => result.reject(Error('Addon worker timed out.')),
    10000,
  )
  try {
    void child.exited.then(() =>
      result.reject(Error('Addon worker exited early.')),
    )
    child.send({
      type: 'start',
      code: 'export default { checks: { smoke() { return { passed: true } } } }',
      request: { kind: 'inspect' },
    })
    assert.deepEqual(await result.promise, {
      type: 'done',
      value: { runner: false, parsers: [], checks: ['smoke'] },
    })
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
  }
  console.log('Standalone addon worker loaded a bundled extension.')
}

async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + 15000
  while (!condition()) {
    if (Date.now() >= deadline)
      throw Error(`Timed out waiting for ${description}.`)
    await Bun.sleep(50)
  }
}

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
}

// Both the integration test and the compiled server use this disposable project.
export function prepareChipFixture(root: string) {
  const local = join(root, '.q3studio')
  for (const kind of ['flows', 'stages', 'steps'])
    cpSync(
      join(import.meta.dir, '../tests/fixtures/flows/chip', kind),
      join(local, kind),
      { recursive: true },
    )
  writeFileSync(join(root, 'chip.sv'), 'module chip;\nendmodule\n')
  const lint = `/bin/sh -c 'set -e; grep -Fxq "module chip;" chip.sv; grep -Fxq endmodule chip.sv; echo "chip PASS" > lint.txt'`
  const report = `/bin/sh -c 'set -e; echo "<!-- section: lint -->" > report.md; echo "# Lint" >> report.md; cat lint.txt >> report.md'`
  writeFileSync(
    join(local, 'config.yaml'),
    `tools:
  lint:
    cmd: ${JSON.stringify(lint)}
    cwd: .
  report:
    cmd: ${JSON.stringify(report)}
    cwd: .
`,
  )
  git(root, 'init', '-qb', 'main')
  git(root, 'config', 'user.name', 'Fixture')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(
    root,
    'add',
    'chip.sv',
    '.q3studio/flows',
    '.q3studio/stages',
    '.q3studio/steps',
    '.q3studio/config.yaml',
  )
  git(root, 'commit', '-qm', 'Seed chip fixture')
}

export async function checkChipFixture(root: string, client: ProjectClient) {
  const flow = { source: { kind: 'project' as const }, id: 'chip' }
  await client.workflow.selectFlow(flow)
  const { tools, workspace, execution, review } = client
  const pending = await tools.check()
  assert.deepEqual(pending.map((c) => c.tool).sort(), ['lint', 'report'])
  for (const check of pending) {
    if (check.status !== 'untrusted') throw Error(JSON.stringify(check))
    assert.equal(check.source, `tool:${check.tool}`)
    await workspace.trustExternalSource(check.source, check.revision)
  }
  const checks = await tools.check()
  assert.deepEqual(checks.map((c) => c.tool).sort(), ['lint', 'report'])
  for (const check of checks)
    assert.equal(check.status, 'ready', JSON.stringify(check))
  const preview = await execution.preview({ flow })
  assert.deepEqual(preview.blockers, [])
  assert.deepEqual(
    preview.steps.map((s) => s.action),
    ['run', 'run'],
  )
  const { executionId } = await execution.execute({ previewId: preview.id })
  async function settled() {
    const deadline = Date.now() + 30000
    while (true) {
      const state = await execution.getState(executionId)
      if (state.execution.status !== 'running') return state
      if (Date.now() >= deadline) throw Error(JSON.stringify(state.steps))
      await Bun.sleep(100)
    }
  }
  for (const [id, path, contents] of [
    ['verify.lint', 'lint.txt', 'chip PASS\n'],
    [
      'verify.report',
      'report.md',
      '<!-- section: lint -->\n# Lint\nchip PASS\n',
    ],
  ] as const) {
    const state = await settled()
    const step = state.steps[id]
    assert.equal(step?.status, 'waiting', JSON.stringify(state.steps))
    const stepRunId = step?.currentRunId
    assert.ok(stepRunId)
    const calls = (await execution.listInvocations({ stepRunId })).items
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.type, 'tool')
    assert.equal(calls[0]?.status, 'completed')
    const call = calls[0]?.toolCallIds[0]
    assert.ok(call)
    assert.equal((await tools.getCall(call)).exitCode, 0)
    const result = await review.getResult({ stepRunId })
    assert.equal(result.stepId, id)
    assert.equal(result.gate, 'manual')
    assert.equal(result.approval, null)
    assert.deepEqual(
      (await review.getChecks(result.ref))
        .map((c) => [c.check.kind, c.status])
        .sort(),
      [
        ['exists', 'passed'],
        ['tool', 'passed'],
      ],
    )
    if (id === 'verify.lint') {
      assert.equal(state.steps['verify.report']?.currentRunId, null)
    } else {
      assert.equal(result.review.remaining, 1)
      await assert.rejects(review.approve(result.ref), { code: 'BLOCKED' })
      const ready = await review.confirmAll(result.ref)
      assert.equal(ready.canApprove, true)
      assert.equal(ready.approval, null)
    }
    assert.equal(existsSync(join(root, path)), false)
    assert.equal((await review.approve(result.ref)).actor, 'user')
    assert.equal(git(root, 'show', `HEAD:${path}`), contents)
    assert.equal(await Bun.file(join(root, path)).text(), contents)
  }
  const final = await settled()
  assert.equal(final.execution.status, 'completed', JSON.stringify(final.steps))
  for (const step of Object.values(final.steps))
    assert.equal(step.status, 'completed')
  assert.equal(git(root, 'rev-list', '--count', 'HEAD').trim(), '3')
  assert.deepEqual(
    (await execution.preview({ flow })).steps.map((s) => s.action),
    ['reuse', 'reuse'],
  )
}

async function checkLifecycle() {
  const root = join(dir, 'release project')
  if (release)
    execFileSync(exe, ['init', root], { cwd: dir, env, timeout: 10000 })
  else mkdirSync(join(root, '.q3studio'), { recursive: true })
  prepareChipFixture(root)
  const { socket } = await projectEndpoint(root)
  const start = () =>
    Bun.spawn(release ? [exe, '--internal-server', root] : [exe, root], {
      cwd: dir,
      env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    })
  let daemon = start()
  const clients: Awaited<ReturnType<typeof connectProject>>[] = []
  async function attach() {
    const deadline = Date.now() + 15000
    while (true) {
      if (daemon.exitCode !== null)
        throw Error('Standalone server exited before attachment.')
      try {
        const client = await connectProject(socket)
        clients.push(client)
        assert.equal(client.project.info.path, root)
        return client
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.code !== 'UNAVAILABLE' ||
          Date.now() >= deadline
        )
          throw error
        await Bun.sleep(50)
      }
    }
  }
  try {
    const first = await attach()
    const observer = await attach()
    const sessionId = first.project.session.id
    assert.equal(first.info.access, 'manager')
    assert.equal(observer.info.access, 'read_only')
    assert.equal(observer.project.session.id, sessionId)
    await assert.rejects(observer.project.endSession({ sessionId }), {
      code: 'PERMISSION_DENIED',
    })
    await first.close()
    const manager = await attach()
    assert.equal(manager.info.access, 'manager')
    assert.equal((await observer.getSnapshot()).access, 'read_only')
    await observer.close()

    const draft = 'Unsaved release check draft'
    await manager.assistant.saveDraft(draft)
    const view = await manager.settings.get('session')
    await manager.settings.apply({
      layer: 'session',
      revision: view.revision,
      edits: [{ op: 'set', path: ['tickets', 'max_repair_rounds'], value: 11 }],
    })
    const before = await manager.getSnapshot()
    const oldClient = manager.info.id
    // Kill only this check's child. Leave its socket and SQLite files intact.
    daemon.kill('SIGKILL')
    await daemon.exited
    await waitFor(
      () => manager.connectionState === 'reconnecting',
      'stream loss',
    )
    daemon = start()
    await waitFor(() => manager.connectionState === 'connected', 'reconnection')
    const restored = await manager.getSnapshot()
    assert.notEqual(manager.info.id, oldClient)
    assert.equal(restored.access, 'manager')
    assert.equal(restored.session.id, sessionId)
    assert.ok(restored.revision >= before.revision)
    assert.equal(await manager.assistant.getDraft(), draft)
    const override = async (client: typeof manager) =>
      (await client.settings.get('session')).fields.find(
        (f) => f.path[1] === 'max_repair_rounds',
      )?.value
    assert.equal(await override(manager), 11)

    const listener = await attach()
    const ended: string[] = []
    for (const client of [manager, listener])
      client.subscribe((event) => {
        if (event.type === 'session.ended') ended.push(event.sessionId)
      })
    await assert.rejects(manager.project.endSession({ sessionId: 'stale' }), {
      code: 'CONFLICT',
    })
    await manager.project.endSession({ sessionId })
    await waitFor(() => ended.length === 2, 'session end on both streams')
    assert.deepEqual(ended, [sessionId, sessionId])
    assert.equal(listener.connectionState, 'disconnected')
    const fresh = await attach()
    assert.equal(fresh.info.access, 'manager')
    assert.notEqual(fresh.project.session.id, sessionId)
    assert.equal(await fresh.assistant.getDraft(), draft)
    assert.equal(
      await override(fresh),
      view.fields.find((f) => f.path[1] === 'max_repair_rounds')?.value,
    )
    await checkChipFixture(root, fresh)
    console.log(
      'Chip fixture completed with both Git outputs, checks and approvals.',
    )
    await fresh.close()
    const timer = setTimeout(() => daemon.kill('SIGKILL'), 30000)
    try {
      assert.equal(
        await daemon.exited,
        0,
        'Standalone server failed to exit cleanly when idle.',
      )
    } finally {
      clearTimeout(timer)
    }
    console.log(
      'Standalone manager handoff, crash recovery, session end and idle exit passed.',
    )
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null)
      daemon.kill('SIGKILL')
    await daemon.exited
    await Promise.allSettled(clients.map((client) => client.close()))
    rmSync(socket, { force: true })
  }
}

if (import.meta.main) {
  try {
    copyFileSync(source, exe)
    await checkModel()
    await checkAddon()
    await checkLifecycle()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
