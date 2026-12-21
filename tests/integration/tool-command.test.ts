import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateLayer } from '../../src/api/settings-validation'
import type {
  ResolvedArtifact,
  ResolvedFlow,
  ResolvedInvocation,
  ResolvedTask,
} from '../../src/api/workflow'
import {
  splitCommand,
  toolArgv,
  workingDirectory,
} from '../../src/server/runtime/tools/command'

let dir: string, root: string, managed: string
let task: ResolvedTask,
  invocation: ResolvedInvocation,
  flow: ResolvedFlow,
  input: ResolvedArtifact,
  output: ResolvedArtifact
const argv = (cmd: string) => toolArgv(cmd, task, invocation, flow, root)
beforeEach(async () => {
  dir = await realpath(mkdtempSync(join(tmpdir(), 'q3-command-')))
  root = join(dir, 'worktree')
  managed = join(dir, 'managed')
  mkdirSync(managed)
  mkdirSync(join(root, 'rtl', 'nested'), { recursive: true })
  for (const name of ['a b.sv', 'nested/c.sv', 'ignore.sv'])
    writeFileSync(join(root, 'rtl', name), '')
  task = {
    id: 'check',
    type: 'tool',
    tool: 'lint',
    read: ['rtl'],
    write: [{ artifactId: 'report', from: 'direct' }],
    arguments: {},
  }
  invocation = { id: 'run', taskId: 'check', arguments: {}, next: null }
  input = {
    id: 'rtl',
    paths: ['rtl/**/*.sv', 'rtl/a b.sv'],
    excludes: ['**/ignore.sv'],
    source: { kind: 'supplied', writable: false },
    modifiers: [],
    consumers: ['s.run'],
  }
  output = {
    id: 'report',
    paths: ['new dir/result.txt', 'logs/*.txt'],
    excludes: [],
    source: { kind: 'output', stepId: 's.run', mode: 'create' },
    modifiers: [],
    consumers: [],
  }
  const key = { id: 'example', source: { kind: 'project' as const } }
  flow = {
    key,
    displayName: 'Test',
    artifacts: [input, output],
    dependencies: [],
    stages: [
      {
        id: 's',
        displayName: 'Stage',
        definition: { ...key, kind: 'stage' },
        parameters: {},
        steps: [
          {
            id: 's.run',
            displayName: 'Run',
            definition: { ...key, kind: 'step' },
            path: 'STEP.md',
            parameters: { source: 'rtl' },
            inputs: [{ id: 'rtl', required: true, invalidateOnChange: true }],
            outputs: ['report'],
            modifies: [],
            model: null,
            gate: 'auto',
            checks: [],
            tasks: [task],
            taskFlow: { runner: 'builtin', invocations: [invocation] },
          },
        ],
      },
    ],
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('splits POSIX quoting and preserves literal shell characters', () => {
  expect(
    splitCommand(
      `  "/a b/run" a' b'c "" '' one\\ two "a\\qb" 'a\\b' | $HOME > *`,
    ),
  ).toEqual([
    '/a b/run',
    'a bc',
    '',
    '',
    'one two',
    'a\\qb',
    'a\\b',
    '|',
    '$HOME',
    '>',
    '*',
  ])
  expect(splitCommand('run a\\\nb')).toEqual(['run', 'ab'])
})
test('settings and launch reject the same malformed command templates', () => {
  for (const value of [
    '',
    '  ',
    "'' arg",
    '{tool} x',
    'run{tool}',
    "run 'x",
    'run "x',
    'run \\',
    'run {{x}}',
    'run {two words}',
    'run \0',
  ]) {
    expect(() => splitCommand(value)).toThrow()
    expect(
      validateLayer([{ path: ['tools', 'lint', 'cmd'], value }]).length,
    ).toBeGreaterThan(0)
  }
  expect(
    validateLayer([
      { path: ['tools', 'lint', 'cmd'], value: 'run --out={file} {flags}' },
    ]),
  ).toEqual([])
})
test('merges by argument name and inserts scalars and lists as data exactly once', async () => {
  task.arguments = {
    mode: 'quick',
    count: 0,
    on: false,
    flags: ['a b', '$(echo x)', true, 3],
    empty: [],
  }
  invocation.arguments = { mode: 'a {count} ; $& | "x"' }
  expect(
    await argv('run --mode={mode} {count}:{on} "{flags}" {empty} end'),
  ).toEqual([
    'run',
    '--mode=a {count} ; $& | "x"',
    '0:false',
    'a b',
    '$(echo x)',
    'true',
    '3',
    'end',
  ])
})
test('missing values, invalid data and embedded lists identify the tool and argument', async () => {
  for (const value of [
    null,
    ['one'],
    ['nested', []],
    { other: 'x' },
    'bad\0value',
  ]) {
    task.arguments = { bad: value }
    await expect(argv('run --x={bad}')).rejects.toThrow(/lint.*bad/)
  }
  task.arguments = {}
  await expect(argv('run {constructor}')).rejects.toThrow(/lint.*constructor/)
})
test('resolves scoped files, exclusions, duplicates, parameter references and new destinations', async () => {
  input.paths.push('optional/**/*.sv')
  task.arguments = {
    src: { artifact: '{{source}}' },
    dest: { artifact: 'report' },
  }
  expect(await argv('run {src} --report={dest}')).toEqual([
    'run',
    join(root, 'rtl', 'a b.sv'),
    join(root, 'rtl', 'nested', 'c.sv'),
    `--report=${join(root, 'new dir', 'result.txt')}`,
  ])
  await expect(argv('run --src={src}')).rejects.toThrow(/lint.*src/)
  input.excludes.push('rtl/nested/**')
  expect(await argv('run --src={src}')).toEqual([
    'run',
    `--src=${join(root, 'rtl', 'a b.sv')}`,
  ])
})
test('denies overrides outside grants, response writes and read-only destinations', async () => {
  task.arguments = { src: { artifact: 'rtl' } }
  invocation.arguments = { src: { artifact: 'report' } }
  task.write = []
  await expect(argv('run {src}')).rejects.toThrow(/lint.*src/)
  task.write = [{ artifactId: 'report', from: 'response' }]
  await expect(argv('run {src}')).rejects.toThrow(/lint.*src/)
  task.write = [{ artifactId: 'rtl', from: 'direct' }]
  invocation.arguments = {}
  await expect(argv('run {src}')).rejects.toThrow(/lint.*src/)
})
test('rejects missing inputs, traversal, excluded outputs and glob-only destinations', async () => {
  task.arguments = { arg: { artifact: 'rtl' } }
  for (const path of [
    'missing',
    'rtl/*.v',
    '../private',
    join(dir, 'outside'),
  ]) {
    input.paths = [path]
    await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
  }
  task.arguments = { arg: { artifact: 'report' } }
  output.paths = ['../managed/new.txt']
  await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
  output.paths = ['result.txt']
  output.excludes = ['**/*.txt']
  await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
  output.paths = ['*.txt']
  output.excludes = []
  await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
})
test('uses the managed directory by default and verifies configured directories', async () => {
  expect(await workingDirectory(root, null, managed)).toBe(managed)
  expect(await workingDirectory(root, '.', managed)).toBe(root)
  expect(await workingDirectory(root, 'rtl', managed)).toBe(join(root, 'rtl'))
  for (const cwd of ['', '..', root, 'missing', 'rtl/a b.sv'])
    await expect(workingDirectory(root, cwd, managed)).rejects.toMatchObject({
      code: 'BLOCKED',
    })
})
test.skipIf(process.platform === 'win32')(
  'rejects escaping and dangling links and aliases to excluded files',
  async () => {
    symlinkSync(managed, join(root, 'escape'))
    symlinkSync('rtl', join(root, 'local'))
    symlinkSync(join(dir, 'missing'), join(root, 'dangling'))
    symlinkSync('ignore.sv', join(root, 'rtl', 'alias.sv'))
    expect(await workingDirectory(root, 'local', managed)).toBe(
      join(root, 'rtl'),
    )
    await expect(
      workingDirectory(root, 'escape', managed),
    ).rejects.toMatchObject({ code: 'BLOCKED' })
    task.arguments = { arg: { artifact: 'report' } }
    for (const path of ['escape/sub/new', 'dangling', 'dangling/new']) {
      output.paths = [path]
      await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
    }
    task.arguments = { arg: { artifact: 'rtl' } }
    await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
    input.paths = ['escape/**']
    await expect(argv('run {arg}')).rejects.toThrow(/lint.*arg/)
  },
)
