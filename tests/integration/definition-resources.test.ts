import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  captureResources,
  pinModelFiles,
} from '../../src/server/definitions/resources'
import { workflow } from '../../src/server/definitions/workflow'

const key = { id: 'chip', source: { kind: 'project' } } as const
const selected = { ...key, id: 'review', kind: 'step' } as const
let root: string, home: string, project: string, step: string
let definitions: ReturnType<typeof workflow>
const model = [
  'assets:',
  '  rules: assets/rules.md',
  '  unused: assets/unused.md',
  'skills:',
  '  guide: skills/guide/SKILL.md',
  'tasks:',
  '  - assess:',
  '      type: llm',
  '      assets: [rules]',
  '      skills: [guide]',
  '      output_format: json',
  '      output_schema: response.json',
].join('\n')
function put(base: string, path: string, text: string) {
  const file = join(base, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'q3-resources-')))
  home = join(root, 'home')
  project = join(root, '.q3studio')
  step = join(project, 'steps', 'review')
  definitions = workflow(root, home)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
async function setup(
  body: string,
  stage = 'steps: [review]',
  tasks: string[] = [],
) {
  const prompts = tasks
    .map((id) => `<!-- ${id} -->\nReview the resource.\n<!-- /${id} -->\n`)
    .join('\n')
  const system = tasks.length
    ? '<!-- SYSTEM PROMPT -->\nReview the design resources.\n<!-- /SYSTEM PROMPT -->\n'
    : ''
  for (const [kind, id, fields, markdown] of [
    ['step', 'review', body, prompts],
    ['stage', 'verify', stage, system],
    ['flow', 'chip', 'stages: [verify]', ''],
  ] as const) {
    await definitions.createDefinition({
      key: { ...key, kind, id },
      content: `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Fixture\n${fields}\n---\n${markdown}`,
    })
  }
}
function setupModel(body = model, tasks = ['assess']) {
  return setup(body, 'steps: [review]', tasks)
}
function capture() {
  const documents = definitions.captureFlow(key).documents
  const doc = documents.find((d) => d.key.kind === 'step')
  if (!doc) throw new Error('Missing captured step')
  return doc
}
test('captures only selected resources in lookup order and retains no raw contents', async () => {
  await setupModel(model.replace('assets/rules.md', 'templates/report.md'))
  const missing = capture()
  expect(missing.resourceHash).toMatch(/^[a-f0-9]{64}$/)
  put(home, 'templates/report.md', 'user rules')
  const fromUser = capture()
  expect(fromUser.resourceHash).not.toBe(missing.resourceHash)
  const override = put(project, 'templates/report.md', 'project rules')
  const fromProject = capture()
  expect(fromProject.resourceHash).not.toBe(fromUser.resourceHash)
  put(home, 'templates/report.md', 'shadowed')
  put(project, 'assets/unused.md', 'unused data')
  expect(capture()).toEqual(fromProject)
  put(home, 'skills/guide/SKILL.md', 'skill instructions')
  const skill = capture()
  expect(skill.resourceHash).not.toBe(fromProject.resourceHash)
  put(step, 'response.json', '{"title":"response marker"}')
  const schema = capture()
  expect(schema.resourceHash).not.toBe(skill.resourceHash)
  expect(schema.revision).toBe(missing.revision)
  expect(JSON.stringify(definitions.captureFlow(key))).not.toMatch(
    /project rules|skill instructions|response marker/,
  )
  expect(await definitions.getDefinition(selected)).not.toHaveProperty(
    'resourceHash',
  )
  rmSync(override)
  expect(capture().resourceHash).not.toBe(schema.resourceHash)
})

test('pins a root-level asset without rewriting its declared key', async () => {
  await setupModel(model.replace('assets/rules.md', './reference.md'))
  const asset = put(project, 'reference.md', 'snapshot content')
  // A file beside the STEP is not looked up as a shared resource.
  put(step, 'reference.md', 'not the shared resource')
  const snapshot = capture()
  const hash = createHash('sha256').update('snapshot content').digest('hex')
  const resource = JSON.stringify([true, './reference.md'])
  expect(snapshot.modelFiles?.[resource]).toEqual({ hash, root: project })
  const state = join(project, 'state')
  const pin = join(state, 'model-inputs', hash)
  expect(existsSync(pin)).toBe(false)
  mkdirSync(state)
  pinModelFiles(root, [snapshot], new Set([snapshot.path]))
  expect(snapshot.modelFiles?.[resource]).toEqual({ hash })
  expect(readFileSync(pin, 'utf8')).toBe('snapshot content')
  writeFileSync(asset, 'current content')
  expect(capture().resourceHash).not.toBe(snapshot.resourceHash)
  expect(readFileSync(pin, 'utf8')).toBe('snapshot content')
})

