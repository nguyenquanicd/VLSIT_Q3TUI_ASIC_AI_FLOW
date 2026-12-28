import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { record, same } from './evidence'
import { diagnostic, preflight } from './preflight'
import { affected, commands, matrix } from './selection'

const features = matrix(
  readFileSync(new URL('./features.yaml', import.meta.url), 'utf8'),
)
test('all declared suites exist and every repository suite has an owner', () => {
  const mapped = new Set([...features.values()].flatMap((f) => f.suites))
  for (const path of mapped) expect(existsSync(path)).toBe(true)
  for (const path of new Bun.Glob(
    '{src,benchmarks,tests,scripts}/**/*.test.{ts,tsx}',
  ).scanSync()) {
    expect(mapped.has(path.replaceAll('\\', '/'))).toBe(true)
  }
})
test('shared changes include direct consumers and deduplicate test files', () => {
  const names = affected(features, [
    'src/server/engine/repair-run.ts',
    'src/tui/features/shell/menu.tsx',
  ])
  expect(names).toEqual(['execution', 'shell', 'tickets'])
  const selected = commands(features, names)
  expect(
    selected[0]?.filter((arg) => arg === './tests/runtime/shell.test.tsx'),
  ).toHaveLength(1)
  expect(commands(features, ['docs'])).toEqual([['bun', 'run', 'check:docs']])
  expect(affected(features, ['docs/STATE.md'])).toEqual(['docs'])
  const changelog = affected(features, ['CHANGELOG.md'])
  expect(changelog).toEqual(['automation', 'docs'])
  const [docs, automation] = commands(features, changelog)
  expect(docs).toEqual(['bun', 'run', 'check:docs'])
  expect(automation).toContain('./scripts/verification/release-notes.test.ts')
})
test('specification Markdown selects docs, while each schema selects its runtime suite', () => {
  const docs = affected(features, ['spec/conformance.md'])
  expect(commands(features, docs)).toEqual([['bun', 'run', 'check:docs']])
  for (const schema of ['config', 'flow', 'stage', 'step']) {
    const group = schema === 'config' ? 'settings' : 'workflow'
    const names = affected(features, [`spec/schemas/${schema}.schema.json`])
    expect(names).toEqual([group])
    const selected = commands(features, names)
    expect(selected).toHaveLength(1)
    expect(selected[0]?.slice(0, 3)).toEqual(['bun', 'run', 'test'])
    expect(selected[0]).toContain(`./tests/integration/${group}.test.ts`)
  }
})
test('OpenCode inference changes select model and connection suites', () => {
  const names = affected(features, ['src/server/runtime/opencode/inference.ts'])
  expect(names).toEqual(['connections', 'models'])
  const [command] = commands(features, names)
  expect(command).toContain('./tests/integration/opencode-model.test.ts')
  expect(command).toContain('./tests/integration/connections.test.ts')
})
test('workflow sites dialog changes select sites and workflow suites', () => {
  const names = affected(features, [
    'src/tui/features/workflow/components/sites-dialog.tsx',
  ])
  expect(names).toEqual(['sites', 'workflow'])
  const [command] = commands(features, names)
  expect(command).toContain('./tests/tui/sites.test.tsx')
  expect(command).toContain('./tests/integration/workflow.test.ts')
})
test('Assistant rendering is narrow; shared Markdown also checks its viewer consumers', () => {
  const assistant = 'src/tui/features/assistant'
  const rendering = [
    'benchmarks/assistant/markdown.tsx',
    `${assistant}/components/assistant-markdown.tsx`,
    `${assistant}/components/assistant-message.tsx`,
    `${assistant}/components/assistant-table.tsx`,
    `${assistant}/lib/message-code.ts`,
    `${assistant}/lib/message-layout.ts`,
    `${assistant}/lib/message-markdown.ts`,
  ]
  for (const path of rendering)
    expect(affected(features, [path])).toEqual(['assistant-rendering'])
  const markdown = 'src/tui/features/execution/utils/markdown.ts'
  const names = affected(features, [...rendering, markdown])
  expect(names).toEqual(['assistant-rendering', 'markdown-viewers'])
  expect(commands(features, names)).toEqual([
    [
      'bun',
      'run',
      'test',
      './tests/runtime/assistant-activity.test.tsx',
      './tests/runtime/assistant-code.test.ts',
      './tests/runtime/assistant-markdown.test.tsx',
      './tests/runtime/assistant-prose.test.tsx',
      './tests/runtime/execution.test.tsx',
      './tests/runtime/shell-assistant-controls.test.tsx',
      './tests/runtime/shell-chat.test.tsx',
    ],
  ])
  expect(
    affected(features, [`${assistant}/hooks/use-assistant-prompt.ts`]),
  ).toEqual(['assistant-prompt'])
  const [prompt] = commands(features, ['assistant-prompt'])
  expect(prompt).toContain('./tests/runtime/shell-assistant-controls.test.tsx')
  expect(prompt).not.toContain('./tests/runtime/assistant-markdown.test.tsx')
  expect(
    affected(features, ['src/server/persistence/assistant-store.ts']),
  ).toEqual(['assistant-persistence'])
  expect(
    affected(features, ['src/server/persistence/assistant-catalog.ts']),
  ).toEqual(['assistant-persistence'])
  expect(
    affected(features, [`${assistant}/components/assistant-panel.tsx`]),
  ).toEqual(['assistant'])
  expect(commands(features, ['assistant'])[0]).toContain(
    './tests/runtime/assistant-markdown.test.tsx',
  )
})

