import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { SubmitAnswerRequest } from '../../src/api/tickets'
import type { ToolCheck } from '../../src/api/tools'
import type { StepInstanceId } from '../../src/api/workflow'
import { recoverIntegration } from '../../src/server/artifacts/service'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { ModelSend } from '../../src/server/runtime/models/types'
import {
  reportToolTicket,
  tools as toolRuntime,
} from '../../src/server/runtime/tools/runner'
import { askQuestion } from '../../src/server/tickets/questions'
import { acceptChanges } from '../../src/server/workspace/acceptance'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')

linux(
  'selective tool dispatch omits unsourced and unapproved optional argv and preserves valid and legacy inputs',
  async () => {
    const t = await setup(
      `/bin/sh -c 'if [ "$1" = produce ]; then printf approved > optional.txt; else shift; for f in "$@"; do cat "$f"; done; fi' fixture {mode} {optional} {valid}`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {draft: {paths: [optional.txt]}}
tasks:
  - lint:
      type: tool
      tool: lint
      write: [draft]
      with: {mode: produce, optional: [], valid: []}
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: Reader
inputs: [{draft: {required: false}}]
tasks:
  - lint:
      type: tool
      tool: lint
      read: [draft]
      with: {mode: read, optional: {artifact: draft}, valid: []}
---
`,
    )
    try {
      const flowDoc = await t.c.workflow.getDefinition({
        ...flow,
        kind: 'flow',
      })
      writeFileSync(
        flowDoc.path,
        flowDoc.content.replace(
          '\n---\n',
          '\nsources: {valid: {paths: [valid.txt]}}\n---\n',
        ),
      )
      const stepDoc = await t.c.workflow.getDefinition({
        ...flow,
        kind: 'step',
        id: 'verify',
      })
      writeFileSync(
        stepDoc.path,
        stepDoc.content
          .replace(
            'inputs: [{draft: {required: false}}]',
            'inputs: [{draft: {required: false}}, {valid: {required: false}}]',
          )
          .replace('read: [draft]', 'read: [draft, valid]')
          .replace('valid: []', 'valid: {artifact: valid}'),
      )
      writeFileSync(join(t.root, 'optional.txt'), 'unapproved')
      writeFileSync(join(t.root, 'valid.txt'), 'valid')
      t.git('add', 'optional.txt', 'valid.txt')
      t.git('commit', '-qm', 'fixture inputs')
      await t.trust()
      const reader = 'verify.verify'
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: [reader] },
      })
      expect(plan.selection?.[1]?.artifacts).toMatchObject([
        { artifactId: 'draft', required: false, status: 'missing' },
        { artifactId: 'valid', required: false, status: 'available' },
      ])
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      const selected = () => t.state.executions.get(executionId)
      const checkReader = async (
        record: ReturnType<typeof selected>,
        text: string,
      ) => {
        const run = record.runs.find(({ stepId }) => stepId === reader)
        const call =
          run && t.state.tools.invocations(run.id).at(-1)?.toolCallIds.at(-1)
        if (!run || !call) throw Error('Missing reader invocation.')
        expect((await t.c.tools.readLog(call)).text).toBe(text)
        return t.state.results.get(run.id)
      }
      await until(() => selected().state.steps[reader]?.status === 'waiting')
      const result = await checkReader(selected(), 'valid')
      expect(result.inputs).not.toHaveProperty('draft')
      expect(t.git('show', 'HEAD:optional.txt').toString()).toBe('unapproved')
      expect(
        selected().flow.artifacts.find(({ id }) => id === 'draft')?.paths,
      ).toEqual(['optional.txt'])
      await t.c.review.approve(result.result.ref)
      const legacy = await t.start()
      const current = () => t.state.executions.get(legacy)
      await until(() => current().state.execution.status === 'waiting')
      const producer = current().runs.find(
        ({ stepId }) => stepId === 'chip.chip',
      )
      if (!producer) throw Error('Missing legacy producer.')
      await t.c.review.approve(t.state.results.get(producer.id).result.ref)
      await until(() => current().state.steps[reader]?.status === 'waiting')
      const approved = await checkReader(current(), 'approvedvalid')
      expect(approved.inputs).toHaveProperty('draft')

      // Add a declared optional read with no source after the legacy control:
      // no legacy contract change, and no fabricated artifact in the capture.
      await t.c.review.approve(approved.result.ref)
      writeFileSync(
        stepDoc.path,
        readFileSync(stepDoc.path, 'utf8')
          .replace(
            '{valid: {required: false}}]',
            '{valid: {required: false}}, {unsourced: {required: false}}]',
          )
          .replace('read: [draft, valid]', 'read: [draft, valid, unsourced]')
          .replace(
            'optional: {artifact: draft}',
            'optional: {artifact: unsourced}',
          ),
      )
      await t.trust()
      const noSource = await t.c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: [reader] },
        force: true,
      })
      expect(noSource.selection?.[1]?.artifacts).toContainEqual(
        expect.objectContaining({ artifactId: 'unsourced', status: 'missing' }),
      )
      const retry = await t.c.execution.execute({ previewId: noSource.id })
      const after = () => t.state.executions.get(retry.executionId)
      await until(() => after().state.execution.status !== 'running')
      expect(after().state.steps[reader]).toMatchObject({ status: 'waiting' })
      const missing = await checkReader(after(), 'valid')
      expect(missing.inputs).not.toHaveProperty('unsourced')
      expect(after().flow.artifacts.some(({ id }) => id === 'unsourced')).toBe(
        false,
      )
    } finally {
      await t.close()
    }
  },
  30000,
)

// These cases need a true join: its independent prerequisite preserves the
// target as the convergence point instead of continuing a linear work item.
async function defineConvergence(t: Awaited<ReturnType<typeof setup>>) {
  const header =
    '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Independent convergence prerequisite\n'
  await t.c.workflow.createDefinition({
    key: { ...flow, kind: 'step', id: 'checkpoint' },
    content: `${header}gate: manual
tasks:
  - ready: {type: tool, tool: checkpoint}
---
`,
  })
  await t.c.workflow.createDefinition({
    key: { ...flow, kind: 'stage', id: 'checkpoint' },
    content: `${header}steps: [checkpoint]\n---\n`,
  })
  const chipKey = { ...flow, kind: 'stage' } as const
  const chip = await t.c.workflow.getDefinition(chipKey)
  if (chip.content.includes('\n  - verify')) {
    await t.c.workflow.saveDefinition({
      key: chipKey,
      revision: chip.revision,
      content: chip.content.replace('\n  - verify', ''),
    })
    await t.c.workflow.createDefinition({
      key: { ...flow, kind: 'stage', id: 'verify' },
      content: `${header}steps: [verify]\n---\n`,
    })
  }
  const key = { ...flow, kind: 'flow' } as const
  const doc = await t.c.workflow.getDefinition(key)
  await t.c.workflow.saveDefinition({
    key,
    revision: doc.revision,
    content: `${header}stages:
  - chip
  - checkpoint
  - verify:
      overrides:
        verify:
          run_after: [checkpoint.checkpoint]
---
`,
  })
}

const convergenceTool =
  '    cwd: .\n  checkpoint:\n    cmd: /bin/true\n    cwd: .\n'

async function trustConvergence(t: Awaited<ReturnType<typeof setup>>) {
  for (const check of await t.c.tools.check())
    if (check.status === 'untrusted')
      await t.c.workspace.trustExternalSource(check.source, check.revision)
}

async function approveConvergence(
  t: Awaited<ReturnType<typeof setup>>,
  executionId: string,
) {
  const checkpoint = () =>
    t.state.executions
      .get(executionId)
      .runs.find((run) => run.stepId === 'checkpoint.checkpoint')
  await until(() => checkpoint()?.status === 'waiting')
  const run = checkpoint()
  if (!run) throw Error('Missing independent convergence prerequisite.')
  await t.c.review.approve(t.state.results.get(run.id).result.ref)
}
linux(
  'a saved partial substitution blocks a required literal command before launch',
  async () => {
    const t = await setup(
      `/bin/sh -c 'echo generated > chip.sv; echo report > report.md'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Test partial substitution
outputs:
  rtl: {paths: [chip.sv]}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl, report]}
run: [{generate: {as: synthesize}}]
---
`,
    )
    try {
      const rtl = join(t.root, 'chip.sv')
      const original = 'module supplied;\nendmodule\n'
      writeFileSync(rtl, original)
      t.git('add', 'chip.sv')
      t.git('commit', '-qm', 'Supplied RTL')
      await t.trust()
      const prior = await t.c.execution.preview({ flow })
      expect(prior.blockers).toEqual([])
      expect(prior.steps).toMatchObject([
        { stepId: 'chip.chip', action: 'run' },
      ])

      const doc = await t.c.workflow.getDefinition({ ...flow, kind: 'flow' })
      // A saved definition can change outside the editor while a plan is open.
      writeFileSync(
        doc.path,
        doc.content.replace(
          '\n---\n',
          '\nsources:\n  rtl: {paths: [chip.sv]}\n---\n',
        ),
      )
      await expect(t.c.execution.preview({ flow })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message:
          'chip.chip run.synthesize: Cannot write supplied artifact rtl while generating remaining outputs.',
      })
      await expect(
        t.c.execution.execute({ previewId: prior.id }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(t.state.executions.list(flow)).toEqual([])
      expect(t.state.tools.calls()).toEqual([])
      expect(readFileSync(rtl, 'utf8')).toBe(original)
      expect(existsSync(join(t.root, 'report.md'))).toBe(false)
    } finally {
      await t.close()
    }
  },
)

for (const next of ['report_only', 'generate_both'] as const)
  linux(
    `partial substitution respects the recorded optional branch (${next})`,
    async () => {
      const original = 'module supplied;\nendmodule\n'
      const report = 'Validated report\n'
      const prompts: string[] = []
      const t = await setup(
        "/bin/sh -c 'echo overwritten > chip.sv; echo mixed > report.md'",
        `    cwd: .
    setup_script: env.sh
  report:
    cmd: "/bin/sh -c 'echo Validated report > report.md'"
    cwd: .
  read:
    cmd: /bin/cat chip.sv report.md
    cwd: .
`,
        `---
schema_version: 1
version: "1.0.0"
description: Route partial substitution
gate: manual
model: team/vendor/model
outputs:
  rtl: {paths: [chip.sv]}
  report: {paths: [report.md]}
tasks:
  - choose: {type: llm, output_format: text}
  - mixed: {type: tool, tool: lint, write: [rtl, report]}
  - report: {type: tool, tool: report, write: [report]}
run:
  - choose: {as: route, next: [generate_both, report_only]}
  - mixed: {as: generate_both}
  - report: {as: report_only}
pass:
  - {kind: exists, artifact: rtl}
  - {kind: tool, call: report_only, select: $.exit_code, operator: eq, value: 0}
---
<!-- choose -->
Select a path for the supplied RTL and report.
<!-- /choose -->
`,
        `---
schema_version: 1
version: "1.0.0"
description: Read validated artifacts
gate: manual
inputs: [rtl, report]
tasks:
  - read: {type: tool, tool: read, read: [rtl, report]}
---
`,
        '',
        async ({ prompt }) => {
          prompts.push(prompt)
          return {
            text: JSON.stringify({
              response: 'Selected generation path.',
              next,
            }),
            tokens: { input: 1, output: 1 },
          }
        },
      )
      try {
        const { c, git, root, state } = t
        const input = join(root, 'chip.sv')
        const companion = join(root, 'report.md')
        const marker = join(dirname(t.script), 'mixed-setup-ran')
        const head = () => git('rev-parse', 'HEAD').toString()
        writeFileSync(t.script, 'touch mixed-setup-ran\n')
        writeFileSync(input, original)
        git('add', 'chip.sv')
        git('commit', '-qm', 'Select supplied RTL')
        const base = head()
        const home = join(root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
        )
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            '\nsources:\n  rtl: {paths: [chip.sv]}\n---\n',
          ),
        })
        for (const item of await c.tools.check())
          if (
            item.status === 'untrusted' &&
            ['lint', 'report', 'read'].includes(item.tool) &&
            item.source !== t.script
          )
            await c.workspace.trustExternalSource(item.source, item.revision)
        const checksBeforeRun = await c.tools.check()
        const setupTrust = checksBeforeRun.find(
          (item) => item.tool === 'lint' && item.status === 'untrusted',
        )
        if (setupTrust?.status !== 'untrusted')
          throw Error(
            `Missing mixed-writer setup trust fixture: ${JSON.stringify(checksBeforeRun)}`,
          )
        expect(setupTrust.source).toBe(t.script)
        expect(setupTrust.revision).toBe(
          createHash('sha256').update(readFileSync(t.script)).digest('hex'),
        )
        await c.workspace.trustExternalSource(
          setupTrust.source,
          setupTrust.revision,
        )
        expect(existsSync(marker)).toBe(false)
        const preview = await c.execution.preview({ flow })
        expect(preview.blockers).toEqual([])
        expect(preview.steps.map(({ stepId }) => stepId)).toEqual([
          'chip.chip',
          'verify.verify',
        ])
        const { executionId } = await c.execution.execute({
          previewId: preview.id,
        })
        const current = () => state.executions.get(executionId)
        const reader = () => current().state.steps['verify.verify']
        await until(() => current().state.execution.status !== 'running')
        const [producer] = current().runs
        if (!producer) throw Error('Missing producer run.')
        const history = state.tools.invocations(producer.id)
        const [selector] = history
        if (selector?.status !== 'completed') {
          const { reason } = current().state.steps['chip.chip'] ?? {}
          // Report only fixed diagnostics; never echo prompt or response data.
          const diagnostic =
            reason === 'Operation outside the task scope.' ||
            reason === 'The model task could not complete.' ||
            reason === 'Missing captured model instructions.'
              ? reason
              : reason
                ? 'unrecognized step reason'
                : 'no step reason'
          throw Error(
            `${next}: selector ${selector?.status ?? 'missing'} (${diagnostic})`,
          )
        }
        expect(selector).toMatchObject({
          declarationId: 'route',
          taskId: 'choose',
          type: 'llm',
          status: 'completed',
          toolCallIds: [],
        })
        expect(prompts).toHaveLength(1)
        expect(state.models.choice(selector.id)).toBe(next)
        expect(reader()?.currentRunId).toBeNull()
        expect(existsSync(marker)).toBe(false)
        expect(existsSync(companion)).toBe(false)
        expect(head()).toBe(base)
        expect(readFileSync(input, 'utf8')).toBe(original)
        expect(readFileSync(join(producer.worktree, 'chip.sv'), 'utf8')).toBe(
          original,
        )
        if (next === 'generate_both') {
          expect(current().state.steps['chip.chip']).toMatchObject({
            status: 'blocked',
            reason:
              'chip.chip run.generate_both: Cannot safely skip a write to supplied artifact rtl.',
          })
          expect(history).toHaveLength(1)
          expect(state.tools.calls()).toEqual([])
          expect(existsSync(join(producer.worktree, 'report.md'))).toBe(false)
          expect(() => state.results.get(producer.id)).toThrow()
          expect(current().runs).toHaveLength(1)
          return
        }

        expect(current().state.steps['chip.chip']?.status).toBe('waiting')
        expect(history.map(({ declarationId }) => declarationId)).toEqual([
          'route',
          'report_only',
        ])
        const [call] = state.tools.calls()
        if (!call) throw Error('Missing companion tool call.')
        expect(state.tools.calls()).toHaveLength(1)
        expect(call).toMatchObject({ tool: 'report', exitCode: 0 })
        expect(history[1]?.toolCallIds).toEqual([call.id])
        expect(readFileSync(join(producer.worktree, 'report.md'), 'utf8')).toBe(
          report,
        )
        const { ref } = await c.review.getResult({ stepRunId: producer.id })
        const checks = await c.review.getChecks(ref)
        expect(checks.map(({ status }) => status)).toEqual(['passed', 'passed'])
        expect(checks[1]?.evidence).toContainEqual({
          kind: 'tool_call',
          id: call.id,
        })
        expect((await c.review.approve(ref)).actor).toBe('user')
        await until(() => reader()?.status === 'waiting')
        const successorId = reader()?.currentRunId
        if (!successorId) throw Error('Missing local successor.')
        const successor = state.executions.run(successorId)
        expect(successor.workId).toBe(producer.workId)
        expect(
          git(
            'diff-tree',
            '--no-commit-id',
            '--name-only',
            '-r',
            successor.revision,
          ).toString(),
        ).toBe('report.md\n')
        expect(existsSync(companion)).toBe(false)
        expect(
          readFileSync(join(successor.worktree, 'report.md'), 'utf8'),
        ).toBe(report)
        expect(readFileSync(input, 'utf8')).toBe(original)
        const read = state.tools.calls().find(({ tool }) => tool === 'read')
        if (!read) throw Error('Missing downstream read.')
        expect((await c.tools.readLog(read.id)).text).toBe(original + report)
        expect(existsSync(marker)).toBe(false)
      } finally {
        await t.close()
      }
    },
    30000,
  )

linux(
  'partial substitution skips generation, retries the remaining task and protects publication',
  async () => {
    for (const mode of [
      'retry',
      'missing check',
      'target drift',
      'worktree drift',
    ] as const) {
      const original = 'module supplied;\nendmodule\n'
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
      const generate =
        mode === 'retry'
          ? `/bin/sh -c 'if [ ! -f .attempt ]; then touch .attempt; echo started; exec /bin/sleep 60; fi; echo report > report.md'`
          : `/bin/sh -c 'echo report > report.md'`
      const t = await setup(
        `/bin/sh -c 'echo overwritten > chip.sv; exit 17'`,
        `    cwd: .
  report:
    cmd: ${JSON.stringify(generate)}
    cwd: .
  read:
    cmd: "/bin/grep -Fx 'module supplied;' chip.sv"
    cwd: .
`,
        `${header}gate: manual
outputs:
  rtl: {paths: ["chip*.sv"]}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
  - report: {type: tool, tool: report, write: [report]}
run: [{generate: {as: generate_rtl}}, report]
pass:
  - {kind: exists, artifact: rtl}
  - {kind: exists, artifact: report}
${
  mode === 'missing check'
    ? '  - {kind: tool, call: generate_rtl, select: $.exit_code, operator: eq, value: 0}\n'
    : ''
}---
`,
        `${header}gate: manual
inputs: [rtl, report]
tasks:
  - read: {type: tool, tool: read, read: [rtl, report]}
---
`,
      )
      const { c, state } = t
      try {
        writeFileSync(join(t.root, 'chip.sv'), original)
        t.git('add', 'chip.sv')
        t.git('commit', '-qm', 'Supplied RTL')
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            '\nsources:\n  rtl: {paths: ["chip*.sv"]}\n---\n',
          ),
        })
        for (const tool of await c.tools.check())
          if (tool.status === 'untrusted')
            await c.workspace.trustExternalSource(tool.source, tool.revision)
        const id = await t.start()
        const current = () => state.executions.get(id)
        let interruptedId: string | undefined
        if (mode === 'retry') {
          await until(() => !!state.tools.live()[0]?.lastLogAt)
          const [first] = state.tools.live()
          if (!first) throw Error('Missing live report call.')
          expect(first.tool).toBe('report')
          expect((await c.tools.interrupt(first.id)).status).toBe('interrupted')
          const retry = await c.tools.retry(first.id)
          expect(retry).toMatchObject({
            taskInvocationId: first.taskInvocationId,
            worktree: first.worktree,
            retryOf: first.id,
          })
          interruptedId = first.id
        }
        const status = mode === 'missing check' ? 'failed' : 'waiting'
        await until(() => current().state.steps['chip.chip']?.status === status)
        const producer = current().runs.find(
          (run) => run.stepId === 'chip.chip',
        )
        if (!producer) throw Error('Missing producer run.')
        expect(current().state.steps['verify.verify']?.currentRunId).toBeNull()
        const calls = state.tools.calls()
        expect(calls.map((call) => call.tool)).toEqual(
          mode === 'retry' ? ['report', 'report'] : ['report'],
        )
        expect(state.tools.invocations(producer.id)).toMatchObject([
          { declarationId: 'report', status: 'completed' },
        ])
        if (interruptedId)
          expect(state.tools.call(interruptedId).status).toBe('interrupted')
        expect(readFileSync(join(producer.worktree, 'chip.sv'), 'utf8')).toBe(
          original,
        )
        expect(readFileSync(join(producer.worktree, 'report.md'), 'utf8')).toBe(
          'report\n',
        )
        const result = await c.review.getResult({ stepRunId: producer.id })
        expect(result.outputs.map(({ artifactId }) => artifactId)).toEqual([
          'rtl',
          'report',
        ])
        if (mode === 'missing check') {
          expect(await c.review.getChecks(result.ref)).toContainEqual(
            expect.objectContaining({
              check: expect.objectContaining({ kind: 'tool' }),
              status: 'failed',
              reason: 'Missing evidence.',
            }),
          )
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
        } else if (mode === 'target drift') {
          writeFileSync(
            join(t.root, 'chip_extra.sv'),
            'module extra; endmodule\n',
          )
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'Supplied output changed: rtl',
          })
        } else if (mode === 'worktree drift') {
          const base = t.git('rev-parse', 'HEAD').toString()
          writeFileSync(join(producer.worktree, 'chip.sv'), 'module changed;\n')
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'Review evidence changed. Run the step again.',
          })
          expect(t.git('rev-parse', 'HEAD').toString()).toBe(base)
          expect(
            current().state.steps['verify.verify']?.currentRunId,
          ).toBeNull()
        } else {
          expect((await c.review.approve(result.ref)).actor).toBe('user')
          await until(
            () => current().state.steps['verify.verify']?.status === 'waiting',
          )
          const successor = current().runs.find(
            ({ stepId }) => stepId === 'verify.verify',
          )
          if (!successor) throw Error('Missing local successor.')
          expect(successor.workId).toBe(producer.workId)
          expect(
            t
              .git(
                'diff-tree',
                '--no-commit-id',
                '--name-only',
                '-r',
                successor.revision,
              )
              .toString(),
          ).toBe('report.md\n')
          expect(existsSync(join(t.root, 'report.md'))).toBe(false)
          const read = state.tools.calls().find((call) => call.tool === 'read')
          if (!read) throw Error('Missing ordered consumer call.')
          expect(read.exitCode).toBe(0)
          expect((await c.tools.readLog(read.id)).text).toBe(
            'module supplied;\n',
          )
        }
        expect(readFileSync(join(t.root, 'chip.sv'), 'utf8')).toBe(original)
        if (mode !== 'retry') {
          expect(existsSync(join(t.root, 'report.md'))).toBe(false)
          expect(state.tools.calls()).toHaveLength(1)
        }
      } finally {
        await t.close()
      }
    }
  },
  60000,
)

linux(
  'A cross-stage reader of only supplied RTL waits for its partial validator',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const supplied = 'module supplied;\nendmodule\n'
    const owner = 'chip.chip'
    const reader = 'verify.verify'
    const control = 'control.control'
    for (const missingEvidence of [false, true]) {
      const t = await setup(
        "/bin/sh -c 'echo overwritten > chip.sv; exit 17'",
        `    cwd: .
  report:
    cmd: "/bin/sh -c 'echo report > report.md'"
    cwd: .
  read:
    cmd: "/bin/sh -c 'grep -Fx \\"module supplied;\\" chip.sv && echo verified > verified.txt'"
    cwd: .
  control:
    cmd: "/bin/sh -c 'cat reference.txt > control.txt'"
    cwd: .
`,
        `${header}gate: auto
outputs:
  rtl: {paths: [chip.sv]}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
  - report: {type: tool, tool: report, write: [report]}
run: [{generate: {as: generate_rtl}}, report]
pass:
  - {kind: exists, artifact: rtl}
  - {kind: exists, artifact: report}
${
  missingEvidence
    ? '  - {kind: tool, call: generate_rtl, select: $.exit_code, operator: eq, value: 0}\n'
    : ''
}---
`,
        `${header}gate: manual
inputs: [rtl]
outputs:
  verified: {paths: [verified.txt]}
tasks:
  - read: {type: tool, tool: read, read: [rtl], write: [verified]}
---
`,
      )
      const { c, git, root, state } = t
      try {
        writeFileSync(join(root, 'chip.sv'), supplied)
        writeFileSync(join(root, 'reference.txt'), 'reference\n')
        git('add', 'chip.sv', 'reference.txt')
        git('commit', '-qm', 'Supplied inputs')
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'control' },
          content: `${header}gate: manual
inputs: [reference]
outputs:
  control: {paths: [control.txt]}
tasks:
  - control: {type: tool, tool: control, read: [reference], write: [control]}
---
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'control' },
          content: `${header}steps: [control]\n---\n`,
        })
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            '\n  - control\nsources:\n  rtl: {paths: [chip.sv]}\n  reference: {paths: [reference.txt]}\n---\n',
          ),
        })
        const resolved = await c.workflow.resolveFlow(flow)
        expect(resolved.dependencies).toEqual([
          { from: owner, to: reader, reason: 'artifact', artifactId: 'rtl' },
        ])
        for (const tool of await c.tools.check())
          if (tool.status === 'untrusted')
            await c.workspace.trustExternalSource(tool.source, tool.revision)
        const scoped = await c.execution.preview({
          flow,
          scope: { type: 'from', from: reader },
        })
        expect(scoped.steps).toHaveLength(2)
        expect(scoped.steps).toMatchObject([
          {
            stepId: owner,
            action: 'run',
            gate: 'manual',
            approval: false,
            reason: 'Required prerequisite outside the requested range.',
          },
          { stepId: reader, action: 'run', gate: 'manual' },
        ])
        const range = { type: 'from-to', from: owner, to: reader } as const
        expect(
          (await c.execution.preview({ flow, scope: range })).steps.map(
            ({ stepId }) => stepId,
          ),
        ).toEqual([owner, reader])
        const preview = missingEvidence
          ? await c.execution.preview({ flow, mode: 'manual' })
          : scoped
        const { executionId } = await c.execution.execute({
          previewId: preview.id,
        })
        const current = () => state.executions.get(executionId)
        const runFor = (id: string) =>
          current().runs.find((run) => run.stepId === id)
        function checkHeld() {
          expect(current().state.steps[reader]?.currentRunId).toBeNull()
          expect(runFor(reader)).toBeUndefined()
          expect(state.tools.calls().some(({ tool }) => tool === 'read')).toBe(
            false,
          )
        }
        const ownerStatus = missingEvidence ? 'failed' : 'waiting'
        await until(() => runFor(owner)?.status === ownerStatus)
        const ownerRun = runFor(owner)
        if (!ownerRun) throw Error('Missing validation run.')
        const result = await c.review.getResult({ stepRunId: ownerRun.id })
        checkHeld()
        if (missingEvidence) {
          expect(await c.review.getChecks(result.ref)).toContainEqual(
            expect.objectContaining({
              check: expect.objectContaining({ kind: 'tool' }),
              status: 'failed',
              reason: 'Missing evidence.',
            }),
          )
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          await until(() => runFor(control)?.status === 'waiting')
          const independent = runFor(control)
          if (!independent) throw Error('Missing independent control run.')
          const proof = await c.review.getResult({ stepRunId: independent.id })
          await c.review.approve(proof.ref)
          await until(() => current().state.execution.status === 'failed')
          checkHeld()
          expect(readFileSync(join(root, 'control.txt'), 'utf8')).toBe(
            'reference\n',
          )
          expect(existsSync(join(root, 'report.md'))).toBe(false)
          expect(
            state.tools
              .calls()
              .map(({ tool }) => tool)
              .sort(),
          ).toEqual(['control', 'report'])
        } else {
          expect(result.approval).toBeNull()
          expect(current().capacity).toBeGreaterThan(1)
          expect(current().state.execution.status).toBe('waiting')
          expect((await c.review.approve(result.ref)).actor).toBe('user')
          await until(() => runFor(reader)?.status === 'waiting')
          const consumed = runFor(reader)
          if (!consumed) throw Error('Missing approved-source reader run.')
          const accepted = consumed.revision
          expect(consumed.workId).toBe(ownerRun.workId)
          expect(existsSync(join(root, 'report.md'))).toBe(false)
          expect(
            git(
              'diff-tree',
              '--no-commit-id',
              '--name-only',
              '-r',
              accepted,
            ).toString(),
          ).toBe('report.md\n')
          expect(readFileSync(join(consumed.worktree, 'chip.sv'), 'utf8')).toBe(
            supplied,
          )
          const call = state.tools.calls().find(({ tool }) => tool === 'read')
          if (!call) throw Error('Missing approved-source reader call.')
          expect((await c.tools.readLog(call.id)).text).toBe(
            'module supplied;\n',
          )
          const proof = await c.review.getResult({ stepRunId: consumed.id })
          await c.review.approve(proof.ref)
          await until(() => current().state.execution.status === 'completed')
          expect(
            (await c.execution.preview({ flow, scope: range })).steps.map(
              ({ stepId, action }) => [stepId, action],
            ),
          ).toEqual([
            [owner, 'reuse'],
            [reader, 'reuse'],
          ])
        }
        expect(readFileSync(join(root, 'chip.sv'), 'utf8')).toBe(supplied)
      } finally {
        await t.close()
      }
    }
  },
  60000,
)

linux(
  'Supplied partial outputs and writable modifiers use the declaring schema',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const owner = 'chip.chip'
    const modifier = 'patch.patch'
    const reader = 'verify.verify'
    for (const mode of [
      'valid',
      'invalid supplied',
      'invalid update',
    ] as const) {
      const supplied =
        mode === 'invalid supplied' ? '{"ok":0}\n' : '{"ok":true}\n'
      const updated =
        mode === 'invalid update' ? '{"ok":"no"}\n' : '{"ok":false}\n'
      const t = await setup(
        '/bin/false',
        `    cwd: .
  report:
    cmd: "/bin/sh -c 'echo report > report.md'"
    cwd: .
  patch:
    cmd: "/bin/cp replacement.json supplied.json"
    cwd: .
  read:
    cmd: "/bin/cat supplied.json"
    cwd: .
`,
        `${header}gate: manual
outputs:
  data: {paths: [generated.json], schema: data.schema.json}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [data]}
  - report: {type: tool, tool: report, write: [report]}
---
`,
        `${header}gate: manual
inputs: [data]
tasks:
  - read: {type: tool, tool: read, read: [data]}
---
`,
      )
      const { c, root, state } = t
      const file = join(root, 'supplied.json')
      try {
        const definition = await c.workflow.getDefinition({
          ...flow,
          kind: 'step',
        })
        writeFileSync(
          join(dirname(definition.path), 'data.schema.json'),
          '{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}',
        )
        const patch = await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'patch' },
          content: `${header}gate: manual
modifies: [data]
tasks:
  - patch: {type: tool, tool: patch, read: [data], write: [data]}
---
`,
        })
        writeFileSync(
          join(dirname(patch.path), 'data.schema.json'),
          mode === 'invalid update' ? 'true' : 'false',
        )
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'patch' },
          content: `${header}steps: [patch]\n---\n`,
        })
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            '\n  - patch\nsources:\n  data: {paths: [supplied.json], writable: true}\n---\n',
          ),
        })
        writeFileSync(file, supplied)
        writeFileSync(join(root, 'replacement.json'), updated)
        t.git('add', 'supplied.json', 'replacement.json')
        t.git('commit', '-qm', 'Supplied JSON')
        for (const tool of await c.tools.check())
          if (tool.status === 'untrusted')
            await c.workspace.trustExternalSource(tool.source, tool.revision)
        const id = await t.start()
        const current = () => state.executions.get(id)
        const runFor = (step: string) =>
          current().runs.find((run) => run.stepId === step)
        const calls = () =>
          state.tools
            .calls()
            .map(({ tool }) => tool)
            .sort()
        async function resultAt(
          step: StepInstanceId,
          status: 'failed' | 'waiting',
        ) {
          try {
            await until(() => runFor(step)?.status === status)
          } catch (cause) {
            const observed = current().state.steps[step]
            const statuses = state.tools
              .calls()
              .map(({ tool, status }) => ({ tool, status }))
            throw Error(
              `${mode}: ${step} expected ${status}; observed ${observed?.status ?? 'missing'} (${observed?.reason ?? 'no reason'}); calls ${JSON.stringify(statuses)}`,
              { cause },
            )
          }
          const run = runFor(step)
          if (!run) throw Error(`Missing ${status} run for ${step}.`)
          return c.review.getResult({ stepRunId: run.id })
        }
        async function refuseSchema(step: typeof owner | typeof modifier) {
          const result = await resultAt(step, 'failed')
          expect(current().state.steps[step]?.reason).toContain(
            'Schema mismatch in supplied.json at /ok',
          )
          expect(result.approval).toBeNull()
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          expect(runFor(reader)).toBeUndefined()
          expect(readFileSync(file, 'utf8')).toBe(supplied)
        }
        if (mode === 'invalid supplied') {
          await refuseSchema(owner)
          expect(runFor(modifier)).toBeUndefined()
          expect(calls()).toEqual(['report'])
          expect(existsSync(join(root, 'report.md'))).toBe(false)
          continue
        }
        const approvedSource = await resultAt(owner, 'waiting')
        expect(runFor(reader)).toBeUndefined()
        await c.review.approve(approvedSource.ref)
        if (mode === 'invalid update') {
          await refuseSchema(modifier)
          expect(calls()).toEqual(['patch', 'report'])
          continue
        }
        const approvedUpdate = await resultAt(modifier, 'waiting')
        expect(runFor(reader)).toBeUndefined()
        expect(readFileSync(file, 'utf8')).toBe(supplied)
        await c.review.approve(approvedUpdate.ref)
        await resultAt(reader, 'waiting')
        const call = state.tools.calls().find(({ tool }) => tool === 'read')
        if (!call) throw Error('Missing supplied JSON reader call.')
        expect((await c.tools.readLog(call.id)).text).toBe(updated)
        expect(readFileSync(file, 'utf8')).toBe(updated)
        expect(calls()).toEqual(['patch', 'read', 'report'])
      } finally {
        await t.close()
      }
    }
  },
  60000,
)

