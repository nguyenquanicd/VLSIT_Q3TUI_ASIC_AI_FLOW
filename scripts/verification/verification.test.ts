import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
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
