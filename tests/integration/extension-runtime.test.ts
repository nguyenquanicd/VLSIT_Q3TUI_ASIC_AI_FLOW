import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup, until } from './runtime-fixture'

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
