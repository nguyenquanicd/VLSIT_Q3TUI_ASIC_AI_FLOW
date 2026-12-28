import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BranchReturnPolicy } from '../../src/api/settings'
import { connectProject } from '../../src/api/transport/project-client'
import type { StepInstanceId } from '../../src/api/workflow'
import { workflow } from '../../src/server/definitions/workflow'
import { branchGraph } from '../../src/server/engine/branch-routing'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { discoverProject } from '../../src/server/workspace/project'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const draft = 'chip.chip'
const check = 'chip.verify'
const bypassed = 'chip.tail'
const side = 'side.tail'
const header =
  '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Branch fixture\n'

async function fixture({
  limit = 5,
  policy = 'keep_running',
  after = false,
  terminal = '$end',
  count = 2,
  forward = false,
  contractLane = false,
  selected,
  runningSide = false,
  parallel = false,
  feedback = true,
  pairFeedback = false,
  differentDraft = false,
  stableBridge = false,
  independentJoin = false,
  bypassHop,
  throughTarget = false,
  topology,
}: {
  limit?: number
  policy?: BranchReturnPolicy
  after?: boolean
  terminal?: '$end' | '$fail'
  count?: number
  forward?: boolean
  contractLane?: boolean
  selected?: StepInstanceId[]
  runningSide?: boolean
  parallel?: boolean
  feedback?: boolean
  pairFeedback?: boolean
  differentDraft?: boolean
  stableBridge?: boolean
  independentJoin?: boolean
  bypassHop?: 'explicit' | 'implicit'
  throughTarget?: boolean
  topology?: 'rooted' | 'indirect' | 'reentry' | 'reexit' | 'chain'
} = {}) {
  const readsFeedback =
    !forward && feedback && topology !== 'reentry' && topology !== 'reexit'
  const feedbackId = topology === 'indirect' ? 'indirect' : 'feedback'
  const checkedArtifact = topology === 'chain' ? 'indirect' : 'draft'
  const draftInput = differentDraft
    ? '[{draft: {invalidate_on_change: false}}]'
    : `[${checkedArtifact}]`
  const t = await setup(
    '/bin/sh run.sh {mode} {input}',
    `    cwd: .\nexecution:\n  max_parallel_worktrees: 3\n  max_flow_loops: ${limit}\n  branch_return_policy: ${policy}\n`,
    `${header}gate: manual
${readsFeedback ? `inputs: [{${feedbackId}: {required: false}}${pairFeedback ? ', {second: {required: false}}' : ''}]\n` : ''}\
outputs: {draft: {paths: [draft.json]}}
tasks:
  - draft:
      type: tool
      tool: lint
${readsFeedback ? `      read: [${feedbackId}${pairFeedback ? ', second' : ''}]\n` : ''}\
      write: [draft]
      with: {mode: draft, input: ${readsFeedback ? `{artifact: ${feedbackId}}` : '[]'}}
---
`,
    `${header}tasks:\n  - idle: {type: tool, tool: lint}\n---\n`,
  )
  try {
    const definitions = workflow(t.root, join(t.root, 'user'))
    await definitions.createDefinition({
      key: { ...flow, kind: 'step', id: 'tail' },
      content: `${header}gate: manual
tasks:
  - idle: {type: tool, tool: lint, with: {mode: ${runningSide ? 'linger' : 'idle'}, input: []}}
---
`,
    })
    if (pairFeedback || differentDraft)
      await definitions.createDefinition({
        key: { ...flow, kind: 'step', id: 'parallel' },
        content: `${header}gate: manual
inputs: ${draftInput}
${pairFeedback ? 'outputs: {second: {paths: [second.json]}}\n' : ''}\
tasks:
  - check:
      type: tool
      tool: lint
      read: [${checkedArtifact}]
${pairFeedback ? '      write: [second]\n' : ''}\
      with: {mode: ${pairFeedback ? 'second' : 'read'}, input: {artifact: ${checkedArtifact}}}
---
`,
      })
    if (differentDraft)
      await definitions.createDefinition({
        key: { ...flow, kind: 'stage', id: 'barrier' },
        content: `${header}steps: [tail]\n---\n`,
      })
    if (
      topology === 'indirect' ||
      topology === 'reentry' ||
      topology === 'chain'
    )
      await definitions.createDefinition({
        key: { ...flow, kind: 'step', id: 'bridge' },
        content: `${header}gate: manual
inputs: ${throughTarget ? '[{feedback: {required: false}}]' : '[draft]'}
outputs: {indirect: {paths: [bridge.json]}}
tasks:
  - bridge:
      type: tool
      tool: lint
      read: [${throughTarget ? 'feedback' : 'draft'}]
      write: [indirect]
      with: {mode: ${throughTarget ? 'visit-bridge' : stableBridge ? 'bridge-stable' : 'bridge'}, input: {artifact: ${throughTarget ? 'feedback' : 'draft'}}}
---
`,
      })
    await definitions.createDefinition({
      key: { ...flow, kind: 'stage', id: 'side' },
      content: parallel
        ? `${header}steps:\n  - ${pairFeedback || differentDraft ? 'parallel: {as: tail, next: chip.chip}' : 'tail: {next: chip.chip}'}\n---\n`
        : independentJoin
          ? `${header}steps:\n  - tail: {next: ${bypassHop ? 'out.entry' : 'chip.verify'}}\n---\n`
          : `${header}steps: [tail]\n---\n`,
    })
    if (bypassHop)
      await definitions.createDefinition({
        key: { ...flow, kind: 'stage', id: 'out' },
        content:
          bypassHop === 'implicit'
            ? `${header}steps:
  - tail: {as: entry}
  - tail: {as: exit, next: chip.verify}
---
`
            : `${header}steps:\n  - tail: {as: entry, next: ${throughTarget ? 'chip.bridge' : 'chip.verify'}}\n---\n`,
      })
    const write = async (
      kind: 'step' | 'stage' | 'flow',
      id: string,
      body: string,
    ) => {
      const document = await t.c.workflow.getDefinition({ ...flow, kind, id })
      writeFileSync(document.path, `${header}${body}---\n`)
    }
    await write(
      'step',
      'verify',
      topology === 'reexit'
        ? `gate: manual
tasks:
  - idle: {type: tool, tool: lint, with: {mode: idle, input: []}}
`
        : `gate: manual
inputs: ${topology === 'reentry' ? '[{indirect: {required: false}}]' : draftInput}
outputs: {feedback: {paths: [feedback.json]}}
tasks:
  - check:
      type: tool
      tool: lint
      read: [${topology === 'reentry' ? 'indirect' : checkedArtifact}]
      write: [feedback]
      with: {mode: ${topology === 'reentry' && !throughTarget ? 'visit' : 'check'}, input: {artifact: ${topology === 'reentry' ? 'indirect' : checkedArtifact}}}
`,
    )
    await write(
      'stage',
      'chip',
      topology === 'rooted'
        ? `steps:\n  - chip: {as: spec, next: dv.lint}\n`
        : topology === 'reexit'
          ? `steps:
${
  bypassHop
    ? `  - chip:
      next:
        - when: outputs.draft.count == 0
          step: chip.tail
        - otherwise: out.entry`
    : '  - chip: {next: verify}'
}
  - tail:
      next:
        - when: invocation.exit_code != 0
          step: verify
        - otherwise: $end
  - verify: {next: chip.tail}
`
          : topology === 'reentry'
            ? `steps:
  - chip:
      next:
        - when: outputs.draft.count == 0
          step: bridge
        - otherwise: ${bypassHop ? 'out.entry' : 'verify'}
  - ${independentJoin ? 'bridge: {next: $end}' : 'bridge'}
  - verify:
      next:
        - when: outputs.feedback.count < 2
          step: bridge
        - otherwise: $end
  - tail
`
            : contractLane
              ? `steps:
  - chip:
      next:
        - when: outputs.draft.count == 1
          step: verify
        - otherwise: chip.alt
  - tail: {as: alt, next: $end}
  - verify
  - tail
  - tail: {as: hold}
  - tail: {as: join}
`
              : forward
                ? `steps:
  - chip:
      next:
        - when: outputs.draft.count == 1
          step: verify
        - otherwise: chip.tail
  - verify: {next: join}
  - tail: {next: join}
  - tail: {as: join}
`
                : `steps:
  - chip${topology === 'indirect' || topology === 'chain' ? '\n  - bridge' : ''}
  - verify:
      next:
        - when: outputs.feedback.count < ${count}
          step: chip
          reason: Iterate with feedback.
        - otherwise: ${terminal}
  - tail
`,
    )
    if (topology === 'rooted') {
      await definitions.createDefinition({
        key: { ...flow, kind: 'stage', id: 'start' },
        content: `${header}steps:\n  - tail: {next: rtl.spec}\n---\n`,
      })
      await write(
        'stage',
        'side',
        `steps:
  - verify:
      as: lint
      next:
        - when: outputs.feedback.count < ${count}
          step: rtl.spec
        - otherwise: $end
`,
      )
    }
    await write(
      'flow',
      'chip',
      bypassHop
        ? `stages: [chip, out${independentJoin ? ', side' : ''}]\n`
        : topology === 'rooted'
          ? 'stages:\n  - start\n  - chip: {as: rtl}\n  - side: {as: dv}\n'
          : after || parallel
            ? `stages:\n  - chip\n${differentDraft ? '  - barrier\n' : ''}  - side:\n      overrides:\n        tail: {run_after: [chip.chip${differentDraft ? ', barrier.tail' : ''}]}\n`
            : 'stages: [chip, side]\n',
    )
    writeFileSync(
      join(t.root, 'run.sh'),
      `set -eu
case "$1" in
  draft)
    ${differentDraft ? '[ ! -f draft.json ] || exit 0' : ':'}
    number=0
    if [ "$#" -eq 2 ]; then
      number=$(sed 's/[^0-9]//g' "$2")
    fi
    printf '{"count":%s}\\n' "$((number + 1))" > draft.json
    ;;
  check) cp "$2" feedback.json ;;
  second) cp "$2" second.json ;;
  read) cat "$2" ;;
  visit)
    if [ "$#" -eq 2 ]; then
      printf '{"count":2}\\n' > feedback.json
    else
      printf '{"count":1}\\n' > feedback.json
    fi
    ;;
  bridge) cp "$2" bridge.json ;;
  bridge-stable) printf '{"count":1}\\n' > bridge.json ;;
  visit-bridge)
    value=1
    if [ "$#" -eq 2 ]; then value=2; fi
    printf '{"count":%s}\\n' "$value" > bridge.json
    ;;
  idle) : ;;
  linger) printf 'working\\n'; sleep 15 ;;
  *) exit 8 ;;
esac
`,
    )
    t.git('add', 'run.sh')
    t.git('commit', '-qm', 'fixture tool')
    await t.trust()
    const preview = await t.c.execution.preview({
      flow,
      ...(selected ? { scope: { type: 'selected', stepIds: selected } } : {}),
    })
    let id = ''
    if (selected?.[0] === bypassed) {
      expect(preview.blockers).toEqual([
        expect.objectContaining({ code: 'BRANCH_CONTROLLER_REQUIRED' }),
      ])
      await expect(
        t.c.execution.execute({ previewId: preview.id }),
      ).rejects.toBeDefined()
    } else {
      expect(preview.blockers).toEqual([])
      const started = await t.c.execution.execute({ previewId: preview.id })
      id = started.executionId
    }
    const record = () => t.state.executions.get(id)
    if (id) {
      await until(() =>
        Object.values(record().trustBlocks ?? {}).some(
          ({ source }) => source === 'worktree-script:run.sh',
        ),
      )
      await t.trust()
    }
    async function review(stepId: StepInstanceId, previous?: string) {
      await until(() => {
        const step = record().state.steps[stepId]
        if (step?.status === 'failed' || step?.status === 'blocked')
          throw Error(`${stepId} ${step.status}: ${step.reason}`)
        return step?.status === 'waiting' && step.currentRunId !== previous
      })
      const { runs, state } = record()
      const run = runs.find(
        ({ id }) => id === state.steps[stepId]?.currentRunId,
      )
      if (!run) throw Error(`Missing ${stepId} run.`)
      return { run, ...t.state.results.get(run.id) }
    }
    const approve = (reviewed: Awaited<ReturnType<typeof review>>) =>
      t.c.review.approve(reviewed.result.ref)
    async function question(kind: 'limit' | 'policy') {
      const tickets = () =>
        t.state.tickets
          .all(flow)
          .filter(
            ({ ticket }) =>
              ticket.evidence[0]?.kind === `branch_return_${kind}`,
          )
      await until(() =>
        tickets().some(({ ticket }) => ticket.status === 'open'),
      )
      const q = tickets().find(({ ticket }) => ticket.status === 'open')
        ?.questions[0]
      if (!q) throw Error(`Missing ${kind} question.`)
      return {
        q,
        reply: (content: string) =>
          t.c.tickets.submitAnswer({
            questions: [
              {
                questionId: q.id,
                workId: q.context.workId,
                revision: q.context.revision,
              },
            ],
            content,
          }),
        tickets,
      }
    }
    return { ...t, id, record, review, approve, question }
  } catch (error) {
    await t.close()
    throw error
  }
}

