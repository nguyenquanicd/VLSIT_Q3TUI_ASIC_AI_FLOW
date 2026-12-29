import { test as bunTest, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { branchSuccessors } from '../../src/api/definition-branches'
import {
  dependentsOf,
  previewFlow,
  previewStep,
} from '../../src/api/definition-preview'
import { openTestProject } from '../fixtures/project'
import { definition, seedAuthoringFlow } from '../fixtures/workflow'

const source = { kind: 'project' } as const
const flow = { kind: 'flow', id: 'uart', source } as const
const stage = { kind: 'stage', id: 'rtl', source } as const
const step = { kind: 'step', id: 'generate', source } as const
const dv = { kind: 'stage', id: 'dv', source } as const
const test = bunTest.skipIf(process.platform !== 'linux')

test('Stage next persists authored choices and flow overrides replace them using active aliases', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const stageDoc = await workflow.getDefinition(stage)
  const content = definition(`steps:
  - spec
  - generate:
      as: build
      next:
        - {when: 'parameters.mode == "full"', step: formal, reason: Deep verification}
        - {when: 'parameters.mode == "quick"', step: sim}
        - {otherwise: $end, reason: No verification requested}`)
  const defaults = {
    key: step,
    content: definition(`params:
  mode: {type: string, default: quick}
inputs: [requirements]
outputs:
  rtl: {paths: [rtl.sv]}`),
  }
  await workflow.saveDefinition({
    key: stage,
    revision: stageDoc.revision,
    content,
  })
  expect((await workflow.getDefinition(stage)).content).toBe(content)
  expect(
    (await workflow.previewStage({ stage })).resolved?.steps[1]?.next,
  ).toEqual([
    {
      when: 'parameters.mode == "full"',
      step: 'formal',
      reason: 'Deep verification',
    },
    { when: 'parameters.mode == "quick"', step: 'sim' },
    { otherwise: '$end', reason: 'No verification requested' },
  ])

  const base = await workflow.previewFlow({ flow, drafts: [defaults] })
  expect(base.diagnostics).toEqual([])
  if (!base.resolved) throw Error('Expected resolved flow.')
  expect(branchSuccessors(base.resolved, 'rtl.spec')).toEqual([
    { target: 'rtl.build' },
  ])
  expect(branchSuccessors(base.resolved, 'rtl.build')).toEqual([
    {
      when: 'parameters.mode == "full"',
      target: 'dv.formal',
      reason: 'Deep verification',
    },
    { when: 'parameters.mode == "quick"', target: 'dv.sim' },
    { target: '$end', reason: 'No verification requested' },
  ])
  expect(branchSuccessors(base.resolved, 'dv.formal')).toEqual([])

  const override = await workflow.previewFlow({
    flow,
    drafts: [
      defaults,
      {
        key: flow,
        content: definition(`stages:
  - rtl:
      as: design
      overrides:
        build: {next: [{otherwise: verify.lint, reason: Fast path}]}
  - dv: {as: verify, drop: [formal]}`),
      },
    ],
  })
  expect(override.diagnostics).toEqual([])
  if (!override.resolved) throw Error('Expected resolved override.')
  expect(branchSuccessors(override.resolved, 'design.build')).toEqual([
    { target: 'verify.lint', reason: 'Fast path' },
  ])
  expect(override.resolved.dependencies).toContainEqual({
    from: 'design.spec',
    to: 'design.build',
    reason: 'stage_order',
  })
  expect(override.resolved.dependencies).not.toContainEqual({
    from: 'design.build',
    to: 'verify.sim',
    reason: 'stage_order',
  })
})

