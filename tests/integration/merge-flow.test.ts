import { expect, test } from 'bun:test'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Question } from '../../src/api/tickets'
import { setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const step = (artifact: string) => `---
schema_version: 1
version: "1.0.0"
description: Produce ${artifact}
gate: manual
outputs:
  ${artifact}:
    paths: [${artifact}.txt]
tasks:
  - write:
      type: tool
      tool: lint
      with: {out: {artifact: ${artifact}}}
      write: [${artifact}]
---
`
async function prepare(base?: string, toolCheck = false) {
  const t = await setup(
    base
      ? `/bin/sh -c 'printf "approved\\nmiddle\\nlast\\n" > "$1"' sh {out}`
      : `/bin/sh -c 'echo approved > "$1"' sh {out}`,
    '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
    toolCheck
      ? step('alpha').replace(
          '\n---\n',
          '\npass:\n  - {kind: tool, call: write, select: $.exit_code, operator: eq, value: 0}\n---\n',
        )
      : step('alpha'),
    step('beta'),
  )
  try {
    if (base) {
      writeFileSync(join(t.root, 'alpha.txt'), base)
      t.git('add', 'alpha.txt')
      t.git('commit', '-qm', 'test(flow): seed output')
    }
    await t.trust()
    const id = await t.start()
    const current = () => t.state.executions.get(id)
    await until(() => current().state.execution.status !== 'running')
    const record = current()
    const run = record.runs.find((r) => r.stepId === 'chip.chip')
    const other = record.runs.find((r) => r.stepId === 'verify.verify')
    if (
      !run ||
      !other ||
      run.status !== 'waiting' ||
      other.status !== 'waiting'
    )
      throw Error(JSON.stringify(record.state.steps))
    const ref = t.state.results.get(run.id).result.ref
    const answer = (q: Question, content: string) =>
      t.c.tickets.submitAnswer({
        questions: [
          {
            questionId: q.id,
            workId: q.context.workId,
            revision: q.context.revision,
          },
        ],
        content,
      })
    return { ...t, run, other, ref, current, answer }
  } catch (error) {
    await t.close()
    throw error
  }
}

for (const scenario of ['disjoint edits', 'overlap', 'missing tool evidence']) {
  linux(
    `committed output reconciliation protects the gate for ${scenario}`,
    async () => {
      const t = await prepare(
        'first\nmiddle\nlast\n',
        scenario === 'missing tool evidence',
      )
      try {
        const target =
          scenario === 'overlap'
            ? 'different\nmiddle\nlast\n'
            : 'first\nmiddle\ntarget\n'
        writeFileSync(join(t.root, 'alpha.txt'), target)
        t.git('add', 'alpha.txt')
        t.git('commit', '-qm', 'test(flow): advance output')
        const head = t.git('rev-parse', 'HEAD').toString().trim()
        const output = join(t.run.worktree, 'alpha.txt')
        const other = join(t.run.worktree, 'unrelated.txt')
        writeFileSync(other, 'private draft')
        await expect(t.c.review.approve(t.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
        })
        expect(t.git('show', 'HEAD:alpha.txt').toString()).toBe(target)
        expect(await Bun.file(other).text()).toBe('private draft')
        const data = t.state.results.get(t.run.id)
        expect(data.result.approval).toBeNull()
        if (scenario !== 'disjoint edits') {
          expect(data.result.ref).toEqual(t.ref)
          expect(await Bun.file(output).text()).toBe('approved\nmiddle\nlast\n')
          const ticket = t.state.tickets.all()[0]?.ticket
          if (!ticket) throw new Error('Missing conflict ticket')
          expect(ticket).toMatchObject({
            blocking: true,
            recipient: { type: 'step', stepId: t.run.stepId },
            feedback: { intent: 'request_changes' },
          })
          expect(ticket?.description).toContain(head)
          expect(ticket?.description).toContain('alpha.txt')
          expect(data.result.blockingTickets).toEqual([ticket?.id])
          expect(data.result.canApprove).toBe(false)
          await expect(t.c.review.approve(t.ref)).rejects.toMatchObject({
            code: 'BLOCKED',
          })
          expect(t.state.tickets.all()).toHaveLength(1)
        } else {
          const merged = 'approved\nmiddle\ntarget\n'
          expect(await Bun.file(output).text()).toBe(merged)
          expect(data.result.ref).not.toEqual(t.ref)
          expect(data.result.gate).toBe('manual')
          expect(data.result.canApprove).toBe(true)
          await expect(t.c.review.approve(t.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          await t.c.review.approve(data.result.ref)
          expect(t.git('show', 'HEAD:alpha.txt').toString()).toBe(merged)
          expect(
            t.git('diff', '--name-only', head, 'HEAD').toString().trim(),
          ).toBe('alpha.txt')
        }
      } finally {
        await t.close()
      }
    },
    30000,
  )
}

linux(
  'approval waits for the compared work, keeps its actor and publishes only the chosen result',
  async () => {
    const t = await prepare()
    try {
      compete(t)
      const approval = await t.c.review.approve(t.ref)
      const pending = t.state.results.get(t.run.id)
      expect(pending.mergeState).toBe('pending')
      expect(pending.commit).toBeUndefined()
      const candidate = t.current().comparisons?.[t.run.id]?.commit
      if (!candidate) throw Error('Missing retained candidate')
      expect(
        t
          .git('show', `refs/q3studio/comparisons/${candidate}:alpha.txt`)
          .toString(),
      ).toBe('approved\n')
      expect(pending.result.approval).toEqual(approval)
      expect(t.current().state.steps[t.run.stepId]?.status).toBe('waiting')
      expect(existsSync(join(t.root, 'alpha.txt'))).toBe(false)
      const first = t.state.tickets.all()[0]?.questions[0]
      if (!first) throw Error('Missing comparison')
      expect((await t.c.tickets.getQuestion(first.id)).options).toContain(
        'Wait',
      )
      await t.answer(first, 'Wait')
      await until(
        () => t.state.tickets.get(first.ticketId).questions.length === 2,
      )
      const next = t.state.tickets.get(first.ticketId).questions[1]
      if (!next) throw Error('Missing follow-up')
      expect(next.options).toContain('Merge current')
      expect(existsSync(join(t.root, 'alpha.txt'))).toBe(false)
      await t.answer(next, 'Merge current')
      await until(() => !!t.state.results.get(t.run.id).commit)
      expect(t.state.results.get(t.run.id).result.approval).toEqual(approval)
      expect(t.state.results.get(t.run.id).mergeState).toBe('merged')
      expect(t.state.tickets.get(first.ticketId).ticket.status).toBe('done')
      expect(await Bun.file(join(t.root, 'alpha.txt')).text()).toBe(
        'approved\n',
      )
      expect(existsSync(join(t.root, 'beta.txt'))).toBe(false)
      expect(existsSync(t.other.worktree)).toBe(true)
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'approving after a branch switch keeps unrelated edits and advances the execution target only',
  async () => {
    const t = await prepare()
    try {
      const base = t.git('rev-parse', 'HEAD').toString().trim()
      t.git('switch', '-qc', 'scratch')
      writeFileSync(join(t.root, 'alpha.txt'), 'draft')
      t.git('add', 'alpha.txt')
      await t.c.review.approve(t.ref)
      expect(t.git('rev-parse', 'HEAD').toString().trim()).toBe(base)
      expect(t.git('show', 'main:alpha.txt').toString()).toBe('approved\n')
      expect(t.git('show', ':alpha.txt').toString()).toBe('draft')
      expect(
        (await t.c.execution.getState(t.run.executionId)).steps[t.run.stepId]
          ?.freshness,
      ).toBe('fresh')
      expect(await Bun.file(join(t.root, 'alpha.txt')).text()).toBe('draft')
      expect(t.state.results.get(t.run.id).commit).toBe(
        t.git('rev-parse', 'main').toString().trim(),
      )
    } finally {
      await t.close()
    }
  },
  30000,
)

for (const edit of [false, true]) {
  linux(
    `cleanup of tool scratch files preserves later edits (edited: ${edit})`,
    async () => {
      const t = await setup(
        "/bin/sh -c 'echo data > sim.vcd; echo approved > alpha.txt' sh {out}",
        '    cwd: .\n',
        step('alpha'),
      )
      try {
        await t.trust()
        const id = await t.start()
        const current = () => t.state.executions.get(id)
        await until(() => current().state.execution.status !== 'running')
        const run = current().runs[0]
        if (run?.status !== 'waiting')
          throw Error(JSON.stringify(current().state.steps))
        const file = join(run.worktree, 'sim.vcd')
        expect(existsSync(file)).toBe(true)
        if (edit) writeFileSync(file, 'manual edit')
        const { result } = t.state.results.get(run.id)
        await t.c.review.approve(result.ref)
        expect(current().state.execution.status).toBe('completed')
        if (edit) {
          expect(await Bun.file(file).text()).toBe('manual edit')
          expect(current().cleanup?.[run.workId]?.status).toBe('blocked')
        } else {
          expect(existsSync(run.worktree)).toBe(false)
          expect(current().cleanup?.[run.workId]?.status).toBe('done')
        }
        expect((await t.c.review.getResult(result.ref)).approval?.actor).toBe(
          'user',
        )
      } finally {
        await t.close()
      }
    },
    30000,
  )
}

function compete(t: Awaited<ReturnType<typeof prepare>>) {
  // Model a competing repair in the resolved execution without changing the source definitions.
  const record = t.current()
  const writer = record.flow.stages
    .flatMap((s) => s.steps)
    .find((s) => s.id === t.other.stepId)
  if (!writer) throw Error('Missing competitor')
  writer.modifies.push('alpha')
  t.state.executions.save(record)
}
linux(
  'an advanced target refreshes the same comparison and rejects the old decision',
  async () => {
    const t = await prepare()
    try {
      compete(t)
      const approval = await t.c.review.approve(t.ref)
      const first = t.state.tickets.all()[0]?.questions[0]
      if (!first) throw Error('Missing comparison')
      t.git('commit', '--allow-empty', '-qm', 'unrelated')
      await expect(t.answer(first, 'Merge current')).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(existsSync(join(t.root, 'alpha.txt'))).toBe(false)
      const next = t.state.tickets.get(first.ticketId).questions.at(-1)
      if (!next || next.id === first.id)
        throw Error('Missing refreshed comparison')
      expect(next.content).toContain(
        t.git('rev-parse', 'HEAD').toString().trim(),
      )
      await t.answer(next, 'Merge current')
      expect(t.state.results.get(t.run.id).result.approval).toEqual(approval)
      expect(t.state.results.get(t.run.id).mergeState).toBe('merged')
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'a merge choice cannot publish evidence edited since the original approval',
  async () => {
    const t = await prepare()
    try {
      compete(t)
      await t.c.review.approve(t.ref)
      const q = t.state.tickets.all()[0]?.questions[0]
      if (!q) throw Error('Missing merge question')
      writeFileSync(join(t.run.worktree, 'alpha.txt'), 'edited after approval')
      await t.answer(q, 'Merge current')
      const result = t.state.results.get(t.run.id)
      expect(result.mergeState).toBe('withdrawn')
      expect(result.result.approval).toBeNull()
      expect(result.commit).toBeUndefined()
      expect(existsSync(join(t.root, 'alpha.txt'))).toBe(false)
      expect(await Bun.file(join(t.run.worktree, 'alpha.txt')).text()).toBe(
        'edited after approval',
      )
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'Resume finishes a reserved integration without a second gate decision',
  async () => {
    const t = await prepare()
    try {
      await t.c.execution.pause(t.run.executionId)
      const approval = t.state.results.reserveApproval(t.ref, {
        actor: 'user',
        authorization: null,
      })
      expect(existsSync(join(t.root, 'alpha.txt'))).toBe(false)
      await t.c.execution.resume(t.run.executionId)
      const data = t.state.results.get(t.run.id)
      expect(data.mergeState).toBe('merged')
      expect(data.result.approval).toEqual(approval)
      expect(existsSync(join(t.root, 'beta.txt'))).toBe(false)
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'local overlap after approval defers publication and retries without discarding the decision',
  async () => {
    const t = await prepare()
    try {
      compete(t)
      const approval = await t.c.review.approve(t.ref)
      const q = t.state.tickets.all()[0]?.questions[0]
      if (!q) throw Error('Missing merge question')
      const path = join(t.root, 'alpha.txt')
      writeFileSync(path, 'my draft')
      await t.answer(q, 'Merge current')
      expect(await Bun.file(path).text()).toBe('my draft')
      expect(t.state.results.get(t.run.id).mergeState).toBe('pending')
      unlinkSync(path)
      await until(() => !!t.state.results.get(t.run.id).commit)
      expect(t.state.results.get(t.run.id).result.approval).toEqual(approval)
      expect(await Bun.file(path).text()).toBe('approved\n')
    } finally {
      await t.close()
    }
  },
  30000,
)