test('changes to project events select the background subscription consumer', () => {
  for (const path of [
    'src/api/sync.ts',
    'src/server/application/operations.ts',
  ])
    expect(commands(features, affected(features, [path])).flat()).toContain(
      './tests/integration/background.test.ts',
    )
})

test('test changes select only the owned file, not its parent globs or owner groups', () => {
  const permission = 'src/server/assistant/permissions.test.ts'
  const automation = 'scripts/verification/ci.test.ts'
  const rendering = 'tests/runtime/assistant-markdown.test.tsx'
  const names = affected(features, [
    permission,
    automation,
    rendering,
    rendering,
  ])
  expect(names).toEqual([automation, permission, rendering])
  expect(commands(features, names)).toEqual([
    ['bun', 'test', `./${automation}`],
    ['bun', 'test', `./${permission}`],
    ['bun', 'test', `./${rendering}`],
  ])
  expect(commands(features, ['assistant-rendering', rendering])).toEqual(
    commands(features, ['assistant-rendering']),
  )
  expect(affected(features, ['.github/workflows/example.yml'])).toEqual([
    'automation',
  ])
  expect(affected(features, ['scripts/ci/policy.ts'])).toEqual(['automation'])
  expect(() =>
    affected(features, ['scripts/verification/unowned.test.ts']),
  ).toThrow('Unmapped test file')
})

test('unknown scope or unsafe paths cannot trigger full regression', () => {
  expect(() => affected(features, ['unknown'])).toThrow()
  expect(() =>
    affected(features, ['spec/schemas/unknown.schema.json']),
  ).toThrow()
  expect(() => commands(features, [])).toThrow()
  expect(() => commands(features, ['invalid'])).toThrow()
  expect(() =>
    matrix('bad: {paths: [src], suites: [../outside.test.ts]}'),
  ).toThrow()
})
test('evidence is invalid after drift or a failing or empty test run', () => {
  const start = { base: 'a', digest: 'b' }
  const end = { base: 'a', digest: 'c' }
  const result = {
    command: ['bun', 'run', 'test', './example.test.ts'],
    exitCode: 0,
    passed: 2,
    failed: 0,
    skipped: 0,
  }
  expect(same(start, { ...start, base: 'd' })).toBe(false)
  expect(record(['example'], start, [result], start).passed).toBe(true)
  expect(record(['example'], start, [result], end).passed).toBe(false)
  for (const patch of [{ exitCode: 1 }, { failed: 1 }, { passed: 0 }]) {
    expect(
      record(['example'], start, [{ ...result, ...patch }], start).passed,
    ).toBe(false)
  }
})

test('preflight uses explicit source files and installed read-only checks', () => {
  const file = 'scripts/verification/verify.ts'
  expect(preflight([file, `./${file}`])).toEqual([
    ['./node_modules/.bin/biome', 'check', `./${file}`],
    [
      './node_modules/.bin/tsc',
      '--project',
      'tsconfig.json',
      '--noEmit',
      '--incremental',
      'false',
    ],
  ])
  expect(() => preflight([])).toThrow()
  for (const path of [
    '--write',
    '/tmp/verify.ts',
    'scripts/../package.json',
    'scripts\\verification\\verify.ts',
    'scripts/**/*.ts',
    'scripts',
    'missing.ts',
    'docs/STATE.md',
  ])
    expect(() => preflight([path])).toThrow()
})

