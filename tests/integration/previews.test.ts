import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workflow } from '../../src/server/definitions/workflow'
import { executionPreviews } from '../../src/server/engine/previews'
import { verifySelectedInputs } from '../../src/server/engine/selective-plan'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { setup, flow as testFlow, until } from './runtime-fixture'

test('manager confirmation checks the original definitions, branch, commit, settings and session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-plan-'))
  const home = join(root, 'user')
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    )
  await initializeProject(root)
  const state = ProjectState.open(root)
  try {
    const store = workflow(root, home)
    const config = settings(root, home, state)
    const source = { kind: 'project' as const }
    const flow = { source, id: 'chip' }
    const step = { kind: 'step' as const, source, id: 'lint' }
    for (const key of [
      step,
      { kind: 'stage' as const, source, id: 'verify' },
      { kind: 'flow' as const, ...flow },
    ])
      await store.createDefinition({
        key,
        content: await store.getDefinitionTemplate(key.kind),
      })
    const plans = executionPreviews(root, store, config)
    const preview = async (manager = true) =>
      (await plans.preview({ flow }, manager)).id
    const conflict = async (id: string) => {
      await expect(plans.confirm(id)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
    }
    await expect(plans.confirm(await preview())).rejects.toMatchObject({
      code: 'BLOCKED',
    })
    git('init', '-q', '-b', 'main')
    git('commit', '--allow-empty', '-qm', 'base')
    await conflict(await preview(false))
    const approved = await preview()
    const result = await plans.confirm(approved)
    expect(result.target.branch).toBe('main')
    expect(result.documents).toHaveLength(3)
    expect(result.preview.id).toBe(approved)
    await conflict(approved)
    const branch = await preview()
    git('switch', '-qc', 'second')
    await conflict(branch)
    const commit = await preview()
    git('commit', '--allow-empty', '-qm', 'second')
    await conflict(commit)
    const document = await preview()
    appendFileSync(
      (await store.getDefinition(step)).path,
      '\nUpdated instructions.\n',
    )
    await conflict(document)
    const changed = await preview()
    await config.apply({
      layer: 'session',
      revision: (await config.get('session')).revision,
      edits: [{ op: 'set', path: ['tickets', 'max_repair_rounds'], value: 11 }],
    })
    await conflict(changed)
    const session = await preview()
    state.endSession(state.session.id)
    state.startSession()
    await conflict(session)
  } finally {
    state.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 30000)

test.skipIf(process.platform !== 'linux')(
  'preview fingerprints setup and executable bytes without launching either',
  async () => {
    const t = await setup('/bin/true', '    setup_script: env.sh\n')
    try {
      const executable = join(t.root, 'check')
      const marker = join(t.root, 'ran')
      const body = `touch "${marker}"`
      writeFileSync(t.script, body)
      writeFileSync(executable, `#!/bin/sh\n${body}`, { mode: 0o755 })
      writeFileSync(
        join(t.root, '.q3studio', 'config.yaml'),
        `tools:\n  lint:\n    cmd: ${executable}\n    setup_script: env.sh\n`,
      )
      const preview = () => t.c.execution.preview({ flow: testFlow })
      for (const file of [t.script, executable]) {
        const { id } = await preview()
        appendFileSync(file, '\n# change')
        await expect(
          t.c.execution.execute({ previewId: id }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
      }
      expect(t.state.executions.latest()).toBeNull()
      const { id } = await preview()
      utimesSync(t.script, 100, 100)
      await t.c.execution.execute({ previewId: id })
      expect(existsSync(marker)).toBe(false)
    } finally {
      await t.close()
    }
  },
  30000,
)

test.skipIf(process.platform !== 'linux')(
  'selective preview rejects invalid and empty scopes, permits stale approved inputs and detects drift',
  async () => {
    const t = await setup(
      "/bin/sh -c 'printf report > report.txt'",
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Produces a report from seed.
outputs: {report: {paths: [report.txt]}}
tasks:
  - build: {type: tool, tool: lint, write: [report]}
---
`,
      true,
    )
    try {
      const definitions = workflow(t.root, join(t.root, 'user'))
      const definition = await definitions.getDefinition({
        ...testFlow,
        kind: 'flow',
      })
      writeFileSync(
        definition.path,
        definition.content.replace(
          '\n---\n',
          '\nsources: {seed: {paths: [seed.txt]}}\n---\n',
        ),
      )
      const builder = await definitions.getDefinition({
        ...testFlow,
        kind: 'step',
      })
      writeFileSync(
        builder.path,
        builder.content
          .replace('\noutputs:', '\ninputs: [seed]\noutputs:')
          .replace('tool: lint,', 'tool: lint, read: [seed],'),
      )
      const seed = join(t.root, 'seed.txt')
      writeFileSync(seed, 'first')
      t.git('add', 'seed.txt')
      t.git('commit', '-qm', 'seed')
      const preview = (...stepIds: `${string}.${string}`[]) =>
        t.c.execution.preview({
          flow: testFlow,
          scope: { type: 'selected', stepIds },
        })
      for (const stepIds of [
        ['missing.step'],
        ['chip.chip', 'chip.chip'],
      ] as const)
        await expect(preview(...stepIds)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        })
      const empty = await preview()
      expect(empty.selection?.map(({ action }) => action)).toEqual([
        'skipped',
        'skipped',
      ])
      await expect(
        t.c.execution.execute({ previewId: empty.id }),
      ).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const producer = 'chip.chip'
      const consumer = 'chip.verify'
      // Matching paths alone do not prove an approved generated artifact.
      writeFileSync(join(t.root, 'report.txt'), 'unverified report')
      t.git('add', 'report.txt')
      t.git('commit', '-qm', 'unverified artifact')
      const blocked = await preview(consumer)
      expect(blocked.steps).toEqual([])
      expect(
        blocked.selection?.find(({ stepId }) => stepId === consumer)
          ?.artifacts[0],
      ).toMatchObject({
        artifactId: 'report',
        status: 'missing',
        producer,
      })
      await expect(
        t.c.execution.execute({ previewId: blocked.id }),
      ).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await t.trust()
      const build = await preview(producer)
      const { executionId } = await t.c.execution.execute({
        previewId: build.id,
      })
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const runId = current().runs[0]?.id
      if (!runId) throw Error('Expected an executed producer.')
      await t.c.review.approve(t.state.results.get(runId).result.ref)
      expect((await preview(producer)).steps).toMatchObject([
        { stepId: producer, action: 'reuse' },
      ])
      const before = await preview(consumer)
      writeFileSync(seed, 'second')
      t.git('add', 'seed.txt')
      t.git('commit', '-qm', 'change input')
      await expect(
        t.c.execution.execute({ previewId: before.id }),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      const stale = await preview(consumer)
      expect(stale.steps).toMatchObject([{ stepId: consumer, action: 'run' }])
      expect(
        stale.selection?.find(({ stepId }) => stepId === consumer)
          ?.artifacts[0],
      ).toMatchObject({
        artifactId: 'report',
        status: 'stale',
        producer,
      })
      const result = await t.c.execution.execute({ previewId: stale.id })
      const accepted = t.state.executions.get(result.executionId)
      expect(Object.keys(accepted.state.steps)).toEqual([consumer])
      const [reader] = accepted.runs
      if (!reader) throw Error('Expected a reserved reader.')
      const checkout = { ...reader, worktree: t.root }
      expect(() =>
        verifySelectedInputs(t.state, accepted, checkout),
      ).not.toThrow()
      writeFileSync(join(t.root, 'report.txt'), 'changed bytes')
      expect(() => verifySelectedInputs(t.state, accepted, checkout)).toThrow(
        'report no longer matches the execution plan',
      )
    } finally {
      await t.close()
    }
  },
  30000,
)

test('selective preferences are editable only by the manager and are not an execution grant', async () => {
  const t = await setup('/bin/true')
  try {
    expect(await t.c.execution.getSelection(testFlow)).toBeNull()
    const empty = { flow: testFlow, stepIds: [] }
    await expect(
      t.observer.execution.saveSelection(empty),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await t.c.execution.saveSelection(empty)
    expect(await t.observer.execution.getSelection(testFlow)).toEqual(empty)
    await expect(
      t.c.execution.saveSelection({
        flow: testFlow,
        stepIds: ['missing.step'],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(await t.c.execution.getSelection(testFlow)).toEqual(empty)
    expect(t.state.executions.latest()).toBeNull()
  } finally {
    await t.close()
  }
}, 30000)

test.skipIf(process.platform !== 'linux')(
  'selective Force accepts a modifier’s current approved version but rejects unapproved edits',
  async () => {
    const figure = 'report.txt'
    const t = await setup(
      `/bin/sh -c 'printf %s "$1" > ${figure}' tool {text}`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {report: {paths: [${figure}]}}
tasks:
  - build:
      type: tool
      tool: lint
      write: [report]
      with: {text: original}
---
`,
      `---
schema_version: 1
version: "1.0.0"
description: Modifier
modifies: [report]
tasks:
  - change:
      type: tool
      tool: lint
      write: [report]
      with: {text: modified}
---
`,
    )
    try {
      const generate = 'chip.chip'
      const modify = 'verify.verify'
      const preview = (stepId: `${string}.${string}`) =>
        t.c.execution.preview({
          flow: testFlow,
          scope: { type: 'selected', stepIds: [stepId] },
          force: true,
        })
      await t.trust()
      for (const step of [generate, modify] as const) {
        const plan = await preview(step)
        expect(plan.steps).toMatchObject([{ stepId: step, action: 'run' }])
        const { executionId } = await t.c.execution.execute({
          previewId: plan.id,
        })
        const current = () => t.state.executions.get(executionId)
        await until(() => current().state.steps[step]?.status === 'waiting')
        const [run] = current().runs
        if (!run) throw Error('Missing tool run.')
        await t.c.review.approve(t.state.results.get(run.id).result.ref)
      }
      expect(t.git('show', `HEAD:${figure}`).toString()).toBe('modified')
      const forced = await preview(modify)
      expect(forced.steps).toMatchObject([{ stepId: modify, action: 'run' }])
      expect(forced.selection?.[1]?.artifacts[0]).toMatchObject({
        direction: 'input',
        status: 'available',
        producer: modify,
      })
      writeFileSync(join(t.root, figure), 'unapproved')
      t.git('add', figure)
      t.git('commit', '-qm', 'edited outside approved producer result')
      expect((await preview(modify)).selection?.[1]).toMatchObject({
        action: 'blocked',
        artifacts: [
          { direction: 'input', status: 'missing' },
          { direction: 'output', status: 'missing' },
        ],
      })
      await expect(
        t.c.execution.execute({ previewId: forced.id }),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
      })
    } finally {
      await t.close()
    }
  },
  30000,
)

for (const invalidate of [true, false]) {
  test.skipIf(process.platform !== 'linux')(
    `selective downstream freshness follows newly usable optional inputs (invalidate: ${invalidate})`,
    async () => {
      const t = await setup(
        "/bin/sh -c 'printf report > report.txt'",
        '    cwd: .\n',
        `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {report: {paths: [report.txt]}}
tasks:
  - build: {type: tool, tool: lint, write: [report]}
---
`,
        true,
      )
      try {
        await t.c.workflow.createDefinition({
          key: { ...testFlow, kind: 'step', id: 'draft' },
          content: `---
schema_version: 1
version: "1.0.0"
description: Optional draft producer
outputs: {draft: {paths: [draft.txt]}}
tasks:
  - draft: {type: tool, tool: lint, write: [draft]}
---
`,
        })
        const stage = await t.c.workflow.getDefinition({
          ...testFlow,
          kind: 'stage',
        })
        writeFileSync(
          stage.path,
          stage.content.replace('steps:\n', 'steps:\n  - draft\n'),
        )
        const flow = await t.c.workflow.getDefinition({
          ...testFlow,
          kind: 'flow',
        })
        writeFileSync(
          flow.path,
          flow.content.replace(
            '\n---\n',
            '\nsources: {seed: {paths: [seed.txt]}}\n---\n',
          ),
        )
        const builder = await t.c.workflow.getDefinition({
          ...testFlow,
          kind: 'step',
        })
        writeFileSync(
          builder.path,
          builder.content.replace(
            'outputs:',
            `inputs: [{seed: {required: false, invalidate_on_change: ${invalidate}}}, {draft: {required: false}}]\noutputs:`,
          ),
        )
        const producer = 'chip.chip'
        const consumer = 'chip.verify'
        const preview = (id: `${string}.${string}`) =>
          t.c.execution.preview({
            flow: testFlow,
            scope: { type: 'selected', stepIds: [id] },
          })
        await t.trust()
        const plan = await preview(producer)
        const { executionId } = await t.c.execution.execute({
          previewId: plan.id,
        })
        const current = () => t.state.executions.get(executionId)
        await until(() => current().state.steps[producer]?.status === 'waiting')
        const [run] = current().runs
        if (!run) throw Error('Expected approved producer evidence.')
        const stored = t.state.results.get(run.id)
        expect(stored.inputs).not.toHaveProperty('seed')
        expect(stored.inputs).not.toHaveProperty('draft')
        await t.c.review.approve(stored.result.ref)

        const downstream = async () => {
          const plan = await preview(consumer)
          expect(plan.steps).toMatchObject([
            { stepId: consumer, action: 'run' },
          ])
          return plan.selection?.find(({ stepId }) => stepId === consumer)
            ?.artifacts[0]?.status
        }
        expect(await downstream()).toBe('available')
        writeFileSync(join(t.root, 'draft.txt'), 'unapproved')
        t.git('add', 'draft.txt')
        t.git('commit', '-qm', 'unapproved draft appears')
        expect(await downstream()).toBe('available')
        expect((await preview(producer)).steps[0]?.action).toBe('reuse')

        writeFileSync(join(t.root, 'seed.txt'), 'usable supplied input')
        t.git('add', 'seed.txt')
        t.git('commit', '-qm', 'optional supplied input becomes available')
        expect(await downstream()).toBe(invalidate ? 'stale' : 'available')
        expect((await preview(producer)).steps[0]?.action).toBe(
          invalidate ? 'run' : 'reuse',
        )
      } finally {
        await t.close()
      }
    },
    30000,
  )
}

for (const invalidate of [true, false]) {
  test.skipIf(process.platform !== 'linux')(
    `selective optional evidence becoming ineligible at identical bytes (invalidate: ${invalidate})`,
    async () => {
      const t = await setup(
        `/bin/sh -c 'if [ "$#" -eq 3 ]; then cat "$3" > "$1"; else printf %s "$2" > "$1"; fi' fixture {out} {content} {source}`,
        '    cwd: .\n',
        `---
schema_version: 1
version: "1.0.0"
description: Draft producer
outputs: {draft: {paths: [draft.txt]}}
tasks:
  - build:
      type: tool
      tool: lint
      write: [draft]
      with: {out: {artifact: draft}, content: verified, source: []}
---
`,
        `---
schema_version: 1
version: "1.0.0"
description: Report producer
inputs: [{draft: {required: false, invalidate_on_change: ${invalidate}}}]
outputs: {report: {paths: [report.txt]}}
tasks:
  - build:
      type: tool
      tool: lint
      read: [draft]
      write: [report]
      with: {out: {artifact: report}, content: fallback, source: {artifact: draft}}
---
`,
      )
      try {
        const readerKey = { ...testFlow, id: 'reader' }
        await t.c.workflow.createDefinition({
          key: { ...readerKey, kind: 'step' },
          content: `---
schema_version: 1
version: "1.0.0"
description: Report reader
inputs: [report]
tasks:
  - lint: {type: tool, tool: lint, read: [report]}
---
`,
        })
        await t.c.workflow.createDefinition({
          key: { ...readerKey, kind: 'stage' },
          content: `---
schema_version: 1
version: "1.0.0"
description: Read the report
steps: [reader]
---
`,
        })
        const flow = await t.c.workflow.getDefinition({
          ...testFlow,
          kind: 'flow',
        })
        writeFileSync(
          flow.path,
          flow.content.replace('\n---\n', '\n  - reader\n---\n'),
        )
        const draft = 'chip.chip'
        const report = 'verify.verify'
        const reader = 'reader.reader'
        const preview = (id: `${string}.${string}`) =>
          t.c.execution.preview({
            flow: testFlow,
            scope: { type: 'selected', stepIds: [id] },
          })
        const publish = async (id: typeof draft | typeof report) => {
          const plan = await preview(id)
          const { executionId } = await t.c.execution.execute({
            previewId: plan.id,
          })
          const current = () => t.state.executions.get(executionId)
          await until(() => current().state.execution.status !== 'running')
          expect(current().state.steps[id]?.status).toBe('waiting')
          const [run] = current().runs
          if (!run) throw Error('Expected reserved producer.')
          const stored = t.state.results.get(run.id)
          if (id === report) expect(stored.inputs).toHaveProperty('draft')
          await t.c.review.approve(stored.result.ref)
        }
        await t.trust()
        await publish(draft)
        await publish(report)
        const check = async (
          draftStatus: string,
          reuse: string,
          reportStatus: string,
        ) => {
          const reportOnly = await preview(report)
          expect(reportOnly.steps).toMatchObject([
            { stepId: report, action: reuse },
          ])
          expect(reportOnly.selection?.[1]?.artifacts[0]).toMatchObject({
            artifactId: 'draft',
            status: draftStatus,
          })
          const readerOnly = await preview(reader)
          expect(readerOnly.steps).toMatchObject([
            { stepId: reader, action: 'run' },
          ])
          expect(readerOnly.selection?.[2]?.artifacts[0]).toMatchObject({
            artifactId: 'report',
            status: reportStatus,
          })
        }
        expect(t.git('show', 'HEAD:report.txt').toString()).toBe('verified')
        await check('available', 'reuse', 'available')

        const definition = await t.c.workflow.getDefinition({
          ...testFlow,
          kind: 'step',
        })
        writeFileSync(
          definition.path,
          definition.content.replace(
            '\n---\n',
            '\npass: [{kind: exists, artifact: draft}]\n---\n',
          ),
        )
        expect(t.git('show', 'HEAD:draft.txt').toString()).toBe('verified')
        await check(
          'missing',
          invalidate ? 'run' : 'reuse',
          invalidate ? 'stale' : 'available',
        )
        writeFileSync(definition.path, definition.content)
        await check('available', 'reuse', 'available')

        writeFileSync(
          definition.path,
          definition.content.replace('content: verified', 'content: revised'),
        )
        await t.trust()
        await publish(draft)
        expect(t.git('show', 'HEAD:draft.txt').toString()).toBe('revised')
        await check(
          'available',
          invalidate ? 'run' : 'reuse',
          invalidate ? 'stale' : 'available',
        )
      } finally {
        await t.close()
      }
    },
    30000,
  )
}