async function afterReopen(
  t: Awaited<ReturnType<typeof fixture>>,
  run: (client: Awaited<ReturnType<typeof connectProject>>) => Promise<void>,
) {
  await t.c.execution.pause(t.id)
  await t.c.close()
  await t.observer.close()
  const state = ProjectState.open(t.root)
  const socket = join(t.root, 'refresh.sock')
  const server = serveProject(
    socket,
    await discoverProject(t.root),
    state,
    () => {},
  )
  try {
    const client = await connectProject(socket)
    try {
      await client.execution.resume(t.id)
      await run(client)
    } finally {
      await client.close()
    }
  } finally {
    await server.stop(true)
    state.close()
  }
}

for (const bypassHop of ['explicit', 'implicit'] as const) {
  linux(
    `reentry retires a cross-stage bypass with ${bypassHop} intermediates`,
    async () => {
      const t = await fixture({ topology: 'reexit', bypassHop })
      try {
        await t.approve(await t.review(draft))
        await t.approve(await t.review('out.entry'))
        if (bypassHop === 'implicit')
          await t.approve(await t.review('out.exit'))
        await t.approve(await t.review(check))
        const returned = await t.review(bypassed)
        expect(returned.result.branch?.target).toBe('$end')
        expect(t.record().state.steps[check]?.currentRunId).toBeNull()
        await afterReopen(t, async (client) => {
          await client.review.approve(returned.result.ref)
        })
        expect(t.record().state.execution.status).toBe('completed')
        const expected: StepInstanceId[] = [draft, 'out.entry']
        if (bypassHop === 'implicit') expected.push('out.exit')
        expected.push(check, bypassed)
        expect(
          t
            .record()
            .runs.map(({ stepId }) => stepId)
            .reverse(),
        ).toEqual(expected)
        expect(t.record().branchLoops).toEqual({
          [JSON.stringify([check, bypassed])]: 1,
        })
        expect(t.state.tickets.all(flow)).toEqual([])
      } finally {
        await t.close()
      }
    },
    20_000,
  )
}

