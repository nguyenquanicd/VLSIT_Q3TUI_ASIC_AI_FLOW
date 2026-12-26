import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentFailure } from '../../src/server/assistant/agent'
import { agentRuntime } from '../../src/server/runtime/opencode/agent'
import { tryLock } from '../../src/server/runtime/opencode/agent-database'
import type { settings } from '../../src/server/workspace/settings'
import {
  cleanup,
  disposeWorkers,
  eventually,
  gateway,
  harness,
  sessionFiles,
} from './agent-worker-fixture'

const linux = test.skipIf(process.platform !== 'linux')
afterEach(disposeWorkers)

for (const where of ['another project', 'the same project'] as const)
  linux(
    `a worker for ${where} leaves a running tool alone and both turns finish`,
    async () => {
      const hold = {
        name: 'shell',
        arguments: {
          command:
            'printf x > started.txt; n=0; until [ -f release.txt ]; do n=$((n+1)); [ "$n" -lt 450 ] || exit 1; sleep 0.1; done; echo alpha',
          description: 'Wait for fixture release',
        },
      }
      // Another project streams during the tool. A restarted server waits.
      const same = where === 'the same project'
      const model = gateway(
        same ? [hold, 'First.', 'Second.'] : [hold, 'Second.', 'First.'],
      )
      const t = harness(model.url)
      const root = same ? t.root : join(t.dir, 'second')
      if (!same) mkdirSync(root)
      const config = {
        async get() {
          return { layer: 'user', connections: t.connections }
        },
      } as unknown as ReturnType<typeof settings>
      const other = agentRuntime(join(t.dir, 'user'), root, config)
      cleanup.push(() => other.close())
      const order: string[] = []
      const stop = new AbortController()
      const turn = (prompt: string) => {
        const turn = t.turn(prompt)
        return { ...turn, signal: AbortSignal.any([turn.signal, stop.signal]) }
      }
      const release = () => writeFileSync(join(t.root, 'release.txt'), '')
      const active: Promise<unknown>[] = []
      function track(done: Promise<unknown>) {
        // Keep an early worker failure observed until both turns are settled.
        void done.catch(() => {})
        active.push(done)
      }
      let second = ''
      const one = t.agent
        .start(turn('One'), t.host)
        .done.then(() => order.push('first'))
      track(one)
      try {
        await eventually(() => existsSync(join(t.root, 'started.txt')))
        let secondWorkerStarted = false
        const handle = other.start(turn('Two'), {
          ...t.host,
          scratch() {
            secondWorkerStarted = true
          },
          session() {},
          text(delta) {
            second += delta
          },
          toolEnd() {},
        })
        const two = handle.done.then(() => order.push('second'))
        track(two)
        if (same) {
          await eventually(() => secondWorkerStarted)
          // Confirm the second worker responds to IPC but has no session yet,
          // and the first still holds the shared database lock.
          expect(await handle.steer('Serialization probe.')).toBe(false)
          const database = sessionFiles(t.root).find((file) =>
            file.endsWith('.db'),
          )
          if (!database) throw Error('Missing session database.')
          const unlock = tryLock(database)
          unlock?.()
          expect(unlock).toBeUndefined()
          expect(model.requests).toHaveLength(1)
          expect(order).toEqual([])
        } else {
          // Only release the first tool after the other project has finished.
          await two
          expect(order).toEqual(['second'])
        }
        expect(t.log.ends).toEqual([])
        release()
        await Promise.all(active)
        expect(order).toEqual(same ? ['first', 'second'] : ['second', 'first'])
        expect(t.log.ends).toMatchObject([{ status: 'completed' }])
        expect(t.log.ends[0]?.output).toContain('alpha')
        expect(t.log.text).toBe('First.')
        expect(second).toBe('Second.')
      } finally {
        stop.abort()
        release()
        await Promise.allSettled(active)
      }
    },
    90000,
  )