test('Next rejects malformed lists, bad conditions, and nonunique or inactive targets', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const original = await workflow.getDefinition(stage)
  for (const next of [
    '[]',
    '[{when: "invocation.exit_code == 0", step: generate}]',
    '[{otherwise: generate}, {when: "invocation.exit_code == 0", step: $fail}]',
    '[{otherwise: generate}, {otherwise: $fail}]',
    '[{otherwise: generate, step: generate}]',
    '[{otherwise: generate, reason: " "}]',
  ]) {
    const content = definition(`steps: [{spec: {next: ${next}}}, generate]`)
    const draft = { key: stage, content }
    expect((await workflow.validateDefinition(draft)).valid).toBe(false)
    await expect(
      workflow.saveDefinition({ ...draft, revision: original.revision }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  expect((await workflow.getDefinition(stage)).content).toBe(original.content)

  for (const [next, stages, message] of [
    [
      '[{when: "process.env == 1", step: generate}, {otherwise: $fail}]',
      'stages: [rtl, dv]',
      'Unknown operand',
    ],
    [
      'formal',
      'stages: [rtl, {dv: {drop: [formal]}}]',
      'Unknown or inactive target formal',
    ],
    [
      'dv.no-such-step',
      'stages: [rtl, dv]',
      'Unknown or inactive target dv.no-such-step',
    ],
    [
      'lint',
      'stages: [rtl, dv, {dv: {as: second}}]',
      'Ambiguous target lint: dv.lint, second.lint',
    ],
  ] as const) {
    const result = await workflow.previewFlow({
      flow,
      drafts: [
        { key: flow, content: definition(stages) },
        {
          key: stage,
          content: definition(`steps: [spec, {generate: {next: ${next}}}]`),
        },
      ],
    })
    expect(result.resolved).toBeNull()
    expect(result.diagnostics[0]?.message).toContain(message)
    expect(result.diagnostics[0]?.location?.path).toBe(original.path)
  }

  const flowDoc = await workflow.getDefinition(flow)
  const badOverride = definition(
    'stages: [{rtl: {overrides: {generate: {next: []}}}}, dv]',
  )
  await expect(
    workflow.saveDefinition({
      key: flow,
      revision: flowDoc.revision,
      content: badOverride,
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect((await workflow.getDefinition(flow)).content).toBe(flowDoc.content)
})

test('Cross-stage return identifies optional feedback only along the real data and run_after route', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const spec = { kind: 'step', id: 'spec', source } as const
  const lint = { kind: 'step', id: 'lint', source } as const
  const sim = { kind: 'step', id: 'sim', source } as const
  const review = { kind: 'stage', id: 'review', source } as const
  async function resolve(input: string, next: string, after: boolean) {
    return workflow.previewFlow({
      flow,
      drafts: [
        {
          key: flow,
          content: definition(
            `stages: [dv, ${after ? '{review: {overrides: {sim: {run_after: [dv.lint]}}}}' : 'review'}, rtl]`,
          ),
        },
        { key: stage, content: definition('steps: [spec]') },
        { key: dv, content: definition('steps: [lint]') },
        { key: review, content: definition(`steps: [{sim: {next: ${next}}}]`) },
        {
          key: lint,
          content: definition(
            'inputs: [{rtl: {required: false}}, {hints: {required: false}}]',
          ),
        },
        {
          key: spec,
          content: definition(
            `inputs: [${input}]\noutputs:\n  rtl: {paths: [rtl.sv]}`,
          ),
        },
        {
          key: sim,
          content: definition('outputs:\n  hints: {paths: [hints.json]}'),
        },
      ],
    })
  }
  const choice =
    '[{when: "outputs.hints.retry == true", step: rtl.spec}, {otherwise: $end}]'
  const result = await resolve('{hints: {required: false}}', choice, true)
  expect(result.diagnostics).toEqual([])
  expect(result.resolved?.stages[1]?.steps[0]?.next).toEqual([
    {
      target: 'rtl.spec',
      when: 'outputs.hints.retry == true',
      returning: true,
    },
    { target: '$end' },
  ])
  expect(result.resolved?.stages[2]?.steps[0]?.inputs).toEqual([
    {
      id: 'hints',
      required: false,
      invalidateOnChange: false,
      feedbackFrom: 'review.sim',
    },
  ])
  expect(result.resolved?.stages[0]?.steps[0]?.inputs).toEqual([
    { id: 'rtl', required: false, invalidateOnChange: true },
    {
      id: 'hints',
      required: false,
      invalidateOnChange: false,
      feedbackFrom: 'review.sim',
    },
  ])
  expect(result.resolved?.dependencies).toEqual([
    { from: 'rtl.spec', to: 'dv.lint', reason: 'artifact', artifactId: 'rtl' },
    { from: 'dv.lint', to: 'review.sim', reason: 'run_after' },
  ])
  const noReturn = await resolve('{hints: {required: false}}', '$end', true)
  expect(noReturn.resolved).toBeNull()
  expect(noReturn.diagnostics[0]?.message).toContain('cycle')
  for (const [input, message] of [
    ['hints', 'must be an optional input'],
    [
      '{hints: {required: false, invalidate_on_change: true}}',
      'cannot set invalidate_on_change: true',
    ],
  ] as const) {
    const invalid = await resolve(input, choice, true)
    expect(invalid.resolved).toBeNull()
    expect(invalid.diagnostics[0]?.message).toContain(message)
  }
  const forward = await resolve('{hints: {required: false}}', choice, false)
  expect(forward.diagnostics).toEqual([])
  expect(
    forward.resolved?.stages[1]?.steps[0]?.next?.[0]?.returning,
  ).toBeUndefined()
  expect(forward.resolved?.stages[2]?.steps[0]?.inputs).toEqual([
    { id: 'hints', required: false, invalidateOnChange: true },
  ])
})

test('An explicit cross-stage cycle requires an identifiable entry', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const starter = { ...stage, id: 'start' }
  const definitions = [
    { key: stage, content: definition('steps: [{spec: {next: dv.lint}}]') },
    { key: dv, content: definition('steps: [{lint: {next: rtl.spec}}]') },
    {
      key: starter,
      content: definition('steps: [{generate: {next: rtl.spec}}]'),
    },
    { key: step, content: definition('tasks: []') },
    { key: { ...step, id: 'lint' }, content: definition('tasks: []') },
  ]
  const resolved = await workflow.previewFlow({
    flow,
    drafts: [
      { key: flow, content: definition('stages: [dv, rtl, start]') },
      ...definitions,
    ],
  })
  expect(resolved.diagnostics).toEqual([])
  expect(resolved.resolved?.dependencies).toEqual([])
  expect(resolved.resolved?.stages[0]?.steps[0]?.next).toEqual([
    { target: 'rtl.spec', returning: true },
  ])
  expect(resolved.resolved?.stages[1]?.steps[0]?.next).toEqual([
    { target: 'dv.lint' },
  ])
  const unrooted = await workflow.previewFlow({
    flow,
    drafts: [
      { key: flow, content: definition('stages: [dv, rtl]') },
      ...definitions,
    ],
  })
  expect(unrooted.resolved).toBeNull()
  expect(unrooted.diagnostics[0]?.message).toContain('cycle')
})

test('A rooted cross-stage return is not inverted by its optional report', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const result = await workflow.previewFlow({
    flow,
    drafts: [
      { key: flow, content: definition('stages: [dv, rtl, start]') },
      { key: stage, content: definition('steps: [{spec: {next: dv.lint}}]') },
      { key: dv, content: definition('steps: [{lint: {next: rtl.spec}}]') },
      {
        key: { ...stage, id: 'start' },
        content: definition('steps: [{generate: {next: rtl.spec}}]'),
      },
      { key: step, content: definition('tasks: []') },
      {
        key: { ...step, id: 'spec' },
        content: definition('inputs: [{report: {required: false}}]'),
      },
      {
        key: { ...step, id: 'lint' },
        content: definition('outputs:\n  report: {paths: [report.json]}'),
      },
    ],
  })
  expect(result.diagnostics).toEqual([])
  expect(result.resolved?.stages[0]?.steps[0]?.next).toEqual([
    { target: 'rtl.spec', returning: true },
  ])
  expect(result.resolved?.stages[1]?.steps[0]?.next).toEqual([
    { target: 'dv.lint' },
  ])
  expect(result.resolved?.stages[1]?.steps[0]?.inputs).toEqual([
    {
      id: 'report',
      required: false,
      invalidateOnChange: false,
      feedbackFrom: 'dv.lint',
    },
  ])
  expect(result.resolved?.dependencies).toEqual([])
})

test('Branch bypass rejects a surviving required consumer but accepts a skipped lane', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const jumps = {
    key: stage,
    content: definition('steps: [{spec: {next: lint}}, generate]'),
  }
  const invalid = await workflow.previewFlow({ flow, drafts: [jumps] })
  expect(invalid.resolved).toBeNull()
  expect(invalid.diagnostics[0]?.message).toContain(
    'rtl.spec.next can bypass rtl.generate, which supplies required input rtl for dv.lint',
  )

  const local = await workflow.previewFlow({
    flow,
    drafts: [
      { key: flow, content: definition('stages: [rtl]') },
      {
        key: stage,
        content: definition('steps: [{spec: {next: $end}}, generate]'),
      },
    ],
  })
  expect(local.diagnostics).toEqual([])
  expect(local.resolved?.stages[0]?.steps[0]?.next).toEqual([
    { target: '$end' },
  ])
})

test('Two independent decisions cannot jointly bypass a required producer', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const choice =
    '[{when: "invocation.exit_code == 0", step: build.generate}, {otherwise: $end}]'
  const other = { ...stage, id: 'other' }
  const build = { ...stage, id: 'build' }
  const result = await workflow.previewFlow({
    flow,
    drafts: [
      { key: flow, content: definition('stages: [rtl, other, build, dv]') },
      { key: stage, content: definition(`steps: [{spec: {next: ${choice}}}]`) },
      {
        key: other,
        content: definition(`steps: [{formal: {next: ${choice}}}]`),
      },
      { key: build, content: definition('steps: [generate]') },
      { key: dv, content: definition('steps: [lint]') },
      {
        key: step,
        content: definition('outputs:\n  rtl: {paths: [rtl.sv]}'),
      },
      { key: { ...step, id: 'formal' }, content: definition('tasks: []') },
    ],
  })
  expect(result.resolved).toBeNull()
  expect(result.diagnostics[0]?.message).toContain(
    'can bypass build.generate, which supplies required input rtl for dv.lint',
  )
})

