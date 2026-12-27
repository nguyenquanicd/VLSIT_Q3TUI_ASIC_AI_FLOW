import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import type { Question } from '../../src/api/tickets'
import { fingerprint } from '../../src/server/artifacts/evidence'
import { validateTicketCheckout } from '../../src/server/artifacts/manual'
import { recoverIntegration } from '../../src/server/artifacts/service'
import { ProjectState } from '../../src/server/persistence/project-state'
import { advanceWorkCheckout } from '../../src/server/workspace/acceptance'
import { openTestProject } from '../fixtures/project'
import { definition } from '../fixtures/workflow'
import { flow, setup, until } from './runtime-fixture'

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

async function waitForExecution(
  client: ProjectClient,
  id: string,
  status: 'waiting' | 'completed',
) {
  const signal = AbortSignal.timeout(8000)
  while (true) {
    const state = await client.execution.getState(id, { signal })
    if (state.execution.status === status) return state
    if (['failed', 'stale', 'superseded'].includes(state.execution.status))
      throw Error(`Expected ${status}: ${JSON.stringify(state.execution)}`)
    await Bun.sleep(25)
  }
}

async function startReview(client: ProjectClient, key: FlowKey) {
  await client.workflow.selectFlow(key)
  const preview = await client.execution.preview({ flow: key })
  const started = await client.execution.execute({ previewId: preview.id })
  expect(started.outcome).toBe('started')
  const id = started.executionId
  await waitForExecution(client, id, 'waiting')
  const { items } = await client.execution.listStepRuns({ executionId: id })
  expect(items).toHaveLength(1)
  const [run] = items
  if (!run) throw Error('Missing review run.')
  const result = await client.review.getResult({ stepRunId: run.id })
  expect(result).toMatchObject({
    gate: 'manual',
    approval: null,
    canApprove: true,
  })
  return { id, run, result }
}

function legacyGitPaths(suppressPrepare = false) {
  const path = process.env.PATH
  const git = Bun.which('git', { PATH: path })
  if (!git) throw Error('Git is required for the fixture.')
  const dir = mkdtempSync(join(tmpdir(), 'q3-legacy-git-'))
  // Exercise Git's default path output even on Git that supports --path-format.
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh
for arg do
  case "$arg" in
    --path-format=*) exit 129 ;;
  esac
done
git='${git.replaceAll("'", "'\\''")}'
${
  suppressPrepare
    ? `case " $* " in
  *" update-ref --no-deref --stdin "*) "$git" "$@" >/dev/null; exit $? ;;
esac
`
    : ''
}exec "$git" "$@"
`,
    { mode: 0o700 },
  )
  process.env.PATH = path === undefined ? dir : `${dir}:${path}`
  return {
    [Symbol.dispose]() {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function seedPublication(
  project: Awaited<ReturnType<typeof openTestProject>>,
) {
  const { client, root, home } = project
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      },
    ).toString()
  const head = (...args: string[]) => git('rev-parse', ...args).trim()
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'Fixture baseline')
  const cmd = `/bin/sh -c 'echo published-report; echo scratch > scratch.txt; echo approved > "$1"' sh {out}`
  writeFileSync(
    join(root, '.q3studio', 'config.yaml'),
    `tools:
  lint:
    cmd: ${JSON.stringify(cmd)}
  read:
    cmd: /bin/cat alpha.txt
    cwd: .