linux(
  'a cross-stage ingress already passing through the return target is not retired',
  async () => {
    const t = await fixture({
      topology: 'reentry',
      bypassHop: 'explicit',
      throughTarget: true,
    })
    try {
      const initial = await t.review(draft)
      await t.approve(initial)
      const ingress = await t.review('out.entry')
      await t.approve(ingress)
      const entered = await t.review('chip.bridge')
      await t.approve(entered)
      const first = await t.review(check)
      expect(first.result.branch).toMatchObject({
        target: 'chip.bridge',
        returning: true,
      })
      await t.approve(first)
      const returned = await t.review('chip.bridge', entered.run.id)
      expect(t.record().branchBypasses?.[initial.run.id]).toBeUndefined()
      expect(t.record().branchBypasses?.[ingress.run.id]).toBeUndefined()
      await t.approve(returned)
      const last = await t.review(check, first.run.id)
      expect(last.result.branch?.target).toBe('$end')
      await t.approve(last)
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, 'chip.bridge'])]: 1,
      })
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'retiring a cross-stage bypass does not retire its shared intermediate',
  async () => {
    const t = await fixture({
      topology: 'reentry',
      bypassHop: 'explicit',
      independentJoin: true,
    })
    try {
      const independent = await t.review(side)
      await t.approve(await t.review(draft))
      const shared = await t.review('out.entry')
      await t.approve(shared)
      const first = await t.review(check)
      await t.approve(first)
      const returned = await t.review('chip.bridge')
      expect(returned.result.branch?.target).toBe('$end')
      await t.approve(returned)
      expect(t.record().state.steps[check]?.status).toBe('pending')
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      await t.approve(independent)
      const joined = await t.review(check, first.run.id)
      expect(joined.result.branch?.target).toBe('$end')
      expect(t.record().state.steps['out.entry']?.currentRunId).toBe(
        shared.run.id,
      )
      await t.approve(joined)
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.state.tickets.all(flow)).toEqual([])
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'a return to a bypassed step can end the new traversal without replaying the old successor',
  async () => {
    const t = await fixture({ topology: 'reexit' })
    try {
      const independent = await t.review(side)
      await t.approve(await t.review(draft))
      const initial = await t.review(check)
      await t.approve(initial)
      const reentered = await t.review(bypassed)
      expect(reentered.result.branch?.target).toBe('$end')
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      await afterReopen(t, async (client) => {
        await client.review.approve(reentered.result.ref)
        await client.review.approve(independent.result.ref)
      })
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().state.steps[check]?.status).toBe('skipped')
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, bypassed])]: 1,
      })
      expect(
        t
          .record()
          .runs.filter(({ stepId }) => stepId !== side)
          .map(({ stepId }) => stepId)
          .reverse(),
      ).toEqual([draft, check, bypassed])
    } finally {
      await t.close()
    }
  },
  20_000,
)

