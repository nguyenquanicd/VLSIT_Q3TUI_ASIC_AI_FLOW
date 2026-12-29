import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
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
import { join } from 'node:path'
import { diagnosticDefinition } from '../../src/api/definition-preview'
import type { DefinitionDraft, WorkflowApi } from '../../src/api/workflow'
import { selectedFlow, workflow } from '../../src/server/definitions/workflow'
import { updateSiteIgnores } from '../../src/server/workspace/project'

let root: string
let home: string
let api: WorkflowApi
const source = { kind: 'project' } as const
const user = { kind: 'user' } as const
const step = { kind: 'step', id: 'lint', source: user } as const
const stage = { kind: 'stage', id: 'verify', source } as const
const flow = { kind: 'flow', id: 'chip', source } as const
const key = { source, id: flow.id }
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'workflow-'))
  home = join(root, 'user')
  mkdirSync(join(root, '.q3studio'))
  api = workflow(root, home)
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

async function create() {
  for (const key of [step, stage, flow])
    await api.createDefinition({
      key,
      content: await api.getDefinitionTemplate(key.kind),
    })
}
test('templates create a real cross-scope flow and selection survives reopening', async () => {
  await create()
  expect(await selectedFlow(root)).toBeNull()
  await api.selectFlow(key)
  expect(await selectedFlow(root)).toEqual(key)
  const reopened = workflow(root, home)
  const result = await reopened.resolveFlow(key)
  expect(result.key).toEqual(key)
  expect((await api.getDefinition(step)).content).toContain('<!-- draft -->')
  expect((await api.getDefinition(stage)).content).toContain(
    '<!-- SYSTEM PROMPT -->',
  )
  expect(result.stages[0]?.steps[0]).toMatchObject({
    id: 'verify.lint',
    definition: step,
    path: join(home, 'steps', 'lint', 'STEP.md'),
    internetAccess: false,
  })
  expect((await api.listFlows()).map((item) => item.key)).toEqual([flow])
  expect((await api.previewStage({ stage })).resolved?.steps[0]?.step).toBe(
    'lint',
  )
  expect((await api.previewStep({ step })).resolved?.tasks[0]?.type).toBe('llm')
})

