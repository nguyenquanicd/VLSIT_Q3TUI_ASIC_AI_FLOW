import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { permissionPolicy } from '../../src/server/assistant/policy'
import { agentRuntime } from '../../src/server/runtime/opencode/agent'
import type { settings } from '../../src/server/workspace/settings'
import {
  type Call,
  cleanup,
  disposeWorkers,
  eventually,
  gateway,
  harness,
  offered,
} from './agent-worker-fixture'

const linux = test.skipIf(process.platform !== 'linux')
afterEach(disposeWorkers)

for (const message of ['LEAVE-THAT-FILE', undefined])
  linux(
    `a permission rejected ${message ? 'with' : 'without'} a message reaches the model and the turn continues`,
    async () => {
      const model = gateway([
        {
          name: 'shell',
          arguments: { command: 'rm keep.txt', description: 'Delete' },
        },
        'Kept.',
      ])
      const t = harness(model.url)
      writeFileSync(join(t.root, 'keep.txt'), 'keep')
      await t.agent.start(t.turn('Delete it'), {
        ...t.host,
        async permission() {
          return { reply: 'reject', ...(message && { message }) }
        },
      }).done
      expect(existsSync(join(t.root, 'keep.txt'))).toBe(true)
      expect(model.requests.at(-1)?.body).toContain(
        message ?? 'The user declined this action.',
      )
      expect(t.log.text).toBe('Kept.')
    },
    90000,
  )

for (const effect of ['ask', 'allow'] as const)
  linux(
    `created, overwritten and edited files report their diff when the policy says ${effect}`,
    async () => {
      const model = gateway([
        { name: 'write', arguments: { path: 'new.txt', content: 'first\n' } },
        { name: 'write', arguments: { path: 'new.txt', content: 'second\n' } },
        {
          name: 'edit',
          arguments: {
            path: 'new.txt',
            oldString: 'second',
            newString: 'third',
          },
        },
        'Done.',
      ])
      const t = harness(model.url)
      await t.agent.start(t.turn('Write'), {
        ...t.host,
        async evaluate() {
          return { effect }
        },
      }).done
      expect(t.log.asks).toHaveLength(effect === 'ask' ? 3 : 0)
      expect(t.log.ends.map((c) => c.status)).toEqual([
        'completed',
        'completed',
        'completed',
      ])
      const diffs = t.log.ends.map(
        (c) => c.diff as { path: string; patch: string } | undefined,
      )
      expect(diffs.map((d) => d?.path)).toEqual([
        'new.txt',
        'new.txt',
        'new.txt',
      ])
      expect(diffs[0]?.patch).toContain('+first')
      expect(diffs[1]?.patch).toContain('-first\n+second')
      expect(diffs[2]?.patch).toContain('-second\n+third')
    },
    90000,
  )

linux(
  'a credential variable configured later is hidden from the running worker',
  async () => {
    const print = {
      name: 'shell',
      arguments: {
        command: 'printf "%s" "$TEST_LATE_KEY" >> env.txt',
        description: 'Print',
      },
    }
    const model = gateway([print, 'First.', print, 'Second.'])
    const t = harness(model.url)
    process.env.TEST_LATE_KEY = 'late-secret;'
    cleanup.push(() => delete process.env.TEST_LATE_KEY)
    await t.agent.start(t.turn('One'), t.host).done
    t.connections.other = {
      provider: 'openai',
      credential_env: 'TEST_LATE_KEY',
    }
    await t.agent.start(t.turn('Two', t.log.sessions[0]), t.host).done
    // Visible before it was a credential, hidden from the same worker after.
    expect(readFileSync(join(t.root, 'env.txt'), 'utf8')).toBe('late-secret;')
  },
  90000,
)

linux(
  'changed instructions and tools apply to a worker that is already open',
  async () => {
    const model = gateway([
      { name: 'q3_probe', arguments: { value: 'kept-result' } },
      'First.',
      { name: 'q3_later', arguments: {} },
      'Second.',
    ])
    const t = harness(model.url)
    await t.agent.start(t.turn('One'), t.host).done
    await t.agent.start(
      {
        ...t.turn('Two', t.log.sessions[0]),
        instructions: 'REVISED-INSTRUCTIONS',
        tools: [
          {
            name: 'q3_later',
            description: 'Added later',
            input: { type: 'object', properties: {} },
          },
        ],
      },
      t.host,
    ).done
    const last = model.requests.at(-1)?.body
    expect(last).toContain('REVISED-INSTRUCTIONS')
    expect(last).not.toContain('ASSISTANT-INSTRUCTIONS')
    expect(offered(last)).toContain('q3_later')
    expect(offered(last)).not.toContain('q3_probe')
    // The same conversation continues.
    expect(last).toContain('kept-result')
    expect(t.log.ends.at(-1)?.output).toContain('q3_later')
  },
  90000,
)