for (const stableBridge of [false, true]) {
  linux(
    `late checking waits for intermediate publication (${stableBridge ? 'unchanged' : 'changed'} compiled revision)`,
    async () => {
      const t = await fixture({
        topology: 'chain',
        stableBridge,
        parallel: true,
        pairFeedback: true,
        policy: 'keep_running',
      })
      try {
        const first = await t.review(draft)
        await t.approve(first)
        const compiled = await t.review('chip.bridge')
        await t.approve(compiled)
        const early = await t.review(check)
        const late = await t.review(side)
        expect(late.inputs.indirect).toBe(compiled.result.outputs[0]?.revision)
        expect(late.inputs).not.toHaveProperty('draft')
        await t.approve(early)
        const replacement = await t.review(draft, first.run.id)
        await t.approve(late)
        expect(t.record().branchPending?.[late.run.id]?.source).toEqual(
          late.result.ref,
        )
        await afterReopen(t, async (client) => {
          await client.review.approve(replacement.result.ref)
          expect(t.record().branchLoops).toEqual({
            [JSON.stringify([check, draft])]: 1,
          })
          expect(t.record().state.steps[draft]?.currentRunId).toBe(
            replacement.run.id,
          )
          const compiledAgain = await t.review('chip.bridge', compiled.run.id)
          await client.review.approve(compiledAgain.result.ref)
          if (stableBridge) {
            expect(compiledAgain.result.outputs[0]?.revision).toBe(
              late.inputs.indirect,
            )
          } else {
            expect(compiledAgain.result.outputs[0]?.revision).not.toBe(
              late.inputs.indirect,
            )
          }
          let accepted = late
          if (!stableBridge) {
            expect(t.record().branchLoops).toEqual({
              [JSON.stringify([check, draft])]: 1,
            })
            accepted = await t.review(side, late.run.id)
            expect(accepted.inputs.indirect).toBe(
              compiledAgain.result.outputs[0]?.revision,
            )
            await client.review.approve(accepted.result.ref)
          }
          const final = await t.review(draft, replacement.run.id)
          expect(final.inputs.second).toBe(accepted.result.outputs[0]?.revision)
          expect(t.record().branchLoops).toEqual({
            [JSON.stringify([check, draft])]: 1,
            [JSON.stringify([side, draft])]: 1,
          })
        })
      } finally {
        await t.close()
      }
    },
    25_000,
  )
}

