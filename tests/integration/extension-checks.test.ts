import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { ToolCallDetails } from '../../src/api/tools'
import type { ResolvedStep } from '../../src/api/workflow'
import {
  applicableTools,
  captureToolInputs,
  finishResult,
} from '../../src/server/artifacts/results'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import { finishExtensionResult } from '../../src/server/runtime/extensions/checks'
import { parseToolLog } from '../../src/server/runtime/extensions/parser'
import { addonSource } from '../../src/server/runtime/extensions/source'
import { openLog } from '../../src/server/runtime/tools/log'

const code = `
export default {
  parsers: {
    async lint({lines, diagnostic}) {
      for await (const line of lines)
        diagnostic({severity: line, file: 'top.v', line: 3, message: 'Finding'})
    },
    empty() {},
    invalid({diagnostic}) {
      diagnostic({severity:'error',message:'Partial'})
      diagnostic({severity:'warning',message:'Invalid',line:0})
    }
  },
  checks: {
    async verify({tool, artifacts, inputs}) {
      const call = await tool('alias')
      const text = await artifacts.text('report')
      if (!call || call.errors !== 0 || call.diagnostics.length || text !== inputs.expected)
        return {passed:false, reason:'Unexpected evidence'}
      return {passed:true}
    },
    forged() { return {passed:true, evidence:[]} },
    async denied({artifacts}) { await artifacts.text('private'); return {passed:true} },
    fail() { return {passed:false,reason:'Needs review'} }
  }
}`

async function fixture(
  body: (ctx: {
    root: string
    state: ProjectState
    run: StepRun
    step: ResolvedStep
    record: ExecutionRecord
    call: ToolCallDetails
    revision: string
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'q3-checks-'))
  const state = ProjectState.open(root)
  try {
    const time = new Date().toISOString()
    const flow = { id: 'chip', source: { kind: 'project' } } as const
    const step: ResolvedStep = {
      id: 'chip.lint',
      path: join(root, 'STEP.md'),
      definition: { ...flow, kind: 'step' },
      displayName: 'Lint',
      parameters: { expected: 'clean' },
      gate: 'manual',
      model: null,
      inputs: [],
      outputs: ['report'],
      modifies: [],
      tasks: [
        {
          id: 'lint',
          type: 'tool',
          tool: 'lint',
          arguments: {},
          read: ['report'],
          write: [],
        },
      ],
      taskFlow: { runner: 'extension' },
      checks: [],
    }
    const run: StepRun = {
      id: 'run',
      stepId: step.id,
      executionId: 'exec',
      workId: 'work',
      worktree: root,
      revision: 'base',
      freshness: 'missing',
      status: 'running',
      startedAt: time,
      finishedAt: null,
    }
    const record: ExecutionRecord = {
      version: 0,
      settingsHash: 'settings',
      definitionsHash: 'definitions',
      capacity: 1,
      activities: [],
      runs: [run],
      target: { branch: 'main', commit: 'base' },
      preview: {
        id: 'preview',
        flow,
        scope: { type: 'all' },
        mode: 'default',
        force: false,
        steps: [],
        blockers: [],
      },
      state: {
        execution: {
          id: run.executionId,
          flow,
          scope: { type: 'all' },
          mode: 'default',
          status: 'running',
          startedAt: time,
          finishedAt: null,
          progress: {
            total: 1,
            running: 1,
            pending: 0,
            waiting: 0,
            failed: 0,
            blocked: 0,
            skipped: 0,
            paused: 0,
            completed: 0,
          },
        },
        steps: {
          [step.id]: {
            status: 'running',
            currentRunId: run.id,
            reused: false,
            freshness: 'missing',
          },
        },
        delegation: [],
      },
      flow: {
        key: flow,
        displayName: 'Chip',
        dependencies: [],
        stages: [
          {
            id: 'chip',
            definition: { ...flow, kind: 'stage' },
            displayName: 'Chip',
            parameters: {},
            steps: [step],
          },
        ],
        artifacts: [
          {
            id: 'report',
            paths: ['report.txt'],
            excludes: [],
            consumers: [],
            modifiers: [],
            source: { kind: 'output', stepId: step.id, mode: 'create' },
          },
        ],
      },
    }
    state.executions.start(record)
    writeFileSync(step.path, '')
    writeFileSync(join(root, 'addons.ts'), code)
    writeFileSync(join(root, 'report.txt'), 'clean')
    const addon = await addonSource(step)
    if (!addon) throw Error('Missing addon')
    state.tools.decide(addon.source, addon.revision, true)
    const task = step.tasks[0]
    if (!task) throw Error('Missing task')
    state.tools.putInvocation({
      id: 'inv',
      stepRunId: run.id,
      taskId: task.id,
      declarationId: 'alias',
      type: 'tool',
      status: 'completed',
      startedAt: time,
      finishedAt: time,
      toolCallIds: [],
    })
    const call: ToolCallDetails = {
      id: 'call',
      retryOf: null,
      executionId: run.executionId,
      taskInvocationId: 'inv',
      stepId: step.id,
      tool: 'lint',
      worktree: root,
      cpuCores: null,
      ramBytes: null,
      readBytesPerSecond: null,
      writeBytesPerSecond: null,
      status: 'completed',
      statusAt: time,
      lastLogAt: null,
      progress: null,
      waitReason: null,
      actions: [],
      startedAt: time,
      endedAt: time,
      exitCode: 0,
      errors: null,
      warnings: null,
      inputRevisions: captureToolInputs(record.flow, run, task),
    }
    const log = openLog(root, run.executionId, call.id)
    try {
      log.write(Buffer.from('warning\r\ninfo\nerror'))
    } finally {
      log.close()
    }
    await body({
      root,
      state,
      run,
      step,
      record,
      call,
      revision: addon.revision,
    })
  } finally {
    state.close()
    rmSync(root, { recursive: true, force: true })
  }
}

