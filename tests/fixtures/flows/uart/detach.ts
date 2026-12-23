import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openTestProject } from '../../project'
import { definition } from '../../workflow'

export const uartDetach = {
  dv: 'dv.sim',
  lint: 'checks.lint',
  question: 'UART Lint: reset polarity?',
  frame: {
    initial: 'UART frame 1: simulator started',
    detached: 'UART frame 2: captured while detached',
    following: 'UART frame 3: captured while following',
    answered: 'UART frame 4: captured after the Lint answer',
  },
} as const

type NextFrame = Exclude<keyof typeof uartDetach.frame, 'initial'>

export async function openUartDetachProject() {
  const { question, frame } = uartDetach
  const ask = `Q3_TOOL ${JSON.stringify({
    tool: 'ask',
    recipient: 'User',
    content: question,
  })}`
  const prompts: string[] = []
  const project = await openTestProject({
    send: async ({ prompt }) => {
      prompts.push(prompt)
      if (prompts.length === 1) return { text: ask, tokens: {} }
      if (prompts.length === 2)
        return { text: '# UART Lint\nReset polarity checked.', tokens: {} }
      throw Error('Unexpected UART Lint model request')
    },
  })
  const { client, root, home } = project
  const signals = join(home, 'simulator')
  const release = () => writeFile(join(signals, 'release'), '')
  const dispose = async () => {
    try {
      await release()
    } finally {
      await project[Symbol.asyncDispose]()
    }
  }
  try {
    await mkdir(signals, { recursive: true })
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
          env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
        },
      )
    git('init', '-qb', 'main')
    git('commit', '--allow-empty', '-qm', 'Base')

    // The same supervised shell waits for every frame request. Control files
    // are outside the Git worktrees and never become STEP outputs.
    const script = `set -eu
dir="$1"
echo "$$" >> "$dir/starts"
wait_for() {
  n=0
  while [ ! -f "$dir/$1" ]; do
    [ "$1" = release ] || [ ! -f "$dir/release" ] || exit 0
    n=$((n + 1))
    [ "$n" -lt 600 ] || exit 1
    /bin/sleep 0.1
  done
}
emit_frame() {
  echo "$2"
  echo "$$" > "$dir/$1.pid.tmp"
  /bin/mv "$dir/$1.pid.tmp" "$dir/$1.pid"
}
echo "UART startup preamble"
n=0
while [ "$n" -lt 205 ]; do
  echo "UART warm-up $n"
  n=$((n + 1))
done
emit_frame initial "${frame.initial}"
wait_for detached
emit_frame detached "${frame.detached}"
wait_for following
emit_frame following "${frame.following}"
wait_for answered
emit_frame answered "${frame.answered}"
wait_for release
echo "UART simulation finished" > simulation.txt`
    const scriptPath = join(signals, 'simulate.sh')
    await writeFile(scriptPath, script)
    const command = `/bin/sh '${scriptPath}' '${signals}'`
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
    await client.settings.apply({
      layer: 'project',
      revision: (await client.settings.get('project')).revision,
      edits: [
        {
          op: 'set',
          path: ['execution', 'max_parallel_worktrees'],
          value: 2,
        },
        { op: 'set', path: ['tools', 'simulator', 'cmd'], value: command },
        { op: 'set', path: ['tools', 'simulator', 'cwd'], value: '.' },
      ],
    })
    const source = { kind: 'project' } as const
    const flow = { id: 'uart-detach', source }
    for (const [kind, id, body, prompt] of [
      [
        'step',
        'sim',
        `display_name: Simulation
gate: manual
outputs: {simulation: {paths: [simulation.txt]}}
tasks:
  - simulate: {type: tool, tool: simulator, write: [simulation]}
pass:
  - {kind: exists, artifact: simulation}`,
        '',
      ],
      [
        'step',
        'lint',
        `display_name: Lint
gate: manual
model: demo/uart
outputs: {lint: {paths: [lint.md]}}
tasks:
  - lint:
      type: llm
      output_format: markdown
      write:
        - lint: {from: response}
pass:
  - {kind: exists, artifact: lint}`,
        '<!-- lint -->\nCheck the UART reset polarity.\n<!-- /lint -->\n',
      ],
      ['stage', 'dv', 'display_name: DV\nsteps: [sim]', ''],
      [
        'stage',
        'checks',
        'display_name: Checks\nsteps: [lint]',
        '<!-- SYSTEM PROMPT -->\nReport the UART Lint result.\n<!-- /SYSTEM PROMPT -->\n',
      ],
      ['flow', flow.id, 'display_name: UART Detach\nstages: [dv, checks]', ''],
    ] as const) {
      await client.workflow.createDefinition({
        key: { kind, id, source },
        content: definition(body) + prompt,
      })
    }
    await client.workflow.selectFlow(flow)
    for (const expected of ['tool:simulator', `script:${scriptPath}`]) {
      const [check, ...others] = await client.tools.check()
      if (
        others.length ||
        check?.tool !== 'simulator' ||
        check.status !== 'untrusted' ||
        check.source !== expected
      )
        throw Error(
          `Expected ${expected} to be untrusted: ${JSON.stringify(check)}`,
        )
      await client.workspace.trustExternalSource(check.source, check.revision)
    }

    return {
      client,
      connect: project.connect,
      socket: project.socket,
      flow,
      ask,
      prompts,
      release,
      requestFrame: (name: NextFrame) => writeFile(join(signals, name), ''),
      framePid: async (name: keyof typeof frame) => {
        const marker = Bun.file(join(signals, `${name}.pid`))
        return (await marker.exists()) ? (await marker.text()).trim() : null
      },
      starts: async () =>
        (await readFile(join(signals, 'starts'), 'utf8')).trim().split('\n'),
      [Symbol.asyncDispose]: dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
