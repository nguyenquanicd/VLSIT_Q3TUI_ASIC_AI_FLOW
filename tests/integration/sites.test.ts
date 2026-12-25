import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { flow, setup, until } from './runtime-fixture'

const project = { scope: 'project', id: 'tools' } as const
const user = { scope: 'user', id: 'tools' } as const
const step = { ...flow, kind: 'step' } as const
const linked = {
  kind: 'step',
  id: 'tools-chip',
  source: { kind: 'site', siteId: 'project:tools' },
} as const
const alias = { kind: 'step', name: 'chip', alias: linked.id }

function repository({ root, git }: Awaited<ReturnType<typeof setup>>) {
  const source = join(root, 'upstream')
  const dir = join(source, 'steps', 'chip')
  mkdirSync(dir, { recursive: true })
  git('-C', source, 'init', '-qb', 'main')
  function publish(
    description: string,
    content = `---
schema_version: 1
version: "1.0.0"
description: ${description}
tasks:
  - verify:
      type: tool
      tool: lint
---
`,
  ) {
    writeFileSync(join(dir, 'STEP.md'), content)
    git('-C', source, 'add', '.')
    git('-C', source, 'commit', '-qm', description)
    const commit = git('-C', source, 'rev-parse', 'HEAD').toString().trim()
    return { commit, content }
  }
  const install = { action: 'install', source, version: 'HEAD' } as const
  return { install, publish }
}

