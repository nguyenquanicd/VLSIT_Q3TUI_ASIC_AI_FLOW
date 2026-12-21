import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedStep,
} from '../../src/api/workflow'
import { capture } from '../../src/server/artifacts/evidence'
import {
  applyEdit,
  edits,
  selectionEvidence,
} from '../../src/server/artifacts/manual'
import { ProjectState } from '../../src/server/persistence/project-state'
import { prepareWorktree } from '../../src/server/workspace/worktrees'

const linux = test.skipIf(process.platform !== 'linux')
let root: string, state: ProjectState, base: string
const key = { id: 'demo', source: { kind: 'project' as const } }
const step: ResolvedStep = {
  id: 'stage.edit',
  definition: { kind: 'step', ...key },
  path: 'STEP.md',
  displayName: 'Edit',
  parameters: {},
  outputs: ['out'],
  modifies: ['src'],
  inputs: [],
  gate: 'manual',
  model: null,
  tasks: [],
  taskFlow: { runner: 'builtin', invocations: [] },
  checks: [],
}
const output: ResolvedArtifact = {
  id: 'out',
  source: { kind: 'output', stepId: step.id, mode: 'create' },
  paths: ['*.txt'],
  excludes: ['ignored.txt'],
  modifiers: [],
  consumers: [],
}
const src: ResolvedArtifact = {
  id: 'src',
  source: { kind: 'supplied', writable: true },
  paths: ['source'],
  excludes: [],
  modifiers: [step.id],
  consumers: [],
}
const flow: ResolvedFlow = {
  key,
  displayName: 'Demo',
  dependencies: [],
  artifacts: [output, src],
  stages: [
    {
      id: 'stage',
      definition: { kind: 'stage', ...key },
      displayName: 'Stage',
      steps: [step],
      parameters: {},
    },
  ],
}
function git(...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
  )
  return execFileSync('git', args, {
    cwd: root,
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  }).trim()
}
function put(name: string, value: string, dir = root) {
  writeFileSync(join(dir, name), value)
}
beforeEach(() => {
  if (process.platform !== 'linux') return
  root = mkdtempSync(join(tmpdir(), 'q3-manual-'))
  state = ProjectState.open(root)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  for (const file of ['a.txt', 'b.txt', 'other', 'source']) put(file, 'base')
  git('add', 'a.txt', 'b.txt', 'other', 'source')
  base = git(
    'commit-tree',
    git('write-tree'),
    '-m',
    'test(manual): prepare fixture',
  )
  git('update-ref', 'refs/heads/main', base)
})
afterEach(() => {
  if (process.platform !== 'linux') return
  state.close()
  rmSync(root, { recursive: true, force: true })
})
async function pending() {
  const [result] = await edits(root, state, flow)
  if (!result) throw Error('Missing manual edit')
  return result
}
linux(
  'stable target diff coalesces by owner and preserves staging on partial import',
  async () => {
    put('a.txt', 'stage')
    git('add', 'a.txt')
    put('a.txt', 'draft')
    put('source', 'modified')
    put('ignored.txt', 'ignored')
    put('.env.txt', 'private')
    put('new file.txt', 'new')
    const edit = await pending()
    expect(edit.changes.map((c) => c.path)).toEqual([
      'a.txt',
      'new file.txt',
      'source',
    ])
    expect(edit.changes[0]?.patch).toContain('+draft')
    expect((await pending()).revision).toBe(edit.revision)
    expect(
      await applyEdit(root, state, flow, { ...edit, action: 'use_committed' }),
    ).toBeNull()
    const result = await applyEdit(root, state, flow, {
      ...edit,
      action: 'import',
      paths: ['a.txt', 'new file.txt'],
    })
    if (!result) throw Error()
    await result.finish()
    expect(git('rev-parse', 'HEAD')).toBe(base)
    expect(git('-C', result.directory, 'rev-parse', 'HEAD')).toBe(base)
    expect(git('show', `${result.commit}:a.txt`)).toBe('draft')
    expect(git('show', `${result.commit}:source`)).toBe('base')
    expect(git('show', ':a.txt')).toBe('stage')
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('draft')
    expect(result.inputs?.src).toBe(
      capture(root, result.directory, src).revision,
    )
    expect(
      git('for-each-ref', '--format=%(objectname)', 'refs/q3studio/manual'),
    ).toBe(result.commit)
  },
)
linux(
  'rejects unknown selections, stale staging, changed drafts and links',
  async () => {
    put('a.txt', 'draft')
    const edit = await pending()
    await expect(
      applyEdit(root, state, flow, {
        ...edit,
        action: 'move',
        paths: ['other'],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    git('add', 'a.txt')
    await expect(
      applyEdit(root, state, flow, {
        ...edit,
        action: 'import',
        paths: ['a.txt'],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const next = await pending()
    put('a.txt', 'newer')
    const currentRevision = (await pending()).revision
    await expect(
      applyEdit(root, state, flow, {
        ...next,
        action: 'move',
        paths: ['a.txt'],
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: {
        target: { kind: 'manual_edit', id: next.id, revision: next.revision },
        currentRevision,
      },
    })
    symlinkSync('other', join(root, 'link.txt'))
    await expect(edits(root, state, flow)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
  },
)
linux(
  'move restores only selected paths after durability and keeps unrelated staging',
  async () => {
    put('other', 'staged')
    put('a.txt', 'changed')
    put('new.txt', 'new')
    unlinkSync(join(root, 'b.txt'))
    git('add', 'other', 'a.txt', 'b.txt')
    const edit = await pending()
    const result = await applyEdit(root, state, flow, {
      ...edit,
      action: 'move',
      paths: ['a.txt', 'b.txt', 'new.txt'],
    })
    if (!result) throw Error()
    expect(result.deleted).toEqual(['b.txt'])
    expect(existsSync(join(root, 'new.txt'))).toBe(true)
    expect(existsSync(join(result.directory, 'b.txt'))).toBe(false)
    await result.finish()
    expect(
      git('status', '--porcelain', '--', 'a.txt', 'b.txt', 'new.txt'),
    ).toBe('')
    expect(git('show', ':other')).toBe('staged')
    expect(git('rev-parse', 'HEAD')).toBe(base)
  },
)
linux('finish refuses drift of either source or durable copy', async () => {
  put('a.txt', 'draft')
  const result = await applyEdit(root, state, flow, {
    ...(await pending()),
    action: 'move',
    paths: ['a.txt'],
  })
  if (!result) throw Error()
  put('.git/index.lock', 'other writer')
  await expect(result.finish()).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(readFileSync(join(root, '.git/index.lock'), 'utf8')).toBe(
    'other writer',
  )
  unlinkSync(join(root, '.git/index.lock'))
  put('a.txt', 'newer')
  await expect(result.finish()).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('newer')
  put('a.txt', 'draft')
  put('a.txt', 'different', result.directory)
  await expect(result.finish()).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('draft')
})
linux(
  'partial managed edits retain recorded output and leave other drafts pending',
  async () => {
    const worktree = await prepareWorktree(root, 'work', base)
    put('a.txt', 'engine', worktree)
    put('b.txt', 'recorded', worktree)
    const prior = capture(root, worktree, output)
    const input = capture(root, worktree, src)
    const scope = { type: 'all' as const }
    state.executions.start({
      flow,
      settingsHash: 'fixture-settings',
      definitionsHash: 'fixture-definitions',
      target: { branch: 'main', commit: base },
      activities: [],
      capacity: 1,
      version: 0,
      preview: {
        flow: key,
        id: 'p',
        mode: 'default',
        scope,
        force: false,
        steps: [],
        blockers: [],
      },
      state: {
        execution: {
          id: 'exec',
          status: 'waiting',
          mode: 'default',
          flow: key,
          scope,
          startedAt: 'now',
          finishedAt: null,
          progress: {
            total: 1,
            waiting: 1,
            running: 0,
            skipped: 0,
            completed: 0,
            pending: 0,
            paused: 0,
            failed: 0,
            blocked: 0,
          },
        },
        steps: {
          'stage.edit': {
            status: 'waiting',
            currentRunId: 'run',
            freshness: 'fresh',
            reused: false,
          },
        },
        delegation: [],
      },
      runs: [
        {
          id: 'run',
          executionId: 'exec',
          workId: 'work',
          worktree,
          stepId: step.id,
          revision: base,
          status: 'waiting',
          startedAt: 'now',
          finishedAt: null,
          freshness: 'fresh',
        },
      ],
    })
    state.results.put({
      flow: key,
      workId: 'work',
      executionId: 'exec',
      inputs: {},
      items: [],
      checks: [],
      approvable: true,
      evidence: [prior, input],
      result: {
        ref: { stepRunId: 'run', revision: 'result' },
        stepId: step.id,
        gate: 'manual',
        outputs: [
          { flow: key, artifactId: 'out', revision: prior.revision },
          { flow: key, artifactId: 'src', revision: input.revision },
        ],
        approval: null,
        canApprove: false,
        repairStarted: false,
        blockingTickets: [],
        review: { total: 0, remaining: 0, byArtifact: [] },
      },
    })
    expect(await edits(root, state, flow)).toEqual([])
    put('a.txt', 'manual', worktree)
    const expected = capture(root, worktree, output)
    put('new.txt', 'not selected', worktree)
    unlinkSync(join(worktree, 'b.txt'))
    const edit = await pending()
    expect(edit.source).toEqual({ kind: 'worktree', workId: 'work' })
    expect(edit.changes[0]?.patch).toContain('-engine')
    const result = await applyEdit(root, state, flow, {
      ...edit,
      action: 'commit',
      paths: ['a.txt'],
    })
    if (!result) throw Error()
    expect(result.sourceRunId).toBe('run')
    expect(result.unselected).toEqual(['b.txt', 'new.txt'])
    expect(
      selectionEvidence(
        prior,
        capture(root, worktree, output),
        result.unselected ?? [],
      ),
    ).toEqual(expected)
    expect(git('show', `${result.commit}:a.txt`)).toBe('manual')
    expect(git('show', `${result.commit}:b.txt`)).toBe('recorded')
    expect(git('ls-tree', result.commit, '--', 'new.txt')).toBe('')
    expect(git('-C', worktree, 'rev-parse', 'HEAD')).toBe(base)
    expect(existsSync(join(worktree, 'b.txt'))).toBe(false)
    expect(readFileSync(join(worktree, 'new.txt'), 'utf8')).toBe('not selected')
  },
)