linux(
  'Fully supplied builtin results use real checks and an exact no-write approval',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const owner = 'chip.chip'
    const reader = 'verify.verify'
    const modifier = 'patch.patch'
    const rtl = 'module supplied;\nendmodule\n'
    const report = 'Supplied report\n'
    const updated = `${rtl}// approved update\n`
    const missingCheck =
      '  - {kind: tool, call: generate_outputs, select: $.exit_code, operator: eq, value: 0}\n'
    for (const mode of [
      'declarative',
      'tool',
      'missing',
      'drift',
      'mixed',
    ] as const) {
      const ownerDefinition = `${header}gate: manual
outputs:
  rtl: {paths: [generated.sv]}
  report: {paths: [report.md]}
${mode === 'mixed' ? 'modifies: [external]\n' : ''}tasks:
  - generate: {type: tool, tool: lint, write: [rtl, report${mode === 'mixed' ? ', external' : ''}]}
${mode === 'tool' ? '  - lint_source: {type: tool, tool: validate, read: [rtl]}\n' : ''}run: [{generate: {as: generate_outputs}}${mode === 'tool' ? ', {lint_source: {as: checked_source}}' : ''}]
pass:
  - {kind: exists, artifact: rtl}
  - {kind: exists, artifact: report}
${
  mode === 'tool'
    ? '  - {kind: tool, call: checked_source, select: $.exit_code, operator: eq, value: 0}\n'
    : ''
}---
`
      const t = await setup(
        "/bin/sh -c 'echo overwritten > chip.sv; exit 17'",
        `    cwd: .
    parse: unused_generator_parser
  validate:
    cmd: "/bin/grep -Fx 'module supplied;' chip.sv"
    cwd: .
  read:
    cmd: "/bin/cat chip.sv"
    cwd: .
  patch:
    cmd: "/bin/cp replacement.sv chip.sv"
    cwd: .
`,
        mode === 'mixed'
          ? ownerDefinition
              .replace('modifies: [external]\n', '')
              .replace('write: [rtl, report, external]', 'write: [rtl, report]')
          : ownerDefinition,
        `${header}gate: manual
inputs: [rtl]
tasks:
  - read: {type: tool, tool: read, read: [rtl]}
---
`,
      )
      const { c, git, root, state } = t
      const snapshot = () => ({
        head: git('rev-parse', 'HEAD').toString(),
        count: git('rev-list', '--count', 'HEAD').toString(),
        rtl: readFileSync(join(root, 'chip.sv'), 'utf8'),
        report: existsSync(join(root, 'prebuilt.md'))
          ? readFileSync(join(root, 'prebuilt.md'), 'utf8')
          : undefined,
      })
      const current = (id: string) => state.executions.get(id)
      const fromReader = () =>
        c.execution.preview({ flow, scope: { type: 'from', from: reader } })
      const toOwner = () =>
        c.execution.preview({ flow, scope: { type: 'to', to: owner } })
      const begin = async (previewId: string) =>
        (await c.execution.execute({ previewId })).executionId
      const stepKey = { ...flow, kind: 'step' } as const
      async function ownerContent(content: string) {
        const { revision } = await c.workflow.getDefinition(stepKey)
        await c.workflow.saveDefinition({ key: stepKey, revision, content })
      }
      async function at(
        id: string,
        step: StepInstanceId,
        status: 'waiting' | 'failed' | 'blocked',
      ) {
        const find = () => current(id).runs.find((run) => run.stepId === step)
        try {
          await until(() => find()?.status === status)
        } catch (cause) {
          const observed = current(id).state.steps[step]
          throw Error(
            `${mode}: ${step} expected ${status}, observed ${observed?.status ?? 'missing'} (${observed?.reason ?? 'no reason'})`,
            { cause },
          )
        }
        const run = find()
        if (!run) throw Error(`Missing ${step} run.`)
        return run
      }
      function expectHeld(id: string) {
        expect(current(id).state.steps[reader]?.currentRunId).toBeNull()
        expect(current(id).runs.some((run) => run.stepId === reader)).toBe(
          false,
        )
        expect(
          state.tools
            .calls()
            .some((call) => call.executionId === id && call.tool === 'read'),
        ).toBe(false)
      }
      try {
        writeFileSync(join(root, 'chip.sv'), rtl)
        git('add', 'chip.sv')
        if (mode !== 'missing') {
          writeFileSync(join(root, 'prebuilt.md'), report)
          git('add', 'prebuilt.md')
        }
        if (mode === 'tool') {
          writeFileSync(join(root, 'replacement.sv'), updated)
          git('add', 'replacement.sv')
          await c.workflow.createDefinition({
            key: { ...flow, kind: 'step', id: 'patch' },
            content: `${header}gate: manual
modifies: [rtl]
tasks:
  - patch: {type: tool, tool: patch, read: [rtl], write: [rtl]}
---
`,
          })
          await c.workflow.createDefinition({
            key: { ...flow, kind: 'stage', id: 'patch' },
            content: `${header}steps: [patch]\n---\n`,
          })
        }
        if (mode === 'mixed') {
          writeFileSync(join(root, 'external.txt'), 'external\n')
          git('add', 'external.txt')
        }
        git('commit', '-qm', 'Supplied results')
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            `${mode === 'tool' ? '\n  - patch' : ''}
sources:
  rtl: {paths: ["chip*.sv"], writable: ${mode === 'tool'}}
  report: {paths: [prebuilt.md]}
${mode === 'mixed' ? '  external: {paths: [external.txt], writable: true}\n' : ''}---
`,
          ),
        })
        if (mode === 'mixed') await ownerContent(ownerDefinition)
        for (const item of await c.tools.check())
          if (item.status === 'untrusted')
            await c.workspace.trustExternalSource(item.source, item.revision)

        const before = snapshot()
        const plan = await fromReader()
        expect(plan.steps.find(({ stepId }) => stepId === owner)).toMatchObject(
          {
            action: 'run',
            gate: 'manual',
            reason: 'Required prerequisite outside the requested range.',
          },
        )
        const id = await begin(plan.id)
        if (mode === 'missing' || mode === 'mixed') {
          await at(id, owner, 'blocked')
          expect(current(id).state.steps[owner]?.reason).toContain(
            mode === 'missing'
              ? 'Supplied output is missing: report'
              : 'run.generate_outputs: Cannot safely skip a write to supplied artifact rtl.',
          )
          expectHeld(id)
          expect(state.tools.calls()).toEqual([])
          expect(snapshot()).toEqual(before)
          continue
        }
        const proof = await at(id, owner, 'waiting')
        const ref = (await c.review.getResult({ stepRunId: proof.id })).ref
        const invocations = state.tools.invocations(proof.id)
        const checks = await c.review.getChecks(ref)
        expect(checks.map(({ status }) => status)).toEqual(
          mode === 'tool'
            ? ['passed', 'passed', 'passed']
            : ['passed', 'passed'],
        )
        if (mode === 'tool') {
          const [call] = state.tools.calls()
          expect(state.tools.calls()).toHaveLength(1)
          if (!call) throw Error('Missing read-only validation call.')
          expect(call.tool).toBe('validate')
          expect(invocations).toMatchObject([
            { declarationId: 'checked_source', toolCallIds: [call.id] },
          ])
          expect(checks[2]?.evidence).toContainEqual({
            kind: 'tool_call',
            id: call.id,
          })
        } else {
          expect(state.tools.calls()).toEqual([])
          expect(invocations).toEqual([])
        }
        expectHeld(id)
        if (mode === 'drift') {
          writeFileSync(join(root, 'chip_extra.sv'), 'module extra;\n')
          await expect(c.review.approve(ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'Supplied output changed: rtl',
          })
          expectHeld(id)
          expect(snapshot()).toEqual(before)
          continue
        }

        function setBaseline(paths: string[]) {
          const record = current(id)
          if (!record.outputPaths) throw Error('Missing saved output baseline.')
          record.outputPaths[proof.id] = paths
          state.executions.save(record)
        }
        if (mode === 'declarative') {
          // Model the pre-validation checkpoint: supplied paths classified as writes.
          setBaseline(['chip.sv', 'prebuilt.md'])
          await expect(c.review.approve(ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: expect.stringContaining('validation snapshot'),
          })
          expectHeld(id)
          setBaseline([])
        } else {
          expect(current(id).runs.some((run) => run.stepId === modifier)).toBe(
            false,
          )
        }
        expect((await c.review.approve(ref)).actor).toBe('user')
        const local = current(id).workChains?.[proof.workId]
        if (local) {
          expect(local.head).toBe(before.head.trim())
          expect(state.results.get(proof.id).mergeState).toBe('pending')
        } else {
          expect(state.results.get(proof.id).commit).toBe(before.head.trim())
        }
        expect(snapshot()).toEqual(before)
        if (mode === 'tool') {
          const update = await at(id, modifier, 'waiting')
          expectHeld(id)
          const result = await c.review.getResult({ stepRunId: update.id })
          await c.review.approve(result.ref)
        }
        const consumed = await at(id, reader, 'waiting')
        if (mode === 'declarative')
          expect(consumed.revision).toBe(before.head.trim())
        const read = state.tools.calls().find(({ tool }) => tool === 'read')
        if (!read) throw Error('Missing source reader call.')
        expect((await c.tools.readLog(read.id)).text).toBe(
          mode === 'tool' ? updated : rtl,
        )
        const result = await c.review.getResult({ stepRunId: consumed.id })
        await c.review.approve(result.ref)
        expect(current(id).state.execution.status).toBe('completed')
        expect(state.results.get(proof.id).commit).toBe(before.head.trim())
        expect(state.tools.calls().some(({ tool }) => tool === 'lint')).toBe(
          false,
        )
        const warm = await c.execution.preview({ flow })
        expect(warm.steps.map(({ action }) => action)).toEqual(
          mode === 'tool' ? ['reuse', 'reuse', 'reuse'] : ['reuse', 'reuse'],
        )
        if (mode === 'tool') continue
        expect(snapshot()).toEqual(before)
        setBaseline(['chip.sv', 'prebuilt.md'])
        expect((await fromReader()).steps.map(({ action }) => action)).toEqual([
          'run',
          'run',
        ])
        await ownerContent(
          ownerDefinition.replace('\n---\n', `\n${missingCheck}---\n`),
        )
        const failing = await fromReader()
        const failId = await begin(failing.id)
        const failed = await at(failId, owner, 'failed')
        await until(() => current(failId).state.execution.status === 'failed')
        const rejected = await c.review.getResult({ stepRunId: failed.id })
        expect(await c.review.getChecks(rejected.ref)).toContainEqual(
          expect.objectContaining({
            status: 'failed',
            reason: 'Missing evidence.',
          }),
        )
        await expect(c.review.approve(rejected.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
        })
        expect(state.tools.invocations(failed.id)).toEqual([])
        expectHeld(failId)
        expect(snapshot()).toEqual(before)
        await ownerContent(ownerDefinition)
        const validation = await begin((await toOwner()).id)
        const next = await at(validation, owner, 'waiting')
        const exact = await c.review.getResult({ stepRunId: next.id })
        await c.review.approve(exact.ref)
        const replay = await fromReader()
        expect(
          replay.steps.map(({ stepId, action }) => [stepId, action]),
        ).toEqual([[reader, 'reuse']])
        const callCount = state.tools.calls().length
        const reused = await begin(replay.id)
        expect(current(reused).runs).toEqual([])
        expect(current(reused).state.steps[reader]?.currentRunId).toBe(
          consumed.id,
        )
        expect(state.tools.calls()).toHaveLength(callCount)
        expect(snapshot()).toEqual(before)
      } finally {
        await t.close()
      }
    }
  },
  60000,
)