test('Preview only overlays referenced definitions and never writes them', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const originalFlow = await workflow.getDefinition(flow)
  await workflow.saveDefinition({
    key: flow,
    revision: originalFlow.revision,
    content: definition('stages: [rtl]'),
  })
  const original = await workflow.getDefinition(stage)
  const drafts = [
    {
      key: stage,
      content:
        '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\ndisplay_name: New RTL\nsteps: [spec]\n---',
    },
  ]
  const view = await workflow.previewFlow({ flow, drafts })
  expect(view.resolved?.stages[0]?.displayName).toBe('New RTL')
  expect(view.resolved?.stages[0]?.steps.map((s) => s.id)).toEqual(['rtl.spec'])
  expect((await workflow.getDefinition(stage)).content).toBe(original.content)
  const invalid = [
    {
      key: stage,
      content:
        '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\nsteps: [missing]\n---',
    },
  ]
  expect(
    (await workflow.previewStage({ stage, drafts: invalid })).resolved,
  ).toBeNull()
  expect(
    (await workflow.previewStep({ step, drafts: invalid })).resolved,
  ).toBeTruthy()
  expect(
    (await workflow.previewFlow({ flow, drafts: invalid })).resolved,
  ).toBeNull()
})
test('STEP web access previews accept only booleans and reject overrides', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const original = await workflow.getDefinition(step)
  const preview = (body: string) =>
    workflow.previewStep({
      step,
      drafts: [{ key: step, content: definition(body) }],
    })

  expect(
    (await preview('internet_access: true')).resolved?.internetAccess,
  ).toBe(true)
  expect(
    (await preview('runner: extension\ninternet_access: false')).resolved
      ?.internetAccess,
  ).toBe(false)
  expect((await preview('')).resolved?.internetAccess).toBe(false)

  for (const value of ['"true"', '1', 'null', 'yes', '[true]', '{yes: true}']) {
    const draft = {
      key: step,
      content: definition(`internet_access: ${value}`),
    }
    const diagnostic = {
      code: 'INVALID_DEFINITION',
      message: expect.stringContaining('internet_access'),
      origin: { key: step },
      location: { path: original.path, line: 5, column: 1 },
    }
    for (const result of [
      await workflow.previewStep({ step, drafts: [draft] }),
      await workflow.previewFlow({ flow, drafts: [draft] }),
    ]) {
      expect(result.resolved).toBeNull()
      expect(result.diagnostics).toMatchObject([diagnostic])
    }
  }

  for (const [key, body] of [
    [step, 'tasks: [{lint: {type: tool, tool: lint, internet_access: true}}]'],
    [stage, 'steps: [{generate: {internet_access: true}}]'],
    [flow, 'stages: [{rtl: {overrides: {generate: {internet_access: true}}}}]'],
  ] as const) {
    const result = await workflow.validateDefinition({
      key,
      content: definition(body),
    })
    expect(result.valid).toBe(false)
    expect(result.diagnostics[0]?.code).toBe('INVALID_DEFINITION')
  }
})