const signal = new AbortController().signal
test('parser preserves ordered diagnostics and distinguishes zero from missing evidence', () =>
  fixture(async ({ root, state, step, call, revision }) => {
    const parse = (name: string, rev = revision) =>
      parseToolLog(root, state, step, call, name, signal, rev)
    await parse('lint')
    expect(call).toMatchObject({ errors: 1, warnings: 1 })
    expect(call.diagnostics?.map((d) => d.severity)).toEqual([
      'warning',
      'info',
      'error',
    ])
    expect(call.diagnostics?.[0]).toMatchObject({ file: 'top.v', line: 3 })
    for (const [name, rev] of [
      ['invalid', revision],
      ['lint', 'stale'],
    ] as const) {
      await parse(name, rev)
      expect(call.parseError).toBeTruthy()
      expect(call).toMatchObject({
        errors: null,
        warnings: null,
        diagnostics: null,
      })
    }
    await parse('empty')
    expect(call).toMatchObject({ errors: 0, warnings: 0, diagnostics: [] })
    expect(call.parseError).toBeUndefined()
  }))

test('custom checks use scoped artifacts and tool evidence, preserve order, warnings and gates', () =>
  fixture(async ({ root, state, run, step, record, call, revision }) => {
    await parseToolLog(root, state, step, call, 'empty', signal, revision)
    state.tools.putCall(call)
    step.checks = [
      { kind: 'exists', artifact: 'report', onFail: 'fail' },
      { kind: 'extension', check: 'verify', onFail: 'fail' },
      { kind: 'extension', check: 'fail', onFail: 'warn' },
      { kind: 'extension', check: 'forged', onFail: 'warn' },
    ]
    const result = await finishExtensionResult(
      root,
      state,
      run,
      record,
      step,
      {},
      signal,
      revision,
    )
    expect(result.status).toBe('waiting')
    const stored = state.results.get(run.id)
    expect(stored.result.approval).toBeNull()
    expect(stored.checks.map((c) => c.status)).toEqual([
      'passed',
      'passed',
      'warning',
      'warning',
    ])
    expect(stored.checks[2]?.reason).toBe('Needs review')
    expect(stored.checks[1]?.evidence).toContainEqual({
      kind: 'artifact',
      id: 'report',
      revision: stored.result.outputs[0]?.revision,
    })
    expect(stored.checks[1]?.evidence).toContainEqual({
      kind: 'tool_call',
      id: call.id,
    })
    writeFileSync(join(root, 'report.txt'), 'changed')
    expect(applicableTools(state, run, record.flow, step, {}).size).toBe(0)
  }))

test('a superseded call cannot supply evidence and built-in checks need no addon', () =>
  fixture(async ({ root, state, run, record, step, call }) => {
    state.tools.putCall(call)
    const tools = () => applicableTools(state, run, record.flow, step, {})
    expect(tools().get('alias')?.id).toBe(call.id)
    state.tools.putInvocation({
      ...state.tools.invocation(call.taskInvocationId),
      id: 'later',
      status: 'failed',
      toolCallIds: [],
    })
    expect(tools().has('alias')).toBe(false)
    step.checks = [{ kind: 'exists', artifact: 'report', onFail: 'fail' }]
    rmSync(join(root, 'addons.ts'))
    const outcome = await finishExtensionResult(
      root,
      state,
      run,
      record,
      step,
      {},
      signal,
    )
    expect(outcome.status).toBe('waiting')
    expect(state.results.get(run.id).checks[0]?.status).toBe('passed')
  }))

test('manual completion cannot reuse extension evidence', () =>
  fixture(async ({ root, state, run, record, step }) => {
    step.checks = [{ kind: 'extension', check: 'verify', onFail: 'fail' }]
    expect(
      finishResult(root, state, run, record, step, {}, undefined, true).status,
    ).toBe('failed')
    expect(state.results.get(run.id).approvable).toBe(false)
  }))

test('a denied read fails the required check and cancellation publishes no result', () =>
  fixture(async ({ root, state, run, record, step }) => {
    step.checks = [{ kind: 'extension', check: 'denied', onFail: 'fail' }]
    await expect(
      finishExtensionResult(
        root,
        state,
        run,
        record,
        step,
        {},
        AbortSignal.abort(),
      ),
    ).rejects.toThrow()
    expect(() => state.results.get(run.id)).toThrow()
    expect(
      (await finishExtensionResult(root, state, run, record, step, {}, signal))
        .status,
    ).toBe('failed')
    expect(state.results.get(run.id).checks[0]?.status).toBe('failed')
  }))
