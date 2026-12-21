import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitTarget } from '../../src/server/workspace/git-target'

let root: string
const branch = 'release/chip'
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3 git target-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

function git(args: string[], input = '') {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  )
  return execFileSync('git', args, {
    cwd: root,
    input,
    encoding: 'utf8',
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim()
}
function init() {
  git(['init', '-q', '-b', branch])
}

// Build a fixed snapshot in the temporary object database without invoking
// commit hooks, using a developer identity or staging any working files.
function snapshot() {
  init()
  const blob = git(['hash-object', '-w', '--stdin'], 'module top; endmodule\n')
  const tree = git(['mktree'], `100644 blob ${blob}\ttop.v\n`)
  const person = 'Fixture <fixture@example.invalid> 1700000000 +0000'
  const commit = git(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${tree}\nauthor ${person}\ncommitter ${person}\n\nFixture\n`,
  )
  git(['update-ref', `refs/heads/${branch}`, commit])
  return { blob, tree, commit }
}

async function expectBlocker(path: string, code: string) {
  expect(await gitTarget(path)).toMatchObject({
    blocker: { severity: 'error', code, message: expect.any(String) },
  })
}

test('requires a working tree at the exact project root', async () => {
  await expectBlocker(root, 'GIT_REPOSITORY_MISSING')
  expect(readdirSync(root)).toEqual([])
  snapshot()
  const nested = join(root, 'nested')
  mkdirSync(nested)
  await expectBlocker(nested, 'GIT_REPOSITORY_MISSING')
  const bare = join(root, 'bare')
  git(['init', '--bare', '-q', bare])
  await expectBlocker(bare, 'GIT_REPOSITORY_MISSING')
}, 60000)

test('blocks an unborn branch', async () => {
  init()
  await expectBlocker(root, 'GIT_COMMIT_MISSING')
}, 60000)

test('distinguishes a detached checkout from an unborn branch', async () => {
  const { commit } = snapshot()
  git(['update-ref', '--no-deref', 'HEAD', commit])
  await expectBlocker(root, 'GIT_HEAD_DETACHED')
}, 60000)

test('captures the committed local branch without touching dirty files or the index', async () => {
  const { commit } = snapshot()
  git(['read-tree', 'HEAD'])
  const index = join(root, '.git', 'index')
  const before = readFileSync(index)
  const file = join(root, 'top.v')
  writeFileSync(file, 'uncommitted')
  expect(await gitTarget(root)).toEqual({ branch, commit })
  expect(readFileSync(index)).toEqual(before)
  expect(readFileSync(file, 'utf8')).toBe('uncommitted')
}, 60000)

test('ignores inherited repository discovery and configuration overrides', async () => {
  const { commit } = snapshot()
  const nested = join(root, 'nested')
  mkdirSync(nested)
  const injected: Record<string, string> = {
    GIT_DIR: join(root, '.git'),
    GIT_WORK_TREE: nested,
    GIT_OBJECT_DIRECTORY: join(root, 'missing'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.bare',
    GIT_CONFIG_VALUE_0: 'true',
  }
  const original = new Map(
    Object.keys(injected).map((key) => [key, process.env[key]]),
  )
  try {
    Object.assign(process.env, injected)
    expect(await gitTarget(root)).toEqual({ branch, commit })
    await expectBlocker(nested, 'GIT_REPOSITORY_MISSING')
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}, 60000)

for (const kind of ['commit', 'tree', 'blob'] as const) {
  test(`blocks a target missing its ${kind} object`, async () => {
    const oid = snapshot()[kind]
    unlinkSync(join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)))
    await expectBlocker(root, 'GIT_COMMIT_MISSING')
  }, 60000)
}

test('accepts a linked worktree with its own checked-out branch', async () => {
  const { commit } = snapshot()
  const linked = join(root, 'linked')
  git(['worktree', 'add', '-q', '-b', 'review', linked, commit])
  expect(await gitTarget(linked)).toEqual({ branch: 'review', commit })
}, 60000)
