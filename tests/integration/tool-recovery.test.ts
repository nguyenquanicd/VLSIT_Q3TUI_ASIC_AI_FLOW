import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun, TaskInvocation } from '../../src/api/execution'
import type { ConnectionInfo } from '../../src/api/settings'
import type { ToolCallDetails } from '../../src/api/tools'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { ModelFailure } from '../../src/server/runtime/models/types'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import {
  runProcess,
  UnresolvedTermination,
} from '../../src/server/runtime/tools/process'
import { ensureStopped } from '../../src/server/runtime/tools/recovery'
import { discoverProject } from '../../src/server/workspace/project'
import { restoreUserHome } from '../fixtures/home'
import { setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')

const rtlEdit = `/bin/sh -c 'echo "wire ready;" >> design.v'`
const rtlText = 'wire ready;\n'
const rtlStep = `---
schema_version: 1
version: "1.0.0"
description: Review a recorded RTL edit
gate: manual
model: team/vendor/model
outputs:
  rtl: {paths: [design.v]}
tasks:
  - edit: {type: tool, tool: lint, write: [rtl]}
  - inspect: {type: llm, output_format: text, read: [rtl]}
---
<!-- inspect -->
Inspect the edited RTL.
<!-- /inspect -->
`
const rtlReply = { text: 'Checked.', tokens: { input: 2, output: 1 } }

function recordedEdit(state: ProjectState, executionId: string) {
  const { runs } = state.executions.get(executionId)
  expect(runs).toHaveLength(1)
  const [run] = runs
  if (!run) throw Error('Missing RTL step run.')
  const invocations = state.tools.invocations(run.id)
  expect(invocations).toHaveLength(2)
  const [edit, model] = invocations
  if (!edit || !model) throw Error('Missing RTL task invocations.')
  expect(edit).toMatchObject({
    type: 'tool',
    status: 'completed',
    stepRunId: run.id,
  })
  expect(model).toMatchObject({ type: 'llm', stepRunId: run.id })
  const calls = state.tools.calls()
  expect(calls).toHaveLength(1)
  const [call] = calls
  if (!call) throw Error('Missing recorded RTL edit.')
  expect(edit.toolCallIds).toEqual([call.id])
  expect(call).toMatchObject({
    executionId,
    taskInvocationId: edit.id,
    worktree: run.worktree,
    status: 'completed',
    exitCode: 0,
  })
  expect(readFileSync(join(run.worktree, 'design.v'), 'utf8')).toBe(rtlText)
  return { run, edit, model, call }
}

function expectRtlPrompt(
  prompt: string,
  saved: ReturnType<typeof recordedEdit>,
) {
  const { run, edit, model, call } = saved
  const context = JSON.parse(prompt)
  expect(context).toMatchObject({
    kind: 'invocation',
    work_id: run.workId,
    step: run.stepId,
    flow_execution_id: run.executionId,
    workspace: { worktree_id: run.workId, head_revision: run.revision },
    access: { read: ['rtl'], write: [] },
    assignment: {
      step_run_id: run.id,
      invocation_id: model.id,
      task_id: 'inspect',
    },
  })
  expect(context.assignment.inputs).toEqual([
    { artifact_id: 'rtl', files: [{ path: 'design.v', content: rtlText }] },
  ])
  expect(context.access.tools).toContain('read_evidence')
  expect(context.evidence).toEqual([
    {
      kind: 'tool',
      flow_execution_id: run.executionId,
      step_run_id: run.id,
      invocation_id: edit.id,
      task_id: 'edit',
      worktree_id: run.workId,
      revision: run.revision,
      ref: call.id,
      tool_call_id: call.id,
      report_refs: [`report:${call.id}:0`],
      log_ref: `log:${call.id}`,
      tool: 'lint',
      exit_code: 0,
      errors: call.errors,
      warnings: call.warnings,
    },
  ])
}

function expectRtlContinuation(
  state: ProjectState,
  saved: ReturnType<typeof recordedEdit>,
  prompts: string[],
) {
  const { run, edit, model, call } = saved
  const after = recordedEdit(state, run.executionId)
  expect(after.run).toMatchObject({
    id: run.id,
    workId: run.workId,
    revision: run.revision,
    worktree: run.worktree,
  })
  expect(after.edit).toEqual(edit)
  expect(after.call).toEqual(call)
  expect(after.model).toMatchObject({ id: model.id, status: 'completed' })
  expect(prompts).toHaveLength(2)
  for (const prompt of prompts) expectRtlPrompt(prompt, saved)
  const attempts = state.usage.executionCalls(run.executionId)
  const checkpoint = state.models.get(model.id)
  if (!checkpoint) throw Error('Missing completed model checkpoint.')
  expect(attempts).toHaveLength(2)
  expect(new Set(attempts.map((attempt) => attempt.id)).size).toBe(2)
  for (const attempt of attempts)
    expect(attempt).toMatchObject({
      owner: 'step',
      requestId: checkpoint.requestId,
      sessionId: state.session.id,
      executionId: run.executionId,
      stepRunId: run.id,
      taskInvocationId: model.id,
      connectionId: 'team',
      modelId: 'vendor/model',
    })
}

linux.each(['interrupted', 'auth'] as const)(
  'an active model invocation reuses its recorded tool result after %s',
  async (kind) => {
    const prompts: string[] = []
    let complete: ((info: ConnectionInfo) => void) | undefined
    let connected: ConnectionInfo | undefined
    const worker =
      kind === 'auth'
        ? spyOn(subscriptions, 'subscriptionSessions').mockImplementation(
            (_home, settled) => {
              complete = settled
              return {
                async begin() {
                  throw Error('Unexpected subscription sign-in.')
                },
                async discover() {
                  throw Error('Unexpected passive subscription discovery.')
                },
                state: (info) =>
                  connected && info.id === connected.id
                    ? {
                        info: connected,
                        models: ['vendor/model'],
                        reasoning: [],
                        get attemptId(): never {
                          throw Error(
                            'Unexpected exact subscription status request',
                          )
                        },
                        async cancel() {},
                      }
                    : undefined,
                async cancel(_id, exact) {
                  if (exact)
                    throw Error('Unexpected exact subscription cancellation')
                },
                async close() {},
              }
            },
          )
        : undefined
    let fixture: Awaited<ReturnType<typeof setup>> | undefined
    try {
      const t = await setup(
        rtlEdit,
        '    cwd: .\n',
        rtlStep,
        false,
        '',
        async ({ connectionId, modelId, prompt }) => {
          expect([connectionId, modelId]).toEqual(['team', 'vendor/model'])
          prompts.push(prompt)
          if (prompts.length === 1) throw new ModelFailure(kind)
          return rtlReply
        },
      )
      fixture = t
      const home = join(t.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: chatgpt}}}\n',
      )
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      if (kind === 'auth') {
        await until(
          () =>
            current().state.execution.status === 'waiting' &&
            current().runs.some((run) =>
              t.state.tools
                .invocations(run.id)
                .some(
                  (invocation) =>
                    invocation.heldRequest?.action === 'reconnect',
                ),
            ),
        )
        const saved = recordedEdit(t.state, id)
        const { items } = await t.observer.execution.listInvocations({
          stepRunId: saved.run.id,
        })
        expect(items.at(-1)).toMatchObject({
          id: saved.model.id,
          heldRequest: { action: 'reconnect', connectionId: 'team' },
        })
        const usage = await t.observer.usage.listCalls({
          scope: 'project',
          executionId: id,
        })
        expect(usage.items).toHaveLength(1)
        expect(prompts).toHaveLength(1)
        if (!complete) throw Error('Missing synthetic reconnect callback.')
        connected = {
          id: 'team',
          provider: 'chatgpt',
          method: 'chatgpt',
          status: 'connected',
        }
        complete(connected)
      }
      await until(() => {
        const record = current()
        const run = record.runs[0]
        return (
          record.state.steps['chip.chip']?.status === 'waiting' &&
          !!run &&
          t.state.tools.invocations(run.id).at(-1)?.status === 'completed'
        )
      })
      const saved = recordedEdit(t.state, id)
      expect(t.state.models.get(saved.model.id)?.retries).toBe(
        kind === 'interrupted' ? 1 : 0,
      )
      expectRtlContinuation(t.state, saved, prompts)
      expect(await t.observer.tools.getCall(saved.call.id)).toEqual(saved.call)
      const result = await t.c.review.getResult({ stepRunId: saved.run.id })
      expect(result.canApprove).toBe(true)
    } finally {
      try {
        await fixture?.close()
      } finally {
        worker?.mockRestore()
      }
    }
  },
  45000,
)