`,
  )
  await client.workflow.createDefinition({
    key: { ...flow, kind: 'step' },
    content: step('alpha'),
  })
  await client.workflow.createDefinition({
    key: { ...flow, kind: 'stage' },
    content: definition('steps: [chip]'),
  })
  await client.workflow.createDefinition({
    key: { ...flow, kind: 'flow' },
    content: definition('stages: [chip]'),
  })
  await client.workflow.selectFlow(flow)
  const [check] = await client.tools.check()
  if (check?.status !== 'untrusted') throw Error('Missing tool trust check.')
  await client.workspace.trustExternalSource(check.source, check.revision)
  return { git, head, ...(await startReview(client, flow)) }
}

linux(
  'missing Git prepare acknowledgment preserves the target and allows explicit retry',
  async () => {
    await using project = await openTestProject()
    const { client, root, state } = project
    const { git, head, id, run, result } = await seedPublication(project)
    const base = head('main')
    const index = join(root, '.git', 'index')
    git('read-tree', 'HEAD')
    const before = readFileSync(index)
    {
      using _git = legacyGitPaths(true)
      await expect(client.review.approve(result.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Git did not acknowledge the target ref lock.',
      })
    }
    expect(head('main')).toBe(base)
    expect(readFileSync(index)).toEqual(before)
    expect(existsSync(join(root, 'alpha.txt'))).toBe(false)
    expect(state.integration.pending()).toBeNull()
    expect((await client.review.getResult(result.ref)).approval).toBeNull()
    expect(await Bun.file(join(run.worktree, 'alpha.txt')).text()).toBe(
      'approved\n',
    )
    await client.review.approve(result.ref)
    await waitForExecution(client, id, 'completed')
    expect(head('main')).not.toBe(base)
    expect(await Bun.file(join(root, 'alpha.txt')).text()).toBe('approved\n')
  },
  20000,
)

linux(
  'startup reconciles a published merge once and preserves history before fresh follow-on work',
  async () => {
    await using project = await openTestProject()
    const { root, client } = project
    const { git, head, id, run, result } = await seedPublication(project)
    const { ref } = result
    const [output] = result.outputs
    if (!output) throw Error('Missing reviewed artifact.')
    const base = head('main')
    const title = 'Keep this report in local history'
    const ticket = await client.tickets.createFeedback({
      context: {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      },
      target: { kind: 'step' },
      intent: 'discuss',
      content: title,
    })
    expect(ticket.blocking).toBe(false)
    const { items: invocations } = await client.execution.listInvocations({
      stepRunId: run.id,
    })
    const call = invocations[0]?.toolCallIds[0]
    if (!call) throw Error('Missing report tool call.')
    const scratch = join(
      root,
      '.q3studio',
      'state',
      'executions',
      id,
      'tools',
      call,
      'work',
    )
    expect(existsSync(run.worktree)).toBe(true)
    expect(existsSync(join(scratch, 'scratch.txt'))).toBe(true)
    const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
    let published: string
    let reserved: typeof result.approval
    try {
      // Fail SQLite finalization after Git has published, not the Git update.
      db.run(`CREATE TRIGGER hold_recovery_intent BEFORE DELETE ON integration_intent
        BEGIN SELECT RAISE(FAIL, 'interrupted publication finalization'); END`)
      await expect(client.review.approve(ref)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      })
      const intent = project.state.integration.pending()
      if (!intent) throw Error('Missing durable integration intent.')
      published = head('main')
      expect(published).not.toBe(base)
      expect(intent).toMatchObject({
        executionId: id,
        ref,
        base,
        next: published,
      })
      expect(git('show', `${published}:alpha.txt`)).toBe('approved\n')
      const pending = project.state.results.get(run.id)
      expect(pending.commit).toBeUndefined()
      expect(pending.mergeState).toBe('pending')
      reserved = (await client.review.getResult(ref)).approval
      expect(reserved).toMatchObject({ result: ref, actor: 'user' })
      expect(existsSync(run.worktree)).toBe(true)
    } finally {
      db.run('DROP TRIGGER IF EXISTS hold_recovery_intent')
      db.close()
    }

    const inspect = async (reopened: ProjectClient, retained = true) => {
      await waitForExecution(reopened, id, 'completed')
      expect(existsSync(run.worktree)).toBe(retained)
      expect(existsSync(scratch)).toBe(retained)
      if (retained) expect(existsSync(join(scratch, 'scratch.txt'))).toBe(true)
      expect(project.state.integration.pending()).toBeNull()
      expect(project.state.results.get(run.id)).toMatchObject({
        commit: published,
        mergeState: 'merged',
      })
      expect(head('main')).toBe(published)
      expect(git('rev-list', 'main', `^${base}`).trim()).toBe(published)
      expect(git('show', `${published}:alpha.txt`)).toBe('approved\n')
      expect(await reopened.execution.getStepRun(run.id)).toMatchObject({
        id: run.id,
        workId: run.workId,
        worktree: run.worktree,
        status: 'completed',
        freshness: 'fresh',
      })
      const after = await reopened.review.getResult(ref)
      expect(after.approval).toEqual(reserved)
      const { items } = await reopened.execution.listActivities({
        executionId: id,
      })
      const approvals = items.filter(
        (entry) => entry.message === 'Step approved.',
      )
      expect(approvals).toMatchObject([{ executionId: id, stepRunId: run.id }])
      expect(await reopened.tickets.getTicket(ticket.id)).toMatchObject({
        id: ticket.id,
        context: ticket.context,
        status: retained ? 'open' : 'done',
      })
      const thread = await reopened.tickets.listMessages({
        ticketId: ticket.id,
      })
      expect(thread.items).toContainEqual(
        expect.objectContaining({ content: title }),
      )
      expect(
        (
          await reopened.artifacts.getFileContent({
            ...output,
            path: 'alpha.txt',
          })
        ).content,
      ).toBe('approved\n')
      expect((await reopened.tools.readLog(call)).text).toBe(
        'published-report\n',
      )
      return { approval: after.approval, activities: approvals, thread }
    }
    const first = await inspect(await project.reopen())
    const current = await project.reopen()
    expect(await inspect(current)).toEqual(first)
    expect(
      (
        await current.tickets.decideFeedback({
          ticketId: ticket.id,
          context: ticket.context,
          outcome: 'no_change',
          reason: 'The recovered report is correct.',
        })
      ).status,
    ).toBe('done')
    await until(
      () =>
        project.state.executions.get(id).cleanup?.[run.workId]?.status ===
        'done',
    )
    const cleaned = await inspect(current, false)
    expect(cleaned.approval).toEqual(first.approval)
    expect(cleaned.activities).toEqual(first.activities)
    expect(cleaned.thread.items).toEqual(
      expect.arrayContaining(first.thread.items),
    )
    writeFileSync(join(root, 'later.txt'), 'current target marker\n')
    git('add', 'later.txt')
    git('commit', '-qm', 'Advance target before follow-on work')
    const followBase = head('main')
    expect(head(`${followBase}^`)).toBe(published)

    const next = { ...flow, id: 'follow-on' }
    await current.workflow.createDefinition({
      key: { ...next, kind: 'step' },
      content: definition(`gate: manual
