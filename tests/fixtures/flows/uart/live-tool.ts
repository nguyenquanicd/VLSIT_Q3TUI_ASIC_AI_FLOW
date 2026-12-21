import { setup, until } from '../../../integration/runtime-fixture'

export async function openLiveToolProject() {
  const project = await setup(
    `/bin/sh -c 'if [ ! -e started ]; then echo "UART loopback frame 640"; touch started; fi; exec /bin/sleep 60'`,
    '    cwd: .\n',
    `---
schema_version: 1
version: 1.0.0
description: Simulate UART loopback.
display_name: Simulation
tasks:
  - sim: {type: tool, tool: lint}
---
`,
    false,
    '',
    async () => ({ text: 'Fixture reply.', tokens: {} }),
  )
  try {
    await project.c.settings.apply({
      layer: 'user',
      revision: (await project.c.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'demo'],
          value: { provider: 'openai', models: { uart: {} } },
        },
        { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
      ],
    })
    await project.trust()
    const id = await project.start()
    await until(() => !!project.state.tools.live()[0]?.lastLogAt)
    return { ...project, id, [Symbol.asyncDispose]: project.close }
  } catch (error) {
    await project.close()
    throw error
  }
}