for (const [accounts, key] of [
  ['one account', 'fixture-key'],
  ['different accounts', 'other-account-key'],
] as const)
  linux(
    `two projects with ${accounts} stream on one connection without interrupting each other`,
    async () => {
      const release = Promise.withResolvers<void>()
      const model = gateway([
        {
          name: 'q3_probe',
          arguments: { value: 'first' },
        },
        { text: 'First project.', until: release.promise },
        { text: 'Second project.', until: release.promise },
        'Again.',
      ])
      const t = harness(model.url)
      const root = join(t.dir, 'second')
      mkdirSync(root)
      const config = {
        async get() {
          return { layer: 'user', connections: t.connections }
        },
      } as unknown as ReturnType<typeof settings>
      const other = agentRuntime(join(t.dir, 'user'), root, config)
      cleanup.push(() => other.close())
      cleanup.push(() => release.resolve())
      let second = ''
      const outcomes: unknown[] = []
      const settle = (done: Promise<void>) =>
        done.then(
          () => outcomes.push('done'),
          (error) => outcomes.push(error),
        )
      const one = settle(t.agent.start(t.turn('One'), t.host).done)
      await eventually(() => t.log.text !== '')
      // Another server's worker must leave the running turn and its session alone.
      process.env.TEST_AGENT_KEY = key
      const two = settle(
        other.start(t.turn('Two'), {
          ...t.host,
          session() {},
          text(delta) {
            second += delta
          },
        }).done,
      )
      await eventually(() => second !== '')
      expect(outcomes).toEqual([])
      release.resolve()
      await Promise.all([one, two])
      expect(outcomes).toEqual(['done', 'done'])
      expect(t.log.text).toBe('First project.')
      expect(second).toBe('Second project.')
      expect(model.requests).toHaveLength(3)
      // The first project's session survived the second.
      process.env.TEST_AGENT_KEY = 'fixture-key'
      const [session] = t.log.sessions
      if (!session) throw Error('No session')
      // It also survives that project's own restart, so it is really on disk.
      await t.agent.close()
      const reopened = agentRuntime(join(t.dir, 'user'), t.root, config)
      cleanup.push(() => reopened.close())
      await reopened.start(t.turn('Three', session), t.host).done
      expect(t.log.sessions).toEqual([session, session])
    },
    90000,
  )

linux(
  'the resources the SDK sends give the intended permission decisions',
  async () => {
    const script: (Call | string)[] = []
    const model = gateway(script)
    const t = harness(model.url)
    const project = t.root
    const outside = join(t.dir, 'outside')
    for (const path of [outside, join(project, 'sub')]) mkdirSync(path)
    mkdirSync(join(project, '.q3studio', 'state'), { recursive: true })
    writeFileSync(join(project, 'inside.txt'), 'in\n')
    writeFileSync(join(outside, 'read.txt'), 'out\n')
    const write = (path: string) => ({
      name: 'write',
      arguments: { path, content: 'x\n' },
    })
    script.push(
      write('hello.txt'),
      {
        name: 'edit',
        arguments: {
          path: join(project, 'inside.txt'),
          oldString: 'in',
          newString: 'edited',
        },
      },
      write(join(outside, 'absolute.txt')),
      write('../outside/relative.txt'),
      write('.q3studio/state/relative'),
      write(join(project, '.q3studio', 'state', 'absolute')),
      { name: 'read', arguments: { path: 'inside.txt' } },
      { name: 'read', arguments: { path: join(outside, 'read.txt') } },
      ...[
        ['pwd', 'sub'],
        ['touch made.txt', outside],
        ['touch made.txt', '.q3studio/state'],
      ].map(([command, workdir]) => ({
        name: 'shell',
        arguments: { command, workdir, description: 'Run' },
      })),
      'Done.',
    )
    const policy = permissionPolicy({
      mode: async () => 'ask',
      rules: () => [],
      paths: () => ({
        projectRoot: project,
        projectState: join(project, '.q3studio', 'state'),
        credentialStores: [join(t.dir, 'user', 'credentials')],
        stepWorktrees: [],
        settingsFiles: [join(project, '.q3studio', 'config.yaml')],
      }),
    })
    const inputs = new Map<string, unknown>()
    const seen: unknown[] = []
    await t.agent.start(t.turn('Go'), {
      ...t.host,
      toolStart: (call) => void inputs.set(call.id, call.input),
      async evaluate(request, callId) {
        const input = inputs.get(callId ?? '')
        const decision = await policy({ ...request, sessionId: 's', input })
        seen.push([
          callId,
          request.action,
          request.resources,
          decision.effect,
          (input as { workdir?: string } | undefined)?.workdir,
        ])
        return { effect: decision.effect }
      },
    }).done
    const beyond = ['external_directory', [`${outside}/*`], 'allow', undefined]
    const state = '.q3studio/state'
    expect(seen).toEqual([
      // Inside the project: relative, even when the tool was given a full path.
      ['call_1', 'edit', ['hello.txt'], 'allow', undefined],
      ['call_2', 'edit', ['inside.txt'], 'allow', undefined],
      // Outside: absolute, whether the tool was given `..` or a full path.
      ['call_3', ...beyond],
      ['call_3', 'edit', [`${outside}/absolute.txt`], 'ask', undefined],
      ['call_4', ...beyond],
      ['call_4', 'edit', [`${outside}/relative.txt`], 'ask', undefined],
      ['call_5', 'edit', [`${state}/relative`], 'deny', undefined],
      ['call_6', 'edit', [`${state}/absolute`], 'deny', undefined],
      ['call_7', 'read', ['inside.txt'], 'allow', undefined],
      ['call_8', ...beyond],
      ['call_8', 'read', [`${outside}/read.txt`], 'allow', undefined],
      // Shell sends the command alone. Its cwd is only in the tool input.
      ['call_9', 'shell', ['pwd'], 'allow', 'sub'],
      ['call_10', ...beyond.slice(0, 3), outside],
      ['call_10', 'shell', ['touch made.txt'], 'ask', outside],
      ['call_11', 'shell', ['touch made.txt'], 'deny', state],
    ])
    // A relative workdir is under the project root, as the policy assumes.
    expect(t.log.ends.find((c) => c.id === 'call_9')?.output).toContain(
      `${project}/sub`,
    )
    expect(existsSync(join(outside, 'made.txt'))).toBe(true)
    for (const name of ['relative', 'absolute', 'made.txt'])
      expect(existsSync(join(project, state, name))).toBe(false)
  },
  90000,
)