test('flow capture retains the resolved STEP web access declaration across edits', async () => {
  await create()
  const original = await api.getDefinition(step)
  const store = workflow(root, home)
  const before = store.captureFlow(key)
  const content = original.content.replace(
    'description:',
    'internet_access: true\ndescription:',
  )
  const saved = await api.saveDefinition({
    key: step,
    revision: original.revision,
    content,
  })
  const enabled = store.captureFlow(key)
  expect(enabled.flow.stages[0]?.steps[0]?.internetAccess).toBe(true)
  expect(enabled.documents).toContainEqual(saved)

  const invalid = content.replace(
    'internet_access: true',
    'internet_access: "true"',
  )
  await expect(
    api.saveDefinition({
      key: step,
      revision: saved.revision,
      content: invalid,
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(readFileSync(saved.path, 'utf8')).toBe(content)

  await api.saveDefinition({
    key: step,
    revision: saved.revision,
    content: original.content,
  })
  expect(store.captureFlow(key).flow.stages[0]?.steps[0]?.internetAccess).toBe(
    false,
  )
  expect(before.flow.stages[0]?.steps[0]?.internetAccess).toBe(false)
  expect(enabled.flow.stages[0]?.steps[0]?.internetAccess).toBe(true)
})

test('creates a definition beside supporting files and keeps them', async () => {
  const content = await api.getDefinitionTemplate('step')
  const target = { kind: 'step', id: 'assets', source } as const
  const folder = join(root, '.q3studio', 'steps', 'assets')
  mkdirSync(join(folder, 'md'), { recursive: true })
  writeFileSync(join(folder, 'md', 'rules.md'), 'rules')
  // A rejected create leaves the directory and its files.
  await expect(
    api.createDefinition({ key: target, content: 'invalid' }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(readFileSync(join(folder, 'md', 'rules.md'), 'utf8')).toBe('rules')
  const doc = await api.createDefinition({ key: target, content })
  expect(readFileSync(doc.path, 'utf8')).toBe(content)
  expect(readFileSync(join(folder, 'md', 'rules.md'), 'utf8')).toBe('rules')
  await expect(
    api.createDefinition({ key: target, content }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('refuses to create or duplicate into a claimed or linked directory', async () => {
  const content = await api.getDefinitionTemplate('step')
  const original = { kind: 'step', id: 'original', source } as const
  await api.createDefinition({ key: original, content })
  const steps = join(root, '.q3studio', 'steps')
  mkdirSync(join(root, 'elsewhere'))
  symlinkSync(join(root, 'elsewhere'), join(steps, 'linked'))
  writeFileSync(join(steps, 'file'), 'not a directory')
  for (const id of ['linked', 'file'])
    await expect(
      api.createDefinition({
        key: { kind: 'step', id, source },
        content,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(existsSync(join(root, 'elsewhere', 'STEP.md'))).toBe(false)
  mkdirSync(join(steps, 'copy'))
  writeFileSync(join(steps, 'copy', 'notes.md'), 'mine')
  await expect(
    api.duplicateDefinition({
      source: original,
      destination: { kind: 'step', id: 'copy', source },
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(existsSync(join(steps, 'copy', 'STEP.md'))).toBe(false)
})

test('revalidates saves, preserves bytes and rejects stale or colliding writes', async () => {
  const content = await api.getDefinitionTemplate('step')
  const doc = await api.createDefinition({ key: step, content })
  await expect(
    api.createDefinition({ key: step, content }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(
    api.saveDefinition({ ...doc, key: step, content: 'invalid' }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(readFileSync(doc.path, 'utf8')).toBe(content)
  const edited = content.replace(
    'description:',
    'display_name: Custom\ndescription:',
  )
  const saved = await api.saveDefinition({
    key: step,
    revision: doc.revision,
    content: edited,
  })
  expect(saved.displayName).toBe('Custom')
  expect(saved.revision).not.toBe(doc.revision)
  writeFileSync(doc.path, content)
  await expect(
    api.saveDefinition({
      key: step,
      revision: saved.revision,
      content: edited,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('shadowing redirects dependents and deletion rechecks live references', async () => {
  await create()
  const local = { ...step, source }
  await api.duplicateDefinition({ source: step, destination: local })
  expect(await api.getDefinitionDependents(step)).toHaveLength(0)
  expect((await api.getDefinitionDependents(local))[0]?.key).toEqual(stage)
  expect((await api.getDefinitionDependents(stage))[0]?.key).toEqual(flow)
  await expect(api.deleteDefinition(local)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  await api.deleteDefinition(step)
  await api.deleteDefinition(flow)
  await api.deleteDefinition(stage)
  await api.deleteDefinition(local)
  await expect(api.getDefinition(local)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
})

function markdown(body: string) {
  return `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Test\n${body}\n---\n`
}

function revision(content: string) {
  return createHash('sha256').update(content).digest('hex')
}

test('locates an unsaved project step rather than its saved user sibling', async () => {
  await create()
  const saved = await api.getDefinition(step)
  const local = { ...step, source }
  const content = '---\nschema_version: 1\ndescription: Unsaved'
  const draft = { key: local, content }
  const path = join(root, '.q3studio', 'steps', local.id, 'STEP.md')
  const expected = {
    origin: { key: local, revision: revision(content) },
    location: { path, line: 3, column: 1 },
  }

  const direct = await api.previewStep({ step: local, drafts: [draft] })
  expect(direct.resolved).toBeNull()
  expect(direct.diagnostics).toMatchObject([expected])
  const nested = await api.previewFlow({ flow: key, drafts: [draft] })
  expect(nested.resolved).toBeNull()
  expect(nested.diagnostics).toMatchObject([expected])
  const diagnostic = nested.diagnostics[0]
  if (!diagnostic) throw Error('Missing nested diagnostic.')
  expect(diagnosticDefinition(diagnostic)).toEqual(local)
  expect(JSON.parse(JSON.stringify(diagnostic)).origin).toEqual(expected.origin)
  expect(await api.validateDefinition(draft)).toEqual({
    valid: false,
    diagnostics: direct.diagnostics,
  })

  expect((await api.previewStep({ step })).diagnostics).toEqual([])
  expect((await api.previewFlow({ flow: key })).diagnostics).toEqual([])
  expect((await api.getDefinition(step)).revision).toBe(saved.revision)
  expect(existsSync(path)).toBe(false)
})

test('locates nested failures against saved or overlaid bytes on each request', async () => {
  await create()
  const saved = await api.getDefinition(stage)
  const flowDoc = await api.getDefinition(flow)
  const onDisk = 'Invalid saved stage'
  const overlaid = '---\nschema_version: 1\ndescription: Stage overlay'
  writeFileSync(saved.path, onDisk)
  const draft = { key: stage, content: overlaid }

  for (const [drafts, content, line] of [
    [[], onDisk, 1],
    [[draft], overlaid, 3],
  ] as const) {
    const expected = {
      origin: { key: stage, revision: revision(content) },
      location: { path: saved.path, line, column: 1 },
    }
    const nested = await api.previewFlow({ flow: key, drafts: [...drafts] })
    expect(nested.diagnostics).toMatchObject([expected])
    const direct = await api.previewStage({ stage, drafts: [...drafts] })
    expect(direct.diagnostics).toMatchObject([expected])
  }

  const validated = await api.validateDefinition({
    key: flow,
    content: `${flowDoc.content}\nFlow validation draft`,
  })
  expect(validated.valid).toBe(false)
  expect(validated.diagnostics).toMatchObject([
    {
      origin: { key: stage, revision: revision(onDisk) },
      location: { path: saved.path, line: 1, column: 1 },
    },
  ])

  const invalidFlow = 'Invalid flow overlay'
  const own = await api.previewFlow({
    flow: key,
    drafts: [draft, { key: flow, content: invalidFlow }],
  })
  expect(own.diagnostics).toMatchObject([
    {
      origin: { key: flow, revision: revision(invalidFlow) },
      location: { path: flowDoc.path, line: 1, column: 1 },
    },
  ])
  expect(readFileSync(saved.path, 'utf8')).toBe(onDisk)
  expect(readFileSync(flowDoc.path, 'utf8')).toBe(flowDoc.content)
})

test('overlays new definitions together and diagnoses cycles without creating files', async () => {
  const drafts = [
    { key: step, content: await api.getDefinitionTemplate('step') },
    {
      key: stage,
      content: `${markdown('steps: [lint, {lint: {as: second}}]')}<!-- SYSTEM PROMPT -->
Review the lint results.
<!-- /SYSTEM PROMPT -->`,
    },
    { key: flow, content: markdown('stages: [verify]') },
  ]
  const preview = await api.previewFlow({ flow: key, drafts })
  expect(preview.resolved?.dependencies).toEqual([
    { from: 'verify.lint', to: 'verify.second', reason: 'stage_order' },
  ])
  drafts[2] = {
    key: flow,
    content: markdown(
      'stages:\n  - verify:\n      overrides:\n        lint:\n          run_after: [second]',
    ),
  }
  const invalid = await api.previewFlow({ flow: key, drafts })
  expect(invalid.diagnostics[0]?.message).toContain('cycle')
  expect(await api.listFlows()).toHaveLength(0)
  expect(existsSync(home)).toBe(false)
  expect(await selectedFlow(root)).toBeNull()
})

test('invalid saved Markdown remains editable and selectable', async () => {
  await create()
  const doc = await api.getDefinition(flow)
  writeFileSync(doc.path, '---\nstages: [\n---\n')
  expect((await api.listFlows())[0]?.displayName).toBe(flow.id)
  expect((await api.getDefinition(flow)).content).toContain('stages: [')
  await api.selectFlow(key)
  expect(await selectedFlow(root)).toEqual(key)
  await expect(api.resolveFlow(key)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  })
  await expect(api.selectFlow({ ...key, id: 'missing' })).rejects.toMatchObject(
    { code: 'NOT_FOUND' },
  )
  expect(await selectedFlow(root)).toEqual(key)
})

test('blocks traversal, linked writes and selection escapes', async () => {
  const content = await api.getDefinitionTemplate('step')
  for (const id of ['..', '../escape', 'a/b', 'a\\b', '']) {
    await expect(
      api.createDefinition({ key: { ...step, id }, content }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  await create()
  const base = join(root, '.q3studio')
  mkdirSync(join(base, 'steps'))
  symlinkSync(
    join(home, 'steps', 'lint'),
    join(base, 'steps', 'lint'),
    'junction',
  )
  const local = { ...step, source }
  expect((await api.getDefinition(local)).readOnly).toBe(true)
  await expect(api.deleteDefinition(local)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
  symlinkSync(home, join(base, 'state'), 'junction')
  await expect(api.selectFlow(key)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
  })
  expect(existsSync(join(home, 'selected-flow.json'))).toBe(false)
})

test('resolves parameter forwarding, checks, output paths and artifact dependencies', async () => {
  const producer = markdown(`params:
  report: {type: string, required: true}
  output: {type: string, default: reports/lint.json}
outputs:
  "{{report}}":
    paths: ["{{output}}"]
pass:
  - kind: exists
    artifact: "{{report}}"
    on_fail: warn`)
  await api.createDefinition({ key: step, content: producer })
  await api.createDefinition({
    key: { ...step, id: 'review' },
    content: markdown('inputs: [result]'),
  })
  await api.createDefinition({
    key: stage,
    content: markdown(`params:
  name: {type: string, default: result}
steps:
  - lint:
      with: {report: "{{name}}"}
  - review`),
  })
  await api.createDefinition({
    key: flow,
    content: markdown('stages: [verify]'),
  })
  const result = await api.resolveFlow(key)
  expect(result.stages[0]?.parameters).toEqual({ name: 'result' })
  expect(result.stages[0]?.steps[0]?.checks).toEqual([
    { kind: 'exists', artifact: 'result', onFail: 'warn' },
  ])
  expect(result.artifacts[0]?.paths).toEqual(['reports/lint.json'])
  expect(result.dependencies).toContainEqual({
    from: 'verify.lint',
    to: 'verify.review',
    reason: 'artifact',
    artifactId: 'result',
  })
  const invalid = await api.previewFlow({
    flow: key,
    drafts: [
      {
        key: flow,
        content: markdown('stages: [{verify: {with: {name: false}}}]'),
      },
    ],
  })
  expect(invalid.diagnostics[0]?.message).toContain('Invalid parameter')
})

test('resolves conditional invocation sequences and loops from effective values per step instance', async () => {
  const drafts = [
    {
      key: step,
      content: `${markdown(`params:
  mode: {type: string, default: plain}
tasks:
  - lint: {type: tool, tool: lint}
  - assess: {type: llm, output_format: text}
run:
  - lint: {as: start}
  - inactive: {when: 'mode == "never"', next: absent}
  - lint: {as: route, when: 'mode == "plain"'}
  - assess: {as: route, when: 'mode == "review"', next: [repair, done]}
  - lint: {as: repair, when: 'mode == "review"', next: start}
  - lint: {as: done, when: 'mode != "skip"'}`)}
<!-- assess -->
Review the lint findings.
<!-- /assess -->`,
    },
    {
      key: stage,
      content: `${markdown(`params:
  selection: {type: string}
steps:
  - lint: {with: {mode: "{{selection}}"}}`)}
<!-- SYSTEM PROMPT -->
Review the design.
<!-- /SYSTEM PROMPT -->`,
    },
    {
      key: flow,
      content: markdown(`stages:
  - verify
  - verify: {as: review, with: {selection: review}}
  - verify:
      as: skip
      with: {selection: review}
      overrides:
        lint: {with: {mode: skip}}`),
    },
  ]
  for (const draft of drafts) await api.createDefinition(draft)
  const result = await api.resolveFlow(key)
  expect(result.stages.map((s) => s.steps[0]?.taskFlow)).toEqual([
    {
      runner: 'builtin',
      invocations: [
        { id: 'start', taskId: 'lint', next: 'route', arguments: {} },
        { id: 'route', taskId: 'lint', next: 'done', arguments: {} },
        { id: 'done', taskId: 'lint', next: null, arguments: {} },
      ],
    },
    {
      runner: 'builtin',
      invocations: [
        { id: 'start', taskId: 'lint', next: 'route', arguments: {} },
        {
          id: 'route',
          taskId: 'assess',
          next: ['repair', 'done'],
          arguments: {},
        },
        { id: 'repair', taskId: 'lint', next: 'start', arguments: {} },
        { id: 'done', taskId: 'lint', next: null, arguments: {} },
      ],
    },
    {
      runner: 'builtin',
      invocations: [{ id: 'start', taskId: 'lint', next: null, arguments: {} }],
    },
  ])
})

test('rejects invalid active invocation graphs and locates the run declaration', async () => {
  const prefix = `params:
  enabled: {type: boolean, default: false}
  unset: {type: boolean}
tasks:
  - lint: {type: tool, tool: lint}
  - assess: {type: llm, output_format: text}
run:`
  for (const [entries, error] of [
    ['- lint: {when: "unknown == true"}', 'Missing parameter unknown'],
    ['- lint: {when: "unset == true"}', 'Missing parameter unset'],
    [`- lint: {when: 'enabled == "yes"'}`, 'Incompatible operands for enabled'],
    [
      '- lint\n  - lint: {as: lint, when: "enabled == false"}',
      'Duplicate run ID: lint.',
    ],
    [
      '- lint: {next: assess}\n  - assess: {when: "enabled == true"}',
      'Unknown successor: assess.',
    ],
    [
      '- assess: {next: [assess, lint]}\n  - lint: {when: "enabled == true"}',
      'Unknown successor: lint.',
    ],
    [
      '- lint: {next: [lint], when: "enabled == false"}',
      'Only an LLM task may declare a successor list.',
    ],
    ['- missing: {when: "enabled == false"}', 'Unknown task: missing.'],
  ]) {
    const content = `${markdown(`${prefix}\n  ${entries}`)}
<!-- assess -->
Review the lint findings.
<!-- /assess -->`
    const result = await api.previewFlow({
      flow: key,
      drafts: [
        { key: step, content },
        { key: stage, content: markdown('steps: [{lint: {as: analysis}}]') },
        { key: flow, content: markdown('stages: [{verify: {as: design}}]') },
      ],
    })
    expect(result.resolved).toBeNull()
    expect(result.diagnostics).toHaveLength(1)
    const diagnostic = result.diagnostics[0]
    expect(diagnostic?.message).toContain('design.analysis run.')
    expect(diagnostic?.message).toContain(error)
    expect(diagnostic?.location).toEqual({
      path: join(home, 'steps', 'lint', 'STEP.md'),
      line: content.split('\n').indexOf('run:') + 1,
      column: 1,
    })
  }
})

test('requires a unique stage system prompt only when an effective task uses an LLM', async () => {
  const review = { ...step, id: 'review' }
  const reviewContent = `${markdown(`params:
  enabled: {type: boolean, default: false}
tasks:
  - summarize: {type: llm, output_format: text}
run:
  - summarize: {as: report, when: 'enabled == true'}`)}
<!-- summarize -->Summarize the lint results.<!-- /summarize -->`
  await api.createDefinition({
    key: step,
    content: markdown('tasks: [{lint: {type: tool, tool: lint}}]'),
  })
  await api.createDefinition({ key: review, content: reviewContent })
  const stageContent = markdown(`params:
  enabled: {type: boolean, default: false}
steps:
  - lint
  - review:
      as: summary
      with: {enabled: "{{enabled}}"}
      when: 'enabled == true'
  - review: {as: optional}`)
  const doc = await api.createDefinition({ key: stage, content: stageContent })
  const preview = (
    options: string,
    body = '',
    drafts: DefinitionDraft[] = [],
  ) =>
    api.previewFlow({
      flow: key,
      drafts: [
        { key: flow, content: markdown(`stages: [{verify: ${options}}]`) },
        { key: stage, content: stageContent + body },
        ...drafts,
      ],
    })
  expect(
    (await preview('{}')).resolved?.stages[0]?.steps.map((s) => s.id),
  ).toEqual(['verify.lint', 'verify.optional'])
  expect(
    (await preview('{with: {enabled: true}, drop: [summary]}')).diagnostics,
  ).toEqual([])
  const enabled = '{as: signoff, with: {enabled: true}}'
  const system =
    '<!-- SYSTEM PROMPT -->Review the design.<!-- /SYSTEM PROMPT -->'
  expect((await preview(enabled, system)).resolved?.stages[0]?.id).toBe(
    'signoff',
  )
  for (const [body, error] of [
    ['', 'Missing'],
    ['<!-- SYSTEM PROMPT --> \n<!-- /SYSTEM PROMPT -->', 'Empty'],
    [system + system, 'Duplicate'],
  ]) {
    const result = await preview(enabled, body)
    expect(result.resolved).toBeNull()
    expect(result.diagnostics).toMatchObject([
      {
        message: `Stage signoff: ${error} prompt block for SYSTEM PROMPT.`,
        location: { path: doc.path },
      },
    ])
  }
  const extension = reviewContent.replace(
    "run:\n  - summarize: {as: report, when: 'enabled == true'}",
    'runner: extension',
  )
  const result = await preview('{}', '', [{ key: review, content: extension }])
  expect(result.diagnostics[0]?.message).toBe(
    'Stage verify: Missing prompt block for SYSTEM PROMPT.',
  )
})

test('resolves task artifact grants per step after condition and parameter resolution', async () => {
  const producer = { ...step, id: 'produce' }
  const definition = `params:
  source: {type: string, required: true}
  result: {type: string, default: report}
  enabled: {type: boolean, default: true}
inputs:
  - "{{source}}": {when: 'enabled == true'}
outputs:
  "{{result}}":
    paths: [report.md]
modifies: [notes]
tasks:
  - generate:
      type: tool
      tool: lint
      read: ["{{source}}", notes]
      write: ["{{result}}", notes]
  - inspect:
      type: tool
      tool: lint
      read: ["{{result}}"]
run:
  - generate: {as: emit}
  - inspect`
  const doc = await api.createDefinition({
    key: step,
    content: markdown(definition),
  })
  await api.createDefinition({
    key: producer,
    content: markdown('outputs:\n  upstream: {paths: [source.md]}'),
  })
  await api.createDefinition({
    key: stage,
    content: markdown(`steps:
  - produce
  - lint: {as: analysis, with: {source: upstream}}`),
  })
  await api.createDefinition({
    key: flow,
    content: markdown(`stages:
  - verify:
      overrides:
        analysis: {with: {result: final}}
sources:
  notes: {paths: [notes.md], writable: true}`),
  })
  const result = await api.resolveFlow(key)
  expect(result.stages[0]?.steps[1]).toMatchObject({
    id: 'verify.analysis',
    tasks: [
      {
        id: 'generate',
        read: ['upstream', 'notes'],
        write: [
          { artifactId: 'final', from: 'direct' },
          { artifactId: 'notes', from: 'direct' },
        ],
      },
      { id: 'inspect', read: ['final'] },
    ],
  })
  const noInput = definition.replace('default: true', 'default: false')
  const excludedOutput = definition.replace(
    'paths: [report.md]',
    "paths: [report.md]\n    when: 'enabled == false'",
  )
  for (const [draft, taskField, artifact] of [
    [noInput, 'generate.read', 'upstream'],
    [excludedOutput, 'generate.write', 'final'],
    [
      definition.replace(
        'write: ["{{result}}", notes]',
        'write: ["{{source}}"]',
      ),
      'generate.write',
      'upstream',
    ],
  ] as const) {
    const content = markdown(draft)
    const invalid = await api.previewFlow({
      flow: key,
      drafts: [{ key: step, content }],
    })
    expect(invalid.resolved).toBeNull()
    expect(invalid.diagnostics).toMatchObject([
      {
        message: expect.stringContaining(
          `verify.analysis tasks.${taskField}: Artifact ${artifact}`,
        ),
        location: {
          path: doc.path,
          line: content.split('\n').indexOf('tasks:') + 1,
          column: 1,
        },
      },
    ])
  }
  const inactive = noInput.replace(
    '  - generate: {as: emit}',
    "  - generate: {as: emit, when: 'enabled == true'}",
  )
  const skipped = await api.previewFlow({
    flow: key,
    drafts: [{ key: step, content: markdown(inactive) }],
  })
  expect(skipped.diagnostics).toEqual([])
  expect(skipped.resolved?.stages[0]?.steps[1]?.taskFlow).toMatchObject({
    invocations: [{ id: 'inspect', next: null }],
  })
})

test('linked site definitions are read-only and can be duplicated into user storage', async () => {
  const base = join(root, '.q3studio')
  const site = join(base, 'sites', 'tools', 'steps', 'lint')
  mkdirSync(site, { recursive: true })
  mkdirSync(join(base, 'steps'))
  const content = await api.getDefinitionTemplate('step')
  writeFileSync(join(site, 'STEP.md'), content)
  symlinkSync(site, join(base, 'steps', 'lint'), 'junction')
  const linked = { ...step, source: { kind: 'site', siteId: 'tools' } } as const
  expect((await api.listDefinitions('step'))[0]).toMatchObject({
    key: linked,
    readOnly: true,
  })
  expect(
    (await api.duplicateDefinition({ source: linked, destination: step }))
      .content,
  ).toBe(content)
  expect((await api.getDefinition(linked)).readOnly).toBe(true)
})

test('requires ordered modifiers and connects readers to the final writer', async () => {
  const drafts = [
    { key: step, content: markdown('modifies: [rtl]') },
    { key: { ...step, id: 'read' }, content: markdown('inputs: [rtl]') },
    { key: stage, content: markdown('steps: [lint]') },
    { key: { ...stage, id: 'inspect' }, content: markdown('steps: [read]') },
  ]
  const preview = (after: string) =>
    api.previewFlow({
      flow: key,
      drafts: [
        ...drafts,
        {
          key: flow,
          content: markdown(`sources:
  rtl: {paths: [src/core.sv], writable: true}
stages:
  - verify
  - verify:
      as: fix
      ${after}
  - inspect`),
        },
      ],
    })
  expect((await preview('')).diagnostics[0]?.message).toContain(
    'Unordered modifiers',
  )
  const result = await preview('overrides: {lint: {run_after: [verify.lint]}}')
  expect(result.resolved?.artifacts[0]?.modifiers).toEqual([
    'verify.lint',
    'fix.lint',
  ])
  expect(result.resolved?.dependencies).toContainEqual({
    from: 'fix.lint',
    to: 'inspect.read',
    reason: 'artifact',
    artifactId: 'rtl',
  })
})

test('site ignore rules preserve unrelated files and user rules', () => {
  const file = join(root, '.gitignore')
  writeFileSync(file, 'custom/\n')
  const links = [{ kind: 'step', name: 'x', alias: 'tools-x' }] as const
  updateSiteIgnores(root, [{ links: [...links] }])
  expect(readFileSync(file, 'utf8')).toContain('/steps/tools-x\n')
  updateSiteIgnores(root, [])
  expect(readFileSync(file, 'utf8')).toBe('custom/\n')
})

test('catalog refreshes labels after an external same-length edit', async () => {
  await create()
  const { path } = await api.getDefinition(flow)
  for (const name of ['Alpha', 'Bravo', 'Alpha']) {
    writeFileSync(path, `---\ndisplay_name: ${name}\n---\n`)
    expect((await api.listFlows())[0]?.displayName).toBe(name)
  }
})
