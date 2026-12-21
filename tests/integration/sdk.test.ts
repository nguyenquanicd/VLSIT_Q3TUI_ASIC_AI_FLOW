import { expect, test } from 'bun:test'
import {
  type Diagnostic,
  defineAddon,
  type Json,
  type RunnerContext,
  type ToolResult,
} from '@q3studio/sdk'
import lint from '../fixtures/sdk/steps/lint/addons'

const signal = new AbortController().signal

test('registration validates names and handlers without invoking addon code', () => {
  let calls = 0
  const runner = () => {
    calls++
  }
  expect(defineAddon({ runner }).runner).toBe(runner)
  expect(defineAddon({ parsers: { lint: runner } }).parsers.lint).toBe(runner)
  expect(calls).toBe(0)
  for (const input of [
    null,
    { runner: true },
    { parsers: [] },
    { checks: { ' ': runner } },
    { checks: { a: null } },
    { parser: runner },
  ])
    expect(() => defineAddon(input as never)).toThrow(TypeError)
})

test('lint parser streams diagnostics and observes cancellation', async () => {
  async function* lines() {
    yield 'Starting lint'
    yield 'rtl/top.v:5: warning: Unused wire'
    yield 'rtl/top.v:7: error: Missing driver'
  }
  const diagnostics: Diagnostic[] = []
  const ctx = {
    signal,
    callId: 'lint-1',
    lines: lines(),
    diagnostic: (d: Diagnostic) => diagnostics.push(d),
  }
  await lint.parsers['lint-log'](ctx)
  expect(diagnostics).toEqual([
    { file: 'rtl/top.v', line: 5, severity: 'warning', message: 'Unused wire' },
    {
      file: 'rtl/top.v',
      line: 7,
      severity: 'error',
      message: 'Missing driver',
    },
  ])
  await expect(
    lint.parsers['lint-log']({
      ...ctx,
      lines: lines(),
      signal: AbortSignal.abort(),
    }),
  ).rejects.toThrow()
  expect(diagnostics).toHaveLength(2)
})

test('lint check requires explicit evidence of zero errors', async () => {
  const cases: [Json, boolean][] = [
    [{ errors: 0 }, true],
    [{ errors: 2 }, false],
    [{}, false],
    [null, false],
  ]
  for (const [report, passed] of cases) {
    const verdict = await lint.checks['lint-clean']({
      inputs: {},
      signal,
      tool: async () => null,
      artifacts: {
        files: async () => [],
        text: async () => '',
        json: async (id) => {
          expect(id).toBe('lint_report')
          return report
        },
      },
    })
    expect(verdict.passed).toBe(passed)
  }
})

test('runner distinguishes absent parser evidence, clean lint and a ticket', async () => {
  for (const errors of [null, 0, 1]) {
    const reports: unknown[] = []
    const checkpoints: unknown[] = []
    const result: ToolResult = {
      type: 'tool',
      invocationId: 'inv',
      callId: 'call',
      exitCode: 0,
      errors,
      warnings: errors === null ? null : 0,
      diagnostics:
        errors === null
          ? null
          : errors
            ? [{ severity: 'error', message: 'Missing driver' }]
            : [],
    }
    const unused = async (): Promise<never> => {
      throw Error('Unexpected SDK operation')
    }
    const ctx: RunnerContext = {
      executionId: 'exec',
      stepId: 'verify.lint',
      stepRunId: 'run',
      workId: 'work',
      revision: 'head',
      assignment: { kind: 'invocation' },
      inputs: {},
      settings: {},
      signal,
      log: () => {},
      artifacts: {
        files: unused,
        json: unused,
        text: unused,
        write: unused,
        remove: unused,
      },
      task: async (id, options) => {
        expect([id, options]).toEqual(['lint', { as: 'full_lint' }])
        return result
      },
      ticket: {
        ask: unused,
        proposeRepair: unused,
        create: async (request) => {
          reports.push(request)
          return { ticketId: 'ticket', questionId: 'question' }
        },
      },
      checkpoint: {
        load: unused,
        save: async (state) => {
          checkpoints.push(state)
        },
      },
    }
    if (errors === null)
      await expect(lint.runner(ctx)).rejects.toThrow('parser evidence')
    else await lint.runner(ctx)
    expect(checkpoints).toEqual(errors === null ? [] : [{ lastCall: 'call' }])
    expect(reports).toHaveLength(errors ? 1 : 0)
    if (errors)
      expect(reports[0]).toMatchObject({
        recipient: 'rtl.generate',
        artifacts: ['rtl'],
      })
  }
})
