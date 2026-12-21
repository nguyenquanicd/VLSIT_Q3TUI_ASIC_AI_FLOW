import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOperations } from '../../src/server/application/operations'
import { ProjectState } from '../../src/server/persistence/project-state'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')

linux(
  'indirect scripts require separate trust and invalidate previews and paused work',
  async () => {
    const t = await setup('/usr/bin/env bash entry.sh', '    cwd: .\n')
    try {
      const helper = join(t.root, 'helper.sh')
      writeFileSync(join(t.root, 'entry.sh'), 'source ./helper.sh\nsleep 60')
      writeFileSync(helper, 'echo original')
      t.git('add', 'entry.sh', 'helper.sh')
      t.git('commit', '-qm', 'scripts')
      await t.trust()
      const preview = await t.c.execution.preview({ flow })
      writeFileSync(helper, 'echo changed')
      await expect(
        t.c.execution.execute({ previewId: preview.id }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      writeFileSync(helper, 'echo original')
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      for (const file of ['entry.sh', 'helper.sh']) {
        const source = `worktree-script:${file}`
        await until(
          () =>
            current().state.steps['chip.chip']?.reason?.includes(source) ===
            true,
        )
        expect(t.state.tools.calls()).toHaveLength(0)
        expect((await t.c.tools.check())[0]).toMatchObject({
          status: 'untrusted',
          source,
        })
        await t.trust()
      }
      await until(() => !!t.state.tools.live()[0]?.lastLogAt)
      await t.c.execution.pause(id)
      const run = current().runs[0]
      if (!run) throw Error('Missing tool run.')
      expect(
        current().toolEvidence?.[run.id]?.map((row) => row.source),
      ).toContain('worktree-script:helper.sh')
      writeFileSync(join(run.worktree, 'helper.sh'), 'echo revised')
      await expect(t.c.execution.resume(id)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(current().state.execution.status).toBe('stale')
      expect(t.state.tools.calls()).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)
const step = (id: string) => `---
schema_version: 1
version: "1.0.0"
description: Generate ${id}
gate: manual
outputs:
  ${id}:
    paths: [${id}.txt]
tasks:
  - verify:
      type: tool
      tool: lint
      with: {entry: ${id}.sh, out: {artifact: ${id}}}
      write: [${id}]
---
`

linux(
  'recheck interpreter scripts by step after cleanup, including the original run of a reused result',
  async () => {
    const t = await setup(
      '/bin/bash {entry} {out}',
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      step('alpha'),
      step('beta'),
    )
    try {
      for (const id of ['alpha', 'beta'])
        writeFileSync(join(t.root, `${id}.sh`), `echo ok > ${id}.txt`)
      t.git('add', 'alpha.sh', 'beta.sh')
      t.git('commit', '-qm', 'scripts')
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(
        () => current().runs.filter((r) => r.status === 'blocked').length === 2,
      )
      for (const item of await t.c.tools.check())
        if (item.status === 'untrusted')
          await t.c.workspace.trustExternalSource(item.source, item.revision)
      await until(
        () => current().runs.filter((r) => r.status === 'waiting').length === 2,
      )
      for (const run of current().runs)
        await t.c.review.approve(t.state.results.get(run.id).result.ref)
      const preview = () => t.c.execution.preview({ flow })
      const actions = async () => (await preview()).steps.map((s) => s.action)
      const path = join(t.root, 'alpha.sh')
      utimesSync(path, 100, 100)
      expect(await actions()).toEqual(['reuse', 'reuse'])
      const reused = await t.start()
      const original = readFileSync(path)
      const scoped = await t.c.execution.preview({
        flow,
        scope: { type: 'from', from: 'verify.verify' },
      })
      const plan = await preview()
      writeFileSync(path, 'echo new > alpha.txt')
      await expect(
        t.c.execution.execute({ previewId: plan.id }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(await actions()).toEqual(['run', 'reuse'])
      for (const key of [id, reused]) {
        const { steps } = await t.c.execution.getState(key)
        expect(steps['chip.chip']?.freshness).toBe('stale')
        expect(steps['verify.verify']?.freshness).toBe('fresh')
      }
      const run = current().runs.find((r) => r.stepId === 'chip.chip')
      if (!run) throw Error('Missing alpha run.')
      const output = t.state.results.get(run.id).result.outputs[0]
      if (!output) throw Error('Missing output.')
      expect(
        await t.c.artifacts.getRevision({
          ...output,
          context: { kind: 'target' },
        }),
      ).toMatchObject({ freshness: 'stale', usable: false })
      const other = await t.c.execution.execute({ previewId: scoped.id })
      expect(other.outcome).toBe('started')
      writeFileSync(path, original)
      expect(await actions()).toEqual(['reuse', 'reuse'])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'changing a running tool keeps its evidence and blocks the next invocation before launch',
  async () => {
    const t = await setup(
      '/bin/bash run.sh',
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Two calls
tasks:
  - first:
      type: tool
      tool: lint
  - next:
      type: tool
      tool: lint
---
`,
    )
    try {
      writeFileSync(
        join(t.root, 'run.sh'),
        'echo started; while test ! -f release; do sleep 0.05; done; echo finished',
      )
      t.git('add', 'run.sh')
      t.git('commit', '-qm', 'runner')
      await t.trust()
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      await until(() => current().state.execution.status === 'blocked')
      await t.trust()
      await until(() => !!t.state.tools.live()[0]?.lastLogAt)
      const call = t.state.tools.live()[0]
      if (!call) throw Error('Missing running call.')
      const script = join(call.worktree, 'run.sh')
      const replacement = join(call.worktree, 'replacement')
      writeFileSync(replacement, 'echo changed')
      renameSync(replacement, script)
      writeFileSync(join(call.worktree, 'release'), '')
      await until(() => current().state.execution.status === 'blocked')
      expect(t.state.tools.calls()).toHaveLength(1)
      expect(t.state.tools.call(call.id).status).toBe('completed')
      expect((await t.c.tools.readLog(call.id)).text).toContain('finished')
      await t.c.execution.pause(id)
      expect(current().state.execution.status).toBe('stale')
      expect(current().state.execution.reason).toContain('run.sh')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'reopen checks the executable found through trusted setup without rerunning that setup',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-resources-'))
    const before = process.env.Q3STUDIO_HOME
    const fixture = new URL('./runtime-fixture.ts', import.meta.url).href
    const code = `
    import {setup,until} from ${JSON.stringify(fixture)}
    import {writeFileSync} from 'node:fs'
    const t=await setup('q3-custom-lint','    setup_script: env.sh\\n')
    const exe=t.root+'/q3-custom-lint'
    writeFileSync(exe,'#!/bin/sh\\nexec /bin/sleep 60',{mode:0o755})
    writeFileSync(t.script,'echo prepared >> '+t.root+'/prepared; export PATH='+t.root+':"$PATH"')
    await t.trust()
    await t.trust()
    await t.trust()
    const id=await t.start()
    await until(()=>!!t.state.tools.live()[0]?.ramBytes)
    await t.c.execution.pause(id)
    writeFileSync(process.env.TMPDIR+'/project',JSON.stringify({id,root:t.root}))
    t.state.close()
    process.exit(0)
  `
    const child = Bun.spawn([process.execPath, '-e', code], {
      env: { ...process.env, TMPDIR: dir },
      stdout: 'ignore',
      stderr: 'inherit',
    })
    try {
      expect(await child.exited).toBe(0)
      const { id, root } = JSON.parse(
        readFileSync(join(dir, 'project'), 'utf8'),
      )
      process.env.Q3STUDIO_HOME = join(root, 'user')
      writeFileSync(join(root, 'q3-custom-lint'), '#!/bin/sh\necho revised')
      const state = ProjectState.open(root)
      const server = createOperations(
        root,
        state,
        () => {},
        () => {},
      )
      try {
        await server.selected()
        const record = state.executions.get(id)
        expect(record.state.execution.status).toBe('stale')
        expect(record.state.execution.reason).toContain('q3-custom-lint')
        expect(readFileSync(join(root, 'prepared'), 'utf8')).toBe('prepared\n')
        expect(state.tools.calls()).toHaveLength(1)
      } finally {
        await server.close()
        state.close()
      }
    } finally {
      if (before === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = before
      rmSync(dir, { recursive: true, force: true })
    }
  },
  45000,
)
