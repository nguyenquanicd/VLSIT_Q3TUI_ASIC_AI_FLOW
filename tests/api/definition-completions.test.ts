import { expect, test } from 'bun:test'
import { definitionSchemas } from '../../src/api/definition-schemas'
import {
  completionCatalog,
  resolveCompletion,
} from '../../src/tui/features/workflow/utils/completion-data'
import { completions } from '../../src/tui/features/workflow/utils/definition-completions'
import { editorDrafts } from '../../src/tui/features/workflow/utils/editor-drafts'
import { editorIndentation } from '../../src/tui/features/workflow/utils/editor-indent'
import { openTestProject } from '../fixtures/project'
import { seedAuthoringFlow } from '../fixtures/workflow'

const linux = test.skipIf(process.platform !== 'linux')

test('Completion follows frontmatter scope, schema keys and reference kinds', () => {
  expect(completions('flow', '---\nst')?.options).toEqual([
    'stages:',
    'description:',
  ])
  expect(completions('flow', '---\nstages:\n  - rt')?.reference).toBe('stage')
  expect(completions('stage', '---\nsteps: [foo, ba')?.reference).toBe('step')
  expect(
    completions('step', '---\ntasks:\n  - lint:\n      type: t')?.options,
  ).toEqual(['tool'])
  expect(
    completions('step', '---\nparams:\n  x:\n    type: b')?.options,
  ).toEqual(['boolean', 'number', 'object'])
  expect(completions('step', '---\ngate: u')?.options).toEqual([
    'unattended',
    'manual',
    'auto',
  ])
  expect(completions('step', '---\ngate: auto\n---\nga')).toBeUndefined()
})

test('Schema properties, variants and external parameter references drive completion', () => {
  expect(completions('step', '---\n')?.options).toEqual(
    Object.keys(definitionSchemas.step.properties).map((key) => `${key}:`),
  )
  expect(
    completions('step', '---\noutputs:\n  report:\n    view:\n      kind: ')
      ?.options,
  ).toContain('table')
  expect(
    completions('step', '---\ntasks:\n  - lint:\n      type: tool\n      ')
      ?.options,
  ).not.toContain('output_format:')
  expect(completions('flow', '---\ngate: ')).toBeUndefined()
  expect(completions('step', '---\nschema_version: ')?.options).toEqual(['1'])
  expect(completions('step', '---\n')?.details?.get('outputs:')).toBe(
    definitionSchemas.step.properties.outputs.description,
  )
})

test('Only STEP frontmatter completes the web access declaration as a boolean', () => {
  expect(completions('step', '---\ninternet_')?.options).toContain(
    'internet_access:',
  )
  const field = '---\ninternet_access: '
  expect(completions('step', field)?.options).toEqual(['true', 'false'])
  expect(completions('flow', field)).toBeUndefined()
  expect(completions('stage', field)).toBeUndefined()
  expect(
    completions(
      'step',
      '---\ntasks:\n  - lint:\n      type: tool\n      internet_access: ',
    ),
  ).toBeUndefined()
})

test('Branch completion identifies direct and ordered choice targets, not conditions', () => {
  const stage = '---\nsteps:\n  - spec:\n      '
  expect(completions('stage', `${stage}ne`)?.options).toContain('next:')
  expect(completions('stage', `${stage}next: $e`)).toMatchObject({
    prefix: '$e',
    data: { path: ['steps', 'spec', 'next'] },
  })
  const row = `${stage}next:\n        `
  expect(completions('stage', `${row}- `)?.options).toEqual(
    expect.arrayContaining(['when:', 'step:', 'otherwise:', 'reason:']),
  )
  expect(
    completions(
      'stage',
      `${row}- when: invocation.exit_code == 0\n          step: `,
    ),
  ).toMatchObject({ data: { path: ['steps', 'spec', 'next', 'step'] } })
  expect(completions('stage', `${row}- otherwise: `)).toMatchObject({
    data: { path: ['steps', 'spec', 'next', 'otherwise'] },
  })
  expect(completions('stage', `${row}- when: `)).toBeUndefined()
  expect(
    completions('stage', `${row}- when: invocation.exit_code == 0\n          `)
      ?.options,
  ).toEqual(['step:', 'reason:'])
})

