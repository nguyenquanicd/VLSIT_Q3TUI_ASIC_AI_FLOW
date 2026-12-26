import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentFailure } from '../../src/server/assistant/agent'
import { removeWorkerDirectory } from '../../src/server/runtime/opencode/hosts'
import { initializeProject } from '../../src/server/workspace/project'
import { checkAssistantServer } from '../fixtures/assistant-server'
import {
  cleanup,
  disposeWorkers,
  eventually,
  gateway,
  harness,
  offered,
} from './agent-worker-fixture'

const linux = test.skipIf(process.platform !== 'linux')
afterEach(disposeWorkers)

/** Processes other than this one that still use something under a directory. */
function holders(dir: string, pids = false) {
  return readdirSync('/proc')
    .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid)
    .flatMap((pid) => {
      const attempt = <T>(read: () => T, otherwise: T) => {
        try {
          return read()
        } catch {
          return otherwise
        }
      }
      const proc = `/proc/${pid}`
      const used = [
        attempt(() => readlinkSync(`${proc}/cwd`), ''),
        attempt(() => readFileSync(`${proc}/environ`, 'utf8'), ''),
        attempt(() => readFileSync(`${proc}/maps`, 'utf8'), ''),
        ...attempt(() => readdirSync(`${proc}/fd`), [] as string[]).map((fd) =>
          attempt(() => readlinkSync(`${proc}/fd/${fd}`), ''),
        ),
      ].some((value) => value.includes(dir))
      const command = attempt(() => readFileSync(`${proc}/cmdline`, 'utf8'), '')
      return used ? [pids ? `${pid}\0${command}` : command] : []
    })
}

for (const end of ['close', 'kill'] as const)
  linux(
    `no process keeps using the worker directory after ${end}`,
    async () => {
      const model = gateway([
        {
          name: 'shell',
          arguments: {
            command:
              'sleep 20 >/dev/null 2>&1 & setsid sleep 21 >/dev/null 2>&1 & echo ok',
            description: 'Leave processes behind',
          },
        },
        'Done.',
      ])
      const t = harness(model.url)
      let directory = ''
      await t.agent.start(t.turn('Go'), {
        ...t.host,
        scratch(scratch) {
          directory = dirname(scratch)
        },
      }).done
      // The SDK's helper keeps its files in the worker's state directory.
      expect(holders(directory).join()).toContain('opencode-pty')
      const worker = holders(directory, true).find((h) =>
        h.includes('agent-worker'),
      )
      if (end === 'close') await t.agent.close()
      else process.kill(Number(worker?.split('\0')[0]), 'SIGKILL')
      await eventually(
        () => !holders(directory).length && !existsSync(directory),
      )
    },
    90000,
  )

linux('a busy worker directory is retried and never throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'q3-busy-test-'))
  cleanup.push(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })
  const target = join(dir, 'worker')
  mkdirSync(target)
  // Removal fails while the parent is read-only, as it does for a busy file.
  chmodSync(dir, 0o500)
  setTimeout(() => chmodSync(dir, 0o700), 100)
  await removeWorkerDirectory(target)
  expect(existsSync(target)).toBe(false)
  mkdirSync(target)
  chmodSync(dir, 0o500)
  await removeWorkerDirectory(target)
  expect(existsSync(target)).toBe(true)
})

linux(
  'a project server runs and stops shell commands and leaves nothing after SIGTERM',
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'q3-serve-test-')))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const root = join(dir, 'project')
    mkdirSync(root)
    await initializeProject(root)
    await checkAssistantServer({
      command: [
        process.execPath,
        '--no-install',
        Bun.resolveSync('../../src/server/main', import.meta.dir),
      ],
      root,
      dir,
      env: {
        HOME: dir,
        TMPDIR: dir,
        PATH: '/usr/bin:/bin',
        Q3STUDIO_HOME: join(dir, 'home'),
        XDG_CONFIG_HOME: join(dir, 'config'),
        XDG_DATA_HOME: join(dir, 'data'),
        XDG_CACHE_HOME: join(dir, 'cache'),
      },
    })
  },
  180000,
)

linux(
  'a steered message joins the running SDK turn',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'one' } },
      'Adjusted.',
    ])
    const t = harness(model.url)
    const running = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const handle = t.agent.start(t.turn('Start'), {
      ...t.host,
      async execute() {
        running.resolve()
        await release.promise
        return { content: 'probed' }
      },
    })
    await running.promise
    expect(await handle.steer('STEERED-MESSAGE')).toBe(true)
    release.resolve()
    await handle.done
    expect(model.requests[0]?.body).not.toContain('STEERED-MESSAGE')
    expect(model.requests.at(-1)?.body).toContain('STEERED-MESSAGE')
  },
  90000,
)