test('Removing the STEP declaration in a draft does not inherit a seeded grant', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const doc = await workflow.getDefinition(step)
  const saved = await workflow.saveDefinition({
    key: step,
    revision: doc.revision,
    content: doc.content.replace('inputs:', 'internet_access: true\ninputs:'),
  })
  const base = await workflow.resolveFlow(flow)
  const active = base.stages[0]?.steps.find(
    (item) => item.definition.id === step.id,
  )
  expect(active?.internetAccess).toBe(true)
  expect(previewStep(doc, active).resolved?.internetAccess).toBe(false)

  const docs = await Promise.all([
    workflow.getDefinition(flow),
    ...base.stages.flatMap(({ definition, steps }) => [
      workflow.getDefinition(definition),
      ...steps.map(({ definition }) => workflow.getDefinition(definition)),
    ]),
  ])
  const [flowDoc] = docs
  if (!flowDoc) throw Error('Missing flow definition.')
  const result = previewFlow(flowDoc, base, docs, [doc])
  expect(result.diagnostics).toEqual([])
  expect(
    result.resolved?.stages[0]?.steps.find(
      (item) => item.definition.id === step.id,
    )?.internetAccess,
  ).toBe(false)
  expect((await workflow.getDefinition(step)).revision).toBe(saved.revision)
})

test('Step preview follows declared task transitions and rejects malformed edits', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const content =
    '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\ndisplay_name: Generate\ntasks:\n  - design: { type: llm, output_format: markdown }\n  - check: { type: tool, tool: lint }\nrun: [design, check]\n---\n<!-- design -->\nReview the design.\n<!-- /design -->'
  const result = await workflow.previewStep({
    step,
    drafts: [{ key: step, content }],
  })
  const taskFlow = result.resolved?.taskFlow
  expect(taskFlow?.runner === 'builtin' && taskFlow.invocations[0]?.next).toBe(
    'check',
  )
  for (const bad of [
    content.replace('design, check', 'design, missing'),
    content.replace('design, check', 'design, {check: {next: [design]}}'),
    content.replace('design, check', '{design: {next: [check, check]}}, check'),
    content.replace('design, check', '{design: {next: []}}, check'),
    '---\nname: [\n---',
    'missing',
  ]) {
    const draft = { key: step, content: bad }
    expect((await workflow.validateDefinition(draft)).valid).toBe(false)
    const doc = await workflow.getDefinition(step)
    await expect(
      workflow.saveDefinition({ ...draft, revision: doc.revision }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect((await workflow.getDefinition(step)).content).toBe(doc.content)
  }
})

test('STEP and flow previews accept root-relative assets and skill paths independent of IDs', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const original = await workflow.getDefinition(step)
  const content = original.content.replace(
    '\n---\n',
    `
assets:
  template: templates/report.md
  reference: ./reference.md
  legacy: assets/checklist.md
skills:
  signoff: skills/report-review/SKILL.md
---
`,
  )
  const draft = { key: step, content }
  const drafts = [draft]
  expect((await workflow.previewStep({ step, drafts })).diagnostics).toEqual([])
  expect((await workflow.previewFlow({ flow, drafts })).diagnostics).toEqual([])
  expect((await workflow.validateDefinition(draft)).valid).toBe(true)
})

test('Invalid resource declarations point to the STEP field and block flow resolution and save', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const doc = await workflow.getDefinition(step)
  for (const [kind, value, remedy] of [
    ...[
      '../reference.md',
      'templates/../reference.md',
      '/reference.md',
      'C:\\reference.md',
      'templates/*.md',
      'templates/@(draft|final).md',
      'templates/{draft,final}.md',
      'templates/',
      'templates/.',
      '././STATE/sessions.db',
      './CONFIG.YAML',
      './/SITES.YAML',
      '././sites/other/reference.md',
      'templates/./AUTH.JSON',
      'templates/.ENV.dev',
      'templates/Keys/public.txt',
      'Credentials/opencode/profile',
      'templates/deploy.PEM',
    ].map((value) => ['assets', value, 'a safe relative file path'] as const),
    ...[
      'guide/SKILL.md',
      'skills/SKILL.md',
      'skills/team/guide/SKILL.md',
      'skills/guide/skill.md',
      './skills/guide/SKILL.md',
      'skills/./SKILL.md',
      'skills/.env/SKILL.md',
      'skills/guide/SKILL.md\n',
    ].map((value) => ['skills', value, 'skills/<directory>/SKILL.md'] as const),
  ]) {
    const content = definition(`${kind}:\n  bad: ${JSON.stringify(value)}`)
    const line = content.split('\n').indexOf(`${kind}:`) + 1
    const drafts = [{ key: step, content }]
    for (const result of [
      await workflow.previewStep({ step, drafts }),
      await workflow.previewFlow({ flow, drafts }),
    ]) {
      expect(result.resolved).toBeNull()
      expect(result.diagnostics).toMatchObject([
        { code: 'INVALID_DEFINITION', location: { path: doc.path, line } },
      ])
      expect(result.diagnostics[0]?.message).toContain(
        `${kind}.bad: Expected ${remedy}`,
      )
    }
  }
  await expect(
    workflow.saveDefinition({
      key: step,
      revision: doc.revision,
      content: definition('assets: {bad: ./sites/other/reference.md}'),
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect((await workflow.getDefinition(step)).content).toBe(doc.content)
})

test('Standalone step preview does not choose conditional invocations using defaults', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const draft = {
    key: step,
    content: definition(`params:
  full: {type: boolean, default: false}
  enabled: {type: boolean, required: true}
tasks:
  - lint: {type: tool, tool: lint}
run:
  - lint: {as: start, next: finish}
  - lint: {as: finish, when: 'enabled == true and full == true'}
  - lint: {as: finish, when: 'enabled == true and full == false'}`),
  }
  const view = await workflow.previewStep({ step, drafts: [draft] })
  expect(view.diagnostics).toEqual([])
  expect(view.resolved?.taskFlow).toMatchObject({
    runner: 'builtin',
    invocations: [
      { id: 'start', next: 'finish' },
      { id: 'finish' },
      { id: 'finish' },
    ],
  })
  expect((await workflow.validateDefinition(draft)).valid).toBe(true)
})

test('Step prompts are nonempty Markdown body blocks named for the task, not its alias', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const head = definition(`params:
  report: {type: string, required: true}
outputs:
  "{{report}}": {paths: [report.md]}
tasks:
  - review: {type: llm, output_format: text, write: ["{{report}}"]}
run: [{review: {as: assess}}]`).replace(
    'description: Example',
    "description: '<!-- review --> Example <!-- /review -->'",
  )
  const body = '<!-- review -->\nReview {{report}}.\n<!-- /review -->'
  const { path } = await workflow.createDefinition({
    key: step,
    content: head + body,
  })
  const tasksLine = head.split('\n').indexOf('tasks:') + 1
  const bodyLine = head.split('\n').length
  for (const [suffix, message, line] of [
    ['', 'Missing', tasksLine],
    [body.replaceAll('review', 'assess'), 'Missing', tasksLine],
    ['<!-- review -->\n\n<!-- /review -->', 'Empty', bodyLine],
    ['<!-- review -->\nRead this.', 'Unpaired', bodyLine],
    ['<!-- /review -->\nRead this.\n<!-- review -->', 'Misordered', bodyLine],
    [`${body}\n${body}`, 'Duplicate', bodyLine + 3],
    [`<!-- /review -->\n${body}`, 'Duplicate', bodyLine + 3],
  ] as const) {
    const result = await workflow.previewStep({
      step,
      drafts: [{ key: step, content: head + suffix }],
    })
    expect(result.resolved).toBeNull()
    expect(result.diagnostics).toMatchObject([
      {
        message: `Step generate: ${message} prompt block for review.`,
        location: { path, line, column: 1 },
      },
    ])
    expect((await workflow.getDefinition(step)).content).toBe(head + body)
  }
  const twoTasks = head.replace(
    'run:',
    '  - inspect: {type: llm, output_format: text}\nrun:',
  )
  const uninvoked = await workflow.previewStep({
    step,
    drafts: [{ key: step, content: twoTasks + body }],
  })
  expect(uninvoked.diagnostics[0]?.message).toBe(
    'Step generate: Missing prompt block for inspect.',
  )
  const nested = await workflow.previewStep({
    step,
    drafts: [
      {
        key: step,
        content: `${twoTasks}<!-- review -->\n<!-- inspect -->Read.<!-- /inspect -->\n<!-- /review -->`,
      },
    ],
  })
  expect(nested.diagnostics[0]?.message).toBe(
    'Step generate: Overlapping prompt block for inspect.',
  )
})