linux(
  'an independent accepted route can still reach a join bypassed by the old traversal',
  async () => {
    const t = await fixture({ topology: 'reentry', independentJoin: true })
    try {
      const independent = await t.review(side)
      await t.approve(await t.review(draft))
      const first = await t.review(check)
      await t.approve(first)
      const entered = await t.review('chip.bridge')
      expect(entered.result.branch?.target).toBe('$end')
      await t.approve(entered)
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      expect(t.record().state.steps[check]?.status).toBe('pending')
      await t.approve(independent)
      const joined = await t.review(check, first.run.id)
      expect(joined.result.branch?.target).toBe('$end')
      await t.approve(joined)
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, 'chip.bridge'])]: 1,
      })
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'an authorized return reenters a skipped lane, then exits without replaying it',
  async () => {
    const t = await fixture({ topology: 'reentry' })
    try {
      await t.approve(await t.review(draft))
      const first = await t.review(check)
      expect(first.result.branch).toMatchObject({
        target: 'chip.bridge',
        returning: true,
      })
      expect(t.record().state.steps['chip.bridge']?.status).toBe('skipped')
      expect(first.inputs).not.toHaveProperty('indirect')
      await t.approve(first)
      expect(t.record().state.steps['chip.bridge']?.status).not.toBe('skipped')
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      const reentered = await t.review('chip.bridge')
      expect(t.record().branchQueued?.['chip.bridge']).toBeUndefined()
      await afterReopen(t, async (client) => {
        await client.review.approve(reentered.result.ref)
        const last = await t.review(check, first.run.id)
        expect(last.inputs.indirect).toBe(reentered.result.outputs[0]?.revision)
        expect(last.result.branch?.target).toBe('$end')
        await client.review.approve(last.result.ref)
        await client.review.approve((await t.review(side)).result.ref)
      })
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().state.steps[bypassed]?.status).toBe('skipped')
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, 'chip.bridge'])]: 1,
      })
      expect(
        t.record().runs.filter(({ stepId }) => stepId === 'chip.bridge'),
      ).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'a late returning report is refreshed on the published replacement after reopen',
  async () => {
    const t = await fixture({
      parallel: true,
      pairFeedback: true,
      policy: 'keep_running',
    })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const early = await t.review(check)
      const late = await t.review(side)
      await t.approve(early)
      const receiving = await t.review(draft, first.run.id)
      expect(receiving.run.feedback).toEqual(['feedback'])
      await t.approve(late)
      const merge = t.state.tickets
        .all(flow)
        .find(({ ticket }) => ticket.evidence[0]?.kind === 'merge_decision')
        ?.questions.at(-1)
      if (merge)
        await t.c.tickets.submitAnswer({
          questions: [
            {
              questionId: merge.id,
              workId: merge.context.workId,
              revision: merge.context.revision,
            },
          ],
          content: 'Merge current',
        })
      expect(t.record().branchPending?.[late.run.id]?.source).toEqual(
        late.result.ref,
      )
      await afterReopen(t, async (client) => {
        await client.review.approve(receiving.result.ref)
        expect(t.record().branchLoops).toEqual({
          [JSON.stringify([check, draft])]: 1,
        })
        expect(t.record().state.steps[draft]?.currentRunId).toBe(
          receiving.run.id,
        )
        const refreshed = await t.review(side, late.run.id)
        expect(refreshed.inputs.draft).toBe(
          receiving.result.outputs[0]?.revision,
        )
        expect(refreshed.inputs.draft).not.toBe(late.inputs.draft)
        expect(t.record().branchPending?.[late.run.id]).toBeUndefined()
        await client.review.approve(refreshed.result.ref)
        const next = await t.review(draft, receiving.run.id)
        expect(next.inputs.second).toBe(refreshed.result.outputs[0]?.revision)
        expect(next.inputs.second).not.toBe(late.result.outputs[0]?.revision)
        expect(t.record().branchLoops).toEqual({
          [JSON.stringify([check, draft])]: 1,
          [JSON.stringify([side, draft])]: 1,
        })
      })
    } finally {
      await t.close()
    }
  },
  25_000,
)

linux(
  'authorized reports checking the same draft combine in one receiving run',
  async () => {
    const t = await fixture({
      parallel: true,
      pairFeedback: true,
      policy: 'wait',
    })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const left = await t.review(check)
      const right = await t.review(side)
      expect(left.inputs.draft).toBe(right.inputs.draft)
      expect(left.result.branch?.feedback).toEqual(['feedback'])
      expect(right.result.branch?.feedback).toEqual(['second'])
      await t.approve(left)
      expect(t.record().state.steps[draft]?.currentRunId).toBe(first.run.id)
      await t.approve(right)
      const receiving = await t.review(draft, first.run.id)
      expect(receiving.run.feedback?.toSorted()).toEqual(['feedback', 'second'])
      expect(receiving.inputs).toMatchObject({
        feedback: left.result.outputs[0]?.revision,
        second: right.result.outputs[0]?.revision,
      })
      expect(
        t.record().runs.filter(({ stepId }) => stepId === draft),
      ).toHaveLength(2)
      expect(Object.values(t.record().branchLoops ?? {})).toEqual([1, 1])
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'reports with no feedback cannot combine when they checked different draft revisions',
  async () => {
    const t = await fixture({
      parallel: true,
      policy: 'wait',
      feedback: false,
      differentDraft: true,
    })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const left = await t.review(check)
      writeFileSync(join(t.root, 'draft.json'), '{"count":9}\n')
      t.git('add', 'draft.json')
      t.git('commit', '-qm', 'publish a distinct draft')
      await t.approve(await t.review('barrier.tail'))
      const right = await t.review(side)
      expect(right.inputs.draft).toBeDefined()
      expect(left.inputs.draft).not.toBe(right.inputs.draft)
      expect(left.result.branch?.feedback).toBeUndefined()
      expect(right.result.branch?.feedback).toBeUndefined()
      await t.approve(left)
      await t.approve(right)
      const receiving = await t.review(draft, first.run.id)
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, draft])]: 1,
      })
      expect(t.record().branchPending?.[right.run.id]?.source).toEqual(
        right.result.ref,
      )
      await t.approve(receiving)
      const second = await t.review(draft, receiving.run.id)
      expect(second.run.feedback).toBeUndefined()
      expect(Object.values(t.record().branchLoops ?? {})).toEqual([1, 1])
    } finally {
      await t.close()
    }
  },
  20_000,
)

