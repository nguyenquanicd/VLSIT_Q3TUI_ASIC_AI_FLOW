import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectClient } from '../../../../src/api/client'

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  })
}

// Both the integration test and the compiled server use this disposable project.
export function prepareChipFixture(root: string) {
  const local = join(root, '.q3studio')
  for (const kind of ['flows', 'stages', 'steps'])
    cpSync(join(import.meta.dir, kind), join(local, kind), { recursive: true })
  writeFileSync(join(root, 'chip.sv'), 'module chip;\nendmodule\n')
  const lint = `/bin/sh -c 'set -e; grep -Fxq "module chip;" chip.sv; grep -Fxq endmodule chip.sv; echo "chip PASS" > lint.txt'`
  const report = `/bin/sh -c 'set -e; echo "<!-- section: lint -->" > report.md; echo "# Lint" >> report.md; cat lint.txt >> report.md'`
  writeFileSync(
    join(local, 'config.yaml'),
    `tools:
  lint:
    cmd: ${JSON.stringify(lint)}
    cwd: .
  report:
    cmd: ${JSON.stringify(report)}
    cwd: .
`,
  )
  git(root, 'init', '-qb', 'main')
  git(root, 'config', 'user.name', 'Fixture')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(
    root,
    'add',
    'chip.sv',
    '.q3studio/flows',
    '.q3studio/stages',
    '.q3studio/steps',
    '.q3studio/config.yaml',
  )
  git(root, 'commit', '-qm', 'Seed chip fixture')
}

export async function checkChipFixture(root: string, client: ProjectClient) {
  const flow = { source: { kind: 'project' as const }, id: 'chip' }
  await client.workflow.selectFlow(flow)
  const { tools, workspace, execution, review } = client
  const pending = await tools.check()
  assert.deepEqual(pending.map((c) => c.tool).sort(), ['lint', 'report'])
  for (const check of pending) {
    if (check.status !== 'untrusted') throw Error(JSON.stringify(check))
    assert.equal(check.source, `tool:${check.tool}`)
    await workspace.trustExternalSource(check.source, check.revision)
  }
  const checks = await tools.check()
  assert.deepEqual(checks.map((c) => c.tool).sort(), ['lint', 'report'])
  for (const check of checks)
    assert.equal(check.status, 'ready', JSON.stringify(check))
  const preview = await execution.preview({ flow })
  const base = git(root, 'rev-parse', 'HEAD').trim()
  assert.deepEqual(preview.blockers, [])
  assert.deepEqual(
    preview.steps.map((s) => s.action),
    ['run', 'run'],
  )
  const { executionId } = await execution.execute({ previewId: preview.id })
  async function settled() {
    const deadline = Date.now() + 30000
    while (true) {
      const state = await execution.getState(executionId)
      if (state.execution.status !== 'running') return state
      if (Date.now() >= deadline) throw Error(JSON.stringify(state.steps))
      await Bun.sleep(100)
    }
  }
  let lint: { workId: string; worktree: string; commit: string } | undefined
  for (const [id, path, contents] of [
    ['verify.lint', 'lint.txt', 'chip PASS\n'],
    [
      'verify.report',
      'report.md',
      '<!-- section: lint -->\n# Lint\nchip PASS\n',
    ],
  ] as const) {
    const state = await settled()
    const step = state.steps[id]
    assert.equal(step?.status, 'waiting', JSON.stringify(state.steps))
    const stepRunId = step?.currentRunId
    assert.ok(stepRunId)
    const run = await execution.getStepRun(stepRunId)
    const calls = (await execution.listInvocations({ stepRunId })).items
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.type, 'tool')
    assert.equal(calls[0]?.status, 'completed')
    const call = calls[0]?.toolCallIds[0]
    assert.ok(call)
    assert.equal((await tools.getCall(call)).exitCode, 0)
    const result = await review.getResult({ stepRunId })
    assert.equal(result.stepId, id)
    assert.equal(result.gate, 'manual')
    assert.equal(result.approval, null)
    assert.deepEqual(
      (await review.getChecks(result.ref))
        .map((c) => [c.check.kind, c.status])
        .sort(),
      [
        ['exists', 'passed'],
        ['tool', 'passed'],
      ],
    )
    if (id === 'verify.lint') {
      assert.equal(state.steps['verify.report']?.currentRunId, null)
    } else {
      assert.ok(lint)
      assert.equal(run.workId, lint.workId)
      assert.equal(run.worktree, lint.worktree)
      assert.equal(run.revision, lint.commit)
      assert.equal(result.review.remaining, 1)
      await assert.rejects(review.approve(result.ref), { code: 'BLOCKED' })
      const ready = await review.confirmAll(result.ref)
      assert.equal(ready.canApprove, true)
      assert.equal(ready.approval, null)
    }
    assert.equal(existsSync(join(root, path)), false)
    assert.equal((await review.approve(result.ref)).actor, 'user')
    if (id === 'verify.lint') {
      const commit = git(run.worktree, 'rev-parse', 'HEAD').trim()
      assert.notEqual(commit, base)
      assert.equal(git(run.worktree, 'rev-parse', 'HEAD^').trim(), base)
      assert.equal(git(run.worktree, 'show', `HEAD:${path}`), contents)
      assert.equal(
        git(run.worktree, 'diff', '--name-only', base, commit).trim(),
        path,
      )
      assert.equal(git(root, 'rev-parse', 'HEAD').trim(), base)
      assert.equal(existsSync(join(root, path)), false)
      lint = { workId: run.workId, worktree: run.worktree, commit }
    }
  }
  const final = await settled()
  assert.equal(final.execution.status, 'completed', JSON.stringify(final.steps))
  for (const step of Object.values(final.steps))
    assert.equal(step.status, 'completed')
  assert.equal(git(root, 'rev-parse', 'HEAD^^').trim(), base)
  assert.equal(
    git(root, 'diff', '--name-only', base, 'HEAD^').trim(),
    'lint.txt',
  )
  assert.equal(
    git(root, 'diff', '--name-only', 'HEAD^', 'HEAD').trim(),
    'report.md',
  )
  assert.equal(git(root, 'show', 'HEAD:lint.txt'), 'chip PASS\n')
  assert.equal(
    git(root, 'show', 'HEAD:report.md'),
    '<!-- section: lint -->\n# Lint\nchip PASS\n',
  )
  assert.equal(await Bun.file(join(root, 'lint.txt')).text(), 'chip PASS\n')
  assert.equal(
    await Bun.file(join(root, 'report.md')).text(),
    '<!-- section: lint -->\n# Lint\nchip PASS\n',
  )
  assert.deepEqual(
    (await execution.preview({ flow })).steps.map((s) => s.action),
    ['reuse', 'reuse'],
  )
}