linux(
  'writes are allowed in the reported scratch directory and nowhere else around it',
  async () => {
    const script: (Call | string)[] = []
    const model = gateway(script)
    const t = harness(model.url)
    const policy = permissionPolicy({
      mode: async () => 'ask',
      rules: () => [],
      paths: () => ({
        projectRoot: t.root,
        projectState: join(t.root, '.q3studio', 'state'),
        credentialStores: [join(t.dir, 'user', 'credentials')],
        stepWorktrees: [],
        settingsFiles: [],
      }),
    })
    let scratch = ''
    const contents: string[] = []
    const edits: string[] = []
    const shell: string[] = []
    await t.agent.start(t.turn('Go'), {
      ...t.host,
      scratch(directory) {
        scratch = directory
        expect(statSync(directory).mode & 0o777).toBe(0o700)
        // What the runtime itself put there, before the model writes.
        contents.push(
          ...readdirSync(directory, { recursive: true }).map(String),
        )
        for (const path of [
          join(directory, 'claude-1000', 'scratchpad', 'note'),
          join(directory, '..', 'state', 'note'),
          join(directory, '..', 'note'),
        ])
          script.push({ name: 'write', arguments: { path, content: 'x' } })
        const notes = join(directory, 'claude-1000', 'scratchpad')
        script.push(
          {
            name: 'shell',
            arguments: {
              command: `cat ${notes}/note && echo from-shell > ${notes}/reply`,
              description: 'Read and answer',
            },
          },
          { name: 'read', arguments: { path: join(notes, 'reply') } },
          'Done.',
        )
      },
      async evaluate(request) {
        const { effect } = await policy({
          ...request,
          sessionId: 's',
          scratch,
        })
        if (request.action === 'edit') edits.push(effect)
        if (request.action === 'shell') shell.push(effect)
        return { effect }
      },
    }).done
    expect(edits).toEqual(['allow', 'ask', 'ask'])
    // Shell and file tools see the same files at the reported path.
    expect(shell.length).toBeGreaterThan(0)
    expect(new Set(shell)).toEqual(new Set(['allow']))
    const outputs = t.log.ends.map((c) => c.output)
    expect(outputs.at(-2)).toBe('x')
    expect(outputs.at(-1)).toContain('from-shell')
    expect(basename(scratch)).toBe('scratch')
    expect(existsSync(join(scratch, 'claude-1000', 'scratchpad', 'note'))).toBe(
      true,
    )
    // Allowing writes here exposes nothing that the runtime itself placed.
    expect(contents).toEqual([])
    // The SDK adds only its own empty temporary directory.
    expect(readdirSync(scratch).sort()).toEqual(['claude-1000', 'opencode'])
    expect(readdirSync(join(scratch, 'opencode'))).toEqual([])
    await t.agent.close()
    expect(existsSync(scratch)).toBe(false)
  },
  90000,
)
