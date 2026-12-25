import { strict as assert } from 'node:assert'
import { execFileSync, fork } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ApiError } from '../src/api/error'
import { connectProject } from '../src/api/transport/project-client'
import { projectEndpoint } from '../src/cli/launcher'
import { checkAssistantServer } from '../tests/fixtures/assistant-server'
import {
  checkChipFixture,
  prepareChipFixture,
} from '../tests/fixtures/flows/chip/harness'

// Only the transport client runs from source. Never let the launcher start
// a development server in place of the binary under test.
const source = resolve('dist/q3studio')
// The server needs `rev-parse --path-format`. The system git may predate it, so
// the check uses the caller's, and only that, from outside the system paths.
const git = Bun.which('git')
const version = git
  ? execFileSync(git, ['--version'], { encoding: 'utf8' }).trim()
  : 'no git on PATH'
const [major = 0, minor = 0] =
  /(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? []
if (!git || major < 2 || (major === 2 && minor < 31))
  throw Error(`This check needs git 2.31 or newer; found ${version}.`)

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'q3-server-check-')))
const exe = join(dir, 'q3studio')
const tools = join(dir, 'bin')
mkdirSync(tools)
symlinkSync(git, join(tools, 'git'))
const env = {
  HOME: dir,
  TMPDIR: dir,
  PATH: `${tools}:/usr/bin:/bin`,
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
      Q3_MODEL_DATABASE: join(dir, 'sessions.db'),
      // A login database without a login.
      Q3_MODEL_ACCOUNTS: join(dir, 'accounts.db'),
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

async function checkLifecycle() {
  const root = join(dir, 'release project')
  execFileSync(exe, ['init', root], { cwd: dir, env, timeout: 10000 })
  prepareChipFixture(root)
  const { socket } = await projectEndpoint(root)
  const start = () =>
    Bun.spawn([exe, '--internal-server', root], {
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

async function checkAssistant() {
  const root = join(dir, 'assistant project')
  execFileSync(exe, ['init', root], { cwd: dir, env, timeout: 10000 })
  await checkAssistantServer({
    command: [exe, '--internal-server'],
    root,
    dir,
    env,
  })
  console.log(
    'Standalone Assistant ran and stopped shell commands, wrote a file, and left nothing behind after SIGTERM.',
  )
}

try {
  copyFileSync(source, exe)
  await checkModel()
  await checkAddon()
  await checkLifecycle()
  await checkAssistant()
} finally {
  rmSync(dir, { recursive: true, force: true })
}
