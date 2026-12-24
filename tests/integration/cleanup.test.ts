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

linux.each(['clean', 'draft', 'ambiguous HEAD', 'failed'] as const)(
  'cleanup uses published work HEAD without rewriting step inputs (%s)',
  async (mode) => {
    const t = await setup(
      `/bin/sh -c 'case "$1" in *next.txt) printf "checked " > "$1"; cat report.txt >> "$1"; ${mode === 'failed' ? 'exit 17' : ':'} ;; *) echo approved > "$1" ;; esac' sh {out}`,
      '    cwd: .\n',
      step,
      step
        .replaceAll('report', 'next')
        .replace('outputs:', 'inputs: [report]\noutputs:')
        .replace('      write:', '      read: [report]\n      write:'),
    )
    try {
      const { root, git, c, state } = t
      await t.trust()
      const id = await t.start()
      const current = () => state.executions.get(id)
      const run = (stepId: string) =>
        current().runs.find((item) => item.stepId === stepId)
      const head = () => git('rev-parse', 'HEAD').toString().trim()
      const base = head()
      await until(() => run('chip.chip')?.status === 'waiting')
      const first = run('chip.chip')
      if (!first) throw Error('Missing producer.')
      await c.review.approve(state.results.get(first.id).result.ref)
      await until(
        () =>
          run('verify.verify')?.status ===
          (mode === 'failed' ? 'failed' : 'waiting'),
      )
      const second = run('verify.verify')
      if (!second) throw Error('Missing continuation.')
      expect(second.workId).toBe(first.workId)
      const status = () => current().cleanup?.[first.workId]?.status
      await cleanupMerged(root, state)
      expect(existsSync(first.worktree)).toBe(true)
      expect(head()).toBe(base)
      if (mode === 'failed') {
        expect(status()).toBeUndefined()
        expect(readFileSync(join(first.worktree, 'next.txt'), 'utf8')).toBe(
          'checked approved\n',
        )
        expect(state.results.get(first.id).mergeState).toBe('pending')
        return
      }
      const draft = join(first.worktree, 'manual.txt')
      if (mode !== 'clean') writeFileSync(draft, 'unrelated draft\n')
      await c.review.approve(state.results.get(second.id).result.ref)
      const chain = current().workChains?.[first.workId]
      if (!chain?.published)
        throw Error(
          `Missing published chain: ${current().state.steps[second.stepId]?.reason}`,
        )
      expect(state.executions.run(first.id).revision).toBe(base)
      expect(state.executions.run(second.id).revision).toBe(second.revision)
      expect(chain.head).not.toBe(second.revision)
      expect(head()).toBe(chain.head)
      if (mode === 'clean') {
        expect(status()).toBe('done')
        expect(existsSync(first.worktree)).toBe(false)
        const saved = current()
        delete saved.cleanup
        state.executions.save(saved)
      } else {
        expect(status()).toBe('blocked')
        expect(readFileSync(draft, 'utf8')).toBe('unrelated draft\n')
        rmSync(draft)
        if (mode === 'ambiguous HEAD')
          git('-C', first.worktree, 'update-ref', 'HEAD', second.revision)
      }
      const reopened = ProjectState.open(root)
      try {
        await cleanupMerged(root, reopened)
        if (mode === 'ambiguous HEAD') {
          expect(status()).toBe('blocked')
          expect(existsSync(first.worktree)).toBe(true)
          expect(
            git('-C', first.worktree, 'rev-parse', 'HEAD').toString().trim(),
          ).toBe(second.revision)
        } else {
          expect(status()).toBe('done')
          expect(existsSync(first.worktree)).toBe(false)
          const version = current().version
          await cleanupMerged(root, reopened)
          expect(current().version).toBe(version)
        }
      } finally {
        reopened.close()
      }
    } finally {
      await t.close()
    }
  },
  45000,
)