test('does not pin a shared asset changed between capture and confirmation', async () => {
  await setupModel(model.replace('assets/rules.md', 'templates/report.md'))
  const asset = put(project, 'templates/report.md', 'before')
  const snapshot = capture()
  const state = join(project, 'state')
  mkdirSync(state)
  writeFileSync(asset, 'after')
  expect(() =>
    pinModelFiles(root, [snapshot], new Set([snapshot.path])),
  ).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  const hash = createHash('sha256').update('before').digest('hex')
  expect(existsSync(join(state, 'model-inputs', hash))).toBe(false)
})

test('capture applies the declaration policy even to an already resolved snapshot', async () => {
  await setupModel()
  const { flow } = definitions.captureFlow(key)
  const doc = capture()
  const path = '././sites/other/reference.md'
  const file = put(project, path, 'not a shared resource')
  const altered = {
    ...doc,
    content: doc.content.replace('assets/rules.md', path),
  }
  const before = captureResources(root, home, flow, altered)
  expect(before.modelFiles?.[JSON.stringify([true, path])]).toBeUndefined()
  writeFileSync(file, 'new content')
  expect(captureResources(root, home, flow, altered).resourceHash).toBe(
    before.resourceHash,
  )
})

test('conditional output schema changes only its active instance and the aggregate', async () => {
  await setup(
    'params:\n  mode: {type: string, default: "skip"}\noutputs:\n  report:\n    paths: [report.json]\n    schema: report.schema.json\n    when: \'mode == "emit"\'',
    'steps:\n  - review:\n      as: first\n      with: {mode: emit}\n  - review:\n      as: second',
  )
  put(step, 'report.schema.json', '{}')
  const before = capture()
  expect(before.resourceHashes?.['verify.first']).toMatch(/^[a-f0-9]{64}$/)
  expect(before.resourceHashes?.['verify.second']).toBe('')
  put(step, 'report.schema.json', '{"type":"object"}')
  const after = capture()
  expect(after.resourceHash).not.toBe(before.resourceHash)
  expect(after.resourceHashes?.['verify.first']).not.toBe(
    before.resourceHashes?.['verify.first'],
  )
  expect(after.resourceHashes?.['verify.second']).toBe('')
})

test('supplied schemas bind to the declaring step across writable modifiers', async () => {
  const patch = { ...selected, id: 'patch' } as const
  const modifier = await definitions.createDefinition({
    key: patch,
    content: `---
schema_version: 1
version: "1.0.0"
description: Fixture
modifies: [report]
---
`,
  })
  await setup(
    'outputs:\n  report: {paths: [generated.json], schema: report.schema.json}',
    'steps: [review, patch]',
  )
  const flow = { ...key, kind: 'flow' } as const
  const doc = await definitions.getDefinition(flow)
  await definitions.saveDefinition({
    key: flow,
    revision: doc.revision,
    content: doc.content.replace(
      '\n---\n',
      '\nsources:\n  report: {paths: [supplied.json], writable: true}\n---\n',
    ),
  })
  function hashes() {
    const { documents } = definitions.captureFlow(key)
    return {
      owner: documents.find((row) => row.key.id === 'review')?.resourceHash,
      modifier: documents.find((row) => row.key.id === 'patch')?.resourceHash,
    }
  }
  const owner = put(step, 'report.schema.json', '{"type":"object"}')
  const decoy = put(dirname(modifier.path), 'report.schema.json', 'false')
  const baseline = hashes()
  expect(baseline.owner).toMatch(/^[a-f0-9]{64}$/)
  expect(baseline.modifier).toBe(baseline.owner)
  writeFileSync(decoy, 'true')
  expect(hashes()).toEqual(baseline)
  writeFileSync(owner, '{"type":"array"}')
  const changed = hashes()
  expect(changed.owner).not.toBe(baseline.owner)
  expect(changed.modifier).toBe(changed.owner)

  // A generated output may legitimately use the modifier's own same-name schema.
  await definitions.saveDefinition({
    key: patch,
    revision: modifier.revision,
    content: modifier.content.replace(
      '\n---\n',
      '\noutputs:\n  extra: {paths: [extra.json], schema: report.schema.json}\n---\n',
    ),
  })
  const both = hashes()
  writeFileSync(decoy, '{"type":"string"}')
  const localChanged = hashes()
  expect(localChanged.owner).toBe(both.owner)
  expect(localChanged.modifier).not.toBe(both.modifier)
  writeFileSync(owner, '{"type":"number"}')
  const ownerChanged = hashes()
  expect(ownerChanged.owner).not.toBe(localChanged.owner)
  expect(ownerChanged.modifier).not.toBe(localChanged.modifier)
})

