import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const step = (id: string, path: string) => `---
schema_version: 1
version: "1.0.0"
description: Produce ${id}
gate: manual
outputs:
  ${id}:
    paths: ['${path}']
tasks:
  - generate:
      type: tool
      tool: lint
      write: [${id}]
---
`
const fixture = (command: string) =>
  setup(
    `/bin/sh -c '${command}'`,
    '    cwd: .\n',
    step('rtl', '*.sv'),
    step('csr', 'regs.*'),
  )
const file = 'regs.sv'
function diagnostic(message: string | undefined) {
  for (const item of ['chip.chip', 'verify.verify', 'rtl', 'csr', file])
    expect(message).toContain(item)
}

for (const deleting of [false, true])
  linux(
    `a concrete glob conflict blocks ${deleting ? 'deletion' : 'creation'} before review`,
    async () => {
      const t = await fixture(
        deleting ? 'rm regs.sv; echo ok > other.sv' : 'echo bad > regs.sv',
      )
      try {
        if (deleting) {
          writeFileSync(join(t.root, file), 'original')
          t.git('add', file)
          t.git('commit', '-qm', 'original')
        }
        await t.trust()
        const preview = await t.c.execution.preview({
          flow,
          scope: { type: 'to', to: 'chip.chip' },
        })
        const { executionId } = await t.c.execution.execute({
          previewId: preview.id,
        })
        const current = () => t.state.executions.get(executionId)
        await until(() => current().state.execution.status !== 'running')
        const result = current().state.steps['chip.chip']
        diagnostic(result?.reason)
        expect(result?.status).toBe('failed')
        expect(existsSync(join(t.root, file))).toBe(deleting)
        if (deleting)
          expect(readFileSync(join(t.root, file), 'utf8')).toBe('original')
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux(
  'manual import cannot assign a shared glob path to either writer',
  async () => {
    const t = await fixture('true')
    try {
      writeFileSync(join(t.root, file), 'draft')
      const edits = (await t.c.artifacts.listManualEdits()).items
      expect(edits).toHaveLength(2)
      for (const edit of edits) {
        const err = await t.c.artifacts
          .confirmManualEdit({
            id: edit.id,
            revision: edit.revision,
            action: 'import',
            paths: [file],
          })
          .catch((error) => error)
        expect(err.code).toBe('CONFLICT')
        diagnostic(err.message)
      }
      expect(t.state.executions.latest()).toBeNull()
      expect(readFileSync(join(t.root, file), 'utf8')).toBe('draft')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'approval rechecks new target files against all writers',
  async () => {
    const t = await fixture('echo ok > other.sv')
    try {
      await t.trust()
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'to', to: 'chip.chip' },
      })
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const run = current().runs[0]
      if (!run) throw Error('Expected a pending result.')
      const { ref } = t.state.results.get(run.id).result
      writeFileSync(join(t.root, file), 'draft')
      const err = await t.c.review.approve(ref).catch((error) => error)
      expect(err.code).toBe('CONFLICT')
      diagnostic(err.message)
      expect(t.state.results.get(run.id).result.approval).toBeNull()
      expect(existsSync(join(t.root, 'other.sv'))).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'an excluded path is published only by the remaining writer',
  async () => {
    const t = await setup(
      "/bin/sh -c 'echo ok > regs.sv'",
      '    cwd: .\n',
      step('rtl', '*.sv').replace('tasks:', "    excludes: ['regs.*']\ntasks:"),
      step('csr', 'regs.*'),
    )
    try {
      await t.trust()
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'from', from: 'verify.verify' },
      })
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status !== 'running')
      const run = current().runs[0]
      if (!run) throw Error('Expected a pending result.')
      expect(run.status).toBe('waiting')
      await t.c.review.approve(t.state.results.get(run.id).result.ref)
      expect(t.git('show', 'HEAD:regs.sv').toString()).toBe('ok\n')
    } finally {
      await t.close()
    }
  },
  45000,
)
