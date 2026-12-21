import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ResolvedStep } from '../../src/api/workflow'
import { captureResources } from '../../src/server/definitions/resources'
import { workflow } from '../../src/server/definitions/workflow'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  addonRevision,
  addonSource,
  needsAddon,
  trustedAddon,
} from '../../src/server/runtime/extensions/source'
import { environments } from '../../src/server/runtime/tools/environment'

const key = { id: 'chip', source: { kind: 'project' } } as const
const configs = {
  lint: {
    cmd: './lint',
    cwd: null,
    setup: null,
    env: {},
    codes: [0],
    parser: 'lint-log',
    external: false,
  },
}
let root: string,
  home: string,
  state: ProjectState,
  step: ResolvedStep,
  source: string
let definitions: ReturnType<typeof workflow>
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'q3-addon-source-')))
  home = join(root, 'user')
  state = ProjectState.open(root)
  definitions = workflow(root, home)
  for (const [kind, fields] of [
    ['step', 'tasks:\n  - lint:\n      type: tool\n      tool: lint'],
    ['stage', 'steps: [chip]'],
    ['flow', 'stages: [chip]'],
  ] as const)
    await definitions.createDefinition({
      key: { ...key, kind },
      content: `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Fixture\n${fields}\n---\n`,
    })
  const selected = definitions.captureFlow(key).flow.stages[0]?.steps[0]
  if (!selected) throw Error('Missing fixture step')
  step = selected
  source = join(dirname(step.path), 'addons.ts')
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

test('built-in parser trust covers the SDK and shared transitive modules without loading them on selection', async () => {
  const { flow, documents } = definitions.captureFlow(key)
  const doc = documents.find((d) => d.key.kind === 'step')
  if (!doc) throw Error('Missing step document')
  const capture = () =>
    captureResources(root, home, flow, doc, configs).resourceHash
  const dir = join(root, '.q3studio', 'shared')
  mkdirSync(dir)
  const marker = join(root, 'loaded')
  const helper = join(dir, 'name.ts')
  writeFileSync(helper, 'export const name="lint-log"')
  writeFileSync(join(dir, 'parser.ts'), "export {name} from './name'")
  writeFileSync(
    source,
    `
    import {defineAddon} from '@q3studio/sdk'
    import {name} from '../../shared/parser'
    await Bun.write(${JSON.stringify(marker)},'loaded')
    export default defineAddon({parsers:{[name](){}}})
  `,
  )
  const env = environments(state.tools)
  expect(needsAddon(step, {})).toBe(false)
  expect(needsAddon(step, configs)).toBe(true)
  const revision = addonRevision(step)
  if (!revision) throw Error('Missing addon revision')
  const hash = capture()
  expect(hash).toBeTruthy()
  const pending = {
    tool: 'lint',
    stepIds: [step.id],
    status: 'untrusted' as const,
    source,
    revision,
  }
  expect(await env.check(flow, configs, true)).toEqual([pending])
  await expect(trustedAddon(state.tools, step)).rejects.toMatchObject({
    code: 'PERMISSION_DENIED',
    details: { target: { kind: 'source', id: source, revision } },
  })
  state.tools.decide(source, revision, true)
  const addon = await trustedAddon(state.tools, step, revision)
  expect(addon.revision).toBe(revision)
  expect(await env.check(flow, configs, true)).toMatchObject([
    { status: 'pending_worktree' },
  ])
  expect(await env.check(flow, configs, { source })).toEqual([pending])
  expect(existsSync(marker)).toBe(false)
  expect(await env.check(flow, configs)).toMatchObject([
    { status: 'pending_worktree' },
  ])
  expect(existsSync(marker)).toBe(true)
  state.tools.decide(source, revision, false)
  expect(await env.check(flow, configs)).toEqual([pending])
  state.tools.decide(source, revision, true)
  writeFileSync(helper, 'export const name="other"')
  expect(capture()).not.toBe(hash)
  await expect(trustedAddon(state.tools, step, revision)).rejects.toMatchObject(
    { code: 'BLOCKED' },
  )
  const changed = await addonSource(step)
  if (!changed) throw Error('Missing changed addon')
  expect(changed.revision).not.toBe(revision)
  expect(await env.check(flow, configs)).toEqual([
    { ...pending, revision: changed.revision },
  ])
  state.tools.decide(source, changed.revision, true)
  expect(await env.check(flow, configs)).toMatchObject([
    {
      tool: 'lint',
      status: 'blocked',
      reason: 'Missing parser lint-log for chip.chip.',
    },
  ])
})

test('runner and check requirements are validated only after trust, even without tools', async () => {
  const { flow } = definitions.captureFlow(key)
  const stage = flow.stages[0]
  if (!stage) throw Error('Missing stage')
  stage.steps = [
    { ...step, tasks: [], taskFlow: { runner: 'extension' } },
    {
      ...step,
      id: 'chip.other',
      tasks: [],
      checks: [{ kind: 'extension', check: 'clean', onFail: 'fail' }],
    },
  ]
  const env = environments(state.tools)
  expect(await addonSource(step)).toBeUndefined()
  await expect(trustedAddon(state.tools, step)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  writeFileSync(source, 'export default {runner(){}}')
  const revision = addonRevision(step)
  if (!revision) throw Error('Missing revision')
  expect((await env.check(flow, {}, true)).map((r) => r.status)).toEqual([
    'untrusted',
    'untrusted',
  ])
  state.tools.decide(source, revision, true)
  expect(await env.check(flow, {})).toMatchObject([
    { status: 'ready', stepIds: [step.id] },
    {
      status: 'blocked',
      stepIds: ['chip.other'],
      reason: 'Missing check clean for chip.other.',
    },
  ])
})

test('discovery refuses external, dynamic, macro and linked sources', async () => {
  const helper = join(dirname(source), 'helper.ts')
  const marker = join(root, 'macro')
  writeFileSync(
    helper,
    `export function load(){return Bun.write(${JSON.stringify(marker)},'ran')}`,
  )
  for (const text of [
    "import 'uninstalled-package'",
    "import '../../../outside'",
    "export default import('./helper')",
    "import {load} from './helper' with {type:'macro'}; export default load()",
    "import './missing'",
    'export default {',
  ]) {
    writeFileSync(source, text)
    await expect(addonSource(step)).rejects.toMatchObject({ code: 'BLOCKED' })
  }
  expect(existsSync(marker)).toBe(false)
  linkSync(helper, join(dirname(source), 'linked.ts'))
  writeFileSync(source, "import './linked'")
  await expect(addonSource(step)).rejects.toMatchObject({ code: 'BLOCKED' })
})