test('resource-free definitions retain their original snapshot shape', async () => {
  await setup('tasks:\n  - lint:\n      type: tool\n      tool: lint')
  put(step, 'addons.ts', 'unreferenced')
  for (const doc of definitions.captureFlow(key).documents) {
    expect(doc).not.toHaveProperty('resourceHash')
    expect(doc).not.toHaveProperty('resourceHashes')
  }
})
test('extension checks hash the addon without executing it', async () => {
  await setup('pass:\n  - kind: extension\n    check: custom')
  const missing = capture()
  put(step, 'addons.ts', 'throw new Error("never execute")')
  expect(capture().resourceHash).not.toBe(missing.resourceHash)
})
test('rejects traversal and hard links and compares large resources by content', async () => {
  await setupModel(model.replace('response.json', '../outside.json'))
  const outside = put(project, 'steps/outside.json', 'outside')
  mkdirSync(join(project, 'assets'), { recursive: true })
  linkSync(outside, join(project, 'assets/rules.md'))
  const before = capture()
  writeFileSync(outside, 'modified')
  expect(capture().resourceHash).toBe(before.resourceHash)
  const skill = put(home, 'skills/guide/SKILL.md', '')
  truncateSync(skill, 64 * 1024 * 1024)
  const large = capture()
  expect(large.resourceHash).not.toBe(before.resourceHash)
  truncateSync(skill, 0)
  truncateSync(skill, 64 * 1024 * 1024)
  expect(capture().resourceHash).toBe(large.resourceHash)
  writeFileSync(skill, 'normal')
  expect(capture().resourceHash).not.toBe(large.resourceHash)
})
test.skipIf(process.platform === 'win32')(
  'unsafe project overrides cannot fall through to user resources',
  async () => {
    await setupModel()
    const outside = put(root, 'outside/rules.md', 'external')
    symlinkSync(dirname(outside), join(project, 'assets'), 'dir')
    const before = capture()
    writeFileSync(outside, 'modified')
    put(home, 'assets/rules.md', 'hidden')
    expect(capture().resourceHash).toBe(before.resourceHash)
  },
)

test('site assets and skills follow the scope of the resolved step', async () => {
  await setupModel()
  const { flow } = definitions.captureFlow(key)
  const doc = capture()
  const source = { kind: 'site', siteId: 'user:tools' } as const
  const instance = flow.stages[0]?.steps[0]
  if (!instance) throw new Error('Missing fixture')
  const scoped = { ...doc, key: { ...doc.key, kind: 'step' as const, source } }
  const tree = {
    ...flow,
    stages: flow.stages.map((stage) => ({
      ...stage,
      steps: [{ ...instance, definition: scoped.key }],
    })),
  }
  const hash = () => captureResources(root, home, tree, scoped).resourceHash
  for (const path of [
    'sites/tools/assets/rules.md',
    'sites/tools/skills/guide/SKILL.md',
  ]) {
    const before = hash()
    put(project, path, 'wrong scope')
    expect(hash()).toBe(before)
    put(home, path, 'correct scope')
    expect(hash()).not.toBe(before)
  }
})

test('only invoked tasks contribute resources unless an extension selects the task', async () => {
  await setupModel(
    model.replace(
      'tasks:',
      'run: [assess]\ntasks:\n  - unused:\n      type: llm\n      assets: [unused]\n      output_format: text',
    ),
    ['assess', 'unused'],
  )
  const before = capture()
  put(project, 'assets/unused.md', 'unused')
  expect(capture()).toEqual(before)
  const doc = await definitions.getDefinition(selected)
  await definitions.saveDefinition({
    key: selected,
    revision: doc.revision,
    content: doc.content.replace('run: [assess]', 'runner: extension'),
  })
  const extension = capture()
  put(project, 'assets/unused.md', 'changed')
  expect(capture().resourceHash).not.toBe(extension.resourceHash)
})

test('legacy links fingerprint only their supplying site after project and user overrides', async () => {
  await setupModel()
  const doc = capture()
  const { flow } = definitions.captureFlow(key)
  const instance = flow.stages[0]?.steps[0]
  if (!instance) throw Error('Missing fixture')
  const source = { kind: 'site', siteId: 'tools' } as const
  const site = {
    ...doc,
    key: { ...selected, source },
    path: join(home, 'sites/tools/steps/review/STEP.md'),
  }
  instance.definition = site.key
  instance.path = site.path
  const hash = () => captureResources(root, home, flow, site).resourceHash
  put(project, 'sites/tools/assets/rules.md', 'other site')
  put(home, 'sites/tools/assets/rules.md', 'bundled')
  const bundle = hash()
  put(project, 'sites/tools/assets/rules.md', 'unrelated change')
  expect(hash()).toBe(bundle)
  const user = put(home, 'assets/rules.md', 'user')
  const fromUser = hash()
  expect(fromUser).not.toBe(bundle)
  const override = put(project, 'assets/rules.md', 'project')
  const fromProject = hash()
  expect(fromProject).not.toBe(fromUser)
  put(home, 'sites/tools/assets/rules.md', 'new bundle')
  expect(hash()).toBe(fromProject)
  rmSync(override)
  expect(hash()).toBe(fromUser)
  rmSync(user)
  expect(hash()).not.toBe(bundle)
})
