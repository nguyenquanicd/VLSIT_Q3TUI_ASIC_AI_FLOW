import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../../src/api/error'
import type { ToolCallDetails } from '../../src/api/tools'
import type {
  ArtifactView,
  PassCheck,
  ResolvedArtifact,
  ResolvedStep,
} from '../../src/api/workflow'
import { evaluateChecks } from '../../src/server/artifacts/checks'
import { buildView } from '../../src/server/artifacts/views'

const report: ResolvedArtifact = {
  id: 'report',
  paths: ['*.json'],
  excludes: [],
  source: { kind: 'output', stepId: 's.lint', mode: 'create' },
  consumers: [],
  modifiers: [],
}
const step: ResolvedStep = {
  id: 's.lint',
  displayName: 'Lint',
  path: 'STEP.md',
  definition: { kind: 'step', id: 'lint', source: { kind: 'project' } },
  parameters: {},
  inputs: [],
  outputs: ['report'],
  modifies: [],
  gate: 'manual',
  tasks: [],
  model: null,
  taskFlow: { runner: 'builtin', invocations: [] },
  checks: [],
}
function evidence(data: Record<string, string>) {
  const files = Object.entries(data).map(([path, value]) => ({
    path,
    size: Buffer.byteLength(value),
    binary: false,
  }))
  const read = (path: string) => Buffer.from(data[path] ?? '')
  return { files, read }
}
function view(spec: ArtifactView, data: Record<string, string>) {
  const { files, read } = evidence(data)
  return buildView({ ...report, view: spec }, files, read)
}
const table: ArtifactView = {
  kind: 'table',
  rows: '$.groups[*].rows[*]',
  id: 'key',
  columns: ['value'],
  title: 'Results',
  review: true,
}
const sections: ArtifactView = { kind: 'sections', review: true }
const row = (key: string, value = 1) =>
  JSON.stringify({ groups: [{ rows: [{ key, value }] }] })
test('table concatenates sorted evidence and binds stable item revisions to complete rows', () => {
  const a = view(table, { 'z.json': row('z'), 'a.json': row('a') })
  if (a.view.kind !== 'table') throw Error()
  expect(a.view.title).toBe('Results')
  expect(a.view.rows.items.map((r) => r.id)).toEqual(['a', 'z'])
  const first = a.view.rows.items[0]
  if (!first) throw Error('Missing first row')
  expect(first.values).toEqual({ value: 1 })
  expect(a.items[0]).toEqual({
    itemId: 'a',
    itemRevision: first.revision,
    artifactId: 'report',
    path: 'a.json',
    label: 'a',
    tickets: [],
    confirmedAt: null,
  })
  expect(view(table, { 'x.json': row('a') }).items[0]?.itemRevision).toBe(
    a.items[0]?.itemRevision,
  )
  expect(
    view(table, { 'x.json': row('a', 2) }).items[0]?.itemRevision,
  ).not.toBe(a.items[0]?.itemRevision)
  expect(
    view({ ...table, review: false }, { 'x.json': row('a') }).items,
  ).toEqual([])
})
test('rejects duplicate, missing and empty IDs, missing selections and invalid JSON', () => {
  expect(() => view(table, { a: row('x'), b: row('x') })).toThrow(/Duplicate/)
  for (const text of [
    '{}',
    '{',
    row(' '),
    '{"groups":[{"rows":[{}]}]}',
    '{"groups":[{"rows":[]},{}]}',
  ])
    expect(() => view(table, { a: text })).toThrow(ApiError)
  expect(view(table, { a: '{"groups":[]}' }).items).toEqual([])
})
test('Markdown direct bodies preserve fenced markers and groups and exclude descendants', () => {
  const body = '~~~text\n# Example\n<!-- section: hidden -->\n~~~'
  const text = `# Group\n<!-- section: parent -->\n## Parent\n\n${body}\n<!-- section: child -->\n### Child\nText`
  const { view: output, items } = view(sections, { 'report.md': text })
  if (output.kind !== 'sections') throw Error()
  expect(
    output.sections.items.map((s) => [s.title, s.level, s.content]),
  ).toEqual([
    ['Group', 1, ''],
    ['Parent', 2, body],
    ['Child', 3, 'Text'],
  ])
  expect(items.map((i) => i.itemId)).toEqual(['parent', 'child'])
  const moved = view(sections, {
    'other.md': text
      .replace('## Parent', '# Parent')
      .replace('Text', 'Changed'),
  })
  expect(moved.items[0]?.itemRevision).toBe(items[0]?.itemRevision)
  expect(moved.items[1]?.itemRevision).not.toBe(items[1]?.itemRevision)
  expect(
    view(sections, { a: text.replace('Parent', 'Renamed') }).items[0]
      ?.itemRevision,
  ).not.toBe(items[0]?.itemRevision)
})
test('markers must attach immediately and uniquely, with no unreviewed preface', () => {
  const marked = '<!-- section: a -->\n# A\nBody'
  expect(() => view(sections, { a: marked, b: marked })).toThrow(/Duplicate/)
  for (const text of [
    `Intro\n${marked}`,
    '# Missing\nBody',
    '<!-- section: -->\n# A\nBody',
    '<!-- section: a -->\n\n# A',
    '<!-- section: orphan -->',
  ])
    expect(() => view(sections, { 'bad.md': text })).toThrow(/bad.md/)
  const { view: output } = view(
    { kind: 'sections' },
    { a: 'Intro\n\nTitle\n=====\nText' },
  )
  if (output.kind !== 'sections') throw Error()
  expect(output.sections.items.map((s) => s.level)).toEqual([0, 1])
})
test('document and file views use revision metadata, invalid diagram syntax blocks acceptance', () => {
  expect(view({ kind: 'document' }, { a: 'one' }).view).toMatchObject({
    kind: 'document',
    file: { path: 'a' },
  })
  expect(() => view({ kind: 'document' }, { a: '', b: '' })).toThrow(ApiError)
  expect(view({ kind: 'files' }, { b: '', a: '' }).view).toMatchObject({
    files: { items: [{ path: 'a' }, { path: 'b' }] },
  })
  for (const format of ['mermaid\ngraph TD\nA -->', 'wavedrom\n{signal:'])
    expect(() =>
      view({ kind: 'document' }, { 'bad.md': `~~~${format}\n~~~` }),
    ).toThrow(/block 1/)
  expect(
    view(
      { kind: 'document' },
      { 'a.md': '~~~wavedrom\n{signal:[{wave:"0.",period:2}]}\n~~~' },
    ).items,
  ).toEqual([])
})