for (const instructions of ['the same', 'changed'] as const)
  linux(
    `two conversations share one worker with ${instructions} instructions`,
    async () => {
      const call = {
        name: 'shell',
        arguments: { command: 'echo alpha', description: 'Echo' },
      }
      const same = instructions === 'the same'
      const model = gateway(
        same ? [call, 'Second.', 'First.'] : [call, 'First.', 'Second.'],
      )
      const t = harness(model.url)
      const asked = Promise.withResolvers<void>()
      const decided = Promise.withResolvers<void>()
      const order: string[] = []
      const one = t.agent
        .start(t.turn('One'), {
          ...t.host,
          async permission() {
            asked.resolve()
            await decided.promise
            return { reply: 'once' }
          },
        })
        .done.then(() => order.push('first'))
      await asked.promise
      let second = ''
      const two = t.agent
        .start(
          {
            ...t.turn('Two'),
            ...(!same && { instructions: 'OTHER-INSTRUCTIONS' }),
          },
          {
            ...t.host,
            session() {},
            text(delta) {
              second += delta
            },
          },
        )
        .done.then(() => order.push('second'))
      // The same host serves both at once. A changed one waits for the first.
      if (same) await two
      else await Bun.sleep(3000)
      expect(order).toEqual(same ? ['second'] : [])
      expect(model.requests).toHaveLength(same ? 2 : 1)
      decided.resolve()
      await Promise.all([one, two])
      expect(order).toEqual(same ? ['second', 'first'] : ['first', 'second'])
      expect(t.log.ends).toMatchObject([{ status: 'completed' }])
      expect(t.log.ends[0]?.output).toContain('alpha')
      expect(second).toBe('Second.')
    },
    90000,
  )

linux(
  'a failing conversation leaves the command and worker of another alone',
  async () => {
    const model = gateway([
      {
        name: 'shell',
        arguments: {
          command: 'printf x > started.txt; sleep 6; echo alpha',
          description: 'Wait',
        },
      },
      401,
      'First.',
    ])
    const t = harness(model.url)
    const one = t.agent.start(t.turn('One'), t.host).done
    await eventually(() => existsSync(join(t.root, 'started.txt')))
    await expect(
      t.agent.start(t.turn('Two'), { ...t.host, session() {} }).done,
    ).rejects.toMatchObject({ kind: 'auth' })
    await one
    expect(t.log.ends).toMatchObject([{ status: 'completed' }])
    expect(t.log.ends[0]?.output).toContain('alpha')
    expect(t.log.text).toBe('First.')
  },
  90000,
)

linux(
  'a worker that ignores Stop is killed with all it started, and turns retry',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-deaf-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const pids = join(dir, 'pids')
    const entry = join(dir, 'worker.ts')
    // One child stays in the worker's tree; the other leaves its group.
    writeFileSync(
      entry,
      `import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
process.on('message', (message) => {
  if (message.type !== 'turn') return
  if (message.turn.prompt === 'Again')
    return process.send({ type: 'done', id: message.id })
  const near = spawn('sleep', ['60'], { stdio: 'ignore' })
  const apart = spawn('sleep', ['60'], { stdio: 'ignore', detached: true, env: {} })
  appendFileSync(${JSON.stringify(pids)}, [process.pid, near.pid, apart.pid].join('\\n') + '\\n')
})
process.on('disconnect', () => process.exit(0))
`,
    )
    const t = harness('http://127.0.0.1:1', entry)
    const started = () =>
      existsSync(pids)
        ? readFileSync(pids, 'utf8').trim().split('\n').map(Number)
        : []
    const stop = new AbortController()
    const one = t.agent
      .start({ ...t.turn('One'), signal: stop.signal }, t.host)
      .done.catch((error) => error)
    const two = t.agent
      .start(t.turn('Two'), t.host)
      .done.catch((error) => error)
    await eventually(() => started().length === 6)
    stop.abort(Error('STOPPED'))
    expect((await one).message).toBe('STOPPED')
    const other = await two
    expect(other).toBeInstanceOf(AgentFailure)
    expect(other.options.reason).toContain('stopped unexpectedly')
    await eventually(() =>
      started().every((pid) => {
        try {
          return readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
        } catch {
          return true
        }
      }),
    )
    await t.agent.start(t.turn('Again'), t.host).done
  },
  90000,
)