inputs: [alpha]
tasks:
  - inspect: {type: tool, tool: read, read: [alpha]}`),
    })
    await current.workflow.createDefinition({
      key: { ...next, kind: 'stage' },
      content: definition('steps: [follow-on]'),
    })
    await current.workflow.createDefinition({
      key: { ...next, kind: 'flow' },
      content: definition(
        'stages: [follow-on]\nsources: {alpha: {paths: [alpha.txt]}}',
      ),
    })
    await current.workflow.selectFlow(next)
    const [check] = await current.tools.check()
    if (check?.status !== 'untrusted')
      throw Error('Missing follow-on trust check.')
    await current.workspace.trustExternalSource(check.source, check.revision)
    const following = await startReview(current, next)
    expect(following.id).not.toBe(id)
    expect(following.run.workId).not.toBe(run.workId)
    expect(following.run.worktree).not.toBe(run.worktree)
    expect(following.run.revision).toBe(followBase)
    expect(git('-C', following.run.worktree, 'rev-parse', 'HEAD').trim()).toBe(
      followBase,
    )
    const { items } = await current.execution.listInvocations({
      stepRunId: following.run.id,
    })
    const followCall = items[0]?.toolCallIds[0]
    if (!followCall) throw Error('Missing follow-on reader call.')
    expect((await current.tools.readLog(followCall)).text).toBe('approved\n')
    expect(existsSync(run.worktree)).toBe(false)
    expect((await current.review.getResult(ref)).approval).toEqual(
      first.approval,
    )
  },
  30000,
)

linux(
  'reopening keeps a pending merge idle until Resume integrates on the current target',
  async () => {
    await using project = await openTestProject()
    const { root, client } = project
    const { git, head, id, run, result } = await seedPublication(project)
    const base = head('main')
    await client.execution.pause(id)
    // Seed the durable reservation left between approval and publication.
    const approval = project.state.results.reserveApproval(result.ref, {
      actor: 'user',
      authorization: null,
    })
    const reopened = await project.reopen()
    const expectPending = async (target: string) => {
      expect((await reopened.execution.getState(id)).execution.status).toBe(
        'paused',
      )
      expect(await reopened.review.getResult(result.ref)).toMatchObject({
        ref: result.ref,
        approval,
        canApprove: false,
      })
      expect(project.state.results.get(run.id)).toMatchObject({
        mergeState: 'pending',
      })
      expect(project.state.results.get(run.id).commit).toBeUndefined()
      expect(head('main')).toBe(target)
      expect(git('ls-tree', 'main', '--', 'alpha.txt')).toBe('')
      expect(existsSync(join(root, 'alpha.txt'))).toBe(false)
      expect(existsSync(run.worktree)).toBe(true)
    }
    await expectPending(base)
    writeFileSync(join(root, 'unrelated.txt'), 'compatible target change\n')
    git('add', 'unrelated.txt')
    git('commit', '-qm', 'Advance target while publication is paused')
    const advanced = head('main')
    expect(advanced).not.toBe(base)
    await expectPending(advanced)
    await reopened.execution.resume(id)
    await waitForExecution(reopened, id, 'completed')
    const published = head('main')
    expect(head(`${published}^`)).toBe(advanced)
    expect(git('rev-list', 'main', `^${advanced}`).trim()).toBe(published)
    expect(git('show', `${published}:alpha.txt`)).toBe('approved\n')
    expect(git('show', `${published}:unrelated.txt`)).toBe(
      'compatible target change\n',
    )
    expect(project.state.results.get(run.id)).toMatchObject({
      commit: published,
      mergeState: 'merged',
    })
    expect((await reopened.review.getResult(result.ref)).approval).toEqual(
      approval,
    )
  },
  25000,
)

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

linux.each([
  [
    'an approved disjoint netlist stays pending when the captured target has newer RTL',
    false,
  ],
  [
    'refreshed disjoint netlist publishes to the captured target after a fresh Execute',
    true,
  ],
] as const)(
  '%s',
  async (_title, refresh) => {
    const oldRTL = 'module old_rtl; endmodule\n'
    const newRTL = 'module new_rtl; endmodule\n'
    const netlist = `// synthesized from\n${oldRTL}`
    const owner = 'chip.chip'
    const checks = ['dv', 'lint'] as const
    const entered = new Map<string, string>()
    const release = {
      dv: Promise.withResolvers<void>(),
      lint: Promise.withResolvers<void>(),
    }
    const t = await setup(
      `/bin/sh -c 'printf "// synthesized from\\n" > "$2"; cat "$1" >> "$2"' sh {rtl} {out}`,
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 3\n',
      step('netlist').replaceAll('netlist.txt', 'netlist.sv'),
      false,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        const check = checks.find((id) => request.step === `${id}.${id}`)
        if (!check || entered.has(check)) throw Error('Unexpected check turn.')
        entered.set(check, prompt)
        await release[check].promise
        return {
          text: JSON.stringify({
            errors: check === 'dv' ? ['Test failure'] : [],
          }),
          tokens: { input: 1, output: 1 },
        }
      },
    )
    try {
      const { c, git, observer, root, state } = t
      const gitText = (...args: string[]) =>
        git(...args)
          .toString()
          .trim()
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      writeFileSync(join(root, 'rtl.sv'), oldRTL)
      git('add', 'rtl.sv')
      git('commit', '-qm', 'test(rtl): seed synthesis input')
      const base = gitText('rev-parse', 'HEAD')
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Netlist input freshness fixture\n'
      for (const id of checks) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id },
          content: `${header}gate: manual
model: team/vendor/model
inputs: [netlist]
outputs: {${id}_report: {paths: [${id}.json]}}
tasks:
  - inspect:
      type: llm
      output_format: text
      read: [netlist]
      write: [{${id}_report: {from: response}}]
pass:
  - {kind: json, artifact: ${id}_report, select: $.errors, measure: length, operator: eq, value: 0}
---
<!-- inspect -->
Check the synthesized netlist.
<!-- /inspect -->
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id },
          content: `${header}steps: [${id}]