test('Flow preview updates aliases, dropped steps and explicit prerequisites', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const content =
    '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\nstages:\n  - rtl: { as: design }\n  - dv:\n      drop: [formal]\n      overrides:\n        sim: { run_after: [lint] }\n---'
  const view = await workflow.previewFlow({
    flow,
    drafts: [{ key: flow, content }],
  })
  expect(view.resolved?.dependencies).toContainEqual({
    from: 'dv.lint',
    to: 'dv.sim',
    reason: 'run_after',
  })
  expect(
    view.resolved?.dependencies.some((e) => e.from === 'design.generate'),
  ).toBe(true)
  expect(view.resolved?.dependencies.some((e) => e.to === 'dv.formal')).toBe(
    false,
  )
})

test('Delete checks the resolved definition, not substrings or a shadowed user copy', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const user = { ...step, source: { kind: 'user' } } as const
  await workflow.duplicateDefinition({ source: step, destination: user })
  expect(await workflow.getDefinitionDependents(user)).toEqual([])
  await workflow.deleteDefinition(user)
  expect(
    (await workflow.getDefinitionDependents(step)).map((d) => d.key.id),
  ).toEqual(['rtl'])
  await expect(workflow.deleteDefinition(step)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  const short = { ...step, id: 'gen' }
  await workflow.duplicateDefinition({ source: step, destination: short })
  expect(await workflow.getDefinitionDependents(short)).toEqual([])
  await workflow.deleteDefinition(short)
})

test('Templates and fixtures satisfy their schemas and invalid schema edits block preview and save', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  for (const key of [step, stage, flow])
    await workflow.createDefinition({
      key,
      content: await workflow.getDefinitionTemplate(key.kind),
    })
  expect(
    (
      await workflow.validateDefinition({
        key: step,
        content:
          '---\nschema_version: 1\nversion: 1.0.0\ndescription: Minimal step\n---',
      })
    ).valid,
  ).toBe(true)
  for (const key of [step, stage, flow]) {
    const content = await workflow.getDefinitionTemplate(key.kind)
    expect((await workflow.validateDefinition({ key, content })).valid).toBe(
      true,
    )
    for (const file of await workflow.listDefinitions(key.kind)) {
      const doc = await workflow.getDefinition(file.key)
      expect((await workflow.validateDefinition(doc)).diagnostics).toEqual([])
    }
  }
  const doc = await workflow.getDefinition(step)
  for (const extra of [
    'obsolete: true',
    'gate: sometimes',
    'params:\n  count:\n    type: invalid',
    'runner: extension\nrun: [generate]',
  ]) {
    const content = doc.content.replace('---\n', `---\n${extra}\n`)
    const draft = { key: step, content }
    expect(
      (await workflow.previewStep({ step, drafts: [draft] })).resolved,
    ).toBeNull()
    expect((await workflow.validateDefinition(draft)).valid).toBe(false)
    await expect(
      workflow.saveDefinition({ ...draft, revision: doc.revision }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
})

test('Flow preview evaluates stage conditions before drop and overrides', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const draft = (await workflow.getDefinition(stage)).content.replace(
    /^steps:.*$/m,
    'params:\n  mode: {type: string, default: plain}\nsteps:\n  - spec\n  - generate:\n      when: \u0027not (mode == "plain") and mode in ["full", "debug"]\u0027',
  )
  const preview = async (options: string, content = draft) =>
    workflow.previewFlow({
      flow,
      drafts: [
        { key: stage, content },
        {
          key: flow,
          content:
            '---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\nstages:\n  - rtl: ' +
            options +
            '\n---',
        },
      ],
    })
  expect(
    (await preview('{}')).resolved?.stages[0]?.steps.map((s) => s.id),
  ).toEqual(['rtl.spec'])
  expect(
    (await preview('{with: {mode: full}}')).resolved?.stages[0]?.steps.length,
  ).toBe(2)
  expect(
    (await preview('{overrides: {generate: {gate: manual}}}')).resolved,
  ).toBeNull()
  expect(
    (await preview('{}', draft.replace('mode ==', 'unset =='))).diagnostics[0]
      ?.message,
  ).toContain('Missing parameter unset')
})

test('Flow validation rejects empty graphs, cycles and ambiguous short references', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  for (const [body, error] of [
    ['stages: [{rtl: {drop: [spec, generate]}}]', 'active step'],
    ['stages: [{rtl: {overrides: {spec: {run_after: [generate]}}}}]', 'cycle'],
    [
      'stages: [rtl, {rtl: {as: alt}}, {dv: {overrides: {lint: {run_after: [generate]}}}}]',
      'rtl.generate, alt.generate',
    ],
  ] as const) {
    const draft = { key: flow, content: definition(body) }
    const result = await workflow.validateDefinition(draft)
    expect(result.valid).toBe(false)
    expect(result.diagnostics[0]?.message).toContain(error)
  }
})