linux.each(['auth', 'quota'] as const)(
  'a crash during a model %s hold requires Resume without tool replay',
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-rtl-restart-'))
    const marker = join(dir, 'held.json')
    const fixture = new URL('./runtime-fixture.ts', import.meta.url).href
    const types = new URL(
      '../../src/server/runtime/models/types.ts',
      import.meta.url,
    ).href
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
        import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        import { setup, until } from ${JSON.stringify(fixture)}
         import { ModelFailure } from ${JSON.stringify(types)}
         const marker = ${JSON.stringify(marker)}
         const kind = ${JSON.stringify(kind)}
         const action = kind === 'auth' ? 'reconnect' : 'wait'
         const prompts = []
         let reset
        const t = await setup(
          ${JSON.stringify(rtlEdit)}, '    cwd: .\\n',
          ${JSON.stringify(rtlStep)}, false, '', async ({ connectionId, modelId, prompt }) => {
             if (connectionId !== 'team' || modelId !== 'vendor/model')
               throw Error('Unexpected model selection.')
             prompts.push(prompt)
             reset = kind === 'quota' ? new Date(Date.now() + 5000).toISOString() : undefined
             throw new ModelFailure(kind, reset)
          },
        )
        const home = join(t.root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: chatgpt}}}\\n',
        )
        await t.trust()
        const id = await t.start()
        await until(() => {
          const record = t.state.executions.get(id)
          const run = record.runs[0]
          if (!run || record.state.steps[run.stepId]?.status !== 'waiting')
            return false
          const invocation = t.state.tools.invocations(run.id).at(-1)
           return invocation?.heldRequest?.action === action
             && t.state.models.get(invocation.id)?.held?.action === action
         })
         writeFileSync(marker + '.pending', JSON.stringify({ root: t.root, id, prompts, reset }))
        renameSync(marker + '.pending', marker)
        await Bun.sleep(60000)
        `,
      ],
      {
        env: { ...process.env, TMPDIR: dir },
        stdout: 'ignore',
        stderr: 'pipe',
      },
    )
    const stderr = new Response(child.stderr).text()
    const old = process.env.Q3STUDIO_HOME
    try {
      await until(() => existsSync(marker) || child.exitCode !== null)
      if (!existsSync(marker))
        throw Error(
          `Child exited before persisting the RTL hold: ${await stderr}`,
        )
      const { root, id, prompts, reset } = JSON.parse(
        readFileSync(marker, 'utf8'),
      ) as {
        root: string
        id: string
        prompts: string[]
        reset?: string
      }
      expect(prompts).toHaveLength(1)
      child.kill('SIGKILL')
      await child.exited
      const signal = child.signalCode
      if (signal === null) throw Error('RTL child exited without a signal.')
      expect(['SIGKILL', constants.signals.SIGKILL]).toContain(signal)
      const home = join(root, 'user')
      process.env.Q3STUDIO_HOME = home
      const project = await discoverProject(root)
      const state = ProjectState.open(root)
      const info: ConnectionInfo = {
        id: 'team',
        provider: 'chatgpt',
        method: 'chatgpt',
        status: 'connected',
      }
      const session = {
        info,
        models: ['vendor/model'],
        reasoning: [],
        get attemptId(): never {
          throw Error('Unexpected exact subscription status request')
        },
        async cancel() {},
      }
      let restored = false
      let complete: ((value: ConnectionInfo) => void) | undefined
      const worker = spyOn(
        subscriptions,
        'subscriptionSessions',
      ).mockImplementation((_home, settled) => {
        complete = settled
        return {
          async begin() {
            throw Error('Unexpected subscription sign-in.')
          },
          async discover() {
            throw Error('Unexpected passive subscription discovery.')
          },
          state(candidate) {
            return restored && candidate.id === info.id ? session : undefined
          },
          async cancel(_id, exact) {
            if (exact) throw Error('Unexpected exact subscription cancellation')
          },
          async close() {},
        }
      })
      try {
        const saved = recordedEdit(state, id)
        expectRtlPrompt(prompts[0] ?? '', saved)
        const checkpoint = state.models.get(saved.model.id)
        if (!checkpoint || !saved.model.heldRequest)
          throw Error('Missing durable reconnect hold.')
        expect(checkpoint.held).toEqual(saved.model.heldRequest)
        expect(checkpoint.held).toMatchObject({
          action: kind === 'auth' ? 'reconnect' : 'wait',
          connectionId: info.id,
          requestId: checkpoint.requestId,
          ...(kind === 'quota' ? { retryAt: reset, quotaResetAt: reset } : {}),
        })
        const before = state.usage.executionCalls(id)
        expect(before).toHaveLength(1)
        const [heldAttempt] = before
        if (!heldAttempt) throw Error('Missing held model attempt.')
        const socket = join(dir, 'rtl-reopen.sock')
        const server = serveProject(
          socket,
          project,
          state,
          () => {},
          15000,
          async ({ connectionId, modelId, prompt }) => {
            expect([connectionId, modelId]).toEqual(['team', 'vendor/model'])
            prompts.push(prompt)
            return rtlReply
          },
        )
        try {
          const c = await connectProject(socket)
          try {
            await c.getSnapshot()
            const current = () => state.executions.get(id).state
            const recovered = current().execution
            expect(recovered.status, recovered.reason).toBe('paused')
            if (kind === 'auth') {
              if (!complete)
                throw Error('Missing synthetic reconnect callback.')
              restored = true
              complete(info)
              await until(
                () =>
                  current().steps[saved.run.stepId]?.status === 'pending' &&
                  !state.models.get(saved.model.id)?.held &&
                  !state.tools.invocation(saved.model.id).heldRequest,
              )
            } else {
              if (!reset) throw Error('Missing persisted quota reset.')
              expect(await c.usage.getQuota(info.id)).toEqual({
                status: 'exhausted',
                resetAt: reset,
              })
              await Bun.sleep(Math.max(0, Date.parse(reset) - Date.now() + 25))
              const { items } = await c.execution.listInvocations({
                stepRunId: saved.run.id,
              })
              expect(items.at(-1)?.heldRequest).toEqual(checkpoint.held)
              expect((await c.execution.getState(id)).execution.status).toBe(
                'paused',
              )
            }
            expect(current().execution.status).toBe('paused')
            expect(prompts).toHaveLength(1)
            expect(state.usage.executionCalls(id)).toEqual(before)
            expect(recordedEdit(state, id).call).toEqual(saved.call)
            await c.execution.resume(id)
            await until(
              () =>
                current().steps[saved.run.stepId]?.status === 'waiting' &&
                state.tools.invocation(saved.model.id).status === 'completed',
            )
            expect(state.models.get(saved.model.id)?.requestId).toBe(
              checkpoint.requestId,
            )
            expect(state.usage.executionCalls(id)).toContainEqual(heldAttempt)
            expectRtlContinuation(state, saved, prompts)
            expect(await c.tools.getCall(saved.call.id)).toEqual(saved.call)
          } finally {
            await c.close()
          }
        } finally {
          await server.stop(true)
        }
      } finally {
        worker.mockRestore()
        state.close()
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await child.exited
      await stderr
      restoreUserHome(old)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  45000,
)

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
      restoreUserHome(old)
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
      const { c, observer } = t
      const { execution, tools } = observer
      const { steps } = await execution.getState(id)
      const runId = steps[first.stepId]?.currentRunId
      if (!runId) throw Error('Missing affected STEP run.')
      expect(second.stepId).not.toBe(first.stepId)
      expect(second.worktree).not.toBe(first.worktree)
      await c.tools.interrupt(first.id)
      await c.execution.pause(id)
      const call = await tools.getCall(first.id)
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
      const expectNoReplacement = async () => {
        const { items } = await execution.listInvocations({ stepRunId: runId })
        expect(items).toMatchObject([
          { id: first.taskInvocationId, toolCallIds: [first.id] },
        ])
        const active = await tools.listCalls()
        const { items: history } = await tools.listHistory()
        expect(
          [...active, ...history].some((row) => row.retryOf === first.id),
        ).toBe(false)
      }
      async function waitForReplacement(originalId: string) {
        const signal = AbortSignal.timeout(8000)
        while (true) {
          const peer = (await tools.listCalls({ signal })).find(
            (row) => row.retryOf === originalId && row.status === 'running',
          )
          if (peer) return peer
          await Bun.sleep(25)
        }
      }
      const peer = await (async () => {
        // The original process was stopped. Simulate missing proof without
        // killing a supervisor or leaving a live writer in the checkout.
        try {
          writeFileSync(file, readFileSync(join(dir, 'supervisor.json')))
          t.state.tools.putCall({
            ...call,
            status: 'unresolved',
            endedAt: null,
            actions: [],
          })
          await c.execution.resume(id)
          const peer = await waitForReplacement(second.id)
          expect(peer).toMatchObject({
            executionId: id,
            taskInvocationId: second.taskInvocationId,
            stepId: second.stepId,
            worktree: second.worktree,
          })
          expect(peer.id).not.toBe(second.id)
          const message = `Cannot confirm termination of tool call ${first.id} in ${first.worktree}. Writes are blocked.`
          expect(await tools.getCall(first.id)).toMatchObject({
            id: first.id,
            executionId: id,
            taskInvocationId: first.taskInvocationId,
            stepId: first.stepId,
            worktree: first.worktree,
            status: 'unresolved',
            waitReason: message,
            actions: [],
          })
          expect(await execution.getStepRun(runId)).toMatchObject({
            id: runId,
            executionId: id,
            stepId: first.stepId,
            worktree: first.worktree,
          })
          const state = await execution.getState(id)
          expect(state.steps[first.stepId]).toMatchObject({
            currentRunId: runId,
            reason: message,
          })
          const { items: activities } = await execution.listActivities({
            executionId: id,
          })
          expect(
            activities.filter((row) => row.message === message),
          ).toMatchObject([
            {
              executionId: id,
              stepId: first.stepId,
              stepRunId: runId,
              toolCallId: first.id,
              level: 'warning',
            },
          ])
          await expectNoReplacement()
          await expect(c.tools.retry(first.id)).rejects.toMatchObject({
            code: 'BLOCKED',
          })
          await expectNoReplacement()
          return peer
        } finally {
          writeFileSync(file, receipt)
        }
      })()
      await expectNoReplacement()
      const retry = await c.tools.retry(first.id)
      expect(retry.id).not.toBe(first.id)
      expect(retry).toMatchObject({
        executionId: id,
        retryOf: first.id,
        taskInvocationId: first.taskInvocationId,
        stepId: first.stepId,
        worktree: first.worktree,
      })
      expect((await waitForReplacement(first.id)).id).toBe(retry.id)
      expect(await tools.getCall(peer.id)).toMatchObject({
        retryOf: second.id,
        status: 'running',
      })
    } finally {
      await t.close()
    }
  },
  45000,
)