linux(
  'an overflowing context is compacted and the summary call is metered',
  async () => {
    const model = gateway([
      {
        name: 'q3_probe',
        arguments: { value: 'one' },
        promptTokens: 5_000_000,
      },
      '## Objective\n- SUMMARY-OF-EARLIER-WORK\n\n## Next Move\n1. Continue',
      'Continued.',
    ])
    const t = harness(model.url)
    const kinds: string[] = []
    const settled: string[] = []
    await t.agent.start(t.turn('Long work'), {
      ...t.host,
      async beforeCall(kind) {
        kinds.push(kind)
      },
      usage: (kind) => void settled.push(kind),
    }).done
    expect(kinds).toContain('compaction')
    expect(settled).toEqual(kinds)
    expect(model.requests).toHaveLength(kinds.length)
    // The summary is internal to the session, not part of the reply.
    expect(t.log.text).toBe('Continued.')
    expect(model.requests.at(-1)?.body).toContain('SUMMARY-OF-EARLIER-WORK')
    // Summaries offer no tool that the primary calls do not.
    for (const request of model.requests) {
      expect(offered(request.body)).not.toContain('execute')
      expect(request.body).not.toContain('## Code Mode tools')
    }
  },
  90000,
)

linux(
  'Stop ends the shell process tree',
  async () => {
    const model = gateway([
      {
        name: 'shell',
        arguments: {
          command: 'sleep 60 & echo $! > child.pid; wait',
          description: 'Wait',
        },
      },
    ])
    const t = harness(model.url)
    const stop = new AbortController()
    const done = t.agent
      .start({ ...t.turn('Wait'), signal: stop.signal }, t.host)
      .done.catch(() => {})
    const file = join(t.root, 'child.pid')
    await eventually(
      () => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'),
    )
    const pid = Number(readFileSync(file, 'utf8'))
    stop.abort()
    await done
    await eventually(() => {
      try {
        // A zombie awaiting its parent has already ended.
        return readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
      } catch {
        return true
      }
    })
  },
  90000,
)

linux(
  'after a worker crash the next turn resumes the SDK session in a new worker',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'before-crash' } },
      { name: 'q3_probe', arguments: { value: 'during-crash' } },
      'Recovered.',
    ])
    const dir = mkdtempSync(join(tmpdir(), 'q3-crash-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const pids = join(dir, 'pids')
    const entry = join(dir, 'worker.ts')
    const worker = JSON.stringify(
      join(
        import.meta.dir,
        '../../src/server/runtime/opencode/agent-worker.ts',
      ),
    )
    writeFileSync(
      entry,
      `import { appendFileSync } from 'node:fs'
import { runAgentWorker } from ${worker}
appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')
runAgentWorker()
`,
    )
    const t = harness(model.url, entry)
    const started = () => readFileSync(pids, 'utf8').trim().split('\n')
    let calls = 0
    const failure = await t.agent
      .start(t.turn('One'), {
        ...t.host,
        async execute() {
          if (++calls === 2) process.kill(Number(started()[0]), 'SIGKILL')
          return { content: 'probed' }
        },
      })
      .done.catch((error) => error)
    expect(failure).toBeInstanceOf(AgentFailure)
    expect(failure.options.reason).toContain('stopped unexpectedly')

    const [session] = t.log.sessions
    if (!session) throw Error('No session')
    await t.agent.start(t.turn('Two', session), t.host).done
    expect(started()).toHaveLength(2)
    expect(t.log.sessions).toEqual([session, session])
    // The failed turn is not continued ahead of the new message.
    expect(model.requests).toHaveLength(3)
    expect(t.log.text).toBe('Recovered.')
    expect(model.requests.at(-1)?.body).toContain('before-crash')
    expect(model.requests.at(-1)?.body).not.toContain('server restarted')
  },
  90000,
)

linux(
  'provider refusals and worker crashes fail the turn with their cause',
  async () => {
    const model = gateway([401])
    const t = harness(model.url)
    await expect(
      t.agent.start(t.turn('One'), t.host).done,
    ).rejects.toMatchObject({ kind: 'auth' })

    const crash = join(t.dir, 'crash.ts')
    writeFileSync(crash, "process.on('message', () => process.exit(3))\n")
    const broken = harness(model.url, crash)
    const failure = await broken.agent
      .start(broken.turn('One'), broken.host)
      .done.catch((error) => error)
    expect(failure).toBeInstanceOf(AgentFailure)
    expect(failure.options.reason).toContain('stopped unexpectedly')

    const invalid = join(t.dir, 'invalid.ts')
    writeFileSync(
      invalid,
      "process.on('message', () => process.send?.({ type: 'approve' }))\nsetInterval(() => {}, 1000)\n",
    )
    const noisy = harness(model.url, invalid)
    await expect(
      noisy.agent.start(noisy.turn('One'), noisy.host).done,
    ).rejects.toMatchObject({ kind: 'interrupted' })
  },
  90000,
)
