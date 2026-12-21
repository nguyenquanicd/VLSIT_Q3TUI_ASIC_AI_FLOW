import { expect, test } from 'bun:test'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')

for (const predecessor of ['paused', 'stale'] as const) {
  linux(
    `starting new work preserves the superseded ${predecessor} run`,
    async () => {
      const project = await setup('/bin/true')
      try {
        const { c, state } = project
        const original = await project.start()
        await until(
          () =>
            state.executions.get(original).state.execution.status === 'blocked',
        )
        await c.execution.pause(original)
        if (predecessor === 'stale') {
          const { revision } = await c.settings.get('session')
          await c.settings.apply({
            layer: 'session',
            revision,
            edits: [
              { op: 'set', path: ['execution', 'max_step_loops'], value: 9 },
            ],
          })
        }
        const before = await c.execution.getState(original)
        expect(before.execution.status).toBe(predecessor)

        const preview = await c.execution.preview({ flow })
        const started = await c.execution.execute({ previewId: preview.id })
        expect(started.outcome).toBe('started')
        const prior = await c.execution.getState(original)
        expect(prior.execution.status).toBe('superseded')
        expect(prior.steps).toEqual(before.steps)
        expect(
          (await c.execution.listExecutions({ flow })).items.map(
            (item) => item.id,
          ),
        ).toEqual([started.executionId, original])
      } finally {
        await project.close()
      }
    },
  )
}

linux(
  'the confirmed mode and gate survive Pause and Resume',
  async () => {
    const project = await setup(
      '/bin/sleep 2',
      '    cwd: .\n',
      `---
schema_version: 1
version: 1.0.0
description: Check the confirmed gate.
gate: manual
tasks:
  - verify: {type: tool, tool: lint}
---
`,
    )
    try {
      const { c, state } = project
      await project.trust()
      const plan = await c.execution.preview({ flow, mode: 'unattended' })
      const started = await c.execution.execute({ previewId: plan.id })
      const id = started.executionId
      await until(() => state.tools.calls().length > 0)
      await c.execution.pause(id)
      await c.execution.preview({ flow, mode: 'manual' })
      await c.execution.resume(id)
      await until(
        () => state.executions.get(id).state.execution.status === 'waiting',
      )

      const status = await c.execution.getState(id)
      expect(status.execution.mode).toBe('unattended')
      expect(status.delegation).toEqual([
        {
          stepId: 'chip.chip',
          gate: 'unattended',
          approval: true,
          questions: true,
        },
      ])
      const stepRunId = status.steps['chip.chip']?.currentRunId
      if (!stepRunId) throw Error('Missing resumed step')
      expect((await c.review.getResult({ stepRunId })).gate).toBe('unattended')
      expect((await c.execution.preview({ flow })).steps[0]?.gate).toBe(
        'manual',
      )
    } finally {
      await project.close()
    }
  },
  20000,
)