test('project restore recreates its alias at the pinned SHA independently of user HEAD', async () => {
  const t = await setup('true')
  try {
    const api = t.c.workflow
    const { install, publish } = repository(t)
    const first = publish('First')
    await expect(
      t.observer.workflow.changeSite({ ...project, ...install }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(await api.listSites()).toEqual([])
    await api.changeSite({ ...project, ...install })
    const second = publish('Second')
    await api.changeSite({ ...user, ...install })
    const userStep = {
      ...step,
      source: { kind: 'site', siteId: 'user:tools' },
    } as const
    const base = join(t.root, '.q3studio')
    const link = join(base, 'steps', linked.id)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    rmSync(link)
    rmSync(join(base, 'sites', project.id), { recursive: true })
    const sites = await t.observer.workflow.listSites()
    expect(sites.find((s) => s.scope === 'project')).toMatchObject({
      ...project,
      status: 'missing',
      version: 'HEAD',
      commit: first.commit,
      links: [alias],
    })
    expect(sites.find((s) => s.scope === 'user')).toMatchObject({
      ...user,
      status: 'installed',
      commit: second.commit,
      links: [{ ...alias, alias: 'chip' }],
    })
    await api.changeSite({
      ...project,
      action: 'restore',
      commit: first.commit,
    })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(await api.getDefinition(linked)).toMatchObject({
      key: linked,
      readOnly: true,
      content: first.content,
    })
    expect(await api.getDefinition(userStep)).toMatchObject({
      key: userStep,
      readOnly: true,
      content: second.content,
    })
    await api.changeSite({
      ...project,
      action: 'uninstall',
      commit: first.commit,
    })
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
    expect(await api.listSites()).toEqual(
      sites.filter((s) => s.scope === 'user'),
    )
    expect((await api.getDefinition(userStep)).content).toBe(second.content)
    expect((await api.getDefinition(step)).readOnly).toBe(false)
  } finally {
    await t.close()
  }
})

test('updates preserve aliases, reject stale commits and protect referenced site steps', async () => {
  const t = await setup('true')
  try {
    const api = t.c.workflow
    const { install, publish } = repository(t)
    const first = publish('First')
    await api.changeSite({ ...project, ...install })
    const second = publish('Second')
    const update = {
      ...project,
      action: 'update',
      commit: first.commit,
    } as const
    await api.changeSite({ ...update, version: 'HEAD' })
    await expect(
      api.changeSite({ ...update, version: first.commit }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await api.listSites())[0]).toMatchObject({
      ...project,
      status: 'installed',
      commit: second.commit,
      links: [alias],
    })
    const doc = await api.getDefinition(linked)
    expect(doc.content).toBe(second.content)
    await expect(
      api.saveDefinition({
        key: { ...step, id: linked.id },
        revision: doc.revision,
        content: first.content,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    const stage = { ...flow, kind: 'stage', id: 'consumer' } as const
    const template = await api.getDefinitionTemplate('stage')
    await api.createDefinition({
      key: stage,
      content: template.replace('\n---\n', '\n  - tools-chip\n---\n'),
    })
    const remove = {
      ...project,
      action: 'uninstall',
      commit: second.commit,
    } as const
    await expect(api.changeSite(remove)).rejects.toMatchObject({
      code: 'BLOCKED',
    })
    expect((await api.getDefinition(linked)).content).toBe(second.content)
    await api.deleteDefinition(stage)
    await api.changeSite(remove)
    expect(await api.listSites()).toEqual([])
    const occupied = await api.createDefinition({
      key: { ...step, id: linked.id },
      content: first.content,
    })
    await expect(api.changeSite({ ...project, ...install })).rejects.toThrow()
    expect(await api.listSites()).toEqual([])
    expect(await api.getDefinition(occupied.key)).toEqual(occupied)
  } finally {
    await t.close()
  }
})

for (const tamper of [false, true])
  test.skipIf(process.platform !== 'linux')(
    tamper
      ? 'changed pinned assets stop dispatch before a second model call'
      : 'a running site keeps its invocation prompts and a paused site compares effective bundled inputs',
    async () => {
      const release = Promise.withResolvers<void>()
      const prompts: string[] = []
      const t = await setup(
        '/bin/true',
        '',
        undefined,
        false,
        '',
        async ({ prompt }) => {
          prompts.push(prompt)
          if (prompts.length === 1) await release.promise
          return { text: 'Report', tokens: { input: 2, output: 1 } }
        },
      )
      try {
        const { workflow, execution } = t.c
        const home = join(t.root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
        )
        const { install, publish } = repository(t)
        const rules = join(install.source, 'assets', 'rules.md')
        mkdirSync(join(install.source, 'assets'))
        writeFileSync(rules, 'Bundled rules')
        const content = `---
schema_version: 1
version: "1.0.0"
description: Original
gate: manual
model: team/vendor/model
assets:
  rules: assets/rules.md
outputs:
  report:
    paths: [report.md]
tasks:
  - inspect:
      type: llm
      output_format: text
      assets: [rules]
  - draft:
      type: llm
      assets: [rules]
      output_format: markdown
      write:
        - report: {from: response}
---
<!-- inspect -->
Inspect.
<!-- /inspect -->
<!-- draft -->
Original instructions.
<!-- /draft -->
`
        let current = publish('Initial', content)
        await workflow.changeSite({ ...project, ...install })
        const stage = await workflow.getDefinition({ ...flow, kind: 'stage' })
        await workflow.saveDefinition({
          key: { ...flow, kind: 'stage' },
          revision: stage.revision,
          content: stage.content.replace('"chip"', '"tools-chip"'),
        })
        const update = async (description: string, body: string) => {
          const next = publish(description, body)
          await workflow.changeSite({
            ...project,
            action: 'update',
            version: 'HEAD',
            commit: current.commit,
          })
          current = next
        }
        const id = await t.start()
        const snapshot = () => t.state.executions.get(id)
        const status = () => snapshot().state.execution.status
        await until(() => prompts.length === 1)
        expect(prompts[0]).toContain('Bundled rules')
        writeFileSync(rules, 'Replacement rules')
        await update(
          'New prompt',
          content.replace('Original instructions', 'Revised instructions'),
        )
        expect(status()).toBe('running')
        if (tamper) {
          const hash = createHash('sha256')
            .update('Bundled rules')
            .digest('hex')
          writeFileSync(
            join(t.root, '.q3studio', 'state', 'model-inputs', hash),
            'substitution',
          )
        }
        release.resolve()
        await until(() => status() !== 'running')
        if (tamper) {
          expect(['blocked', 'failed']).toContain(status())
          expect(prompts).toHaveLength(1)
          return
        }
        expect(status()).toBe('waiting')
        expect(prompts[1]).toContain('Bundled rules')
        expect(prompts[1]).not.toContain('Replacement rules')
        writeFileSync(rules, 'Bundled rules')
        expect(JSON.parse(prompts[1] ?? '{}').assignment.prompt).toBe(
          'Original instructions.',
        )
        expect((await workflow.getDefinition(linked)).content).toContain(
          'Revised instructions',
        )
        await update(
          'Metadata only',
          content.replace('description: Original', 'description: Revised'),
        )
        await execution.pause(id)
        expect(status()).toBe('paused')
        await update('Version only', content.replace('1.0.0', '1.1.0'))
        expect(status()).toBe('paused')
        writeFileSync(rules, 'Changed rules')
        await update('Change bundled rules', content)
        expect(status()).toBe('stale')
        await expect(execution.resume(id)).rejects.toMatchObject({
          code: 'CONFLICT',
        })
        expect(
          snapshot().documents?.find((d) => d.key.kind === 'step')?.content,
        ).toBe(content)
        expect(
          (await execution.getDefinitionUpdate(flow))?.affectedSteps,
        ).toEqual(['chip.tools-chip'])
      } finally {
        release.resolve()
        await t.close()
      }
    },
    60000,
  )

test.skipIf(process.platform !== 'linux')(
  'workflow validation and dispatch use the same contract across origins',
  async () => {
    for (const kind of ['project', 'user', 'site'] as const) {
      const t = await setup('/bin/true', '    cwd: .\n')
      try {
        const { c, observer, root, git } = t
        const source =
          kind === 'site'
            ? ({ kind, siteId: 'project:external' } as const)
            : ({ kind } as const)
        const flowKey = { source, id: 'parity' } as const
        const stageKey = { source, kind: 'stage', id: 'parity' } as const
        const first = { source, kind: 'step', id: 'first-check' } as const
        const last = { source, kind: 'step', id: 'last-check' } as const
        const upstream = join(root, 'upstream')
        const marker = join(root, 'launches.txt')
        const cmd = `/bin/sh -c 'echo invoked >> "$1"; echo verified' fixture ${JSON.stringify(marker)}`
        writeFileSync(
          join(root, '.q3studio', 'config.yaml'),
          `tools:\n  lint:\n    cmd: ${JSON.stringify(cmd)}\n    cwd: .\n`,
        )
        const scaffold = async (
          kind: 'flow' | 'stage' | 'step',
          body: string,
        ) =>
          (await c.workflow.getDefinitionTemplate(kind)).replace(
            /^(stages|steps|tasks):[\s\S]*?\n---\n[\s\S]*$/m,
            `${body}\n---\n`,
          )
        const stepBody = `gate: manual
tasks:
  - verify: {type: tool, tool: lint}
pass:
  - {kind: tool, call: verify, select: $.exit_code, operator: eq, value: 0}`
        const stepText = await scaffold('step', stepBody)
        const stageText = await scaffold(
          'stage',
          'steps: [first-check, last-check]',
        )
        const flowText = await scaffold('flow', 'stages: [parity]')
        const docs = [
          { key: first, content: stepText },
          { key: last, content: stepText },
          { key: stageKey, content: stageText },
          { key: { ...flowKey, kind: 'flow' } as const, content: flowText },
        ]
        const site = { scope: 'project', id: 'external' } as const
        const siteFile = (entry: (typeof docs)[number]['key']) =>
          join(
            upstream,
            `${entry.kind}s`,
            entry.id,
            `${entry.kind.toUpperCase()}.md`,
          )
        let commit: string | undefined
        if (kind === 'site') {
          mkdirSync(upstream)
          git('-C', upstream, 'init', '-qb', 'main')
          for (const { key, content } of docs) {
            mkdirSync(join(upstream, `${key.kind}s`, key.id), {
              recursive: true,
            })
            writeFileSync(siteFile(key), content)
          }
          git('-C', upstream, 'add', '.')
          git('-C', upstream, 'commit', '-qm', 'Seed workflow package')
          commit = git('-C', upstream, 'rev-parse', 'HEAD').toString().trim()
          await c.workflow.changeSite({
            ...site,
            action: 'install',
            source: upstream,
            version: commit,
          })
          expect(await observer.workflow.listSites()).toMatchObject([
            { ...site, commit, status: 'installed' },
          ])
        } else {
          for (const { key, content } of docs)
            await c.workflow.createDefinition({
              key: { ...key, source: { kind } },
              content,
            })
        }
        await c.workflow.selectFlow(flowKey)
        const valid = await observer.workflow.previewFlow({ flow: flowKey })
        expect(valid.diagnostics).toEqual([])
        expect(valid.resolved).toMatchObject({
          key: flowKey,
          dependencies: [
            {
              from: 'parity.first-check',
              to: 'parity.last-check',
              reason: 'stage_order',
            },
          ],
          artifacts: [],
          stages: [
            {
              definition: stageKey,
              steps: [first, last].map((definition) => ({
                definition,
                gate: 'manual',
                tasks: [{ id: 'verify', type: 'tool', tool: 'lint' }],
                taskFlow: {
                  runner: 'builtin',
                  invocations: [{ id: 'verify', taskId: 'verify', next: null }],
                },
                checks: [
                  {
                    kind: 'tool',
                    call: 'verify',
                    select: '$.exit_code',
                    operator: 'eq',
                    value: 0,
                  },
                ],
              })),
            },
          ],
        })
        if (!valid.resolved) throw Error('Missing resolved workflow.')
        expect(await observer.workflow.resolveFlow(flowKey)).toEqual(
          valid.resolved,
        )
        await t.trust()
        const { id } = await c.execution.preview({ flow: flowKey })
        const { executionId } = await c.execution.execute({ previewId: id })
        for (const stepId of [
          'parity.first-check',
          'parity.last-check',
        ] as const) {
          await until(
            () =>
              t.state.executions.get(executionId).state.steps[stepId]
                ?.status === 'waiting',
          )
          const { items: runs } = await observer.execution.listStepRuns({
            executionId,
          })
          const run = runs.find((item) => item.stepId === stepId)
          if (!run) throw Error('Missing accepted workflow step.')
          const result = await observer.review.getResult({ stepRunId: run.id })
          expect(result.canApprove).toBe(true)
          const [invocation] = (
            await observer.execution.listInvocations({ stepRunId: run.id })
          ).items
          const callId = invocation?.toolCallIds[0]
          if (!callId) throw Error('Missing successful tool invocation.')
          expect(await observer.tools.getCall(callId)).toMatchObject({
            executionId,
            stepId: run.stepId,
            status: 'completed',
            exitCode: 0,
          })
          expect((await observer.tools.readLog(callId)).text).toBe('verified\n')
          expect(await observer.review.getChecks(result.ref)).toMatchObject([
            { status: 'passed', evidence: [{ kind: 'tool_call', id: callId }] },
          ])
          await c.review.approve(result.ref)
        }
        expect(
          (await observer.execution.getState(executionId)).execution.status,
        ).toBe('completed')
        const saved = await observer.workflow.getDefinition(last)
        expect(saved).toMatchObject({ key: last, readOnly: kind === 'site' })
        const faulty = saved.content
          .replace('version: "1.0.0"', 'version: "1.0.1"')
          .replace('gate: manual\n', 'gate: manual\ninputs: [missing_input]\n')
        const location = { path: saved.path, line: 6, column: 1 }
        const message = 'Missing input missing_input for parity.last-check.'
        const diagnostic = {
          code: 'INVALID_DEFINITION',
          severity: 'error' as const,
          message,
          location,
          origin: {
            key: last,
            revision: createHash('sha256').update(faulty).digest('hex'),
          },
        }
        const draft = await observer.workflow.previewFlow({
          flow: flowKey,
          drafts: [{ key: last, content: faulty }],
        })
        expect(draft).toEqual({ resolved: null, diagnostics: [diagnostic] })
        expect(await observer.workflow.getDefinition(last)).toEqual(saved)
        if (kind !== 'site') continue
        if (!commit) throw Error('Missing pinned package revision.')
        const prior = await c.execution.preview({ flow: flowKey, force: true })
        const history = await observer.execution.listExecutions({
          flow: flowKey,
        })
        const calls = await observer.tools.listHistory()
        expect(readFileSync(marker, 'utf8')).toBe('invoked\ninvoked\n')
        writeFileSync(siteFile(last), faulty)
        git('-C', upstream, 'add', '.')
        git(
          '-C',
          upstream,
          'commit',
          '-qm',
          'Publish invalid workflow declaration',
        )
        const revision = git('-C', upstream, 'rev-parse', 'HEAD')
          .toString()
          .trim()
        await c.workflow.changeSite({
          ...site,
          action: 'update',
          version: revision,
          commit,
        })
        expect(await observer.workflow.getDefinition(last)).toMatchObject({
          key: last,
          revision: diagnostic.origin.revision,
          content: faulty,
        })
        expect(await observer.workflow.previewFlow({ flow: flowKey })).toEqual({
          resolved: null,
          diagnostics: [diagnostic],
        })
        await expect(
          c.execution.execute({ previewId: prior.id }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        for (const resolve of [
          () => observer.workflow.resolveFlow(flowKey),
          () => c.execution.preview({ flow: flowKey, force: true }),
        ])
          await expect(resolve()).rejects.toMatchObject({
            code: 'VALIDATION_ERROR',
            message,
            details: { location },
          })
        const problems = await observer.problems.list({ flow: flowKey })
        const issue = problems.items.find(
          ({ code }) => code === diagnostic.code,
        )
        if (!issue) throw Error('Missing public invalid-definition diagnostic.')
        expect(await observer.problems.get(issue.id)).toMatchObject({
          code: diagnostic.code,
          message,
          location,
          origin: diagnostic.origin,
          affected: last.id,
          scope: { flow: flowKey },
          target: {
            kind: 'definition',
            definition: last,
          },
          actions: ['open_definition'],
        })
        expect(
          await observer.execution.listExecutions({ flow: flowKey }),
        ).toEqual(history)
        expect(await observer.tools.listHistory()).toEqual(calls)
        expect(await observer.tools.listCalls()).toEqual([])
        expect(readFileSync(marker, 'utf8')).toBe('invoked\ninvoked\n')
      } finally {
        await t.close()
      }
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'site updates check retained callers against staged definitions before removing an alias',
  async () => {
    const t = await setup('true')
    try {
      const api = t.c.workflow
      const { install, publish } = repository(t)
      const repo = install.source
      const folder = join(repo, 'stages', 'bundle')
      mkdirSync(folder, { recursive: true })
      const stage = join(folder, 'STAGE.md')
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Bundle\n'
      writeFileSync(stage, `${header}steps: [chip]\n---\n`)
      const original = publish('Initial')
      await api.changeSite({ ...project, ...install })
      const dependents = await api.getDefinitionDependents(linked)
      expect(dependents.map((d) => d.key.id)).toEqual(['bundle'])
      rmSync(join(repo, 'steps', 'chip'), { recursive: true })
      mkdirSync(join(repo, 'steps', 'next'))
      writeFileSync(join(repo, 'steps', 'next', 'STEP.md'), original.content)
      const commit = () => {
        t.git('-C', repo, 'add', '.')
        t.git('-C', repo, 'commit', '-qm', 'Replace step')
      }
      commit()
      const update = {
        ...project,
        action: 'update',
        commit: original.commit,
        version: 'HEAD',
      } as const
      await expect(api.changeSite(update)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      expect((await api.getDefinition(linked)).content).toBe(original.content)
      writeFileSync(stage, `${header}steps: [next]\n---\n`)
      commit()
      await api.changeSite(update)
      expect(
        (await api.getDefinitionDependents({ ...linked, id: 'next' })).map(
          (d) => d.key.id,
        ),
      ).toEqual(['bundle'])
      expect(
        lstatSync(join(t.root, '.q3studio', 'steps', linked.id), {
          throwIfNoEntry: false,
        }),
      ).toBeUndefined()
    } finally {
      await t.close()
    }
  },
  45000,
)
