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
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun, TaskInvocation } from '../../src/api/execution'
import type { ToolCallDetails } from '../../src/api/tools'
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
  'reopen after SIGKILL recovers two worktrees without replaying a completed task',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-restart-'))
    const fixture = new URL('./runtime-fixture.ts', import.meta.url).href
    const marker = join(dir, 'project')
    const statusPath = join(dir, 'status')
    const lint = `/bin/sh -c 'echo running; exec /bin/sleep 60'`
    const prepare = `/bin/sh -c 'echo prepared >> prepared.txt'`
    const config = `    cwd: .
  prepare:
    cwd: .
    cmd: ${JSON.stringify(prepare)}
execution:
  max_parallel_worktrees: 2
`
    const header = '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test'
    const primary = `${header}
outputs:
  prepared: {paths: [prepared.txt]}
tasks:
  - prepare: {type: tool, tool: prepare, write: [prepared]}
  - hold: {type: tool, tool: lint}
---
`
    const independent = `${header}
tasks:
  - hold: {type: tool, tool: lint}
---
`
    const script = `
    import { renameSync, writeFileSync } from 'node:fs'
    import { setup, until } from ${JSON.stringify(fixture)}
    function publish(path, json) {
      writeFileSync(path + '.pending', json)
      renameSync(path + '.pending', path)
    }
    const statusPath = ${JSON.stringify(statusPath)}
    let lastStatus
    function report(status) {
      const json = JSON.stringify(status)
      if (json !== lastStatus) {
        publish(statusPath, json)
        lastStatus = json
      }
    }
    report({ phase: 'setup' })
    const t = await setup(${JSON.stringify(lint)}, ${JSON.stringify(config)},
      ${JSON.stringify(primary)}, ${JSON.stringify(independent)})
    for (const tool of ['lint', 'prepare']) {
      const source = 'tool:' + tool
      const check = (await t.c.tools.check()).find((c) => c.tool === tool)
      report({ phase: 'trust', tool, status: check?.status ?? 'missing' })
      if (check?.status !== 'untrusted' || check.source !== source) process.exit(1)
      const denied = await t.observer.workspace
        .trustExternalSource(source, check.revision)
        .then(() => false, (error) => error?.code === 'PERMISSION_DENIED')
      report({ phase: 'observer-refusal', tool, denied })
      if (!denied) process.exit(1)
      await t.c.workspace.trustExternalSource(source, check.revision)
    }
    report({ phase: 'start' })
    const id = await t.start()
    const { tools, executions } = t.state
    await until(() => {
      const live = tools.live()
      const { state } = executions.get(id)
      report({
        phase: 'readiness',
        execution: state.execution.status,
        steps: Object.values(state.steps).map((step) => step.status),
        calls: tools.calls().slice(0, 5).map((call) => ({
          tool: call.tool, status: call.status, logged: !!call.lastLogAt,
        })),
      })
      return live.length === 2
        && new Set(live.map((c) => c.stepId)).size === 2
        && live.every((c) => c.status === 'running' && c.lastLogAt)
    })
    const live = tools.live()
    const prepared = tools.calls().find((c) => c.tool === 'prepare')
    if (prepared?.status !== 'completed') throw Error('No completed preparation.')
    const completed = tools.invocation(prepared.taskInvocationId)
    if (completed.status !== 'completed') throw Error('Preparation not checkpointed.')
    const record = executions.get(id)
    const runs = record.runs.map(({ id, stepId, workId, revision, worktree }) => ({
      id, stepId, workId, revision, worktree,
      head: t.git('-C', worktree, 'rev-parse', 'HEAD').toString().trim(),
    }))
    const marker = ${JSON.stringify(marker)}
    publish(marker, JSON.stringify({
      root: t.root, id, revision: record.target.commit, runs, live, prepared, completed,
    }))
    await Bun.sleep(60000)
  `
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, TMPDIR: dir },
      stderr: 'ignore',
      stdout: 'ignore',
    })
    const old = process.env.Q3STUDIO_HOME
    try {
      await until(() => existsSync(marker) || child.exitCode !== null).catch(
        () => false,
      )
      if (!existsSync(marker))
        throw Error(
          `Child did not publish crash readiness: ${
            existsSync(statusPath)
              ? readFileSync(statusPath, 'utf8')
              : 'no status reported'
          }`,
        )
      const { root, id, revision, runs, live, prepared, completed } =
        JSON.parse(readFileSync(marker, 'utf8')) as {
          root: string
          id: string
          revision: string
          runs: (Pick<
            StepRun,
            'id' | 'stepId' | 'workId' | 'revision' | 'worktree'
          > & {
            head: string
          })[]
          live: ToolCallDetails[]
          prepared: ToolCallDetails
          completed: TaskInvocation
        }
      child.kill('SIGKILL')
      await child.exited
      const signal = child.signalCode
      if (signal === null) throw Error('Crash fixture exited without a signal.')
      expect(['SIGKILL', constants.signals.SIGKILL]).toContain(signal)
      process.env.Q3STUDIO_HOME = join(root, 'user')
      const project = await discoverProject(root)
      const state = ProjectState.open(root)
      const socket = join(dir, 'reopen.sock')
      const server = serveProject(socket, project, state, () => {}, 15000)
      function confirmIdentities() {
        const record = state.executions.get(id)
        expect(record.target.commit).toBe(revision)
        expect(record.runs).toHaveLength(2)
        for (const { head, ...run } of runs) {
          expect(head).toBe(revision)
          expect(run.revision).toBe(revision)
          expect(state.executions.run(run.id)).toMatchObject(run)
          expect(record.state.steps[run.stepId]?.currentRunId).toBe(run.id)
          expect(existsSync(join(run.worktree, '.git'))).toBe(true)
        }
      }
      function confirmPreparation() {
        expect(state.tools.invocation(completed.id)).toEqual(completed)
        expect(completed.toolCallIds).toEqual([prepared.id])
        expect(state.tools.call(prepared.id)).toEqual(prepared)
        expect(prepared.exitCode).toBe(0)
        expect(
          readFileSync(join(prepared.worktree, 'prepared.txt'), 'utf8'),
        ).toBe('prepared\n')
      }
      try {
        const c = await connectProject(socket)
        try {
          await c.getSnapshot()
          expect(runs.map((r) => r.stepId).sort()).toEqual([
            'chip.chip',
            'verify.verify',
          ])
          for (const key of ['id', 'workId', 'worktree'] as const)
            expect(new Set(runs.map((r) => r[key])).size).toBe(2)
          confirmIdentities()
          confirmPreparation()
          expect(state.executions.get(id).state.execution.status).toBe('paused')
          expect(live).toHaveLength(2)
          for (const original of live) {
            expect(state.tools.call(original.id).status).toBe('interrupted')
            const run = runs.find((r) => r.stepId === original.stepId)
            if (!run) throw Error('Missing step run for the interrupted call.')
            expect(original.worktree).toBe(run.worktree)
            expect(
              state.tools.invocation(original.taskInvocationId),
            ).toMatchObject({
              stepRunId: run.id,
              status: 'paused',
              toolCallIds: [original.id],
            })
            const directory = join(
              root,
              '.q3studio',
              'state',
              'executions',
              id,
              'tools',
              original.id,
            )
            // Verify the server already obtained proof, without requesting a stop.
            expect(existsSync(join(directory, 'stopped.json'))).toBe(true)
            expect(
              await ensureStopped({
                directory,
                executionId: id,
                callId: original.id,
                worktree: run.worktree,
              }),
            ).toBe(true)
          }
          const observer = await connectProject(socket)
          try {
            await observer.getSnapshot()
            expect(
              state.tools
                .calls()
                .map((c) => c.id)
                .sort(),
            ).toEqual([prepared.id, ...live.map((c) => c.id)].sort())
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
          await until(() =>
            live.every((original) =>
              state.tools
                .live()
                .some((c) => c.retryOf === original.id && c.lastLogAt),
            ),
          )
          const calls = state.tools.calls()
          expect(calls).toHaveLength(5)
          for (const original of live) {
            const replacements = calls.filter((c) => c.retryOf === original.id)
            expect(replacements).toHaveLength(1)
            const [replacement] = replacements
            if (!replacement) throw Error('Missing replacement call.')
            expect(replacement).toMatchObject({
              executionId: id,
              stepId: original.stepId,
              taskInvocationId: original.taskInvocationId,
              worktree: original.worktree,
            })
            expect(
              state.tools.invocation(original.taskInvocationId).toolCallIds,
            ).toEqual([original.id, replacement.id])
          }
          confirmIdentities()
          confirmPreparation()
          expect(
            calls.filter((c) => c.status === 'completed').map((c) => c.id),
          ).toEqual([prepared.id])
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