---
<!-- SYSTEM PROMPT -->
Check the assigned netlist only.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      const flowKey = { ...flow, kind: 'flow' } as const
      const flowDoc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: flowDoc.revision,
        content: `${header}stages: [chip, dv, lint]
sources:
  rtl: {paths: [rtl.sv]}
---
`,
      })
      const stepKey = { ...flow, kind: 'step' } as const
      const stepDoc = await c.workflow.getDefinition(stepKey)
      await c.workflow.saveDefinition({
        key: stepKey,
        revision: stepDoc.revision,
        content: stepDoc.content
          .replace('outputs:', 'inputs: [rtl]\noutputs:')
          .replace(
            'with: {out:',
            'read: [rtl]\n      with: {rtl: {artifact: rtl}, out:',
          ),
      })
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.steps[owner]?.status === 'waiting')
      const run = current().runs.find(({ stepId }) => stepId === owner)
      if (!run) throw Error('Missing netlist producer.')
      const stored = () => state.results.get(run.id)
      const original = await observer.review.getResult({ stepRunId: run.id })
      const rtlFingerprint = stored().inputs.rtl
      expect(rtlFingerprint).toBeTruthy()
      expect(await Bun.file(join(run.worktree, 'rtl.sv')).text()).toBe(oldRTL)
      expect(await Bun.file(join(run.worktree, 'netlist.sv')).text()).toBe(
        netlist,
      )
      const approval = await c.review.approve(original.ref)
      await until(() => entered.size === 2)
      const fork = current().forks?.[run.id]
      if (!fork) throw Error('Missing approved unpublished netlist.')
      const { revision: candidate } = fork
      const retained = `refs/q3studio/comparisons/${candidate}`
      expect(fork).toMatchObject({
        base,
        result: original.ref,
        workId: run.workId,
      })
      expect(gitText('rev-parse', `${candidate}^`)).toBe(base)
      expect(gitText('rev-parse', retained)).toBe(candidate)
      expect(gitText('show', '-s', '--format=%B', candidate)).toContain(
        `Execution: ${executionId}\nWork: ${run.workId}\nStep-Run: ${run.id}`,
      )
      expect(gitText('diff', '--name-only', base, candidate)).toBe('netlist.sv')
      expect(git('show', `${candidate}:netlist.sv`).toString()).toBe(netlist)
      expect(git('show', `${candidate}:rtl.sv`).toString()).toBe(oldRTL)
      expect(stored().mergeState).toBe('pending')
      expect(gitText('rev-parse', 'main')).toBe(base)
      for (const prompt of entered.values())
        expect(JSON.parse(prompt)).toMatchObject({
          workspace: { head_revision: candidate },
          assignment: {
            inputs: [
              {
                artifact_id: 'netlist',
                files: [{ path: 'netlist.sv', content: netlist }],
              },
            ],
          },
        })

      writeFileSync(join(root, 'rtl.sv'), newRTL)
      git('add', 'rtl.sv')
      git('commit', '-qm', 'fix(rtl): update synthesis input')
      const advanced = gitText('rev-parse', 'main')
      expect(gitText('diff', '--name-only', base, advanced)).toBe('rtl.sv')
      git('switch', '-qc', 'scratch', base)
      const draft = join(root, 'netlist.sv')
      writeFileSync(draft, 'staged user netlist\n')
      git('add', 'netlist.sv')
      writeFileSync(draft, 'unstaged user netlist\n')

      release.dv.resolve()
      await until(
        () =>
          current().state.steps[owner]?.reason === 'Target input changed: rtl',
      )
      await expect(c.review.approve(original.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Target input changed: rtl',
      })
      release.lint.resolve()
      await until(
        () => current().state.steps['lint.lint']?.status === 'waiting',
      )
      expect(current().target.branch).toBe('main')
      expect(gitText('rev-parse', 'main')).toBe(advanced)
      expect(git('show', 'main:rtl.sv').toString()).toBe(newRTL)
      expect(gitText('ls-tree', 'main', '--', 'netlist.sv')).toBe('')
      expect(gitText('rev-parse', 'HEAD')).toBe(base)
      expect(gitText('branch', '--show-current')).toBe('scratch')
      expect(git('show', ':netlist.sv').toString()).toBe(
        'staged user netlist\n',
      )
      expect(await Bun.file(draft).text()).toBe('unstaged user netlist\n')
      expect(stored()).toMatchObject({
        mergeState: 'pending',
        inputs: { rtl: rtlFingerprint },
        result: { approval },
      })
      expect(stored().commit).toBeUndefined()
      expect(current().forks?.[run.id]?.revision).toBe(candidate)
      expect(git('show', `${retained}:netlist.sv`).toString()).toBe(netlist)
      const failed = current().runs.find(({ stepId }) => stepId === 'dv.dv')
      if (!failed) throw Error('Missing failed DV reader.')
      expect(failed.status).toBe('failed')
      expect(await Bun.file(join(failed.worktree, 'dv.json')).text()).toBe(
        '{"errors":["Test failure"]}',
      )
      expect(gitText('ls-tree', 'main', '--', 'dv.json')).toBe('')
      if (!refresh) return

      // The replacement is a new execution, not a retry of the retained fork.
      const scratchIndex = gitText('ls-files', '--stage')
      await c.execution.pause(executionId)
      expect(
        (await observer.execution.getState(executionId)).execution.status,
      ).toBe('paused')
      git('switch', 'main')
      expect(gitText('rev-parse', 'HEAD')).toBe(advanced)
      const rtl = (
        await observer.execution.getResolvedFlow(executionId)
      ).artifacts.find(({ id }) => id === 'rtl')
      if (!rtl) throw Error('Missing captured RTL declaration.')
      const advancedInputs = fingerprint(root, rtl)
      expect(advancedInputs).not.toBe(rtlFingerprint)
      const preview = await c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: [owner] },
      })
      expect(preview.steps).toMatchObject([
        { stepId: owner, action: 'run', gate: 'manual', approval: false },
      ])
      const replacement = await c.execution.execute({ previewId: preview.id })
      expect(replacement.outcome).toBe('started')
      const refreshedId = replacement.executionId
      expect(refreshedId).not.toBe(executionId)
      git('switch', 'scratch')
      const expectScratch = async () => {
        expect(gitText('branch', '--show-current')).toBe('scratch')
        expect(gitText('rev-parse', 'HEAD')).toBe(base)
        expect(gitText('ls-files', '--stage')).toBe(scratchIndex)
        expect(git('show', ':netlist.sv').toString()).toBe(
          'staged user netlist\n',
        )
        expect(await Bun.file(draft).text()).toBe('unstaged user netlist\n')
        expect(await Bun.file(join(root, 'rtl.sv')).text()).toBe(oldRTL)
      }
      await expectScratch()
      const refreshed = () => state.executions.get(refreshedId)
      await until(() => refreshed().state.steps[owner]?.status === 'waiting')
      expect(refreshed().target).toEqual({ branch: 'main', commit: advanced })
      const runs = (
        await observer.execution.listStepRuns({
          executionId: refreshedId,
        })
      ).items
      expect(runs).toHaveLength(1)
      const [rerun] = runs
      if (!rerun) throw Error('Missing replacement netlist producer.')
      expect(rerun).toMatchObject({
        executionId: refreshedId,
        stepId: owner,
        revision: advanced,
        status: 'waiting',
      })
      expect(rerun.id).not.toBe(run.id)
      expect(rerun.workId).not.toBe(run.workId)
      expect(rerun.worktree).not.toBe(run.worktree)
      expect(
        (await observer.execution.getState(executionId)).execution.status,
      ).toBe('superseded')
      const refreshedNetlist = `// synthesized from\n${newRTL}`
      expect(await Bun.file(join(rerun.worktree, 'rtl.sv')).text()).toBe(newRTL)
      expect(fingerprint(rerun.worktree, rtl)).toBe(advancedInputs)
      expect(state.results.get(rerun.id).inputs.rtl).toBe(advancedInputs)
      expect(await Bun.file(join(rerun.worktree, 'netlist.sv')).text()).toBe(
        refreshedNetlist,
      )
      const ready = await observer.review.getResult({ stepRunId: rerun.id })
      expect(ready).toMatchObject({
        gate: 'manual',
        canApprove: true,
        approval: null,
      })
      expect(ready.ref).not.toEqual(original.ref)
      const [output] = ready.outputs
      if (!output) throw Error('Missing replacement netlist evidence.')
      expect(output.artifactId).toBe('netlist')
      await expect(
        observer.artifacts.getFileContent({
          ...output,
          path: 'netlist.sv',
        }),
      ).resolves.toMatchObject({ encoding: 'utf8', content: refreshedNetlist })
      await expect(c.review.approve(original.ref)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Result is no longer awaiting review.',
      })
      expect(gitText('rev-parse', 'main')).toBe(advanced)
      expect(gitText('ls-tree', 'main', '--', 'netlist.sv')).toBe('')
      const accepted = await c.review.approve(ready.ref)
      expect(accepted).toMatchObject({
        result: ready.ref,
        actor: 'user',
        authorization: null,
      })
      const published = gitText('rev-parse', 'main')
      expect(gitText('rev-list', '--parents', '-n1', published)).toBe(
        `${published} ${advanced}`,
      )
      expect(gitText('diff', '--name-only', advanced, published)).toBe(
        'netlist.sv',
      )
      expect(gitText('show', '-s', '--format=%B', published)).toContain(
        `Execution: ${refreshedId}\nWork: ${rerun.workId}\nStep-Run: ${rerun.id}`,
      )
      expect(git('show', `${published}:rtl.sv`).toString()).toBe(newRTL)
      expect(git('show', `${published}:netlist.sv`).toString()).toBe(
        refreshedNetlist,
      )
      expect(state.results.get(rerun.id)).toMatchObject({
        commit: published,
        inputs: { rtl: advancedInputs },
      })
      expect(
        (await observer.review.getResult({ stepRunId: rerun.id })).approval,
      ).toEqual(accepted)
      expect(
        (await observer.execution.getState(refreshedId)).execution.status,
      ).toBe('completed')
      await expectScratch()
      expect(stored()).toMatchObject({
        mergeState: 'pending',
        inputs: { rtl: rtlFingerprint },
        result: { approval },
      })
      expect(stored().commit).toBeUndefined()
      expect(current().forks?.[run.id]?.revision).toBe(candidate)
      expect(gitText('rev-parse', retained)).toBe(candidate)
      expect(git('show', `${retained}:netlist.sv`).toString()).toBe(netlist)
      expect(await Bun.file(join(failed.worktree, 'dv.json')).text()).toBe(
        '{"errors":["Test failure"]}',
      )
    } finally {
      release.dv.resolve()
      release.lint.resolve()
      await t.close()
    }
  },
  45000,
)

