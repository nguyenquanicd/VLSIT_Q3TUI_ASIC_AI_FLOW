import { expect, test } from 'bun:test'
import { symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BranchScalar,
  branchField,
  evaluateBranchCondition,
  validateBranchCondition,
} from '../../src/api/branch-condition'
import type { ResolvedStep } from '../../src/api/workflow'
import { finishResult } from '../../src/server/artifacts/results'
import { setup, until } from './runtime-fixture'

const step: ResolvedStep = {
  id: 'verify.lint',
  definition: { source: { kind: 'project' }, id: 'lint', kind: 'step' },
  path: 'steps/lint/STEP.md',
  displayName: 'Lint',
  parameters: { limit: 2, config: { mode: 'fast' } },
  inputs: [{ id: 'baseline', required: false, invalidateOnChange: true }],
  outputs: ['report'],
  modifies: ['netlist'],
  gate: 'manual',
  model: null,
  tasks: [
    {
      id: 'check',
      type: 'tool',
      tool: 'lint',
      arguments: {},
      read: [],
      write: [],
    },
  ],
  taskFlow: {
    runner: 'builtin',
    invocations: [{ id: 'lint', taskId: 'check', arguments: {}, next: null }],
  },
  checks: [],
}

test('condition precedence, membership and scalar-only short-circuit evidence', () => {
  const actual: Record<string, BranchScalar> = {}
  const expression =
    '(report.errors >= limit and not (config.mode in ["slow", "safe"])) or baseline.absent == null'
  validateBranchCondition(expression, step)
  expect(
    evaluateBranchCondition(
      expression,
      step,
      (operand) => {
        if (operand.scope === 'parameters')
          return branchField(step.parameters, operand.fields)
        if (operand.scope === 'outputs') return 2
        throw Error('Short-circuited evidence must not be read.')
      },
      actual,
    ),
  ).toBe(true)
  expect(actual).toEqual({
    'report.errors': 2,
    limit: 2,
    'config.mode': 'fast',
  })
  expect(() =>
    validateBranchCondition('lint.exit_code == 0', step),
  ).not.toThrow()
})

test('rejects unknown and ambiguous references, code syntax and literal type mismatches', () => {
  for (const expression of [
    'other.errors == 1',
    'other.exit_code == 0',
    'report["errors"] == 1',
    'report.errors == 1; false',
    'report.errors == 1 or',
    'report.errors == 1e999',
    'limit < true',
    'config.mode in [2]',
    `${'('.repeat(65)}limit == 2${')'.repeat(65)}`,
  ]) {
    expect(() => validateBranchCondition(expression, step)).toThrow(
      'Branch condition:',
    )
  }
  expect(() =>
    validateBranchCondition('report.errors == 1', {
      ...step,
      parameters: { ...step.parameters, report: { errors: 1 } },
    }),
  ).toThrow('Ambiguous operand')
  expect(branchField({ nested: {} }, ['nested', 'constructor'])).toBeUndefined()
  expect(
    branchField({ nested: { value: null } }, ['nested', 'value']),
  ).toBeNull()
  for (const value of [undefined, [], {}, Number.POSITIVE_INFINITY, '1', null])
    expect(() =>
      evaluateBranchCondition('report.errors == 1', step, () => value, {}),
    ).toThrow('Branch condition:')
})

test('explicit artifact scopes resolve dotted IDs without guessing in shorthand', () => {
  const dotted = {
    ...step,
    outputs: ['report', 'report.lint', 'outputs.report.lint'],
    parameters: { ...step.parameters, report: { lint: { errors: 1 } } },
  }
  expect(() =>
    validateBranchCondition('report.lint.errors == 1', dotted),
  ).toThrow('Ambiguous operand')
  expect(
    evaluateBranchCondition(
      'outputs.report.lint.errors == parameters.report.lint.errors',
      dotted,
      (operand) => {
        if (operand.scope === 'parameters')
          return branchField(dotted.parameters, operand.fields)
        expect(operand).toEqual({
          scope: 'outputs',
          artifact: 'report.lint',
          fields: ['errors'],
        })
        return 1
      },
      {},
    ),
  ).toBe(true)
  expect(() =>
    validateBranchCondition('report.lint.errors == 1', {
      ...step,
      outputs: ['report.lint'],
    }),
  ).not.toThrow()
})

const toolStep = `---
schema_version: 1
version: "1.0.0"
description: Collect tool evidence
gate: manual
outputs:
  report:
    paths: ['report*.json']
tasks:
  - lint:
      type: tool
      tool: lint
      write: [report]
---
`

