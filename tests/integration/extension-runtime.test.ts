import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { flow, setup, until } from './runtime-fixture'

const step = `---
schema_version: 1
version: "1.0.0"
description: SDK
gate: manual
runner: extension
outputs:
  report:
    paths: [report.md]
tasks:
  - lint:
      type: tool
      tool: lint
      write: [report]
pass:
  - kind: extension
    check: clean
---
`
const linux = test.skipIf(process.platform !== 'linux')

linux(
  'selective extension runner and check see unsourced and unapproved optional inputs as absent',
  async () => {
    const t = await setup(
      '/bin/true',
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {draft: {paths: [optional.txt]}}
tasks:
  - lint: {type: tool, tool: lint, write: [draft]}
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: SDK reader
runner: extension
inputs: [{draft: {required: false}}, {unsourced: {required: false}}]
outputs: {report: {paths: [report.txt]}}
tasks:
  - lint: {type: tool, tool: lint}
pass:
  - {kind: extension, check: clean}
---
`,
    )
    try {
      writeFileSync(
        join(t.root, '.q3studio', 'steps', 'verify', 'addons.ts'),
        `
export default {
  async runner(ctx) {
    if ((await ctx.artifacts.files('draft')).length) throw Error('unexpected files')
    if ((await ctx.artifacts.files('unsourced')).length) throw Error('unexpected source')
    await ctx.artifacts.write('report', 'report.txt', 'safe')
  },
  checks: {async clean(ctx) {
    const files = await ctx.artifacts.files('draft')
    const unsourced = await ctx.artifacts.files('unsourced')
    const own = await ctx.artifacts.text('report')
    return {passed: files.length === 0 && unsourced.length === 0 && own === 'safe'}
  }},
}`,
      )
      writeFileSync(join(t.root, 'optional.txt'), 'unapproved')
      t.git('add', 'optional.txt')
      t.git('commit', '-qm', 'fixture input')
      await trust(t)
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: ['verify.verify'] },
      })
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status !== 'running')
      expect(current().state.execution.status).toBe('waiting')
      const [run] = current().runs
      if (!run) throw Error('Expected extension run.')
      const stored = t.state.results.get(run.id)
      expect(stored.checks[0]?.status).toBe('passed')
      expect(stored.inputs).not.toHaveProperty('draft')
      expect(stored.inputs).not.toHaveProperty('unsourced')
      expect(readFileSync(join(run.worktree, 'optional.txt'), 'utf8')).toBe(
        'unapproved',
      )
      await t.c.review.approve(stored.result.ref)
    } finally {
      await t.close()
    }
  },
  30000,
)

for (const parsed of [true, false]) {
  linux(
    `shared lint binding checks JSON independently of STEP-local parser output (${parsed ? 'parsed' : 'absent'})`,
    async () => {
      function step(id: string, warnings: number) {
        return `---
schema_version: 1
version: "1.0.0"
description: Lint ${id}
gate: manual
outputs:
  ${id}: {paths: [${id}.json]}
tasks:
  - lint:
      type: tool
      tool: lint
      with: {report: {artifact: ${id}}}
      write: [${id}]
run:
  - lint: {as: full_lint}
pass:
  - {kind: tool, call: full_lint, select: '$.warnings', operator: eq, value: ${warnings}, on_fail: warn}
  - {kind: json, artifact: ${id}, select: '$.findings[0]', operator: eq, value: UNUSED_INPUT}
---
`
      }
      const bytes = '{"findings":["UNUSED_INPUT"]}\n'
      const t = await setup(
        // Emit braces through printf so command expansion only sees {report}.
        `/bin/sh -c 'printf "\\173%s\\175\\n" "\\"findings\\":[\\"UNUSED_INPUT\\"]" > "$1"; echo UNUSED_INPUT' fixture {report}`,
        `${parsed ? '    parse: lint-log\n' : ''}execution:\n  max_parallel_worktrees: 2\n`,
        step('rtl', 1),
        step('netlist', 2),
      )
      try {
        const { observer, root, state } = t
        const lanes = [
          { id: 'rtl', definition: 'chip', stepId: 'chip.chip', warnings: 1 },
          {
            id: 'netlist',
            definition: 'verify',
            stepId: 'verify.verify',
            warnings: 2,
          },
        ] as const
        for (const { id, definition, warnings } of lanes) {
          if (!parsed) continue
          writeFileSync(
            join(root, '.q3studio', 'steps', definition, 'addons.ts'),
            `
export default {parsers: {async 'lint-log'({lines, diagnostic}) {
  for await (const line of lines) {
    if (line !== 'UNUSED_INPUT') continue
    for (let i = 1; i <= ${warnings}; i++)
      diagnostic({severity: 'warning', message: '${id} finding ' + i})
  }
}}}
`,
          )
        }
        await trust(t)
        const executionId = await t.start()
        const current = () => state.executions.get(executionId).state
        await until(() => current().execution.status !== 'running')
        expect(
          (await observer.execution.getState(executionId)).steps,
        ).toMatchObject(
          Object.fromEntries(
            lanes.map(({ stepId }) => [stepId, { status: 'waiting' }]),
          ),
        )
        const { items: runs } = await observer.execution.listStepRuns({
          executionId,
        })
        const { items: calls } = await observer.tools.listHistory()
        expect(runs).toHaveLength(lanes.length)
        expect(new Set(runs.map((run) => run.worktree)).size).toBe(lanes.length)
        expect(calls).toHaveLength(lanes.length)
        for (const { id, stepId, warnings } of lanes) {
          const run = runs.find((item) => item.stepId === stepId)
          const call = calls.find((item) => item.stepId === stepId)
          if (!run || !call) throw Error(`Missing ${id} lint run or call.`)
          const detail = await observer.tools.getCall(call.id)
          expect(detail).toMatchObject({
            executionId,
            tool: 'lint',
            status: 'completed',
            worktree: run.worktree,
            exitCode: 0,
            errors: parsed ? 0 : null,
            warnings: parsed ? warnings : null,
          })
          expect(detail.parseError).toBeUndefined()
          if (parsed)
            expect(detail.diagnostics).toEqual(
              Array.from({ length: warnings }, (_, index) => ({
                severity: 'warning',
                message: `${id} finding ${index + 1}`,
              })),
            )
          else expect(detail.diagnostics).toBeUndefined()
          expect((await observer.tools.readLog(call.id)).text).toBe(
            'UNUSED_INPUT\n',
          )
          const { items } = await observer.execution.listInvocations({
            stepRunId: run.id,
          })
          expect(items).toMatchObject([
            { id: call.taskInvocationId, toolCallIds: [call.id] },
          ])
          const result = await observer.review.getResult({ stepRunId: run.id })
          expect(result).toMatchObject({ canApprove: true, approval: null })
          const [report] = result.outputs
          if (!report) throw Error(`Missing ${id} JSON report.`)
          expect(report.artifactId).toBe(id)
          expect(
            (
              await observer.artifacts.getFileContent({
                ...report,
                path: `${id}.json`,
              })
            ).content,
          ).toBe(bytes)
          expect(await observer.review.getChecks(result.ref)).toMatchObject([
            {
              check: { kind: 'tool', call: 'full_lint', select: '$.warnings' },
              ...(parsed
                ? {
                    status: 'passed',
                    evidence: [{ kind: 'tool_call', id: call.id }],
                  }
                : { status: 'warning', reason: 'Missing evidence.' }),
            },
            {
              check: { kind: 'json', artifact: id },
              status: 'passed',
              evidence: [{ kind: 'artifact', id }],
            },
          ])
        }
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

for (const checkpoint of [false, true]) {
  linux(
    `addon task, ticket, parser and check resume with checkpoint ${checkpoint}`,
    async () => {
      const t = await setup(
        "/bin/sh -c 'echo warning; echo done > report.md'",
        '    cwd: .\n    parse: lint-log\n',
        step,
      )
      try {
        writeFileSync(
          join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
          `
import {defineAddon} from '@q3studio/sdk'
export default defineAddon({
parsers:{async 'lint-log'(ctx){ for await(const line of ctx.lines) if(line.includes('warning'))ctx.diagnostic({severity:'warning',message:'Unused input'}) }},
checks:{async clean(ctx){
const call=await ctx.tool('full_lint')
return call?.warnings===1 && (await ctx.artifacts.text('report')).trim()==='done'?{passed:true}:{passed:false,reason:'Missing evidence'}
}},
async runner(ctx){
if(!await ctx.checkpoint.load()){
const first=await ctx.task('lint',{as:'full_lint'})
if(first.errors!==0||first.warnings!==1)throw Error('Missing diagnostics')
if(${checkpoint})await ctx.checkpoint.save({done:true})
}
const reply=await ctx.ticket.ask({recipient:'User',content:'Continue?'})
if(reply.answer!=='Yes')throw Error('Expected answer')
ctx.log('Resumed after answer')
}
})`,
        )
        await trust(t)
        const id = await t.start()
        const current = () => t.state.executions.get(id)
        await until(() => current().state.execution.status !== 'running')
        const run = current().runs[0]
        const pending =
          run && current().extensions?.[run.id]?.operations.at(-1)?.pending
        if (!pending || !run) throw Error(JSON.stringify(current().state.steps))
        await t.c.execution.pause(id)
        await t.c.tickets.submitAnswer({
          questions: [
            {
              questionId: pending.questionId,
              workId: run.workId,
              revision: run.revision,
            },
          ],
          content: 'Yes',
        })
        await t.c.execution.resume(id)
        await until(() => current().state.execution.status !== 'running')
        expect(
          current().activities.some(
            (a) => a.message === 'Resumed after answer',
          ),
        ).toBe(true)
        const calls = t.state.tools
          .invocations(run.id)
          .flatMap((i) => i.toolCallIds)
        expect(calls).toHaveLength(1)
        if (!calls[0]) throw Error('Expected a call')
        expect(await t.c.tools.getCall(calls[0])).toMatchObject({
          errors: 0,
          warnings: 1,
          diagnostics: [{ severity: 'warning', message: 'Unused input' }],
        })
        expect(current().state.execution.status).toBe('waiting')
        expect(t.state.results.get(run.id).checks[0]?.status).toBe('passed')
      } finally {
        await t.close()
      }
    },
    20000,
  )
}

async function trust(t: Awaited<ReturnType<typeof setup>>) {
  for (let i = 0; i < 4; i++) {
    const item = (await t.c.tools.check()).find((x) => x.status === 'untrusted')
    if (!item) break
    await t.c.workspace.trustExternalSource(item.source, item.revision)
  }
}

const selected = 'module supplied;\n'
async function suppliedRunner(runner: string, partial = false) {
  const t = await setup(
    "/bin/sh -c 'echo overwritten > chip.sv'",
    `    cwd: .
  check:
    cmd: /bin/cat chip.sv
    cwd: .
`,
    `---
schema_version: 1
version: "1.0.0"
description: Extension validates supplied RTL
runner: extension
gate: manual
outputs:
  rtl: {paths: [chip.sv]}${partial ? '\n  report: {paths: [report.md]}' : ''}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
  - validate: {type: tool, tool: check, read: [rtl]}
pass:
  - {kind: extension, check: clean}
---
`,
    `---
schema_version: 1
version: "1.0.0"
description: Downstream reader of supplied RTL
inputs: [rtl]
gate: manual
tasks:
  - read: {type: tool, tool: check, read: [rtl]}
---
`,
  )
  try {
    writeFileSync(join(t.root, 'chip.sv'), selected)
    t.git('add', 'chip.sv')
    t.git('commit', '-qm', 'Select supplied RTL')
    const key = { ...flow, kind: 'flow' } as const
    const doc = await t.c.workflow.getDefinition(key)
    await t.c.workflow.saveDefinition({
      key,
      revision: doc.revision,
      content: doc.content.replace(
        '\n---\n',
        '\nsources:\n  rtl: {paths: ["chip*.sv"]}\n---\n',
      ),
    })
    writeFileSync(
      join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
      `
export default {
  async runner(ctx) {
    ${runner}
  },
  checks: {
    async clean(ctx) {
      const call = await ctx.tool('validate')
      const rtl = await ctx.artifacts.text('rtl')
      return { passed: call?.exitCode === 0 && rtl === ${JSON.stringify(selected)} }
    }
  }
}`,
    )
    await trust(t)
    return t
  } catch (error) {
    await t.close()
    throw error
  }
}

for (const partial of [false, true])
  linux(
    `extension validation holds the supplied reader until approval (partial ${partial})`,
    async () => {
      const t = await suppliedRunner(
        `
if (await ctx.artifacts.text('rtl') !== ${JSON.stringify(selected)})
  throw Error('Missing scoped supplied read')
const call = await ctx.task('validate')
if (call.exitCode !== 0) throw Error('Missing real validation')
${partial ? "await ctx.artifacts.write('report', 'report.md', 'Validated\\n')" : ''}
`,
        partial,
      )
      try {
        const { c, git, root, state } = t
        const head = () => git('rev-parse', 'HEAD').toString().trim()
        const base = head()
        const id = await t.start()
        const current = () => state.executions.get(id)
        const reader = () => current().state.steps['verify.verify']
        await until(() => current().state.execution.status !== 'running')
        const producer = current().runs.find(
          (run) => run.stepId === 'chip.chip',
        )
        if (!producer) throw Error('Missing extension run.')
        expect(current().state.steps['chip.chip']?.status).toBe('waiting')
        expect(reader()?.currentRunId).toBeNull()
        const { id: producerId } = producer
        const result = await c.review.getResult({ stepRunId: producerId })
        const [call] = state.tools.calls()
        if (!call) throw Error('Missing validation call.')
        expect(state.tools.calls()).toHaveLength(1)
        expect(call.tool).toBe('check')
        expect((await c.tools.readLog(call.id)).text).toBe(selected)
        const [check] = await c.review.getChecks(result.ref)
        expect(check?.status).toBe('passed')
        expect(check?.evidence).toContainEqual({
          kind: 'tool_call',
          id: call.id,
        })
        expect(check?.evidence).toContainEqual({
          kind: 'artifact',
          id: 'rtl',
          revision: result.outputs.find(
            ({ artifactId }) => artifactId === 'rtl',
          )?.revision,
        })

        function baseline(paths: string[]) {
          const record = current()
          if (!record.outputPaths) throw Error('Missing output baseline.')
          record.outputPaths[producerId] = paths
          state.executions.save(record)
        }
        // Model the legacy checkpoint, which treated the selection as a write.
        baseline(['chip.sv'])
        await expect(c.review.approve(result.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
          message: expect.stringContaining('validation snapshot'),
        })
        baseline([])
        const extra = join(root, 'chip_extra.sv')
        writeFileSync(extra, 'module extra;\n')
        await expect(c.review.approve(result.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'Supplied output changed: rtl',
        })
        expect(reader()?.currentRunId).toBeNull()
        expect(head()).toBe(base)
        rmSync(extra)

        const approval = await c.review.approve(result.ref)
        expect(head()).toBe(base)
        expect(await Bun.file(join(root, 'report.md')).exists()).toBe(false)
        expect(readFileSync(join(root, 'chip.sv'), 'utf8')).toBe(selected)
        await until(() => reader()?.status === 'waiting')
        const readerId = reader()?.currentRunId
        if (!readerId) throw Error('Missing downstream run.')
        const consumed = state.executions.run(readerId)
        expect(consumed.id).not.toBe(producer.id)
        expect(consumed.workId).toBe(producer.workId)
        expect(consumed.worktree).toBe(producer.worktree)
        const local = consumed.revision
        expect(
          git('-C', consumed.worktree, 'rev-parse', 'HEAD').toString().trim(),
        ).toBe(local)
        expect(state.results.get(producer.id)).toMatchObject({
          mergeState: 'pending',
          result: { approval },
        })
        if (partial) {
          expect(git('diff', '--name-only', base, local).toString()).toBe(
            'report.md\n',
          )
          expect(git('rev-parse', `${local}^`).toString().trim()).toBe(base)
          expect(git('show', '-s', '--format=%B', local).toString()).toContain(
            `Step-Run: ${producer.id}`,
          )
          expect(
            readFileSync(join(consumed.worktree, 'report.md'), 'utf8'),
          ).toBe('Validated\n')
        } else expect(local).toBe(base)
        expect(readFileSync(join(consumed.worktree, 'chip.sv'), 'utf8')).toBe(
          selected,
        )
        const validated = await c.review.getResult({ stepRunId: readerId })
        expect(validated).toMatchObject({ gate: 'manual', approval: null })
        await c.review.approve(validated.ref)
        expect(current().state.execution.status).toBe('completed')
        expect(head()).toBe(local)
        expect(git('rev-list', `${base}..HEAD`).toString()).toBe(
          partial ? `${local}\n` : '',
        )
        expect(readFileSync(join(root, 'chip.sv'), 'utf8')).toBe(selected)
        if (partial)
          expect(readFileSync(join(root, 'report.md'), 'utf8')).toBe(
            'Validated\n',
          )
        else
          expect(await Bun.file(join(root, 'report.md')).exists()).toBe(false)
        const actions = async () =>
          (await c.execution.preview({ flow })).steps.map(
            ({ action }) => action,
          )
        expect(await actions()).toEqual(['reuse', 'reuse'])
        baseline(['chip.sv'])
        expect(await actions()).toEqual(['run', 'run'])
      } finally {
        await t.close()
      }
    },
    30000,
  )

for (const mode of ['fresh', 'replay', 'cursor'] as const)
  linux(
    `extension supplied writer is refused before task dispatch (${mode})`,
    async () => {
      const t = await suppliedRunner(
        mode === 'fresh'
          ? "await ctx.task('generate')"
          : `
${mode === 'cursor' ? 'if (!await ctx.checkpoint.load()) await ctx.checkpoint.save({ready:true})' : ''}
await ctx.ticket.ask({recipient:'User',content:'Continue?'})
`,
      )
      try {
        const { c, git, root, state } = t
        const base = git('rev-parse', 'HEAD').toString()
        const id = await t.start()
        const current = () => state.executions.get(id)
        await until(() => current().state.execution.status !== 'running')
        const [run] = current().runs
        if (!run) throw Error('Missing extension run.')
        if (mode !== 'fresh') {
          await c.execution.pause(id)
          const execution = current()
          const saved = execution.extensions?.[run.id]
          const pending = saved?.operations.at(-1)?.pending
          if (!saved || !pending) throw Error('Missing saved ticket operation.')
          // Synthetic legacy completed writer. A saved cursor would jump over it.
          saved.operations.unshift({
            method: 'task',
            key: createHash('sha256')
              .update(JSON.stringify(['task', ['generate']]))
              .digest('hex'),
            taskId: 'generate',
            invocationId: 'legacy-writer',
            done: true,
            result: { type: 'tool', exitCode: 0 },
          })
          if (saved.saved) saved.saved.position++
          expect(saved.saved?.position).toBe(mode === 'cursor' ? 2 : undefined)
          state.executions.save(execution)
          await c.tickets.submitAnswer({
            questions: [
              {
                questionId: pending.questionId,
                workId: run.workId,
                revision: run.revision,
              },
            ],
            content: 'Yes',
          })
          await c.execution.resume(id)
          await until(() => current().state.execution.status !== 'running')
        }
        expect(current().state.steps['chip.chip']).toMatchObject({
          status: 'blocked',
          reason: `chip.chip ${mode === 'fresh' ? 'task' : 'saved task'} generate: Cannot write supplied artifact rtl.`,
        })
        const checkpoint = current().extensions?.[run.id]
        expect(checkpoint?.operations.map(({ method }) => method)).toEqual(
          mode === 'fresh'
            ? []
            : mode === 'replay'
              ? ['task', 'ticket.ask']
              : ['task', 'checkpoint.save', 'ticket.ask'],
        )
        expect(current().state.steps['verify.verify']?.currentRunId).toBeNull()
        expect(state.tools.invocations(run.id)).toEqual([])
        expect(state.tools.calls()).toEqual([])
        expect(() => state.results.get(run.id)).toThrow()
        expect(git('rev-parse', 'HEAD').toString()).toBe(base)
        expect(readFileSync(join(root, 'chip.sv'), 'utf8')).toBe(selected)
        expect(readFileSync(join(run.worktree, 'chip.sv'), 'utf8')).toBe(
          selected,
        )
      } finally {
        await t.close()
      }
    },
    30000,
  )

linux(
  'pausing a built-in task during parsing only repeats the parser',
  async () => {
    const t = await setup('/bin/echo ready', '    parse: lint-log\n')
    try {
      const marker = join(t.root, 'parsing')
      writeFileSync(
        join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
        `
export default {parsers:{async 'lint-log'({diagnostic}){
const file=${JSON.stringify(marker)}
if(!await Bun.file(file).exists()){
await Bun.write(file,'started')
await Bun.sleep(20000)
}
diagnostic({severity:'warning',message:'Parsed'})
}}}`,
      )
      await trust(t)
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => existsSync(marker))
      await t.c.execution.pause(id)
      await t.c.execution.resume(id)
      await until(() => current().state.execution.status !== 'running')
      const run = current().runs[0]
      if (!run) throw Error('Missing run')
      const calls = t.state.tools
        .invocations(run.id)
        .flatMap((i) => i.toolCallIds)
      expect(calls).toHaveLength(1)
      if (!calls[0]) throw Error('Expected a tool call')
      expect(await t.c.tools.getCall(calls[0])).toMatchObject({
        status: 'completed',
        errors: 0,
        warnings: 1,
      })
    } finally {
      await t.close()
    }
  },
  25000,
)

linux(
  'repeated model calls from a runner have independent responses and invocation IDs',
  async () => {
    let count = 0
    const t = await setup(
      '/bin/true',
      '',
      `---
schema_version: 1
version: "1.0.0"
description: SDK model
runner: extension
gate: manual
model: team/vendor/model
outputs:
  report:
    paths: [report.md]
tasks:
  - draft:
      type: llm
      output_format: markdown
      write:
        - report: {from: response}
pass:
  - kind: exists
    artifact: report
---
<!-- draft -->
Generate a report.
<!-- /draft -->
`,
      false,
      '',
      async () => ({
        text: `Report ${++count}`,
        tokens: { input: 20, output: 3 },
        charge: { amount: 1, currency: 'USD' },
      }),
    )
    try {
      const home = join(t.root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      writeFileSync(
        join(t.root, '.q3studio', 'steps', 'chip', 'addons.ts'),
        `
export default {async runner(ctx){
  const a=await ctx.task('draft')
  const b=await ctx.task('draft')
  if(a.type!=='llm'||b.type!=='llm'||a.invocationId===b.invocationId||
    a.response!=='Report 1'||b.response!=='Report 2') throw Error('Wrong model result')
  ctx.log('Both drafts delivered')
}}`,
      )
      await trust(t)
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      if (
        !current().activities.some((a) => a.message === 'Both drafts delivered')
      )
        throw Error(JSON.stringify(current().state.steps))
      expect(count).toBe(2)
      expect(current().state.execution.status).toBe('waiting')
    } finally {
      await t.close()
    }
  },
  20000,
)

linux(
  'same-named site steps use only their adjacent addon and require renewed trust after an update',
  async () => {
    const t = await setup('/bin/false')
    const { c, observer, git, root, state } = t
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Site fixture\n'
    const definition = `${header}runner: extension
gate: manual
outputs: {report: {paths: [report.md]}}
pass: [{kind: exists, artifact: report}]
---
`
    const alpha = 'alpha-v1'
    const beta = 'beta-v1'
    const changed = 'alpha-v2'
    const labels = [alpha, beta, changed]
    const marker = (label: string) => join(root, `loaded-${label}`)
    const loaded = () => labels.filter((label) => existsSync(marker(label)))
    function clearMarkers() {
      for (const label of labels) rmSync(marker(label), { force: true })
    }
    async function install(id: string, label: string) {
      const site = { scope: 'project', id } as const
      const source = join(root, `upstream-${id}`)
      const dir = join(source, 'steps', 'chip')
      const addon = join(dir, 'addons.ts')
      mkdirSync(dir, { recursive: true })
      git('-C', source, 'init', '-qb', 'main')
      writeFileSync(join(dir, 'STEP.md'), definition)
      function publish(next?: string) {
        if (next === undefined) rmSync(addon)
        else
          writeFileSync(
            addon,
            `
import { defineAddon } from '@q3studio/sdk'
await Bun.write(${JSON.stringify(marker(next))}, 'loaded')
export default defineAddon({
  async runner(ctx) {
    await ctx.artifacts.write('report', 'report.md', ${JSON.stringify(next)})
  }
})
`,
          )
        git('-C', source, 'add', '.')
        git('-C', source, 'commit', '-qm', 'Publish site fixture')
        return git('-C', source, 'rev-parse', 'HEAD').toString().trim()
      }
      const commit = publish(label)
      await c.workflow.changeSite({
        ...site,
        action: 'install',
        source,
        version: 'HEAD',
      })
      const alias = `${id}-chip`
      const link = { kind: 'step', name: 'chip', alias }
      const flowKey = { ...flow, id }
      const stepId = `${id}.${alias}` as const
      const key = {
        kind: 'step',
        id: alias,
        source: { kind: 'site', siteId: `project:${id}` },
      } as const
      const doc = await observer.workflow.getDefinition(key)
      expect(doc).toMatchObject({
        key,
        readOnly: true,
        siteName: 'chip',
        content: definition,
        path: join(root, '.q3studio', 'sites', id, 'steps', 'chip', 'STEP.md'),
      })
      async function checkSite(revision: string) {
        expect(
          (await observer.workflow.listSites()).find((row) => row.id === id),
        ).toMatchObject({
          ...site,
          status: 'installed',
          commit: revision,
          links: [link],
        })
      }
      await checkSite(commit)
      await c.workflow.createDefinition({
        key: { ...flowKey, kind: 'stage' },
        content: `${header}steps: [${alias}]\n---\n`,
      })
      await c.workflow.createDefinition({
        key: { ...flowKey, kind: 'flow' },
        content: `${header}stages: [${id}]\n---\n`,
      })
      return {
        flowKey,
        stepId,
        path: doc.path,
        addon: doc.path.replace(/STEP\.md$/, 'addons.ts'),
        async update(next?: string) {
          const revision = publish(next)
          expect(revision).not.toBe(commit)
          await c.workflow.changeSite({
            ...site,
            action: 'update',
            version: 'HEAD',
            commit,
          })
          await checkSite(revision)
          expect(await observer.workflow.getDefinition(key)).toEqual(doc)
        },
      }
    }
    type SiteFixture = Awaited<ReturnType<typeof install>>
    async function selected(site: SiteFixture, code?: string, reason?: string) {
      const snapshot = await observer.getSnapshot()
      const plan = snapshot.selectedFlow
      expect(plan?.flow.key).toMatchObject(site.flowKey)
      expect(plan?.validation.valid).toBe(true)
      const diagnostics = plan?.validation.diagnostics
      if (code) {
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            code,
            message: `addons.ts - ${site.stepId} - ${reason}`,
          }),
        )
      } else
        expect(
          diagnostics?.filter((item) => item.code?.startsWith('TOOL_')),
        ).toEqual([])
      expect(loaded()).toEqual([])
    }
    async function untrusted(site: SiteFixture) {
      await selected(site, 'TOOL_UNTRUSTED', `Trust required for ${site.addon}`)
      const matches = (await c.tools.check()).filter(
        (item) => item.tool === 'addons.ts',
      )
      expect(matches).toHaveLength(1)
      const [check] = matches
      if (check?.status !== 'untrusted')
        throw Error('Missing site trust check.')
      expect(check).toEqual({
        tool: 'addons.ts',
        status: 'untrusted',
        stepIds: [site.stepId],
        source: site.addon,
        revision: expect.any(String),
      })
      expect(check.revision).not.toBe('')
      expect(loaded()).toEqual([])
      return check
    }
    async function run(site: SiteFixture, status: 'waiting' | 'blocked') {
      const preview = await c.execution.preview({
        flow: site.flowKey,
        force: true,
      })
      expect(preview.steps).toMatchObject([
        { stepId: site.stepId, action: 'run' },
      ])
      const started = await c.execution.execute({ previewId: preview.id })
      expect(started.outcome).toBe('started')
      const id = started.executionId
      await until(
        () => state.executions.get(id).state.execution.status !== 'running',
      )
      const execution = await observer.execution.getState(id)
      expect(execution.execution.status).toBe(status)
      const step = execution.steps[site.stepId]
      expect(step?.status).toBe(status)
      if (!step?.currentRunId) throw Error('Missing site step run.')
      const resolved = await observer.execution.getResolvedFlow(id)
      expect(resolved.stages[0]?.steps).toMatchObject([
        { id: site.stepId, path: site.path },
      ])
      return {
        id,
        reason: step.reason,
        run: await observer.execution.getStepRun(step.currentRunId),
      }
    }
    async function blocked(site: SiteFixture, reason: string) {
      const attempt = await run(site, 'blocked')
      expect(attempt.reason).toBe(reason)
      expect(existsSync(join(attempt.run.worktree, 'report.md'))).toBe(false)
      expect(loaded()).toEqual([])
      await c.execution.pause(attempt.id)
    }
    async function rendered(site: SiteFixture, label: string) {
      await selected(site)
      const attempt = await run(site, 'waiting')
      expect(loaded()).toEqual([label])
      const result = await observer.review.getResult({
        stepRunId: attempt.run.id,
      })
      expect(result).toMatchObject({ canApprove: true, approval: null })
      expect(await observer.review.getChecks(result.ref)).toMatchObject([
        { check: { kind: 'exists', artifact: 'report' }, status: 'passed' },
      ])
      expect(
        readFileSync(join(attempt.run.worktree, 'report.md'), 'utf8'),
      ).toBe(label)
      await c.execution.pause(attempt.id)
      clearMarkers()
    }
    try {
      const a = await install('alpha', alpha)
      const b = await install('beta', beta)
      expect(loaded()).toEqual([])

      await c.workflow.selectFlow(a.flowKey)
      const first = await untrusted(a)
      await blocked(a, `Trust required for ${a.addon}`)
      await c.workspace.trustExternalSource(first.source, first.revision)
      await rendered(a, alpha)

      await c.workflow.selectFlow(b.flowKey)
      const second = await untrusted(b)
      expect(second.source).not.toBe(first.source)
      await expect(
        c.workspace.trustExternalSource(second.source, first.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await blocked(b, `Trust required for ${b.addon}`)
      await c.workspace.trustExternalSource(second.source, second.revision)
      await rendered(b, beta)

      await a.update(changed)
      await c.workflow.selectFlow(a.flowKey)
      const revision = await untrusted(a)
      expect(revision.source).toBe(first.source)
      expect(revision.revision).not.toBe(first.revision)
      await expect(
        c.workspace.trustExternalSource(first.source, first.revision),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await blocked(a, `Trust required for ${a.addon}`)
      await c.workspace.trustExternalSource(revision.source, revision.revision)
      await rendered(a, changed)

      await b.update()
      await c.workflow.selectFlow(b.flowKey)
      const missing = `Missing addons.ts for ${b.stepId}`
      await selected(b, 'TOOL_BLOCKED', missing)
      expect(await c.tools.check()).toEqual([
        {
          tool: 'addons.ts',
          stepIds: [b.stepId],
          status: 'blocked',
          reason: missing,
        },
      ])
      await blocked(b, missing)
      expect((await observer.tools.listHistory()).items).toEqual([])
    } finally {
      await t.close()
    }
  },
  45000,
)
