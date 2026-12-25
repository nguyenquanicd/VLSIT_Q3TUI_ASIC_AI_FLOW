import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelSend } from '../../../../src/server/runtime/models/types'
import { replyingAgent } from '../../agent'
import { openTestProject } from '../../project'
import { definition } from '../../workflow'

const projectSource = { kind: 'project' } as const
const userSource = { kind: 'user' } as const
export const uartFlow = { id: 'uart', source: projectSource } as const

export async function openUartAuthoringProject(
  run:
    | boolean
    | 'affected'
    | 'published-repair'
    | 'unstarted'
    | 'lint-context' = false,
  send: ModelSend = async () => ({ text: 'Fixture reply.', tokens: {} }),
) {
  // The same replies serve the Assistant and every other model request.
  const project = await openTestProject({ send, agent: replyingAgent(send) })
  const { client, root, home } = project
  const lintContext = run === 'lint-context'
  const publishedRepair = run === 'published-repair'
  const unstarted = run === 'unstarted' || lintContext
  try {
    for (const [kind, id, name, body, source] of [
      [
        'step',
        'spec',
        'Specification',
        `outputs: {spec: {paths: [spec.md]}}${
          run
            ? `
gate: manual
tasks:
  - spec: {type: tool, tool: spec, write: [spec]}`
            : ''
        }`,
      ],
      [
        'step',
        'generate',
        'RTL Generation',
        `gate: manual
model: demo/uart
inputs: [spec]
outputs: {generate: {paths: [uart.sv]}}
tasks:
  - generate: {type: tool, tool: generate, write: [generate]}
pass:
  - {kind: exists, artifact: generate}`,
      ],
      [
        'step',
        'lint',
        'Lint',
        `inputs: ${publishedRepair ? '[spec, generate]' : '[generate]'}\noutputs: {lint: {paths: [lint.txt]}}${
          unstarted
            ? `
gate: manual
tasks:
  - lint: {type: tool, tool: lint, read: [generate], write: [lint]}`
            : ''
        }`,
      ],
      [
        'step',
        'sim',
        'Simulation',
        `inputs: [generate, lint]${
          lintContext
            ? `
gate: manual
outputs: {trace: {paths: [simulation.txt]}}
tasks:
  - simulate: {type: tool, tool: simulate, read: [generate, lint], write: [trace]}`
            : ''
        }`,
      ],
      ['step', 'formal', 'Formal Verification', 'inputs: [generate]'],
      ['step', 'synth', 'Synthesis', 'inputs: [generate]'],
      ['step', 'timing', 'Timing Analysis', ''],
      ['stage', 'rtl', 'RTL Design', 'steps: [spec, generate]'],
      ['stage', 'dv', 'Verification', 'steps: [lint, sim, formal]'],
      ['stage', 'impl', 'Implementation', 'steps: [synth, timing]'],
      ['flow', 'uart', 'UART Design Flow', 'stages: [rtl, dv, impl]'],
      ['step', 'syntax', 'Syntax Check', '', userSource],
      ['stage', 'checks', 'Local Checks', 'steps: [syntax]', userSource],
      ['flow', 'quick', 'Quick Check', 'stages: [checks]', userSource],
    ] as const) {
      await client.workflow.createDefinition({
        key: { kind, id, source: source ?? projectSource },
        content: definition(body).replace(
          '---\n',
          `---\ndisplay_name: ${name}\n`,
        ),
      })
    }

    const upstream = join(root, 'upstream')
    await mkdir(upstream)
    for (const [kind, id, content] of [
      ['flows', 'signoff', 'display_name: ASIC Signoff\nstages: [closure]'],
      ['stages', 'closure', 'display_name: Timing Closure\nsteps: [sta]'],
      [
        'steps',
        'sta',
        'display_name: Static Timing\nparams: {corner: {type: string, default: slow}}',
      ],
    ] as const) {
      const dir = join(upstream, kind, id)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, `${kind.slice(0, -1).toUpperCase()}.md`),
        definition(content),
      )
    }
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: upstream,
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      })
    git('init', '-qb', 'main')
    git('add', '.')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Seed definition site',
    )
    await client.workflow.changeSite({
      action: 'install',
      scope: 'project',
      id: 'silicon',
      source: upstream,
      version: 'main',
    })
    await client.settings.apply({
      layer: 'user',
      revision: (await client.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { uart: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
      ],
    })
    await client.workflow.selectFlow(uartFlow)
    if (run) {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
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
      git('commit', '--allow-empty', '-qm', 'Base')
      await client.settings.apply({
        layer: 'project',
        revision: (await client.settings.get('project')).revision,
        edits: [
          {
            op: 'set',
            path: ['tools', 'spec', 'cmd'],
            value: `/bin/sh -c 'printf "# Specification\\n" > spec.md; echo Specification generated'`,
          },
          { op: 'set', path: ['tools', 'spec', 'cwd'], value: '.' },
          {
            op: 'set',
            path: ['tools', 'generate', 'cmd'],
            value:
              run === 'affected' || publishedRepair
                ? '/bin/sleep 60'
                : `/bin/sh -c 'printf "endmodule\\n" > uart.sv'`,
          },
          { op: 'set', path: ['tools', 'generate', 'cwd'], value: '.' },
        ],
      })
      if (unstarted)
        await client.settings.apply({
          layer: 'project',
          revision: (await client.settings.get('project')).revision,
          edits: [
            {
              op: 'set',
              path: ['tools', 'lint', 'cmd'],
              value: `/bin/sh -c 'test -s uart.sv && echo Passed > lint.txt'`,
            },
            { op: 'set', path: ['tools', 'lint', 'cwd'], value: '.' },
          ],
        })
      if (lintContext)
        await client.settings.apply({
          layer: 'project',
          revision: (await client.settings.get('project')).revision,
          edits: [
            {
              op: 'set',
              path: ['tools', 'simulate', 'cmd'],
              value: `/bin/sh -c 'test -s lint.txt && echo Simulated > simulation.txt'`,
            },
            { op: 'set', path: ['tools', 'simulate', 'cwd'], value: '.' },
          ],
        })
      for (const check of await client.tools.check()) {
        if (check.status === 'untrusted')
          await client.workspace.trustExternalSource(
            check.source,
            check.revision,
          )
      }
      if (unstarted) return project
      const { id } = await client.execution.preview({ flow: uartFlow })
      await client.execution.execute({ previewId: id })
      for (let attempt = 0; attempt < 120; attempt++) {
        const current = (await client.getSnapshot()).execution?.execution
        if (current?.status === 'waiting') return project
        if (current?.status && current.status !== 'running')
          throw Error(`Unexpected UART execution: ${JSON.stringify(current)}`)
        await Bun.sleep(25)
      }
      throw Error('UART execution did not reach the Specification gate')
    }
    return project
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}