for (const firstSource of [check, side] as const) {
  linux(
    `parallel returning approvals both account for their edge (${firstSource} first)`,
    async () => {
      const t = await fixture({
        parallel: true,
        policy: 'wait',
        count: 99,
        limit: 1,
        feedback: false,
      })
      try {
        const pair = async (previous?: string) => {
          const next = await t.review(draft, previous)
          await t.approve(next)
          const a = await t.review(firstSource)
          const b = await t.review(firstSource === check ? side : check)
          expect(a.run.branch).toMatchObject({ returning: true, target: draft })
          expect(b.run.branch).toMatchObject({ returning: true, target: draft })
          await t.approve(a)
          expect(t.record().state.steps[draft]?.currentRunId).toBe(next.run.id)
          await t.approve(b)
          return next
        }
        const initial = await pair()
        const returned = await t.review(draft, initial.run.id)
        const counts = t.record().branchLoops
        expect(counts).toEqual({
          [JSON.stringify([check, draft])]: 1,
          [JSON.stringify([side, draft])]: 1,
        })
        expect(returned.run.feedback).toBeUndefined()
        await t.approve(returned)
        await t.approve(await t.review(firstSource))
        const firstLimit = await t.question('limit')
        const secondSource = firstSource === check ? side : check
        const second = await t.review(secondSource)
        await t.approve(second)
        await until(() => firstLimit.tickets().length === 2)
        const other = firstLimit
          .tickets()
          .find(({ ticket }) => ticket.context.stepRunId === second.run.id)
        expect(other?.questions[0]?.options).toEqual(['allow', 'stop'])
        await firstLimit.reply('allow')
        const third = await t.review(draft, returned.run.id)
        expect(third.run.feedback).toBeUndefined()
        expect(t.record().state.steps[secondSource]?.currentRunId).toBe(
          second.run.id,
        )
        expect(t.record().branchLoops).toEqual({
          [JSON.stringify([firstSource, draft])]: 2,
          [JSON.stringify([secondSource, draft])]: 1,
        })
      } finally {
        await t.close()
      }
    },
    20_000,
  )
}

