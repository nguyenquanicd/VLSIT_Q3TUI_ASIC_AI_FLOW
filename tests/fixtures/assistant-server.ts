import { strict as assert } from 'node:assert'
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import { projectEndpoint } from '../../src/cli/launcher'

// Both the integration test and the compiled server check run this against a
// real project server, so the Assistant's workers and shell are the real ones.

const calls: Record<string, { name: string; arguments: object }> = {
  'RUN-SHELL': {
    name: 'shell',
    arguments: { command: 'echo q3-shell-$((40+2))', description: 'Echo' },
  },
  'WRITE-FILE': {
    name: 'write',
    arguments: { path: 'note.txt', content: 'from the Assistant\n' },
  },
  'LONG-SHELL': {
    name: 'shell',
    arguments: {
      command: 'echo $$ > long.pid; exec sleep 300',
      description: 'Wait',
    },
  },
}

/** An OpenAI-compatible gateway that calls the tool a prompt names. */
function gateway() {
  const results: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { messages } = (await request.json()) as {
        messages: { role: string; content: unknown }[]
      }
      const last = messages.findLast(
        (m) => m.role === 'user' || m.role === 'tool',
      )
      const text = JSON.stringify(last?.content ?? '')
      if (last?.role === 'tool') results.push(text)
      const marker = Object.keys(calls).find((name) => text.includes(name))
      const call =
        last?.role === 'user' && marker ? calls[marker] : (undefined as never)
      const chunk = (delta: unknown, finish: string | null, usage?: object) =>
        `data: ${JSON.stringify({
          id: 'c',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage && { usage }),
        })}\n\n`
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${results.length}_${messages.length}`,
                type: 'function',
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'Done.' }
      return new Response(
        `${chunk(delta, null)}${chunk({}, call ? 'tool_calls' : 'stop', {
          prompt_tokens: 7,
          completion_tokens: 3,
        })}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1`, results, server }
}

async function eventually(condition: () => boolean, description: string) {
  const deadline = Date.now() + 30000
  while (!condition()) {
    if (Date.now() >= deadline)
      throw Error(`Timed out waiting for ${description}.`)
    await Bun.sleep(50)
  }
}

/** Other processes that run in, or were given, a directory under `dir`. */
function processes(dir: string) {
  return readdirSync('/proc').flatMap((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return []
    const read = (value: () => string) => {
      try {
        return value()
      } catch {
        return ''
      }
    }
    const command = read(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8'))
    const used = [
      command,
      read(() => readlinkSync(`/proc/${pid}/cwd`)),
      read(() => readFileSync(`/proc/${pid}/environ`, 'utf8')),
    ].some((value) => value.includes(dir))
    return used ? [`${pid} ${command.replaceAll('\0', ' ')}`] : []
  })
}

const running = (pid: number) => {
  try {
    // A zombie still answers signals but runs nothing.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return false
  }
}

export async function checkAssistantServer(options: {
  /** Starts a project server; the project root is appended. */
  command: string[]
  /** An initialized project below `dir`. */
  root: string
  /** Private directory, also the server's TMPDIR and HOME. */
  dir: string
  env: Record<string, string>
}) {
  const { command, root, dir } = options
  const model = gateway()
  const { socket } = await projectEndpoint(root)
  const env = { ...options.env, CHECK_KEY: 'check-key' }
  const workers = () =>
    readdirSync(dir).filter((name) => name.startsWith('q3-agent-'))
  let daemon: ReturnType<typeof Bun.spawn> | undefined
  let client: Awaited<ReturnType<typeof connectProject>> | undefined

  async function start() {
    daemon = Bun.spawn([...command, root], {
      cwd: dir,
      env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    })
    const deadline = Date.now() + 30000
    while (true) {
      try {
        client = await connectProject(socket)
        return client
      } catch (error) {
        if (daemon.exitCode !== null || Date.now() >= deadline) throw error
        await Bun.sleep(100)
      }
    }
  }

  /** SIGTERM must end the server and everything it started. */
  async function terminate(when: string) {
    const server = daemon
    if (!server) throw Error('No server.')
    assert.ok(workers().length, `No agent worker ${when}.`)
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 30000)
    try {
      assert.equal(await server.exited, 0, `Server exit ${when}.`)
    } finally {
      clearTimeout(timer)
    }
    await eventually(
      () => !processes(dir).length && !workers().length,
      `no process or worker directory after SIGTERM ${when}: ${[...processes(dir), ...workers()].join(', ')}`,
    )
    await client?.close().catch(() => {})
  }

  async function send(message: string) {
    if (!client) throw Error('No client.')
    const { id: sessionId } = await client.assistant.getSession()
    const { turnId } = await client.assistant.send({
      sessionId,
      message,
      context: { workbench: 'home' },
    })
    return { sessionId, turnId }
  }

  /** Allow each request once until the turn ends or `done` holds. */
  async function follow(
    turn: { sessionId: string; turnId: string },
    done?: () => boolean,
  ) {
    if (!client) throw Error('No client.')
    const answered = new Set<string>()
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      const { items } = await client.assistant.listMessages(turn.sessionId)
      const messages = items.filter((m) => m.turnId === turn.turnId)
      const state = messages.find((m) => m.role === 'user')?.state
      const operations = messages.flatMap((m) =>
        m.role === 'assistant' ? (m.operations ?? []) : [],
      )
      if (
        state?.status === 'confirmation' &&
        !answered.has(state.confirmationId)
      ) {
        answered.add(state.confirmationId)
        await client.assistant.confirm(state.confirmationId, 'once')
      }
      if (done?.()) return { state, operations }
      if (
        !done &&
        state &&
        !['queued', 'running', 'confirmation'].includes(state.status)
      )
        return { state, operations }
      await Bun.sleep(50)
    }
    throw Error('The Assistant turn did not finish.')
  }

  const pidFile = join(root, 'long.pid')
  const longPid = () =>
    existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0

  try {
    const first = await start()
    await first.settings.apply({
      layer: 'user',
      revision: (await first.settings.get('user')).revision,
      edits: [
        {
          op: 'set',
          path: ['llm', 'connections', 'check'],
          value: {
            provider: 'openai-compatible',
            base_url: model.url,
            credential_env: 'CHECK_KEY',
            stream_usage: true,
            models: { fixture: {} },
          },
        },
      ],
    })
    await first.assistant.setModel('check/fixture')

    const shell = await follow(await send('RUN-SHELL'))
    assert.equal(shell.state?.status, 'completed', JSON.stringify(shell))
    const operation = shell.operations.find((o) => o.kind === 'shell')
    assert.equal(operation?.status, 'completed', JSON.stringify(shell))
    assert.match(
      (await first.assistant.getOperationOutput(operation.id)).text,
      /q3-shell-42/,
    )
    assert.match(model.results.at(-1) ?? '', /q3-shell-42/)

    const written = await follow(await send('WRITE-FILE'))
    assert.equal(written.state?.status, 'completed', JSON.stringify(written))
    assert.equal(
      readFileSync(join(root, 'note.txt'), 'utf8'),
      'from the Assistant\n',
    )

    const long = await send('LONG-SHELL')
    await follow(long, () => longPid() > 0)
    const stopped = longPid()
    assert.ok(running(stopped))
    await first.assistant.stop(long.turnId)
    const after = await follow(long)
    assert.equal(after.state?.status, 'stopped', JSON.stringify(after))
    await eventually(() => !running(stopped), 'the stopped command to end')

    await terminate('with an idle Assistant')

    await start()
    rmSync(pidFile)
    await follow(await send('LONG-SHELL'), () => longPid() > 0)
    const interrupted = longPid()
    assert.ok(running(interrupted))
    await terminate('during a shell command')
    assert.equal(running(interrupted), false, 'The shell command survived.')
  } finally {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null)
      daemon.kill('SIGKILL')
    await daemon?.exited
    await client?.close().catch(() => {})
    model.server.stop(true)
  }
}