linux(
  'Cached descendants require current partial supplied-source validation',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const owner = 'chip.chip'
    const reader = 'verify.verify'
    const modifier = 'format.format'
    const relay = 'relay.relay'
    const ordered = 'ordered.ordered'
    const companion = 'companion.companion'
    const independent = 'control.control'
    const consumers = [reader, modifier, relay, ordered]
    const unaffected = [companion, independent] as const
    const baselineSteps = [
      owner,
      modifier,
      reader,
      relay,
      ordered,
      ...unaffected,
    ] as const
    const ownerDefinition = `${header}gate: manual
outputs:
  rtl: {paths: [chip.sv]}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
  - report: {type: tool, tool: report, write: [report]}
run: [{generate: {as: generate_rtl}}, report]
pass:
  - {kind: exists, artifact: rtl}
  - {kind: exists, artifact: report}
---
`
    const readerDefinition = `${header}gate: manual
inputs: [{rtl: {invalidate_on_change: false}}]
outputs:
  verified: {paths: [verified.txt]}
tasks:
  - read: {type: tool, tool: read, read: [rtl], write: [verified]}
---
`
    const commands = {
      report: 'echo report > report.md',
      format: "echo 'module formatted; endmodule' > chip.sv",
      read: 'cat chip.sv > verified.txt',
      relay: 'cat verified.txt > relay.txt',
      ordered: 'echo ordered > ordered.txt',
      companion: 'cat report.md > companion.txt',
      control: 'cat reference.txt > control.txt',
    }
    const t = await setup(
      "/bin/sh -c 'exit 17'",
      `    cwd: .\n${Object.entries(commands)
        .map(([id, command]) => {
          const shell = `/bin/sh -c ${JSON.stringify(command)}`
          return `  ${id}:\n    cmd: ${JSON.stringify(shell)}\n    cwd: .`
        })
        .join('\n')}\n`,
      ownerDefinition,
      readerDefinition,
    )
    const { c, git, root, state } = t
    const current = (id: string) => state.executions.get(id)
    const from = (step: StepInstanceId, force = false) =>
      c.execution.preview({ flow, scope: { type: 'from', from: step }, force })
    const toOwner = (force = false) =>
      c.execution.preview({ flow, scope: { type: 'to', to: owner }, force })
    const start = async (previewId: string) =>
      (await c.execution.execute({ previewId })).executionId
    const actions = (preview: Awaited<ReturnType<typeof from>>) =>
      Object.fromEntries(
        preview.steps.map(({ stepId, action }) => [stepId, action]),
      )
    async function waiting(id: string, stepId: StepInstanceId) {
      const run = () =>
        current(id).runs.find(
          (r) => r.stepId === stepId && r.status === 'waiting',
        )
      try {
        await until(() => !!run())
      } catch (cause) {
        throw Error(
          `Expected ${stepId} at its manual gate: ${JSON.stringify(current(id).state.steps[stepId])}`,
          { cause },
        )
      }
      const found = run()
      if (!found) throw Error(`Missing waiting run for ${stepId}.`)
      return c.review.getResult({ stepRunId: found.id })
    }
    async function saveStep(id: string, content: string) {
      const key = { ...flow, kind: 'step', id } as const
      const { revision } = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({ key, revision, content })
    }
    function expectWithheld(preview: Awaited<ReturnType<typeof from>>) {
      expect(actions(preview)).toEqual(
        Object.fromEntries([owner, ...consumers].map((id) => [id, 'run'])),
      )
      expect(
        preview.steps.find(({ stepId }) => stepId === owner),
      ).toMatchObject({
        gate: 'manual',
        approval: false,
        reason: 'Required prerequisite outside the requested range.',
      })
    }
    try {
      writeFileSync(join(root, 'chip.sv'), 'module supplied; endmodule\n')
      writeFileSync(join(root, 'reference.txt'), 'reference\n')
      git('add', 'chip.sv', 'reference.txt')
      git('commit', '-qm', 'Supplied inputs')
      const stages = [
        {
          id: 'format',
          fields: 'modifies: [rtl]',
          task: 'read: [rtl], write: [rtl]',
        },
        { id: 'relay', input: 'verified' },
        { id: 'ordered' },
        { id: 'companion', input: 'report' },
        { id: 'control', input: 'reference' },
      ]
      for (const { id, fields, task, input } of stages) {
        const declarations =
          fields ??
          `${input ? `inputs: [${input}]\n` : ''}outputs:\n  ${id}: {paths: [${id}.txt]}`
        const access =
          task ?? `${input ? `read: [${input}], ` : ''}write: [${id}]`
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id },
          content: `${header}gate: manual
${declarations}
tasks:
  - execute: {type: tool, tool: ${id}, ${access}}
---
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id },
          content: `${header}steps: [${id}]\n---\n`,
        })
      }
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          `
  - format
  - relay
  - ordered: {overrides: {ordered: {run_after: [relay.relay]}}}
  - companion
  - control
sources:
  rtl: {paths: [chip.sv], writable: true}
  reference: {paths: [reference.txt]}
---
`,
        ),
      })
      const graph = await c.workflow.resolveFlow(flow)
      expect(graph.dependencies.filter(({ to }) => to === ordered)).toEqual([
        { from: relay, to: ordered, reason: 'run_after' },
      ])
      for (const tool of await c.tools.check())
        if (tool.status === 'untrusted')
          await c.workspace.trustExternalSource(tool.source, tool.revision)
      const baseline = await t.start()
      const cached = new Map<StepInstanceId, string>()
      for (const step of baselineSteps) {
        const result = await waiting(baseline, step)
        await c.review.approve(result.ref)
        cached.set(step, result.ref.stepRunId)
      }
      await until(
        () => current(baseline).state.execution.status === 'completed',
      )
      const bytes = () => readFileSync(join(root, 'chip.sv'), 'utf8')
      expect(bytes()).toBe('module formatted; endmodule\n')
      expect(readFileSync(join(root, 'relay.txt'), 'utf8')).toBe(bytes())
      expect(actions(await from(reader))).toEqual({
        [reader]: 'reuse',
        [relay]: 'reuse',
        [ordered]: 'reuse',
      })
      expect(actions(await from(relay))).toEqual({
        [relay]: 'reuse',
        [ordered]: 'reuse',
      })
      expect(actions(await from(reader, true))).toEqual({
        [owner]: 'reuse',
        [modifier]: 'reuse',
        [reader]: 'run',
        [relay]: 'run',
        [ordered]: 'run',
      })

      const forced = await toOwner(true)
      expect(actions(forced)).toEqual({ [owner]: 'run' })
      const unapproved = await start(forced.id)
      const pending = await waiting(unapproved, owner)
      expect(pending.approval).toBeNull()
      expectWithheld(await from(relay))
      await c.review.approve(pending.ref)
      await until(
        () => current(unapproved).state.execution.status === 'completed',
      )
      expect(actions(await from(ordered))).toEqual({ [ordered]: 'reuse' })

      const head = git('rev-parse', 'HEAD').toString()
      await saveStep(
        'chip',
        ownerDefinition.replace(
          '\n---\n',
          '\n  - {kind: tool, call: generate_rtl, select: $.exit_code, operator: eq, value: 0}\n---\n',
        ),
      )
      expectWithheld(await from(reader))
      expect(actions(await c.execution.preview({ flow }))).toMatchObject({
        [companion]: 'reuse',
        [independent]: 'reuse',
      })
      const attempts = new Set(state.tools.calls().map(({ id }) => id))
      const blocked = await from(relay)
      expectWithheld(blocked)
      const failed = await start(blocked.id)
      await until(() => current(failed).state.execution.status === 'failed')
      expect(current(failed).runs.map(({ stepId }) => stepId)).toEqual([owner])
      const [failedRun] = current(failed).runs
      if (!failedRun) throw Error('Missing failed validator.')
      const result = await c.review.getResult({ stepRunId: failedRun.id })
      expect(await c.review.getChecks(result.ref)).toContainEqual(
        expect.objectContaining({
          check: expect.objectContaining({ call: 'generate_rtl' }),
          status: 'failed',
          reason: 'Missing evidence.',
        }),
      )
      await expect(c.review.approve(result.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(
        state.tools
          .calls()
          .filter(({ id }) => !attempts.has(id))
          .map(({ tool }) => tool),
      ).toEqual(['report'])
      expect(git('rev-parse', 'HEAD').toString()).toBe(head)
      expect(bytes()).toBe('module formatted; endmodule\n')

      await saveStep('chip', ownerDefinition)
      // The newer failed proof still prevents fallback to the prior approval.
      expectWithheld(await from(relay))
      await saveStep(
        'verify',
        readerDefinition.replace(
          '\n---\n',
          '\npass: [{kind: exists, artifact: verified}]\n---\n',
        ),
      )
      expectWithheld(await from(ordered))
      await saveStep('verify', readerDefinition)
      const restore = await toOwner()
      expect(actions(restore)).toEqual({ [owner]: 'run' })
      const revalidation = await start(restore.id)
      const clean = await waiting(revalidation, owner)
      expectWithheld(await from(relay))
      await c.review.approve(clean.ref)
      await until(
        () => current(revalidation).state.execution.status === 'completed',
      )
      expect(bytes()).toBe('module formatted; endmodule\n')
      expect(readFileSync(join(root, 'report.md'), 'utf8')).toBe('report\n')
      cached.set(owner, clean.ref.stepRunId)

      const warmed = await c.execution.preview({ flow })
      expect(actions(warmed)).toEqual(
        Object.fromEntries([...cached.keys()].map((id) => [id, 'reuse'])),
      )
      const callCount = state.tools.calls().length
      const reused = await start(warmed.id)
      await until(() => current(reused).state.execution.status === 'completed')
      expect(current(reused).runs).toEqual([])
      for (const [id, runId] of cached)
        expect(current(reused).state.steps[id]).toMatchObject({
          currentRunId: runId,
          status: 'skipped',
          reused: true,
        })
      expect(state.tools.calls()).toHaveLength(callCount)
    } finally {
      await t.close()
    }
  },
  60000,
)

linux(
  'Check tools follows inherited commands without launching a task',
  async () => {
    const t = await setup('/missing/q3-lint')
    try {
      const { settings, tools } = t.c
      const marker = join(t.root, 'task-started')
      await settings.apply({
        layer: 'user',
        revision: (await settings.get('user')).revision,
        edits: [
          {
            op: 'set',
            path: ['tools', 'lint', 'cmd'],
            value: `/bin/touch ${marker}`,
          },
        ],
      })
      await t.trust()
      const [blocked] = await tools.check()
      expect(blocked).toMatchObject({ tool: 'lint', status: 'blocked' })
      expect(blocked?.stepIds).toEqual(['chip.chip'])
      await settings.apply({
        layer: 'project',
        revision: (await settings.get('project')).revision,
        edits: [{ op: 'remove', path: ['tools', 'lint', 'cmd'] }],
      })
      if ((await tools.check())[0]?.status === 'untrusted') await t.trust()
      expect(await tools.check()).toEqual([
        { tool: 'lint', status: 'ready', stepIds: ['chip.chip'] },
      ])
      expect(existsSync(marker)).toBe(false)
    } finally {
      await t.close()
    }
  },
)
linux(
  'flow selection and Check tools prepare only trusted setup, not flow tasks',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Isolated tool check\n'
    const t = await setup(
      '/bin/true',
      '',
      `${header}gate: manual
tasks:
  - simulate: {type: tool, tool: simulate}
---
`,
      `${header}gate: manual
tasks:
  - inspect: {type: tool, tool: other}
---
`,
    )
    try {
      const { c, observer, root } = t
      const dv = 'chip.chip'
      const sibling = 'verify.verify'
      await c.workflow.selectFlow(flow)
      async function problem(code: string, tool: string, stepId: string) {
        const { items } = await observer.problems.list({ flow })
        for (const candidate of items.filter((item) => item.code === code)) {
          const detail = await observer.problems.get(candidate.id)
          if (detail.target.kind === 'tool' && detail.target.tool === tool) {
            expect(detail.scope).toMatchObject({ flow, stepIds: [stepId] })
            return detail
          }
        }
        throw Error(`Missing ${code} for ${tool}.`)
      }
      expect(await problem('TOOL_BLOCKED', 'simulate', dv)).toMatchObject({
        message: 'No command configured for tool simulate',
      })
      const bin = join(root, 'fixture-bin')
      mkdirSync(bin)
      const simulator = join(bin, 'q3-fixture-simulator')
      const simLaunch = join(root, 'sim-launched')
      const otherLaunch = join(root, 'other-launched')
      writeFileSync(
        simulator,
        `#!/bin/sh\n: > "${simLaunch}"\nprintf '%s\\n' "$EDA_MODE" "$SIM_ONLY"\n`,
        { mode: 0o755 },
      )
      const setupScript = join(root, '.q3studio', 'env.sh')
      const otherScript = join(root, '.q3studio', 'other.sh')
      const simMarker = join(root, 'sim-setup')
      const otherMarker = join(root, 'other-setup')
      const simSetup = `: > "${simMarker}"\nexport PATH="${bin}:$PATH" EDA_MODE=interactive SIM_ONLY=sim-scope\n`
      writeFileSync(setupScript, simSetup)
      writeFileSync(otherScript, `: > "${otherMarker}"\nreturn 1\n`)
      writeFileSync(
        join(root, '.q3studio', 'config.yaml'),
        `tools:
  simulate:
    cmd: q3-fixture-simulator
    setup_script: env.sh
    env: {EDA_MODE: batch}
  other:
    cmd: ${JSON.stringify(`/bin/sh -c ': > "${otherLaunch}"; printf "%s\\n" "$EDA_MODE" "$SIM_ONLY"'`)}
    setup_script: other.sh
`,
      )
      await c.workflow.selectFlow(flow)
      const noDispatch = async () => {
        expect(
          (await observer.execution.listExecutions({ flow })).items,
        ).toEqual([])
        expect((await observer.tools.listHistory()).items).toEqual([])
        expect(existsSync(simLaunch)).toBe(false)
        expect(existsSync(otherLaunch)).toBe(false)
      }
      await noDispatch()
      async function untrusted(
        tool: string,
        source: string,
        stepId: string,
        results?: ToolCheck[],
      ) {
        const check = (results ?? (await c.tools.check())).find(
          (row) => row.tool === tool,
        )
        if (check?.status !== 'untrusted')
          throw Error(
            `Expected trust gate for ${tool}: ${JSON.stringify(check)}`,
          )
        expect(check).toMatchObject({ source, stepIds: [stepId] })
        await expect(
          observer.workspace.trustExternalSource(check.source, check.revision),
        ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        return check
      }
      for (const [tool, stepId] of [
        ['simulate', dv],
        ['other', sibling],
      ] as const) {
        const check = await untrusted(tool, `tool:${tool}`, stepId)
        await c.workspace.trustExternalSource(check.source, check.revision)
      }
      const stale = await untrusted('simulate', setupScript, dv)
      writeFileSync(setupScript, `${simSetup}# current revision\n`)
      await expect(
        c.workspace.trustExternalSource(stale.source, stale.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const current = await untrusted('simulate', setupScript, dv)
      expect(current.revision).not.toBe(stale.revision)
      const other = await untrusted('other', otherScript, sibling)
      await c.workspace.trustExternalSource(current.source, current.revision)
      await c.workspace.trustExternalSource(other.source, other.revision)
      expect(await problem('TOOL_UNCHECKED', 'simulate', dv)).toMatchObject({
        severity: 'info',
      })
      expect(existsSync(simMarker)).toBe(false)
      expect(existsSync(otherMarker)).toBe(false)
      await noDispatch()
      const checked = await c.tools.check()
      const blocked: ToolCheck = {
        tool: 'other',
        status: 'blocked',
        stepIds: [sibling],
        reason: 'Tool setup failed or changed.',
      }
      const executable = await untrusted('simulate', simulator, dv, checked)
      expect(checked).toEqual([executable, blocked])
      expect(existsSync(simMarker)).toBe(true)
      expect(existsSync(otherMarker)).toBe(true)
      await noDispatch()
      await c.workspace.trustExternalSource(
        executable.source,
        executable.revision,
      )
      const checks = await c.tools.check()
      expect(checks).toEqual([
        { tool: 'simulate', status: 'ready', stepIds: [dv] },
        blocked,
      ])
      await noDispatch()
      writeFileSync(otherScript, 'export EDA_MODE=other-scope\n')
      const changed = await untrusted('other', otherScript, sibling)
      expect(changed.revision).not.toBe(other.revision)
      await c.workspace.trustExternalSource(changed.source, changed.revision)
      expect(await c.tools.check()).toEqual([
        { tool: 'simulate', status: 'ready', stepIds: [dv] },
        { tool: 'other', status: 'ready', stepIds: [sibling] },
      ])
      await noDispatch()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      const { items } = await observer.tools.listHistory()
      expect(items).toHaveLength(2)
      for (const [tool, stepId, log] of [
        ['simulate', dv, 'batch\nsim-scope\n'],
        ['other', sibling, 'other-scope\n\n'],
      ] as const) {
        const call = items.find((item) => item.tool === tool)
        if (!call) throw Error(`Missing launched ${tool}.`)
        expect(call).toMatchObject({
          executionId: id,
          stepId,
          status: 'completed',
        })
        expect((await observer.tools.readLog(call.id)).text).toBe(log)
      }
      expect(existsSync(simLaunch)).toBe(true)
      expect(existsSync(otherLaunch)).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'flow preview reports an active unset artifact and tool mapping cannot widen task grants',
  async () => {
    const t = await setup(
      `/bin/sh -c 'touch launched; cat "$1"' fixture {sources}`,
      '    cwd: .\n',
    )
    try {
      const { c, observer, git, root, state } = t
      const key = { ...flow, kind: 'step' } as const
      const step = await observer.workflow.getDefinition(key)
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Scoped mappings\n'
      const text = `${header}params:
  optional_source: {type: string}
  enabled: {type: boolean, default: true}
tasks:
  - optional:
      type: tool
      tool: lint
      read: ["{{optional_source}}"]
  - finish: {type: tool, tool: lint}
run:
  - optional: {as: conditional, when: 'enabled == true'}
  - finish
---
`
      const preview = (content: string) =>
        observer.workflow.previewFlow({ flow, drafts: [{ key, content }] })
      const active = await preview(text)
      expect(active.resolved).toBeNull()
      expect(active.diagnostics).toMatchObject([
        {
          code: 'INVALID_DEFINITION',
          severity: 'error',
          message:
            'Invalid step: chip. chip.chip tasks.optional.read: Expected artifact parameter {{optional_source}} in chip.chip.',
          location: {
            path: step.path,
            line: text.split('\n').indexOf('tasks:') + 1,
            column: 1,
          },
        },
      ])
      const excluded = await preview(
        text.replace('default: true', 'default: false'),
      )
      expect(excluded.diagnostics).toEqual([])
      expect(excluded.resolved?.stages[0]?.steps[0]?.taskFlow).toMatchObject({
        invocations: [{ id: 'finish', taskId: 'finish', next: null }],
      })
      expect((await observer.execution.listExecutions({ flow })).items).toEqual(
        [],
      )
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          '\nsources: {rtl: {paths: [chip.v]}, extra: {paths: [extra.v]}}\n---\n',
        ),
      })
      const blockedStep = `${header}gate: manual
inputs: [rtl, extra]
tasks:
  - verify:
      type: tool
      tool: lint
      read: [rtl]
      with: {sources: {artifact: rtl}}
run:
  - verify: {as: ungranted, with: {sources: {artifact: extra}}}
---
`
      await c.workflow.saveDefinition({
        key,
        revision: step.revision,
        content: blockedStep,
      })
      writeFileSync(join(root, 'chip.v'), '// allowed fixture\n')
      writeFileSync(join(root, 'extra.v'), '// only STEP-granted fixture\n')
      git('add', 'chip.v', 'extra.v')
      git('commit', '-qm', 'mapping fixture')
      await t.trust()
      const executionId = await t.start()
      await until(
        () =>
          state.executions.get(executionId).state.execution.status ===
          'blocked',
      )
      const [run] = (await observer.execution.listStepRuns({ executionId }))
        .items
      if (!run) throw Error('Missing reserved work.')
      expect(await observer.execution.getState(executionId)).toMatchObject({
        steps: {
          'chip.chip': {
            currentRunId: run.id,
            status: 'blocked',
            reason:
              'Tool lint argument sources cannot be resolved within the task grants.',
          },
        },
      })
      expect(existsSync(join(run.worktree, 'extra.v'))).toBe(true)
      expect(existsSync(join(run.worktree, 'launched'))).toBe(false)
      expect(
        (await observer.execution.listInvocations({ stepRunId: run.id })).items,
      ).toEqual([])
      expect((await observer.tools.listHistory()).items).toEqual([])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'same-step tools isolate default call directories and map worktree reports',
  async () => {
    const t = await setup(
      `/bin/sh -c 'printf "%s" "$1" > simv; printf "%s" "$1 report" > "$2"; pwd' fixture {label} {out}`,
      '  checkout:\n    cmd: /bin/pwd\n    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Isolated calls
gate: manual
outputs:
  alpha: {paths: [alpha.txt]}
  beta: {paths: [beta.txt]}
tasks:
  - alpha:
      type: tool
      tool: lint
      with: {label: alpha, out: {artifact: alpha}}
      write: [alpha]
  - beta:
      type: tool
      tool: lint
      with: {label: beta, out: {artifact: beta}}
      write: [beta]
  - checkout: {type: tool, tool: checkout}
---
`,
    )
    try {
      const { c, observer, root, state } = t
      const checks = await c.tools.check()
      expect(checks).toHaveLength(2)
      for (const row of checks) {
        if (row.status !== 'untrusted') throw Error('Missing binding trust.')
        await c.workspace.trustExternalSource(row.source, row.revision)
      }
      const executionId = await t.start()
      await until(
        () =>
          state.executions.get(executionId).state.execution.status ===
          'waiting',
      )
      const [run] = (await observer.execution.listStepRuns({ executionId }))
        .items
      if (!run) throw Error('Missing assigned step run.')
      const { items: invocations } = await observer.execution.listInvocations({
        stepRunId: run.id,
      })
      expect(invocations).toHaveLength(3)
      expect((await observer.tools.listHistory()).items).toHaveLength(3)
      const callDirectories = new Set<string>()
      for (const taskId of ['alpha', 'beta', 'checkout']) {
        const invocation = invocations.find((item) => item.taskId === taskId)
        const [callId] = invocation?.toolCallIds ?? []
        if (!invocation || !callId) throw Error(`Missing ${taskId} call.`)
        expect(invocation.toolCallIds).toEqual([callId])
        expect(await observer.tools.getCall(callId)).toMatchObject({
          executionId,
          stepId: 'chip.chip',
          taskInvocationId: invocation.id,
          worktree: run.worktree,
          status: 'completed',
        })
        const cwd = (await observer.tools.readLog(callId)).text.trim()
        if (taskId === 'checkout') {
          expect(cwd).toBe(run.worktree)
          continue
        }
        expect(cwd).toBe(
          join(
            root,
            '.q3studio',
            'state',
            'executions',
            executionId,
            'tools',
            callId,
            'work',
          ),
        )
        callDirectories.add(cwd)
        expect(readFileSync(join(cwd, 'simv'), 'utf8')).toBe(taskId)
        const report = `${taskId}.txt`
        expect(readFileSync(join(run.worktree, report), 'utf8')).toBe(
          `${taskId} report`,
        )
        expect(existsSync(join(cwd, report))).toBe(false)
        expect(existsSync(join(root, report))).toBe(false)
      }
      expect(callDirectories.size).toBe(2)
      expect(existsSync(join(run.worktree, 'simv'))).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'tool cwd refuses a symlink outside the assigned worktree before launch',
  async () => {
    const t = await setup('/bin/touch must-not-launch', '    cwd: escape\n')
    try {
      const { observer, root, state } = t
      const outside = join(root, '.q3studio', 'outside')
      mkdirSync(outside)
      symlinkSync(outside, join(root, 'escape'))
      t.git('add', 'escape')
      t.git('commit', '-qm', 'add cwd fixture')
      await t.trust()
      const executionId = await t.start()
      await until(
        () =>
          state.executions.get(executionId).state.execution.progress.blocked ===
          1,
      )
      const [run] = (await observer.execution.listStepRuns({ executionId }))
        .items
      if (!run) throw Error('Missing assigned step run.')
      expect(realpathSync(join(run.worktree, 'escape'))).toBe(
        realpathSync(outside),
      )
      expect(
        (await observer.execution.listActivities({ executionId })).items,
      ).toContainEqual(
        expect.objectContaining({
          stepId: 'chip.chip',
          stepRunId: run.id,
          message: 'Tool working directory must exist inside the worktree.',
        }),
      )
      const { items } = await observer.execution.listInvocations({
        stepRunId: run.id,
      })
      expect(items).toEqual([])
      expect((await observer.tools.listHistory()).items).toEqual([])
      expect(existsSync(join(outside, 'must-not-launch'))).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'denial rechecks trusted setup content without running it or revoking stale trust',
  async () => {
    const t = await setup('/bin/true', '    setup_script: env.sh\n')
    try {
      const original = 'touch setup-ran\n'
      writeFileSync(t.script, original)
      await t.trust()
      const [item] = await t.c.tools.check()
      if (item?.status !== 'untrusted' || item.source !== t.script)
        throw Error('Expected the setup script.')
      const { source, revision } = item
      await t.c.workspace.trustExternalSource(source, revision)
      const deny = () => t.c.workspace.denyExternalSource(source, revision)
      writeFileSync(t.script, 'touch changed-ran\n')
      const [changed] = await t.c.tools.check()
      if (changed?.status !== 'untrusted' || changed.source !== source)
        throw Error('Expected the revised setup script.')
      const target = { kind: 'source', id: source, revision }
      expect(changed.revision).not.toBe(revision)
      await expect(deny()).rejects.toMatchObject({
        code: 'CONFLICT',
        details: { target, currentRevision: changed.revision },
      })
      expect(t.state.tools.trusted(source, revision)).toBe(true)
      rmSync(t.script)
      await expect(deny()).rejects.toMatchObject({
        code: 'CONFLICT',
        details: { target },
      })
      writeFileSync(t.script, original)
      await deny()
      expect(t.state.tools.trusted(source, revision)).toBe(false)
      expect((await t.c.tools.check())[0]).toMatchObject(item)
      for (const marker of ['setup-ran', 'changed-ran'])
        expect(existsSync(join(t.root, '.q3studio', marker))).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'denial rejects a previously trusted command after its binding changes',
  async () => {
    const t = await setup('/bin/echo original')
    try {
      const [item] = await t.c.tools.check()
      if (item?.status !== 'untrusted') throw Error('Expected command trust.')
      const { source, revision } = item
      await t.trust()
      const config = join(t.root, '.q3studio', 'config.yaml')
      writeFileSync(config, 'tools:\n  lint:\n    cmd: /bin/echo changed\n')
      await expect(
        t.c.workspace.denyExternalSource(source, revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(t.state.tools.trusted(source, revision)).toBe(true)
      writeFileSync(config, 'tools:\n  lint:\n    cmd: /bin/echo original\n')
      await t.c.workspace.denyExternalSource(source, revision)
      expect(t.state.tools.trusted(source, revision)).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'trusted setup, effective environment and accepted nonzero exit over a socket',
  async () => {
    const t = await setup(
      "/bin/sh -c 'echo $MODE; echo $REPORT >&2; exit 7'",
      '    ok_returncodes: [7]\n    setup_script: env.sh\n    env:\n      MODE: batch\n',
    )
    try {
      const { c, state, script } = t
      writeFileSync(script, 'export MODE=interactive REPORT=old')
      await t.trust()
      const [prior] = await c.tools.check()
      if (prior?.status !== 'untrusted')
        throw Error('Setup must require trust.')
      writeFileSync(script, 'export MODE=interactive REPORT=current')
      await expect(
        c.workspace.trustExternalSource(prior.source, prior.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await t.trust()
      expect((await c.tools.check())[0]?.status).toBe('ready')
      expect(state.tools.calls()).toHaveLength(0)
      const id = await t.start()
      await until(
        () => state.executions.get(id).state.execution.status !== 'running',
      )
      const [call] = state.tools.calls()
      expect(call?.status).toBe('completed')
      if (!call) throw Error('No call.')
      expect((await c.tools.getCall(call.id)).exitCode).toBe(7)
      expect((await c.tools.readLog(call.id)).text).toBe('batch\ncurrent\n')
      expect((await c.tools.listHistory()).items[0]?.id).toBe(call.id)
      expect((await c.execution.getState(id)).execution.status).toBe('waiting')
    } finally {
      await t.close()
    }
  },
  45000,
)
linux(
  'interrupting Lint leaves the original place-and-route call running while Lint awaits Retry',
  async () => {
    const firstLog = 'lint entry\npartial ready\n'
    const t = await setup(
      `/bin/sh -c 'if test -f partial.txt; then echo "lint entry"; grep -qx partial partial.txt || exit 7; echo "retained partial verified"; echo complete > report.txt; else echo partial > partial.txt; echo "${firstLog.trim()}"; exec /bin/sleep infinity; fi'`,
      `    cwd: .
  route:
    cmd: ${JSON.stringify(`/bin/sh -c 'echo "route entry"; while ! test -f release; do sleep 0.05; done; echo "route completed"; echo routed > route.txt'`)}
    cwd: .
execution:
  max_parallel_worktrees: 2
`,
      `---
schema_version: 1
version: "1.0.0"
description: Lint
gate: manual
outputs: {report: {paths: [report.txt]}}
tasks:
  - lint: {type: tool, tool: lint, write: [report]}
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: Place and route
gate: manual
outputs: {layout: {paths: [route.txt]}}
tasks:
  - route: {type: tool, tool: route, write: [layout]}
---
`,
    )
    try {
      const { c, observer, state } = t
      for (const row of await c.tools.check()) {
        if (row.status !== 'untrusted') throw Error('Missing fixture trust.')
        await c.workspace.trustExternalSource(row.source, row.revision)
      }
      const executionId = await t.start()
      const current = () => state.executions.get(executionId).state
      const findLive = (tool: string) =>
        state.tools.live().find((call) => call.tool === tool)
      // Wait for both process entry logs, then use the public call records.
      await until(
        () => !!findLive('lint')?.lastLogAt && !!findLive('route')?.lastLogAt,
      )
      const calls = await observer.tools.listCalls()
      const lint = calls.find(({ tool }) => tool === 'lint')
      const peer = calls.find(({ tool }) => tool === 'route')
      if (!lint || !peer) throw Error('Missing parallel calls.')
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      const lintRun = runs.find(({ stepId }) => stepId === lint.stepId)
      const peerRun = runs.find(({ stepId }) => stepId === peer.stepId)
      if (!lintRun || !peerRun) throw Error('Missing parallel runs.')
      expect(lintRun.stepId).toBe('chip.chip')
      expect(peerRun.stepId).toBe('verify.verify')
      expect(lintRun.workId).not.toBe(peerRun.workId)
      expect(lint.worktree).toBe(lintRun.worktree)
      expect(peer.worktree).toBe(peerRun.worktree)
      expect(lint.worktree).not.toBe(peer.worktree)
      const log = async (id: string) => (await observer.tools.readLog(id)).text
      expect(await log(peer.id)).toBe('route entry\n')
      await expect(observer.tools.interrupt(lint.id)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      expect((await observer.tools.getCall(lint.id)).status).toBe('running')
      expect(await c.tools.interrupt(lint.id)).toMatchObject({
        id: lint.id,
        status: 'interrupted',
        actions: ['retry'],
      })
      expect(await observer.tools.getCall(peer.id)).toMatchObject({
        status: 'running',
        retryOf: null,
      })
      expect(await log(peer.id)).toBe('route entry\n')

      writeFileSync(join(peer.worktree, 'release'), '')
      await until(() => current().steps[peer.stepId]?.status === 'waiting')
      const history = async () =>
        (await observer.tools.listHistory()).items.filter(
          (call) => call.executionId === executionId,
        )
      expect((await history()).map(({ id }) => id).sort()).toEqual(
        [lint.id, peer.id].sort(),
      )
      expect(await observer.tools.getCall(peer.id)).toMatchObject({
        id: peer.id,
        taskInvocationId: peer.taskInvocationId,
        status: 'completed',
        retryOf: null,
        exitCode: 0,
      })
      expect(await log(peer.id)).toBe('route entry\nroute completed\n')
      expect(readFileSync(join(peer.worktree, 'route.txt'), 'utf8')).toBe(
        'routed\n',
      )
      expect(await log(lint.id)).toBe(firstLog)
      const partial = join(lint.worktree, 'partial.txt')
      expect(readFileSync(partial, 'utf8')).toBe('partial\n')
      expect(existsSync(join(lint.worktree, 'report.txt'))).toBe(false)
      expect(
        (await observer.execution.getState(executionId)).steps[lint.stepId],
      ).toMatchObject({ status: 'waiting', currentRunId: lintRun.id })
      const invocations = async () =>
        (await observer.execution.listInvocations({ stepRunId: lintRun.id }))
          .items
      expect(await invocations()).toMatchObject([
        {
          id: lint.taskInvocationId,
          status: 'interrupted',
          toolCallIds: [lint.id],
        },
      ])
      await expect(observer.tools.retry(lint.id)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      const retry = await c.tools.retry(lint.id)
      expect(retry.id).not.toBe(lint.id)
      expect(retry).toMatchObject({
        executionId,
        stepId: lint.stepId,
        taskInvocationId: lint.taskInvocationId,
        worktree: lint.worktree,
        retryOf: lint.id,
      })
      await until(
        () =>
          state.tools.call(retry.id).status === 'completed' &&
          current().steps[lint.stepId]?.status === 'waiting',
      )
      expect(await observer.execution.getStepRun(lintRun.id)).toMatchObject({
        id: lintRun.id,
        workId: lintRun.workId,
        revision: lintRun.revision,
        worktree: lintRun.worktree,
      })
      expect(await invocations()).toMatchObject([
        {
          id: lint.taskInvocationId,
          status: 'completed',
          toolCallIds: [lint.id, retry.id],
        },
      ])
      expect(await log(retry.id)).toBe(
        'lint entry\nretained partial verified\n',
      )
      expect(await log(lint.id)).toBe(firstLog)
      expect(readFileSync(partial, 'utf8')).toBe('partial\n')
      expect(readFileSync(join(lint.worktree, 'report.txt'), 'utf8')).toBe(
        'complete\n',
      )
      expect((await history()).map(({ id }) => id).sort()).toEqual(
        [lint.id, peer.id, retry.id].sort(),
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'interrupt is sticky across pause, retry links a new call, and a paused call restarts on resume',
  async () => {
    const t = await setup("/bin/sh -c 'echo begin; sleep 60'", '    cwd: .\n')
    try {
      const { c, observer, state } = t
      await t.trust()
      const events: string[] = []
      observer.subscribe((event) => {
        if (event.type === 'tools.log_available') events.push(event.toolCallId)
      })
      const id = await t.start()
      await until(() => events.length > 0)
      await until(() => typeof state.tools.live()[0]?.ramBytes === 'number')
      const call = (await c.tools.listCalls())[0]
      if (!call) throw Error('Missing live call.')
      expect((await observer.getSnapshot()).tools[0]?.id).toBe(call.id)
      expect(call.ramBytes).toBeGreaterThan(0)
      expect((await observer.tools.readLog(call.id)).text).toBe('begin\n')
      await expect(observer.tools.interrupt(call.id)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      expect((await c.tools.interrupt(call.id)).status).toBe('interrupted')
      await c.execution.pause(id)
      await expect(c.tools.retry(call.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await c.execution.resume(id)
      expect((await c.tools.listCalls()).map((row) => row.id)).toEqual([
        call.id,
      ])
      expect(state.tools.live()).toHaveLength(0)
      const retry = await c.tools.retry(call.id)
      expect(retry.retryOf).toBe(call.id)
      expect(retry.taskInvocationId).toBe(call.taskInvocationId)
      expect(retry.worktree).toBe(call.worktree)
      await until(() => events.includes(retry.id))
      expect((await c.tools.listCalls()).map((row) => row.id)).toEqual([
        retry.id,
      ])
      const history = await observer.tools.listHistory({ limit: 1 })
      expect(history.items[0]).toMatchObject({
        id: call.id,
        status: 'interrupted',
      })
      expect((await observer.tools.getCall(retry.id)).retryOf).toBe(call.id)
      expect((await observer.tools.readLog(call.id)).text).toBe('begin\n')
      expect((await observer.tools.readLog(retry.id)).text).toBe('begin\n')
      await c.execution.pause(id)
      await c.execution.resume(id)
      await until(() => state.tools.calls().length === 3)
      const third = state.tools.calls()[0]
      expect(third?.retryOf).toBe(retry.id)
      const run = state.executions.get(id).runs[0]
      if (!run || !third) throw Error('Missing run.')
      const rows = await c.execution.listInvocations({ stepRunId: run.id })
      expect(rows.items[0]?.toolCallIds).toEqual([call.id, retry.id, third.id])
      await c.close()
      expect((await observer.tools.listCalls())[0]?.id).toBe(third.id)
    } finally {
      await t.close()
    }
  },
  45000,
)
linux(
  'failed exit keeps log and managed working directory',
  async () => {
    const t = await setup("/bin/sh -c 'touch marker; echo failed; exit 4'")
    try {
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status !== 'running',
      )
      const [call] = t.state.tools.calls()
      if (!call) throw Error('Missing failed call.')
      expect(call.status).toBe('failed')
      expect(call.exitCode).toBe(4)
      expect(t.state.executions.get(id).state.execution.status).toBe('failed')
      expect(
        existsSync(
          join(
            t.root,
            '.q3studio',
            'state',
            'executions',
            id,
            'tools',
            call.id,
            'work',
            'marker',
          ),
        ),
      ).toBe(true)
      expect((await t.c.tools.readLog(call.id)).text).toContain('failed')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'granting command trust resumes the same blocked run without manual retry',
  async () => {
    const t = await setup('/bin/echo hello')
    try {
      const view = await t.c.getSnapshot()
      expect(view.selectedFlow?.validation.valid).toBe(true)
      expect(
        view.selectedFlow?.validation.diagnostics.some(
          (d) => d.code === 'TOOL_UNTRUSTED',
        ),
      ).toBe(true)
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'blocked',
      )
      expect(t.state.tools.calls()).toHaveLength(0)
      const run = t.state.executions.get(id).runs[0]
      if (!run) throw Error('Missing blocked run')
      await t.trust()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      expect(t.state.executions.get(id).runs.map((r) => r.id)).toEqual([run.id])
      expect(t.state.tools.calls()).toHaveLength(1)
      expect(t.state.tools.calls()[0]?.status).toBe('completed')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'granting trust releases only the matching blocked step and respects pause',
  async () => {
    const t = await setup(
      '/bin/true',
      '  other:\n    cmd: /bin/true\nexecution:\n  max_parallel_worktrees: 2\n',
      undefined,
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Independent\ntasks:\n  - verify:\n      type: tool\n      tool: other\n---\n',
    )
    try {
      const { c, state } = t
      const id = await t.start()
      const current = () => state.executions.get(id)
      await until(() => current().state.execution.progress.blocked === 2)
      const checks = await c.tools.check()
      const lint = checks.find((check) => check.tool === 'lint')
      const other = checks.find((check) => check.tool === 'other')
      if (lint?.status !== 'untrusted' || other?.status !== 'untrusted')
        throw Error('Expected two trust blockers.')
      const before = current().activities.filter(
        (a) => a.stepId === other.stepIds[0],
      )
      await c.workspace.trustExternalSource(lint.source, lint.revision)
      await until(() => current().state.execution.progress.waiting === 1)
      expect(current().state.execution.progress.blocked).toBe(1)
      expect(
        current().activities.filter((a) => a.stepId === other.stepIds[0]),
      ).toEqual(before)
      expect(state.tools.calls().map((call) => call.tool)).toEqual(['lint'])
      await c.execution.pause(id)
      await c.workspace.trustExternalSource(other.source, other.revision)
      expect(current().state.execution.status).toBe('paused')
      expect(state.tools.calls()).toHaveLength(1)
      await c.execution.resume(id)
      await until(() => current().state.execution.progress.waiting === 2)
      expect(
        state.tools
          .calls()
          .map((call) => call.tool)
          .sort(),
      ).toEqual(['lint', 'other'])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'resume skips a completed invocation and retries only the interrupted command',
  async () => {
    const t = await setup(
      "/bin/sh -c 'if test -e marker; then echo second; sleep 60; else touch marker; echo first; fi'",
      '    cwd: .\n',
    )
    try {
      const step = await t.c.workflow.getDefinition({
        kind: 'step',
        id: 'chip',
        source: flow.source,
      })
      await t.c.workflow.saveDefinition({
        key: { kind: 'step', id: 'chip', source: flow.source },
        revision: step.revision,
        content: step.content.replace(
          '      tool: lint\n',
          '      tool: lint\n  - followup:\n      type: tool\n      tool: lint\n',
        ),
      })
      await t.trust()
      const id = await t.start()
      await until(
        () =>
          t.state.tools.calls().length === 2 &&
          !!t.state.tools.live()[0]?.lastLogAt,
      )
      await t.c.execution.pause(id)
      const [second, first] = t.state.tools.calls()
      if (!first || !second) throw Error('Missing tool history.')
      expect(first.status).toBe('completed')
      expect(second.status).toBe('interrupted')
      expect(second.actions).toEqual([])
      expect((await t.c.tools.readLog(first.id)).text).toBe('first\n')
      await t.c.execution.resume(id)
      await until(
        () =>
          t.state.tools.calls().length === 3 &&
          !!t.state.tools.live()[0]?.lastLogAt,
      )
      const [replacement] = t.state.tools.live()
      if (!replacement) throw Error('Missing replacement.')
      expect(replacement.retryOf).toBe(second.id)
      expect(replacement.worktree).toBe(second.worktree)
      expect((await t.c.tools.readLog(replacement.id)).text).toBe('second\n')
      const inv = t.state.tools.invocation(first.taskInvocationId)
      expect(inv.toolCallIds).toEqual([first.id])
      expect(
        t.state.tools.invocation(second.taskInvocationId).toolCallIds,
      ).toEqual([second.id, replacement.id])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a worktree executable needs trust for its actual contents before dispatch',
  async () => {
    const t = await setup('./verify')
    try {
      writeFileSync(join(t.root, 'verify'), '#!/bin/sh\necho initial\n', {
        mode: 0o755,
      })
      t.git('add', 'verify')
      t.git('commit', '-qm', 'script')
      await t.trust()
      expect((await t.c.tools.check())[0]?.status).toBe('pending_worktree')
      const id = await t.start()
      const blocked = () =>
        t.state.executions.get(id).state.execution.status === 'blocked'
      await until(blocked)
      const run = t.state.executions.get(id).runs[0]
      if (!run) throw Error('Missing worktree')
      const [prior] = await t.c.tools.check()
      if (prior?.status !== 'untrusted') throw Error('Expected executable.')
      await t.c.execution.pause(id)
      await t.trust()
      writeFileSync(join(run.worktree, 'verify'), '#!/bin/sh\necho changed\n')
      await expect(
        t.c.workspace.denyExternalSource(prior.source, prior.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(t.state.tools.trusted(prior.source, prior.revision)).toBe(true)
      await t.c.execution.resume(id)
      await until(blocked)
      expect(t.state.tools.calls()).toHaveLength(0)
      await t.trust()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      const call = t.state.tools.calls()[0]
      if (!call) throw Error('Expected a trusted call.')
      expect((await t.c.tools.readLog(call.id)).text).toBe('changed\n')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'unresolved termination cannot be retried',
  async () => {
    const t = await setup('/bin/echo hello')
    try {
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      const [call] = t.state.tools.calls()
      if (!call) throw Error('Expected a call.')
      rmSync(
        join(
          t.root,
          '.q3studio',
          'state',
          'executions',
          id,
          'tools',
          call.id,
          'stopped.json',
        ),
      )
      t.state.tools.putCall({
        ...call,
        endedAt: null,
        status: 'unresolved',
        actions: [],
        waitReason: 'Termination unconfirmed.',
      })
      await expect(t.c.tools.retry(call.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      expect((await t.c.tools.listCalls())[0]?.status).toBe('unresolved')
    } finally {
      await t.close()
    }
  },
  45000,
)

const reviewedStep = `---
schema_version: 1
version: "1.0.0"
description: Review generated documentation
gate: manual
outputs:
  report:
    paths: [report.md]
    view: {kind: sections, review: true}
tasks:
  - verify:
      type: tool
      tool: lint
      write: [report]
pass:
  - kind: exists
    artifact: report
---
`
const report =
  '<!-- section: a -->\n# First\nOne\n<!-- section: b -->\n# Second\nTwo\n'
async function reviewFixture(
  command = `/bin/sh -c 'printf "%s" "${report}" > report.md'`,
) {
  const t = await setup(command, '    cwd: .\n', reviewedStep)
  try {
    await t.trust()
    const id = await t.start()
    await until(
      () => t.state.executions.get(id).state.execution.status !== 'running',
    )
    const record = t.state.executions.get(id)
    const run = record.runs[0]
    if (!run || run.status === 'blocked')
      throw Error(JSON.stringify(record.state))
    const result = await t.c.review.getResult({ stepRunId: run.id })
    const output = result.outputs[0]
    if (!output) throw Error(JSON.stringify(record.state))
    return { ...t, id, run, result, output }
  } catch (error) {
    await t.close()
    throw error
  }
}

linux(
  'review across pages is separate from gate approval, Git publication and reuse',
  async () => {
    const t = await reviewFixture()
    try {
      const { c, observer, id, result, output, run } = t
      const { ref } = result
      expect(run.status).toBe('waiting')
      expect(result.review.remaining).toBe(2)
      expect((await c.review.getChecks(ref))[0]?.status).toBe('passed')
      const p = await observer.review.getReviewItems({ result: ref, limit: 1 })
      expect(p.nextCursor).toBeDefined()
      const item = p.items[0]
      if (!item) throw Error('Missing item')
      await expect(observer.review.confirmAll(ref)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await c.review.confirmItem(item)
      expect(
        (await c.review.getReviewItems({ result: ref, pendingOnly: true }))
          .items,
      ).toHaveLength(1)
      const ready = await c.review.confirmAll(ref)
      expect(ready.canApprove).toBe(true)
      expect(ready.approval).toBeNull()
      expect(existsSync(join(t.root, 'report.md'))).toBe(false)
      const view = await c.artifacts.getOutputView({
        ...output,
        stepRunId: run.id,
        path: 'report.md',
        limit: 1,
      })
      expect(view.kind).toBe('sections')
      const approval = await c.review.approve(ref)
      expect(approval.actor).toBe('user')
      expect((await c.execution.getState(id)).execution.status).toBe(
        'completed',
      )
      expect(t.git('show', 'HEAD:report.md').toString()).toBe(report)
      expect(
        (
          await c.artifacts.getRevision({
            ...output,
            context: { kind: 'target' },
          })
        ).usable,
      ).toBe(true)
      expect((await c.execution.preview({ flow })).steps[0]?.action).toBe(
        'reuse',
      )
      expect(
        (await c.execution.preview({ flow, force: true })).steps[0]?.action,
      ).toBe('run')
      writeFileSync(join(t.root, 'report.md'), 'edited')
      expect((await c.execution.preview({ flow })).steps[0]?.action).toBe('run')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'changed worktree rejects stale confirmation and preserves original evidence',
  async () => {
    const t = await reviewFixture()
    try {
      const { c, run, result, output } = t
      writeFileSync(join(run.worktree, 'report.md'), 'different')
      await expect(c.review.confirmAll(result.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(
        (await c.artifacts.getFileContent({ ...output, path: 'report.md' }))
          .content,
      ).toBe(report)
      await expect(
        c.artifacts.getFileContent({ ...output, path: 'other.md' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      await t.close()
    }
  },
  45000,
)

linux.each(['manual', 'auto'] as const)(
  'one revised requirement retains eleven exact confirmations (%s)',
  async (gate) => {
    const section = (i: number) =>
      `<!-- section: req-${i} -->\n# Requirement ${i}\nOriginal body ${i}.\n`
    const requirements = Array.from({ length: 12 }, (_, i) => section(i + 1))
    const first = requirements.slice(0, 6).join('')
    const second = requirements.slice(6).join('')
    const changed = second.replace('Original body 12.', 'Revised body 12.')
    const oldRelease = Promise.withResolvers<void>()
    const revisedRelease = Promise.withResolvers<void>()
    const oldDecisions: { prompt: string; signal: AbortSignal }[] = []
    const revisedDecisions: string[] = []
    const t = await setup(
      `/bin/sh -c 'printf "%s" "${first}" > first.md; printf "%s" "${second}" > second.md'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Review twelve requirements across two artifacts
gate: ${gate}
outputs:
  first:
    paths: [first.md]
    view: {kind: sections, review: true}
  second:
    paths: [second.md]
    view: {kind: sections, review: true}
tasks:
  - draft: {type: tool, tool: lint, write: [first, second]}
pass:
  - {kind: exists, artifact: first}
  - {kind: exists, artifact: second}
---
`,
      false,
      '',
      async ({ prompt, signal }) => {
        if (gate !== 'auto') throw Error('Unexpected manual gate model call.')
        const { evidence } = JSON.parse(prompt)
        if (evidence?.review?.remaining === 1) {
          revisedDecisions.push(prompt)
          await revisedRelease.promise
        } else {
          oldDecisions.push({ prompt, signal })
          await oldRelease.promise
        }
        return { text: '{"decision":"approve"}', tokens: {} }
      },
    )
    try {
      const { c, observer, git, root, state } = t
      if (gate === 'auto') await c.assistant.setModel('team/vendor/model')
      await t.trust()
      const head = () => git('rev-parse', 'main').toString().trim()
      const base = head()
      const preview = await c.execution.preview({ flow })
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      if (gate === 'auto') await until(() => oldDecisions.length > 0)
      const [run] = current().runs
      if (!run) throw Error('Missing requirements run.')
      const original = await observer.review.getResult({ stepRunId: run.id })
      expect(original).toMatchObject({
        gate,
        approval: null,
        review: { total: 12, remaining: 12 },
      })
      const { ref } = original
      const page = await observer.review.getReviewItems({
        result: ref,
        artifactId: 'first',
        pendingOnly: true,
        limit: 1,
      })
      expect(page.items).toMatchObject([
        { artifactId: 'first', confirmedAt: null },
      ])
      expect(page.nextCursor).toBeDefined()
      const readItems = async (result: typeof ref) =>
        (await observer.review.getReviewItems({ result, limit: 20 })).items
      const all = await c.review.confirmAll(ref)
      expect(all).toMatchObject({
        approval: null,
        review: {
          total: 12,
          remaining: 0,
          byArtifact: [
            { artifactId: 'first', total: 6, remaining: 0 },
            { artifactId: 'second', total: 6, remaining: 0 },
          ],
        },
      })
      const confirmed = await readItems(ref)
      expect(confirmed).toHaveLength(12)
      expect(confirmed.every(({ confirmedAt }) => !!confirmedAt)).toBe(true)
      expect(head()).toBe(base)
      expect(
        git('ls-tree', 'main', '--', 'first.md', 'second.md').toString(),
      ).toBe('')
      writeFileSync(join(run.worktree, 'second.md'), changed)
      const [edit] = (await c.artifacts.listManualEdits()).items
      if (!edit) throw Error('Missing edited requirements worktree.')
      expect(edit.source).toEqual({ kind: 'worktree', workId: run.workId })
      await c.artifacts.confirmManualEdit({
        id: edit.id,
        revision: edit.revision,
        action: 'commit',
        paths: ['second.md'],
      })
      const revised = await observer.review.getResult({ stepRunId: run.id })
      expect(revised.ref.revision).not.toBe(ref.revision)
      expect(revised).toMatchObject({
        gate,
        approval: null,
        review: { total: 12, remaining: 1 },
      })
      expect(
        revised.outputs.find(({ artifactId }) => artifactId === 'first'),
      ).toEqual(
        original.outputs.find(({ artifactId }) => artifactId === 'first'),
      )
      expect(current().runs.map(({ id, workId }) => ({ id, workId }))).toEqual([
        { id: run.id, workId: run.workId },
      ])
      const items = await readItems(revised.ref)
      expect(items).toHaveLength(12)
      const [pending] = items.filter(({ confirmedAt }) => !confirmedAt)
      if (!pending) throw Error('Missing changed requirement.')
      expect(pending).toMatchObject({
        artifactId: 'second',
        itemId: 'req-12',
        confirmedAt: null,
      })
      for (const { result: _result, ...prior } of confirmed) {
        const current = items.find(
          ({ artifactId, itemId }) =>
            artifactId === prior.artifactId && itemId === prior.itemId,
        )
        expect(current).toBeDefined()
        if (prior.itemId === pending.itemId) {
          expect(current?.itemRevision).not.toBe(prior.itemRevision)
        } else {
          expect(current).toEqual({ ...prior, result: revised.ref })
        }
      }
      expect(await readItems(ref)).toEqual(confirmed)
      expect((await observer.review.getResult(ref)).approval).toBeNull()
      await expect(c.review.confirmAll(ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(head()).toBe(base)
      const revisedChecks = await observer.review.getChecks(revised.ref)
      expect(revisedChecks.map(({ status }) => status)).toEqual([
        'passed',
        'passed',
      ])
      const approvalEvidence = [
        ...revised.outputs.map(({ artifactId, revision }) => ({
          kind: 'artifact',
          id: artifactId,
          revision,
        })),
        ...revisedChecks.flatMap(({ evidence }) => evidence),
      ]
      if (gate === 'manual') {
        await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
        await c.review.confirmItem(pending)
        expect(await observer.review.getResult(revised.ref)).toMatchObject({
          approval: null,
          canApprove: true,
          review: { remaining: 0 },
        })
        expect(head()).toBe(base)
        expect(await c.review.approve(revised.ref)).toMatchObject({
          actor: 'user',
          result: revised.ref,
          evidence: approvalEvidence,
        })
      } else {
        await until(() => revisedDecisions.length === 1)
        expect(oldDecisions.every(({ signal }) => signal.aborted)).toBe(true)
        for (const { prompt } of oldDecisions)
          expect(JSON.parse(prompt).target.revision).toBe(ref.revision)
        oldRelease.resolve()
        expect(head()).toBe(base)
        const [prompt] = revisedDecisions
        expect(JSON.parse(prompt ?? '{}')).toMatchObject({
          target: {
            kind: 'result',
            id: run.id,
            revision: revised.ref.revision,
          },
          authorization: {
            kind: 'delegation',
            id: executionId,
            revision: preview.id,
          },
          delegation: { stepId: run.stepId, gate: 'auto', approval: true },
          evidence: {
            outputs: revised.outputs,
            review: revised.review,
            checks: revisedChecks,
          },
        })
        await expect(
          observer.review.approve(revised.ref),
        ).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
        })
        expect(
          (await observer.review.getResult(revised.ref)).approval,
        ).toBeNull()
        revisedRelease.resolve()
        await until(() => current().state.execution.status === 'completed')
        expect(await observer.review.getResult(revised.ref)).toMatchObject({
          approval: {
            actor: 'assistant',
            result: revised.ref,
            authorization: {
              kind: 'delegation',
              id: executionId,
              revision: preview.id,
            },
            evidence: approvalEvidence,
          },
          review: { total: 12, remaining: 1 },
        })
        expect(await readItems(revised.ref)).toEqual(items)
        expect((await observer.review.getResult(ref)).approval).toBeNull()
      }
      expect(head()).not.toBe(base)
      expect(git('show', 'main:first.md').toString()).toBe(first)
      expect(git('show', 'main:second.md').toString()).toBe(changed)
      expect(git('diff', '--name-only', base, 'main').toString()).toBe(
        'first.md\nsecond.md\n',
      )
      expect(await readItems(ref)).toEqual(confirmed)
      expect(existsSync(join(root, 'second.md'))).toBe(true)
    } finally {
      oldRelease.resolve()
      revisedRelease.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'failed attempts remain inspectable and cannot release downstream work',
  async () => {
    const t = await reviewFixture(
      "/bin/sh -c 'echo partial > report.md; exit 1'",
    )
    try {
      const { c, run, output, result } = t
      expect(run.status).toBe('failed')
      const data = await c.artifacts.getRevision({
        ...output,
        context: { kind: 'worktree', workId: run.workId },
      })
      expect(data.origin).toBe('failed_attempt')
      expect(data.usable).toBe(false)
      expect(
        (await c.artifacts.getFileContent({ ...output, path: 'report.md' }))
          .content,
      ).toBe('partial\n')
      await expect(c.review.approve(result.ref)).rejects.toBeDefined()
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'failed lint exit retains the partial report but blocks its dependent',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Failed lint evidence\n'
    const t = await setup(
      `/bin/sh -c 'echo partial-lint > "$1"; echo aborted; exit 9' fixture {out}`,
      '  inspect:\n    cmd: /bin/cat {in}\n',
      `${header}gate: manual
outputs: {report: {paths: [lint.txt]}}
tasks:
  - lint:
      type: tool
      tool: lint
      with: {out: {artifact: report}}
      write: [report]
pass:
  - {kind: exists, artifact: report}
---
`,
      `${header}gate: manual
inputs: [report]
tasks:
  - inspect:
      type: tool
      tool: inspect
      with: {in: {artifact: report}}
      read: [report]
---
`,
    )
    try {
      const { c, observer, state } = t
      const lint = 'chip.chip'
      const dependent = 'verify.verify'
      expect((await c.workflow.resolveFlow(flow)).dependencies).toContainEqual({
        from: lint,
        to: dependent,
        reason: 'artifact',
        artifactId: 'report',
      })
      const checks = await c.tools.check()
      expect(checks).toHaveLength(2)
      for (const check of checks) {
        if (check.status !== 'untrusted') throw Error('Expected binding trust.')
        await c.workspace.trustExternalSource(check.source, check.revision)
      }
      const executionId = await t.start()
      const current = () => state.executions.get(executionId).state.execution
      await until(() => current().status === 'failed')
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      const [run] = runs
      expect(runs).toHaveLength(1)
      if (!run) throw Error('Missing failed lint run.')
      expect(run).toMatchObject({ stepId: lint, status: 'failed' })
      const { items: calls } = await observer.tools.listHistory()
      expect(calls).toHaveLength(1)
      const [call] = calls
      if (!call) throw Error('Missing failed lint call.')
      expect(await observer.tools.getCall(call.id)).toMatchObject({
        executionId,
        stepId: lint,
        worktree: run.worktree,
        status: 'failed',
        exitCode: 9,
      })
      expect(
        (await observer.execution.listInvocations({ stepRunId: run.id })).items,
      ).toMatchObject([
        {
          id: call.taskInvocationId,
          taskId: 'lint',
          status: 'failed',
          toolCallIds: [call.id],
        },
      ])
      expect((await observer.tools.readLog(call.id)).text).toBe('aborted\n')
      expect(
        (await observer.execution.listActivities({ executionId })).items,
      ).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: 'lint failed 9',
          stepId: lint,
          stepRunId: run.id,
          toolCallId: call.id,
        }),
      )
      expect(await observer.execution.getState(executionId)).toMatchObject({
        execution: { status: 'failed' },
        steps: {
          [lint]: {
            status: 'failed',
            reason: `lint failed. Exit: 9 Log: ${call.id}`,
          },
          // The failed execution never dispatches this pending dependency.
          [dependent]: { status: 'pending', currentRunId: null },
        },
      })
      const result = await observer.review.getResult({ stepRunId: run.id })
      expect(result).toMatchObject({ canApprove: false, approval: null })
      expect(await observer.review.getChecks(result.ref)).toEqual([])
      const [report] = result.outputs
      if (!report) throw Error('Missing partial report reference.')
      expect(
        await observer.artifacts.getRevision({
          ...report,
          context: { kind: 'worktree', workId: run.workId },
        }),
      ).toMatchObject({
        origin: 'failed_attempt',
        usable: false,
        workId: run.workId,
        stepRunId: run.id,
      })
      expect(
        (
          await observer.artifacts.getFileContent({
            ...report,
            path: 'lint.txt',
          })
        ).content,
      ).toBe('partial-lint\n')
      await expect(c.tools.retry(call.id)).rejects.toMatchObject({
        code: 'BLOCKED',
        message: 'Retry unavailable.',
      })
      expect((await observer.tools.listHistory()).items).toEqual(calls)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux.each(['selective', 'nonselective'] as const)(
  'synthesis without a report retains failed evidence; a fresh Execute releases only validated netlist bytes (%s)',
  async (scopeKind) => {
    const selective = scopeKind === 'selective'
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const synthesis = [
      'set -e',
      'grep -qx seed seed.txt',
      'if grep -qx complete synthesis-mode.txt; then ' +
        'echo "module recovered; endmodule" > netlist.sv; ' +
        '(printf "netlist: "; cat netlist.sv) > report.txt; ' +
        'test "$(cat report.txt)" = "netlist: $(cat netlist.sv)"; ' +
        'echo report-matches-netlist; ' +
        'else echo "module partial; endmodule" > netlist.sv; fi',
      'echo synthesis-finished',
    ].join('; ')
    const step = (withInputs: boolean) => `${header}gate: manual
${withInputs ? 'inputs: [mode, seed]\n' : ''}outputs:
  netlist: {paths: [netlist.sv]}
  report: {paths: [report.txt]}
tasks:
  - synthesize: {type: tool, tool: lint, ${withInputs ? 'read: [mode, seed], ' : ''}write: [netlist, report]}
run: [synthesize]
pass:
  - {kind: exists, artifact: netlist}
  - {kind: exists, artifact: report}
  - {kind: tool, call: synthesize, select: $.exit_code, operator: eq, value: 0}
---
`
    const t = await setup(
      `/bin/sh -c '${synthesis}'`,
      `    cwd: .
  prepare:
    cmd: /bin/sh -c 'echo seed > seed.txt'
    cwd: .
  read:
    cmd: /bin/cat netlist.sv
    cwd: .
`,
      step(false),
      `${header}gate: manual
inputs: [netlist]
tasks:
  - inspect: {type: tool, tool: read, read: [netlist]}
---
`,
    )
    const { c, git, root, state } = t
    const prepare = 'chip.prepare'
    const synthesize = 'chip.chip'
    const inspect = 'verify.verify'
    const unchecked = 'verify.unchecked'
    const blocked = 'verify.blocked'
    const partial = 'module partial; endmodule\n'
    const recovered = 'module recovered; endmodule\n'
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    const parentOf = (commit: string) =>
      git('rev-parse', `${commit}^`).toString().trim()
    const committed = (commit: string, path: string) =>
      git('show', `${commit}:${path}`).toString()
    function commitMode(mode: 'partial' | 'complete') {
      writeFileSync(join(root, 'synthesis-mode.txt'), `${mode}\n`)
      git('add', 'synthesis-mode.txt')
      git('commit', '-qm', `test: use ${mode} synthesis input`)
      return head()
    }
    async function runAt(
      id: string,
      stepId: StepInstanceId,
      status: 'failed' | 'waiting',
    ) {
      const find = () =>
        state.executions.get(id).runs.find((run) => run.stepId === stepId)
      await until(() => find()?.status === status)
      const run = find()
      if (!run) throw Error(`Missing ${status} run for ${stepId}.`)
      return run
    }
    async function callsFor(executionId: string) {
      const { items } = await c.tools.listHistory()
      return items.filter((call) => call.executionId === executionId)
    }
    const previewRecovery = () =>
      c.execution.preview({
        flow,
        scope: selective
          ? {
              type: 'selected',
              stepIds: [prepare, synthesize, inspect, blocked],
            }
          : { type: 'to', to: inspect },
      })
    async function approvePrefix(id: string) {
      const run = await runAt(id, prepare, 'waiting')
      const result = await c.review.getResult({ stepRunId: run.id })
      const seed = result.outputs.find(
        ({ artifactId }) => artifactId === 'seed',
      )
      if (!seed) throw Error('Missing seed evidence.')
      await c.review.approve(result.ref)
      return { run, seed }
    }
    async function expectReaderWithheld(id: string, target: string) {
      const { steps } = await c.execution.getState(id)
      expect(steps[inspect]?.currentRunId).toBeNull()
      const { items } = await c.execution.listStepRuns({
        executionId: id,
        stepId: inspect,
      })
      expect(items).toEqual([])
      expect((await callsFor(id)).map(({ stepId }) => stepId).sort()).toEqual([
        synthesize,
        prepare,
      ])
      expect(head()).toBe(target)
      expect(existsSync(join(root, 'netlist.sv'))).toBe(false)
      expect(existsSync(join(root, 'report.txt'))).toBe(false)
    }
    try {
      const initial = commitMode('partial')
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          '\nsources: {mode: {paths: [synthesis-mode.txt]}}\n---\n',
        ),
      })
      const stepKey = { ...flow, kind: 'step' } as const
      await c.workflow.createDefinition({
        key: { ...stepKey, id: 'prepare' },
        content: `${header}gate: manual
outputs: {seed: {paths: [seed.txt]}}
tasks:
  - prepare: {type: tool, tool: prepare, write: [seed]}
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...stepKey, id: 'unchecked' },
        content: `${header}gate: manual
inputs: [netlist]
outputs: {note: {paths: [note.txt]}}
tasks:
  - inspect: {type: tool, tool: read, read: [netlist], write: [note]}
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...stepKey, id: 'blocked' },
        content: `${header}gate: manual
inputs: [note]
tasks:
  - inspect: {type: tool, tool: read, read: [note]}
---
`,
      })
      for (const [id, steps] of [
        ['chip', '[prepare, chip]'],
        ['verify', '[verify, unchecked, blocked]'],
      ] as const) {
        const key = { ...flow, kind: 'stage', id } as const
        const stage = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: stage.revision,
          content: stage.content.replace(
            /steps:[\s\S]*?\n---/,
            `steps: ${steps}\n---`,
          ),
        })
      }
      const { revision } = await c.workflow.getDefinition(stepKey)
      await c.workflow.saveDefinition({
        key: stepKey,
        revision,
        content: step(true),
      })
      const graph = await c.workflow.resolveFlow(flow)
      const readerDefinition = graph.stages
        .flatMap(({ steps }) => steps)
        .find(({ id }) => id === inspect)
      expect(readerDefinition?.inputs).toMatchObject([
        { id: 'netlist', required: true },
      ])
      expect(graph.dependencies).toContainEqual({
        from: synthesize,
        to: inspect,
        reason: 'artifact',
        artifactId: 'netlist',
      })
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)

      const failedId = await t.start()
      const { run: prefix } = await approvePrefix(failedId)
      const failed = await runAt(failedId, synthesize, 'failed')
      const prefixCommit = failed.revision
      expect(failed.workId).toBe(prefix.workId)
      expect(failed.worktree).toBe(prefix.worktree)
      expect(prefixCommit).not.toBe(initial)
      expect(committed(prefixCommit, 'seed.txt')).toBe('seed\n')
      expect(parentOf(prefixCommit)).toBe(initial)
      expect(existsSync(join(root, 'seed.txt'))).toBe(false)
      const failedState = await c.execution.getState(failedId)
      expect(failedState.execution.status).toBe('failed')
      expect(failedState.steps[synthesize]).toMatchObject({
        status: 'failed',
        reason: 'Missing output: report',
        currentRunId: failed.id,
      })
      const failedCall = (await callsFor(failedId)).find(
        ({ stepId }) => stepId === synthesize,
      )
      if (!failedCall) throw Error('Missing failed attempt tool call.')
      expect(await c.tools.getCall(failedCall.id)).toMatchObject({
        exitCode: 0,
        status: 'completed',
        worktree: failed.worktree,
        actions: [],
      })
      await expect(c.tools.retry(failedCall.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      expect((await c.tools.readLog(failedCall.id)).text).toBe(
        'synthesis-finished\n',
      )
      expect(readFileSync(join(failed.worktree, 'netlist.sv'), 'utf8')).toBe(
        partial,
      )
      expect(existsSync(join(failed.worktree, 'report.txt'))).toBe(false)
      const rejected = await c.review.getResult({ stepRunId: failed.id })
      expect(rejected).toMatchObject({ approval: null, canApprove: false })
      const failedOutput = rejected.outputs.find(
        ({ artifactId }) => artifactId === 'netlist',
      )
      if (!failedOutput) throw Error('Missing failed netlist evidence.')
      const failedContext = { kind: 'worktree', workId: failed.workId } as const
      const failedRevision = await c.artifacts.getRevision({
        ...failedOutput,
        context: failedContext,
      })
      expect(failedRevision).toMatchObject({
        origin: 'failed_attempt',
        usable: false,
        stepRunId: failed.id,
        workId: failed.workId,
        files: [{ path: 'netlist.sv', size: partial.length, binary: false }],
      })
      const failedBytes = () =>
        c.artifacts.getFileContent({ ...failedOutput, path: 'netlist.sv' })
      expect((await failedBytes()).content).toBe(partial)
      await expect(c.review.approve(rejected.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await expectReaderWithheld(failedId, initial)

      // Recover with a new Execute from a new input commit, not a tool retry.
      const fixed = commitMode('complete')
      const preview = await previewRecovery()
      if (selective)
        expect(
          preview.selection?.map(({ stepId, action }) => [stepId, action]),
        ).toEqual([
          [prepare, 'run'],
          [synthesize, 'run'],
          [inspect, 'run'],
          [unchecked, 'skipped'],
          [blocked, 'blocked'],
        ])
      const { executionId: nextId } = await c.execution.execute({
        previewId: preview.id,
      })
      expect(nextId).not.toBe(failedId)
      const { run: newPrefix, seed } = await approvePrefix(nextId)
      expect(newPrefix.id).not.toBe(prefix.id)
      expect(newPrefix.revision).toBe(fixed)
      const prefixTarget = head()
      const next = await runAt(nextId, synthesize, 'waiting')
      if (selective) {
        expect(next.workId).not.toBe(newPrefix.workId)
        expect(next.worktree).not.toBe(newPrefix.worktree)
        expect(next.revision).toBe(prefixTarget)
        expect(committed(prefixTarget, 'seed.txt')).toBe('seed\n')
      } else {
        expect(prefixTarget).toBe(fixed)
        expect(next.workId).toBe(newPrefix.workId)
        expect(next.worktree).toBe(newPrefix.worktree)
        expect(existsSync(join(root, 'seed.txt'))).toBe(false)
      }
      expect(next.revision).not.toBe(prefixCommit)
      expect(parentOf(next.revision)).toBe(fixed)
      expect(committed(next.revision, 'seed.txt')).toBe('seed\n')
      expect(next.id).not.toBe(failed.id)
      expect(next.workId).not.toBe(failed.workId)
      expect(next.worktree).not.toBe(failed.worktree)
      const result = await c.review.getResult({ stepRunId: next.id })
      expect(result).toMatchObject({
        gate: 'manual',
        approval: null,
        canApprove: true,
      })
      const netlist = result.outputs.find(
        ({ artifactId }) => artifactId === 'netlist',
      )
      if (!netlist) throw Error('Missing recovered netlist evidence.')
      expect(netlist.revision).not.toBe(failedOutput.revision)
      const nextCall = (await callsFor(nextId)).find(
        ({ stepId }) => stepId === synthesize,
      )
      if (!nextCall) throw Error('Missing fresh synthesis call.')
      expect(nextCall.retryOf).toBeNull()
      expect((await c.tools.getCall(nextCall.id)).inputRevisions).toMatchObject(
        {
          seed: seed.revision,
        },
      )
      expect((await c.tools.readLog(nextCall.id)).text).toBe(
        'report-matches-netlist\nsynthesis-finished\n',
      )
      expect(await c.review.getChecks(result.ref)).toMatchObject([
        { check: { kind: 'exists', artifact: 'netlist' }, status: 'passed' },
        { check: { kind: 'exists', artifact: 'report' }, status: 'passed' },
        {
          check: { kind: 'tool', call: 'synthesize' },
          evidence: [{ kind: 'tool_call', id: nextCall.id }],
          status: 'passed',
        },
      ])
      const report = `netlist: ${recovered}`
      expect(readFileSync(join(next.worktree, 'netlist.sv'), 'utf8')).toBe(
        recovered,
      )
      expect(readFileSync(join(next.worktree, 'report.txt'), 'utf8')).toBe(
        report,
      )
      await expectReaderWithheld(nextId, prefixTarget)
      expect((await c.review.approve(result.ref)).actor).toBe('user')

      const reader = await runAt(nextId, inspect, 'waiting')
      expect(parentOf(reader.revision)).toBe(next.revision)
      if (selective) {
        expect(reader.revision).toBe(head())
        expect(reader.workId).not.toBe(next.workId)
        expect(reader.worktree).not.toBe(next.worktree)
        expect(committed(reader.revision, 'netlist.sv')).toBe(recovered)
        expect(committed(reader.revision, 'report.txt')).toBe(report)
      } else {
        expect(head()).toBe(fixed)
        expect(reader.workId).toBe(next.workId)
        expect(reader.worktree).toBe(next.worktree)
      }
      expect(readFileSync(join(reader.worktree, 'netlist.sv'), 'utf8')).toBe(
        recovered,
      )
      expect(readFileSync(join(reader.worktree, 'report.txt'), 'utf8')).toBe(
        report,
      )
      const read = (await callsFor(nextId)).find(
        ({ stepId }) => stepId === inspect,
      )
      if (!read) throw Error('Missing reader of the approved netlist.')
      expect((await c.tools.readLog(read.id)).text).toBe(recovered)
      expect((await c.tools.getCall(read.id)).inputRevisions).toEqual({
        netlist: netlist.revision,
      })
      const readerResult = await c.review.getResult({ stepRunId: reader.id })
      await c.review.approve(readerResult.ref)
      expect((await c.execution.getState(nextId)).execution.status).toBe(
        'completed',
      )
      expect(readFileSync(join(root, 'netlist.sv'), 'utf8')).toBe(recovered)
      expect(readFileSync(join(root, 'report.txt'), 'utf8')).toBe(report)
      expect(
        (await c.execution.listStepRuns({ executionId: nextId })).items
          .map(({ stepId }) => stepId)
          .sort(),
      ).toEqual([synthesize, prepare, inspect])
      expect(
        (await callsFor(nextId)).map(({ stepId }) => stepId).sort(),
      ).toEqual([synthesize, prepare, inspect])

      // The same approved outputs are reusable once available on the target.
      if (selective) {
        const available = await previewRecovery()
        expect(
          available.selection?.map(({ stepId, action }) => [stepId, action]),
        ).toEqual([
          [prepare, 'reuse'],
          [synthesize, 'reuse'],
          [inspect, 'reuse'],
          [unchecked, 'skipped'],
          [blocked, 'blocked'],
        ])
        const { executionId: reusedId } = await c.execution.execute({
          previewId: available.id,
        })
        expect(
          (await c.execution.getState(reusedId)).steps[prepare],
        ).toMatchObject({
          reused: true,
          currentRunId: newPrefix.id,
        })
        expect(await callsFor(reusedId)).toEqual([])
      }

      expect(await c.execution.getStepRun(failed.id)).toMatchObject({
        status: 'failed',
      })
      expect(
        await c.artifacts.getRevision({
          ...failedOutput,
          context: failedContext,
        }),
      ).toEqual(failedRevision)
      expect((await failedBytes()).content).toBe(partial)
      expect(
        git('-C', failed.worktree, 'rev-parse', 'HEAD').toString().trim(),
      ).toBe(prefixCommit)
      expect((await c.tools.readLog(failedCall.id)).text).toBe(
        'synthesis-finished\n',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const match of [true, false]) {
  linux(
    `interrupted synthesis retries in the same worktree with a ${match ? 'matching' : 'mismatched'} report`,
    async () => {
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
      const partial = 'module partial; endmodule\n'
      const revised = 'module revised; endmodule\n'
      const report = `netlist: ${match ? revised : partial}`
      const synthesis = [
        'set -e',
        'if [ ! -f netlist.sv ]; then ' +
          'echo "module partial; endmodule" > netlist.sv; ' +
          'printf "synthesis-entered\\npartial-ready\\n"; ' +
          'exec /bin/sleep infinity; fi',
        'echo synthesis-entered',
        'test "$(cat netlist.sv)" = "module partial; endmodule"',
        'echo retained-partial-verified',
        'echo "module revised; endmodule" > netlist.sv',
        match
          ? '(printf "netlist: "; cat netlist.sv) > report.txt'
          : 'echo "netlist: module partial; endmodule" > report.txt',
      ].join('; ')
      // Encode JSON braces so the command parser does not interpret them as placeholders.
      const compare = String.raw`/bin/sh -c 'if [ "$(cat report.txt)" = "netlist: $(cat netlist.sv)" ]; then matches=true; else matches=false; fi; printf "\173\"matches\": %s\175\n" "$matches" > comparison.json'`
      const t = await setup(
        `/bin/sh -c '${synthesis}'`,
        `    cwd: .
  compare:
    cmd: ${JSON.stringify(compare)}
    cwd: .
  read:
    cmd: /bin/cat netlist.sv
    cwd: .
`,
        `${header}gate: manual
outputs:
  netlist: {paths: [netlist.sv]}
  report: {paths: [report.txt]}
  comparison: {paths: [comparison.json]}
tasks:
  - synthesize: {type: tool, tool: lint, write: [netlist, report]}
  - compare: {type: tool, tool: compare, read: [netlist, report], write: [comparison]}
run: [synthesize, compare]
pass:
  - {kind: exists, artifact: netlist}
  - {kind: exists, artifact: report}
  - {kind: tool, call: synthesize, select: $.exit_code, operator: eq, value: 0}
  - {kind: json, artifact: comparison, select: $.matches, operator: eq, value: true}
---
`,
        `${header}gate: manual
inputs: [netlist]
tasks:
  - inspect: {type: tool, tool: read, read: [netlist]}
---
`,
      )
      const { c, git, root, state } = t
      const synthesize = 'chip.chip'
      const inspect = 'verify.verify'
      const head = () => git('rev-parse', 'HEAD').toString().trim()
      try {
        for (const check of await c.tools.check())
          if (check.status === 'untrusted')
            await c.workspace.trustExternalSource(check.source, check.revision)
        const base = head()
        const id = await t.start()
        const initialCall = () =>
          state.tools.live().find((call) => call.executionId === id)
        await until(() => !!initialCall()?.lastLogAt)
        const first = initialCall()
        if (!first) throw Error('Missing live synthesis call.')
        const file = (path: string) => join(first.worktree, path)
        const netlist = file('netlist.sv')
        expect(readFileSync(netlist, 'utf8')).toBe(partial)
        const interrupted = await c.tools.interrupt(first.id)
        expect(interrupted.status).toBe('interrupted')
        await until(
          () =>
            state.executions.get(id).state.steps[synthesize]?.status ===
            'waiting',
        )
        const firstLog = 'synthesis-entered\npartial-ready\n'
        expect((await c.tools.readLog(first.id)).text).toBe(firstLog)
        expect(readFileSync(netlist, 'utf8')).toBe(partial)
        expect(existsSync(file('report.txt'))).toBe(false)
        expect(existsSync(file('comparison.json'))).toBe(false)
        const { items: reserved } = await c.execution.listStepRuns({
          executionId: id,
        })
        const [run] = reserved
        if (!run) throw Error('Missing interrupted synthesis work.')
        expect(reserved).toHaveLength(1)
        expect(run).toMatchObject({
          status: 'waiting',
          stepId: synthesize,
          worktree: first.worktree,
        })
        const invocations = () =>
          c.execution.listInvocations({ stepRunId: run.id })
        expect((await invocations()).items).toMatchObject([
          {
            id: first.taskInvocationId,
            status: 'interrupted',
            toolCallIds: [first.id],
          },
        ])

        async function expectWithheld(tools: string[]) {
          const { steps } = await c.execution.getState(id)
          expect(steps[inspect]?.currentRunId).toBeNull()
          const { items } = await c.execution.listStepRuns({
            executionId: id,
            stepId: inspect,
          })
          expect(items).toEqual([])
          expect(
            (await c.tools.listHistory()).items
              .filter((call) => call.executionId === id)
              .map(({ tool }) => tool)
              .sort(),
          ).toEqual(tools)
          expect(head()).toBe(base)
          for (const path of ['netlist.sv', 'report.txt', 'comparison.json'])
            expect(existsSync(join(root, path))).toBe(false)
        }
        await expectWithheld(['lint'])

        const retry = await c.tools.retry(first.id)
        expect(retry.id).not.toBe(first.id)
        expect(retry).toMatchObject({
          retryOf: first.id,
          taskInvocationId: first.taskInvocationId,
          worktree: first.worktree,
          executionId: id,
        })
        await until(
          () =>
            state.executions.get(id).state.steps[synthesize]?.status ===
              (match ? 'waiting' : 'failed') &&
            state.tools.calls().some((call) => call.tool === 'compare'),
        )
        expect(await c.tools.getCall(retry.id)).toMatchObject({
          status: 'completed',
          exitCode: 0,
        })
        expect((await c.tools.readLog(first.id)).text).toBe(firstLog)
        expect((await c.tools.readLog(retry.id)).text).toBe(
          'synthesis-entered\nretained-partial-verified\n',
        )
        expect(
          (await c.execution.getState(id)).steps[synthesize]?.currentRunId,
        ).toBe(run.id)
        const same = (await invocations()).items.find(
          ({ id }) => id === first.taskInvocationId,
        )
        expect(same).toMatchObject({
          status: 'completed',
          toolCallIds: [first.id, retry.id],
        })
        expect(readFileSync(netlist, 'utf8')).toBe(revised)
        expect(readFileSync(file('report.txt'), 'utf8')).toBe(report)
        const result = await c.review.getResult({ stepRunId: run.id })
        expect(result).toMatchObject({
          gate: 'manual',
          approval: null,
          canApprove: match,
        })
        const output = result.outputs.find(
          ({ artifactId }) => artifactId === 'netlist',
        )
        if (!output) throw Error('Missing replacement netlist evidence.')
        expect(await c.review.getChecks(result.ref)).toMatchObject([
          { check: { kind: 'exists', artifact: 'netlist' }, status: 'passed' },
          { check: { kind: 'exists', artifact: 'report' }, status: 'passed' },
          {
            check: { kind: 'tool', call: 'synthesize' },
            status: 'passed',
            evidence: [{ kind: 'tool_call', id: retry.id }],
          },
          {
            check: { kind: 'json', artifact: 'comparison' },
            ...(match
              ? { status: 'passed' }
              : { status: 'failed', reason: 'Comparison failed.' }),
          },
        ])
        await expectWithheld(['compare', 'lint', 'lint'])
        if (!match) {
          expect((await c.execution.getState(id)).execution.status).toBe(
            'failed',
          )
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          await expectWithheld(['compare', 'lint', 'lint'])
          return
        }

        expect((await c.review.approve(result.ref)).actor).toBe('user')
        const reader = () =>
          state.executions.get(id).runs.find((row) => row.stepId === inspect)
        await until(() => reader()?.status === 'waiting')
        const readRun = reader()
        const read = (await c.tools.listHistory()).items.find(
          (call) => call.executionId === id && call.stepId === inspect,
        )
        if (!readRun || !read) throw Error('Missing netlist reader.')
        expect(head()).toBe(base)
        expect(readRun.revision).not.toBe(base)
        expect(readRun.workId).toBe(run.workId)
        expect(readFileSync(join(readRun.worktree, 'netlist.sv'), 'utf8')).toBe(
          revised,
        )
        expect(readFileSync(join(readRun.worktree, 'report.txt'), 'utf8')).toBe(
          report,
        )
        expect((await c.tools.readLog(read.id)).text).toBe(revised)
        expect((await c.tools.getCall(read.id)).inputRevisions).toEqual({
          netlist: output.revision,
        })
        const readResult = await c.review.getResult({ stepRunId: readRun.id })
        await c.review.approve(readResult.ref)
        expect((await c.execution.getState(id)).execution.status).toBe(
          'completed',
        )
        expect(readFileSync(join(root, 'netlist.sv'), 'utf8')).toBe(revised)
        expect(readFileSync(join(root, 'report.txt'), 'utf8')).toBe(report)
        expect((await c.tools.readLog(first.id)).text).toBe(firstLog)
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

for (const stale of [false, true]) {
  linux(
    `three lint calls use the latest named result without stale fallback (${stale ? 'changed RTL' : 'current RTL'})`,
    async () => {
      const t = await setup(
        `/bin/sh -c 'cat "$1"; printf "lint attempt %s\\n" "$2"; exit "$2"' fixture {source} {attempt}`,
        '    ok_returncodes: [0, 1, 2]\n',
        `---
schema_version: 1
version: "1.0.0"
description: Repeated named lint
runner: extension
gate: manual
outputs:
  rtl: {paths: [chip.v]}
tasks:
  - lint:
      type: tool
      tool: lint
      read: [rtl]
      with: {source: {artifact: rtl}}
pass:
  - {kind: tool, call: full_lint, select: $.exit_code, operator: eq, value: 2}
---
`,
      )
      const initial = 'module initial; endmodule\n'
      const updated = 'module updated; endmodule\n'
      try {
        const { c, observer, root, state } = t
        writeFileSync(
          join(root, '.q3studio', 'steps', 'chip', 'addons.ts'),
          `export default {async runner(ctx) {
            await ctx.artifacts.write('rtl', 'chip.v', ${JSON.stringify(initial)})
            await ctx.task('lint', {as: 'full_lint', with: {attempt: 0}})
            await ctx.task('lint', {as: 'full_lint', with: {attempt: 1}})
            await ctx.artifacts.write('rtl', 'chip.v', ${JSON.stringify(updated)})
            await ctx.task('lint', {as: 'full_lint', with: {attempt: 2}})
            ${stale ? `await ctx.artifacts.write('rtl', 'chip.v', ${JSON.stringify(initial)})` : ''}
          }}`,
        )
        for (let i = 0; i < 2; i++) {
          const trust = (await c.tools.check()).find(
            (row) => row.status === 'untrusted',
          )
          if (!trust) throw Error('Missing fixture trust.')
          await c.workspace.trustExternalSource(trust.source, trust.revision)
        }
        const executionId = await t.start()
        await until(
          () =>
            state.executions.get(executionId).state.execution.status !==
            'running',
        )
        const [run] = (await observer.execution.listStepRuns({ executionId }))
          .items
        if (!run) throw Error('Missing lint run.')
        expect(run.status).toBe(stale ? 'failed' : 'waiting')
        const { items: invocations } = await observer.execution.listInvocations(
          {
            stepRunId: run.id,
          },
        )
        expect(invocations).toHaveLength(3)
        const calls = await Promise.all(
          invocations.map(async (invocation) => {
            const [id] = invocation.toolCallIds
            if (!id) throw Error('Missing lint call.')
            expect(invocation).toMatchObject({
              taskId: 'lint',
              declarationId: 'full_lint',
              status: 'completed',
              toolCallIds: [id],
            })
            const call = await observer.tools.getCall(id)
            expect(call).toMatchObject({
              executionId,
              worktree: run.worktree,
              taskInvocationId: invocation.id,
              status: 'completed',
            })
            return call
          }),
        )
        const [first, second, third] = calls
        if (!first || !second || !third) throw Error('Missing lint history.')
        expect(calls.map(({ exitCode }) => exitCode)).toEqual([0, 1, 2])
        expect(new Set(calls.map(({ id }) => id)).size).toBe(3)
        const history = (await observer.tools.listHistory()).items
        expect(history.map(({ id }) => id).sort()).toEqual(
          calls.map(({ id }) => id).sort(),
        )
        for (const [index, call] of calls.entries())
          expect((await observer.tools.readLog(call.id)).text).toBe(
            `${index === 2 ? updated : initial}lint attempt ${index}\n`,
          )
        expect(first.inputRevisions?.rtl).toBeDefined()
        expect(second.inputRevisions?.rtl).toBe(first.inputRevisions?.rtl)
        expect(third.inputRevisions?.rtl).not.toBe(first.inputRevisions?.rtl)
        expect(readFileSync(join(run.worktree, 'chip.v'), 'utf8')).toBe(
          stale ? initial : updated,
        )
        const result = await observer.review.getResult({ stepRunId: run.id })
        expect(result.outputs).toMatchObject([
          {
            artifactId: 'rtl',
            revision: (stale ? first : third).inputRevisions?.rtl,
          },
        ])
        const checks = await observer.review.getChecks(result.ref)
        expect(result.canApprove).toBe(!stale)
        expect(checks).toMatchObject([
          {
            check: { kind: 'tool', call: 'full_lint' },
            ...(stale
              ? { status: 'failed', reason: 'Missing evidence.', evidence: [] }
              : {
                  status: 'passed',
                  evidence: [{ kind: 'tool_call', id: third.id }],
                }),
          },
        ])
        if (!stale) {
          writeFileSync(join(run.worktree, 'chip.v'), initial)
          await expect(c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'Review evidence changed. Run the step again.',
          })
          expect(await observer.review.getChecks(result.ref)).toEqual(checks)
          expect((await observer.tools.listHistory()).items).toEqual(history)
        }
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

linux(
  'a dependent step reads the approved commit, then becomes stale after its input changes',
  async () => {
    const t = await setup(
      "/bin/sh -c 'if test -f report.md; then cat report.md; else echo checked > report.md; fi'",
      convergenceTool,
      reviewedStep.replace('    view: {kind: sections, review: true}', ''),
      true,
    )
    try {
      const { state, c } = t
      await defineConvergence(t)
      await trustConvergence(t)
      const id = await t.start()
      const current = () => state.executions.get(id)
      await approveConvergence(t, id)
      await until(() => current().state.execution.status !== 'running')
      const first = current().runs.find((run) => run.stepId === 'chip.chip')
      if (!first) throw Error('Missing producer')
      expect(current().runs.some((run) => run.stepId === 'verify.verify')).toBe(
        false,
      )
      const result = await c.review.getResult({ stepRunId: first.id })
      expect(result.review.total).toBe(0)
      expect(result.approval).toBeNull()
      await c.review.approve(result.ref)
      await until(() => current().state.execution.status !== 'running')
      const second = current().runs[0]
      if (second?.status !== 'waiting')
        throw Error(JSON.stringify(current().state))
      expect(second.id).not.toBe(first.id)
      expect(second.revision).toBe(t.git('rev-parse', 'HEAD').toString().trim())
      const ref = (await c.review.getResult({ stepRunId: second.id })).ref
      // A draft can mask a changed committed input in the target checkout.
      writeFileSync(join(t.root, 'report.md'), 'other revision')
      t.git('commit', '-qam', 'test: change the upstream input')
      writeFileSync(join(t.root, 'report.md'), 'checked\n')
      await expect(c.review.approve(ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect((await c.review.getResult(ref)).approval).toBeNull()
      t.git('commit', '-qam', 'test: restore original input bytes')
      const restored = t.git('rev-parse', 'HEAD').toString().trim()
      await c.review.approve(ref)
      expect(t.git('rev-parse', 'HEAD').toString().trim()).toBe(restored)
      expect(
        (await c.execution.preview({ flow })).steps.map((s) => s.action),
      ).toEqual(['reuse', 'reuse', 'reuse'])
      const repeat = await t.start()
      expect(state.executions.get(repeat).state.execution.status).toBe(
        'completed',
      )
      expect(
        state.executions.get(repeat).state.steps[second.stepId]?.currentRunId,
      ).toBe(second.id)
      writeFileSync(join(t.root, 'report.md'), 'changed')
      expect(
        (await c.execution.preview({ flow })).steps.map((s) => s.action),
      ).toEqual(['run', 'reuse', 'run'])
      expect(
        (await c.execution.getState(repeat)).steps[second.stepId]?.freshness,
      ).toBe('stale')
      expect(
        (await c.getSnapshot()).execution?.steps[second.stepId]?.freshness,
      ).toBe('stale')
      writeFileSync(join(t.root, 'report.md'), 'checked\n')
      expect(
        (await c.execution.getState(repeat)).steps[second.stepId]?.freshness,
      ).toBe('fresh')
      const consumer = await c.workflow.getDefinition({
        ...flow,
        kind: 'step',
        id: 'verify',
      })
      const documented = await c.workflow.saveDefinition({
        key: { ...flow, kind: 'step', id: 'verify' },
        revision: consumer.revision,
        content: `${consumer.content}\n# Notes for human readers\n`,
      })
      expect(await c.execution.getDefinitionUpdate(flow)).toBeNull()
      expect(
        (await c.execution.preview({ flow })).steps.map((s) => s.action),
      ).toEqual(['reuse', 'reuse', 'reuse'])
      const documentedRepeat = await t.start()
      const documentedState = state.executions.get(documentedRepeat).state
      expect(documentedState.execution.status).toBe('completed')
      expect(documentedState.steps[first.stepId]?.currentRunId).toBe(first.id)
      expect(documentedState.steps[second.stepId]?.currentRunId).toBe(second.id)
      await c.workflow.saveDefinition({
        key: { ...flow, kind: 'step', id: 'verify' },
        revision: documented.revision,
        content: documented.content.replace('  - read:', '  - inspect:'),
      })
      expect(
        (await c.execution.getDefinitionUpdate(flow))?.affectedSteps,
      ).toEqual([second.stepId])
      expect(
        (await c.execution.preview({ flow })).steps.map((s) => s.action),
      ).toEqual(['reuse', 'reuse', 'run'])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a missing required input blocks dispatch without removing approved producer history',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const t = await setup(
      "/bin/sh -c 'echo generated > chip.sv'",
      `    cwd: .
  inspect:
    cmd: "/bin/sh -c 'cat chip.sv > inspected.txt'"
    cwd: .
`,
      `${header}gate: manual
outputs: {rtl: {paths: [chip.sv]}}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
      `${header}gate: manual
inputs: [rtl]
outputs: {inspection: {paths: [inspected.txt]}}
tasks:
  - inspect: {type: tool, tool: inspect, read: [rtl], write: [inspection]}
pass: [{kind: exists, artifact: inspection}]
---
`,
    )
    const { c, git, root, state } = t
    const generate = 'chip.chip'
    const inspect = 'verify.verify'
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    async function approve(executionId: string, stepId: StepInstanceId) {
      const waiting = () =>
        state.executions
          .get(executionId)
          .runs.find((run) => run.stepId === stepId && run.status === 'waiting')
      await until(() => !!waiting())
      const run = waiting()
      if (!run) throw Error(`Missing waiting run for ${stepId}.`)
      const result = await c.review.getResult({ stepRunId: run.id })
      expect(result.canApprove).toBe(true)
      await c.review.approve(result.ref)
      return run
    }
    try {
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const baseline = await t.start()
      const producer = await approve(baseline, generate)
      const producerHead =
        state.executions.get(baseline).workChains?.[producer.workId]?.head
      if (!producerHead) throw Error('Missing approved producer work commit.')
      const positive = await approve(baseline, inspect)
      expect(positive.revision).toBe(producerHead)
      expect(positive.workId).toBe(producer.workId)
      expect((await c.execution.getState(baseline)).execution.status).toBe(
        'completed',
      )
      const bytes = 'generated\n'
      expect(readFileSync(join(root, 'inspected.txt'), 'utf8')).toBe(bytes)
      const original = await c.review.getResult({ stepRunId: producer.id })
      expect(original.approval).toMatchObject({
        actor: 'user',
        result: original.ref,
      })
      const [output] = original.outputs
      if (!output) throw Error('Missing approved RTL evidence.')
      expect(output.artifactId).toBe('rtl')

      // Keep the same consumer and input path, but remove the generator from
      // the active flow so it cannot recreate or validate the missing file.
      const key = { ...flow, kind: 'flow' } as const
      const { revision } = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision,
        content: `${header}stages: [verify]
sources: {rtl: {paths: [chip.sv]}}
---
`,
      })
      git('rm', 'chip.sv')
      git('commit', '-qm', 'test: remove the required input')
      const missing = head()
      const resolved = await c.workflow.resolveFlow(flow)
      const [reader] = resolved.stages.flatMap(({ steps }) => steps)
      expect(reader).toEqual(
        (await c.execution.getResolvedFlow(baseline)).stages
          .flatMap(({ steps }) => steps)
          .find(({ id }) => id === inspect),
      )
      expect(reader?.inputs).toMatchObject([{ id: 'rtl', required: true }])
      expect(resolved.dependencies).toEqual([])
      expect(resolved.artifacts.find(({ id }) => id === 'rtl')).toMatchObject({
        paths: ['chip.sv'],
        source: { kind: 'supplied', writable: false },
        consumers: [inspect],
      })

      const preview = await c.execution.preview({ flow })
      expect(
        preview.steps.map(({ stepId, action }) => [stepId, action]),
      ).toEqual([[inspect, 'run']])
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      await until(
        () =>
          state.executions.get(executionId).state.execution.status ===
          'blocked',
      )
      const { items: runs } = await c.execution.listStepRuns({ executionId })
      const [blocked] = runs
      if (!blocked) throw Error('Missing blocked consumer checkout.')
      expect(runs).toHaveLength(1)
      expect(blocked).toMatchObject({
        stepId: inspect,
        status: 'blocked',
        revision: missing,
      })
      expect(existsSync(blocked.worktree)).toBe(true)
      expect(existsSync(join(blocked.worktree, 'chip.sv'))).toBe(false)
      expect(
        (await c.execution.getState(executionId)).steps[inspect],
      ).toMatchObject({
        currentRunId: blocked.id,
        status: 'blocked',
        reason: 'Required input is missing: rtl',
      })
      const invocations = await c.execution.listInvocations({
        stepRunId: blocked.id,
      })
      expect(invocations.items).toEqual([])
      const calls = await c.tools.listHistory()
      expect(calls.items).toContainEqual(
        expect.objectContaining({
          executionId: baseline,
          stepId: inspect,
          tool: 'inspect',
        }),
      )
      expect(calls.items.some((call) => call.executionId === executionId)).toBe(
        false,
      )
      expect(head()).toBe(missing)
      expect(existsSync(join(root, 'chip.sv'))).toBe(false)
      expect(readFileSync(join(root, 'inspected.txt'), 'utf8')).toBe(bytes)

      const history = await c.execution.listStepRuns({
        executionId: baseline,
        stepId: generate,
      })
      expect(history.items.map(({ id }) => id)).toEqual([producer.id])
      expect(await c.execution.getStepRun(producer.id)).toMatchObject({
        id: producer.id,
        workId: producer.workId,
        status: 'completed',
      })
      const preserved = await c.review.getResult(original.ref)
      expect(preserved.approval).toEqual(original.approval)
      expect(preserved.outputs).toEqual(original.outputs)
      expect(
        await c.artifacts.getRevision({
          ...output,
          context: { kind: 'target' },
        }),
      ).toMatchObject({
        origin: 'step',
        freshness: 'stale',
        usable: false,
        workId: producer.workId,
        stepRunId: producer.id,
        revision: output.revision,
        files: [{ path: 'chip.sv', size: bytes.length, binary: false }],
      })
      expect(
        (await c.artifacts.getFileContent({ ...output, path: 'chip.sv' }))
          .content,
      ).toBe(bytes)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'Format keeps itself and the generated RTL creator current but stales the earlier Lint result',
  async () => {
    const before = 'module chip; endmodule\n'
    const formatted = 'module chip;\nendmodule\n'
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n'
    const formatCommand = `/bin/sh -c 'grep -qx "module chip; endmodule" chip.sv && printf "module chip;\\nendmodule\\n" > chip.sv'`
    const t = await setup(
      '/bin/sh -c \'echo "module chip; endmodule" > chip.sv\'',
      `    cwd: .
  format:
    cmd: ${JSON.stringify(formatCommand)}
    cwd: .
  inspect:
    cmd: "/bin/sh -c 'cat chip.sv > inspected.txt'"
    cwd: .
`,
      `${header}gate: manual
outputs: {rtl: {paths: [chip.sv]}}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
      `${header}gate: manual
inputs: [rtl]
outputs: {inspection: {paths: [inspected.txt]}}
tasks:
  - lint: {type: tool, tool: inspect, read: [rtl], write: [inspection]}
pass: [{kind: exists, artifact: inspection}]
---
`,
    )
    const generate = 'chip.chip'
    const format = 'format.format'
    const lint = 'verify.verify'
    const { c, git, root, state } = t
    const path = join(root, 'chip.sv')
    const head = () => git('rev-parse', 'HEAD').toString().trim()
    const key = <K extends 'step' | 'stage' | 'flow'>(kind: K, id: string) =>
      ({ ...flow, kind, id }) as const
    const getState = (id: string) => c.execution.getState(id)
    async function trust() {
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
    }
    async function waiting(id: string, stepId: StepInstanceId) {
      const run = () =>
        state.executions.get(id).runs.find((row) => row.stepId === stepId)
      await until(() => run()?.status === 'waiting')
      const current = run()
      if (!current) throw Error(`Missing waiting run for ${stepId}.`)
      const result = await c.review.getResult({ stepRunId: current.id })
      expect(result.canApprove).toBe(true)
      return { run: current, result }
    }
    try {
      const originalGenerate = await c.workflow.getDefinition(
        key('step', 'chip'),
      )
      const originalLint = await c.workflow.getDefinition(key('step', 'verify'))
      await trust()
      const baseline = await t.start()
      const creator = await waiting(baseline, generate)
      await c.review.approve(creator.result.ref)
      const first = await waiting(baseline, lint)
      await c.review.approve(first.result.ref)
      const produced = creator.result.outputs.find(
        ({ artifactId }) => artifactId === 'rtl',
      )
      const oldReading = first.result.outputs.find(
        ({ artifactId }) => artifactId === 'inspection',
      )
      if (!produced || !oldReading) throw Error('Missing baseline evidence.')
      const input = state.results.get(first.run.id).inputs.rtl
      expect(input).toBe(produced.revision)
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect((await getState(baseline)).steps[lint]).toMatchObject({
        currentRunId: first.run.id,
        freshness: 'fresh',
      })

      await c.workflow.createDefinition({
        key: key('step', 'format'),
        content: `${header}gate: manual
modifies: [rtl]
tasks:
  - format: {type: tool, tool: format, read: [rtl], write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
      })
      await c.workflow.createDefinition({
        key: key('stage', 'format'),
        content: `${header}steps: [format]\n---\n`,
      })
      const doc = await c.workflow.getDefinition(key('flow', 'chip'))
      await c.workflow.saveDefinition({
        key: key('flow', 'chip'),
        revision: doc.revision,
        content: `${header}stages: [chip, format, verify]\n---\n`,
      })
      expect(await c.workflow.getDefinition(key('step', 'chip'))).toEqual(
        originalGenerate,
      )
      expect(await c.workflow.getDefinition(key('step', 'verify'))).toEqual(
        originalLint,
      )
      const graph = await c.workflow.resolveFlow(flow)
      expect(graph.dependencies).toEqual(
        expect.arrayContaining([
          { from: generate, to: format, reason: 'artifact', artifactId: 'rtl' },
          { from: format, to: lint, reason: 'artifact', artifactId: 'rtl' },
        ]),
      )
      await trust()
      const revisionBefore = head()
      const id = await t.start()
      const modifier = await waiting(id, format)
      const newSource = modifier.result.outputs.find(
        ({ artifactId }) => artifactId === 'rtl',
      )
      if (!newSource) throw Error('Missing Format evidence.')
      expect(state.results.get(modifier.run.id).inputs.rtl).toBe(input)
      expect(newSource.revision).not.toBe(input)
      expect(readFileSync(join(modifier.run.worktree, 'chip.sv'), 'utf8')).toBe(
        formatted,
      )
      expect(head()).toBe(revisionBefore)
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect((await getState(id)).steps[generate]).toMatchObject({
        currentRunId: creator.run.id,
        reused: true,
      })
      expect((await getState(id)).steps[lint]?.currentRunId).toBeNull()
      expect((await getState(baseline)).steps[lint]?.freshness).toBe('fresh')
      await c.review.approve(modifier.result.ref)
      expect(readFileSync(path, 'utf8')).toBe(formatted)
      expect((await getState(baseline)).steps[lint]).toMatchObject({
        currentRunId: first.run.id,
        freshness: 'stale',
      })
      expect(state.results.get(first.run.id).inputs.rtl).toBe(input)
      expect(
        (
          await c.artifacts.getFileContent({
            ...oldReading,
            path: 'inspected.txt',
          })
        ).content,
      ).toBe(before)
      expect(
        (await c.artifacts.getFileContent({ ...produced, path: 'chip.sv' }))
          .content,
      ).toBe(before)

      const next = await waiting(id, lint)
      expect(next.run.id).not.toBe(first.run.id)
      expect(next.run.revision).toBe(head())
      expect(state.results.get(next.run.id).inputs.rtl).toBe(newSource.revision)
      expect(
        readFileSync(join(next.run.worktree, 'inspected.txt'), 'utf8'),
      ).toBe(formatted)
      await c.review.approve(next.result.ref)
      expect((await getState(id)).execution.status).toBe('completed')
      expect(
        state.executions
          .get(id)
          .runs.map(({ stepId }) => stepId)
          .sort(),
      ).toEqual([format, lint])
      const repeated = await t.start()
      const reused = await getState(repeated)
      expect(reused.execution.status).toBe('completed')
      expect(state.executions.get(repeated).runs).toEqual([])
      for (const [stepId, runId] of [
        [generate, creator.run.id],
        [format, modifier.run.id],
        [lint, next.run.id],
      ] as const)
        expect(reused.steps[stepId]).toMatchObject({
          currentRunId: runId,
          freshness: 'fresh',
          reused: true,
        })
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a fork candidate with a reused input waits for its replacement publication',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Reuse fan-in fixture\ngate: manual\n'
    const rtl = `${header}outputs: {rtl: {paths: [design.sv]}}
tasks:
  - generate: {type: tool, tool: lint, with: {text: first}, write: [rtl]}
---
`
    const index = `${header}inputs: [rtl]
outputs: {index: {paths: [index.txt]}}
tasks:
  - index: {type: tool, tool: indexer, read: [rtl], write: [index]}
---
`
    const dv = `${header}inputs: [rtl, index]
outputs: {dv: {paths: [dv.txt]}}
tasks:
  - inspect: {type: tool, tool: dv, read: [rtl, index], write: [dv]}
---
`
    const lint = `${header}inputs: [rtl]
tasks:
  - inspect: {type: tool, tool: reader, read: [rtl]}
---
`
    const t = await setup(
      `/bin/sh -c 'echo "$1" > design.sv' shell {text}`,
      `    cwd: .
  indexer:
    cwd: .
    cmd: "/bin/sh -c 'cat design.sv > index.txt'"
  dv:
    cwd: .
    cmd: "/bin/sh -c 'cat design.sv index.txt > dv.txt'"
  reader:
    cwd: .
    cmd: /bin/cat design.sv
execution:
  max_parallel_worktrees: 2
`,
      rtl,
      index,
    )
    const { c, state, root } = t
    const writer = 'chip.chip'
    const indexed = 'verify.verify'
    const dvId = 'dv.dv'
    const lintId = 'lint.lint'
    const git = (...args: string[]) =>
      t
        .git(...args)
        .toString()
        .trim()
    const current = (id: string) => state.executions.get(id)
    async function waiting(id: string, stepId: string) {
      const active = () =>
        current(id).runs.find(
          (run) => run.stepId === stepId && run.status === 'waiting',
        )
      await until(() => !!active())
      const run = active()
      if (!run) throw Error(`Missing waiting ${stepId}.`)
      return run
    }
    async function trust() {
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
    }
    try {
      await trust()
      const initial = await t.start()
      for (const id of [writer, indexed]) {
        const run = await waiting(initial, id)
        await c.review.approve(state.results.get(run.id).result.ref)
      }
      const stale = await c.execution.getState(initial)
      const oldIndexId = stale.steps[indexed]?.currentRunId
      if (!oldIndexId) throw Error('Missing approved index.')
      const oldIndex = state.results.get(oldIndexId)
      const base = git('rev-parse', 'refs/heads/main')
      expect(git('show', `${base}:index.txt`)).toBe('first')

      for (const [id, content] of [
        ['dv', dv],
        ['lint', lint],
      ] as const) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id },
          content,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id },
          content: `${header.replace('gate: manual\n', '')}steps: [${id}]\n---\n`,
        })
      }
      const stepKey = { ...flow, kind: 'step' } as const
      const step = await c.workflow.getDefinition(stepKey)
      await c.workflow.saveDefinition({
        key: stepKey,
        revision: step.revision,
        content: rtl.replace('text: first', 'text: second'),
      })
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: `${header.replace('gate: manual\n', '')}stages: [chip, verify, dv, lint]\n---\n`,
      })
      await trust()
      const preview = await c.execution.preview({ flow })
      expect(
        preview.steps.map(({ stepId, action }) => [stepId, action]),
      ).toEqual([
        [writer, 'run'],
        [indexed, 'reuse'],
        [dvId, 'run'],
        [lintId, 'run'],
      ])
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const approval = async (id: string) => {
        const run = await waiting(executionId, id)
        return state.results.get(run.id).result.ref
      }
      const assertNoDV = async () => {
        const { items } = await c.execution.listStepRuns({ executionId })
        expect(items.some((run) => run.stepId === dvId)).toBe(false)
        const execution = await c.execution.getState(executionId)
        expect(execution.steps[dvId]).toMatchObject({
          status: 'pending',
          currentRunId: null,
        })
      }
      const rtlRef = await approval(writer)
      await assertNoDV()
      await c.review.approve(rtlRef)
      const rtlCommit = git('rev-parse', 'refs/heads/main')
      expect(rtlCommit).not.toBe(base)
      expect(git('show', `${rtlCommit}:design.sv`)).toBe('second')
      expect(current(executionId).forks).toBeUndefined()

      const replacement = await waiting(executionId, indexed)
      expect(replacement.id).not.toBe(oldIndexId)
      expect(state.results.get(replacement.id).inputs.rtl).not.toBe(
        oldIndex.inputs.rtl,
      )
      expect(
        readFileSync(join(replacement.worktree, 'index.txt'), 'utf8'),
      ).toBe('second\n')
      const independent = await waiting(executionId, lintId)
      expect(independent.revision).toBe(rtlCommit)
      await c.review.approve(state.results.get(independent.id).result.ref)
      await assertNoDV()
      expect(readFileSync(join(root, 'index.txt'), 'utf8')).toBe('first\n')
      expect(existsSync(join(root, 'dv.txt'))).toBe(false)

      await c.review.approve(state.results.get(replacement.id).result.ref)
      const indexCommit = git('rev-parse', 'refs/heads/main')
      expect(indexCommit).not.toBe(rtlCommit)
      const run = await waiting(executionId, dvId)
      expect(run.revision).toBe(indexCommit)
      expect(readFileSync(join(run.worktree, 'dv.txt'), 'utf8')).toBe(
        'second\nsecond\n',
      )
      const result = state.results.get(run.id)
      expect(result.inputs.index).toBe(
        state.results.get(replacement.id).result.outputs[0]?.revision,
      )
      await c.review.approve(result.result.ref)
      expect(readFileSync(join(root, 'dv.txt'), 'utf8')).toBe(
        'second\nsecond\n',
      )
      expect((await c.execution.getState(executionId)).execution.status).toBe(
        'completed',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const publication of ['normal', 'recovered'] as const) {
  linux(
    `${publication} publication reruns only the reused reader with changed tracked inputs`,
    async () => {
      const producer = reviewedStep
        .replace('paths: [report.md]', "paths: ['report*.md']")
        .replace('    view: {kind: sections, review: true}\n', '')
        .replace('      write:', '      with: {text: first}\n      write:')
      const reader = `---
schema_version: 1
version: "1.0.0"
description: Read the published report
gate: manual
inputs: [report]
tasks:
  - inspect: {type: tool, tool: read, read: [report]}
---
`
      const t = await setup(
        `/bin/sh -c 'if test "$1" = extra; then echo first > report.md; cp report.md report-extra.md; else echo "$1" > report.md; fi' shell {text}`,
        '    cwd: .\n  read:\n    cwd: .\n    cmd: /bin/cat report.md\n',
        producer,
        reader,
      )
      const { c, state } = t
      const current = (id: string) => state.executions.get(id)
      const makeKey = <K extends 'stage' | 'step'>(kind: K, id: string) => ({
        ...flow,
        id,
        kind,
      })
      const writer = 'chip.chip'
      const tracked = 'verify.verify'
      const untracked = 'verify.keep'
      async function trust() {
        for (const check of await c.tools.check()) {
          if (
            check.status === 'untrusted' &&
            (check.source === 'tool:lint' || check.source === 'tool:read')
          )
            await c.workspace.trustExternalSource(check.source, check.revision)
        }
      }
      async function waiting(id: string, stepId: string) {
        await until(() =>
          current(id).runs.some(
            (run) => run.stepId === stepId && run.status === 'waiting',
          ),
        )
        const run = current(id).runs.find(
          (run) => run.stepId === stepId && run.status === 'waiting',
        )
        if (!run) throw Error('Expected a waiting run.')
        return run
      }
      async function startReuse() {
        const preview = await c.execution.preview({ flow })
        expect(
          preview.steps.map(({ stepId, action }) => [stepId, action]),
        ).toEqual([
          [writer, 'run'],
          [tracked, 'reuse'],
          [untracked, 'reuse'],
        ])
        return (await c.execution.execute({ previewId: preview.id }))
          .executionId
      }
      async function saveProducer(content: string) {
        const key = makeKey('step', 'chip')
        const { revision } = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({ key, revision, content })
        await trust()
      }
      try {
        await c.workflow.createDefinition({
          key: makeKey('step', 'keep'),
          content: reader.replace(
            'inputs: [report]',
            'inputs: [{report: {invalidate_on_change: false}}]',
          ),
        })
        const key = makeKey('stage', 'verify')
        const stage = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: stage.revision,
          content: stage.content.replace('\n---\n', '\n  - keep\n---\n'),
        })
        const resolved = await c.workflow.resolveFlow(flow)
        expect(resolved.dependencies).toContainEqual({
          from: writer,
          to: untracked,
          reason: 'artifact',
          artifactId: 'report',
        })
        await trust()
        const initial = await t.start()
        const history = new Map<string, string>()
        for (const stepId of [writer, tracked, untracked]) {
          const run = await waiting(initial, stepId)
          await c.review.approve(state.results.get(run.id).result.ref)
          history.set(stepId, run.id)
        }
        const trackedId = history.get(tracked)
        const untrackedId = history.get(untracked)
        if (!trackedId || !untrackedId) throw Error('Missing reader history.')
        const previous = state.results.get(trackedId)
        const previousKeep = state.results.get(untrackedId)
        const changed = producer.replace(
          '{text: first}',
          publication === 'normal' ? '{text: second}' : '{text: extra}',
        )
        await saveProducer(changed)
        const id = await startReuse()
        const next = await waiting(id, writer)
        const result = state.results.get(next.id)
        const { ref } = result.result
        const head = () => t.git('rev-parse', 'main').toString().trim()
        const before = head()
        if (publication === 'normal') {
          expect(result.result).toMatchObject({
            gate: 'manual',
            approval: null,
          })
          expect(current(id).state.steps[tracked]).toMatchObject({
            currentRunId: trackedId,
            reused: true,
          })
          expect(current(id).state.steps[untracked]).toMatchObject({
            currentRunId: untrackedId,
            reused: true,
          })
          expect(current(id).runs.map(({ id }) => id)).toEqual([next.id])
          expect(t.git('show', 'main:report.md').toString()).toBe('first\n')
        }
        if (publication === 'recovered') {
          await c.execution.pause(id)
          t.git('switch', '-c', 'other')
          const record = current(id)
          const files = new Map(
            result.evidence.flatMap(({ hashes }) => Object.entries(hashes)),
          )
          await acceptChanges(
            t.root,
            next,
            record,
            files,
            () => {},
            (base, commit) => {
              state.integration.begin({
                ref,
                base,
                next: commit,
                executionId: id,
                branch: record.target.branch,
              })
            },
          )
          expect(recoverIntegration(t.root, state)).toBe(true)
          expect(recoverIntegration(t.root, state)).toBe(true)
          expect(current(id).state.execution.status).toBe('paused')
          expect(current(id).state.steps[tracked]).toMatchObject({
            status: 'pending',
            currentRunId: null,
            reused: false,
          })
          expect(current(id).runs).toHaveLength(1)
          expect(existsSync(join(t.root, 'report-extra.md'))).toBe(false)
          await c.execution.resume(id)
        } else {
          await c.review.approve(ref)
        }
        expect(current(id).state.execution.status).not.toBe('completed')
        const replacement = await waiting(id, tracked)
        const commit = t.git('rev-parse', 'main').toString().trim()
        expect(replacement.revision).toBe(commit)
        expect(replacement.id).not.toBe(trackedId)
        expect(current(id).state.steps[writer]).toMatchObject({
          currentRunId: next.id,
          status: 'completed',
          freshness: 'fresh',
        })
        expect(current(id).state.steps[untracked]).toMatchObject({
          currentRunId: untrackedId,
          status: 'skipped',
          reused: true,
        })
        const rerun = state.results.get(replacement.id)
        expect(rerun.inputs.report).not.toBe(previous.inputs.report)
        expect(rerun.inputs.report).toBe(result.result.outputs[0]?.revision)
        if (publication === 'normal') {
          expect(commit).not.toBe(before)
          expect(t.git('diff', '--name-only', before, commit).toString()).toBe(
            'report.md\n',
          )
          const calls = (await c.tools.listHistory()).items.filter(
            (call) => call.executionId === id && call.tool === 'read',
          )
          expect(calls).toHaveLength(1)
          const [call] = calls
          if (!call) throw Error('Missing changed-input reader call.')
          expect(call.stepId).toBe(tracked)
          expect(await c.tools.getCall(call.id)).toMatchObject({
            inputRevisions: { report: rerun.inputs.report },
          })
          expect((await c.tools.readLog(call.id)).text).toBe('second\n')
        }
        expect(rerun.result.gate).toBe('manual')
        expect(rerun.result.approval).toBeNull()
        await c.review.approve(rerun.result.ref)
        expect(current(id).state.execution.status).toBe('completed')
        expect(
          current(id)
            .runs.map(({ stepId }) => stepId)
            .sort(),
        ).toEqual([writer, tracked])
        expect(state.results.get(trackedId)).toEqual(previous)
        expect(state.results.get(untrackedId)).toEqual(previousKeep)
        if (publication === 'recovered') t.git('switch', 'main')
        await saveProducer(changed.replace('  - verify:', '  - publish:'))
        const same = await startReuse()
        const unchanged = await waiting(same, writer)
        const unchangedResult = state.results.get(unchanged.id).result
        expect(unchangedResult.outputs[0]?.revision).toBe(rerun.inputs.report)
        const beforeUnchanged = head()
        expect(unchangedResult).toMatchObject({
          gate: 'manual',
          approval: null,
        })
        await c.review.approve(unchangedResult.ref)
        expect(head()).toBe(beforeUnchanged)
        if (publication === 'normal') {
          expect(
            (await c.tools.listHistory()).items.filter(
              (call) => call.executionId === same && call.tool === 'read',
            ),
          ).toEqual([])
          expect(state.results.get(replacement.id)).toMatchObject({
            inputs: rerun.inputs,
            result: { ref: rerun.result.ref },
          })
        }
        expect(current(same).state.execution.status).toBe('completed')
        expect(current(same).runs).toHaveLength(1)
        expect(current(same).state.steps[tracked]?.currentRunId).toBe(
          replacement.id,
        )
        expect(current(same).state.steps[untracked]?.currentRunId).toBe(
          untrackedId,
        )
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

for (const reusable of [true, false]) {
  linux(
    `scoped publication ${reusable ? 'reuses' : 'blocks on'} an omitted fan-in prerequisite`,
    async () => {
      const a = reviewedStep
        .replace('    view: {kind: sections, review: true}\n', '')
        .replace('      write:', '      with: {text: first}\n      write:')
      const b = a
        .replaceAll('report', 'reference')
        .replace('tool: lint', 'tool: reference')
        .replace('      with: {text: first}\n', '')
      const t = await setup(
        `/bin/sh -c 'echo "$1" > report.md' shell {text}`,
        `    cwd: .
  reference:
    cwd: .
    cmd: "/bin/sh -c 'echo approved > reference.md'"
  read:
    cwd: .
    cmd: /bin/cat report.md reference.md
`,
        a,
        b,
      )
      const { c, state } = t
      const writer = 'chip.chip'
      const other = 'verify.verify'
      const reader = 'read.read'
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Fan-in'
      const current = (id: string) => state.executions.get(id)
      async function trust() {
        for (const check of await c.tools.check())
          if (
            check.status === 'untrusted' &&
            ['tool:lint', 'tool:reference', 'tool:read'].includes(check.source)
          )
            await c.workspace.trustExternalSource(check.source, check.revision)
      }
      async function waiting(id: string, stepId: string) {
        const ready = () =>
          current(id).runs.find(
            (run) => run.stepId === stepId && run.status === 'waiting',
          )
        await until(() => !!ready())
        const run = ready()
        if (!run) throw Error('Missing waiting run.')
        return state.results.get(run.id)
      }
      async function editStep(id: string, content: string) {
        const key = { ...flow, kind: 'step', id } as const
        const { revision } = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({ key, revision, content })
      }
      try {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'read' },
          content: `${header}
gate: manual
inputs: [report, reference]
tasks:
  - inspect: {type: tool, tool: read, read: [report, reference]}
---
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'read' },
          content: `${header}\nsteps: [read]\n---\n`,
        })
        const key = { ...flow, kind: 'flow' } as const
        const original = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: original.revision,
          content: original.content.replace('\n---\n', '\n  - read\n---\n'),
        })
        await trust()
        const initial = await t.start()
        const first = await waiting(initial, writer)
        await c.review.approve(first.result.ref)
        const second = await waiting(initial, other)
        await c.review.approve(second.result.ref)
        const consumed = await waiting(initial, reader)
        await c.review.approve(consumed.result.ref)
        const otherRun = second.result.ref.stepRunId
        const oldReader = consumed.result.ref.stepRunId
        const storedB = state.results.get(otherRun)
        const storedReader = state.results.get(oldReader)

        await editStep('chip', a.replace('{text: first}', '{text: second}'))
        // B's previous bytes remain, but only an unchanged definition is reusable.
        if (!reusable)
          await editStep('verify', b.replace('  - verify:', '  - publish:'))
        await trust()
        const preview = await c.execution.preview({
          flow,
          scope: { type: 'from', from: writer },
        })
        expect(
          preview.steps.map(({ stepId, action }) => [stepId, action]),
        ).toEqual([
          [writer, 'run'],
          [reader, 'reuse'],
        ])
        const { executionId: id } = await c.execution.execute({
          previewId: preview.id,
        })
        const updated = await waiting(id, writer)
        await c.execution.pause(id)
        const reopened = ProjectState.open(t.root)
        try {
          const record = reopened.executions.get(id)
          expect(record.state.execution.status).toBe('paused')
          expect(record.reusedPrerequisites).toEqual(
            reusable ? { [other]: otherRun } : undefined,
          )
          expect(record.state.delegation.map(({ stepId }) => stepId)).toEqual([
            writer,
            reader,
          ])
        } finally {
          reopened.close()
        }
        await c.execution.resume(id)
        await c.review.approve(updated.result.ref)
        expect(current(id).state.execution.status).not.toBe('completed')
        if (reusable) {
          const replacement = await waiting(id, reader)
          const run = state.executions.run(replacement.result.ref.stepRunId)
          expect(run.revision).toBe(
            t.git('rev-parse', 'main').toString().trim(),
          )
          expect(replacement.result.ref.stepRunId).not.toBe(oldReader)
          expect(replacement.inputs.reference).toBe(
            storedReader.inputs.reference,
          )
          expect(replacement.inputs.report).toBe(
            updated.result.outputs[0]?.revision,
          )
          expect(replacement.result.gate).toBe('manual')
          await c.review.approve(replacement.result.ref)
          expect(current(id).state.execution.status).toBe('completed')
          expect(
            current(id).runs.filter((run) => run.stepId === reader),
          ).toHaveLength(1)
        } else {
          expect(current(id).state.execution.status).toBe('blocked')
          expect(current(id).state.steps[reader]).toMatchObject({
            status: 'blocked',
            reason: `Required prerequisite outside the execution plan: ${other}.`,
            currentRunId: null,
            reused: false,
          })
          expect(current(id).runs.map(({ stepId }) => stepId)).toEqual([writer])
        }
        expect(current(id).runs.some((run) => run.stepId === other)).toBe(false)
        expect(
          current(id).preview.steps.some(({ stepId }) => stepId === other),
        ).toBe(false)
        expect(state.results.get(otherRun)).toEqual(storedB)
        expect(state.results.get(oldReader)).toEqual(storedReader)
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

linux(
  'an extra target file matching the output glob prevents partial approval',
  async () => {
    const t = await setup(
      "/bin/sh -c 'echo generated > one.md'",
      '    cwd: .\n',
      reviewedStep
        .replace('    view: {kind: sections, review: true}', '')
        .replace('[report.md]', "['*.md']"),
    )
    try {
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status !== 'running',
      )
      const run = t.state.executions.get(id).runs[0]
      if (!run) throw Error('Missing run')
      const result = await t.c.review.getResult({ stepRunId: run.id })
      writeFileSync(join(t.root, 'extra.md'), 'unreviewed')
      await expect(t.c.review.approve(result.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(existsSync(join(t.root, 'one.md'))).toBe(false)
      expect((await t.c.review.getResult(result.ref)).approval).toBeNull()
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const phase of ['before', 'after'] as const) {
  linux(
    `restart reconciles SIGKILL ${phase} Git publication without duplicate approval`,
    async () => {
      const t = await reviewFixture()
      try {
        const { ref } = t.result
        await t.c.review.confirmAll(ref)
        const module = (file: string) =>
          JSON.stringify(
            new URL(`../../src/server/${file}.ts`, import.meta.url).href,
          )
        const body = `
        import {ProjectState} from ${module('persistence/project-state')}
        import {acceptChanges} from ${module('workspace/acceptance')}
        const state=ProjectState.open(process.cwd())
        const record=state.executions.latest()
        const run=record.runs[0]
        const data=state.results.get(run.id)
        const files=new Map(data.evidence.flatMap(e=>Object.entries(e.hashes)))
        await acceptChanges(process.cwd(),run,record,files,()=>{},(base,next)=>{
          state.integration.begin({base,next,ref:data.result.ref,executionId:run.executionId,branch:record.target.branch})
          if('${phase}'==='before')process.kill(process.pid,'SIGKILL')
        })
        process.kill(process.pid,'SIGKILL')
      `
        const child = Bun.spawn([process.execPath, '-e', body], {
          cwd: t.root,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'inherit',
        })
        await child.exited
        expect(child.signalCode).toBe('SIGKILL')
        const reopened = ProjectState.open(t.root)
        try {
          const pending = reopened.integration.pending()
          if (!pending) throw Error('Missing intent.')
          expect(pending.ref).toEqual(ref)
          expect(recoverIntegration(t.root, reopened)).toBe(true)
          expect(reopened.integration.pending()).toBeNull()
          expect(recoverIntegration(t.root, reopened)).toBe(true)
          const published = phase === 'after'
          expect(t.git('rev-parse', 'HEAD').toString().trim()).toBe(
            published ? pending.next : pending.base,
          )
          expect(!!reopened.results.get(ref.stepRunId).result.approval).toBe(
            published,
          )
          expect(reopened.executions.get(t.id).state.execution.status).toBe(
            published ? 'completed' : 'waiting',
          )
          expect(t.git('rev-list', '--count', 'HEAD').toString().trim()).toBe(
            published ? '2' : '1',
          )
        } finally {
          reopened.close()
        }
      } finally {
        await t.close()
      }
    },
    45000,
  )
}
linux(
  'approval deletes only the previously tracked files removed by the tool',
  async () => {
    const t = await setup(
      "/bin/sh -c 'rm obsolete.md; echo merged > main.md'",
      '    cwd: .\n',
      reviewedStep
        .replace('    view: {kind: sections, review: true}', '')
        .replace('[report.md]', "['*.md']"),
    )
    try {
      for (const path of ['main.md', 'obsolete.md', 'untouched.md', 'other.sv'])
        writeFileSync(join(t.root, path), 'original')
      t.git('add', 'main.md', 'obsolete.md', 'untouched.md', 'other.sv')
      t.git('commit', '-qm', 'test: seed tracked outputs')
      await t.trust()
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status !== 'running',
      )
      const run = t.state.executions.get(id).runs[0]
      if (!run) throw Error('Missing step')
      expect(t.state.results.get(run.id).deleted).toEqual(['obsolete.md'])
      expect(existsSync(join(t.root, 'obsolete.md'))).toBe(true)
      await t.c.review.approve(
        (await t.c.review.getResult({ stepRunId: run.id })).ref,
      )
      expect(existsSync(join(t.root, 'obsolete.md'))).toBe(false)
      expect(t.git('diff', '--name-status', 'HEAD~', 'HEAD').toString()).toBe(
        'M\tmain.md\nD\tobsolete.md\n',
      )
      expect(t.git('show', 'HEAD:untouched.md').toString()).toBe('original')
      expect(t.state.integration.pending()).toBeNull()
    } finally {
      await t.close()
    }
  },
  45000,
)
linux(
  'a manual commit invalidates changed sections, keeps history and still requires approval',
  async () => {
    const t = await reviewFixture()
    try {
      const { run, c, result, observer } = t
      await c.review.confirmAll(result.ref)
      const path = join(run.worktree, 'report.md')
      writeFileSync(path, report.replace('Two', 'Changed'))
      const [edit] = (await c.artifacts.listManualEdits()).items
      if (!edit) throw Error('Missing manual edit.')
      expect(edit.source).toEqual({ kind: 'worktree', workId: run.workId })
      const request = {
        id: edit.id,
        revision: edit.revision,
        action: 'commit' as const,
        paths: ['report.md'] as [string],
      }
      await expect(
        observer.artifacts.confirmManualEdit(request),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      writeFileSync(path, report.replace('Two', 'Changed twice'))
      await expect(
        c.artifacts.confirmManualEdit(request),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const [current] = (await c.artifacts.listManualEdits()).items
      if (!current) throw Error('Missing updated edit')
      const [ref] = await c.artifacts.confirmManualEdit({
        ...request,
        revision: current.revision,
      })
      if (!ref) throw Error('Missing manual revision')
      expect(
        (await c.artifacts.getRevision({ ...ref, context: edit.source }))
          .origin,
      ).toBe('manual')
      expect((await c.artifacts.listManualEdits()).items).toHaveLength(0)
      const revised = await c.review.getResult({ stepRunId: run.id })
      expect(revised.ref.revision).not.toBe(result.ref.revision)
      expect(revised.review.remaining).toBe(1)
      expect((await c.review.getResult(result.ref)).review.remaining).toBe(0)
      await expect(c.review.approve(result.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      await c.review.confirmAll(revised.ref)
      await c.review.approve(revised.ref)
      expect(t.git('show', 'HEAD:report.md').toString()).toContain(
        'Changed twice',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const action of ['import', 'move'] as const)
  linux(
    `${action} captures a target draft durably and creates a reviewable manual result`,
    async () => {
      const t = await setup('/bin/true', '', reviewedStep)
      try {
        const { c, root, git, state } = t
        writeFileSync(join(root, 'report.md'), report)
        writeFileSync(join(root, 'unrelated.txt'), 'staged')
        git('add', 'unrelated.txt')
        const [edit] = (await c.artifacts.listManualEdits()).items
        if (!edit) throw Error('No edit.')
        expect(edit.source.kind).toBe('target')
        expect(
          await c.artifacts.confirmManualEdit({
            id: edit.id,
            revision: edit.revision,
            action: 'use_committed',
          }),
        ).toEqual([])
        const [ref] = await c.artifacts.confirmManualEdit({
          id: edit.id,
          revision: edit.revision,
          action,
          paths: ['report.md'],
        })
        if (!ref) throw Error('No manual result.')
        expect(existsSync(join(root, 'report.md'))).toBe(action === 'import')
        expect(git('show', ':unrelated.txt').toString()).toBe('staged')
        const record = state.executions.latest()
        const run = record?.runs[0]
        if (!run) throw Error('Manual run not recorded')
        expect(record?.state.execution.status).toBe('waiting')
        const result = await c.review.getResult({ stepRunId: run.id })
        expect(result.review.remaining).toBe(2)
        expect(
          (await c.artifacts.getFileContent({ ...ref, path: 'report.md' }))
            .content,
        ).toBe(report)
        expect((await c.getSnapshot()).pendingApprovals).toHaveLength(1)
        if (action === 'move') {
          await c.review.confirmAll(result.ref)
          await c.review.approve(result.ref)
          expect(git('show', 'HEAD:report.md').toString()).toBe(report)
          expect(git('show', ':unrelated.txt').toString()).toBe('staged')
        }
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux(
  'a conflicting gate leaves an independent merge and unrelated staging intact',
  async () => {
    const step = (id: string) =>
      reviewedStep
        .replace('    view: {kind: sections, review: true}', '')
        .replaceAll('report', id)
        .replace(
          '      write:',
          `      with: {out: {artifact: ${id}}}\n      write:`,
        )
    const t = await setup(
      '/bin/sh -c \'echo approved > "$1"\' shell {out}',
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      step('alpha'),
      step('beta'),
    )
    try {
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      const record = current()
      if (
        record.runs.length !== 2 ||
        record.state.execution.progress.waiting !== 2
      )
        throw Error(JSON.stringify(record.state))
      const results = await Promise.all(
        record.runs.map((r) => t.c.review.getResult({ stepRunId: r.id })),
      )
      const alpha = results.find((r) => r.outputs[0]?.artifactId === 'alpha')
      const beta = results.find((r) => r.outputs[0]?.artifactId === 'beta')
      if (!alpha || !beta) throw Error('Missing independent outputs')
      writeFileSync(join(t.root, 'alpha.md'), 'draft')
      writeFileSync(join(t.root, 'other'), 'unrelated')
      t.git('add', 'other')
      await expect(t.c.review.approve(alpha.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(current().state.steps[alpha.stepId]?.reason).toContain('alpha.md')
      await t.c.review.approve(beta.ref)
      expect(current().state.execution.status).toBe('waiting')
      expect(t.git('show', 'HEAD:beta.md').toString()).toBe('approved\n')
      expect(await Bun.file(join(t.root, 'alpha.md')).text()).toBe('draft')
      rmSync(join(t.root, 'alpha.md'))
      await t.c.review.approve(alpha.ref)
      expect(current().state.execution.status).toBe('completed')
      expect(t.git('show', 'HEAD:alpha.md').toString()).toBe('approved\n')
      expect(t.git('diff', '--cached', '--name-only').toString()).toBe(
        'other\n',
      )
      expect(t.git('rev-list', '--count', 'HEAD').toString().trim()).toBe('3')
    } finally {
      await t.close()
    }
  },
  45000,
)

function feedback(t: Awaited<ReturnType<typeof reviewFixture>>) {
  return {
    context: {
      stepRunId: t.run.id,
      revision: t.run.revision,
      workId: t.run.workId,
    },
    target: {
      kind: 'output',
      artifactId: t.output.artifactId,
      artifactRevision: t.output.revision,
      path: 'report.md',
    },
    intent: 'request_changes',
    content: 'Please explain reset.',
  } as const
}

linux(
  'Reviewed companion repair retains builtin supplied-output protection',
  async () => {
    const rtl = 'module provided;\nendmodule\n'
    for (const mode of [
      'companion',
      'drift',
      'read-only target',
      'writable target',
    ] as const) {
      const t = await setup(
        "/bin/sh -c 'echo overwritten > chip.sv; exit 17'",
        `    cwd: .
    parse: unused_generator_parser
  report:
    cmd: "/bin/sh -c 'echo reviewed >> report.md'"
    cwd: .
`,
        `---
schema_version: 1
version: "1.0.0"
description: Supplied RTL with a generated companion
gate: manual
outputs:
  rtl: {paths: ["chip*.sv"]}
  report: {paths: [report.md]}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
  - report: {type: tool, tool: report, write: [report]}
pass:
  - {kind: exists, artifact: rtl}
  - {kind: tool, call: report, select: $.exit_code, operator: eq, value: 0}
---
`,
      )
      const { c, root, git, state } = t
      const direct = mode === 'read-only target' || mode === 'writable target'
      const supplied = join(root, 'chip.sv')
      const companion = join(root, 'report.md')
      async function waiting(id: string, phase: string) {
        try {
          await until(() => state.executions.run(id).status === 'waiting')
        } catch (cause) {
          const run = state.executions.run(id)
          const execution = state.executions.get(run.executionId)
          const step = execution.state.steps[run.stepId]
          throw Error(
            `${mode} ${phase}: expected gate, observed ${run.status} (${step?.reason ?? 'no reason'})`,
            { cause },
          )
        }
        return c.review.getResult({ stepRunId: id })
      }
      async function checked(ref: Parameters<typeof c.review.getChecks>[0]) {
        const rows = await c.review.getChecks(ref)
        expect(rows.map(({ status }) => status)).toEqual(['passed', 'passed'])
        const calls = state.tools.invocations(ref.stepRunId)
        expect(calls).toMatchObject([{ declarationId: 'report' }])
        const [invocation] = calls
        const callId = invocation?.toolCallIds[0]
        if (!callId) throw Error('Missing companion report call.')
        expect(state.tools.call(callId).tool).toBe('report')
        expect(rows[1]?.evidence).toContainEqual({
          kind: 'tool_call',
          id: callId,
        })
      }
      try {
        writeFileSync(supplied, rtl)
        git('add', 'chip.sv')
        git('commit', '-qm', 'Supplied RTL')
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            `\nsources:\n  rtl: {paths: ["chip*.sv"], writable: ${mode === 'writable target'}}\n---\n`,
          ),
        })
        for (const item of await c.tools.check())
          if (item.status === 'untrusted')
            await c.workspace.trustExternalSource(item.source, item.revision)
        const original = await t.start()
        const currentRun = () => state.executions.get(original).runs[0]
        await until(() => currentRun() !== undefined)
        const run = currentRun()
        if (!run) throw Error('Missing original run.')
        const result = await waiting(run.id, 'original')
        await checked(result.ref)
        await c.review.approve(result.ref)
        const head = git('rev-parse', 'HEAD').toString()
        expect(readFileSync(supplied, 'utf8')).toBe(rtl)
        expect(readFileSync(companion, 'utf8')).toBe('reviewed\n')

        const output = result.outputs.find(
          ({ artifactId }) => artifactId === (direct ? 'rtl' : 'report'),
        )
        if (!output) throw Error('Missing feedback output.')
        const context = {
          stepRunId: run.id,
          workId: run.workId,
          revision: run.revision,
        }
        const ticket = await c.tickets.createFeedback({
          context,
          target: {
            kind: 'output',
            artifactId: output.artifactId,
            artifactRevision: output.revision,
            path: direct ? 'chip.sv' : 'report.md',
          },
          intent: 'request_changes',
          content: 'Please revise the selected result.',
        })
        await c.tickets.decideFeedback({
          ticketId: ticket.id,
          context,
          outcome: 'repair',
          reason: 'Apply the requested revision.',
        })
        if (direct) {
          await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject(
            {
              code: 'BLOCKED',
              message: 'The recipient cannot write the selected artifact.',
            },
          )
          if (mode === 'writable target') {
            // Synthetic persisted assignment, not obtainable via the public repair API.
            const saved = state.executions.get(original)
            saved.repairs = {
              ...saved.repairs,
              [run.id]: {
                ticketId: ticket.id,
                original: result.ref,
                stopped: [],
                kept: [],
                proposal: {
                  artifactId: 'rtl',
                  recipient: run.stepId,
                  reason: 'Exercise dispatch preflight.',
                  change: 'Review the supplied RTL.',
                  mode: 'manual',
                  revision: output.revision,
                  runId: run.id,
                },
              },
            }
            state.executions.save(saved)
            const runtime = toolRuntime(
              root,
              join(root, 'user'),
              state,
              () => {},
              async () => {
                throw Error('Invalid proposal dispatched a model.')
              },
              () => {},
            )
            expect(
              await runtime.dispatch(
                run,
                state.executions.get(original),
                new AbortController().signal,
              ),
            ).toEqual({
              status: 'blocked',
              reason: 'Invalid repair assignment.',
            })
            expect(state.executions.get(original).extensions).toBeUndefined()
          }
          expect(state.tools.calls().map(({ tool }) => tool)).toEqual([
            'report',
          ])
          expect(git('rev-parse', 'HEAD').toString()).toBe(head)
          expect(readFileSync(supplied, 'utf8')).toBe(rtl)
          continue
        }
        const preview = await c.review.previewRepair(ticket.id)
        expect(preview.repair.kind).toBe('new')
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        const revised = await waiting(repair.stepRunId, 'repair')
        await checked(revised.ref)
        expect(revised.originalResult).toEqual(result.ref)
        const worktree = state.executions.run(repair.stepRunId).worktree
        expect(readFileSync(join(worktree, 'chip.sv'), 'utf8')).toBe(rtl)
        expect(readFileSync(join(worktree, 'report.md'), 'utf8')).toBe(
          'reviewed\nreviewed\n',
        )
        expect(state.tools.calls().map(({ tool }) => tool)).toEqual([
          'report',
          'report',
        ])
        expect(readFileSync(companion, 'utf8')).toBe('reviewed\n')
        const resolved = await c.tickets.getTicket(ticket.id)
        expect(resolved.status).toBe('resolved')
        expect(
          (await c.tickets.getResolution(ticket.id))?.verification?.outcome,
        ).toBe('passed')
        await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
        const questionId = resolved.openQuestions[0]
        if (!questionId) throw Error('Missing repair verification question.')
        const q = await c.tickets.getQuestion(questionId)
        await c.tickets.submitAnswer({
          questions: [
            {
              questionId,
              workId: q.context.workId,
              revision: q.context.revision,
            },
          ],
          content: 'Accept',
        })
        expect((await c.tickets.getTicket(ticket.id)).status).toBe('done')
        if (mode === 'drift') {
          writeFileSync(join(root, 'chip_extra.sv'), 'module extra;\n')
          await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'Supplied output changed: rtl',
          })
          expect(git('rev-parse', 'HEAD').toString()).toBe(head)
          expect(readFileSync(companion, 'utf8')).toBe('reviewed\n')
        } else {
          expect((await c.review.approve(revised.ref)).actor).toBe('user')
          expect(
            git(
              'diff-tree',
              '--no-commit-id',
              '--name-only',
              '-r',
              'HEAD',
            ).toString(),
          ).toBe('report.md\n')
          expect(readFileSync(companion, 'utf8')).toBe('reviewed\nreviewed\n')
        }
        expect(readFileSync(supplied, 'utf8')).toBe(rtl)
      } finally {
        await t.close()
      }
    }
  },
  60000,
)

linux(
  'Reviewed repair still accepts a registered writable supplied modifier',
  async () => {
    const t = await setup(
      "/bin/sh -c 'echo amended >> selected.txt'",
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Supplied modifier fixture
gate: manual
---
`,
    )
    try {
      const { c, git, root, state } = t
      const target = join(root, 'selected.txt')
      writeFileSync(target, 'supplied\n')
      git('add', 'selected.txt')
      git('commit', '-qm', 'Supplied file')
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          '\nsources:\n  data: {paths: [selected.txt], writable: true}\n---\n',
        ),
      })
      const stepKey = { ...flow, kind: 'step' } as const
      const step = await c.workflow.getDefinition(stepKey)
      await c.workflow.saveDefinition({
        key: stepKey,
        revision: step.revision,
        content: step.content.replace(
          '\n---\n',
          '\nmodifies: [data]\ntasks:\n  - amend: {type: tool, tool: lint, read: [data], write: [data]}\npass: [{kind: exists, artifact: data}]\n---\n',
        ),
      })
      for (const item of await c.tools.check())
        if (item.status === 'untrusted')
          await c.workspace.trustExternalSource(item.source, item.revision)
      const id = await t.start()
      const runs = () => state.executions.get(id).runs
      await until(() => runs()[0]?.status === 'waiting')
      const [run] = runs()
      if (!run) throw Error('Missing original modifier.')
      const original = await c.review.getResult({ stepRunId: run.id })
      const [output] = original.outputs
      if (!output) throw Error('Missing modified supplied result.')
      await c.review.approve(original.ref)
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const ticket = await c.tickets.createFeedback({
        context,
        target: {
          kind: 'output',
          artifactId: output.artifactId,
          artifactRevision: output.revision,
          path: 'selected.txt',
        },
        intent: 'request_changes',
        content: 'Amend the supplied file.',
      })
      await c.tickets.decideFeedback({
        ticketId: ticket.id,
        context,
        outcome: 'repair',
        reason: 'Amend the writable file.',
      })
      const preview = await c.review.previewRepair(ticket.id)
      const repair = await c.review.confirmRepair({ previewId: preview.id })
      const revised = () => state.executions.run(repair.stepRunId)
      await until(() => revised().status === 'waiting')
      expect(readFileSync(target, 'utf8')).toBe('supplied\namended\n')
      expect(
        readFileSync(join(revised().worktree, 'selected.txt'), 'utf8'),
      ).toBe('supplied\namended\namended\n')
      const resolved = await c.tickets.getTicket(ticket.id)
      const questionId = resolved.openQuestions[0]
      if (!questionId) throw Error('Missing writable repair verification.')
      const { context: pending } = await c.tickets.getQuestion(questionId)
      await c.tickets.submitAnswer({
        questions: [
          { questionId, workId: pending.workId, revision: pending.revision },
        ],
        content: 'Accept',
      })
      const result = await c.review.getResult({ stepRunId: repair.stepRunId })
      await c.review.approve(result.ref)
      expect((await c.tickets.getTicket(ticket.id)).status).toBe('done')
      expect(readFileSync(target, 'utf8')).toBe('supplied\namended\namended\n')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'feedback over IPC holds only the gate and no-change preserves the recorded output',
  async () => {
    const t = await reviewFixture()
    try {
      const { c, observer, result, run } = t
      const request = feedback(t)
      const item = (await c.review.getReviewItems({ result: result.ref }))
        .items[0]
      if (!item) throw Error('Missing section')
      await expect(
        observer.tickets.createFeedback(request),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      const ticket = await c.tickets.createFeedback({
        ...request,
        target: {
          ...request.target,
          item: { itemId: item.itemId, itemRevision: item.itemRevision },
        },
      })
      expect(ticket.blocking).toBe(true)
      expect((await observer.tickets.listTickets({ flow })).items[0]?.id).toBe(
        ticket.id,
      )
      expect(
        (await c.getSnapshot()).pendingTickets.map((row) => row.id),
      ).toContain(ticket.id)
      const first = (
        await observer.tickets.listMessages({ ticketId: ticket.id })
      ).items[0]
      if (!first) throw Error('Missing discussion')
      await c.tickets.sendMessage({
        ticketId: ticket.id,
        content: 'Check this interpretation.',
        replyTo: first.id,
        mentions: [
          {
            participant: { type: 'step', stepId: run.stepId },
            workId: run.workId,
          },
        ],
      })
      expect(
        (await c.review.getReviewItems({ result: result.ref })).items[0]
          ?.tickets,
      ).toEqual([ticket.id])
      await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await c.review.confirmAll(result.ref)
      await expect(c.review.approve(result.ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const answer = await c.tickets.decideFeedback({
        context: request.context,
        ticketId: ticket.id,
        outcome: 'no_change',
        reason: 'Matches the requirement.',
      })
      expect(answer.status).toBe('done')
      expect((await c.tickets.getResolution(ticket.id))?.summary).toBe(
        'Matches the requirement.',
      )
      expect((await c.tickets.listMessages({ flow })).items).toHaveLength(3)
      expect(t.state.executions.get(t.id).runs).toHaveLength(1)
      expect((await c.review.getResult(result.ref)).canApprove).toBe(true)
      await c.review.approve(result.ref)
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const change of ['Revised', 'Unrelated', ''])
  linux(
    `answer application after authorized repair (report edit: ${change || 'none'})`,
    async () => {
      const prompts: string[] = []
      const send: ModelSend = async ({ prompt }) => {
        prompts.push(prompt)
        return {
          text: JSON.stringify({
            content: 'The second section should include Revised.',
            application: {
              kind: 'change',
              artifactId: 'report',
              path: 'report.md',
              expectedText: 'Revised',
            },
          }),
          tokens: { input: 1, output: 1 },
        }
      }
      const t = await setup(
        `/bin/sh -c 'if test -f report.md; then ${change ? `echo ${change} >> report.md` : 'true'}; else printf "%s" "${report}" > report.md; fi'`,
        '    cwd: .\n',
        reviewedStep.replace(
          'gate: manual',
          'gate: manual\nmodel: team/vendor/model',
        ),
        false,
        '',
        send,
      )
      try {
        const { c, state } = t
        const home = join(t.root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
        )
        await t.trust()
        const id = await t.start()
        const current = () => state.executions.get(id)
        await until(() => current().state.execution.status === 'waiting')
        const [run] = current().runs
        if (!run) throw Error('Missing report step')
        const result = await c.review.getResult({ stepRunId: run.id })
        const [output] = result.outputs
        if (!output) throw Error('Missing report output')
        expect(output.artifactId).toBe('report')
        await c.review.confirmAll(result.ref)
        const request = feedback({ ...t, id, run, result, output })
        const ticket = await c.tickets.createFeedback({
          ...request,
          intent: 'discuss',
          blocking: true,
        })
        const question = askQuestion(state, ticket.id, {
          asker: { type: 'step', stepId: run.stepId },
          recipient: { type: 'user' },
          content: 'What should the second section include?',
          blocking: false,
        })
        const content = 'Add Revised to the second section.'
        const answer = await c.tickets.submitAnswer({
          questions: [
            {
              questionId: question.id,
              workId: run.workId,
              revision: run.revision,
            },
          ],
          content,
        })
        const thread = () => state.tickets.get(ticket.id)
        await until(() => {
          const saved = thread()
          return (
            'applications' in saved &&
            Array.isArray(saved.applications) &&
            saved.applications.length === 1
          )
        })
        expect(
          prompts.map((prompt) => JSON.parse(prompt).discussion.application),
        ).toMatchObject([
          { answerId: answer.id, questionId: question.id, content },
        ])
        const application = async () =>
          (await c.tickets.getQuestion(question.id)).answer?.targets[0]
            ?.application
        expect(await application()).toBe('pending')
        expect(thread().ticket.repairRounds).toBe(0)
        expect(current().runs).toHaveLength(1)
        await c.tickets.decideFeedback({
          ticketId: ticket.id,
          context: request.context,
          outcome: 'repair',
          reason: content,
        })
        const preview = await c.review.previewRepair(ticket.id)
        expect(await application()).toBe('pending')
        expect(current().runs).toHaveLength(1)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        await until(
          () =>
            state.executions.get(repair.executionId).state.execution.status !==
            'running',
        )
        const revised = await c.review.getResult({
          stepRunId: repair.stepRunId,
        })
        expect(revised.approval).toBeNull()
        expect(revised.review.remaining).toBe(change ? 1 : 0)
        expect(await application()).toBe(
          change === 'Revised' ? 'applied' : 'pending',
        )
        expect(thread().ticket.repairRounds).toBe(1)
        expect(current().runs).toHaveLength(2)
        expect(prompts).toHaveLength(1)
        expect(
          (await c.tickets.getQuestion(question.id)).answer?.authorization,
        ).toBeNull()
      } finally {
        await t.close()
      }
    },
    45000,
  )

for (const merged of [false, true])
  linux(
    `discussion repair, verification and gate remain separate (merged ${merged})`,
    async () => {
      const t = await reviewFixture(
        `/bin/sh -c 'if test -f report.md; then echo Revised >> report.md; else printf "%s" "${report}" > report.md; fi'`,
      )
      try {
        const { c, git, observer, root, run, result, state } = t
        await c.review.confirmAll(result.ref)
        const originalApproval = merged
          ? await c.review.approve(result.ref)
          : null
        expect((await c.execution.getState(t.id)).execution.status).toBe(
          merged ? 'completed' : 'waiting',
        )
        const head = () => git('rev-parse', 'main').toString().trim()
        const reviewedHead = head()
        if (merged) {
          writeFileSync(join(root, 'unrelated.txt'), 'Later target input.\n')
          git('add', 'unrelated.txt')
          git('commit', '-qm', 'test(flow): advance unrelated target content')
        }
        const captured = head()
        if (merged) expect(captured).not.toBe(reviewedHead)
        const reviewed = await observer.review.getResult(result.ref)
        const initialCalls = await observer.tools.listHistory()
        const initialRuns = await observer.execution.listStepRuns({
          executionId: t.id,
        })
        const request = feedback(t)
        const ticket = await c.tickets.createFeedback({
          ...request,
          intent: 'discuss',
          blocking: true,
        })
        await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
        await c.tickets.decideFeedback({
          ticketId: ticket.id,
          context: request.context,
          outcome: 'repair',
          reason: 'Extend the second section.',
        })
        await expect(
          t.observer.review.previewRepair(ticket.id),
        ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        const old = await c.review.previewRepair(ticket.id)
        await c.tickets.sendMessage({
          ticketId: ticket.id,
          content: 'Include timing.',
        })
        await expect(
          c.review.confirmRepair({ previewId: old.id }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        const preview = await c.review.previewRepair(ticket.id)
        expect(preview).toMatchObject({
          result: result.ref,
          affectedRuns: [],
          repair: merged
            ? {
                kind: 'new',
                delegation: [
                  {
                    stepId: run.stepId,
                    gate: 'manual',
                    approval: false,
                    questions: false,
                  },
                ],
              }
            : { kind: 'active', executionId: t.id },
        })
        expect(await observer.tools.listHistory()).toEqual(initialCalls)
        expect(
          await observer.execution.listStepRuns({ executionId: t.id }),
        ).toEqual(initialRuns)
        expect(
          (await observer.review.getResult(result.ref)).repairStarted,
        ).toBe(false)
        expect(head()).toBe(captured)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        expect(repair.original).toEqual(result.ref)
        expect(repair.stepRunId).not.toBe(run.id)
        expect(repair.executionId === t.id).toBe(!merged)
        const revisedRun = await observer.execution.getStepRun(repair.stepRunId)
        expect(revisedRun.workId === run.workId).toBe(!merged)
        expect(revisedRun.worktree === run.worktree).toBe(!merged)
        expect(revisedRun.revision).toBe(merged ? captured : run.revision)
        const repairExecution = await observer.execution.getState(
          repair.executionId,
        )
        if (merged) {
          expect(repairExecution.execution.scope).toEqual({
            type: 'from-to',
            from: run.stepId,
            to: run.stepId,
          })
          expect(state.executions.get(repair.executionId).target).toEqual({
            branch: 'main',
            commit: captured,
          })
        }
        expect(repairExecution.delegation).toEqual([
          {
            stepId: run.stepId,
            gate: 'manual',
            approval: false,
            questions: false,
          },
        ])
        await expect(
          c.review.confirmRepair({ previewId: preview.id }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        await until(
          () =>
            state.executions.get(repair.executionId).state.execution.status !==
            'running',
        )
        const revised = await c.review.getResult({
          stepRunId: repair.stepRunId,
        })
        expect(revised.originalResult).toEqual(result.ref)
        expect(revised.gate).toBe('manual')
        expect(revised.approval).toBeNull()
        expect(head()).toBe(captured)
        if (merged)
          expect(
            readFileSync(join(revisedRun.worktree, 'unrelated.txt'), 'utf8'),
          ).toBe('Later target input.\n')
        const [invocation] = state.tools.invocations(revisedRun.id)
        const callId = invocation?.toolCallIds[0]
        if (!callId) throw Error('Missing real repair tool call.')
        expect(await observer.tools.getCall(callId)).toMatchObject({
          executionId: repair.executionId,
          stepId: run.stepId,
          worktree: revisedRun.worktree,
          status: 'completed',
        })
        expect(await observer.review.getResult(result.ref)).toMatchObject({
          ref: reviewed.ref,
          outputs: reviewed.outputs,
          approval: originalApproval,
        })
        expect(revised.review.remaining).toBe(1)
        expect((await c.review.getResult(result.ref)).repairStarted).toBe(true)
        const resolved = await c.tickets.getTicket(ticket.id)
        expect(resolved.status).toBe('resolved')
        expect(resolved.repairRounds).toBe(1)
        expect(
          (await c.tickets.getResolution(ticket.id))?.verification?.outcome,
        ).toBe('passed')
        const q = await c.tickets.getQuestion(
          resolved.openQuestions[0] ?? 'missing',
        )
        await c.review.confirmAll(revised.ref)
        await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
        const target = {
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
        }
        await c.tickets.submitAnswer({ questions: [target], content: 'Accept' })
        await expect(
          c.tickets.submitAnswer({ questions: [target], content: 'Reopen' }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        expect((await c.tickets.getTicket(ticket.id)).status).toBe('done')
        expect((await c.review.getResult(revised.ref)).approval).toBeNull()
        expect(head()).toBe(captured)
        await c.review.approve(revised.ref)
        expect(t.git('show', 'HEAD:report.md').toString()).toContain('Revised')
        if (merged) {
          expect(git('diff', '--name-only', captured, 'main').toString()).toBe(
            'report.md\n',
          )
          expect(git('show', 'main:unrelated.txt').toString()).toBe(
            'Later target input.\n',
          )
          expect(
            (await observer.execution.getState(t.id)).execution.status,
          ).toBe('completed')
        }
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux(
  'one shared answer is applied independently in two real worktrees',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Shared reset decision\n'
    const definition = (artifact: string, dependency = '') => `${header}
gate: manual
model: team/vendor/model
${dependency}
outputs:
  ${artifact}: {paths: [${artifact}.txt]}
tasks:
  - write:
      type: tool
      tool: lint
      with: {name: ${artifact}}
      write: [${artifact}]
pass:
  - {kind: exists, artifact: ${artifact}}
---
`
    const questionText = 'Should the reset polarity be active low?'
    const content = 'Set reset polarity to active low.'
    const obsoleteContent = 'Leave the old scope unchanged.'
    const revisedBytes = 'Reset is active low.\n'
    const classified: string[] = []
    const t = await setup(
      `/bin/sh -c 'if test -f "$1.txt"; then echo "Reset is active low." > "$1.txt"; else echo "Reset unspecified." > "$1.txt"; fi' shell {name}`,
      '    cwd: .\n  check:\n    cmd: /bin/true\n    cwd: .\nexecution:\n  max_parallel_worktrees: 3\n',
      definition('seed'),
      definition('dv', 'inputs: [seed]'),
      '',
      async ({ prompt }) => {
        const { discussion } = JSON.parse(prompt)
        const application = discussion.application
        if (application) {
          if (application.content === obsoleteContent)
            return {
              text: JSON.stringify({
                content: obsoleteContent,
                application: { kind: 'information' },
              }),
              tokens: {},
            }
          classified.push(prompt)
          const artifact = application.outputs[0]
          return {
            text: JSON.stringify({
              content,
              application: {
                kind: 'change',
                artifactId: artifact.artifactId,
                path: artifact.paths[0],
                expectedText: revisedBytes.trim(),
              },
            }),
            tokens: {},
          }
        }
        return {
          text: JSON.stringify({
            content: questionText,
            question: { to: 'User', blocking: false },
          }),
          tokens: {},
        }
      },
    )
    try {
      const { c, observer, git, root, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}\n',
      )
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'lint' },
        content: definition('lint'),
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'lint' },
        content: `${header}steps: [lint]\n---\n`,
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'check' },
        content: `${header}
gate: manual
inputs: [seed]
tasks:
  - check: {type: tool, tool: check, read: [seed]}
---
`,
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'check' },
        content: `${header}steps: [check]\n---\n`,
      })
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: doc.content.replace('\n---\n', '\n  - lint\n  - check\n---\n'),
      })
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const head = () => git('rev-parse', 'main').toString().trim()
      const initial = head()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      const waiting = async (stepId: StepInstanceId) => {
        const find = () =>
          current().runs.find(
            (run) => run.stepId === stepId && run.status === 'waiting',
          )
        await until(() => !!find())
        const run = find()
        if (!run) throw Error('Missing waiting step.')
        return run
      }
      const seed = await waiting('chip.chip')
      const lint = await waiting('lint.lint')
      await c.review.approve(
        (await observer.review.getResult({ stepRunId: seed.id })).ref,
      )
      const dv = await waiting('verify.verify')
      await until(() => state.executions.run(seed.id).status === 'completed')
      const base = head()
      expect(dv.workId).not.toBe(seed.workId)
      expect(dv.workId).not.toBe(lint.workId)
      expect(dv.worktree).not.toBe(lint.worktree)
      expect(lint.revision).toBe(initial)
      expect(dv.revision).not.toBe(lint.revision)
      expect(git('rev-parse', `${dv.revision}^`).toString().trim()).toBe(
        initial,
      )
      expect(base).toBe(dv.revision)
      expect(git('show', `${dv.revision}:seed.txt`).toString()).toBe(
        'Reset unspecified.\n',
      )
      async function question(run: typeof lint, subject: string) {
        const context = {
          stepRunId: run.id,
          workId: run.workId,
          revision: run.revision,
        }
        const ticket = await c.tickets.createFeedback({
          context,
          target: { kind: 'step' },
          intent: 'discuss',
          content: subject,
        })
        await c.tickets.sendMessage({
          ticketId: ticket.id,
          content: 'Ask me for the design decision.',
          mentions: [{ participant: { type: 'step', stepId: run.stepId } }],
        })
        await until(() => state.tickets.get(ticket.id).ticket.needsUserReply)
        const [id] = (await observer.tickets.getTicket(ticket.id)).openQuestions
        if (!id) throw Error('Missing public question.')
        const q = await observer.tickets.getQuestion(id)
        expect(q).toMatchObject({
          context,
          content: questionText,
          status: 'open',
          asker: { type: 'step', stepId: run.stepId },
          recipient: { type: 'user' },
        })
        return {
          ticketId: ticket.id,
          context,
          q,
          target: {
            questionId: id,
            workId: run.workId,
            revision: run.revision,
          },
          read: () => observer.tickets.getQuestion(id),
          messages: () =>
            observer.tickets.listMessages({ ticketId: ticket.id }),
        }
      }
      const a = await question(lint, 'Apply shared reset to Lint.')
      const b = await question(dv, 'Apply shared reset to DV.')
      const closed = await question(dv, 'Old draft scope.')
      const unrelated = await question(
        lint,
        'Separate discussion outside the selected scope.',
      )
      const draft: SubmitAnswerRequest = {
        questions: [a.target, b.target, closed.target],
        content,
      }
      const beforeRuns = await observer.execution.listStepRuns({ executionId })
      await c.tickets.submitAnswer({
        questions: [closed.target],
        content: obsoleteContent,
      })
      await until(
        () =>
          state.tickets.get(closed.ticketId).questions[0]?.answer?.targets[0]
            ?.application === 'not_required',
      )
      const closedQuestion = await closed.read()
      expect(closedQuestion.status).toBe('answered')
      await expect(c.tickets.submitAnswer(draft)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Question or work context changed. Refresh the selection.',
      })
      for (const bad of [
        { ...b.target, workId: lint.workId },
        { ...b.target, revision: lint.revision },
      ])
        await expect(
          c.tickets.submitAnswer({ questions: [a.target, bad], content }),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
        })
      const refreshed = await Promise.all([
        a.read(),
        b.read(),
        closed.read(),
        unrelated.read(),
      ])
      expect(refreshed).toEqual([a.q, b.q, closedQuestion, unrelated.q])
      expect(classified).toEqual([])
      const selected: SubmitAnswerRequest = {
        questions: [a.target, b.target],
        content,
      }
      await expect(
        observer.tickets.submitAnswer(selected),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      const answer = await c.tickets.submitAnswer(selected)
      expect(answer).toMatchObject({
        author: { type: 'user' },
        authorization: null,
        content,
        targets: [
          { ...a.target, application: 'pending' },
          { ...b.target, application: 'pending' },
        ],
      })
      const reply = await c.tickets.sendMessage({
        ticketId: a.ticketId,
        replyTo: a.q.messageId,
        content: 'Historical note, not a replacement answer.',
      })
      expect(reply).toMatchObject({
        ticketId: a.ticketId,
        replyTo: a.q.messageId,
      })
      const expectApplications = async (first: string, second: string) => {
        for (const link of [a, b]) {
          const answered = await link.read()
          expect(answered).toMatchObject({
            context: link.context,
            status: 'answered',
            answer: {
              id: answer.id,
              content,
              targets: [
                { ...a.target, application: first },
                { ...b.target, application: second },
              ],
            },
          })
          if (!answered.answer) throw Error('Missing persisted shared answer.')
          const original = (await link.messages()).items.find(
            ({ id }) => id === link.q.messageId,
          )
          expect(original?.answers).toEqual([answered.answer])
        }
      }
      await until(() =>
        [a, b].every(
          ({ ticketId }) =>
            state.tickets.get(ticketId).applications?.length === 1,
        ),
      )
      expect((await a.messages()).items).toContainEqual(reply)
      expect(await unrelated.read()).toEqual(unrelated.q)
      expect(await closed.read()).toEqual(closedQuestion)
      expect(await observer.execution.listStepRuns({ executionId })).toEqual(
        beforeRuns,
      )
      expect(classified).toHaveLength(2)
      expect(
        classified.map((prompt) => JSON.parse(prompt).discussion.application),
      ).toEqual(
        expect.arrayContaining(
          [a, b].map(({ q }) =>
            expect.objectContaining({
              answerId: answer.id,
              questionId: q.id,
              content,
            }),
          ),
        ),
      )
      await expectApplications('pending', 'pending')
      const revised = []
      for (const [i, link] of [a, b].entries()) {
        await c.tickets.decideFeedback({
          ticketId: link.ticketId,
          context: link.context,
          outcome: 'repair',
          reason: content,
        })
        const preview = await c.review.previewRepair(link.ticketId)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        expect(repair.executionId).toBe(executionId)
        await until(
          () => state.tickets.get(link.ticketId).ticket.repairRounds === 1,
        )
        const run = await observer.execution.getStepRun(repair.stepRunId)
        expect(run.workId).toBe(link.context.workId)
        const result = await observer.review.getResult({ stepRunId: run.id })
        const [output] = result.outputs
        if (!output) throw Error('Missing applied artifact.')
        expect(
          (
            await observer.artifacts.getFileContent({
              ...output,
              path: `${output.artifactId}.txt`,
            })
          ).content,
        ).toBe(revisedBytes)
        expect(await observer.review.getChecks(result.ref)).toMatchObject([
          { status: 'passed' },
        ])
        expect(
          (await observer.tickets.getResolution(link.ticketId))?.verification,
        ).toMatchObject({
          outcome: 'passed',
          context: {
            stepRunId: run.id,
            workId: run.workId,
            revision: result.ref.revision,
          },
        })
        expect(result.approval).toBeNull()
        expect(head()).toBe(base)
        await expectApplications('applied', i === 0 ? 'pending' : 'applied')
        const [id] = (await observer.tickets.getTicket(link.ticketId))
          .openQuestions
        if (!id) throw Error('Missing repair acceptance.')
        const { context } = await observer.tickets.getQuestion(id)
        await c.tickets.submitAnswer({
          questions: [
            {
              questionId: id,
              workId: context.workId,
              revision: context.revision,
            },
          ],
          content: 'Accept',
        })
        expect(
          (await observer.review.getResult(result.ref)).approval,
        ).toBeNull()
        revised.push(result.ref)
      }
      expect((await unrelated.read()).answer).toBeUndefined()
      expect(head()).toBe(base)
      for (const ref of revised)
        expect(await c.review.approve(ref)).toMatchObject({
          actor: 'user',
          result: ref,
        })
      expect(git('show', 'main:lint.txt').toString()).toBe(revisedBytes)
      expect(git('show', 'main:dv.txt').toString()).toBe(revisedBytes)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'blocking Discuss preserves the original table row through verified repair',
  async () => {
    const originalBytes =
      '[{"name":"reset","value":"high"},{"name":"clock","value":"100 MHz"}]\n'
    const revisedBytes = originalBytes.replace('"high"', '"low"')
    const agreement = 'Agreed: only the reset row should change to low.'
    const t = await setup(
      `/bin/sh -c 'if test -f report.json; then sed -i s/high/low/ report.json; else cat table-input.txt > report.json; fi'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Review a reset table
gate: manual
model: team/vendor/model
outputs:
  report:
    paths: [report.json]
    view: {kind: table, rows: '$', id: name, columns: [name, value], review: true}
tasks:
  - verify: {type: tool, tool: lint, write: [report]}
pass:
  - {kind: exists, artifact: report}
---
`,
      false,
      '',
      async () => ({
        text: JSON.stringify({ content: agreement }),
        tokens: { input: 1, output: 1 },
      }),
    )
    try {
      const { c, observer, git, state, root } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}\n',
      )
      writeFileSync(join(root, 'table-input.txt'), originalBytes)
      git('add', 'table-input.txt')
      git('commit', '-qm', 'test: seed table data')
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('Missing table result.')
      const original = await observer.review.getResult({ stepRunId: run.id })
      const [output] = original.outputs
      if (!output) throw Error('Missing table output.')
      const readRows = async (ref: typeof output, stepRunId: string) => {
        const view = await observer.artifacts.getOutputView({
          ...ref,
          stepRunId,
          path: 'report.json',
        })
        if (view.kind !== 'table') throw Error('Missing table view.')
        return view.rows.items
      }
      const rows = await readRows(output, run.id)
      const reset = rows.find(({ id }) => id === 'reset')
      const clock = rows.find(({ id }) => id === 'clock')
      if (!reset || !clock) throw Error('Missing review rows.')
      const raw = async (ref: typeof output) =>
        (
          await observer.artifacts.getFileContent({
            ...ref,
            path: 'report.json',
          })
        ).content
      expect(await raw(output)).toBe(originalBytes)
      await c.review.confirmAll(original.ref)
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const target = {
        kind: 'output',
        artifactId: output.artifactId,
        artifactRevision: output.revision,
        path: 'report.json',
        item: { itemId: reset.id, itemRevision: reset.revision },
      } as const
      const ticket = await c.tickets.createFeedback({
        context,
        target,
        intent: 'discuss',
        blocking: true,
        content: 'Should the reset row be low?',
      })
      const thread = () =>
        observer.tickets.listMessages({ ticketId: ticket.id })
      const [opening] = (await thread()).items
      if (!opening) throw Error('Missing row discussion.')
      const participant = { type: 'step', stepId: run.stepId } as const
      const mention = await c.tickets.sendMessage({
        ticketId: ticket.id,
        replyTo: opening.id,
        content: 'Assess the selected row.',
        mentions: [{ participant }],
      })
      await until(
        () => state.tickets.get(ticket.id).ticket.discussionTurns === 1,
      )
      expect((await thread()).items.at(-1)).toMatchObject({
        ticketId: ticket.id,
        sender: participant,
        replyTo: mention.id,
        content: agreement,
      })
      const history = await observer.tools.listHistory()
      const head = () => git('rev-parse', 'main').toString()
      const base = head()
      await expect(c.review.approve(original.ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await c.tickets.decideFeedback({
        ticketId: ticket.id,
        context,
        outcome: 'repair',
        reason: agreement,
      })
      const preview = await c.review.previewRepair(ticket.id)
      expect(preview).toMatchObject({
        result: original.ref,
        repair: { kind: 'active', executionId },
      })
      expect(await observer.tools.listHistory()).toEqual(history)
      expect(current().runs).toHaveLength(1)
      expect(head()).toBe(base)
      const repair = await c.review.confirmRepair({ previewId: preview.id })
      expect(repair.original).toEqual(original.ref)
      const revisedRun = await observer.execution.getStepRun(repair.stepRunId)
      expect(revisedRun).toMatchObject({
        workId: run.workId,
        worktree: run.worktree,
      })
      expect(revisedRun.id).not.toBe(run.id)
      await until(
        () => state.executions.run(revisedRun.id).status === 'waiting',
      )
      const revised = await observer.review.getResult({
        stepRunId: revisedRun.id,
      })
      const { items: invoked } = await observer.execution.listInvocations({
        stepRunId: revisedRun.id,
      })
      const callId = invoked[0]?.toolCallIds[0]
      if (!callId) throw Error('Missing dispatched row repair.')
      expect(await observer.tools.getCall(callId)).toMatchObject({
        stepId: run.stepId,
        worktree: run.worktree,
        status: 'completed',
      })
      const [newOutput] = revised.outputs
      if (!newOutput) throw Error('Missing repaired table.')
      expect(await raw(newOutput)).toBe(revisedBytes)
      expect(await raw(output)).toBe(originalBytes)
      const changedRows = await readRows(newOutput, revisedRun.id)
      expect(changedRows.find(({ id }) => id === clock.id)).toEqual(clock)
      expect(changedRows.find(({ id }) => id === reset.id)?.revision).not.toBe(
        reset.revision,
      )
      expect(await readRows(output, run.id)).toEqual(rows)
      expect(await observer.review.getChecks(revised.ref)).toMatchObject([
        { status: 'passed' },
      ])
      expect(revised).toMatchObject({
        originalResult: original.ref,
        review: { remaining: 1 },
        approval: null,
      })
      const resolved = await observer.tickets.getTicket(ticket.id)
      expect(resolved).toMatchObject({
        context,
        feedback: { intent: 'discuss', target },
        status: 'resolved',
        repairRounds: 1,
      })
      const resolution = await observer.tickets.getResolution(ticket.id)
      const verified = {
        stepRunId: revisedRun.id,
        workId: run.workId,
        revision: revised.ref.revision,
      }
      expect(resolution).toMatchObject({
        ticketId: ticket.id,
        repair: { artifactId: output.artifactId, assignedTo: run.stepId },
        verification: { context: verified, outcome: 'passed' },
      })
      const [id] = resolved.openQuestions
      if (!id) throw Error('Missing verification acceptance.')
      const q = await observer.tickets.getQuestion(id)
      expect(q).toMatchObject({
        ticketId: ticket.id,
        context: verified,
      })
      await c.review.confirmAll(revised.ref)
      await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const answer = await c.tickets.submitAnswer({
        questions: [
          {
            questionId: q.id,
            workId: q.context.workId,
            revision: q.context.revision,
          },
        ],
        content: 'Accept',
      })
      const transcript = (await thread()).items
      expect(transcript[0]).toEqual(opening)
      expect(transcript.find(({ id }) => id === q.messageId)?.answers).toEqual([
        answer,
      ])
      expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
        status: 'done',
        context,
        feedback: { target },
        repairRounds: 1,
      })
      expect((await observer.review.getResult(revised.ref)).approval).toBeNull()
      expect(head()).toBe(base)
      expect(await c.review.approve(revised.ref)).toMatchObject({
        actor: 'user',
        result: revised.ref,
      })
      expect(git('show', 'main:report.json').toString()).toBe(revisedBytes)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'reopened ticket preserves both repair rounds',
  async () => {
    const t = await reviewFixture(
      `/bin/sh -c 'if test -f report.md; then echo Revised >> report.md; else printf "%s" "${report}" > report.md; fi'`,
    )
    try {
      const { c, state } = t
      const request = feedback(t)
      const ticket = await c.tickets.createFeedback(request)
      await c.tickets.decideFeedback({
        ticketId: ticket.id,
        context: request.context,
        outcome: 'repair',
        reason: 'Extend section.',
      })
      let prior = t.result.ref
      for (const content of ['Reopen', 'Accept']) {
        const preview = await c.review.previewRepair(ticket.id)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        expect(repair.original).toEqual(prior)
        await until(
          () =>
            state.executions.get(repair.executionId).state.execution.status !==
            'running',
        )
        prior = (await c.review.getResult({ stepRunId: repair.stepRunId })).ref
        const resolved = await c.tickets.getTicket(ticket.id)
        const q = await c.tickets.getQuestion(
          resolved.openQuestions[0] ?? 'missing',
        )
        await c.tickets.submitAnswer({
          questions: [
            {
              questionId: q.id,
              workId: q.context.workId,
              revision: q.context.revision,
            },
          ],
          content,
        })
      }
      const thread = state.tickets.get(ticket.id)
      expect(thread.ticket.repairRounds).toBe(2)
      expect(thread.ticket.status).toBe('done')
      expect(thread.resolutions.length).toBeGreaterThanOrEqual(2)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'DV repairs a tool-only producer using the captured default model and a selected mandatory check',
  async () => {
    const producer = `---
schema_version: 1
version: "1.0.0"
description: Generate and validate a report
gate: manual
outputs:
  report:
    paths: [report.md]
tasks:
  - generate:
      type: tool
      tool: lint
      with: {role: generate}
      write: [report]
  - validate:
      type: tool
      tool: lint
      with: {role: validate}
      read: [report]
run:
  - generate
  - validate: {as: verify}
pass:
  - kind: exists
    artifact: report
  - kind: tool
    call: verify
    select: $.exit_code
    operator: eq
    value: 0
---
`
    const dv = `---
schema_version: 1
version: "1.0.0"
description: Verify reset polarity
gate: manual
model: team/vendor/dv
inputs: [report]
outputs:
  summary:
    paths: [summary.md]
tasks:
  - draft:
      type: llm
      output_format: markdown
      read: [report]
      write:
        - summary: {from: response}
pass:
  - kind: exists
    artifact: summary
---
<!-- draft -->
Verify reset polarity.
<!-- /draft -->
`
    const recipient = 'chip.chip'
    const change = 'Add reset polarity.'
    const reason = 'Missing polarity'
    const responses = [
      'Q3_TOOL ' +
        JSON.stringify({
          tool: 'create_ticket',
          recipient,
          title: 'Report mismatch',
          content: 'Investigate missing reset polarity.',
          artifacts: ['report'],
        }),
      JSON.stringify({
        tool: 'propose_repair',
        artifact: 'report',
        recipient,
        reason,
        change,
      }),
      'Q3_TOOL {"tool":"write","path":"report.md","content":"Active low."}',
      '{"tool":"run_task","invocation":"verify"}',
      'Fixed',
      'Verified active low.',
    ]
    const calls: { model: string; prompt: string }[] = []
    const t = await setup(
      `/bin/sh -c 'if test "$1" = generate; then echo initial > report.md; else test -s report.md; fi' shell {role}`,
      '    cwd: .\n',
      producer,
      dv,
      '',
      async ({ connectionId, modelId, prompt }) => {
        const text = responses[calls.length]
        calls.push({ model: `${connectionId}/${modelId}`, prompt })
        if (!text) throw Error('Unexpected model request')
        return {
          text,
          tokens: { input: 20, output: 3 },
          charge: { amount: 1, currency: 'USD' },
        }
      },
    )
    try {
      const { c, state } = t
      const home = join(t.root, 'user')
      mkdirSync(home, { recursive: true })
      const setDefault = (model: string) =>
        writeFileSync(
          join(home, 'config.yaml'),
          `llm:
  model: team/vendor/${model}
  connections:
    team:
      provider: openai
      models:
        vendor/dv: {}
        vendor/repair: {}
        vendor/later: {}
`,
        )
      setDefault('repair')
      await t.trust()
      const id = await t.start()
      const current = () => state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      const first = current().runs.find((run) => run.stepId === recipient)
      if (!first) throw Error('Missing producer')
      expect(calls).toHaveLength(0)
      setDefault('later')
      await c.review.approve(state.results.get(first.id).result.ref)
      const issue = () => state.tickets.all()[0]?.ticket
      await until(() => !!issue()?.proposal || !!issue()?.escalation)
      const ticket = issue()
      if (!ticket?.proposal) throw Error('Missing repair proposal')
      const reporter = state.executions.run(ticket.context.stepRunId)
      expect(reporter.workId).toBe(first.workId)
      expect(reporter.worktree).toBe(first.worktree)
      await until(() => state.executions.run(reporter.id).status === 'waiting')
      const preview = await c.review.previewRepair(ticket.id)
      const { stepRunId } = await c.review.confirmRepair({
        previewId: preview.id,
      })
      await until(() => issue()?.status === 'done' || !!issue()?.escalation)
      expect(issue()?.status).toBe('done')
      expect(state.executions.run(stepRunId)).toMatchObject({
        stepId: recipient,
        workId: reporter.workId,
        worktree: reporter.worktree,
      })
      expect(calls).toHaveLength(responses.length)
      for (const call of calls.slice(2, 5)) {
        expect(call.model).toBe('team/vendor/repair')
        expect(JSON.parse(call.prompt)).toMatchObject({
          kind: 'ticket',
          step: recipient,
          work_id: reporter.workId,
          assignment: {
            ticket_id: ticket.id,
            step_run_id: stepRunId,
            change,
            reason,
          },
        })
      }
      const invocations = state.tools.invocations(stepRunId)
      expect(invocations.map((i) => i.type)).toEqual(['llm', 'tool', 'llm'])
      const selected = invocations[1]
      expect(selected).toMatchObject({
        taskId: 'validate',
        declarationId: 'verify',
        status: 'completed',
      })
      expect(selected?.toolCallIds).toHaveLength(1)
      const repaired = await c.review.getResult({ stepRunId })
      expect(await c.review.getChecks(repaired.ref)).toMatchObject([
        { status: 'passed' },
        {
          status: 'passed',
          evidence: [{ kind: 'tool_call', id: selected?.toolCallIds[0] }],
        },
      ])
      expect(await Bun.file(join(reporter.worktree, 'report.md')).text()).toBe(
        'Active low.',
      )
      expect(
        (await c.tickets.getResolution(ticket.id))?.verification?.outcome,
      ).toBe('passed')
      expect(current().runs).toHaveLength(3)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'only a live trusted tool invocation can report a recorded shared input',
  async () => {
    const t = await setup(
      `/bin/sh -c 'if test "$1" = read; then echo Q3_TOOL create_ticket; touch ready; while test ! -f release; do sleep 0.1; done; else echo initial > report.md; fi' shell {role}`,
      '    cwd: .\n',
      reviewedStep
        .replace('    view: {kind: sections, review: true}', '')
        .replace('      write:', '      with: {role: write}\n      write:'),
      true,
      '      with: {role: read}\n',
    )
    try {
      const { c, state } = t
      await t.trust()
      const id = await t.start()
      const current = () => state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      const producer = current().runs[0]
      if (!producer) throw Error('Missing producer')
      await c.review.approve(state.results.get(producer.id).result.ref)
      const reader = current().runs[0]
      if (!reader) throw Error('Missing reader')
      await until(() => existsSync(join(reader.worktree, 'ready')))
      const invocation = state.tools.invocations(reader.id)[0]
      if (!invocation) throw Error('Missing tool invocation')
      const report = {
        recipient: producer.stepId,
        title: 'Reset polarity',
        content: 'Review polarity.',
        artifacts: ['report'],
        blocking: true,
      }
      try {
        expect(() =>
          reportToolTicket(state, reader, invocation.id, {
            ...report,
            artifacts: ['unknown'],
          }),
        ).toThrow()
        expect(state.tickets.all()).toHaveLength(0)
        const question = reportToolTicket(state, reader, invocation.id, report)
        const ticket = await c.tickets.getTicket(question.ticketId)
        expect(ticket.context).toEqual({
          stepRunId: reader.id,
          workId: reader.workId,
          revision: reader.revision,
        })
        expect(ticket.evidence).toContainEqual({
          kind: 'artifact',
          id: 'report',
          revision: current().inputs?.[reader.id]?.report,
        })
        expect(ticket.evidence).toContainEqual({
          kind: 'step_ticket',
          id: invocation.id,
          revision: reader.revision,
        })
      } finally {
        writeFileSync(join(reader.worktree, 'release'), '')
      }
      await until(
        () => state.tools.invocation(invocation.id).status === 'completed',
      )
      expect(() =>
        reportToolTicket(state, reader, invocation.id, report),
      ).toThrow()
      await until(() => state.executions.run(reader.id).status === 'waiting')
      const result = state.results.get(reader.id).result
      expect(result.blockingTickets).toEqual(
        state.tickets.all().map((row) => row.ticket.id),
      )
      expect(result.canApprove).toBe(false)
      expect(state.tickets.all()).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const extension of [false, true])
  linux(
    `handback dispatch verifies the repair with a ${extension ? 'custom' : 'built-in'} check without bypassing gates`,
    async () => {
      const t = await setup(
        "/bin/sh -c 'if test ! -f report.md; then echo initial > report.md; elif test ! -f checked; then touch checked; elif grep -q initial report.md; then echo repaired > report.md; else grep repaired report.md; fi'",
        convergenceTool,
        reviewedStep.replace('    view: {kind: sections, review: true}', ''),
        true,
        extension
          ? 'pass:\n  - {kind: extension, check: verify}\n'
          : 'pass:\n  - {kind: tool, call: read, select: $.exit_code, operator: eq, value: 0}\n',
      )
      try {
        const { c, state } = t
        await defineConvergence(t)
        if (extension) {
          writeFileSync(
            join(t.root, '.q3studio', 'steps', 'verify', 'addons.ts'),
            `
export default {checks:{async verify(ctx){
  const call=await ctx.tool('read')
  if(!call||call.exitCode!==0)return {passed:false,reason:'Missing read'}
  return {passed:true}
}}}`,
          )
          for (let i = 0; i < 3; i++) {
            const item = (await c.tools.check()).find(
              (x) => x.status === 'untrusted',
            )
            if (!item) break
            await c.workspace.trustExternalSource(item.source, item.revision)
          }
        } else await trustConvergence(t)
        const id = await t.start()
        const current = () => state.executions.get(id)
        await approveConvergence(t, id)
        await until(() => current().state.execution.status !== 'running')
        const first = current().runs.find((run) => run.stepId === 'chip.chip')
        if (!first) throw Error('Missing producer')
        await c.review.approve(state.results.get(first.id).result.ref)
        await until(() => current().state.execution.status !== 'running')
        const second = current().runs[0]
        if (second?.status !== 'waiting')
          throw Error(JSON.stringify(current().state))
        expect(second.workId).not.toBe(first.workId)
        const ticketId = crypto.randomUUID()
        const context = {
          stepRunId: second.id,
          workId: second.workId,
          revision: second.revision,
        }
        const now = new Date().toISOString()
        state.tickets.put({
          ticket: {
            id: ticketId,
            title: 'Check report',
            status: 'in-progress',
            requester: { type: 'step', stepId: second.stepId },
            recipient: { type: 'step', stepId: first.stepId },
            blocking: true,
            needsUserReply: false,
            createdAt: now,
            updatedAt: now,
            flow,
            executionId: id,
            context,
            description: 'Fix report',
            evidence: [],
            openQuestions: [],
            queuedAt: null,
            discussionTurns: 0,
            repairRounds: 0,
            escalation: null,
          },
          messages: [],
          questions: [],
          resolutions: [
            {
              ticketId,
              answerIds: [],
              summary: 'Repair report',
              evidence: [],
              repair: {
                artifactId: 'report',
                assignedTo: first.stepId,
                context,
                handback: true,
              },
              verification: null,
            },
          ],
        })
        const preview = await c.review.previewRepair(ticketId)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        await until(() => current().state.execution.status !== 'running')
        const verifier = current().repairs?.[repair.stepRunId]?.verifier
        if (!verifier) throw Error(JSON.stringify(current().state))
        expect(state.executions.run(verifier).workId).toBe(second.workId)
        expect(state.executions.run(verifier).stepId).toBe(second.stepId)
        expect((await c.tickets.getTicket(ticketId)).status).toBe('done')
        const resolution = await c.tickets.getResolution(ticketId)
        expect(resolution?.verification?.outcome).toBe('passed')
        expect(resolution?.verification?.context.stepRunId).toBe(verifier)
        expect(state.results.get(verifier).result.approval).toBeNull()
        expect(await Bun.file(join(t.root, 'report.md')).text()).toBe(
          'initial\n',
        )
        await expect(
          c.review.approve(state.results.get(verifier).result.ref),
        ).rejects.toMatchObject({ code: 'BLOCKED' })
        await c.review.approve(state.results.get(repair.stepRunId).result.ref)
        expect(await Bun.file(join(t.root, 'report.md')).text()).toBe(
          'repaired\n',
        )
        await c.review.approve(state.results.get(verifier).result.ref)
        expect(current().state.execution.status).toBe('completed')
      } finally {
        await t.close()
      }
    },
    45000,
  )

for (const choice of ['stop', 'keep_running'] as const)
  linux(
    `downstream repair ${choice} never merges stale input`,
    async () => {
      const controlStep = 'control.control'
      const t = await setup(
        `/bin/sh -c 'case "$1" in read) cat report.md > partial; printf "captured input\\n"; touch ready; while test ! -f release; do sleep 0.05; done; cat report.md ;; *) if test -f report.md; then touch repair-ready; while test ! -f repair-release; do sleep 0.05; done; fi; echo content >> report.md ;; esac' shell {role}`,
        `${convergenceTool}  control:
    cmd: "/bin/sh -c 'echo started; touch control-ready; while test ! -f control-release; do sleep 0.05; done; echo independent > control.txt; echo finished'"
    cwd: .
execution:
  max_parallel_worktrees: 3
`,
        reviewedStep
          .replace('    view: {kind: sections, review: true}', '')
          .replace('      write:', '      with: {role: write}\n      write:'),
        true,
        '      with: {role: read}\n',
      )
      try {
        const { c, state } = t
        await defineConvergence(t)
        const header =
          '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Independent progress during repair\n'
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'control' },
          content: `${header}gate: manual
outputs: {control: {paths: [control.txt]}}
tasks:
  - run: {type: tool, tool: control, write: [control]}
---
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'control' },
          content: `${header}steps: [control]\n---\n`,
        })
        const flowKey = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(flowKey)
        await c.workflow.saveDefinition({
          key: flowKey,
          revision: doc.revision,
          content: doc.content.replace('\n---\n', '\n  - control\n---\n'),
        })
        await trustConvergence(t)
        const id = await t.start()
        const current = () => state.executions.get(id)
        await approveConvergence(t, id)
        await until(
          () => current().state.steps['chip.chip']?.status === 'waiting',
        )
        const run = current().runs.find((row) => row.stepId === 'chip.chip')
        if (!run) throw Error('Missing producer')
        const result = state.results.get(run.id).result
        await c.review.approve(result.ref)
        const published = t.git('rev-parse', 'main').toString().trim()
        const reader = current().runs.find(
          (row) => row.stepId === 'verify.verify',
        )
        const control = current().runs.find((row) => row.stepId === controlStep)
        if (!reader || !control) throw Error('Missing consumer or control.')
        expect(new Set([run.workId, reader.workId, control.workId]).size).toBe(
          3,
        )
        await until(() => existsSync(join(reader.worktree, 'ready')))
        await until(() => existsSync(join(control.worktree, 'control-ready')))
        const [checkpoint] = state.tools.invocations(reader.id)
        const readId = checkpoint?.toolCallIds[0]
        const [independent] = state.tools.invocations(control.id)
        const controlId = independent?.toolCallIds[0]
        if (!readId || !controlId) throw Error('Missing active invocation.')
        const before = await c.tools.getCall(readId)
        const originalFingerprint = result.outputs[0]?.revision
        if (!originalFingerprint) throw Error('Missing original fingerprint.')
        expect(before.inputRevisions).toEqual({ report: originalFingerprint })
        expect(await c.tools.getCall(controlId)).toMatchObject({
          status: 'running',
          worktree: control.worktree,
        })
        const context = {
          stepRunId: run.id,
          workId: run.workId,
          revision: run.revision,
        }
        const ticket = await c.tickets.createFeedback({
          context,
          target: { kind: 'step' },
          intent: 'request_changes',
          content: 'Extend the report.',
        })
        await c.tickets.decideFeedback({
          ticketId: ticket.id,
          context,
          outcome: 'repair',
          reason: 'Extend report.',
        })
        const preview = await c.review.previewRepair(ticket.id)
        expect(preview.affectedRuns.map((r) => r.stepRunId)).toEqual([
          reader.id,
        ])
        await expect(
          c.review.confirmRepair({ previewId: preview.id }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
        const repair = await c.review.confirmRepair({
          previewId: (await c.review.previewRepair(ticket.id)).id,
          affectedRuns: choice,
        })
        expect(repair.executionId).toBe(id)
        const revisedRun = await c.execution.getStepRun(repair.stepRunId)
        expect(revisedRun.revision).toBe(published)
        expect(revisedRun.workId).not.toBe(run.workId)
        await until(() => existsSync(join(revisedRun.worktree, 'repair-ready')))
        expect(t.git('rev-parse', 'main').toString().trim()).toBe(published)
        if (choice === 'stop') {
          expect(await c.execution.getStepRun(reader.id)).toMatchObject({
            status: 'paused',
            revision: reader.revision,
            worktree: reader.worktree,
          })
          expect(await c.tools.getCall(readId)).toMatchObject({
            status: 'interrupted',
            inputRevisions: before.inputRevisions,
          })
          expect(state.tools.invocations(reader.id)[0]).toMatchObject({
            id: checkpoint.id,
            toolCallIds: [readId],
          })
          expect((await c.tools.readLog(readId)).text).toBe('captured input\n')
          expect(readFileSync(join(reader.worktree, 'partial'), 'utf8')).toBe(
            'content\n',
          )
        } else {
          expect((await c.tools.getCall(readId)).status).toBe('running')
        }
        // Release the same independent invocation only after confirmation,
        // with repair still writing and no revised result or branch movement.
        writeFileSync(join(control.worktree, 'control-release'), '')
        await until(
          () => current().state.steps[controlStep]?.status === 'waiting',
        )
        expect(current().state.steps[controlStep]?.currentRunId).toBe(
          control.id,
        )
        expect(state.tools.invocations(control.id)).toMatchObject([
          { id: independent.id, toolCallIds: [controlId] },
        ])
        expect(await c.tools.getCall(controlId)).toMatchObject({
          status: 'completed',
        })
        expect((await c.tools.readLog(controlId)).text).toBe(
          'started\nfinished\n',
        )
        expect(
          readFileSync(join(control.worktree, 'control.txt'), 'utf8'),
        ).toBe('independent\n')
        expect(state.executions.run(repair.stepRunId).status).toBe('running')
        expect(t.git('rev-parse', 'main').toString().trim()).toBe(published)
        expect(existsSync(join(t.root, 'control.txt'))).toBe(false)
        writeFileSync(join(revisedRun.worktree, 'repair-release'), '')
        await until(
          () => state.executions.run(repair.stepRunId).status === 'waiting',
        )
        if (choice === 'keep_running') {
          const liveContext = {
            stepRunId: reader.id,
            workId: reader.workId,
            revision: reader.revision,
          }
          const live = await c.tickets.createFeedback({
            context: liveContext,
            target: { kind: 'step' },
            intent: 'request_changes',
            content: 'Check the running task.',
          })
          writeFileSync(join(reader.worktree, 'release'), '')
          await until(
            () => state.executions.run(reader.id).status === 'waiting',
          )
          expect(state.results.get(reader.id).result.blockingTickets).toContain(
            live.id,
          )
          expect((await c.tools.getCall(readId)).inputRevisions).toEqual(
            before.inputRevisions,
          )
          expect((await c.tools.readLog(readId)).text).toBe(
            'captured input\ncontent\n',
          )
          await c.tickets.decideFeedback({
            ticketId: live.id,
            context: liveContext,
            outcome: 'no_change',
            reason: 'Input reviewed.',
          })
          expect(state.results.get(reader.id).result.blockingTickets).toEqual(
            [],
          )
          await expect(
            c.review.approve(state.results.get(reader.id).result.ref),
          ).rejects.toMatchObject({ code: 'BLOCKED' })
        }
        const resolved = await c.tickets.getTicket(ticket.id)
        const q = await c.tickets.getQuestion(
          resolved.openQuestions[0] ?? 'missing',
        )
        await c.tickets.submitAnswer({
          questions: [
            {
              questionId: q.id,
              workId: q.context.workId,
              revision: q.context.revision,
            },
          ],
          content: 'Accept',
        })
        const revised = state.results.get(repair.stepRunId).result
        expect(revised).toMatchObject({
          originalResult: result.ref,
          gate: 'manual',
          approval: null,
        })
        await c.review.approve(revised.ref)
        expect(t.git('ls-tree', 'main', '--', 'control.txt').toString()).toBe(
          '',
        )
        if (choice === 'keep_running') {
          await expect(
            c.review.approve(state.results.get(reader.id).result.ref),
          ).rejects.toMatchObject({ code: 'CONFLICT' })
          expect(state.executions.run(reader.id).freshness).toBe('stale')
        }
        const replacement = current().runs[0]
        if (!replacement) throw Error('Missing replacement')
        expect(replacement.id).not.toBe(reader.id)
        await until(() => existsSync(join(replacement.worktree, 'ready')))
        writeFileSync(join(replacement.worktree, 'release'), '')
        await until(
          () => state.executions.run(replacement.id).status === 'waiting',
        )
        const replacementCall = state.tools.invocations(replacement.id)[0]
          ?.toolCallIds[0]
        if (!replacementCall) throw Error('Missing replacement call.')
        const revisedFingerprint = revised.outputs[0]?.revision
        if (!revisedFingerprint) throw Error('Missing revised fingerprint.')
        expect(revisedFingerprint).not.toBe(originalFingerprint)
        expect((await c.tools.getCall(replacementCall)).inputRevisions).toEqual(
          { report: revisedFingerprint },
        )
        expect((await c.tools.readLog(replacementCall)).text).toBe(
          'captured input\ncontent\ncontent\n',
        )
        expect(state.executions.run(reader.id).revision).toBe(reader.revision)
        await c.review.approve(state.results.get(replacement.id).result.ref)
        expect(t.git('ls-tree', 'main', '--', 'control.txt').toString()).toBe(
          '',
        )
        expect(
          (await c.review.getResult({ stepRunId: control.id })).approval,
        ).toBeNull()
        const beforeControl = t.git('rev-parse', 'main').toString().trim()
        await c.review.approve(state.results.get(control.id).result.ref)
        expect(t.git('show', 'main:control.txt').toString()).toBe(
          'independent\n',
        )
        expect(
          t.git('diff', '--name-only', beforeControl, 'main').toString(),
        ).toBe('control.txt\n')
        expect(current().state.execution.status).toBe('completed')
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux.each(['stop', 'keep_running', 'unchanged repair'] as const)(
  'feedback repairs an accepted local prefix before rerunning its goal (%s)',
  async (mode) => {
    const unchanged = mode === 'unchanged repair'
    const choice = mode === 'stop' ? 'stop' : 'keep_running'
    const t = await setup(
      `/bin/sh -c 'case "$1" in read) touch ready; while test ! -f release; do sleep 0.05; done; cat report.md > proof.txt ;; *) test -f no-change || echo content >> report.md ;; esac' sh {role}`,
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      reviewedStep
        .replace('    view: {kind: sections, review: true}', '')
        .replace('      write:', '      with: {role: write}\n      write:'),
      `---
schema_version: 1
version: "1.0.0"
description: Verify the report
gate: manual
inputs: [report]
outputs:
  proof: {paths: [proof.txt]}
tasks:
  - read: {type: tool, tool: lint, with: {role: read}, read: [report], write: [proof]}
---
`,
    )
    try {
      const { root, git, c, state } = t
      await t.trust()
      const id = await t.start()
      const current = () => state.executions.get(id)
      const run = (stepId: string) =>
        current().runs.find((r) => r.stepId === stepId)
      await until(() => run('chip.chip')?.status === 'waiting')
      const first = run('chip.chip')
      if (!first) throw Error('Missing producer.')
      const original = state.results.get(first.id).result.ref
      const approval = await c.review.approve(original)
      const base = git('rev-parse', 'main').toString().trim()
      const path = join(first.worktree, 'ready')
      await until(() => existsSync(path))
      const reader = run('verify.verify')
      if (!reader) throw Error('Missing running goal.')
      expect(reader.workId).toBe(first.workId)
      expect(reader.worktree).toBe(first.worktree)
      if (unchanged) writeFileSync(join(first.worktree, 'no-change'), '')
      writeFileSync(join(first.worktree, 'draft.txt'), 'keep this draft')
      git('-C', first.worktree, 'add', 'draft.txt')
      writeFileSync(
        join(first.worktree, 'draft.txt'),
        'different unpublished bytes',
      )
      const context = {
        stepRunId: first.id,
        workId: first.workId,
        revision: first.revision,
      }
      const ticket = await c.tickets.createFeedback({
        context,
        target: { kind: 'step' },
        intent: 'request_changes',
        content: 'Extend the report.',
      })
      await c.tickets.decideFeedback({
        ticketId: ticket.id,
        context,
        outcome: 'repair',
        reason: 'Extend the report.',
      })
      const preview = await c.review.previewRepair(ticket.id)
      expect(preview.affectedRuns.map((r) => r.stepRunId)).toEqual([reader.id])
      const repair = await c.review.confirmRepair({
        previewId: preview.id,
        affectedRuns: choice,
      })
      const reserved = state.executions.run(repair.stepRunId)
      expect(reserved.workId).toBe(first.workId)
      expect(reserved.revision).toBe(reader.revision)
      if (choice === 'keep_running') {
        expect(reserved.status).toBe('pending')
        expect(state.executions.run(reader.id).status).toBe('running')
        expect(readFileSync(join(first.worktree, 'report.md'), 'utf8')).toBe(
          'content\n',
        )
        if (!unchanged) {
          // A staged draft on the repair's own output must not be consumed
          // even when working bytes still match the reviewed result.
          const output = join(first.worktree, 'report.md')
          writeFileSync(output, 'staged repair draft\n')
          git('-C', first.worktree, 'add', 'report.md')
          writeFileSync(output, 'content\n')
          writeFileSync(join(first.worktree, 'release'), '')
          await until(
            () => state.executions.run(reserved.id).status === 'blocked',
          )
          expect(current().state.steps[reserved.stepId]?.reason).toContain(
            'Preserve local changes to report.md',
          )
          expect(
            git('-C', first.worktree, 'show', ':report.md').toString(),
          ).toBe('staged repair draft\n')
          expect(readFileSync(output, 'utf8')).toBe('content\n')
          expect(state.tools.invocations(reserved.id)).toEqual([])
          git('-C', first.worktree, 'restore', '--staged', '--', 'report.md')
          await c.execution.pause(id)
          await c.execution.resume(id)
        } else writeFileSync(join(first.worktree, 'release'), '')
      } else expect(state.executions.run(reader.id).status).toBe('paused')
      await until(() => state.executions.run(reserved.id).status === 'waiting')
      const revised = state.results.get(reserved.id).result
      expect(revised.originalResult).toEqual(original)
      expect(state.results.get(first.id).result.approval).toEqual(approval)
      expect(git('rev-parse', 'main').toString().trim()).toBe(base)
      const oldResult =
        choice === 'keep_running'
          ? state.results.get(reader.id).result
          : undefined
      if (oldResult)
        await expect(c.review.approve(oldResult.ref)).rejects.toMatchObject({
          code: unchanged ? 'BLOCKED' : 'CONFLICT',
        })
      const resolved = await c.tickets.getTicket(ticket.id)
      const q = await c.tickets.getQuestion(
        resolved.openQuestions[0] ?? 'missing',
      )
      await c.tickets.submitAnswer({
        questions: [
          {
            questionId: q.id,
            workId: q.context.workId,
            revision: q.context.revision,
          },
        ],
        content: 'Accept',
      })
      writeFileSync(join(first.worktree, 'release'), '')
      if (unchanged) {
        await c.review.approve(revised.ref)
        expect(current().state.steps[reader.stepId]?.currentRunId).toBe(
          reader.id,
        )
        expect(state.results.get(reader.id).result.approval).toBeNull()
        expect(state.executions.run(reader.id).status).toBe('waiting')
        expect(current().workChains?.[first.workId]?.head).toBe(reader.revision)
      } else if (choice === 'stop') {
        // Interrupt the SQLite half of repair acceptance; the local Git
        // checkpoint must survive without releasing the goal or target.
        const database = new Database(
          join(root, '.q3studio', 'state', 'project.sqlite'),
        )
        try {
          database.run(`CREATE TRIGGER hold_feedback_acceptance BEFORE DELETE ON integration_intent
            WHEN json_extract(OLD.record, '$.work.phase') = 'accept'
            BEGIN SELECT RAISE(FAIL, 'interrupt feedback acceptance'); END`)
          await expect(c.review.approve(revised.ref)).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          })
          expect(state.integration.pending()?.ref).toEqual(revised.ref)
          expect(git('rev-parse', 'main').toString().trim()).toBe(base)
        } finally {
          database.run('DROP TRIGGER IF EXISTS hold_feedback_acceptance')
          database.close()
        }
        const reopened = ProjectState.open(root)
        try {
          expect(recoverIntegration(root, reopened)).toBe(true)
          expect(reopened.integration.pending()).toBeNull()
        } finally {
          reopened.close()
        }
        // Recovered acceptance leaves the replacement eligible on resume.
        await c.execution.pause(id)
        await c.execution.resume(id)
      } else {
        writeFileSync(
          join(first.worktree, 'proof.txt'),
          'keep edited goal output',
        )
        await c.review.approve(revised.ref)
        await until(() => run('verify.verify')?.status === 'blocked')
        expect(current().state.steps['verify.verify']?.reason).toContain(
          'Preserve local changes to proof.txt',
        )
        expect(readFileSync(join(first.worktree, 'proof.txt'), 'utf8')).toBe(
          'keep edited goal output',
        )
        expect(git('rev-parse', 'main').toString().trim()).toBe(base)
        writeFileSync(join(first.worktree, 'proof.txt'), 'content\n')
        await c.execution.pause(id)
        await c.execution.resume(id)
      }
      expect(git('rev-parse', 'main').toString().trim()).toBe(base)
      await until(
        () =>
          (run('verify.verify')?.id === reader.id) === unchanged &&
          run('verify.verify')?.status === 'waiting',
      )
      const fresh = run('verify.verify')
      if (!fresh) throw Error('Missing fresh goal.')
      expect(fresh.workId).toBe(first.workId)
      if (!unchanged) {
        expect(fresh.revision).not.toBe(reader.revision)
        expect(state.executions.run(reader.id).freshness).toBe('stale')
      }
      if (oldResult && !unchanged)
        await expect(c.review.approve(oldResult.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
        })
      await c.review.approve(state.results.get(fresh.id).result.ref)
      if (current().state.execution.status !== 'completed')
        throw Error(
          current().state.steps[fresh.stepId]?.reason ?? 'Not published',
        )
      expect(current().state.execution.status).toBe('completed')
      expect(
        current().workChains?.[first.workId]?.entries.map(
          ({ ref }) => ref.stepRunId,
        ),
      ).toEqual([first.id, reserved.id, fresh.id])
      expect(
        git('rev-list', '--count', `${base}..main`).toString().trim(),
      ).toBe(unchanged ? '2' : '3')
      expect(git('show', 'main:proof.txt').toString()).toBe(
        unchanged ? 'content\n' : 'content\ncontent\n',
      )
      expect(readFileSync(join(first.worktree, 'draft.txt'), 'utf8')).toBe(
        'different unpublished bytes',
      )
      expect(git('-C', first.worktree, 'show', ':draft.txt').toString()).toBe(
        'keep this draft',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a step evaluates lint findings and publishes a waiver file for a downstream tool',
  async () => {
    const t = await setup(
      "/bin/sh -c 'echo UNUSED_INPUT:debug > lint.txt'",
      `    cwd: .
  verify:
    cwd: .
    cmd: /bin/grep -Fx "waive UNUSED_INPUT debug" lint_waiver.tcl
`,
      `---
schema_version: 1
version: "1.0.0"
description: Evaluate lint findings
runner: extension
gate: manual
outputs:
  report:
    paths: [lint.txt]
  exceptions:
    paths: [lint_waiver.tcl]
tasks:
  - check:
      type: tool
      tool: lint
      write: [report]
pass:
  - kind: exists
    artifact: exceptions
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: Verify approved lint exceptions
gate: manual
inputs: [exceptions]
tasks:
  - verify:
      type: tool
      tool: verify
      read: [exceptions]
---
`,
    )
    try {
      writeFileSync(
        join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
        `
export default {async runner(ctx) {
  await ctx.task('check')
  const finding = await ctx.artifacts.text('report')
  if (finding.trim() === 'UNUSED_INPUT:debug') {
    await ctx.artifacts.write('exceptions','lint_waiver.tcl','waive UNUSED_INPUT debug')
  }
}}`,
      )
      for (let i = 0; i < 3; i++) {
        const item = (await t.c.tools.check()).find(
          (x) => x.status === 'untrusted',
        )
        if (!item) break
        await t.c.workspace.trustExternalSource(item.source, item.revision)
      }
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      const run = current().runs[0]
      if (run?.status !== 'waiting')
        throw Error(JSON.stringify(current().state.steps))
      const { result } = t.state.results.get(run.id)
      expect(result.outputs.map((o) => o.artifactId).sort()).toEqual([
        'exceptions',
        'report',
      ])
      expect(t.state.tickets.all()).toHaveLength(0)
      const path = join(t.root, 'lint_waiver.tcl')
      expect(existsSync(path)).toBe(false)
      expect(current().runs).toHaveLength(1)
      await t.c.review.approve(result.ref)
      await until(() => current().state.execution.status !== 'running')
      const consumer = current().runs.find((r) => r.stepId === 'verify.verify')
      if (consumer?.status !== 'waiting')
        throw Error(JSON.stringify(current().state.steps))
      expect(consumer.revision).not.toBe(
        t.git('rev-parse', 'HEAD').toString().trim(),
      )
      expect(consumer.workId).toBe(run.workId)
      expect(existsSync(path)).toBe(false)
      const callId = t.state.tools.invocations(consumer.id)[0]?.toolCallIds[0]
      if (!callId) throw Error('Missing downstream tool call')
      expect(await t.c.tools.getCall(callId)).toMatchObject({
        tool: 'verify',
        status: 'completed',
        exitCode: 0,
      })
      await t.c.review.approve(t.state.results.get(consumer.id).result.ref)
      expect(current().state.execution.status).toBe('completed')
      expect(await Bun.file(path).text()).toBe('waive UNUSED_INPUT debug')
      expect((await Bun.file(join(t.root, 'lint.txt')).text()).trim()).toBe(
        'UNUSED_INPUT:debug',
      )
    } finally {
      await t.close()
    }
  },
  20000,
)

linux(
  'trust follows the resolved Python script revision in the actual cwd',
  async () => {
    const t = await setup(
      '/usr/bin/python3 -u {entry}',
      '    cwd: scripts\n',
      `---
schema_version: 1
version: "1.0.0"
description: Test
tasks:
  - verify:
      type: tool
      tool: lint
      with: {entry: "check script.py"}
---
`,
    )
    try {
      mkdirSync(join(t.root, 'scripts'))
      const name = join('scripts', 'check script.py')
      writeFileSync(join(t.root, name), 'print("initial")')
      t.git('add', name)
      t.git('commit', '-qm', 'script')
      await t.trust()
      expect((await t.c.tools.check())[0]?.status).toBe('pending_worktree')
      const id = await t.start()
      const latest = () => t.state.executions.get(id)
      await until(() => latest().state.execution.status === 'blocked')
      const run = latest().runs[0]
      if (!run) throw Error('Expected blocked run.')
      const [before] = await t.c.tools.check()
      if (before?.status !== 'untrusted') throw Error(JSON.stringify(before))
      expect(before.source).toBe('worktree-script:scripts/check script.py')
      writeFileSync(join(run.worktree, name), 'print("updated")')
      await expect(
        t.c.workspace.trustExternalSource(before.source, before.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(t.state.tools.calls()).toHaveLength(0)
      await t.trust()
      await until(() => latest().state.execution.status === 'waiting')
      const [call] = t.state.tools.calls()
      if (!call) throw Error('Missing Python call.')
      expect(call.status).toBe('completed')
      expect((await t.c.tools.readLog(call.id)).text).toBe('updated\n')
      expect(latest().runs[0]?.id).toBe(run.id)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'absolute shell scripts are checked without execution and stale revocations fail',
  async () => {
    const t = await setup('/bin/true')
    try {
      const script = join(t.root, 'entry.sh')
      const marker = join(t.root, 'ran')
      const config = join(t.root, '.q3studio', 'config.yaml')
      writeFileSync(config, `tools:\n  lint:\n    cmd: /bin/bash ${script}\n`)
      writeFileSync(script, `touch "${marker}"`)
      await t.trust()
      const [check] = await t.c.tools.check()
      if (check?.status !== 'untrusted') throw Error(JSON.stringify(check))
      expect(check.source).toBe(`script:${script}`)
      await t.trust()
      expect((await t.c.tools.check())[0]?.status).toBe('ready')
      expect(existsSync(marker)).toBe(false)
      await t.c.workspace.denyExternalSource(check.source, check.revision)
      expect((await t.c.tools.check())[0]?.status).toBe('untrusted')
      await t.trust()
      writeFileSync(script, 'echo changed')
      await expect(
        t.c.workspace.denyExternalSource(check.source, check.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const id = await t.start()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'blocked',
      )
      expect(t.state.tools.calls()).toHaveLength(0)
      await t.trust()
      await until(
        () => t.state.executions.get(id).state.execution.status === 'waiting',
      )
      const [call] = t.state.tools.calls()
      if (!call) throw Error('Missing Bash call.')
      expect((await t.c.tools.readLog(call.id)).text).toBe('changed\n')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'an extension resolves the Bun script at dispatch and resumes after trust',
  async () => {
    const t = await setup(
      `${process.execPath} run {entry}`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Dynamic script
runner: extension
tasks:
  - verify:
      type: tool
      tool: lint
---
`,
    )
    try {
      writeFileSync(join(t.root, 'entry.ts'), 'console.log("checked")')
      t.git('add', 'entry.ts')
      t.git('commit', '-qm', 'script')
      writeFileSync(
        join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
        `
import {defineAddon} from '@q3studio/sdk'
export default defineAddon({
  async runner(ctx){await ctx.task('verify',{with:{entry:'entry.ts'}})}
})`,
      )
      for (let i = 0; i < 4; i++) {
        const check = (await t.c.tools.check()).find(
          (c) => c.status === 'untrusted',
        )
        if (!check) break
        await t.c.workspace.trustExternalSource(check.source, check.revision)
      }
      const id = await t.start()
      const latest = () => t.state.executions.get(id)
      await until(() => latest().state.execution.status !== 'running')
      expect(t.state.tools.calls()).toHaveLength(0)
      const item = (await t.c.tools.check()).find(
        (c) => c.status === 'untrusted',
      )
      if (!item) throw Error(JSON.stringify(latest().state.steps))
      expect(item.source).toBe('worktree-script:entry.ts')
      await t.c.workspace.trustExternalSource(item.source, item.revision)
      await until(() => latest().state.execution.status !== 'running')
      const [call] = t.state.tools.calls()
      if (!call) throw Error(JSON.stringify(latest().state.steps))
      expect((await t.c.tools.readLog(call.id)).text).toBe('checked\n')
      expect(call.status).toBe('completed')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a missing setup holds Resume and a changed setup makes the paused execution stale',
  async () => {
    const t = await setup('/bin/sleep 60', '    setup_script: env.sh\n')
    try {
      writeFileSync(t.script, 'export MODE=first')
      await t.trust()
      await t.trust()
      const id = await t.start()
      await until(() => !!t.state.tools.live()[0]?.ramBytes)
      await t.c.execution.pause(id)
      rmSync(t.script)
      await expect(t.c.execution.resume(id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await t.c.getSnapshot()
      expect((await t.c.execution.getState(id)).execution.status).toBe('paused')
      writeFileSync(t.script, 'export MODE=second')
      await expect(t.c.execution.resume(id)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const { execution } = await t.c.execution.getState(id)
      expect(execution.status).toBe('stale')
      expect(execution.reason).toContain('env.sh')
      expect(execution.reason).toContain('chip.chip')
      expect(t.state.tools.calls()).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)