const verifier = fileURLToPath(new URL('./verify.ts', import.meta.url))
const probe = 'tests/probe.test.ts'

function withVerifierFixture(
  check: (root: string, git: (...args: string[]) => string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), 'q3-verify-'))
  try {
    for (const dir of ['scripts/verification', 'tests'])
      mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(
      join(root, 'scripts/verification/features.yaml'),
      `automation: {paths: [tests/**], suites: [${probe}]}\n`,
    )
    writeFileSync(join(root, '.gitignore'), '.runtime/\n')
    writeFileSync(
      join(root, probe),
      `import { test } from 'bun:test'
test('literal [ok].+', () => {})
test('literal oxx', () => { throw Error('unselected failure') })
test.skip('only skipped', () => {})
`,
    )
    check(root, (...args) => {
      const result = Bun.spawnSync(
        [
          'git',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=.fixture-hooks',
          ...args,
        ],
        { cwd: root },
      )
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function invokeVerifier(root: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, verifier, ...args], { cwd: root })
}

test('diagnostic is literal, matrix-bound and never publishes evidence', () => {
  withVerifierFixture((root) => {
    const result = invokeVerifier(root, '--diagnose', probe, '[ok].+')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('no verification evidence')
    writeFileSync(join(root, 'tests/unlisted.test.ts'), '')
    symlinkSync('probe.test.ts', join(root, 'tests/link.test.ts'))
    symlinkSync('tests', join(root, 'linked'))
    for (const args of [
      [],
      [probe],
      [probe, 'missing name'],
      [probe, 'only skipped'],
      [probe, ''],
      [probe, '--watch'],
      [probe, 'literal', 'extra'],
      ['tests/unlisted.test.ts'],
      ['tests/../tests/probe.test.ts'],
      ['--watch'],
    ])
      expect(invokeVerifier(root, '--diagnose', ...args).exitCode).not.toBe(0)
    for (const path of ['tests/link.test.ts', 'linked/probe.test.ts']) {
      for (const mode of ['--diagnose', '--preflight'])
        expect(invokeVerifier(root, mode, path).stderr.toString()).toContain(
          'Symlink not allowed',
        )
    }
    expect(existsSync(join(root, '.runtime'))).toBe(false)
  })
  expect(() =>
    diagnostic(['tests/integration/repair.test.ts'], new Set()),
  ).toThrow('not in the matrix')
})

test('manifest retains staged rename sides, staged-only changes and deletions', () => {
  withVerifierFixture((root, git) => {
    const put = (name: string, contents = name) =>
      writeFileSync(join(root, name), contents)
    for (const name of ['old.ts', 'deleted.ts', 'staged.ts', 'restored.ts'])
      put(name)
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    git('mv', 'old.ts', 'new.ts')
    git('rm', 'deleted.ts')
    put('staged.ts', 'staged')
    put('restored.ts', 'staged')
    git('add', 'staged.ts', 'restored.ts')
    put('restored.ts')
    put('untracked.ts')
    const result = invokeVerifier(root, '--manifest')
    expect(result.exitCode).toBe(0)
    const { candidate, paths } = JSON.parse(result.stdout.toString())
    expect(candidate.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(paths).toEqual([
      'deleted.ts',
      'new.ts',
      'old.ts',
      'restored.ts',
      'staged.ts',
      'untracked.ts',
    ])
    expect(invokeVerifier(root, '--manifest', '--write').exitCode).not.toBe(0)
    expect(existsSync(join(root, '.runtime'))).toBe(false)
  })
})

test('--since plans committed changes through HEAD only, preserving rename sides and NUL paths', () => {
  withVerifierFixture((root, git) => {
    const run = (...args: string[]) => invokeVerifier(root, '--plan', ...args)
    const put = (name: string) => writeFileSync(join(root, name), name)
    put('old.ts')
    writeFileSync(
      join(root, 'scripts/verification/features.yaml'),
      `automation: {paths: [old.ts], suites: [${probe}]}
docs: {paths: ['docs/**'], suites: []}
`,
    )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    const blob = git('rev-parse', `HEAD:${probe}`)
    mkdirSync(join(root, 'docs'))
    git('mv', 'old.ts', 'docs/spaces and\nnewline.md')
    git('commit', '-qm', 'rename across scopes')
    const head = git('rev-parse', 'HEAD')
    put('unmapped-local.ts')
    const scoped = run('--since', base.toUpperCase())
    expect(scoped.exitCode).toBe(0)
    expect(JSON.parse(scoped.stdout.toString())).toEqual({
      features: ['automation', 'docs'],
      commands: [
        ['bun', 'run', 'check:docs'],
        ['bun', 'test', `./${probe}`],
      ],
    })
    expect(run('--since', head).stderr.toString()).toContain('No changed paths')
    expect(run('--affected').stderr.toString()).toContain('unmapped-local.ts')
    for (const arg of [
      'HEAD',
      base.slice(0, 39),
      '--help',
      `${base}^`,
      `${base}\n`,
    ])
      expect(run('--since', arg).stderr.toString()).toContain('40-hex')
    for (const arg of ['0'.repeat(40), blob])
      expect(run('--since', arg).stderr.toString()).toContain(
        'not an available commit',
      )
    for (const args of [
      ['--since'],
      ['--since', base, '--affected'],
      ['--affected', '--since', base],
    ])
      expect(run(...args).exitCode).toBe(1)
    git('add', 'unmapped-local.ts')
    git('commit', '-qm', 'unknown path')
    expect(run('--since', head).stderr.toString()).toContain(
      'unmapped-local.ts',
    )
    expect(existsSync(join(root, '.runtime'))).toBe(false)
  })
})

test('--affected includes staged-only and untracked work, and never drops a test addition or deletion', () => {
  withVerifierFixture((root, git) => {
    const run = () => invokeVerifier(root, '--plan', '--affected')
    const path = join(root, probe)
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'base')
    const original = readFileSync(path, 'utf8')
    const base = git('rev-parse', 'HEAD')
    expect(run().stderr.toString()).toContain('No changed paths')
    writeFileSync(path, `${original}\n// Only staged`)
    git('add', probe)
    writeFileSync(path, original)
    expect(JSON.parse(run().stdout.toString())).toEqual({
      features: [probe],
      commands: [['bun', 'test', `./${probe}`]],
    })
    const added = 'tests/added.test.ts'
    writeFileSync(join(root, added), original)
    expect(run().stderr.toString()).toContain(`Unmapped test file "${added}"`)
    writeFileSync(
      join(root, 'scripts/verification/features.yaml'),
      `automation: {paths: [tests/**, scripts/verification/**], suites: [${probe}, ${added}]}`,
    )
    git('add', 'scripts/verification/features.yaml')
    git('commit', '-qm', 'map new suite')
    expect(JSON.parse(run().stdout.toString()).features).toEqual([added, probe])
    git('rm', '-f', probe)
    expect(run().stderr.toString()).toContain(`Missing suite ./${probe}`)
    git('commit', '-qm', 'delete test')
    expect(
      invokeVerifier(root, '--plan', '--since', base).stderr.toString(),
    ).toContain(`Missing suite ./${probe}`)
    expect(existsSync(join(root, '.runtime'))).toBe(false)
  })
})

test('mixed affected evidence checks docs, automation and standalone files independently', () => {
  withVerifierFixture((root, git) => {
    const direct = 'tests/standalone.test.ts'
    const put = (path: string, body: string) =>
      writeFileSync(join(root, path), body)
    const passing = "import { test } from 'bun:test'\ntest('pass', () => {})"
    const run = (...args: string[]) => invokeVerifier(root, ...args)
    put(
      'scripts/verification/features.yaml',
      `automation: {paths: [automation.ts], suites: [${probe}]}
docs: {paths: ['*.md'], suites: []}
standalone: {paths: [standalone.ts], suites: [${direct}]}
`,
    )
    put(
      'package.json',
      JSON.stringify({
        scripts: { 'check:docs': 'bun docs-check.ts' },
      }),
    )
    put('docs-check.ts', "console.log('docs command ran')")
    put(probe, passing)
    put(direct, passing)
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    put('automation.ts', '// automation change')
    put('README.md', '# Documentation change')
    put(
      direct,
      "import { test } from 'bun:test'\ntest.skip('skipped', () => {})",
    )
    const failed = run('--affected')
    expect(failed.exitCode).toBe(1)
    expect(failed.stdout.toString()).toContain('docs command ran')
    const failId = /reports\/([a-f0-9-]+)\.json/.exec(
      failed.stdout.toString(),
    )?.[1]
    if (!failId) throw Error('No failing mixed report')
    const report = JSON.parse(
      readFileSync(join(root, `.runtime/reports/${failId}.json`), 'utf8'),
    )
    expect(report.results.map((r: { command: string[] }) => r.command)).toEqual(
      [
        ['bun', 'run', 'check:docs'],
        ['bun', 'test', `./${probe}`],
        ['bun', 'test', `./${direct}`],
      ],
    )
    expect(report.results[1].passed).toBe(1)
    expect(report.results[2].passed).toBe(0)
    expect(report.results[2].skipped).toBe(1)
    expect(run('--check', failId).exitCode).toBe(1)

    put(direct, `${passing}\n// changed standalone file`)
    const successful = run('--affected')
    expect(successful.exitCode).toBe(0)
    const id = /reports\/([a-f0-9-]+)\.json/.exec(
      successful.stdout.toString(),
    )?.[1]
    if (!id) throw Error('No passing mixed report')
    expect(run('--check', id).stdout.toString()).toContain('2 passed, 0 failed')
    put('README.md', '# Changed after verification')
    expect(run('--check', id).exitCode).toBe(1)
  })
})

test('direct L2 files are mapped, safe, deduplicated and checkable as evidence', () => {
  withVerifierFixture((root, git) => {
    const run = (...args: string[]) => invokeVerifier(root, ...args)
    const path = join(root, probe)
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    const base = git('rev-parse', 'HEAD')
    writeFileSync(
      path,
      "import { test } from 'bun:test'\ntest('pass', () => {})",
    )
    git('add', probe)
    git('commit', '-qm', 'new tests')
    const official = run(`./${probe}`, probe)
    expect(official.exitCode).toBe(0)
    const id = /reports\/([a-f0-9-]+)\.json/.exec(
      official.stdout.toString(),
    )?.[1]
    if (!id) throw Error('No direct-file report')
    expect(run('--check', id).stdout.toString()).toContain('1 passed, 0 failed')
    const scoped = run('--since', base)
    expect(scoped.exitCode).toBe(0)
    expect(scoped.stdout.toString()).toContain('PASS')
    for (const input of [
      '--watch',
      'tests/*.test.ts',
      `/tmp/${probe}`,
      `tests/../${probe}`,
      'tests/not-owned.test.ts',
    ])
      expect(run('--plan', input).exitCode).toBe(1)
    rmSync(path)
    symlinkSync('../.gitignore', path)
    expect(run('--plan', probe).stderr.toString()).toContain(
      'Symlink not allowed',
    )
    rmSync(join(root, 'tests'), { recursive: true })
    symlinkSync('scripts', join(root, 'tests'))
    expect(run('--plan', probe).stderr.toString()).toContain(
      'Symlink not allowed',
    )
  })
})

test('official execution writes timed evidence checked against matrix and candidate', () => {
  withVerifierFixture((root, git) => {
    const run = (...args: string[]) => invokeVerifier(root, ...args)
    writeFileSync(
      join(root, probe),
      `import { test } from 'bun:test'
test('pass', () => {})
test.skip('skip', () => {})
`,
    )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    const official = run('automation')
    expect(official.exitCode).toBe(0)
    const id = /reports\/([a-f0-9-]+)\.json/.exec(
      official.stdout.toString(),
    )?.[1]
    if (!id) throw Error('No official report')
    const path = join(root, `.runtime/reports/${id}.json`)
    const report = JSON.parse(readFileSync(path, 'utf8'))
    expect(report.results[0].elapsedMs).toBeGreaterThanOrEqual(0)
    const checked = run('--check', id)
    expect(checked.exitCode).toBe(0)
    expect(checked.stdout.toString()).toContain('Features: automation')
    expect(checked.stdout.toString()).toContain('1 passed, 0 failed, 1 skipped')
    expect(checked.stdout.toString()).toContain('Limits:')
    const [result] = report.results
    delete result.elapsedMs
    writeFileSync(path, JSON.stringify(report))
    expect(run('--check', id).exitCode).toBe(0)
    const original = JSON.stringify(report)
    result.command.push('-t', 'pass')
    writeFileSync(path, JSON.stringify(report))
    expect(run('--check', id).exitCode).not.toBe(0)
    writeFileSync(path, original)
    writeFileSync(join(root, 'new.ts'), '// Candidate changed\n')
    expect(run('--check', id).exitCode).not.toBe(0)
  })
})

const sprintPlan = 'docs/planning/S03-example.md'
const sprintReview = 'docs/verification/reviews/S03.md'
const planHeader = [
  '# Example sprint',
  '',
  '[Review](../verification/reviews/S03.md#review)',
  '',
  '| Task | Depends on | Owner | Scope | Acceptance criteria | Status |',
  '| --- | --- | --- | --- | --- | --- |',
].join('\n')

function taskRow(id: string, deps = '-') {
  return `| ${id} | ${deps} | DEV_BE | A \\| B | Check the example | Open |`
}

const validPlan = `${planHeader}\n${taskRow('S03-C', 'S03-A, S03-B')}\n${taskRow('S03-A')}\n${taskRow('S03-B', 'S03-A')}\n`

function checkDocsFixture(overrides: Record<string, string | null> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'q3-docs-check-'))
  try {
    const files = {
      'docs/STATE.md': '[Current sprint](planning/S03-example.md)',
      'docs/planning/README.md':
        '[Example](S03-example.md) and [Other](S09-other.md)',
      [sprintPlan]: validPlan,
      'docs/planning/S09-other.md': validPlan.replaceAll('S03', 'S09'),
      'docs/verification/README.md':
        '[Example](reviews/S03.md) and [Other](reviews/S09.md)',
      [sprintReview]: '# Review\n\n[Plan](../../planning/S03-example.md)\n',
      'docs/verification/reviews/S09.md':
        '# Review\n\n[Plan](../../planning/S09-other.md)\n',
      'docs/decisions/README.md': '[Decision](ADR-0001-example.md)',
      'docs/decisions/ADR-0001-example.md':
        '---\nid: ADR-0001\nstatus: accepted\n---\n# Example decision\n',
      'spec/example.md':
        '# Example spec\n\n[Decision](../docs/decisions/ADR-0001-example.md#example-decision)\n',
      ...overrides,
    }
    for (const [file, source] of Object.entries(files)) {
      if (source === null) continue
      const path = join(root, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, source)
    }
    return Bun.spawnSync(
      [
        process.execPath,
        fileURLToPath(new URL('../check-docs.ts', import.meta.url)),
      ],
      { cwd: root, stdout: 'pipe', stderr: 'pipe' },
    )
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

test('docs checker accepts indexed sprint plans while STATE names only the current plan', () => {
  const result = checkDocsFixture()
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain('2 sprint plan(s)')
})

const invalidDocs: {
  name: string
  overrides: Record<string, string | null>
  error: string
}[] = [
  {
    name: 'invalid sprint filename',
    overrides: { 'docs/planning/S3-typo.md': validPlan },
    error: 'S3-typo.md: invalid sprint plan filename',
  },
  {
    name: 'same sprint ID in two filenames',
    overrides: { 'docs/planning/S03-duplicate.md': validPlan },
    error: 'duplicate sprint ID S03',
  },
  {
    name: 'no plans',
    overrides: { [sprintPlan]: null, 'docs/planning/S09-other.md': null },
    error: 'no sprint plans found',
  },
  {
    name: 'empty task table',
    overrides: { [sprintPlan]: planHeader },
    error: 'empty sprint task table',
  },
  {
    name: 'incorrect column heading',
    overrides: { [sprintPlan]: validPlan.replace('Owner', 'Assignee') },
    error: 'expected one task table',
  },
  {
    name: 'multiple tables',
    overrides: { [sprintPlan]: `${validPlan}\n| Extra |\n| --- |\n| Row |` },
    error: 'expected one task table',
  },
  {
    name: 'empty required field',
    overrides: { [sprintPlan]: validPlan.replace('DEV_BE', ' ') },
    error: 'task row 1 must have six nonempty fields',
  },
  {
    name: 'extra row cell',
    overrides: { [sprintPlan]: validPlan.replace('Open |', 'Open | Extra |') },
    error: 'task row 1 must have six nonempty fields',
  },
  {
    name: 'formatted task ID',
    overrides: { [sprintPlan]: validPlan.replace('S03-C', '`S03-C`') },
    error: 'invalid task ID `S03-C`',
  },
  {
    name: 'task ID from a different sprint',
    overrides: { [sprintPlan]: validPlan.replace('S03-C', 'S09-C') },
    error: 'invalid task ID S09-C for S03',
  },
  {
    name: 'duplicate task ID',
    overrides: { [sprintPlan]: `${validPlan}${taskRow('S03-A')}\n` },
    error: 'duplicate task S03-A',
  },
  {
    name: 'dependency found only in another sprint',
    overrides: { [sprintPlan]: validPlan.replace('S03-A, S03-B', 'S09-A') },
    error: 'unknown task S09-A',
  },
  {
    name: 'malformed dependency list',
    overrides: { [sprintPlan]: validPlan.replace('S03-A, S03-B', 'S03-A,') },
    error: 'unknown task (empty)',
  },
  {
    name: 'dependency cycle',
    overrides: {
      [sprintPlan]: validPlan.replace(
        taskRow('S03-A'),
        taskRow('S03-A', 'S03-C'),
      ),
    },
    error: 'dependency cycle at',
  },
  {
    name: 'plan absent from the planning index',
    overrides: { 'docs/planning/README.md': 'S03-example.md' },
    error: `docs/planning/README.md: missing link to ${sprintPlan}`,
  },
  {
    name: 'review absent from the verification index',
    overrides: {
      'docs/verification/README.md': '![Not a link](reviews/S03.md)',
    },
    error: `docs/verification/README.md: missing link to ${sprintReview}`,
  },
  {
    name: 'missing review link in the plan',
    overrides: {
      [sprintPlan]: validPlan.replace(/^\[Review\].*\n/m, ''),
    },
    error: `${sprintPlan}: missing link to ${sprintReview}`,
  },
  {
    name: 'missing plan link in the review',
    overrides: { [sprintReview]: '# Review\n' },
    error: `${sprintReview}: missing link to ${sprintPlan}`,
  },
  {
    name: 'STATE does not link a plan directly',
    overrides: { 'docs/STATE.md': '[Index](planning/README.md)' },
    error: 'docs/STATE.md: missing link to a sprint plan',
  },
  {
    name: 'broken Markdown fragment',
    overrides: {
      [sprintPlan]: validPlan.replace('#review', '#missing-heading'),
    },
    error: 'invalid fragment ../verification/reviews/S03.md#missing-heading',
  },
  {
    name: 'unindexed ADR',
    overrides: { 'docs/decisions/README.md': '# Decisions' },
    error: 'docs/decisions/ADR-0001-example.md: missing index reference',
  },
]

for (const { name, overrides, error } of invalidDocs) {
  test(`docs checker rejects ${name}`, () => {
    const result = checkDocsFixture(overrides)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(error)
  })
}

test('project roles keep QC read-only and delegation with the lead', () => {
  const config = JSON.parse(readFileSync('opencode.json', 'utf8'))
  expect(config.default_agent).toBe('lead')
  expect(config.compaction.auto).toBe(true)
  expect(
    config.plugins.some((id: string) =>
      id.startsWith('@hueyexe/opencode-ensemble@'),
    ),
  ).toBe(true)
  for (const role of ['lead', 'dev-ui', 'dev-be', 'qc']) {
    const text = readFileSync(`.opencode/agents/${role}.md`, 'utf8')
    const header = parse(text.split('---')[1] ?? '')
    expect(header.mode).toBe(role === 'lead' ? 'primary' : 'subagent')
    const rules = header.permissions as {
      action: string
      resource: string
      effect: string
    }[]
    function denied(action: string) {
      return (
        rules.findLast(
          (rule) =>
            (rule.action === action || rule.action === '*') &&
            rule.resource === '*',
        )?.effect === 'deny'
      )
    }
    if (role !== 'lead') {
      expect(denied('subagent')).toBe(true)
      expect(denied('shell')).toBe(true)
      expect(
        rules
          .filter(
            (rule) =>
              (rule.action === 'shell' || rule.action === '*') &&
              rule.effect === 'allow',
          )
          .map((rule) => rule.resource)
          .sort(),
      ).toEqual(
        role === 'qc'
          ? []
          : [
              'bun run check:docs',
              'bun run verify *',
              'git diff',
              'git status --short',
            ],
      )
    }
    if (role === 'qc') expect(denied('edit')).toBe(true)
    if (role === 'lead') expect(text).toContain('worktree: false')
  }
})