const json: PassCheck = {
  kind: 'json',
  artifact: 'report',
  select: '$.errors',
  measure: 'length',
  operator: 'eq',
  value: 0,
  onFail: 'fail',
}
function checks(
  data: Record<string, string>,
  list: PassCheck[],
  calls = new Map<string, ToolCallDetails>(),
) {
  const { files, read } = evidence(data)
  return evaluateChecks(
    { ...step, checks: list },
    [report],
    new Map([['report', files]]),
    read,
    calls,
  )
}
test('checks every JSON file and distinguishes empty arrays, missing evidence and warnings', () => {
  const good = '{"errors":[]}'
  const exists: PassCheck = {
    kind: 'exists',
    artifact: 'report',
    onFail: 'fail',
  }
  expect(checks({}, [exists, json]).map((c) => c.status)).toEqual([
    'failed',
    'failed',
  ])
  expect(
    checks({ a: good, b: good }, [exists, json]).map((c) => c.status),
  ).toEqual(['passed', 'passed'])
  for (const bad of ['{', '{}', '{"errors":[1]}']) {
    expect(
      checks({ a: good, b: bad }, [{ ...json, onFail: 'warn' }, exists]).map(
        (c) => c.status,
      ),
    ).toEqual(['warning', 'passed'])
  }
  expect(
    checks({ a: '{"a":[{"x":[1,2]},{"x":[3]}]}' }, [
      { ...json, select: '$.a[*].x[*]', measure: 'value', value: [1, 2, 3] },
      {
        ...json,
        select: '$.a[1].x[0]',
        measure: 'value',
        operator: 'ge',
        value: 3,
      },
      { ...json, select: '$.constructor', operator: 'ne' },
    ]).map((c) => c.status),
  ).toEqual(['passed', 'passed', 'failed'])
})
test('tool checks use completed invocation evidence and never infer zero parser counts', () => {
  const call: ToolCallDetails = {
    id: 'latest',
    retryOf: null,
    taskInvocationId: 'runtime',
    executionId: 'execution',
    stepId: step.id,
    tool: 'lint',
    worktree: 'tree',
    cpuCores: null,
    ramBytes: null,
    readBytesPerSecond: null,
    writeBytesPerSecond: null,
    status: 'completed',
    statusAt: 'now',
    lastLogAt: null,
    progress: null,
    waitReason: null,
    actions: [],
    startedAt: 'before',
    endedAt: 'now',
    exitCode: 0,
    errors: 0,
    warnings: null,
  }
  const tool: PassCheck = {
    kind: 'tool',
    call: 'full_lint',
    measure: 'value',
    select: '$.errors',
    operator: 'eq',
    value: 0,
    onFail: 'fail',
  }
  const calls = new Map([['full_lint', call]])
  const result = checks(
    {},
    [
      tool,
      { ...tool, select: '$.warnings' },
      { ...tool, select: '$.exit_code' },
      { ...tool, call: 'other' },
    ],
    calls,
  )
  expect(result.map((r) => r.status)).toEqual([
    'passed',
    'failed',
    'passed',
    'failed',
  ])
  expect(result[0]?.evidence).toEqual([{ kind: 'tool_call', id: 'latest' }])
  call.status = 'failed'
  expect(checks({}, [tool], calls)[0]?.status).toBe('failed')
})
test('schema validation resolves beside STEP.md and validates each evidence blob', () => {
  const dir = mkdtempSync(join(tmpdir(), 'q3-schema-'))
  try {
    const path = join(dir, 'STEP.md')
    writeFileSync(path, '')
    const schema = 'schema.json'
    const validate = (text: string) => {
      const { files, read } = evidence({ a: '{"ok":true}', b: text })
      return evaluateChecks(
        { ...step, path },
        [{ ...report, schema }],
        new Map([['report', files]]),
        read,
        new Map(),
      )
    }
    expect(() => validate('{}')).toThrow(ApiError)
    writeFileSync(
      join(dir, schema),
      JSON.stringify({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        required: ['ok'],
      }),
    )
    expect(validate('{"ok":true}')).toEqual([])
    expect(() => validate('{}')).toThrow(/Schema mismatch in b/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
