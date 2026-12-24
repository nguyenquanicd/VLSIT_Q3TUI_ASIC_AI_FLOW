import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { record, same } from './evidence'
import { affected, commands, matrix } from './verify'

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
    }
    if (role === 'qc') expect(denied('edit')).toBe(true)
    if (role === 'lead') expect(text).toContain('worktree: false')
  }
})