linux.each([
  'publish',
  'publish with legacy Git paths',
  'failed second step',
  'no-op goal',
  'stale input',
  'tracked continuation draft',
  'untracked continuation draft',
  'divergent continuation index',
  'rejected local approval',
  'managed HEAD lock',
  'managed bisect',
  'recover local acceptance',
  'recover publication',
] as const)(
  'same-work cross-stage acceptance keeps scoped commits unpublished until the goal (%s)',
  async (mode) => {
    const legacy = mode === 'publish with legacy Git paths'
    using _git = legacy ? legacyGitPaths() : undefined
    const fails = mode === 'failed second step'
    const noop = mode === 'no-op goal'
    const interrupted = mode === 'recover local acceptance'
    const interruptedMerge = mode === 'recover publication'
    const draftMode =
      mode.endsWith('continuation draft') ||
      mode === 'divergent continuation index'
    const marker =
      mode === 'managed HEAD lock'
        ? 'HEAD.lock'
        : mode === 'managed bisect'
          ? 'BISECT_START'
          : undefined
    const rejectApproval = mode === 'rejected local approval' || !!marker
    const producer = 'chip.chip'
    const consumer = 'verify.verify'
    const firstBytes = 'validated producer bytes\n'
    const secondBytes = `derived: ${firstBytes}`
    const partial = 'partial second-stage output\n'
    const oldBeta = 'committed target version\n'
    const draft = 'unapproved user draft\n'
    const secondScript = fails
      ? `printf "%s" "${partial}" > "$1"; exit 17`
      : noop
        ? 'test -f "$1"'
        : 'printf "derived: " > "$1"; cat alpha.txt >> "$1"'
    const t = await setup(
      `/bin/sh -c 'printf "%s" "${firstBytes}" > "$1"' sh {out}`,
      `    cwd: .
  consume:
    cmd: ${JSON.stringify(`/bin/sh -c '${secondScript}' sh {out}`)}
    cwd: .
`,
      step('alpha'),
      step('beta')
        .replace('outputs:', 'inputs: [alpha]\noutputs:')
        .replace('tool: lint', 'tool: consume\n      read: [alpha]'),
    )
    try {
      const { c, observer, git, root, state } = t
      const text = (...args: string[]) => git(...args).toString()
      const oid = (...args: string[]) => text(...args).trim()
      const targetBeta = join(root, 'beta.txt')
      const baselineInput = join(root, 'reference.txt')
      if (mode !== 'untracked continuation draft')
        writeFileSync(targetBeta, oldBeta)
      writeFileSync(baselineInput, 'original input\n')
      const flowKey = { ...flow, kind: 'flow' } as const
      if (rejectApproval) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'independent' },
          content: step('gamma'),
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'independent' },
          content:
            '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Independent control\nsteps: [independent]\n---\n',
        })
      }
      const flowDoc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: flowDoc.revision,
        content: flowDoc.content.replace(
          '\n---\n',
          `${rejectApproval ? '\n  - independent' : ''}\nsources:\n  reference: {paths: [reference.txt]}\n---\n`,
        ),
      })
      const consumerKey = { ...flow, kind: 'step', id: 'verify' } as const
      const consumerDoc = await c.workflow.getDefinition(consumerKey)
      await c.workflow.saveDefinition({
        key: consumerKey,
        revision: consumerDoc.revision,
        content: consumerDoc.content.replaceAll(
          '[alpha]',
          '[alpha, reference]',
        ),
      })
      git('add', 'reference.txt')
      if (existsSync(targetBeta)) git('add', 'beta.txt')
      git('commit', '-qm', 'test(workflow): seed target output')
      const base = oid('rev-parse', 'main')
      for (const check of await c.tools.check())
        if (check.status === 'untrusted')
          await c.workspace.trustExternalSource(check.source, check.revision)
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      const runFor = (stepId: string) =>
        current().runs.find((run) => run.stepId === stepId)
      await until(() => runFor(producer)?.status === 'waiting')
      const first = runFor(producer)
      if (!first) throw Error('Missing producer review.')
      if (legacy) {
        expect(oid('rev-parse', '--git-common-dir')).toBe('.git')
        expect(oid('rev-parse', '--git-path', 'objects')).toBe('.git/objects')
        expect(oid('-C', first.worktree, 'rev-parse', '--git-common-dir')).toBe(
          join(root, '.git'),
        )
        expect(() =>
          validateTicketCheckout(
            root,
            first.workId,
            first.worktree,
            first.revision,
          ),
        ).not.toThrow()

        // A real linked checkout at the expected path and revision still
        // fails both guards when its common directory belongs to another Git repo.
        const workId = 'foreign-fixture'
        const worktree = join(root, '.q3studio', 'state', 'worktrees', workId)
        const foreign = join(root, '.q3studio', 'foreign-fixture')
        git('clone', '--local', '--quiet', '--no-checkout', '.', foreign)
        git('-C', foreign, 'worktree', 'add', '-qd', worktree, first.revision)
        expect(() =>
          validateTicketCheckout(root, workId, worktree, first.revision),
        ).toThrow('The ticket checkout or revision changed.')
        expect(() =>
          advanceWorkCheckout(
            root,
            { ...first, workId, worktree },
            first.revision,
            new Map(),
            undefined,
            true,
          ),
        ).toThrow('Managed work registration changed.')
      }
      const reviewed = join(first.worktree, 'alpha.txt')
      expect(runFor(consumer)).toBeUndefined()
      const workNote = join(first.worktree, 'work-note.txt')
      writeFileSync(workNote, 'staged work draft\n')
      git('-C', first.worktree, 'add', 'work-note.txt')
      writeFileSync(workNote, 'unstaged work draft\n')
      const firstRef = (
        await observer.review.getResult({ stepRunId: first.id })
      ).ref
      const localBeta = join(first.worktree, 'beta.txt')
      if (draftMode) {
        if (mode === 'divergent continuation index') {
          writeFileSync(localBeta, 'staged continuation draft\n')
          git('-C', first.worktree, 'add', 'beta.txt')
        }
        writeFileSync(localBeta, draft)
      }
      if (rejectApproval) {
        const admin = oid(
          '-C',
          first.worktree,
          'rev-parse',
          '--absolute-git-dir',
        )
        const sentinel = marker && join(admin, marker)
        const markerBytes = `external ${marker ?? ''}\n`
        if (sentinel) writeFileSync(sentinel, markerBytes, { flag: 'wx' })
        else {
          writeFileSync(reviewed, 'staged producer draft\n')
          git('-C', first.worktree, 'add', 'alpha.txt')
          writeFileSync(reviewed, firstBytes)
        }
        const index = join(admin, 'index')
        const head = join(admin, 'HEAD')
        const priorIndex = readFileSync(index)
        const priorHead = readFileSync(head)
        const failure = await c.review.approve(firstRef).then(
          () => null,
          (error: unknown) => error,
        )
        expect(state.integration.pending()).toBeNull()
        expect(failure).toMatchObject({
          code: 'CONFLICT',
          ...(marker ? { message: expect.stringContaining(marker) } : {}),
        })
        expect((await observer.review.getResult(firstRef)).approval).toBeNull()
        expect(runFor(consumer)).toBeUndefined()
        expect(oid('-C', first.worktree, 'rev-parse', 'HEAD')).toBe(base)
        expect(readFileSync(index)).toEqual(priorIndex)
        expect(readFileSync(head)).toEqual(priorHead)
        if (!sentinel)
          expect(text('-C', first.worktree, 'show', ':alpha.txt')).toBe(
            'staged producer draft\n',
          )
        expect(await Bun.file(reviewed).text()).toBe(firstBytes)
        expect(await Bun.file(workNote).text()).toBe('unstaged work draft\n')
        await until(
          () => runFor('independent.independent')?.status === 'waiting',
        )
        const independent = runFor('independent.independent')
        if (!independent) throw Error('Missing independent control.')
        await c.review.approve(state.results.get(independent.id).result.ref)
        expect(text('show', 'main:gamma.txt')).toBe(firstBytes)
        if (sentinel) {
          expect(readFileSync(sentinel, 'utf8')).toBe(markerBytes)
          expect(readFileSync(index)).toEqual(priorIndex)
          expect(readFileSync(head)).toEqual(priorHead)
          unlinkSync(sentinel)
        } else
          git('-C', first.worktree, 'restore', '--staged', '--', 'alpha.txt')
        const opened = ProjectState.open(root)
        try {
          expect(recoverIntegration(root, opened)).toBe(true)
          expect(opened.integration.pending()).toBeNull()
          expect(opened.results.get(first.id).result.approval).toBeNull()
        } finally {
          opened.close()
        }
        expect(runFor(consumer)).toBeUndefined()
        expect((await c.review.approve(firstRef)).result).toEqual(firstRef)
        await until(() => runFor(consumer)?.status === 'waiting')
        const goal = runFor(consumer)
        if (!goal) throw Error('Missing goal after explicit retry.')
        await c.review.approve(state.results.get(goal.id).result.ref)
        await until(
          () => state.results.get(goal.id).mergeState === 'merged',
        ).catch(() => {
          throw Error(
            current().state.steps[consumer]?.reason ?? 'Goal not published.',
          )
        })
        expect(text('show', 'main:alpha.txt')).toBe(firstBytes)
        expect(text('show', 'main:beta.txt')).toBe(secondBytes)
        expect(text('show', 'main:gamma.txt')).toBe(firstBytes)
        expect(await Bun.file(workNote).text()).toBe('unstaged work draft\n')
        return
      }
      // Crash-window fault injection: let Git and the intent advance, but
      // prevent the final SQLite transaction from retiring the journal.
      async function interrupt(
        phase: 'accept' | 'publish',
        ref: typeof firstRef,
      ) {
        const db = new Database(
          join(root, '.q3studio', 'state', 'project.sqlite'),
        )
        try {
          db.run(`CREATE TRIGGER hold_work_intent BEFORE DELETE ON integration_intent
            WHEN json_extract(OLD.record, '$.work.phase') = '${phase}'
            BEGIN SELECT RAISE(FAIL,'interrupted work checkpoint'); END`)
          await expect(c.review.approve(ref)).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          })
          expect(state.integration.pending()?.work?.phase).toBe(phase)
        } finally {
          db.run('DROP TRIGGER IF EXISTS hold_work_intent')
          db.close()
        }
        const opened = ProjectState.open(root)
        try {
          if (phase === 'accept') {
            writeFileSync(reviewed, 'changed during interruption\n')
            expect(recoverIntegration(root, opened)).toBe(false)
            expect(opened.integration.pending()?.work?.phase).toBe(phase)
            expect(oid('rev-parse', 'main')).toBe(base)
            expect(await Bun.file(reviewed).text()).toBe(
              'changed during interruption\n',
            )
            writeFileSync(reviewed, firstBytes)
          }
          expect(recoverIntegration(root, opened)).toBe(true)
          expect(opened.integration.pending()).toBeNull()
          expect(recoverIntegration(root, opened)).toBe(true)
          const approval = opened.results.get(ref.stepRunId).result.approval
          if (!approval) throw Error('Approval was not recovered.')
          return approval
        } finally {
          opened.close()
        }
      }
      const firstApproval = interrupted
        ? await interrupt('accept', firstRef)
        : await c.review.approve(firstRef)
      if (interrupted) {
        expect(oid('rev-parse', 'main')).toBe(base)
        await c.execution.pause(executionId)
        await c.execution.resume(executionId)
      }
      expect(firstApproval).toMatchObject({ actor: 'user', result: firstRef })

      // Local acceptance should release the dependent without advancing main.
      expect(oid('rev-parse', 'main')).toBe(base)
      expect(existsSync(join(root, 'alpha.txt'))).toBe(false)
      if (draftMode) {
        await until(() => {
          const status = runFor(consumer)?.status
          return status === 'blocked' || status === 'waiting'
        })
        const blocked = runFor(consumer)
        if (!blocked) throw Error('Missing blocked continuation.')
        expect(blocked.status).toBe('blocked')
        expect(blocked.workId).toBe(first.workId)
        expect(state.tools.invocations(blocked.id)).toEqual([])
        expect(current().state.steps[consumer]?.reason).toContain('beta.txt')
        expect(await Bun.file(localBeta).text()).toBe(draft)
        if (mode === 'divergent continuation index') {
          expect(text('-C', first.worktree, 'show', ':beta.txt')).toBe(
            'staged continuation draft\n',
          )
          git('-C', first.worktree, 'restore', '--staged', '--', 'beta.txt')
        }
        if (mode === 'untracked continuation draft') unlinkSync(localBeta)
        else writeFileSync(localBeta, oldBeta)
        expect(state.tools.invocations(blocked.id)).toEqual([])
        await c.execution.pause(executionId)
        await c.execution.resume(executionId)
        await until(() => runFor(consumer)?.status === 'waiting')
        expect(runFor(consumer)?.id).toBe(blocked.id)
        expect(await Bun.file(localBeta).text()).toBe(secondBytes)
        await c.review.approve(state.results.get(blocked.id).result.ref)
        expect(text('show', 'main:beta.txt')).toBe(secondBytes)
        expect(await Bun.file(workNote).text()).toBe('unstaged work draft\n')
        expect(text('-C', first.worktree, 'show', ':work-note.txt')).toBe(
          'staged work draft\n',
        )
        return
      }
      expect(await Bun.file(targetBeta).text()).toBe(oldBeta)
      await until(
        () => runFor(consumer)?.status === (fails ? 'failed' : 'waiting'),
      )
      const second = runFor(consumer)
      if (!second) throw Error('Missing cross-stage continuation.')
      expect(second.id).not.toBe(first.id)
      expect(second).toMatchObject({
        executionId,
        workId: first.workId,
        worktree: first.worktree,
      })
      expect(oid('-C', second.worktree, 'rev-parse', 'HEAD')).toBe(
        second.revision,
      )
      const firstCommit = second.revision
      const retained = (runId: string) =>
        oid('for-each-ref', '--format=%(objectname)', 'refs/q3studio/')
          .split('\n')
          .filter(Boolean)
          .find((commit) =>
            text('show', '-s', '--format=%B', commit).includes(
              `Step-Run: ${runId}`,
            ),
          )
      const scoped = (
        commit: string,
        parent: string,
        path: string,
        id: string,
      ) => {
        expect(oid('rev-list', '--parents', '--no-walk', commit)).toBe(
          `${commit} ${parent}`,
        )
        expect(oid('diff', '--name-only', parent, commit)).toBe(path)
        expect(text('show', '-s', '--format=%B', commit)).toContain(
          `Execution: ${executionId}\nWork: ${first.workId}\nStep-Run: ${id}`,
        )
      }
      expect(retained(first.id)).toBe(firstCommit)
      scoped(firstCommit, base, 'alpha.txt', first.id)
      expect(text('show', `${firstCommit}:alpha.txt`)).toBe(firstBytes)
      expect(await Bun.file(join(second.worktree, 'alpha.txt')).text()).toBe(
        firstBytes,
      )
      expect(text('-C', second.worktree, 'show', ':work-note.txt')).toBe(
        'staged work draft\n',
      )
      expect(await Bun.file(workNote).text()).toBe('unstaged work draft\n')
      const secondPath = join(second.worktree, 'beta.txt')
      if (fails) {
        expect(await Bun.file(secondPath).text()).toBe(partial)
        expect(retained(second.id)).toBeUndefined()
        expect(oid('rev-parse', 'main')).toBe(base)
        expect(existsSync(join(root, 'alpha.txt'))).toBe(false)
        expect(await Bun.file(targetBeta).text()).toBe(oldBeta)
        expect(
          (await c.execution.preview({ flow })).steps.map(
            ({ action }) => action,
          ),
        ).toEqual(['run', 'run'])
        return
      }

      expect(await Bun.file(secondPath).text()).toBe(
        noop ? oldBeta : secondBytes,
      )
      const secondRef = (
        await observer.review.getResult({ stepRunId: second.id })
      ).ref
      if (noop) {
        const approved = await c.review.approve(secondRef)
        expect(approved.result).toEqual(secondRef)
        expect(oid('rev-list', 'main', `^${base}`)).toBe(firstCommit)
        expect(state.results.get(second.id).mergeState).toBe('merged')
        expect(retained(second.id)).toBeUndefined()
        expect(await Bun.file(targetBeta).text()).toBe(oldBeta)
        return
      }
      if (mode === 'stale input') {
        writeFileSync(baselineInput, 'different input\n')
        git('add', 'reference.txt')
        git('commit', '-qm', 'fix(workflow): change captured input')
        const advanced = oid('rev-parse', 'main')
        const approved = await c.review.approve(secondRef)
        expect(current().state.steps[consumer]?.reason).toBe(
          'Target input changed: reference',
        )
        expect(state.results.get(first.id).mergeState).toBe('pending')
        expect(state.results.get(second.id)).toMatchObject({
          mergeState: 'pending',
          result: { approval: approved },
        })
        expect(retained(second.id)).toBeDefined()
        expect(oid('rev-parse', 'main')).toBe(advanced)
        expect(await Bun.file(targetBeta).text()).toBe(oldBeta)
        return
      }
      if (interruptedMerge) {
        const approved = await interrupt('publish', secondRef)
        expect(state.results.get(first.id)).toMatchObject({
          mergeState: 'merged',
          result: { approval: firstApproval },
        })
        expect(state.results.get(second.id)).toMatchObject({
          mergeState: 'merged',
          result: { approval: approved },
        })
        expect(text('show', 'main:alpha.txt')).toBe(firstBytes)
        expect(text('show', 'main:beta.txt')).toBe(secondBytes)
        return
      }
      writeFileSync(targetBeta, draft)
      const note = join(root, 'notes.txt')
      writeFileSync(note, 'unrelated local note\n')
      const secondApproval = await c.review.approve(secondRef)
      expect(secondApproval).toMatchObject({ actor: 'user', result: secondRef })
      const secondCommit = retained(second.id)
      if (!secondCommit) throw Error('Missing retained second STEP commit.')
      scoped(secondCommit, firstCommit, 'beta.txt', second.id)
      expect(text('show', `${secondCommit}:alpha.txt`)).toBe(firstBytes)
      expect(text('show', `${secondCommit}:beta.txt`)).toBe(secondBytes)
      expect(oid('rev-parse', 'main')).toBe(base)
      expect(await Bun.file(targetBeta).text()).toBe(draft)
      expect(existsSync(join(root, 'alpha.txt'))).toBe(false)
      expect((await observer.review.getResult(firstRef)).approval).toEqual(
        firstApproval,
      )
      expect((await observer.review.getResult(secondRef)).approval).toEqual(
        secondApproval,
      )

      writeFileSync(targetBeta, oldBeta)
      await until(
        () =>
          state.results.get(second.id).mergeState === 'merged' &&
          state.results.get(first.id).mergeState === 'merged',
      ).catch(() => {
        throw Error(
          `Work publication did not settle: ${current().state.steps[consumer]?.reason}`,
        )
      })
      const accepted = oid('rev-list', 'main', `^${base}`)
        .split('\n')
        .filter((commit) =>
          text('show', '-s', '--format=%B', commit).includes('Step-Run:'),
        )
      expect(accepted).toEqual([secondCommit, firstCommit])
      expect(text('show', 'main:alpha.txt')).toBe(firstBytes)
      expect(text('show', 'main:beta.txt')).toBe(secondBytes)
      expect(await Bun.file(note).text()).toBe('unrelated local note\n')
      expect((await observer.review.getResult(firstRef)).approval).toEqual(
        firstApproval,
      )
      expect((await observer.review.getResult(secondRef)).approval).toEqual(
        secondApproval,
      )
    } finally {
      await t.close()
    }
  },
  45000,
)
