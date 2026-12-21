import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import { newFiles, untracked } from '../../src/server/workspace/generated'
import { discoverProject } from '../../src/server/workspace/project'
import {
  prepareTicketRevision,
  prepareWorktree,
  removeMergedWorktree,
} from '../../src/server/workspace/worktrees'

let root: string
let first: string
let second: string

function git(cwd: string, args: string[], input = '') {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
  )
  return execFileSync('git', args, {
    cwd,
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    input,
    encoding: 'utf8',
  }).trim()
}
function snapshot(text: string, parent?: string) {
  const blob = (value: string) =>
    git(root, ['hash-object', '-w', '--stdin'], value)
  const attrs = blob('top.v filter=unsafe\n')
  const file = blob(text)
  const tree = git(
    root,
    ['mktree'],
    `100644 blob ${attrs}\t.gitattributes\n100644 blob ${file}\ttop.v\n`,
  )
  const person = 'Fixture <fixture@example.invalid> 1700000000 +0000'
  return git(
    root,
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author ${person}\ncommitter ${person}\n\nFixture\n`,
  )
}
function pathFor(id: string, project = root) {
  return join(project, '.q3studio', 'state', 'worktrees', id)
}
beforeEach(async () => {
  root = await realpath(mkdtempSync(join(tmpdir(), 'q3 worktrees-')))
  mkdirSync(join(root, '.q3studio'))
  git(root, ['init', '-q', '-b', 'main'])
  first = snapshot('first\n')
  second = snapshot('second\n')
  git(root, ['update-ref', 'refs/heads/main', second])
  writeFileSync(join(root, 'top.v'), 'dirty')
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

async function mergedWork() {
  const workId = 'merged'
  const worktree = await prepareWorktree(root, workId, second)
  const run: StepRun = {
    id: 'approved',
    executionId: 'execution',
    stepId: 'rtl.lint',
    workId,
    worktree,
    revision: second,
    status: 'completed',
    freshness: 'fresh',
    startedAt: '2026-01-01T00:00:00Z',
    finishedAt: '2026-01-01T00:00:01Z',
  }
  const remove = (generated?: Record<string, string>) =>
    removeMergedWorktree(
      root,
      run,
      'main',
      [second],
      new Map(),
      () => {},
      generated,
    )
  return { worktree, run, remove }
}

test('merged cleanup accepts only unchanged generated files and handles a missing checkout twice', async () => {
  const { worktree, remove } = await mergedWork()
  const before = untracked(worktree)
  writeFileSync(join(worktree, 'sim.vcd'), 'tool data')
  const generated = newFiles(worktree, before)
  await expect(remove()).rejects.toThrow()
  await remove(generated)
  expect(existsSync(worktree)).toBe(false)
  await remove(generated)
  expect(readFileSync(join(root, 'top.v'), 'utf8')).toBe('dirty')
}, 30000)

test('merged cleanup retains later edits, staging, ignored data and redirected paths', async () => {
  const { worktree, remove, run } = await mergedWork()
  const before = untracked(worktree)
  const file = join(worktree, 'sim.vcd')
  writeFileSync(file, 'simulation')
  const generated = newFiles(worktree, before)
  writeFileSync(file, 'manual edit')
  await expect(remove(generated)).rejects.toThrow()
  expect(readFileSync(file, 'utf8')).toBe('manual edit')
  rmSync(file)
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'draft\n')
  writeFileSync(join(worktree, 'draft'), 'ignored')
  await expect(remove()).rejects.toThrow()
  rmSync(join(worktree, 'draft'))
  writeFileSync(join(worktree, 'top.v'), 'unstaged')
  await expect(remove()).rejects.toThrow()
  git(worktree, ['add', 'top.v'])
  await expect(remove()).rejects.toThrow()
  run.worktree = root
  await expect(remove()).rejects.toThrow()
  expect(readFileSync(join(worktree, 'top.v'), 'utf8')).toBe('unstaged')
}, 60000)

test('merged cleanup refuses a branch, stale registration or unrelated publication', async () => {
  const { worktree, run, remove } = await mergedWork()
  await expect(
    removeMergedWorktree(root, run, 'main', [first], new Map(), () => {}),
  ).rejects.toThrow()
  git(worktree, ['switch', '-qc', 'manual'])
  await expect(remove()).rejects.toThrow()
  const moved = join(root, 'moved')
  renameSync(worktree, moved)
  await expect(remove()).rejects.toThrow()
  expect(existsSync(join(moved, 'top.v'))).toBe(true)
}, 30000)

test('selects an ancestor in the detached ticket worktree and rolls back synchronously', async () => {
  const head = snapshot('repair\n', first)
  const path = await prepareWorktree(root, 'ticket', head)
  const revision = await prepareTicketRevision(root, 'ticket', head, first)
  expect(git(path, ['rev-parse', 'HEAD'])).toBe(head)
  revision.apply()
  expect(git(path, ['rev-parse', 'HEAD'])).toBe(first)
  expect(git(path, ['branch', '--show-current'])).toBe('')
  expect(readFileSync(join(path, 'top.v'), 'utf8')).toBe('first\n')
  expect(git(root, ['rev-parse', 'HEAD'])).toBe(second)
  expect(readFileSync(join(root, 'top.v'), 'utf8')).toBe('dirty')
  const scratch = join(path, 'pending')
  writeFileSync(scratch, 'keep')
  expect(revision.rollback).toThrow()
  expect(readFileSync(scratch, 'utf8')).toBe('keep')
  rmSync(scratch)
  revision.rollback()
  expect(git(path, ['rev-parse', 'HEAD'])).toBe(head)
  expect(readFileSync(join(path, 'top.v'), 'utf8')).toBe('repair\n')
}, 60000)

test('rejects unrelated, symbolic, missing and stale ticket revisions', async () => {
  const head = snapshot('repair\n', first)
  const path = await prepareWorktree(root, 'ticket', head)
  for (const target of [
    head,
    second,
    'HEAD~1',
    first.slice(0, 12),
    'a'.repeat(40),
  ])
    await expect(
      prepareTicketRevision(root, 'ticket', head, target),
    ).rejects.toMatchObject({ name: 'ApiError' })
  await expect(
    prepareTicketRevision(root, 'missing', head, first),
  ).rejects.toThrow()
  expect(existsSync(pathFor('missing'))).toBe(false)
  const revision = await prepareTicketRevision(root, 'ticket', head, first)
  const merge = join(
    git(path, ['rev-parse', '--absolute-git-dir']),
    'MERGE_HEAD',
  )
  writeFileSync(merge, second)
  expect(revision.apply).toThrow()
  expect(readFileSync(merge, 'utf8')).toBe(second)
  rmSync(merge)
  git(path, ['switch', '-c', 'pending'])
  expect(revision.apply).toThrow()
  expect(git(path, ['branch', '--show-current'])).toBe('pending')
  expect(git(path, ['rev-parse', 'HEAD'])).toBe(head)
}, 60000)

test('ticket selection rechecks staged, unstaged, untracked and ignored changes', async () => {
  const head = snapshot('repair\n', first)
  const path = await prepareWorktree(root, 'ticket', head)
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'ignored\n')
  const revision = await prepareTicketRevision(root, 'ticket', head, first)
  for (const file of ['ignored', 'scratch', 'top.v']) {
    const target = join(path, file)
    writeFileSync(target, 'pending')
    expect(revision.apply).toThrow()
    expect(readFileSync(target, 'utf8')).toBe('pending')
    if (file !== 'top.v') rmSync(target)
  }
  git(path, ['add', 'top.v'])
  expect(revision.apply).toThrow()
  await expect(
    prepareTicketRevision(root, 'ticket', head, first),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(git(path, ['show', ':top.v'])).toBe('pending')
  expect(git(path, ['rev-parse', 'HEAD'])).toBe(head)
}, 60000)

test('prepares independent detached snapshots in parallel and preserves edits on retry', async () => {
  const [a, b, retry] = await Promise.all([
    prepareWorktree(root, 'a', first),
    prepareWorktree(root, 'b', second),
    prepareWorktree(root, 'a', first),
  ])
  expect(a).toBe(pathFor('a'))
  expect(retry).toBe(a)
  expect(b).toBe(pathFor('b'))
  expect(git(a, ['rev-parse', 'HEAD'])).toBe(first)
  expect(git(a, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD')
  expect(git(a, ['status', '--porcelain'])).toBe('')
  expect(readFileSync(join(a, 'top.v'), 'utf8')).toBe('first\n')
  expect(readFileSync(join(b, 'top.v'), 'utf8')).toBe('second\n')
  expect(readFileSync(join(root, 'top.v'), 'utf8')).toBe('dirty')
  expect((await discoverProject(a)).path).toBe(root)
  writeFileSync(join(a, 'top.v'), 'staged')
  git(a, ['add', 'top.v'])
  writeFileSync(join(a, 'top.v'), 'edited')
  writeFileSync(join(a, 'scratch'), 'retain')
  expect(await prepareWorktree(root, 'a', first)).toBe(a)
  await expect(prepareWorktree(root, 'a', second)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(git(a, ['show', ':top.v'])).toBe('staged')
  expect(readFileSync(join(a, 'top.v'), 'utf8')).toBe('edited')
  expect(readFileSync(join(a, 'scratch'), 'utf8')).toBe('retain')
}, 60000)

test('rejects unsafe paths, symbolic revisions and unavailable commits before creating state', async () => {
  for (const id of [
    '',
    '..',
    '.git',
    '/tmp',
    '../escape',
    'a/b',
    'a\\b',
    '--force',
    'bad\0id',
  ]) {
    await expect(prepareWorktree(root, id, first)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
  for (const ref of ['HEAD', first.slice(0, 12), '--force', `${first}^`]) {
    await expect(prepareWorktree(root, 'safe', ref)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  }
  await expect(
    prepareWorktree(root, 'safe', '0'.repeat(40)),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(existsSync(join(root, '.q3studio', 'state'))).toBe(false)
}, 60000)

test('refuses linked parents and occupied or redirected destinations', async () => {
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const base = pathFor('')
  mkdirSync(base, { recursive: true })
  symlinkSync(outside, pathFor('escape'), 'junction')
  mkdirSync(pathFor('occupied'))
  for (const id of ['escape', 'occupied'])
    await expect(prepareWorktree(root, id, first)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  expect(readdirSync(outside)).toEqual([])
  expect(readdirSync(pathFor('occupied'))).toEqual([])
  const linked = join(root, 'linked')
  git(root, ['worktree', 'add', '--detach', linked, first])
  mkdirSync(join(linked, '.q3studio'))
  symlinkSync(outside, join(linked, '.q3studio', 'state'), 'junction')
  await expect(prepareWorktree(linked, 'escape', first)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(readdirSync(outside)).toEqual([])
}, 60000)

test('rejects attached branches and a copied registration at the correct revision', async () => {
  const a = await prepareWorktree(root, 'source', first)
  const b = pathFor('other')
  mkdirSync(b)
  writeFileSync(join(b, '.git'), readFileSync(join(a, '.git')))
  await expect(prepareWorktree(root, 'other', first)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  git(a, ['switch', '-q', '-c', 'review'])
  await expect(prepareWorktree(root, 'source', first)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(git(a, ['branch', '--show-current'])).toBe('review')
}, 60000)

test('reuses an existing checkout and preserves incomplete or displaced work for recovery', async () => {
  const existing = pathFor('existing')
  git(root, ['worktree', 'add', '--detach', existing, first])
  writeFileSync(join(existing, 'top.v'), 'local edit')
  expect(await prepareWorktree(root, 'existing', first)).toBe(existing)
  const incomplete = pathFor('partial')
  git(root, ['worktree', 'add', '--detach', '--no-checkout', incomplete, first])
  writeFileSync(join(incomplete, 'top.v'), 'interrupted')
  await expect(prepareWorktree(root, 'partial', first)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(readFileSync(join(incomplete, 'top.v'), 'utf8')).toBe('interrupted')
  const displaced = join(root, 'displaced')
  renameSync(existing, displaced)
  await expect(prepareWorktree(root, 'existing', first)).rejects.toMatchObject({
    name: 'ApiError',
  })
  expect(existsSync(existing)).toBe(false)
  expect(readFileSync(join(displaced, 'top.v'), 'utf8')).toBe('local edit')
}, 60000)

test('supports projects rooted in a linked Git worktree', async () => {
  const linked = join(root, 'linked')
  git(root, ['worktree', 'add', '-b', 'review', linked, first])
  mkdirSync(join(linked, '.q3studio'))
  const a = await prepareWorktree(linked, 'child', second)
  expect(a).toBe(pathFor('child', linked))
  expect(await prepareWorktree(linked, 'child', second)).toBe(a)
  expect((await discoverProject(a)).path).toBe(linked)
  expect(git(linked, ['branch', '--show-current'])).toBe('review')
}, 60000)

test('does not execute checkout hooks, filters or inherited Git overrides', async () => {
  const hooks = join(root, 'hooks')
  mkdirSync(hooks)
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ntouch hook-ran\n', {
    mode: 0o755,
  })
  git(root, ['config', 'core.hooksPath', hooks])
  git(root, ['config', 'filter.unsafe.smudge', 'touch filter-ran; cat'])
  git(root, ['config', 'filter.unsafe.required', 'true'])
  const previous = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, 'missing')
  try {
    const path = await prepareWorktree(root, 'safe', first)
    expect(readFileSync(join(path, 'top.v'), 'utf8')).toBe('first\n')
    git(root, ['config', 'filter.unsafe.process', 'touch process-ran; exit 1'])
    const other = await prepareWorktree(root, 'process', second)
    expect(readFileSync(join(other, 'top.v'), 'utf8')).toBe('second\n')
    for (const cwd of [root, path, other]) {
      expect(existsSync(join(cwd, 'process-ran'))).toBe(false)
      expect(existsSync(join(cwd, 'hook-ran'))).toBe(false)
      expect(existsSync(join(cwd, 'filter-ran'))).toBe(false)
    }
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
}, 60000)
