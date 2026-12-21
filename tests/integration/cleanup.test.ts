import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { ProjectState } from '../../src/server/persistence/project-state'
import { readLog } from '../../src/server/runtime/tools/log'
import { cleanupMerged } from '../../src/server/workspace/cleanup'
import { setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const step = `---
schema_version: 1
version: "1.0.0"
description: Produce a report
gate: manual
outputs:
  report:
    paths: [report.txt]
tasks:
  - write:
      type: tool
      tool: lint
      with: {out: {artifact: report}}
      write: [report]
---
`

async function prepare() {
  const t = await setup(
    `/bin/sh -c 'echo log-entry; echo scratch > scratch.txt; echo approved > "$1"' sh {out}`,
    '',
    step,
  )
  try {
    await t.trust()
    const id = await t.start()
    const current = () => t.state.executions.get(id)
    await until(() => current().state.execution.status !== 'running')
    const run = current().runs[0]
    const call = t.state.tools.calls()[0]
    if (!run || !call) throw Error('Expected tool work.')
    const result = t.state.results.get(run.id).result
    const output = result.outputs[0]
    if (!output) throw Error('Expected a report.')
    const scratch = join(
      t.root,
      '.q3studio',
      'state',
      'executions',
      id,
      'tools',
      call.id,
      'work',
    )
    const status = () => current().cleanup?.[run.workId]?.status
    return {
      ...t,
      id,
      run,
      call,
      output,
      ref: result.ref,
      scratch,
      current,
      status,
    }
  } catch (error) {
    await t.close()
    throw error
  }
}

linux(
  'durable publication retires the checkout and scratch while retaining evidence and logs',
  async () => {
    const t = await prepare()
    try {
      const { root, c, state, id, run, call, output, ref, scratch, status } = t
      await cleanupMerged(root, state)
      expect(existsSync(run.worktree)).toBe(true)
      expect(existsSync(join(scratch, 'scratch.txt'))).toBe(true)
      const approval = await c.review.approve(ref)
      expect(status()).toBe('done')
      expect(existsSync(run.worktree)).toBe(false)
      expect(existsSync(scratch)).toBe(false)
      expect((await readLog(root, id, call.id)).text).toContain('log-entry')
      expect(state.results.get(run.id).result.approval).toEqual(approval)
      expect(
        (await c.artifacts.getFileContent({ ...output, path: 'report.txt' }))
          .content,
      ).toBe('approved\n')
      expect(t.git('show', 'HEAD:report.txt').toString()).toBe('approved\n')

      // Simulate a crash after filesystem cleanup and before its marker was saved.
      const record = t.current()
      delete record.cleanup
      state.executions.save(record)
      const recovered = ProjectState.open(root)
      try {
        await cleanupMerged(root, recovered)
        expect(status()).toBe('done')
        const version = t.current().version
        await cleanupMerged(root, recovered)
        expect(t.current().version).toBe(version)
      } finally {
        recovered.close()
      }
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'recovery preserves manual files and waits for a shared verifier before retrying cleanup',
  async () => {
    const t = await prepare()
    try {
      const { root, state, run, ref, scratch, status } = t
      const draft = join(run.worktree, 'manual.txt')
      writeFileSync(draft, 'keep')
      await t.c.review.approve(ref)
      expect(status()).toBe('blocked')
      expect(readFileSync(draft, 'utf8')).toBe('keep')
      expect(
        state.executions.cleanupWarnings(t.current().flow.key),
      ).toHaveLength(1)
      const record = t.current()
      record.runs.unshift({
        ...run,
        id: 'verifier',
        stepId: 'dv.verify',
        status: 'waiting',
      })
      state.executions.save(record)
      rmSync(draft)
      await cleanupMerged(root, state)
      expect(status()).toBe('pending')
      expect(existsSync(scratch)).toBe(true)
      expect(existsSync(run.worktree)).toBe(true)
      const finished = t.current()
      finished.runs = finished.runs.filter((r) => r.id !== 'verifier')
      state.executions.save(finished)
      const output = join(run.worktree, 'report.txt')
      writeFileSync(output, 'manual revision')
      await cleanupMerged(root, state)
      expect(readFileSync(output, 'utf8')).toBe('manual revision')
      expect(status()).toBe('blocked')
      writeFileSync(output, 'approved\n')
      await cleanupMerged(root, state)
      expect(status()).toBe('done')
      expect(state.executions.cleanupWarnings(record.flow.key)).toEqual([])
      expect(existsSync(scratch)).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a replaced tool work directory cannot redirect cleanup or remove the log',
  async () => {
    const t = await prepare()
    try {
      const outside = join(t.root, 'manual')
      mkdirSync(outside)
      writeFileSync(join(outside, 'draft'), 'keep')
      rmSync(t.scratch, { recursive: true })
      symlinkSync(outside, t.scratch, 'dir')
      await t.c.review.approve(t.ref)
      expect(t.status()).toBe('blocked')
      expect(readFileSync(join(outside, 'draft'), 'utf8')).toBe('keep')
      expect((await readLog(t.root, t.id, t.call.id)).text).toContain(
        'log-entry',
      )
      rmSync(t.scratch)
      await cleanupMerged(t.root, t.state)
      expect(t.status()).toBe('done')
    } finally {
      await t.close()
    }
  },
  45000,
)