test.skipIf(process.platform !== 'linux')(
  'binds ordered decisions to stored results and rejects unusable captured evidence',
  async () => {
    const t = await setup(
      String.raw`/bin/sh -c 'printf "\173\"errors\":2,\"unselected\":99\175" > report.json'`,
      '    cwd: .\n',
      toolStep,
    )
    try {
      await t.trust()
      const execution = await t.start()
      await until(
        () =>
          t.state.executions.get(execution).state.execution.status !==
          'running',
      )
      const record = t.state.executions.get(execution)
      const run = record.runs[0]
      const original = record.flow.stages[0]?.steps[0]
      if (!run || !original)
        throw new Error('Expected an inspectable tool result.')
      expect(record.state.steps[run.stepId]).toMatchObject({
        status: 'waiting',
      })
      const first = t.state.results.get(run.id)
      const finish = (step: ResolvedStep, manual = false) => {
        const outcome = finishResult(
          t.root,
          t.state,
          run,
          record,
          step,
          first.inputs,
          undefined,
          manual,
        )
        return { outcome, stored: t.state.results.get(run.id) }
      }
      expect(finish(original).stored.result.ref).toEqual(first.result.ref)
      expect(first.result).not.toHaveProperty('branch')

      const branching: ResolvedStep = {
        ...original,
        next: [
          { when: 'report.errors == 0', target: '$end' },
          {
            when: 'lint.exit_code == 0 and report.errors >= 2',
            target: '$fail',
            reason: 'Lint requires investigation.',
          },
          { when: 'report.unselected == 99', target: '$end' },
          { target: '$end' },
        ],
      }
      const selected = finish(branching)
      expect(selected.outcome.status).toBe('waiting')
      expect(selected.stored.result.approval).toBeNull()
      expect(selected.stored.result.ref.revision).not.toBe(
        first.result.ref.revision,
      )
      expect(selected.stored.result.branch).toEqual({
        target: '$fail',
        when: 'lint.exit_code == 0 and report.errors >= 2',
        reason: 'Lint requires investigation.',
        actual: { 'report.errors': 2, 'lint.exit_code': 0 },
      })
      expect(finish(branching).stored.result.ref).toEqual(
        selected.stored.result.ref,
      )
      expect(finish(branching, true).outcome).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining('lint.exit_code'),
      })

      const report = join(run.worktree, 'report.json')
      writeFileSync(report, '{"errors":1,"unselected":0}')
      expect(finish(branching).stored.result.branch).toEqual({
        target: '$end',
        actual: {
          'report.errors': 1,
          'lint.exit_code': 0,
          'report.unselected': 0,
        },
      })

      const checkFailure = finish({
        ...branching,
        checks: [{ kind: 'exists', artifact: 'missing', onFail: 'fail' }],
      })
      expect(checkFailure.outcome).toEqual({
        status: 'failed',
        reason: 'Missing evidence.',
      })
      expect(checkFailure.stored.result).not.toHaveProperty('branch')

      const target = 'chip.retry'
      const intermediate = 'chip.consume'
      const secondConsumer = 'chip.consume_again'
      const sibling = 'chip.sibling'
      const unchecked = 'chip.unchecked'
      const key = JSON.stringify([original.id, target])
      const latest = t.state.executions.get(execution)
      const returning = {
        ...original,
        next: [{ target, returning: true }],
      } satisfies ResolvedStep
      const stage = latest.flow.stages[0]
      const preview = latest.preview.steps[0]
      if (!stage || !preview)
        throw new Error('Expected a captured stage and preview.')
      const consumer = {
        ...original,
        id: intermediate,
        inputs: [
          {
            id: 'report',
            required: false,
            invalidateOnChange: false,
            feedbackFrom: original.id,
          },
          {
            id: 'uncaptured',
            required: false,
            invalidateOnChange: false,
            feedbackFrom: original.id,
          },
          ...(
            [
              { id: 'intermediate-report', feedbackFrom: intermediate },
              { id: 'sibling-report', feedbackFrom: sibling },
              { id: 'unchecked-report', feedbackFrom: unchecked },
            ] as const
          ).map((input) => ({
            ...input,
            required: false,
            invalidateOnChange: false,
          })),
        ],
      } satisfies ResolvedStep
      stage.steps = [
        returning,
        { ...original, id: target, next: [{ target: intermediate }] },
        {
          ...consumer,
          outputs: ['intermediate-report'],
          next: [{ target: secondConsumer }],
        },
        { ...consumer, id: secondConsumer, next: [{ target: original.id }] },
        { ...original, id: sibling, outputs: ['sibling-report'] },
        {
          ...original,
          id: unchecked,
          outputs: ['unchecked-report'],
        },
      ]
      latest.flow.dependencies.push(
        { from: target, to: sibling, reason: 'run_after' },
        { from: target, to: unchecked, reason: 'run_after' },
        { from: unchecked, to: original.id, reason: 'run_after' },
      )
      for (const stepId of [
        target,
        intermediate,
        secondConsumer,
        sibling,
      ] as const)
        latest.preview.steps.push({ ...preview, stepId })
      const producer = (
        stepId: ResolvedStep['id'],
        artifactId: string,
        revision: string,
        approve = true,
      ) => {
        const ref = { stepRunId: `run-${stepId}`, revision }
        latest.state.steps[stepId] = {
          status: 'completed',
          freshness: 'fresh',
          reused: false,
          currentRunId: ref.stepRunId,
        }
        if (!latest.runs.some(({ id }) => id === ref.stepRunId))
          latest.runs.push({
            ...run,
            id: ref.stepRunId,
            stepId,
            status: 'completed',
            freshness: 'fresh',
          })
        const output = first.result.outputs[0]
        if (!output) throw new Error('Expected captured producer evidence.')
        t.state.results.put({
          ...first,
          items: [],
          result: {
            ...first.result,
            ref,
            stepId,
            outputs: [{ ...output, artifactId }],
          },
        })
        if (approve) t.state.results.approve(ref, 'fixture-commit')
        return ref
      }
      const source = producer(intermediate, 'intermediate-report', 'first')
      producer(sibling, 'sibling-report', 'first')
      producer(unchecked, 'unchecked-report', 'first')
      for (const id of [target, intermediate, secondConsumer] as const) {
        const active = latest.state.steps[id]
        if (!active?.currentRunId) {
          const completed = {
            ...run,
            id: `run-${id}`,
            stepId: id,
            status: 'completed',
            freshness: 'fresh',
          } as const
          latest.runs.push(completed)
          latest.state.steps[id] = {
            currentRunId: completed.id,
            status: completed.status,
            freshness: completed.freshness,
            reused: false,
          }
        }
        const current = latest.runs.find(
          (row) => row.id === latest.state.steps[id]?.currentRunId,
        )
        const next = stage.steps.find((row) => row.id === id)?.next?.[0]
        if (!current || !next) throw new Error('Expected approved path.')
        current.branch = { ...next, actual: {} }
        latest.branchApplied ??= {}
        latest.branchApplied[current.id] = 'taken'
      }
      latest.branchLoops = { [key]: 2 }
      latest.settings = [
        [
          'execution.max_flow_loops',
          { path: ['execution', 'max_flow_loops'], value: 2 },
        ],
      ]
      t.state.executions.save(latest)
      const proposed = finish(returning)
      expect(proposed.stored.result.branch).toEqual({
        target,
        returning: true,
        actual: {},
        loop: { count: 3, limit: 2 },
        feedback: ['report', 'intermediate-report'],
      })
      expect(proposed.stored).toHaveProperty('branchFeedback', [
        { source: proposed.stored.result.ref, artifactId: 'report' },
        { source, artifactId: 'intermediate-report' },
      ])
      expect(t.state.executions.get(execution).branchLoops).toEqual({
        [key]: 2,
      })
      const replacement = producer(
        intermediate,
        'intermediate-report',
        'replacement',
      )
      const rebound = finish(returning)
      expect(rebound.stored.result.branch).toEqual(
        proposed.stored.result.branch,
      )
      expect(rebound.stored.result.ref.revision).not.toBe(
        proposed.stored.result.ref.revision,
      )
      expect(rebound.stored).toHaveProperty('branchFeedback', [
        { source: rebound.stored.result.ref, artifactId: 'report' },
        { source: replacement, artifactId: 'intermediate-report' },
      ])
      const producerStep = latest.state.steps[intermediate]
      if (!producerStep) throw new Error('Expected current producer.')
      producerStep.freshness = 'stale'
      t.state.executions.save(latest)
      expect(finish(returning).stored.result.branch?.feedback).toEqual([
        'report',
      ])
      producer(intermediate, 'intermediate-report', 'unapproved', false)
      t.state.executions.save(latest)
      expect(finish(returning).stored.result.branch?.feedback).toEqual([
        'report',
      ])
      latest.preview.steps = latest.preview.steps.filter(
        ({ stepId }) => stepId !== target,
      )
      t.state.executions.save(latest)
      expect(finish(returning).stored.result.branch).not.toHaveProperty(
        'feedback',
      )

      const secondReport = join(run.worktree, 'report-2.json')
      writeFileSync(secondReport, '{"errors":0}')
      expect(finish(branching).outcome).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining('one captured JSON file'),
      })
      unlinkSync(secondReport)
      writeFileSync(report, 'not JSON')
      const invalid = finish(branching)
      expect(invalid.outcome).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining('Cannot read branch JSON evidence'),
      })
      expect(invalid.stored.approvable).toBe(false)
      expect(invalid.stored.result).not.toHaveProperty('branch')

      unlinkSync(report)
      const outside = join(t.root, 'outside-worktree.json')
      writeFileSync(outside, '{"errors":0}')
      symlinkSync(outside, report)
      const unsafe = finish(branching)
      expect(unsafe.outcome).toMatchObject({
        status: 'failed',
        reason: 'Unsafe artifact location.',
      })
      expect(unsafe.stored.result).not.toHaveProperty('branch')
    } finally {
      await t.close()
    }
  },
  45000,
)