test('Execution resolves saved definitions with the same identities and constraints as preview', async () => {
  await using project = await openTestProject()
  const { workflow, execution } = project.client
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: project.root,
      env: {
        PATH: process.env.PATH,
        HOME: project.home,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
  git('init', '-qb', 'main')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Seed project',
  )
  const producer = { ...step, id: 'producer' }
  const consumer = { ...step, id: 'consumer' }
  const second = { ...stage, id: 'second' }
  const drafts = [
    {
      key: producer,
      content: definition('outputs:\n  report: {paths: [report.txt]}'),
    },
    { key: consumer, content: definition('inputs: [report]\ngate: auto') },
    { key: stage, content: definition('steps: [producer]') },
    { key: second, content: definition('steps: [consumer]') },
    {
      key: flow,
      content: definition(
        'stages: [{rtl: {as: design}}, {second: {overrides: {consumer: {run_after: [producer], model: demo/test}}}}]',
      ),
    },
  ]
  const view = await workflow.previewFlow({ flow, drafts })
  expect(view.resolved?.dependencies).toContainEqual({
    from: 'design.producer',
    to: 'second.consumer',
    reason: 'run_after',
  })
  expect(view.resolved?.dependencies).toContainEqual({
    from: 'design.producer',
    to: 'second.consumer',
    reason: 'artifact',
    artifactId: 'report',
  })
  expect(view.resolved?.stages[1]?.steps[0]).toMatchObject({
    model: 'demo/test',
    gate: 'auto',
  })
  expect(view.resolved?.artifacts.map((a) => a.id)).toEqual(['report'])
  expect(
    (await workflow.previewStage({ stage, drafts })).resolved?.steps[0]?.id,
  ).toBe('producer')
  expect(await workflow.listFlows()).toHaveLength(0)
  await expect(
    workflow.createDefinition({
      key: flow,
      content: definition('stages: [rtl]'),
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  for (const draft of drafts) await workflow.createDefinition(draft)
  const saved = await workflow.resolveFlow(flow)
  if (!view.resolved) throw Error('Missing draft preview')
  expect(saved.dependencies).toEqual(view.resolved.dependencies)
  expect(
    (await execution.preview({ flow })).steps.map((s) => s.stepId),
  ).toEqual(['design.producer', 'second.consumer'])
  const doc = await workflow.getDefinition(flow)
  await workflow.saveDefinition({
    key: flow,
    revision: doc.revision,
    content: definition('stages: [rtl]'),
  })
  expect((await workflow.resolveFlow(flow)).stages.map((s) => s.id)).toEqual([
    'rtl',
  ])
})

test('flow preview checks concrete active write claims against normalized selectors and exclusions', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const preview = (
    a: string,
    b: string,
    extra = '',
    stages = '[{rtl: {as: design}}]',
  ) =>
    workflow.previewFlow({
      flow,
      drafts: [
        { key: flow, content: definition(`stages: ${stages}`) },
        { key: stage, content: definition('steps: [generate, csr]') },
        {
          key: step,
          content: definition(
            `outputs:\n  rtl_files:\n    paths: ["${a}"]${extra}`,
          ),
        },
        {
          key: { ...step, id: 'csr' },
          content: definition(`outputs:\n  registers:\n    paths: ["${b}"]`),
        },
      ],
    })
  const file = 'src/rtl/csr/regs.sv'
  for (const [a, b] of [
    ['./src//rtl/csr/regs.sv', file],
    ['src/rtl/**/*.sv', file],
    [file, 'src/rtl/csr/regs.?v'],
  ] as const) {
    const view = await preview(a, b)
    expect(view.resolved).toBeNull()
    for (const detail of [
      file,
      'rtl_files',
      'registers',
      'design.generate',
      'design.csr',
    ])
      expect(view.diagnostics[0]?.message).toContain(detail)
  }
  for (const view of [
    await preview(
      'src/rtl/**/*.sv',
      file,
      '\n    excludes: ["src/rtl/csr/**"]',
    ),
    await preview('src/rtl/**/*.sv', 'src/rtl/csr/*.sv'),
    await preview(file, file, '', '[{rtl: {drop: [csr]}}]'),
  ])
    expect(view.resolved).not.toBeNull()
})

test('partial substitution rejects a required mixed write after resolving artifact and invocation aliases', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const partial = '  rtl_files: {paths: [top.sv]}'
  const tasks = `params:
  rtl: {type: string, required: true}
  mixed: {type: boolean, default: false}
outputs:
  "{{rtl}}": {paths: [top.sv]}
  report: {paths: [report.md]}
tasks:
  - both: {type: tool, tool: lint, write: ["{{rtl}}", report]}
  - rtl_only: {type: tool, tool: lint, write: ["{{rtl}}"]}
  - report_only: {type: tool, tool: lint, write: [report]}
  - choose: {type: llm, output_format: text}
`
  const required = 'run: [{both: {as: generate_both}}]'
  const preview = (run: string, sources = partial) =>
    workflow.previewFlow({
      flow,
      drafts: [
        {
          key: flow,
          content: definition(
            `stages: [{rtl: {as: design}}]\nsources:\n${sources}`,
          ),
        },
        {
          key: stage,
          content:
            definition('steps: [{generate: {with: {rtl: rtl_files}}}]') +
            '<!-- SYSTEM PROMPT -->\nSelect a generation path.\n<!-- /SYSTEM PROMPT -->\n',
        },
        {
          key: step,
          content:
            definition(tasks + run) +
            '<!-- choose -->\nChoose what to generate.\n<!-- /choose -->\n',
        },
      ],
    })
  for (const run of [
    required,
    'run: [{both: {as: generate_both, next: generate_both}}]',
    `run:
  - choose: {next: [report_only, generate_both]}
  - report_only
  - both: {as: generate_both, next: generate_both}`,
  ]) {
    const invalid = await preview(run)
    expect(invalid.resolved).toBeNull()
    expect(invalid.diagnostics).toMatchObject([
      {
        message:
          'design.generate run.generate_both: Cannot write supplied artifact rtl_files while generating remaining outputs.',
      },
    ])
  }
  for (const run of [
    'run: [rtl_only, report_only]',
    `run:
  - both: {as: generate_both, when: 'mixed == true'}
  - report_only`,
    'run: [{report_only: {next: end_report}}, both, {report_only: {as: end_report}}]',
    `run:
  - choose: {next: [generate_both, end_report]}
  - both: {as: generate_both}
  - report_only: {as: end_report}`,
    `run:
  - choose: {next: [report_only, generate_both]}
  - report_only: {next: report_only}
  - both: {as: generate_both, next: generate_both}`,
  ]) {
    const valid = await preview(run)
    expect(valid.diagnostics).toEqual([])
    expect(valid.resolved).not.toBeNull()
  }
  const fullySupplied = await preview(
    required,
    `${partial}\n  report: {paths: [report.md]}`,
  )
  expect(fullySupplied.diagnostics).toEqual([])
  expect(fullySupplied.resolved).not.toBeNull()
})

test('only an active output adds a supplied-source validation dependency', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const preview = (
    stages: string,
    active: boolean,
    full = false,
    runner = 'builtin',
  ) =>
    workflow.previewFlow({
      flow,
      drafts: [
        {
          key: flow,
          content: definition(
            `stages: ${stages}
sources:
  rtl_files: {paths: ["supplied/*.json"], excludes: [supplied/draft.json], writable: true}
  reference: {paths: [reference.txt]}${full ? '\n  report: {paths: [supplied.md]}' : ''}`,
          ),
        },
        { key: stage, content: definition('steps: [generate]') },
        {
          key: step,
          content: definition(
            `runner: ${runner}
params:
  enabled: {type: boolean, default: ${active}}
outputs:
  rtl_files:
    paths: [generated.json]
    excludes: [generated-draft.json]
    schema: design.schema.json
    view: {kind: files}
    when: 'enabled == true'
  report: {paths: [report.md]}`,
          ),
        },
        {
          key: { ...stage, id: 'verify' },
          content: definition('steps: [inspect]'),
        },
        {
          key: { ...step, id: 'inspect' },
          content: definition(
            'inputs: [{rtl_files: {invalidate_on_change: false}}, reference]',
          ),
        },
      ],
    })
  const active = await preview('[verify, rtl]', true)
  expect(active.diagnostics).toEqual([])
  expect(active.resolved?.dependencies).toEqual([
    {
      from: 'rtl.generate',
      to: 'verify.inspect',
      reason: 'artifact',
      artifactId: 'rtl_files',
    },
  ])
  const supplied = active.resolved?.artifacts.find(
    ({ id }) => id === 'rtl_files',
  )
  expect(supplied).toEqual({
    id: 'rtl_files',
    paths: ['supplied/*.json'],
    excludes: ['supplied/draft.json'],
    source: { kind: 'supplied', writable: true },
    schema: 'design.schema.json',
    view: { kind: 'files' },
    modifiers: [],
    consumers: ['verify.inspect'],
  })
  expect(active.resolved?.stages[0]?.steps[0]?.inputs[0]).toMatchObject({
    id: 'rtl_files',
    invalidateOnChange: false,
  })
  const inactive = await preview('[verify, rtl]', false)
  expect(inactive.diagnostics).toEqual([])
  expect(inactive.resolved?.dependencies).toEqual([])
  for (const [view, id] of [
    [inactive, 'rtl_files'],
    [active, 'reference'],
  ] as const) {
    const external = view.resolved?.artifacts.find((item) => item.id === id)
    expect(external?.source.kind).toBe('supplied')
    expect(external?.schema).toBeUndefined()
    expect(external?.view).toBeUndefined()
  }
  const full = await preview('[verify, rtl]', true, true)
  expect(full.diagnostics).toEqual([])
  expect(full.resolved?.dependencies).toEqual(active.resolved?.dependencies)
  expect(full.resolved?.artifacts.find(({ id }) => id === 'rtl_files')).toEqual(
    supplied,
  )
  const reverse = await preview(
    '[verify, {rtl: {overrides: {generate: {run_after: [verify.inspect]}}}}]',
    true,
  )
  expect(reverse.resolved).toBeNull()
  expect(reverse.diagnostics[0]?.message).toContain('Dependency cycle')
  for (const full of [false, true]) {
    const extension = await preview('[verify, rtl]', true, full, 'extension')
    expect(extension.diagnostics).toEqual([])
    expect(extension.resolved?.dependencies).toEqual(
      active.resolved?.dependencies,
    )
  }
  const inactiveExtension = await preview(
    '[verify, rtl]',
    false,
    false,
    'extension',
  )
  expect(inactiveExtension.diagnostics).toEqual([])
  expect(inactiveExtension.resolved?.dependencies).toEqual([])
})

