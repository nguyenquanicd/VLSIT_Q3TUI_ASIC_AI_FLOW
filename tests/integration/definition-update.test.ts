import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import { workflow } from '../../src/server/definitions/workflow'
import { signature } from '../../src/server/engine/definition-update'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'
import { flow, setup, until } from './runtime-fixture'

function step(prompt: string, output = 'report') {
  return `---
schema_version: 1
version: "1.0.0"
description: Produce a report
gate: manual
model: team/vendor/model
outputs:
  ${output}:
    paths: [${output}.md]
tasks:
  - draft:
      type: llm
      output_format: markdown
      write:
        - ${output}: {from: response}
pass:
  - kind: exists
    artifact: ${output}
---
<!-- draft -->
${prompt}
<!-- /draft -->
`
}

test.skipIf(process.platform !== 'linux')(
  'edits to a same-named flow copy do not invalidate the paused original',
  async () => {
    const project = await setup('/bin/sleep 60')
    try {
      const { workflow, execution } = project.c
      await project.trust()
      const id = await project.start()
      await until(() => project.state.tools.calls().length > 0)
      await execution.pause(id)
      const destination = {
        ...flow,
        kind: 'flow',
        source: { kind: 'user' },
      } as const
      const copy = await workflow.duplicateDefinition({
        source: { ...flow, kind: 'flow' },
        destination,
      })
      await workflow.selectFlow({
        id: destination.id,
        source: destination.source,
      })
      await workflow.saveDefinition({
        key: destination,
        revision: copy.revision,
        content: copy.content.replace(
          'description:',
          'display_name: Copy\ndescription:',
        ),
      })
      expect((await execution.getState(id)).execution.status).toBe('paused')
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()

      const key = { ...flow, kind: 'step' } as const
      const original = await workflow.getDefinition(key)
      await workflow.saveDefinition({
        key,
        revision: original.revision,
        content: original.content.replace('tool: lint', 'tool: changed'),
      })
      expect((await execution.getState(id)).execution.status).toBe('stale')
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      await workflow.selectFlow(flow)
      expect(
        (await execution.getDefinitionUpdate(flow))?.affectedSteps,
      ).toContain('chip.chip')
    } finally {
      await project.close()
    }
  },
)