linux(
  'late keep-running approval survives a fresh scheduler without borrowing sibling feedback',
  async () => {
    const t = await fixture({
      parallel: true,
      policy: 'keep_running',
      count: 99,
    })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const late = await t.review(side)
      const front = await t.review(check)
      expect(front.result.branch?.feedback).toEqual(['feedback'])
      expect(late.result.branch?.feedback).toBeUndefined()
      await t.approve(front)
      const second = await t.review(draft, first.run.id)
      expect(second.run.feedback).toEqual(['feedback'])
      expect(second.inputs.feedback).toBe(front.result.outputs[0]?.revision)
      await t.approve(late)
      expect(t.record().state.steps[side]).toMatchObject({
        status: 'completed',
        currentRunId: late.run.id,
      })
      expect(t.record().branchPending?.[late.run.id]?.source).toEqual(
        late.result.ref,
      )
      await t.c.execution.pause(t.id)
      await t.c.close()
      await t.observer.close()

      const state = ProjectState.open(t.root)
      const socket = join(t.root, 'reopened.sock')
      const server = serveProject(
        socket,
        await discoverProject(t.root),
        state,
        () => {},
      )
      try {
        const client = await connectProject(socket)
        try {
          await client.execution.resume(t.id)
          expect(t.record().branchPending?.[late.run.id]?.source).toEqual(
            late.result.ref,
          )
          await client.review.approve(second.result.ref)
          const third = await t.review(draft, second.run.id)
          expect(third.run.feedback).toBeUndefined()
          expect(third.inputs).not.toHaveProperty('feedback')
          expect(t.record().branchLoops).toEqual({
            [JSON.stringify([side, draft])]: 1,
            [JSON.stringify([check, draft])]: 1,
          })
        } finally {
          await client.close()
        }
      } finally {
        await server.stop(true)
        state.close()
      }
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'a queued incompatible return rechecks its pinned artifact after target publication changes',
  async () => {
    const t = await fixture({ parallel: true, policy: 'wait', count: 99 })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const withoutFeedback = await t.review(side)
      const withFeedback = await t.review(check)
      await t.approve(withoutFeedback)
      await t.approve(withFeedback)
      const second = await t.review(draft, first.run.id)
      expect(second.run.feedback).toBeUndefined()
      expect(t.record().branchPending?.[withFeedback.run.id]?.feedback).toEqual(
        [{ source: withFeedback.result.ref, artifactId: 'feedback' }],
      )
      writeFileSync(join(t.root, 'feedback.json'), '{"count":88}\n')
      t.git('add', 'feedback.json')
      t.git('commit', '-qm', 'change approved feedback bytes')
      await t.approve(second)
      await until(() => t.record().state.steps[draft]?.status === 'blocked')
      const fromChangedTarget = t.record().state.steps[draft]
      expect(fromChangedTarget?.reason).toContain(
        'Selected branch feedback changed',
      )
      const id = fromChangedTarget?.currentRunId
      if (!id) throw Error('Missing blocked replacement run.')
      expect(t.state.tools.invocations(id)).toEqual([])
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'rooted cross-stage control runs start then spec, never the returning lint first',
  async () => {
    const t = await fixture({ topology: 'rooted' })
    try {
      const start = await t.review('start.tail')
      expect(t.record().runs.map(({ stepId }) => stepId)).toEqual([
        'start.tail',
      ])
      await t.approve(start)
      const spec = await t.review('rtl.spec')
      expect(spec.inputs).not.toHaveProperty('feedback')
      expect(t.record().state.steps['dv.lint']?.currentRunId).toBeNull()
      await t.approve(spec)
      const lint = await t.review('dv.lint')
      expect(lint.result.branch).toMatchObject({
        target: 'rtl.spec',
        returning: true,
        feedback: ['feedback'],
      })
      await t.approve(lint)
      const returned = await t.review('rtl.spec', spec.run.id)
      expect(returned.inputs.feedback).toBe(lint.result.outputs[0]?.revision)
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'an indirect approved writer shown at review supplies the exact next-run revision',
  async () => {
    const t = await fixture({ topology: 'indirect' })
    try {
      const first = await t.review(draft)
      expect(first.inputs).not.toHaveProperty('indirect')
      await t.approve(first)
      const bridge = await t.review('chip.bridge')
      await t.approve(bridge)
      const decision = await t.review(check)
      expect(decision.result.branch?.feedback).toEqual(['indirect'])
      await t.approve(decision)
      const returned = await t.review(draft, first.run.id)
      expect(returned.run.feedback).toEqual(['indirect'])
      expect(returned.inputs.indirect).toBe(bridge.result.outputs[0]?.revision)
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'approved conditional return uses only current feedback; approval gates $end and leaves independent work',
  async () => {
    const t = await fixture()
    try {
      const first = await t.review(draft)
      const unrelated = await t.review(side)
      expect(first.inputs).not.toHaveProperty('feedback')
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      await t.approve(first)
      const proposal = await t.review(check)
      expect(proposal.run.branch).toEqual(proposal.result.branch)
      expect(proposal.run.branch).toMatchObject({
        target: draft,
        returning: true,
        actual: { 'outputs.feedback.count': 1 },
        loop: { count: 1, limit: 5 },
      })
      expect(t.record().branchLoops).toBeUndefined()
      expect(t.record().state.steps[bypassed]?.status).toBe('pending')
      await t.approve(proposal)
      const second = await t.review(draft, first.run.id)
      expect(second.run.workId).not.toBe(first.run.workId)
      expect(second.run.feedback).toEqual(['feedback'])
      expect(second.inputs.feedback).toBe(proposal.result.outputs[0]?.revision)
      expect(
        t.record().runs.find(({ id }) => id === first.run.id)?.status,
      ).toBe('completed')
      expect(t.record().state.steps[side]?.currentRunId).toBe(unrelated.run.id)
      await t.approve(second)
      const end = await t.review(check, proposal.run.id)
      expect(end.result.branch).toMatchObject({
        target: '$end',
        actual: { 'outputs.feedback.count': 2 },
      })
      expect(t.record().state.steps[bypassed]?.status).toBe('pending')
      await t.approve(end)
      expect(t.record().state.steps[bypassed]?.status).toBe('skipped')
      expect(t.record().state.execution.status).toBe('waiting')
      await t.approve(unrelated)
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().runs).toHaveLength(5)
      expect(t.record().branchLoops).toEqual({
        [JSON.stringify([check, draft])]: 1,
      })

      // A fresh execution starts clean even with earlier feedback published.
      const preview = await t.c.execution.preview({ flow, force: true })
      const { executionId } = await t.c.execution.execute({
        previewId: preview.id,
      })
      const fresh = () => t.state.executions.get(executionId)
      await until(() => fresh().state.steps[draft]?.status === 'waiting')
      const runId = fresh().state.steps[draft]?.currentRunId
      if (!runId) throw Error('Missing initial run of the fresh execution.')
      expect(t.state.executions.run(runId).feedback).toBeUndefined()
      expect(t.state.results.get(runId).inputs).not.toHaveProperty('feedback')
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'a user can allow one over-limit return; a later return gets a new ticket and can stop',
  async () => {
    const t = await fixture({ limit: 1, count: 99 })
    try {
      await t.approve(await t.review(side))
      let writer: string | undefined
      let checker: string | undefined
      async function round() {
        const next = await t.review(draft, writer)
        writer = next.run.id
        await t.approve(next)
        const decision = await t.review(check, checker)
        checker = decision.run.id
        await t.approve(decision)
        return decision
      }
      await round()
      const proposed = await round()
      const approval = await t.question('limit')
      expect(approval.q.context.revision).toBe(proposed.result.ref.revision)
      expect(approval.q.options).toEqual(['allow', 'stop'])
      expect(t.record().state.execution.status).toBe('waiting')
      expect(t.record().state.steps[draft]?.currentRunId).toBe(writer)
      expect(Object.values(t.record().branchLoops ?? {})).toEqual([1])
      await expect(approval.reply('yes')).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
      await t.c.execution.pause(t.id)
      await approval.reply('allow')
      expect(t.record().state.execution.status).toBe('paused')
      expect(t.record().state.steps[draft]?.currentRunId).toBe(writer)
      await t.c.execution.resume(t.id)
      await round()
      const stop = await t.question('limit')
      expect(stop.q.id).not.toBe(approval.q.id)
      expect(Object.values(t.record().branchLoops ?? {})).toEqual([2])
      await stop.reply('stop')
      await until(() => t.record().state.execution.status === 'failed')
      expect(stop.tickets()).toHaveLength(2)
      expect(t.record().runs).toHaveLength(7)
      expect(t.record().state.steps[bypassed]?.status).toBe('skipped')
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'approved $fail fails only the selected branch and retains its successful result',
  async () => {
    const t = await fixture({ terminal: '$fail', count: 1 })
    try {
      const other = await t.review(side)
      await t.approve(await t.review(draft))
      const failed = await t.review(check)
      expect(failed.run.branch?.target).toBe('$fail')
      expect(t.record().state.steps[check]?.status).toBe('waiting')
      await t.approve(failed)
      expect(t.record().state.steps[check]?.status).toBe('failed')
      expect(t.record().state.steps[bypassed]?.status).toBe('skipped')
      expect(t.record().state.steps[side]?.status).toBe('waiting')
      expect(
        t.record().runs.find(({ id }) => id === failed.run.id)?.status,
      ).toBe('completed')
      await t.approve(other)
      expect(t.record().state.execution.status).toBe('failed')
    } finally {
      await t.close()
    }
  },
  20_000,
)

for (const policy of ['stop', 'wait', 'keep_running', 'ask'] as const) {
  linux(
    `return policy ${policy} handles only affected active review`,
    async () => {
      const t = await fixture({ policy, after: true })
      try {
        const first = await t.review(draft)
        await t.approve(first)
        const affected = await t.review(side)
        await t.approve(await t.review(check))
        if (policy === 'ask') {
          const { q, reply } = await t.question('policy')
          expect(q.options).toEqual(['stop', 'wait', 'keep_running'])
          await t.approve(affected)
          expect(t.record().state.steps[draft]?.currentRunId).toBe(first.run.id)
          expect(t.record().state.execution.status).toBe('waiting')
          await reply('wait')
        }
        if (policy === 'wait') {
          expect(t.record().state.steps[draft]?.currentRunId).toBe(first.run.id)
          await t.approve(affected)
        }
        const next = await t.review(draft, first.run.id)
        if (policy === 'keep_running') {
          expect(t.record().state.steps[side]?.currentRunId).toBe(
            affected.run.id,
          )
          await t.approve(affected)
        }
        expect(t.record().state.steps[side]?.currentRunId).toBeNull()
        expect(
          t.record().runs.find(({ id }) => id === affected.run.id)?.status,
        ).toBe(policy === 'stop' ? 'skipped' : 'completed')
        await t.approve(next)
        expect((await t.review(side, affected.run.id)).run.id).not.toBe(
          affected.run.id,
        )
      } finally {
        await t.close()
      }
    },
    20_000,
  )
}

linux(
  'a forward choice skips only its exclusive alternative and preserves the join',
  async () => {
    const t = await fixture({ forward: true })
    try {
      const first = await t.review(draft)
      expect(first.run.branch?.target).toBe(check)
      expect(t.record().state.steps[check]?.currentRunId).toBeNull()
      expect(t.record().state.steps[bypassed]?.currentRunId).toBeNull()
      await t.approve(first)
      expect(t.record().state.steps[bypassed]?.status).toBe('skipped')
      await t.approve(await t.review(check))
      await t.approve(await t.review('chip.join'))
      await t.approve(await t.review(side))
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().runs.map(({ stepId }) => stepId)).not.toContain(
        bypassed,
      )
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'stop waits for the affected live process to settle before replacing its run',
  async () => {
    const t = await fixture({ policy: 'stop', after: true, runningSide: true })
    try {
      const first = await t.review(draft)
      await t.approve(first)
      const checkResult = await t.review(check)
      const started = () => {
        const affected = t.record().runs.find(({ stepId }) => stepId === side)
        return t.state.tools
          .live()
          .find(
            (call) => call.worktree === affected?.worktree && call.lastLogAt,
          )
      }
      await until(() => Boolean(started()))
      const call = started()
      if (!call) throw Error('Missing live affected tool.')
      await t.approve(checkResult)
      expect((await t.review(draft, first.run.id)).run.id).not.toBe(
        first.run.id,
      )
      expect(t.state.tools.live().map(({ id }) => id)).not.toContain(call.id)
      expect(t.state.tools.call(call.id).status).not.toBe('completed')
      expect(
        t.record().runs.find(({ stepId }) => stepId === side)?.status,
      ).toBe('skipped')
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'selected executions neither promote unchecked destinations nor follow unchecked choices',
  async () => {
    const omitted = await fixture({ forward: true, selected: [bypassed] })
    try {
      expect(omitted.state.executions.latest()).toBeNull()
    } finally {
      await omitted.close()
    }
    const t = await fixture({ forward: true, selected: [draft] })
    try {
      await t.approve(await t.review(draft))
      expect(t.record().state.execution.status).toBe('blocked')
      expect(t.record().state.steps[draft]?.reason).toContain('chip.verify')
      expect(t.record().runs.map(({ stepId }) => stepId)).toEqual([draft])
    } finally {
      await t.close()
    }
  },
  20_000,
)

linux(
  'selected routing contracts an unchecked ordinary step without starting the join early',
  async () => {
    const t = await fixture({
      forward: true,
      contractLane: true,
      selected: [draft, 'chip.alt', check, 'chip.hold', 'chip.join'],
    })
    try {
      const first = await t.review(draft)
      expect(t.record().state.steps['chip.join']?.currentRunId).toBeNull()
      expect(branchGraph(t.record())?.reach(false)).not.toContain('chip.hold')
      await t.approve(first)
      const entered = await t.review(check)
      expect(t.record().state.steps['chip.alt']?.status).toBe('skipped')
      expect(t.record().state.steps['chip.join']?.currentRunId).toBeNull()
      expect(branchGraph(t.record())?.reach(false)).toContain('chip.join')
      expect(branchGraph(t.record())?.impacted(check)).not.toContain(bypassed)
      expect(branchGraph(t.record())?.impacted(check)).toContain('chip.join')
      await t.approve(entered)
      await t.approve(await t.review('chip.hold'))
      await t.approve(await t.review('chip.join'))
      expect(t.record().state.execution.status).toBe('completed')
      expect(t.record().runs.map(({ stepId }) => stepId)).toEqual([
        'chip.join',
        'chip.hold',
        check,
        draft,
      ])
    } finally {
      await t.close()
    }
  },
  20_000,
)