test('partial supplied validation precedes ordered modifiers without a back-edge to the validator', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const preview = (writable: boolean, ordered: boolean, full = false) => {
    const format = ordered
      ? '{format: {overrides: {format: {run_after: [patch.patch]}}}}'
      : 'format'
    return workflow.previewFlow({
      flow,
      drafts: [
        {
          key: flow,
          content: definition(
            `stages: [rtl, patch, ${format}, inspect]
sources:
  rtl_files: {paths: [supplied.sv], writable: ${writable}}${full ? '\n  report: {paths: [report.md]}' : ''}`,
          ),
        },
        { key: stage, content: definition('steps: [generate]') },
        {
          key: step,
          content: definition(
            'inputs: [rtl_files]\noutputs:\n  rtl_files: {paths: [generated.sv]}\n  report: {paths: [report.md]}',
          ),
        },
        ...['patch', 'format', 'inspect'].flatMap((id) => [
          { key: { ...stage, id }, content: definition(`steps: [${id}]`) },
          {
            key: { ...step, id },
            content: definition(
              id === 'inspect'
                ? 'inputs: [rtl_files]'
                : 'modifies: [rtl_files]',
            ),
          },
        ]),
      ],
    })
  }
  const ordered = await preview(true, true)
  expect(ordered.diagnostics).toEqual([])
  expect(ordered.resolved?.dependencies).toHaveLength(5)
  expect(ordered.resolved?.dependencies).toContainEqual({
    from: 'patch.patch',
    to: 'format.format',
    reason: 'run_after',
  })
  expect(
    ordered.resolved?.dependencies
      .filter(
        (edge) => edge.reason === 'artifact' && edge.artifactId === 'rtl_files',
      )
      .map(({ from, to }) => `${from} -> ${to}`)
      .sort(),
  ).toEqual([
    'format.format -> inspect.inspect',
    'rtl.generate -> format.format',
    'rtl.generate -> inspect.inspect',
    'rtl.generate -> patch.patch',
  ])
  expect(
    ordered.resolved?.artifacts.find(({ id }) => id === 'rtl_files')?.modifiers,
  ).toEqual(['patch.patch', 'format.format'])
  const full = await preview(true, true, true)
  expect(full.diagnostics).toEqual([])
  expect(full.resolved?.dependencies).toEqual(ordered.resolved?.dependencies)
  const unordered = await preview(true, false)
  expect(unordered.resolved).toBeNull()
  expect(unordered.diagnostics[0]?.message).toContain('Unordered modifiers')
  const readOnly = await preview(false, true)
  expect(readOnly.resolved).toBeNull()
  expect(readOnly.diagnostics[0]?.message).toContain('Cannot modify read-only')
})