test('definition comparisons bind captured prompts and resources to the supplying definition key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-update-key-'))
  try {
    const store = workflow(root, join(root, 'user'))
    for (const kind of ['step', 'stage', 'flow'] as const)
      await store.createDefinition({
        key: { ...flow, kind },
        content:
          kind === 'step'
            ? step('Captured prompt')
            : await store.getDefinitionTemplate(kind),
      })
    const snapshot = store.captureFlow(flow)
    const doc = snapshot.documents.find((d) => d.key.kind === 'step')
    if (!doc) throw Error('Missing step')
    const compare = () =>
      signature(snapshot.flow, snapshot.documents, [], 'chip.chip')
    const before = compare()
    expect(before).toContain('Captured prompt')
    snapshot.documents.unshift({
      ...doc,
      key: { ...doc.key, source: { kind: 'site', siteId: 'user:tools' } },
      content: step('Other prompt'),
      resourceHash: 'other',
    })
    expect(compare()).toBe(before)
    doc.resourceHash = 'changed'
    expect(compare()).not.toBe(before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')(
  'changing one repeated instance parameter prompts and reruns only that instance',
  async () => {
    const changed = 'special.chip'
    const sibling = 'plain.chip'
    const requests: { step: string; value: string }[] = []
    const t = await setup(
      '/bin/true',
      '',
      step('Inspect with budget {{budget}}.', '{{report_id}}')
        .replace(
          'outputs:',
          `params:
  report_id: {type: string, default: draft_report}
  report_path: {type: string, default: draft.md}
  budget: {type: integer, default: 3}
outputs:`,
        )
        .replace('  {{report_id}}:', '  "{{report_id}}":')
        .replace('[{{report_id}}.md]', '["{{report_path}}"]')
        .replace('- {{report_id}}:', '- "{{report_id}}":')
        .replace('artifact: {{report_id}}', 'artifact: "{{report_id}}"'),
      false,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        requests.push({ step: request.step, value: request.assignment.prompt })
        return {
          text: `# ${request.assignment.prompt}\n`,
          tokens: { input: 2, output: 2 },
        }
      },
    )
    try {
      const { execution, review, workflow } = t.c
      const home = join(t.root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const flowKey = { ...flow, kind: 'flow' } as const
      const stepKey = { ...flow, kind: 'step' } as const
      const stageKey = { ...flow, kind: 'stage' } as const
      const originalStep = await workflow.getDefinition(stepKey)
      const originalStage = await workflow.getDefinition(stageKey)
      const source = (budget: number) => `---
schema_version: 1
version: "1.0.0"
description: Compare repeated stage instances
stages:
  - chip:
      as: special
      overrides:
        chip:
          with: {report_id: special_report, report_path: special.md, budget: ${budget}}
  - chip:
      as: plain
      overrides:
        chip:
          with: {report_id: plain_report, report_path: plain.md, budget: 3}
---
`
      async function saveFlow(budget: number) {
        const { revision } = await workflow.getDefinition(flowKey)
        await workflow.saveDefinition({
          key: flowKey,
          revision,
          content: source(budget),
        })
      }
      async function steps() {
        return (await workflow.resolveFlow(flow)).stages.flatMap(
          ({ steps }) => steps,
        )
      }
      async function approve(executionId: string, stepId: string) {
        const waiting = () =>
          t.state.executions
            .get(executionId)
            .runs.find(
              (run) => run.stepId === stepId && run.status === 'waiting',
            )
        await until(() => !!waiting())
        const run = waiting()
        if (!run) throw Error(`Missing waiting result for ${stepId}.`)
        const result = await review.getResult({ stepRunId: run.id })
        expect(result.canApprove).toBe(true)
        await review.approve(result.ref)
        return run.id
      }

      await saveFlow(3)
      const before = await steps()
      expect(
        before.map(({ id, parameters, outputs }) => ({
          id,
          budget: parameters.budget,
          outputs,
        })),
      ).toEqual([
        { id: changed, budget: 3, outputs: ['special_report'] },
        { id: sibling, budget: 3, outputs: ['plain_report'] },
      ])
      expect(
        (await workflow.resolveFlow(flow)).artifacts.map(({ id, paths }) => [
          id,
          paths,
        ]),
      ).toEqual([
        ['special_report', ['special.md']],
        ['plain_report', ['plain.md']],
      ])
      const baseline = await t.start()
      const originalChanged = await approve(baseline, changed)
      const originalSibling = await approve(baseline, sibling)
      expect((await execution.getState(baseline)).execution.status).toBe(
        'completed',
      )
      expect(requests).toHaveLength(2)
      for (const step of [changed, sibling])
        expect(requests).toContainEqual({
          step,
          value: 'Inspect with budget 3.',
        })
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()

      await saveFlow(7)
      const [changedStep, siblingStep] = await steps()
      expect(changedStep?.parameters).toEqual({
        ...before[0]?.parameters,
        budget: 7,
      })
      expect(siblingStep).toEqual(before[1])
      expect(await workflow.getDefinition(stepKey)).toEqual(originalStep)
      expect(await workflow.getDefinition(stageKey)).toEqual(originalStage)
      expect(
        (await execution.getDefinitionUpdate(flow))?.affectedSteps,
      ).toEqual([changed])
      await saveFlow(3)
      expect(await steps()).toEqual(before)
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      expect(requests).toHaveLength(2)
      await saveFlow(7)

      const update = await execution.getDefinitionUpdate(flow)
      if (!update) throw Error('Missing parameter-only definition update.')
      expect(update.affectedSteps).toEqual([changed])
      const preview = await execution.resolveDefinitionUpdate({
        flow,
        revision: update.revision,
        action: 'rerun',
      })
      if (!preview) throw Error('Missing update preview.')
      expect(
        preview.steps.map(({ stepId, action }) => [stepId, action]),
      ).toEqual([[changed, 'run']])
      const next = await execution.execute({ previewId: preview.id })
      expect(next.outcome).toBe('started')
      const revised = await approve(next.executionId, changed)
      expect(revised).not.toBe(originalChanged)
      expect(requests.slice(2)).toEqual([
        { step: changed, value: 'Inspect with budget 7.' },
      ])
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      expect(t.git('show', 'HEAD:special.md').toString()).toBe(
        '# Inspect with budget 7.\n',
      )
      expect(t.git('show', 'HEAD:plain.md').toString()).toBe(
        '# Inspect with budget 3.\n',
      )
      expect(
        (await execution.preview({ flow })).steps.map(({ stepId, action }) => [
          stepId,
          action,
        ]),
      ).toEqual([
        [changed, 'reuse'],
        [sibling, 'reuse'],
      ])
      const reused = await t.start()
      const state = await execution.getState(reused)
      expect(state.steps[changed]).toMatchObject({
        currentRunId: revised,
        reused: true,
      })
      expect(state.steps[sibling]).toMatchObject({
        currentRunId: originalSibling,
        reused: true,
      })
      expect(requests).toHaveLength(3)
    } finally {
      await t.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'selected flow prompt updates survive Later, reject stale decisions and require manager confirmation to execute',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'q3-update-'))
    const home = join(root, 'user')
    const previous = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = home
    const socket = join(root, 's')
    const prompts: string[] = []
    async function open() {
      const project = await initializeProject(root)
      const state = ProjectState.open(root)
      const server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        async ({ prompt }) => {
          prompts.push(prompt)
          return {
            text: `Report ${prompts.length}`,
            tokens: { input: 2, output: 2 },
          }
        },
      )
      const manager = await connectProject(socket)
      const observer = await connectProject(socket)
      return {
        manager,
        observer,
        state,
        async close() {
          await Promise.allSettled([manager.close(), observer.close()])
          await server.stop(true)
          state.close()
        },
      }
    }
    let session: Awaited<ReturnType<typeof open>> | undefined
    try {
      await mkdir(home)
      await writeFile(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            ...args,
          ],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              GIT_CONFIG_NOSYSTEM: '1',
            },
          },
        )
      git('init', '-qb', 'main')
      git('commit', '--allow-empty', '-qm', 'base')
      session = await open()
      const { workflow, execution, review } = session.manager
      for (const id of ['chip', 'other']) {
        await workflow.createDefinition({
          key: { ...flow, kind: 'step', id },
          content:
            id === 'chip'
              ? step('Original prompt')
              : step('Unchanged prompt', 'notes'),
        })
      }
      for (const kind of ['stage', 'flow'] as const) {
        const template = await workflow.getDefinitionTemplate(kind)
        await workflow.createDefinition({
          key: { ...flow, kind },
          content:
            kind === 'stage'
              ? template.replace('\n---\n', '\n  - other\n---\n')
              : template,
        })
      }
      await workflow.selectFlow(flow)
      const plan = await execution.preview({ flow })
      const { executionId } = await execution.execute({ previewId: plan.id })
      const initial = session.state
      const current = () => initial.executions.get(executionId)
      for (let i = 0; i < 2; i++) {
        await until(() => current().state.execution.status !== 'running')
        const run = current().runs.find((r) => r.status === 'waiting')
        if (!run) throw Error(JSON.stringify(current().state))
        const result = await review.getResult({ stepRunId: run.id })
        await review.approve(result.ref)
      }
      await until(() => current().state.execution.status === 'completed')
      expect(prompts).toHaveLength(2)
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      const stage = await workflow.getDefinition({ ...flow, kind: 'stage' })
      const marker = '<!-- SYSTEM PROMPT -->'
      await writeFile(
        stage.path,
        stage.content.replace(marker, `${marker}\nReview both reports.`),
      )
      expect(
        (await execution.getDefinitionUpdate(flow))?.affectedSteps,
      ).toEqual(['chip.chip', 'chip.other'])
      await writeFile(stage.path, stage.content)
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      const path = join(root, '.q3studio', 'steps', 'chip', 'STEP.md')
      await writeFile(
        path,
        step('Original prompt').replace('Produce a report', 'New description'),
      )
      expect(await execution.getDefinitionUpdate(flow)).toBeNull()
      await writeFile(path, step('Deferred prompt'))
      const deferred =
        await session.observer.execution.getDefinitionUpdate(flow)
      if (!deferred) throw Error('Missing prompt update')
      expect(deferred.affectedSteps).toEqual(['chip.chip'])
      const later = {
        flow,
        revision: deferred.revision,
        action: 'later',
      } as const
      await expect(
        session.observer.execution.resolveDefinitionUpdate(later),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      const superseded = await execution.resolveDefinitionUpdate({
        ...later,
        action: 'rerun',
      })
      if (!superseded) throw Error('Missing rerun preview before Later')
      expect(await execution.resolveDefinitionUpdate(later)).toBeNull()
      await expect(
        execution.execute({ previewId: superseded.id }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await session.close()
      session = undefined
      session = await open()
      const api = session.manager.execution
      expect(
        (await session.manager.getSnapshot()).selectedFlow?.flow.key,
      ).toMatchObject(flow)
      expect(await api.getDefinitionUpdate(flow)).toBeNull()
      const ordinary = await api.preview({ flow })
      expect(ordinary.steps).toContainEqual(
        expect.objectContaining({ stepId: 'chip.chip', action: 'run' }),
      )
      expect(session.state.executions.list(flow)).toHaveLength(1)
      await writeFile(path, step('Intermediate prompt'))
      const stale = await api.getDefinitionUpdate(flow)
      if (!stale) throw Error('Later suppressed a new revision')
      expect(stale.revision).not.toBe(deferred.revision)
      await writeFile(path, step('Final prompt'))
      for (const action of ['later', 'rerun'] as const) {
        await expect(
          api.resolveDefinitionUpdate({
            flow,
            revision: stale.revision,
            action,
          }),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          details: {
            target: {
              kind: 'definition',
              id: 'project/flow/chip',
              revision: stale.revision,
            },
            currentRevision: expect.any(String),
          },
        })
      }
      const pending = await api.getDefinitionUpdate(flow)
      if (!pending) throw Error('Missing current revision')
      expect(pending.affectedSteps).toEqual(['chip.chip'])
      const rerun = {
        flow,
        revision: pending.revision,
        action: 'rerun',
      } as const
      await expect(
        session.observer.execution.resolveDefinitionUpdate(rerun),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      const preview = await api.resolveDefinitionUpdate(rerun)
      if (!preview) throw Error('Expected an update preview')
      expect(preview.scope).toEqual({
        type: 'update',
        revision: pending.revision,
        affectedSteps: ['chip.chip'],
      })
      expect(
        preview.steps.filter((s) => s.action === 'run').map((s) => s.stepId),
      ).toEqual(['chip.chip'])
      const confirmation = { previewId: preview.id }
      await expect(
        session.observer.execution.execute(confirmation),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(session.state.executions.list(flow)).toHaveLength(1)
      expect(prompts).toHaveLength(2)
      const accepted = await api.execute(confirmation)
      expect(accepted.outcome).toBe('started')
      expect(accepted.executionId).not.toBe(executionId)
      const reopened = session.state
      await until(
        () =>
          reopened.executions.get(accepted.executionId).state.execution
            .status !== 'running',
      )
      expect(prompts).toHaveLength(3)
      expect(prompts[2]).toContain('Final prompt')
      expect(session.state.executions.list(flow)).toHaveLength(2)
    } finally {
      await session?.close()
      if (previous === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = previous
      await rm(root, { recursive: true, force: true })
    }
  },
  30000,
)
