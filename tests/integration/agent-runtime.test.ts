import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantState, AssistantTurn } from '../../src/api/assistant'
import {
  type Agent,
  AgentFailure,
  type AgentTool,
  type PermissionPolicy,
} from '../../src/server/assistant/agent'
import {
  continuation,
  outputBound,
} from '../../src/server/assistant/agent-format'
import type { AgentMeter } from '../../src/server/assistant/model'
import { operationTools } from '../../src/server/assistant/operation-tools'
import { permissionPolicy } from '../../src/server/assistant/policy'
import type { ReasoningCatalog } from '../../src/server/assistant/reasoning'
import { assistant } from '../../src/server/assistant/service'
import type { Call } from '../../src/server/assistant/types'
import { ProjectState } from '../../src/server/persistence/project-state'
import { modelHold } from '../../src/server/runtime/models/requests'
import { type Script, scriptedAgent } from '../fixtures/agent'
import { until } from './runtime-fixture'

const home = { workbench: 'home' } as const
const askUnlessRead: PermissionPolicy = ({ action }) =>
  action === 'read' || action === 'grep'
    ? { effect: 'allow' }
    : { effect: 'ask', reason: 'This action needs your permission.' }

function fixture(
  scripts: Script[],
  options: {
    call?: Call
    policy?: PermissionPolicy
    tools?: AgentTool[]
    mode?: 'ask' | 'full'
    agent?: Agent
    variants?: ReasoningCatalog
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'q3-agent-service-'))
  let state = ProjectState.open(root)
  const budget = { held: false }
  const dispatched: { connectionId: string; modelId: string }[] = []
  const reported: unknown[] = []
  const reasoningUpdates: string[] = []
  let model = 'team/first'
  const meter: AgentMeter = {
    held: async () => budget.held,
    dispatch(connectionId, modelId) {
      dispatched.push({ connectionId, modelId })
      return (usage) => void reported.push(usage.tokens)
    },
    failed: (attempt, error) => modelHold(attempt, error),
  }
  const scripted = scriptedAgent(scripts)
  const unexpected = async (): Promise<never> => {
    throw Error('Unexpected decision')
  }
  const call = options.call ?? (async () => [])
  const decisions = { approve: unexpected, answer: unexpected }
  const start = () =>
    assistant(
      state,
      call,
      {
        agent: options.agent ?? scripted.agent,
        meter,
        policy: options.policy ?? askUnlessRead,
        mode: async () => options.mode ?? 'ask',
        instructions: 'test',
        tools: options.tools ?? operationTools(call, decisions, () => 'REF'),
      },
      () => {},
      {
        inherited: () => model || null,
        variants: options.variants ?? (async () => ['low', 'high']),
        reasoningChanged: () => reasoningUpdates.push('changed'),
      },
    )
  let service = start()
  const sessionId = () => state.assistant.session().id
  const messages = (id = sessionId()) => state.assistant.messages(id)
  const stateOf = (turn: AssistantTurn) =>
    messages(turn.sessionId).find((m) => m.turnId === turn.turnId)?.state
  return {
    scripted,
    budget,
    dispatched,
    reported,
    reasoningUpdates,
    messages,
    stateOf,
    get api() {
      return service.api
    },
    get service() {
      return service
    },
    get state() {
      return state
    },
    setModel: (value: string, notify = true) => {
      model = value
      if (notify) service.settingsChanged()
    },
    send: (message: string, delivery?: 'steer' | 'queue') =>
      service.api.send({
        sessionId: sessionId(),
        message,
        delivery,
        context: home,
      }),
    async wait<S extends AssistantState['status']>(
      turn: AssistantTurn,
      status: S,
    ) {
      await until(() => stateOf(turn)?.status === status)
      return stateOf(turn) as Extract<AssistantState, { status: S }>
    },
    reply(turn: AssistantTurn) {
      const reply = messages(turn.sessionId).find(
        (m) => m.turnId === turn.turnId && m.role === 'assistant',
      )
      if (reply?.role !== 'assistant') throw Error('No reply')
      return reply
    },
    async reopen() {
      await service.close()
      state.close()
      state = ProjectState.open(root)
      service = start()
    },
    async close() {
      await service.close()
      state.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('several tool calls are recorded in order with bounded sanitized output and diffs', async () => {
  const diff = { path: 'a.txt', patch: '-old\n+new\n' }
  const t = fixture([
    async ({ step, tool }) => {
      await step('Looking.')
      await tool('read', { path: 'a.txt' }, { output: 'token=hunter2 body' })
      await tool('grep', { pattern: 'x' }, { output: 'x'.repeat(300_000) })
      await step('Editing.')
      await tool('edit', { path: 'a.txt' }, { action: 'read', diff })
      await step('Done.')
    },
  ])
  try {
    const turn = await t.send('Change it')
    await t.wait(turn, 'completed')
    const reply = t.reply(turn)
    expect(reply.text).toBe('Looking.\n\nEditing.\n\nDone.')
    expect(reply.operations).toMatchObject([
      { kind: 'read', detail: 'a.txt', status: 'completed', textOffset: 8 },
      { kind: 'search', status: 'completed', hasOutput: true, hasDiff: false },
      { kind: 'edit', status: 'completed', textOffset: 18, hasDiff: true },
    ])
    const [read, grep, edit] = reply.operations ?? []
    if (!read || !grep || !edit) throw Error('Missing operations')
    const output = await t.api.getOperationOutput(read.id)
    expect(output.text).not.toContain('hunter2')
    expect(output.truncated).toBe(false)
    const page = await t.api.getOperationOutput(grep.id, { limit: 10 })
    expect(page).toMatchObject({ truncated: true, nextOffset: 10 })
    expect(t.state.assistant.output(grep.id)?.text.length).toBeLessThanOrEqual(
      outputBound,
    )
    expect(await t.api.getOperationDiff(edit.id)).toEqual(diff)
    for (const range of [{ offset: -1 }, { limit: 1 }, { limit: 65_537 }])
      await expect(
        t.api.getOperationOutput(read.id, range),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(t.api.getOperationOutput(edit.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(t.dispatched).toHaveLength(3)
    expect(t.reported).toHaveLength(3)
  } finally {
    await t.close()
  }
})

test('permissions wait for the user, carry a rejection message and save rules for always', async () => {
  const results: unknown[] = []
  const policy: PermissionPolicy = ({ command }) =>
    t.state.assistant.rules().some((r) => r.pattern === 'rm *')
      ? { effect: 'allow' }
      : {
          effect: 'ask',
          reason: 'Deletes data',
          destructive: true,
          ...(command?.startsWith('rm ') && { rule: 'rm *' }),
        }
  const t = fixture(
    [
      async ({ step, tool }) => {
        await step()
        results.push(await tool('shell', { command: 'rm a' }))
        results.push(await tool('shell', { command: 'rm a' }))
        results.push(await tool('shell', { command: 'git push' }))
        results.push(
          ...(await Promise.all([
            tool('shell', { command: 'rm b' }),
            tool('shell', { command: 'rm c' }),
          ])),
        )
        await step('Finished.')
      },
    ],
    { policy },
  )
  try {
    const turn = await t.send('Clean')
    const first = await t.wait(turn, 'confirmation')
    expect(first).toMatchObject({
      detail: 'rm a',
      reason: 'Deletes data',
      destructive: true,
      rule: 'rm *',
    })
    expect(t.service.background()).toBe(false)
    await expect(
      t.api.confirm(first.confirmationId, 'once', 'no'),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await t.api.confirm(first.confirmationId, 'reject', 'Keep it')
    await expect(
      t.api.confirm(first.confirmationId, 'once'),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const push = await t.wait(turn, 'confirmation')
    expect(push.detail).toBe('git push')
    expect(push.rule).toBeUndefined()
    await expect(
      t.api.confirm(push.confirmationId, 'always'),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await t.api.confirm(push.confirmationId, 'once')
    await until(() => {
      const s = t.stateOf(turn)
      return s?.status === 'confirmation' && s.detail === 'rm b'
    })
    const both = await t.wait(turn, 'confirmation')
    await t.api.confirm(both.confirmationId, 'always')
    await t.wait(turn, 'completed')
    expect(results).toMatchObject([
      { allowed: false, message: 'Keep it' },
      { allowed: false, message: 'The user rejected this action.' },
      { allowed: true },
      { allowed: true },
      { allowed: true },
    ])
    expect(t.reply(turn).operations?.map((op) => op.status)).toEqual([
      'cancelled',
      'failed',
      'completed',
      'completed',
      'completed',
    ])
    expect(await t.api.listPermissionRules()).toMatchObject([
      { action: 'shell', pattern: 'rm *' },
    ])
  } finally {
    await t.close()
  }
})

test('Q3 operations fail with a reason, confirm before changing and keep the turn going', async () => {
  const writes: unknown[] = []
  const results: string[] = []
  // A user definition is outside the project, so saving it is confirmed.
  const key = { kind: 'step', id: 'lint', source: { kind: 'user' } }
  const save = { key, revision: 'r', content: 'new\n' }
  const t = fixture(
    [
      async ({ step, call }) => {
        await step()
        results.push(await call('q3_get_usage_summary', {}))
        results.push(await call('q3_save_definition', save))
        results.push(
          await call('q3_save_definition', {
            content: save.content,
            revision: save.revision,
            key,
          }),
        )
        await step('Explained.')
      },
    ],
    {
      call: async (route) => {
        if (route === 'GET /usage/getSummary')
          throw new AgentFailure('invalid', { reason: 'password=hidden broke' })
        if (route === 'GET /workflow/getDefinition')
          return { key, revision: 'r', content: 'old\n' }
        if (route === 'POST /workflow/saveDefinition') writes.push(route)
        return []
      },
    },
  )
  try {
    const turn = await t.send('Save it')
    const state = await t.wait(turn, 'confirmation')
    expect(state.hasDiff).toBe(true)
    expect(
      (await t.api.getConfirmationDiff(state.confirmationId)).patch,
    ).toContain('+new')
    await t.api.confirm(state.confirmationId, 'once')
    // The reordered duplicate still needs its own decision.
    const again = await t.wait(turn, 'confirmation')
    await t.api.confirm(again.confirmationId, 'reject', 'Enough')
    await t.wait(turn, 'completed')
    expect(writes).toEqual(['POST /workflow/saveDefinition'])
    expect(results[0]).not.toContain('hidden')
    expect(results[1]).toContain('saved')
    expect(results[2]).toContain('Enough')
    expect(t.reply(turn).operations).toMatchObject([
      { status: 'failed', label: 'Check usage' },
      { status: 'completed', hasDiff: true },
      { status: 'cancelled' },
    ])
  } finally {
    await t.close()
  }
})

test('a message sent while a permission is pending joins that turn', async () => {
  const seen: string[] = []
  const t = fixture([
    async ({ step, tool, steers }) => {
      await step()
      await tool('shell', { command: 'make' })
      seen.push(...steers)
      await step('Done.')
    },
  ])
  try {
    const turn = await t.send('Build')
    const asking = await t.wait(turn, 'confirmation')
    const steer = await t.send('Use four jobs')
    expect(steer.turnId).toBe(turn.turnId)
    // The request stays open and is still the one to answer.
    expect(t.stateOf(turn)).toMatchObject({
      confirmationId: asking.confirmationId,
    })
    await t.api.confirm(asking.confirmationId, 'once')
    await t.wait(turn, 'completed')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('Use four jobs')
    expect(t.scripted.turns).toHaveLength(1)
    expect(t.messages().map((m) => m.state.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ])
  } finally {
    await t.close()
  }
})

test('a changed permission setting applies to the next call of the same turn', async () => {
  let mode: 'ask' | 'full' = 'ask'
  const t = fixture(
    [
      async ({ step, tool }) => {
        await step()
        await tool('shell', { command: 'one' })
        await tool('shell', { command: 'two' })
        mode = 'ask'
        await tool('shell', { command: 'three' })
      },
    ],
    {
      policy: () =>
        mode === 'full'
          ? { effect: 'allow' }
          : { effect: 'ask', reason: 'Risky' },
    },
  )
  try {
    const turn = await t.send('Run')
    const first = await t.wait(turn, 'confirmation')
    mode = 'full'
    await t.api.confirm(first.confirmationId, 'once')
    await until(() => {
      const state = t.stateOf(turn)
      return state?.status === 'confirmation' && state.detail === 'three'
    })
    await t.api.stop(turn.turnId)
  } finally {
    await t.close()
  }
})

test('the policy receives the temporary directory the runtime reports', async () => {
  const seen: (string | undefined)[] = []
  const t = fixture(
    [
      async ({ step, tool, host }) => {
        await step()
        await tool('shell', { command: 'one' })
        host.scratch('/private/turn')
        await tool('shell', { command: 'two' })
      },
    ],
    {
      policy: ({ scratch }) => {
        seen.push(scratch)
        return { effect: 'allow' }
      },
    },
  )
  try {
    await t.wait(await t.send('Run'), 'completed')
    expect(seen).toEqual([undefined, '/private/turn'])
  } finally {
    await t.close()
  }
})

test('patch hunks that delete or move files ask beyond a saved edit rule', async () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-patch-'))
  const policy = (mode: 'ask' | 'full') =>
    permissionPolicy({
      mode: async () => mode,
      rules: () => [{ action: 'edit', pattern: join(root, 'a') }],
      paths: () => ({
        projectRoot: root,
        projectState: join(root, '.q3studio', 'state'),
        credentialStores: [],
        stepWorktrees: [],
        settingsFiles: [join(root, '.q3studio', 'config.yaml')],
      }),
    })
  const patch = (...lines: string[]) =>
    ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
  const run = async (patchText: unknown, mode: 'ask' | 'full' = 'ask') =>
    policy(mode)({
      sessionId: 's',
      action: 'edit',
      resources: ['a'],
      input: { patchText },
    })
  try {
    expect(await run(patch('*** Add File: b', '+x'))).toEqual({
      effect: 'allow',
    })
    const removal = patch('*** Delete File: a')
    expect(await run(removal)).toMatchObject({
      effect: 'ask',
      destructive: true,
      reason: 'Deletes files.',
      rule: undefined,
    })
    expect(await run(removal, 'full')).toEqual({ effect: 'allow' })
    const move = (to: string) =>
      patch('*** Update File: a', `*** Move to: ${to}`, '@@', '-x', '+y')
    expect(await run(move('b'))).toEqual({ effect: 'allow' })
    expect(await run(move('../outside'))).toMatchObject({ effect: 'ask' })
    for (const mode of ['ask', 'full'] as const)
      for (const text of [
        move('.q3studio/config.yaml'),
        patch('*** Delete File: .q3studio/config.yaml'),
        patch('*** Delete File: .q3studio/state/project.db'),
      ])
        expect((await run(text, mode)).effect).toBe('deny')
    for (const text of [
      7,
      'nonsense',
      patch('*** Rename File: a'),
      patch('*** Move to: b'),
    ])
      expect((await run(text)).effect).toBe('ask')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a restarted attempt is not steered before it has its prompt', async () => {
  const failing = Promise.withResolvers<void>()
  const starting = Promise.withResolvers<void>()
  const finishing = Promise.withResolvers<void>()
  const prompts: string[] = []
  const steered: string[] = []
  const agent: Agent = {
    start(turn, host) {
      const attempt = prompts.push(turn.prompt)
      async function run() {
        host.session('sdk-1')
        if (attempt === 1) {
          host.delivered()
          await failing.promise
          // Streamed text makes the failure wait for an explicit retry.
          host.text('Partial.')
          throw new AgentFailure('interrupted')
        }
        await starting.promise
        host.delivered()
        await finishing.promise
        host.text('Done.')
      }
      return {
        // The first attempt is ending and takes nothing more.
        async steer(text) {
          if (attempt === 1) return false
          steered.push(text)
          return true
        },
        done: run(),
      }
    },
  }
  const t = fixture([], { agent })
  try {
    const turn = await t.send('Start')
    await until(() => prompts.length === 1)
    await t.send('First addition')
    failing.resolve()
    const held = await t.wait(turn, 'held')
    t.service.retry(held.request.requestId)
    await until(() => prompts.length === 2)
    await t.send('Second addition')
    await Bun.sleep(20)
    expect(steered).toEqual([])
    starting.resolve()
    await until(() => steered.length === 1)
    finishing.resolve()
    await t.wait(turn, 'completed')
    expect(prompts[1]).toContain('First addition')
    expect(steered).toHaveLength(1)
    expect(steered[0]).toContain('Second addition')
    expect(steered[0]).not.toContain('First addition')
  } finally {
    failing.resolve()
    starting.resolve()
    finishing.resolve()
    await t.close()
  }
})

test('a patch cannot hide a protected file from the refusal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'q3-hidden-'))
  const tree = join(root, '.q3studio', 'state', 'worktrees', 'w')
  const step = join(root, 'step-tree')
  const run = async (path: string, patchText: string, mode: 'ask' | 'full') =>
    permissionPolicy({
      mode: async () => mode,
      rules: () => [],
      paths: () => ({
        projectRoot: root,
        projectState: join(root, '.q3studio', 'state'),
        credentialStores: [],
        stepWorktrees: [step],
        settingsFiles: [join(root, '.q3studio', 'config.yaml')],
      }),
    })({
      sessionId: 's',
      action: 'edit',
      resources: [path],
      input: { patchText },
    })
  const patch = (...lines: string[]) =>
    ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
  const update = (path: string, ...context: string[]) =>
    patch(`*** Update File: ${path}`, '@@', ...context, '-a', '+b')
  const forms = (path: string) => [
    update(path, ' *** UART ***'),
    update(path, ' *** Delete File: a'),
    patch('*** Environment ID: env', `*** Add File: ${path}`, '+x'),
    'unreadable',
  ]
  try {
    for (const mode of ['ask', 'full'] as const) {
      for (const path of [
        '.q3studio/config.yaml',
        join(tree, 'a'),
        join(step, 'a'),
      ])
        for (const text of forms(path))
          expect((await run(path, text, mode)).effect).toBe('deny')
      // Content that looks like a header changes nothing.
      const [banner, deletion, environment, unreadable] = forms('a')
      for (const text of [banner, deletion, environment])
        expect(await run('a', text as string, mode)).toEqual({
          effect: 'allow',
        })
      expect((await run('a', unreadable as string, mode)).effect).toBe(
        mode === 'ask' ? 'ask' : 'allow',
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shell working directory resolves from home or the project', async () => {
  const base = mkdtempSync(join(tmpdir(), 'q3-workdir-'))
  const root = join(base, 'project')
  const home = join(base, 'home')
  const settings = [
    join(home, '.q3studio', 'config.yaml'),
    join(root, '.q3studio', 'config.yaml'),
  ]
  const run = async (workdir: string, mode: 'ask' | 'full') => {
    const decision = await permissionPolicy({
      mode: async () => mode,
      rules: () => [],
      paths: () => ({
        projectRoot: root,
        projectState: join(root, '.q3studio', 'state'),
        credentialStores: [],
        stepWorktrees: [],
        settingsFiles: settings,
        // Differs from the real home.
        home,
      }),
    })({
      sessionId: 's',
      action: 'shell',
      resources: [],
      input: { command: 'echo x > config.yaml', workdir },
    })
    return decision.effect
  }
  try {
    for (const directory of [home, root])
      mkdirSync(join(directory, '.q3studio'), { recursive: true })
    for (const mode of ['ask', 'full'] as const) {
      expect(await run('~/.q3studio', mode)).toBe('deny')
      expect(await run('.q3studio', mode)).toBe('deny')
    }
    expect(await run('src', 'ask')).toBe('allow')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('one request covers a command the SDK evaluates in parts', async () => {
  const replies: unknown[] = []
  const evaluated: unknown[] = []
  const command = 'rm a && git push'
  const t = fixture(
    [
      async ({ step, host }) => {
        await step()
        host.toolStart({ id: 'c', name: 'shell', input: { command } })
        for (const resources of [['rm a'], ['git push']])
          await host.evaluate({ action: 'shell', resources }, 'c')
        replies.push(
          ...(await Promise.all(
            ['rm a', 'git push'].map((resource) =>
              host.permission({
                requestId: resource,
                callId: 'c',
                action: 'shell',
                resources: [resource],
              }),
            ),
          )),
        )
        host.toolEnd({ id: 'c', status: 'completed' })
        await step('Done.')
      },
    ],
    {
      policy: (request) => {
        evaluated.push(request.input)
        return { effect: 'ask', reason: 'Risky', rule: 'rm *' }
      },
    },
  )
  try {
    const turn = await t.send('Clean')
    const asked = await t.wait(turn, 'confirmation')
    expect(asked).toMatchObject({ detail: command, rule: 'rm *' })
    await t.api.confirm(asked.confirmationId, 'once')
    await t.wait(turn, 'completed')
    expect(replies).toEqual([{ reply: 'once' }, { reply: 'once' }])
    expect(evaluated).toEqual([{ command }, { command }])
  } finally {
    await t.close()
  }
})

test('full permissions resolve an operation confirmation with its authorization', async () => {
  const writes: unknown[] = []
  const key = { kind: 'step', id: 'lint', source: { kind: 'project' } }
  const t = fixture(
    [
      async ({ step, call }) => {
        await step()
        // Nothing was asked, so another shown conversation changes nothing.
        await t.api.newSession()
        await call('q3_delete_definition', { key, revision: 'r' })
        await step('Deleted.')
      },
    ],
    {
      mode: 'full',
      call: async (route, _input, authorization) => {
        if (route === 'GET /workflow/getDefinition')
          return { key, revision: 'r', content: 'old\n' }
        if (route === 'POST /workflow/deleteDefinition')
          writes.push(authorization?.kind)
        return []
      },
    },
  )
  try {
    const turn = await t.send('Delete lint')
    await t.wait(turn, 'completed')
    expect(writes).toEqual(['assistant_confirmation'])
  } finally {
    await t.close()
  }
})

test('the question tool ends the turn and its answer continues the session', async () => {
  const t = fixture([
    async ({ step, call }) => {
      await step()
      await call('q3_ask_user', { question: 'Which flow?' })
    },
    async ({ step }) => step('Running chip.'),
  ])
  try {
    const turn = await t.send('Run it')
    expect(await t.wait(turn, 'clarification')).toMatchObject({
      question: 'Which flow?',
    })
    expect(t.reply(turn).text).toBe('Which flow?')
    await t.wait(await t.send('chip'), 'completed')
    expect(t.scripted.turns[1]).toMatchObject({
      agentSessionId: 'sdk-1',
      missed: '',
    })
  } finally {
    await t.close()
  }
})

test('the budget holds the next call inside the turn and resumes it', async () => {
  const t = fixture([
    async ({ step }) => {
      await step('One.')
      t.budget.held = true
      await step('Two.')
    },
  ])
  try {
    const turn = await t.send('Go')
    const held = await t.wait(turn, 'held')
    expect(held.request.action).toBe('wait')
    expect(t.dispatched).toHaveLength(1)
    t.service.resumeBudget()
    await Bun.sleep(20)
    expect(t.stateOf(turn)?.status).toBe('held')
    t.budget.held = false
    t.service.resumeBudget()
    await t.wait(turn, 'completed')
    expect(t.scripted.turns).toHaveLength(1)
    expect(t.dispatched).toHaveLength(2)
  } finally {
    await t.close()
  }
})

test('reasoning pins at execution through a budget hold and retry, not when queued', async () => {
  const t = fixture([
    async ({ step }) => {
      await step('Partial.')
      throw new AgentFailure('interrupted')
    },
    async ({ step }) => step('First completes.'),
    async ({ step }) => step('Queued completes.'),
  ])
  try {
    const { id: sessionId } = await t.api.getSession()
    const model = 'team/first'
    await t.api.setReasoning({ sessionId, model, variant: 'high' })
    t.budget.held = true
    const first = await t.send('First')
    await t.wait(first, 'held')
    const queued = await t.send('Next', 'queue')
    expect(queued.state.status).toBe('queued')
    expect(t.scripted.turns).toHaveLength(0)
    await t.api.setReasoning({ sessionId, model, variant: 'low' })
    t.budget.held = false
    t.service.resumeBudget()
    await until(() => {
      const state = t.stateOf(first)
      return state?.status === 'held' && state.request.action === 'retry'
    })
    const retry = await t.wait(first, 'held')
    expect(t.service.retry(retry.request.requestId)).toBe(true)
    await t.wait(first, 'completed')
    await t.wait(queued, 'completed')
    expect(t.scripted.turns.map((turn) => turn.variant)).toEqual([
      'high',
      'high',
      'low',
    ])
  } finally {
    await t.close()
  }
})

test('changing reasoning mid-stream keeps the steered turn and retry pinned', () =>
  checkActiveReasoningChange('team', 'first'))

test('switching connection, model and reasoning mid-stream only affects the queued turn', () =>
  checkActiveReasoningChange('other', 'second'))

async function checkActiveReasoningChange(
  connectionId: string,
  modelId: string,
) {
  const release = Promise.withResolvers<void>()
  const model = 'team/first'
  const nextModel = `${connectionId}/${modelId}`
  const progress = 'Initial progress.'
  const finished = `${progress}\n\nFinished the original answer.`
  let deliveredSteers: string[] = []
  let retrySteers: string[] | undefined
  const t = fixture([
    async ({ host, steers, step }) => {
      await host.beforeCall('primary')
      deliveredSteers = steers
      host.text(progress)
      await release.promise
      await step('Unfinished follow-up after steering.')
      throw new AgentFailure('interrupted')
    },
    async ({ step, steers }) => {
      retrySteers = steers
      await step('Finished the original answer.')
    },
    async ({ step }) => step('Finished the queued answer.'),
  ])
  try {
    const { id: sessionId } = await t.api.getSession()
    await t.api.setReasoning({ sessionId, model, variant: 'high' })
    const first = await t.send('Start the original request')
    await until(() => t.messages().some((item) => item.text === progress))
    const partial = t.reply(first)
    expect(partial).toMatchObject({
      text: progress,
      state: { status: 'running' },
    })

    const queued = await t.send('Run the queued request', 'queue')
    expect(queued.state.status).toBe('queued')
    await t.api.setReasoning({ sessionId, model, variant: 'low' })
    if (nextModel !== model) {
      await t.api.setModel(nextModel)
      await t.api.setReasoning({
        sessionId,
        model: nextModel,
        variant: 'low',
      })
    }
    expect(await t.api.getReasoning(sessionId)).toMatchObject({
      model: nextModel,
      variant: 'low',
    })

    const steer = await t.send('Include this steering detail', 'steer')
    expect(steer).toMatchObject({
      sessionId,
      turnId: first.turnId,
      state: { status: 'running' },
    })
    await until(() => deliveredSteers.length > 0)
    expect(deliveredSteers).toEqual([
      expect.stringContaining('Include this steering detail'),
    ])
    expect(t.scripted.turns).toHaveLength(1)
    expect(t.scripted.turns[0]?.signal.aborted).toBe(false)
    expect(t.reply(first)).toEqual(partial)
    expect(t.stateOf(queued)?.status).toBe('queued')

    release.resolve()
    const held = await t.wait(first, 'held')
    expect(held.request).toMatchObject({
      action: 'retry',
      connectionId: 'team',
      model,
    })
    expect(t.stateOf(queued)?.status).toBe('queued')
    expect(t.scripted.turns).toHaveLength(1)
    expect(t.reply(first).text).toBe(
      `${progress}\n\nUnfinished follow-up after steering.`,
    )
    expect(t.service.retry(held.request.requestId)).toBe(true)
    await t.wait(first, 'completed')
    await t.wait(queued, 'completed')

    expect(t.scripted.turns).toMatchObject([
      {
        connectionId: 'team',
        modelId: 'first',
        variant: 'high',
        prompt: expect.stringContaining('Start the original request'),
      },
      {
        connectionId: 'team',
        modelId: 'first',
        variant: 'high',
        agentSessionId: 'sdk-1',
        prompt: continuation,
      },
      {
        connectionId,
        modelId,
        variant: 'low',
        prompt: expect.stringContaining('Run the queued request'),
      },
    ])
    expect(t.dispatched).toEqual([
      { connectionId: 'team', modelId: 'first' },
      { connectionId: 'team', modelId: 'first' },
      { connectionId: 'team', modelId: 'first' },
      { connectionId, modelId },
    ])
    expect(deliveredSteers).toHaveLength(1)
    expect(retrySteers).toEqual([])
    expect(t.reply(first)).toMatchObject({
      id: partial.id,
      text: finished,
    })
    const { items } = await t.api.listMessages(sessionId)
    expect(items).toHaveLength(5)
    const history = (turn: AssistantTurn) =>
      items
        .filter((item) => item.turnId === turn.turnId)
        .map((item) => item.text)
    const firstHistory = history(first)
    expect(firstHistory.toSorted()).toEqual([
      'Include this steering detail',
      finished,
      'Start the original request',
    ])
    expect(history(queued)).toEqual([
      'Run the queued request',
      'Finished the queued answer.',
    ])
    const next = t.scripted.turns[2]
    if (nextModel === model) {
      expect(next?.agentSessionId).toBe('sdk-1')
    } else {
      expect(next?.agentSessionId).toBeUndefined()
      for (const entry of firstHistory) expect(next?.history).toContain(entry)
    }
  } finally {
    release.resolve()
    await t.close()
  }
}

test('select_model recovery refreshes a held turn using the replacement preference', async () => {
  const t = fixture([
    async () => {
      throw new AgentFailure('invalid')
    },
    async ({ step }) => step('Recovered.'),
  ])
  try {
    const { id: sessionId } = await t.api.getSession()
    await t.api.setModel('team/second')
    await t.api.setReasoning({
      sessionId,
      model: 'team/second',
      variant: 'low',
    })
    await t.api.setModel(null)
    await t.api.setReasoning({
      sessionId,
      model: 'team/first',
      variant: 'high',
    })
    const turn = await t.send('Try model')
    const held = await t.wait(turn, 'held')
    expect(held.request.action).toBe('select_model')
    await t.api.setModel('team/second')
    await t.wait(turn, 'completed')
    const [first, second] = t.scripted.turns
    expect(first).toMatchObject({ modelId: 'first', variant: 'high' })
    expect(second).toMatchObject({ modelId: 'second', variant: 'low' })
  } finally {
    await t.close()
  }
})

test('confirmed withdrawal uses Default in the current dispatch once and persists a notice and preference reset', async () => {
  let listed = ['high']
  const t = fixture(
    [
      async ({ turn, host, step }) => {
        expect(turn.variant).toBe('high')
        host.reasoningReset?.()
        host.reasoningReset?.()
        await step('Done with Default.')
      },
      async ({ step }) => step('Done with Default.'),
    ],
    { variants: async () => listed },
  )
  try {
    const { id: sessionId } = await t.api.getSession()
    const model = 'team/first'
    await t.api.setReasoning({ sessionId, model, variant: 'high' })
    listed = []
    expect((await t.api.getReasoning(sessionId)).variant).toBe('high')
    const turn = await t.send('Use the saved level')
    await t.wait(turn, 'completed')
    expect(t.dispatched).toHaveLength(1)
    expect(t.scripted.turns).toHaveLength(1)
    expect(t.reasoningUpdates).toEqual(['changed'])
    await t.reopen()
    expect(await t.api.getReasoning(sessionId)).toEqual({
      sessionId,
      model,
      variants: [],
      variant: null,
      notice: expect.stringContaining('Using Default'),
    })
    const next = await t.api.newSession()
    expect((await t.api.getReasoning(next.id)).variant).toBeNull()
    await t.wait(await t.send('Use Default now'), 'completed')
    expect(t.scripted.turns[1]).not.toHaveProperty('variant')
    expect(t.dispatched).toHaveLength(2)
  } finally {
    await t.close()
  }
})

test('a late fallback cannot overwrite a same-level reselection or another conversation', async () => {
  const release = Promise.withResolvers<void>()
  const t = fixture([
    async ({ host, step }) => {
      await release.promise
      host.reasoningReset?.()
      await step('Original turn finished.')
    },
  ])
  try {
    const { id: sessionId } = await t.api.getSession()
    const model = 'team/first'
    const set = (variant: string | null) =>
      t.api.setReasoning({ sessionId, model, variant })
    await set('high')
    const turn = await t.send('Pin high')
    await until(() => t.scripted.turns.length === 1)
    await set(null)
    await set('high')
    const next = await t.api.newSession()
    await t.api.setReasoning({ sessionId: next.id, model, variant: 'low' })
    release.resolve()
    await t.wait(turn, 'completed')
    expect(await t.api.getReasoning(next.id)).toMatchObject({ variant: 'low' })
    await t.api.switchSession(sessionId)
    const restored = await t.api.getReasoning(sessionId)
    expect(restored.variant).toBe('high')
    expect(restored).not.toHaveProperty('notice')
    expect(t.reasoningUpdates).toEqual([])
  } finally {
    release.resolve()
    await t.close()
  }
})

test('reasoning catalog replies cannot cross a session, model, abort or detached write', async () => {
  let deferred: ReturnType<typeof Promise.withResolvers<string[]>> | undefined
  const t = fixture([], { variants: async () => deferred?.promise ?? ['low'] })
  try {
    const { id: sessionId } = await t.api.getSession()
    const model = 'team/first'
    const input = { sessionId, model, variant: 'low' }
    const conflict = { code: 'CONFLICT' }
    deferred = Promise.withResolvers<string[]>()
    const reading = t.api.getReasoning(sessionId)
    await t.api.newSession()
    await t.api.switchSession(sessionId)
    deferred.resolve(['low'])
    await expect(reading).rejects.toMatchObject(conflict)
    deferred = Promise.withResolvers<string[]>()
    const writing = t.api.setReasoning(input)
    t.setModel('team/second')
    t.setModel(model)
    deferred.resolve(['low'])
    await expect(writing).rejects.toMatchObject(conflict)
    deferred = Promise.withResolvers<string[]>()
    const abort = new AbortController()
    const aborted = t.api.getReasoning(sessionId, { signal: abort.signal })
    abort.abort()
    deferred.resolve(['low'])
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    await expect(
      t.service.setReasoning(input, undefined, () => {
        throw new Error('Detached')
      }),
    ).rejects.toThrow('Detached')
    deferred = Promise.withResolvers<string[]>()
    const late = t.api.setReasoning(input)
    await t.api.setReasoning({ ...input, variant: null })
    deferred.resolve(['low'])
    await expect(late).rejects.toMatchObject(conflict)
    expect((await t.api.getReasoning(sessionId)).variant).toBeNull()
  } finally {
    await t.close()
  }
})

test('reasoning survives reopen and stale catalog entries can clear without lookup', async () => {
  const boundary = 'x'.repeat(128)
  let catalog = [
    'high',
    'high',
    'High',
    boundary,
    'Default',
    '',
    'a b',
    'x\u009f',
  ]
  let fail = false
  let calls = 0
  const t = fixture([], {
    variants: async () => {
      calls++
      if (fail) throw new Error('Catalog unavailable')
      return catalog
    },
  })
  try {
    const { id: sessionId } = await t.api.getSession()
    const model = 'team/first'
    const set = (variant: string | null) =>
      t.api.setReasoning({ sessionId, model, variant })
    expect(await t.api.getReasoning(sessionId)).toEqual({
      sessionId,
      model,
      variants: ['high', 'High', boundary],
      variant: null,
    })
    for (const variant of ['default', 'a b', 'x'.repeat(129), 'missing'])
      await expect(set(variant)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
    await set(boundary)
    const next = await t.api.newSession()
    expect((await t.api.getReasoning(next.id)).variant).toBe(boundary)
    await t.api.switchSession(sessionId)
    await t.reopen()
    fail = true
    expect(await t.api.getReasoning(sessionId)).toEqual({
      sessionId,
      model,
      variants: [],
      variant: boundary,
    })
    const requests = calls
    await set(null)
    expect(calls).toBe(requests)
    expect((await t.api.getReasoning(sessionId)).variant).toBeNull()
    await t.api.switchSession(next.id)
    expect((await t.api.getReasoning(next.id)).variant).toBe(boundary)
    const defaulted = await t.api.newSession()
    expect((await t.api.getReasoning(defaulted.id)).variant).toBeNull()
    await t.api.switchSession(sessionId)
    fail = false
    catalog = ['low']
    await set('low')
    await t.api.switchSession(next.id)
    t.setModel('team/second')
    t.setModel(model)
    await t.api.switchSession(sessionId)
    expect((await t.api.getReasoning(sessionId)).variant).toBe('low')
  } finally {
    await t.close()
  }
})

test('reasoning reads preview inherited changes without advancing the durable selection', async () => {
  const delayed = Promise.withResolvers<string[]>()
  let delay = false
  const t = fixture([], {
    variants: async () => (delay ? delayed.promise : ['high', 'low']),
  })
  try {
    const { id: sessionId } = await t.api.getSession()
    const first = 'team/first'
    const second = 'team/second'
    await t.api.setModel(second)
    await t.api.setReasoning({ sessionId, model: second, variant: 'low' })
    await t.api.setModel(null)
    await t.api.setReasoning({ sessionId, model: first, variant: 'high' })
    const original = t.state.assistant.reasoning(sessionId)

    delay = true
    const pending = t.api.getReasoning(sessionId).then(
      () => null,
      (error: unknown) => error,
    )
    t.setModel(second, false)
    delayed.resolve(['high'])
    expect(await pending).toMatchObject({ code: 'CONFLICT' })
    expect(t.state.assistant.reasoning(sessionId)).toEqual(original)

    delay = false
    expect(await t.api.getReasoning(sessionId)).toMatchObject({
      model: second,
      variant: 'low',
    })
    expect(t.state.assistant.reasoning(sessionId)).toEqual(original)
    t.service.settingsChanged()
    expect(t.state.assistant.reasoning(sessionId)).toMatchObject({
      model: second,
      variant: 'low',
    })
  } finally {
    delayed.resolve([])
    await t.close()
  }
})

test('provider failures hold and retry in the same SDK session, and a crash fails the turn', async () => {
  const t = fixture([
    async ({ step }) => {
      await step('Partial answer.')
      throw new AgentFailure('interrupted')
    },
    async ({ step }) => {
      await step('Complete answer.')
    },
    async () => {
      throw new AgentFailure('interrupted', {
        reason: 'Assistant worker stopped unexpectedly.',
      })
    },
    async ({ step }) => {
      await step('Back.')
    },
  ])
  try {
    const turn = await t.send('Explain')
    const held = await t.wait(turn, 'held')
    expect(held.request.action).toBe('retry')
    expect(t.service.retry(held.request.requestId)).toBe(true)
    await t.wait(turn, 'completed')
    expect(t.reply(turn).text).toBe('Complete answer.')
    const [first, second] = t.scripted.turns
    expect(second?.agentSessionId).toBe('sdk-1')
    expect(first?.prompt).toContain('Explain')
    expect(second?.prompt).not.toContain('Explain')

    const crashed = await t.send('Again')
    expect(await t.wait(crashed, 'failed')).toMatchObject({
      reason: 'Assistant worker stopped unexpectedly.',
    })
    const after = await t.send('Once more')
    await t.wait(after, 'completed')
    expect(t.scripted.turns[3]?.agentSessionId).toBe('sdk-1')
  } finally {
    await t.close()
  }
})

test('sessions are reused after reopening and seeded for a new connection', async () => {
  const t = fixture([
    async ({ step, tool }) => {
      await step()
      await tool('read', { path: 'a' }, { output: 'REMEMBERED' })
      await step('First.')
    },
    async ({ step }) => step('Second.'),
    async ({ step }) => step('Third.'),
    async ({ step }) => step('Fourth.'),
    async ({ step }) => step('Fresh.'),
  ])
  try {
    await t.wait(await t.send('One'), 'completed')
    await t.reopen()
    await t.wait(await t.send('Two'), 'completed')
    t.setModel('other/model')
    await t.wait(await t.send('Three'), 'completed')
    t.setModel('team/first')
    await t.wait(await t.send('Four'), 'completed')
    await t.api.newSession()
    await t.wait(await t.send('Five'), 'completed')
    const [one, two, three, four, five] = t.scripted.turns
    expect(one?.history).toBe('')
    expect(two).toMatchObject({ agentSessionId: 'sdk-1', missed: '' })
    expect(three?.agentSessionId).toBeUndefined()
    expect(three?.history).toContain('REMEMBERED')
    expect(three?.history).toContain('Second.')
    // The first connection catches up on what the other one did.
    expect(four?.agentSessionId).toBe('sdk-1')
    expect(four?.missed).toContain('Third.')
    expect(four?.missed).not.toContain('Second.')
    expect(five).toMatchObject({ history: '' })
    expect(five?.agentSessionId).toBeUndefined()
  } finally {
    await t.close()
  }
})

test('steered messages join the running turn and Stop ends tools and pending permissions', async () => {
  const release = Promise.withResolvers<void>()
  const seen: string[][] = []
  let signal: AbortSignal | undefined
  const t = fixture([
    async ({ step, steers }) => {
      await step()
      await release.promise
      seen.push([...steers])
      await step('Steered.')
    },
    async ({ step, tool, turn }) => {
      signal = turn.signal
      await step()
      await tool('shell', { command: 'sleep 100' })
    },
  ])
  try {
    const turn = await t.send('Start')
    await until(() => t.dispatched.length === 1)
    const steer = await t.send('Also this')
    expect(steer.turnId).toBe(turn.turnId)
    release.resolve()
    await t.wait(turn, 'completed')
    expect(seen[0]?.[0]).toContain('Also this')
    expect(t.scripted.turns).toHaveLength(1)

    const second = await t.send('Run')
    const asking = await t.wait(second, 'confirmation')
    await t.api.stop(second.turnId)
    expect(t.stateOf(second)?.status).toBe('stopped')
    expect(signal?.aborted).toBe(true)
    expect(t.reply(second).operations).toMatchObject([{ status: 'cancelled' }])
    await expect(
      t.api.confirm(asking.confirmationId, 'once'),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  } finally {
    release.resolve()
    await t.close()
  }
})