test('ordered modifiers of one artifact share its claim and supplied readers are not writers', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const view = await workflow.previewFlow({
    flow,
    drafts: [
      {
        key: flow,
        content: definition(
          'stages: [{rtl: {overrides: {format: {run_after: [patch]}}}}]\nsources:\n  reference: {paths: [top.sv]}',
        ),
      },
      { key: stage, content: definition('steps: [generate, patch, format]') },
      {
        key: step,
        content: definition('outputs:\n  rtl_files: {paths: [top.sv]}'),
      },
      {
        key: { ...step, id: 'patch' },
        content: definition('modifies: [rtl_files]'),
      },
      {
        key: { ...step, id: 'format' },
        content: definition('modifies: [rtl_files]'),
      },
    ],
  })
  expect(
    view.resolved?.artifacts.find((a) => a.id === 'rtl_files')?.modifiers,
  ).toEqual(['rtl.patch', 'rtl.format'])
})

test('a writable supplied artifact claims files at its modifier', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  const view = await workflow.previewFlow({
    flow,
    drafts: [
      {
        key: flow,
        content: definition(
          'stages: [rtl]\nsources:\n  original: {paths: [top.sv], writable: true}',
        ),
      },
      { key: stage, content: definition('steps: [generate, patch]') },
      {
        key: step,
        content: definition('outputs:\n  generated: {paths: ["*.sv"]}'),
      },
      {
        key: { ...step, id: 'patch' },
        content: definition('modifies: [original]'),
      },
    ],
  })
  expect(view.resolved).toBeNull()
  const message = view.diagnostics[0]?.message
  for (const item of [
    'rtl.patch',
    'original',
    'rtl.generate',
    'generated',
    'top.sv',
  ])
    expect(message).toContain(item)
})

test('a site resolves its recorded alias even after the conflicting entry disappears', async () => {
  await using project = await openTestProject()
  const { workflow } = project.client
  await seedAuthoringFlow(workflow)
  const site = { kind: 'site', siteId: 'user:tools' } as const
  const owner = {
    ...(await workflow.getDefinition(stage)),
    key: { ...stage, source: site },
    content: '---\nsteps: [generate]\n---',
  }
  const original = await workflow.getDefinition(step)
  const alias = {
    ...original,
    siteName: 'generate',
    key: { ...step, source: site, id: 'tools-generate' },
  }
  for (const files of [
    [owner, alias],
    [owner, original, alias],
  ]) {
    expect(dependentsOf(files, alias.key)).toEqual([owner])
    expect(dependentsOf(files, original.key)).toEqual([])
  }
})
