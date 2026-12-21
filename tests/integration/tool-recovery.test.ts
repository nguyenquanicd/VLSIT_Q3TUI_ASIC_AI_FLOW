import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  runProcess,
  UnresolvedTermination,
} from '../../src/server/runtime/tools/process'
import { ensureStopped } from '../../src/server/runtime/tools/recovery'
import { discoverProject } from '../../src/server/workspace/project'
import { setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')

test('only complete termination evidence for the recorded checkout releases a call', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'q3-evidence-'))
  const owner = {
    directory,
    executionId: 'exec',
    callId: 'call',
    worktree: join(directory, 'tree'),
  }
  const proof = crypto.randomUUID()
  const identity = {
    ...owner,
    pid: 2147483647,
    start: `${crypto.randomUUID()}/123`,
    nonce: createHash('sha256').update(proof).digest('hex'),
  }
  const supervisor = join(directory, 'supervisor.json')
  const receipt = join(directory, 'stopped.json')
  try {
    expect(await ensureStopped(owner)).toBe(false)
    writeFileSync(supervisor, JSON.stringify(identity))
    expect(await ensureStopped(owner)).toBe(false)
    expect(existsSync(join(directory, `stop-${identity.nonce}`))).toBe(false)
    for (const data of [
      '{',
      JSON.stringify(identity),
      JSON.stringify({ ...identity, proof: 'wrong' }),
    ]) {
      writeFileSync(receipt, data)
      expect(await ensureStopped(owner)).toBe(false)
    }
    const malformed = { ...identity, start: 'unknown' }
    writeFileSync(supervisor, JSON.stringify(malformed))
    writeFileSync(receipt, JSON.stringify({ ...malformed, proof }))
    expect(await ensureStopped(owner)).toBe(false)
    writeFileSync(supervisor, JSON.stringify(identity))
    writeFileSync(receipt, JSON.stringify({ ...identity, proof }))
    expect(await ensureStopped({ ...owner, worktree: directory })).toBe(false)
    expect(await ensureStopped(owner)).toBe(true)
    rmSync(supervisor)
    expect(await ensureStopped(owner)).toBe(false)
    const commitment = join(directory, 'launch.sha256')
    writeFileSync(
      commitment,
      createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    )
    expect(await ensureStopped(owner)).toBe(true)
    writeFileSync(receipt, JSON.stringify({ ...identity, pid: 123, proof }))
    expect(await ensureStopped(owner)).toBe(false)
    rmSync(receipt)
    expect(await ensureStopped(owner)).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

linux(
  'supervisor loss cannot leave a call waiting for a surviving writer to close stdout',
  async () => {
    const t = await setup('/bin/true')
    const directory = t.root
    const owner = {
      directory,
      worktree: directory,
      executionId: 'test',
      callId: 'test',
    }
    const done = join(directory, 'done')
    const ready = join(directory, 'ready')
    try {
      const call = runProcess({
        owner,
        argv: [
          '/bin/sh',
          '-c',
          'touch ready; for i in $(seq 1 100); do test -f done && break; sleep 0.1; done; touch finished',
        ],
        cwd: directory,
        env: { PATH: '/usr/bin:/bin' },
        signal: new AbortController().signal,
        output() {},
      }).catch((error) => error)
      await until(() => existsSync(ready))
      const { pid } = JSON.parse(
        readFileSync(join(directory, 'supervisor.json'), 'utf8'),
      )
      process.kill(pid, 'SIGKILL')
      expect(await Promise.race([call, Bun.sleep(2000)])).toBeInstanceOf(
        UnresolvedTermination,
      )
      expect(await ensureStopped(owner)).toBe(false)
    } finally {
      writeFileSync(done, '')
      if (existsSync(ready))
        await until(() => existsSync(join(directory, 'finished')))
      await t.close()
    }
  },
  30000,
)

linux(
  'Resume holds only the affected checkout until the matching receipt arrives',
  async () => {
    const t = await setup('/bin/sleep 30')
    try {
      await t.trust()
      const id = await t.start()
      const latest = () => t.state.executions.get(id)
      await until(() => !!t.state.tools.live()[0]?.ramBytes)
      await t.c.execution.pause(id)
      const [call] = t.state.tools.calls()
      if (!call) throw Error('No paused call.')
      const receipt = join(
        t.root,
        '.q3studio',
        'state',
        'executions',
        id,
        'tools',
        call.id,
        'stopped.json',
      )
      renameSync(receipt, `${receipt}.pending`)
      // A failed checkpoint can leave a running row after its job has exited.
      t.state.tools.putCall({ ...call, status: 'running', endedAt: null })
      await t.c.execution.resume(id)
      expect(latest().state.execution.status).toBe('blocked')
      expect(t.state.tools.calls()).toHaveLength(1)
      expect(latest().state.steps[call.stepId]?.reason).toContain(call.id)
      expect(t.state.tools.call(call.id).status).toBe('unresolved')
      expect(() => t.state.tools.assertWritable(call.worktree)).toThrow()
      await t.c.execution.pause(id)
      await t.c.execution.resume(id)
      await until(() => latest().state.execution.status === 'blocked')
      expect(t.state.tools.calls()).toHaveLength(1)
      expect(t.state.tools.call(call.id).waitReason).toContain(call.worktree)
      expect(latest().state.steps[call.stepId]?.reason).toContain(call.id)
      expect(
        latest().activities.some(
          (a) => a.toolCallId === call.id && a.message.includes(call.worktree),
        ),
      ).toBe(true)
      expect(() => t.state.tools.assertWritable(call.worktree)).toThrow()
      t.state.tools.assertWritable(`${call.worktree}-independent`)
      await t.c.execution.pause(id)
      renameSync(`${receipt}.pending`, receipt)
      await t.c.execution.resume(id)
      await until(() => t.state.tools.calls().length === 2)
      expect(t.state.tools.live()[0]?.retryOf).toBe(call.id)
      expect(t.state.tools.call(call.id).status).toBe('interrupted')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'reopen after SIGKILL recovers a running call without replaying a completed task',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-restart-'))
    const fixture = new URL('./runtime-fixture.ts', import.meta.url).href
    const script = `
    import {setup,until} from ${JSON.stringify(fixture)}
    const t=await setup("/bin/sh -c 'if test -e marker; then echo second; sleep 60; else touch marker; echo first; fi'",'    cwd: .\\n', ['---','schema_version: 1','version: "1.0.0"','description: Test','tasks:',
      '  - first:', '      type: tool','      tool: lint',
      '  - second:', '      type: tool','      tool: lint','---',''].join('\\n'))
    await t.trust()
    const id=await t.start()
    await until(()=>t.state.tools.calls().length===2 && !!t.state.tools.live()[0]?.lastLogAt)
    await Bun.write(process.env.TMPDIR+'/project',JSON.stringify({root:t.root,id,call:t.state.tools.live()[0].id}))
    await Bun.sleep(60000)
  `
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, TMPDIR: dir },
      stderr: 'inherit',
      stdout: 'ignore',
    })
    const old = process.env.Q3STUDIO_HOME
    try {
      const marker = join(dir, 'project')
      await until(() => existsSync(marker) || child.exitCode !== null)
      const { root, id, call } = JSON.parse(readFileSync(marker, 'utf8'))
      child.kill('SIGKILL')
      await child.exited
      process.env.Q3STUDIO_HOME = join(root, 'user')
      const project = await discoverProject(root)
      const state = ProjectState.open(root)
      const socket = join(dir, 'reopen.sock')
      const server = serveProject(socket, project, state, () => {}, 15000)
      try {
        const c = await connectProject(socket)
        try {
          await c.getSnapshot()
          expect(state.executions.get(id).state.execution.status).toBe('paused')
          expect(state.tools.call(call).status).toBe('interrupted')
          const observer = await connectProject(socket)
          try {
            await observer.getSnapshot()
            expect(state.tools.calls()).toHaveLength(2)
            expect(state.executions.get(id).state.execution.status).toBe(
              'paused',
            )
          } finally {
            await observer.close()
          }
          await c.execution.resume(id)
          await expect(c.execution.resume(id)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          await until(() => state.tools.calls().length === 3)
          expect(state.tools.live()[0]?.retryOf).toBe(call)
          expect(
            state.tools.calls().filter((c) => c.status === 'completed'),
          ).toHaveLength(1)
        } finally {
          await c.close()
        }
      } finally {
        await server.stop(true)
        state.close()
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await child.exited
      if (old === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = old
      rmSync(dir, { recursive: true, force: true })
    }
  },
  45000,
)

linux(
  'a held interrupt requires explicit Retry and leaves an independent worktree runnable',
  async () => {
    const other = `---
schema_version: 1
version: "1.0.0"
description: Independent
tasks:
  - verify:
      type: tool
      tool: lint
---
`
    const t = await setup(
      '/bin/sleep 60',
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      undefined,
      other,
    )
    try {
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.tools.live().filter((c) => c.ramBytes).length === 2,
      )
      const [first, second] = t.state.tools.live()
      if (!first || !second) throw Error('Missing parallel calls.')
      await t.c.tools.interrupt(first.id)
      await t.c.execution.pause(id)
      const call = t.state.tools.call(first.id)
      const dir = join(
        t.root,
        '.q3studio',
        'state',
        'executions',
        id,
        'tools',
        call.id,
      )
      const file = join(dir, 'stopped.json')
      const receipt = readFileSync(file)
      writeFileSync(file, readFileSync(join(dir, 'supervisor.json')))
      t.state.tools.putCall({
        ...call,
        status: 'unresolved',
        endedAt: null,
        actions: [],
      })
      await t.c.execution.resume(id)
      await until(() =>
        t.state.tools.live().some((c) => c.retryOf === second.id),
      )
      expect(t.state.tools.call(first.id).status).toBe('unresolved')
      await expect(t.c.tools.retry(first.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      writeFileSync(file, receipt)
      const retry = await t.c.tools.retry(first.id)
      expect(retry.retryOf).toBe(first.id)
      expect(t.state.tools.live().some((c) => c.retryOf === second.id)).toBe(
        true,
      )
    } finally {
      await t.close()
    }
  },
  45000,
)