linux(
  'Data completion follows draft instances and excludes disabled, dropped and assigned keys',
  async () => {
    await using project = await openTestProject()
    const { client } = project
    await seedAuthoringFlow(client.workflow)
    const settings = await client.settings.get('project')
    await client.settings.apply({
      layer: 'project',
      revision: settings.revision,
      edits: [{ op: 'set', path: ['llm', 'model'], value: 'demo/uart' }],
    })
    const stage = await client.workflow.getDefinition({
      kind: 'stage',
      id: 'rtl',
      source: { kind: 'project' },
    })
    const step = await client.workflow.getDefinition({
      kind: 'step',
      id: 'spec',
      source: { kind: 'project' },
    })
    const drafts = editorDrafts(client)
    drafts.set(stage.path, {
      ...stage,
      cursor: 0,
      content:
        '---\nparams:\n  target: {type: string, default: rtl}\nsteps:\n  - spec: {as: requirements}\n  - generate: {as: build}\n  - spec: {as: skipped, when: \u0027target == "other"\u0027}\n  - spec: {as: omitted}\n---',
    })
    drafts.set(step.path, {
      ...step,
      cursor: 0,
      content: '---\nparams:\n  mode: {type: string, enum: [quick, full]}\n---',
    })
    const source = completionCatalog(client, async (s) => Bun.YAML.parse(s))
    async function complete(text: string, after = '') {
      const req = completions('flow', `---\n${text}`, after)
      if (!req) throw Error(text)
      return (
        await resolveCompletion(
          source,
          'flow',
          req,
          text.slice(0, text.lastIndexOf('\n') + 1) + after,
        )
      ).options
    }
    const root = 'stages:\n  - dv\n  - rtl:\n      as: design\n'
    const body = `${root}      drop: [omitted]\n      overrides:\n`
    expect(
      await complete(`${body}        `, '        build: {gate: auto}\n'),
    ).toEqual(['requirements:'])
    expect(await complete(`${root}      drop: [`)).toContain('omitted')
    expect(await complete(`${root}      with:\n        `)).toEqual(['target:'])
    const req = `${body}        requirements:\n          `
    expect(await complete(`${req}with:\n            `)).toEqual(['mode:'])
    expect(await complete(`${req}with:\n            mode: `)).toEqual([
      'quick',
      'full',
    ])
    const after = await complete(`${req}run_after: [`)
    expect(after).toContain('dv.lint')
    expect(after).toContain('design.build')
    expect(after).not.toContain('design.requirements')
    expect(after).not.toContain('design.skipped')
    expect(await complete(`${req}model: `)).toContain('demo/uart')
    const targets = await complete(`${req}next: `)
    expect(targets).toEqual(
      expect.arrayContaining([
        'dv.lint',
        'design.build',
        'design.requirements',
        '$end',
        '$fail',
      ]),
    )
    expect(targets).not.toContain('design.skipped')
    expect(targets).not.toContain('design.omitted')
    expect(await complete(`${req}next:\n            - otherwise: `)).toEqual(
      targets,
    )
    const local = completions('stage', '---\nsteps:\n  - spec:\n      next: ')
    if (!local) throw Error('Missing local branch completion request')
    expect(
      (
        await resolveCompletion(
          source,
          'stage',
          local,
          'steps:\n  - spec:\n      as: requirements\n  - generate: {as: build}\n',
        )
      ).options,
    ).toEqual(['requirements', 'build', '$end', '$fail'])
  },
)

linux(
  'Step suggestions use task, invocation and artifact scopes including later declarations',
  async () => {
    await using project = await openTestProject()
    const { client } = project
    await client.settings.apply({
      layer: 'project',
      revision: (await client.settings.get('project')).revision,
      edits: [{ op: 'set', path: ['tools', 'lint', 'cmd'], value: 'lint' }],
    })
    const source = completionCatalog(client, async (s) => Bun.YAML.parse(s))
    const tasks =
      'tasks:\n  - gen:\n      type: tool\n      write: [netlist]\n  - check:\n'
    const tail =
      'inputs: [input]\noutputs:\n  netlist: {}\n  report: {}\nmodifies: [shared]\nassets: {rules: rules.md}\nskills: {lint: lint.md}\n'
    const run = 'run:\n  - gen:\n      as: build\n  - check: {as: verify}\n'
    async function suggest(line: string, before = tasks, after = tail + run) {
      const req = completions('step', `---\n${before}${line}`, after)
      if (!req) throw Error(line)
      return (await resolveCompletion(source, 'step', req, before + after))
        .options
    }
    expect(await suggest('      read: [')).toEqual([
      'input',
      'shared',
      'netlist',
    ])
    expect(await suggest('      write: [')).toEqual([
      'netlist',
      'report',
      'shared',
    ])
    expect(await suggest('      assets: [')).toEqual(['rules'])
    expect(await suggest('      skills: [')).toEqual(['lint'])
    expect(await suggest('      tool: ')).toContain('lint')
    expect(await suggest('  - ', `${tasks}run:\n`, tail)).toEqual([
      'gen',
      'check',
    ])
    expect(
      await suggest(
        '      next: ',
        `${tasks}run:\n  - gen:\n      as: build\n`,
        '  - check: {as: verify}\n',
      ),
    ).toEqual(['build', 'verify'])
  },
)
test('Conditional fields account for keys after the cursor', () => {
  const step = '---\ntasks:\n  - task:\n      '
  expect(
    completions('step', step, '      type: llm\n      output_format: markdown')
      ?.options,
  ).not.toContain('output_schema:')
  expect(
    completions(
      'step',
      step,
      '      type: llm\n      output_format: json',
    )?.details?.get('output_schema:'),
  ).toContain('Required')
  expect(
    completions('step', '---\n', 'runner: extension')?.options,
  ).not.toContain('run:')
})
test('Indentation follows YAML collections and leaves Markdown alone', () => {
  expect(editorIndentation('flow', 'stages:', '---\nstages:')).toBe('  - ')
  expect(editorIndentation('flow', '  - rtl:', '---\nstages:\n  - rtl:')).toBe(
    '      ',
  )
  expect(editorIndentation('flow', '  - dv', '---\nstages:\n  - dv')).toBe(
    '  - ',
  )
  expect(
    editorIndentation(
      'flow',
      '      overrides:',
      '---\nstages:\n  - rtl:\n      overrides:',
    ),
  ).toBe('        ')
  expect(editorIndentation('step', '  text:')).toBe('  ')
})
