import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  inspectScripts,
  scriptArgument,
  scriptSource,
} from '../../src/server/runtime/tools/source'

test('wrapped scripts and literal dependencies are checked without running code', () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-indirect-'))
  try {
    writeFileSync(
      join(root, 'entry.sh'),
      'source "./child file.sh"\nexec python3 -u lint.py data.py',
    )
    writeFileSync(join(root, 'child file.sh'), '. ./entry.sh')
    writeFileSync(join(root, 'lint.py'), 'first')
    const inspect = (...argv: string[]) => {
      const items: { source: string; revision: string }[] = []
      expect(inspectScripts(argv, root, root, (item) => items.push(item))).toBe(
        true,
      )
      return items
    }
    const args = ['/usr/bin/env', 'MODE=lint', 'bash', '-c', 'exec sh entry.sh']
    const before = inspect(...args)
    writeFileSync(
      join(root, 'wrapper.sh'),
      'echo "ignored; source missing.sh"\nexec ./entry.sh',
    )
    expect(inspect('./wrapper.sh')).toEqual(before)
    expect(before.map((item) => item.source)).toEqual([
      'worktree-script:entry.sh',
      'worktree-script:child file.sh',
      'worktree-script:lint.py',
    ])
    writeFileSync(join(root, 'lint.py'), 'second')
    expect(inspect(...args)[2]?.revision).not.toBe(before[2]?.revision)
    writeFileSync(join(root, 'entry.sh'), 'source "$DYNAMIC"')
    expect(() => inspect(...args)).toThrow('literal')
    expect(() => inspect('env', '-S', 'sh entry.sh')).toThrow()
    expect(inspect('cat', 'entry.sh')).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preload files are checked independently of the entry and its data', () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-preload-'))
  try {
    for (const file of ['start.js', 'main.js'])
      writeFileSync(join(root, file), '')
    const sources: string[] = []
    inspectScripts(
      ['node', '--require=./start.js', 'main.js', '-r', 'data'],
      root,
      root,
      (item) => sources.push(item.source),
    )
    expect(sources).toEqual([
      'worktree-script:start.js',
      'worktree-script:main.js',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('direct interpreter scripts use the entry file, never a later data argument', () => {
  for (const args of [
    ['/usr/bin/python3.12', '-I', '-W', 'ignore', '-X', 'dev'],
    ['python', '-u'],
    ['bash', '--noprofile', '-eu', '--'],
    ['sh'],
    ['tclsh8.6'],
    ['node', '--no-warnings'],
    ['nodejs', '--'],
    ['bun', 'run'],
    ['bun'],
  ])
    expect(scriptArgument([...args, 'path with spaces', 'other.py'])).toBe(
      'path with spaces',
    )
  for (const args of [
    ['python3', '-m', 'lint'],
    ['python3', '-c', 'print(1)'],
    ['bash', '-ec', 'echo hello'],
    ['sh', '-s'],
    ['node', '--eval', 'example'],
    ['bun', '-e', 'example'],
    ['tclsh', '-'],
    ['iverilog', 'rtl.py'],
    ['cat', 'input.sh'],
  ])
    expect(scriptArgument([...args, 'other.py'])).toBeUndefined()
  expect(() => scriptArgument(['node', '--unknown', 'other.js'])).toThrow()
})

test.skipIf(process.platform !== 'linux')(
  'the same worktree path shares trust only for identical bytes and cannot escape via links',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'q3-source-'))
    try {
      const trees = [join(root, 'a'), join(root, 'b')] as const
      for (const tree of trees) {
        mkdirSync(join(tree, 'scripts'), { recursive: true })
        writeFileSync(join(tree, 'scripts', 'lint.py'), 'one')
      }
      const read = (tree: string) =>
        scriptSource('lint.py', join(tree, 'scripts'), tree)
      const prior = read(trees[0])
      expect(prior?.source).toBe('worktree-script:scripts/lint.py')
      expect(read(trees[1])).toEqual(prior)
      writeFileSync(join(trees[1], 'scripts', 'lint.py'), 'two')
      expect(read(trees[1])?.revision).not.toBe(prior?.revision)
      symlinkSync(trees[1], join(trees[0], 'alias'))
      expect(() =>
        scriptSource('alias/scripts/lint.py', trees[0], trees[0]),
      ).toThrow()
      expect(() =>
        scriptSource('../b/scripts/lint.py', trees[0], trees[0]),
      ).toThrow()
      expect(() => scriptSource('missing', trees[0], trees[0])).toThrow()
      mkdirSync(join(trees[1], 'child'))
      symlinkSync(join(trees[1], 'child'), join(trees[0], 'child'))
      expect(() =>
        scriptSource('child/../scripts/lint.py', trees[0], trees[0]),
      ).toThrow()
      expect(scriptSource('lint.py')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
