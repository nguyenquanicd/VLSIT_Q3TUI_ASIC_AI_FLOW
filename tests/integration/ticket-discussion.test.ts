import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { FlowKey } from '../../src/api/common'
import type { StepRun } from '../../src/api/execution'
import type {
  Participant,
  SubmitAnswerRequest,
  TicketContext,
} from '../../src/api/tickets'
import { fingerprint } from '../../src/server/artifacts/evidence'
import {
  Hold,
  modelDispatch,
  ticketStepDispatch,
} from '../../src/server/assistant/model'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import {
  type ModelCheckpoint,
  responseBinding,
} from '../../src/server/persistence/model-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import type {
  DiscussionWebCheckpoint,
  Thread,
} from '../../src/server/persistence/ticket-store'
import type { StepWebTransportDependencies } from '../../src/server/runtime/models/step-web-effects'
import {
  ModelFailure,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import { usage } from '../../src/server/runtime/usage'
import { discussion } from '../../src/server/tickets/discussion'
import {
  DiscussionBudgetHold,
  discussionModel,
} from '../../src/server/tickets/discussion-model'
import { discussionWeb } from '../../src/server/tickets/discussion-web'
import {
  askDuringTask,
  askQuestion,
  submitAnswer,
} from '../../src/server/tickets/questions'
import { createStepTicket, tickets } from '../../src/server/tickets/service'
import { settings } from '../../src/server/workspace/settings'
import { prepareWorktree } from '../../src/server/workspace/worktrees'

let root: string
let state: ProjectState
const flow: FlowKey = { source: { kind: 'project' }, id: 'chip' }
const time = '2026-12-18T00:00:00.000Z'
const step = (id: string): Participant => ({
  type: 'step',
  stepId: `chip.${id}`,
})
const user: Participant = { type: 'user' }
function run(id: string, stepId = 'dv', workId = 'work'): StepRun {
  return {
    id,
    executionId: 'exec',
    workId,
    stepId: `chip.${stepId}`,
    revision: 'base',
    worktree: join(root, workId),
    startedAt: time,
    finishedAt: null,
    status: 'waiting',
    freshness: 'fresh',
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'q3-discussion-'))
  state = ProjectState.open(root)
  const steps: ExecutionRecord['state']['steps'] = {}
  for (const id of ['dv', 'rtl', 'lint'])
    steps[`chip.${id}`] = {
      currentRunId: id,
      status: 'waiting',
      freshness: 'fresh',
      reused: false,
    }
  state.executions.start({
    version: 0,
    state: {
      execution: {
        id: 'exec',
        flow,
        mode: 'unattended',
        scope: { type: 'all' },
        status: 'paused',
        startedAt: time,
        finishedAt: null,
        progress: {
          total: 3,
          completed: 0,
          running: 0,
          waiting: 3,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps,
      delegation: [],
    },
    flow: {
      key: flow,
      displayName: 'Chip',
      stages: [],
      artifacts: [],
      dependencies: [{ from: 'chip.rtl', to: 'chip.dv', reason: 'run_after' }],
    },
    target: { branch: 'main', commit: 'base' },
    preview: {
      id: 'plan',
      mode: 'unattended',
      flow,
      scope: { type: 'all' },
      force: false,
      steps: [],
      blockers: [],
    },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    capacity: 2,
    settings: [
      ['turns', { path: ['tickets', 'max_discussion_turns'], value: 2 }],
      ['rounds', { path: ['tickets', 'max_repair_rounds'], value: 2 }],
    ],
    runs: [run('dv'), run('lint', 'lint', 'other'), run('rtl', 'rtl')],
    activities: [],
  })
})
afterEach(() => {
  state.close()
  rmSync(root, { recursive: true, force: true })
})

function thread(id = 'a', limit = 6, parent = false, resultRevision?: string) {
  const stepId = 'dv'
  const record = state.executions.get('exec')
  record.settings = [
    ['turns', { path: ['tickets', 'max_discussion_turns'], value: limit }],
  ]
  state.executions.save(record)
  const source = state.executions.run(stepId)
  const context: TicketContext = {
    stepRunId: source.id,
    workId: source.workId,
    revision: resultRevision ?? source.revision,
  }
  state.tickets.put({
    ticket: {
      id,
      title: 'Reset',
      description: 'Verify reset',
      requester: user,
      recipient: step(stepId),
      blocking: true,
      status: 'in-progress',
      context,
      flow,
      executionId: 'exec',
      createdAt: time,
      updatedAt: time,
      queuedAt: time,
      discussionTurns: 0,
      repairRounds: 0,
      openQuestions: [],
      needsUserReply: false,
      escalation: null,
      evidence: parent
        ? [{ kind: 'step_ticket', id: 'dv' }]
        : resultRevision
          ? [{ kind: 'result', id: source.id, revision: resultRevision }]
          : [{ kind: 'artifact', id: 'rtl', revision: 'source' }],
    },
    messages: [],
    questions: [],
    resolutions: [],
  })
}

const assistant: Participant = { type: 'assistant' }
async function send(actors: Participant[], ticketId = 'a') {
  return tickets(root, state).sendMessage({
    ticketId,
    content: 'Check reset',
    mentions: actors.map((participant) => ({ participant })),
  })
}
async function drain(respond: Parameters<typeof discussion>[1]) {
  const group = discussion(state, respond, () => {})
  try {
    group.scan()
    group.scan()
    for (let i = 0; group.background() && i < 100; i++) await Bun.sleep(2)
    expect(group.background()).toBe(false)
  } finally {
    await group.close()
  }
}

const webPrompt = JSON.stringify({
  instructions: 'Explain the result.',
  discussion: {
    actor: 'chip.dv',
    replyTo: 'web-message',
    ticket: { id: 'a' },
    history: [
      { nativeWeb: { callId: 'ordinary-data' }, feedback: 'data only' },
    ],
  },
})
const searchCall = {
  kind: 'search',
  callId: 'first',
  query: 'reset synchronizer',
}
const fetchCall = {
  kind: 'fetch',
  callId: 'second',
  url: 'https://example.org/',
}
const denied = expect.objectContaining({ code: 'PERMISSION_DENIED' })
const webConflict = expect.objectContaining({ code: 'CONFLICT' })

function webFixture(parent = false) {
  thread('a', 6, parent)
  const current = state.tickets.get('a')
  const { context } = current.ticket
  const head = {
    actor: { type: 'step', stepId: 'chip.dv' },
    messageId: 'web-message',
    status: 'running',
    context,
  } as const
  current.messages.push({
    id: head.messageId,
    ticketId: 'a',
    sender: user,
    recipients: [head.actor],
    content: 'Explain this result.',
    mentions: [],
    answers: [],
    createdAt: time,
    context,
  })
  current.discussion = [head]
  state.tickets.put(current)
  return {
    head,
    source: context,
    ticketId: 'a',
    executionId: 'exec',
    phase: parent ? ('parent' as const) : ('reply' as const),
    basePrompt: webPrompt,
    assignmentScope: 'current assignment',
  }
}

function replaceWeb(checkpoint: DiscussionWebCheckpoint) {
  const latest = state.tickets.get('a')
  const head = latest.discussion?.[0]
  if (!head) throw new Error('Missing fixture head')
  head.web = checkpoint
  state.tickets.put(latest)
}

async function managedDiscussion({
  enabled = true,
  parent = false,
  result = false,
  alternate = false,
}: {
  enabled?: boolean
  parent?: boolean
  result?: boolean
  alternate?: boolean
} = {}) {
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
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
      .toString()
      .trim()
  git('init', '-qb', 'main')
  writeFileSync(join(root, 'evidence.txt'), 'Scoped reset evidence')
  git('add', 'evidence.txt')
  git('commit', '-qm', 'fixture')
  const revision = git('rev-parse', 'HEAD')
  const record = state.executions.get('exec')
  const source = record.runs.find(({ id }) => id === 'dv')
  if (!source) throw Error('Missing source run')
  source.revision = revision
  source.worktree = await prepareWorktree(root, source.workId, revision)
  let alternateRun: StepRun | undefined
  if (alternate) {
    git('commit', '--allow-empty', '-qm', 'alternate base')
    const revision = git('rev-parse', 'HEAD')
    const workId = 'alternate-work'
    alternateRun = {
      ...source,
      id: 'alternate-run',
      workId,
      worktree: await prepareWorktree(root, workId, revision),
      revision,
    }
    record.runs.push(alternateRun)
  }
  record.state.execution.status = 'running'
  record.flow.stages = [
    {
      id: 'chip',
      definition: { ...flow, kind: 'stage' },
      displayName: 'Chip',
      parameters: {},
      steps: ['dv', 'rtl'].map((id) => ({
        id: `chip.${id}`,
        definition: { ...flow, id, kind: 'step' },
        path: '',
        displayName: id,
        parameters: {},
        inputs: [],
        outputs: id === 'rtl' ? ['evidence'] : [],
        modifies: [],
        checks: [],
        gate: 'manual',
        model: 'fixture/model',
        internetAccess: enabled,
        tasks: [
          {
            id: 'inspect',
            type: 'llm',
            outputFormat: 'text',
            read: ['evidence'],
            write: [],
            arguments: {},
            assets: [],
            skills: [],
          },
        ],
        taskFlow: {
          runner: 'builtin',
          invocations: [
            { id: 'inspect', taskId: 'inspect', arguments: {}, next: null },
          ],
        },
      })),
    },
  ]
  if (parent) {
    const stage = record.flow.stages[0]
    const [reporter, recipient] = stage?.steps ?? []
    const position = record.state.steps[source.stepId]
    if (!reporter || !recipient || !stage || !position)
      throw Error('Missing steps')
    reporter.inputs = [
      { id: 'evidence', required: true, invalidateOnChange: true },
    ]
    record.flow.artifacts = [
      {
        id: 'evidence',
        paths: ['evidence.txt'],
        excludes: [],
        source: { kind: 'output', stepId: recipient.id, mode: 'create' },
        modifiers: [],
        consumers: [],
      },
    ]
    const artifact = record.flow.artifacts[0]
    if (!artifact) throw Error('Missing evidence')
    record.inputs = {
      [source.id]: { evidence: fingerprint(source.worktree, artifact) },
    }
    record.documents = [stage.definition, recipient.definition].map((key) => ({
      key,
      readOnly: false,
      displayName: key.id,
      revision: 'definition',
      path: key.kind === 'stage' ? 'STAGE.md' : 'STEP.md',
      content:
        '<!-- SYSTEM PROMPT -->Inspect<!-- /SYSTEM PROMPT -->\n<!-- inspect -->Check reset<!-- /inspect -->',
    }))
    position.status = source.status = 'running'
    state.executions.save(record)
    state.tools.putInvocation({
      id: 'reporter',
      stepRunId: source.id,
      taskId: 'inspect',
      declarationId: 'inspect',
      type: 'llm',
      status: 'running',
      startedAt: time,
      finishedAt: null,
      toolCallIds: [],
    })
    const q = createStepTicket(state, source, 'reporter', {
      title: 'Reset check',
      content: 'Explain the reported reset issue.',
      recipient: recipient.id,
      artifacts: ['evidence'],
      blocking: true,
    })
    const current = state.executions.get('exec')
    current.ticketPasses = [
      { id: q.ticketId, stepId: recipient.id, workId: source.workId },
    ]
    state.executions.save(current)
    return { id: q.ticketId, source, git, alternateRun }
  }
  state.executions.save(record)
  const resultRevision = result ? 'result-revision-not-git-head' : undefined
  if (resultRevision) {
    state.results.put({
      flow,
      workId: source.workId,
      executionId: 'exec',
      approvable: false,
      result: {
        ref: { stepRunId: source.id, revision: resultRevision },
        stepId: source.stepId,
        gate: 'manual',
        outputs: [],
        blockingTickets: [],
        review: { total: 0, remaining: 0, byArtifact: [] },
        approval: null,
        canApprove: false,
        repairStarted: false,
      },
      items: [],
      checks: [],
      evidence: [],
      inputs: {},
    })
  }
  thread('a', 6, false, resultRevision)
  if (alternateRun)
    await tickets(root, state).sendMessage({
      ticketId: 'a',
      content: 'Check reset in the alternate Work.',
      mentions: [{ participant: step('dv'), workId: alternateRun.workId }],
    })
  else await send([step('dv')])
  return { id: 'a', source, git, alternateRun }
}

function webRuntime(id: string) {
  const dns: string[] = []
  const sends: string[] = []
  const hooks: {
    resolve?: () => void
    redirect?: string
  } = {}
  const transport: StepWebTransportDependencies = {
    async resolve(host) {
      dns.push(host)
      const proposal = state.tickets.get(id).discussion?.[0]?.web?.proposal
      if (!proposal) throw Error('DNS started before saving a proposal')
      expect(state.stepWeb.existing(proposal.binding).status).toBe('pending')
      hooks.resolve?.()
      return ['93.184.216.34']
    },
    send(options, receive) {
      expect(options.hostname).toBe('93.184.216.34')
      return Object.assign(new EventEmitter(), {
        end() {
          sends.push(String(options.path))
          const headers = ['content-type', 'text/plain']
          const redirect = hooks.redirect
          if (redirect) {
            delete hooks.redirect
            headers.push('location', redirect)
          }
          receive(
            Object.assign(
              Readable.from([Buffer.from(`Public evidence ${sends.length}`)]),
              {
                statusCode: redirect ? 302 : 200,
                rawHeaders: headers,
                complete: true,
              },
            ) as unknown as IncomingMessage,
          )
        },
        destroy() {},
      }) as unknown as ClientRequest
    },
  }
  return { dns, sends, hooks, transport }
}

function runtimeRespond(
  sender: ModelSend,
  transport?: StepWebTransportDependencies,
) {
  const config = settings(root, root, state)
  return discussionModel(
    state,
    config,
    usage(state, config),
    sender,
    () => {},
    transport,
  )
}

const propose = {
  text: '',
  nativeWeb: { ...fetchCall, kind: 'fetch' as const },
  tokens: { input: 3 },
}
const finalReply = {
  text: '{"content":"Verified explanation."}',
  tokens: { input: 2 },
}

async function runDiscussion(
  id: string,
  respond: Parameters<typeof discussion>[1],
  signal = new AbortController().signal,
) {
  const group = discussion(state, respond, () => {})
  try {
    await group.runTicket(id, signal)
  } finally {
    await group.close()
  }
}

test('assigned STEP reply journals a public fetch, uses fresh selection, and publishes one billed reply against the result revision', async () => {
  const { id, source } = await managedDiscussion({ result: true })
  const { transport, sends, dns, hooks } = webRuntime(id)
  const prompts: string[] = []
  const models: string[] = []
  hooks.redirect = 'https://www.example.org/next'
  hooks.resolve = () => {
    state.models.setStepSelection('exec', source.stepId, {
      model: 'other/follow-up',
      variant: null,
    })
  }
  await runDiscussion(
    id,
    runtimeRespond(
      async ({ nativeWeb, nativeRead, promptKind, prompt, modelId }) => {
        expect(nativeWeb).toBe(true)
        expect(nativeRead).toBeUndefined()
        expect(promptKind).toBe('ticket-step')
        prompts.push(prompt)
        models.push(modelId)
        return prompts.length === 1 ? propose : finalReply
      },
      transport,
    ),
  )
  expect(dns).toEqual(['example.org', 'www.example.org'])
  expect(sends).toEqual(['/', '/next'])
  expect(models).toEqual(['model', 'follow-up'])
  const [first, followUp] = prompts.map((prompt) => JSON.parse(prompt))
  expect(first.discussion.context.revision).toBe('result-revision-not-git-head')
  expect(first).not.toHaveProperty('web_history')
  expect(followUp.web_history).toEqual([
    { nativeWeb: fetchCall, feedback: { result: 'Public evidence 2' } },
  ])
  const stored = state.tickets.get(id)
  expect(stored.ticket.discussionTurns).toBe(1)
  expect(stored.messages.at(-1)?.content).toBe('Verified explanation.')
  expect(stored.discussion).toEqual([])
  const charges = state.usage.executionCalls('exec')
  expect(charges).toHaveLength(2)
  expect(charges.map((call) => call.tokens.input).sort()).toEqual([2, 3])
  expect(
    charges.every(
      (call) => call.owner === 'step' && call.stepRunId === source.id,
    ),
  ).toBe(true)
})

test('an explicit alternate Work uses its own checkout and keeps the ticket result anchored', async () => {
  const { id, source, alternateRun } = await managedDiscussion({
    result: true,
    alternate: true,
  })
  if (!alternateRun) throw Error('Missing alternate Work')
  const { transport, sends } = webRuntime(id)
  const initial = state.tickets.get(id)
  const route = {
    stepRunId: alternateRun.id,
    workId: alternateRun.workId,
    revision: alternateRun.revision,
  }
  expect(alternateRun.revision).not.toBe(source.revision)
  expect(initial.discussion?.[0]?.context).toEqual(route)
  // A different STEP in the same Work must not replace the addressed run.
  const record = state.executions.get('exec')
  record.runs.push({
    ...alternateRun,
    id: 'different-step-in-alternate',
    stepId: 'chip.rtl',
  })
  state.executions.save(record)
  let calls = 0
  await runDiscussion(
    id,
    runtimeRespond(async ({ nativeWeb, prompt }) => {
      expect(nativeWeb).toBe(true)
      const { discussion } = JSON.parse(prompt)
      expect(discussion.context).toEqual(route)
      expect(discussion.ticket.context).toEqual(initial.ticket.context)
      expect(discussion).not.toHaveProperty('result')
      return ++calls === 1 ? propose : finalReply
    }, transport),
  )
  expect(calls).toBe(2)
  expect(sends).toEqual(['/'])
  const latest = state.tickets.get(id)
  expect(latest.ticket.context).toEqual(initial.ticket.context)
  expect(latest.ticket.evidence).toEqual(initial.ticket.evidence)
  expect(latest.ticket.discussionTurns).toBe(1)
  expect(latest.messages.at(-1)?.context).toEqual(route)
  expect(state.usage.executionCalls('exec')).toMatchObject([
    { stepRunId: alternateRun.id },
    { stepRunId: alternateRun.id },
  ])
})

test.each([
  'before web claim',
  'during DNS',
  'between offline response and publication',
] as const)(
  'an alternate Work run replacement %s cannot dispatch or publish the stale run',
  async (window) => {
    const { id, alternateRun, git } = await managedDiscussion({
      result: true,
      alternate: true,
    })
    if (!alternateRun) throw Error('Missing alternate Work')
    const original = state.tickets.get(id)
    expect(original.discussion?.[0]?.context?.stepRunId).toBe(alternateRun.id)
    const replacementRun = { ...alternateRun, id: 'replacement-alternate-run' }
    const { transport, dns, sends, hooks } = webRuntime(id)
    const beforeClaim = window === 'before web claim'
    const duringDNS = window === 'during DNS'
    function replaceRun() {
      const record = state.executions.get('exec')
      record.runs.push(replacementRun)
      state.executions.save(record)
    }
    if (beforeClaim) replaceRun()
    if (duringDNS) hooks.resolve = replaceRun

    let calls = 0
    const respond = runtimeRespond(
      async ({ nativeWeb, prompt }) => {
        calls++
        expect(nativeWeb).toBe(duringDNS ? true : undefined)
        expect(JSON.parse(prompt).discussion.context.stepRunId).toBe(
          alternateRun.id,
        )
        return duringDNS ? propose : finalReply
      },
      beforeClaim || duringDNS ? transport : undefined,
    )
    await runDiscussion(id, async (...args) => {
      const reply = await respond(...args)
      if (window === 'between offline response and publication') replaceRun()
      return reply
    })
    expect(git('-C', alternateRun.worktree, 'rev-parse', 'HEAD')).toBe(
      alternateRun.revision,
    )
    expect(calls).toBe(beforeClaim ? 0 : 1)
    expect(dns).toEqual(duringDNS ? ['example.org'] : [])
    expect(sends).toEqual([])
    const bills = state.usage.executionCalls('exec')
    if (beforeClaim) expect(bills).toEqual([])
    else
      expect(bills).toMatchObject([
        { stepRunId: alternateRun.id, tokens: { input: duringDNS ? 3 : 2 } },
      ])

    const stopped = state.tickets.get(id)
    const q = stopped.questions.find(
      ({ id }) => id === stopped.ticket.escalation?.questionId,
    )
    if (!q) throw Error('Expected stale route guidance')
    expect(q.context).toEqual(original.ticket.context)
    expect(q.evidence).toEqual(original.ticket.evidence)
    const api = tickets(root, state)
    const answer = await api.submitAnswer({
      content: 'Keep the discussion on hold until I submit a new mention.',
      questions: [
        {
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
        },
      ],
    })
    expect(answer.targets[0]?.application).toBe('not_required')
    await runDiscussion(id, respond)
    const saved = state.tickets.get(id)
    expect(saved.ticket.context).toEqual(original.ticket.context)
    expect(saved.ticket.evidence).toEqual(original.ticket.evidence)
    expect(saved.ticket.discussionTurns).toBe(0)
    expect(saved.ticket.repairRounds).toBe(0)
    expect(saved.ticket.escalation).toBeNull()
    expect(saved.discussion).toBeUndefined()
    expect(calls).toBe(beforeClaim ? 0 : 1)
    expect(sends).toEqual([])

    if (beforeClaim) {
      // A distinct, deliberate mention may select the newer run through
      // the normal routing operation; the old trigger was never retargeted.
      await api.sendMessage({
        ticketId: id,
        content: 'Check reset in this new discussion request.',
        mentions: [{ participant: step('dv'), workId: replacementRun.workId }],
      })
      let freshCalls = 0
      await runDiscussion(
        id,
        runtimeRespond(async ({ prompt }) => {
          freshCalls++
          expect(JSON.parse(prompt).discussion.context.stepRunId).toBe(
            replacementRun.id,
          )
          return finalReply
        }),
      )
      expect(freshCalls).toBe(1)
      expect(state.tickets.get(id).ticket.discussionTurns).toBe(1)
    }
  },
)

test.each(['after claim', 'during retry'] as const)(
  'offline alternate-Work origin drift %s stops before sending or billing stale work',
  async (window) => {
    const { id, source, alternateRun } = await managedDiscussion({
      result: true,
      alternate: true,
    })
    if (!alternateRun) throw Error('Missing alternate Work')
    const initial = state.tickets.get(id)
    function supersede() {
      const result = state.results.get(source.id)
      result.result.ref.revision = 'replacement-result'
      state.results.put(result)
    }
    let calls = 0
    const respond = runtimeRespond(async (input) => {
      calls++
      expect(input.nativeWeb).toBeUndefined()
      expect(input.nativeRead).toBeUndefined()
      expect(input.promptKind).toBeUndefined()
      expect(JSON.parse(input.prompt).discussion.context.stepRunId).toBe(
        alternateRun.id,
      )
      if (window === 'during retry' && calls === 1) {
        supersede()
        throw new ModelFailure('retry', new Date().toISOString(), {
          tokens: { input: 7 },
        })
      }
      return finalReply
    })
    const group = discussion(state, respond, () => {})
    try {
      const pending = group.runTicket(id, new AbortController().signal)
      if (window === 'after claim') {
        expect(state.tickets.get(id).discussion?.[0]?.status).toBe('running')
        expect(calls).toBe(0)
        supersede()
      }
      await pending
    } finally {
      await group.close()
    }
    const stopped = state.tickets.get(id)
    const q = stopped.questions.find(
      ({ id }) => id === stopped.ticket.escalation?.questionId,
    )
    if (!q) throw Error('Expected stale result guidance')
    expect(q.context).toEqual({
      ...initial.ticket.context,
      revision: 'replacement-result',
    })
    const answer = await tickets(root, state).submitAnswer({
      content: 'Record the replacement. Do not retry the previous reply.',
      questions: [
        {
          questionId: q.id,
          revision: q.context.revision,
          workId: q.context.workId,
        },
      ],
    })
    expect(answer.targets[0]?.application).toBe('not_required')
    await runDiscussion(id, respond)
    const latest = state.tickets.get(id)
    expect(calls).toBe(window === 'after claim' ? 0 : 1)
    const bills = state.usage.executionCalls('exec')
    if (window === 'after claim') expect(bills).toEqual([])
    else
      expect(bills).toMatchObject([
        { stepRunId: alternateRun.id, tokens: { input: 7 } },
      ])
    expect(latest.discussion).toBeUndefined()
    expect(latest.ticket.context).toEqual(initial.ticket.context)
    expect(latest.ticket.evidence).toEqual(initial.ticket.evidence)
    expect(latest.ticket.discussionTurns).toBe(0)
    expect(latest.ticket.escalation).toBeNull()
  },
)

test.each(['current', 'same-trigger replacement'] as const)(
  'offline ticket retry bills only physical attempts with a %s claim',
  async (mode) => {
    const { id, alternateRun } = await managedDiscussion({
      result: true,
      alternate: true,
    })
    let calls = 0
    let replacement: Thread['discussion']
    await runDiscussion(
      id,
      runtimeRespond(async (input) => {
        expect(input.nativeWeb).toBeUndefined()
        expect(input.nativeRead).toBeUndefined()
        expect(input.promptKind).toBeUndefined()
        if (++calls !== 1) return finalReply
        if (mode === 'same-trigger replacement') {
          const latest = state.tickets.get(id)
          const head = latest.discussion?.[0]
          if (!head) throw Error('Missing claim')
          head.inspection = {
            invocation: 'replacement',
            requestId: crypto.randomUUID(),
            resumeId: crypto.randomUUID(),
            scope: 'replacement scope',
          }
          state.tickets.put(latest)
          replacement = structuredClone(latest.discussion)
        }
        throw new ModelFailure('retry', new Date().toISOString(), {
          tokens: { input: 4 },
        })
      }),
    )
    const latest = state.tickets.get(id)
    const bills = state.usage.executionCalls('exec')
    if (mode === 'current') {
      expect(calls).toBe(2)
      expect(latest.ticket.discussionTurns).toBe(1)
      expect(latest.messages.at(-1)?.context?.stepRunId).toBe(alternateRun?.id)
      expect(bills.map((call) => call.tokens.input).sort()).toEqual([2, 4])
      expect(new Set(bills.map((call) => call.requestId)).size).toBe(1)
    } else {
      expect(calls).toBe(1)
      expect(bills).toMatchObject([{ tokens: { input: 4 } }])
      expect(replacement).toBeDefined()
      expect(latest.discussion).toEqual(replacement)
      expect(latest.ticket.discussionTurns).toBe(0)
      expect(latest.ticket.escalation).toBeNull()
    }
  },
)

test.each([
  'before offline dispatch',
  'during DNS',
  'during DNS with checkout drift',
  'during DNS with further result drift before answer',
  'before publication',
] as const)(
  'superseding the ticket result %s stops a reply routed to an alternate Work',
  async (mode) => {
    const { id, source, alternateRun, git } = await managedDiscussion({
      result: true,
      alternate: true,
    })
    if (!alternateRun) throw Error('Missing alternate Work')
    const initial = state.tickets.get(id)
    const { transport, dns, sends, hooks } = webRuntime(id)
    const result = state.results.get(source.id)
    function supersede(revision: string) {
      result.result.ref.revision = revision
      state.results.put(result)
    }
    const beforeDispatch = mode === 'before offline dispatch'
    const beforePublication = mode === 'before publication'
    const duringDNS = !beforeDispatch && !beforePublication
    if (beforeDispatch) supersede('replacement-result')
    else if (duringDNS) {
      hooks.resolve = () => {
        supersede('replacement-result')
        if (mode === 'during DNS with checkout drift')
          git(
            '-C',
            alternateRun.worktree,
            'commit',
            '--allow-empty',
            '-qm',
            'alternate checkout changed',
          )
      }
    }
    let calls = 0
    const respond = runtimeRespond(
      async () => {
        calls++
        return duringDNS ? propose : finalReply
      },
      beforeDispatch ? undefined : transport,
    )
    await runDiscussion(id, async (...args) => {
      const reply = await respond(...args)
      if (beforePublication) supersede('replacement-result')
      return reply
    })
    expect(calls).toBe(beforeDispatch ? 0 : 1)
    expect(dns).toEqual(duringDNS ? ['example.org'] : [])
    expect(sends).toEqual([])
    const stopped = state.tickets.get(id)
    const q = stopped.questions.find(
      ({ id }) => id === stopped.ticket.escalation?.questionId,
    )
    if (!q) throw Error('Expected discussion guidance')
    expect(q.context).toEqual({
      ...initial.ticket.context,
      revision: 'replacement-result',
    })
    expect(q.evidence).toEqual([
      ...initial.ticket.evidence,
      { kind: 'result', id: source.id, revision: 'replacement-result' },
    ])
    expect(q.content).toContain('separately selected Work')
    expect(q.content).toContain('will not retry')
    const request: SubmitAnswerRequest = {
      content: 'Retain both Works. Do not retry this discussion.',
      questions: [
        {
          questionId: q.id,
          workId: q.context.workId,
          revision: q.context.revision,
        },
      ],
    }
    const api = tickets(root, state)
    if (mode === 'during DNS with further result drift before answer') {
      supersede('third-result')
      await expect(api.submitAnswer(request)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(state.tickets.get(id)).toEqual(stopped)
    } else {
      const answer = await api.submitAnswer(request)
      expect(answer.targets).toMatchObject([
        { application: 'not_required', evidence: q.evidence },
      ])
      expect(state.tickets.get(id).ticket.escalation).toBeNull()
    }
    await runDiscussion(id, respond)
    const latest = state.tickets.get(id)
    expect(latest.ticket.context).toEqual(initial.ticket.context)
    expect(latest.ticket.evidence).toEqual(initial.ticket.evidence)
    expect(latest.ticket.discussionTurns).toBe(0)
    expect(latest.ticket.repairRounds).toBe(0)
    expect(latest.messages.slice(0, initial.messages.length)).toEqual(
      initial.messages,
    )
    expect(latest.discussion).toBeUndefined()
    expect(latest.guidanceId).toBeUndefined()
    expect(calls).toBe(beforeDispatch ? 0 : 1)
    expect(sends).toEqual([])
  },
)

test('a parent fetch and resumed-parent fetch have separate histories and the child never receives either', async () => {
  const { id } = await managedDiscussion({ parent: true })
  const { transport, sends } = webRuntime(id)
  const requests: { web: boolean; prompt: Record<string, unknown> }[] = []
  await runDiscussion(
    id,
    runtimeRespond(async ({ nativeWeb, prompt }) => {
      requests.push({ web: nativeWeb === true, prompt: JSON.parse(prompt) })
      switch (requests.length) {
        case 1:
        case 4:
          return propose
        case 2:
          return {
            ...finalReply,
            text: '{"tool":"run_task","invocation":"inspect"}',
          }
        case 3:
          return { text: 'Child inspection only.', tokens: {} }
        default:
          return finalReply
      }
    }, transport),
  )
  expect(requests.map(({ web }) => web)).toEqual([
    true,
    true,
    false,
    true,
    true,
  ])
  expect(requests[1]?.prompt.web_history).toMatchObject([
    { feedback: { result: 'Public evidence 1' } },
  ])
  expect(requests[2]?.prompt).not.toHaveProperty('web_history')
  expect(requests[2]?.prompt).not.toHaveProperty('historical_findings')
  expect(requests[2]?.prompt).not.toHaveProperty('discussion')
  expect(requests[3]?.prompt).not.toHaveProperty('web_history')
  expect(requests[3]?.prompt.inspection).toMatchObject({
    result: 'Child inspection only.',
  })
  expect(requests[4]?.prompt.web_history).toMatchObject([
    { feedback: { result: 'Public evidence 2' } },
  ])
  expect(sends).toEqual(['/', '/'])
  expect(state.tickets.get(id).ticket).toMatchObject({
    status: 'resolved',
    discussionTurns: 1,
  })
  expect(state.usage.executionCalls('exec')).toHaveLength(5)
})

test.each(['disabled', 'declined', 'no injection'] as const)(
  '%s leaves a fresh assigned reply offline',
  async (mode) => {
    const { id, source } = await managedDiscussion({
      enabled: mode !== 'disabled',
    })
    const { transport, dns } = webRuntime(id)
    if (mode === 'declined') {
      const session = state.models.stepSession(flow, source.stepId)
      state.models.recordStepWebDecision(session, 'exec', 'offline')
    }
    let requests = 0
    await runDiscussion(
      id,
      runtimeRespond(
        async (input) => {
          requests++
          expect(input.nativeWeb).toBeUndefined()
          return finalReply
        },
        mode === 'no injection' ? undefined : transport,
      ),
    )
    expect(requests).toBe(1)
    expect(dns).toEqual([])
    expect(state.tickets.get(id).ticket.discussionTurns).toBe(1)
  },
)

test.each(['checkout', 'consent', 'pass', 'prompt', 'cancel'] as const)(
  '%s drift during DNS cannot send or deliver web feedback',
  async (mode) => {
    const { id, source, git } = await managedDiscussion({
      parent: mode === 'pass',
    })
    const { transport, sends, dns, hooks } = webRuntime(id)
    const controller = new AbortController()
    hooks.resolve = () => {
      if (mode === 'checkout')
        git('-C', source.worktree, 'commit', '--allow-empty', '-qm', 'changed')
      else if (mode === 'consent') {
        const session = state.models.stepSession(flow, source.stepId)
        state.models.recordStepWebDecision(session, 'exec', 'offline')
      } else if (mode === 'pass') {
        const record = state.executions.get('exec')
        delete record.ticketPasses
        state.executions.save(record)
      } else if (mode === 'prompt') {
        const latest = state.tickets.get(id)
        latest.ticket.description = 'New assignment content'
        state.tickets.put(latest)
      } else controller.abort()
    }
    let requests = 0
    await runDiscussion(
      id,
      runtimeRespond(async () => {
        requests++
        return propose
      }, transport),
      controller.signal,
    )
    expect(requests).toBe(1)
    expect(dns).toEqual(['example.org'])
    expect(sends).toEqual([])
    const latest = state.tickets.get(id)
    expect(latest.ticket.discussionTurns).toBe(0)
    if (mode !== 'cancel')
      expect(latest.ticket.escalation?.reason).toContain('interrupted')
  },
)

test('checkout drift after the model returned text prevents atomic publication', async () => {
  const { id, source, git } = await managedDiscussion()
  const { transport, sends } = webRuntime(id)
  let requests = 0
  const respond = runtimeRespond(
    async () => (++requests === 1 ? propose : finalReply),
    transport,
  )
  await runDiscussion(id, async (...args) => {
    const reply = await respond(...args)
    git('-C', source.worktree, 'commit', '--allow-empty', '-qm', 'changed')
    return reply
  })
  expect(sends).toEqual(['/'])
  expect(requests).toBe(2)
  const stored = state.tickets.get(id)
  expect(stored.ticket.discussionTurns).toBe(0)
  expect(
    stored.messages.some(({ content }) => content === 'Verified explanation.'),
  ).toBe(false)
  expect(stored.ticket.escalation?.reason).toContain('interrupted')
})

test.each(['terminal', 'ambiguous', 'no injection'] as const)(
  'reopening a %s web journal never repeats a send',
  async (mode) => {
    const { id } = await managedDiscussion()
    const { transport, sends, dns } = webRuntime(id)
    const controller = new AbortController()
    const settle = state.stepWeb.settle.bind(state.stepWeb)
    let interrupted = false
    state.stepWeb.settle = (...args) => {
      if (mode !== 'ambiguous') settle(...args)
      // Simulate a crash at the receipt commit boundary, including a process
      // that sent the request but could not commit its settlement.
      interrupted = true
      controller.abort()
      if (mode === 'ambiguous') throw Error('Simulated journal interruption')
    }
    await runDiscussion(
      id,
      runtimeRespond(async () => propose, transport),
      controller.signal,
    )
    expect(interrupted).toBe(true)
    expect(state.tickets.get(id).discussion?.[0]?.status).toBe('running')
    state.close()
    state = ProjectState.open(root)
    let resumed = 0
    await runDiscussion(
      id,
      runtimeRespond(
        async ({ prompt }) => {
          resumed++
          expect(JSON.parse(prompt).web_history).toMatchObject([
            { feedback: { result: 'Public evidence 1' } },
          ])
          return finalReply
        },
        mode === 'no injection' ? undefined : transport,
      ),
    )
    expect(dns).toEqual(['example.org'])
    expect(sends).toEqual(['/'])
    const latest = state.tickets.get(id)
    expect(resumed).toBe(mode === 'terminal' ? 1 : 0)
    expect(latest.ticket.discussionTurns).toBe(resumed)
    if (mode !== 'terminal')
      expect(latest.ticket.escalation?.reason).toContain('interrupted')
  },
)

test('a reconnect hold reopens the same pending model request without repeating the effect', async () => {
  const { id } = await managedDiscussion()
  const { transport, sends } = webRuntime(id)
  let requests = 0
  await runDiscussion(
    id,
    runtimeRespond(async () => {
      if (++requests === 1) return propose
      throw new ModelFailure('auth', undefined, { tokens: { input: 1 } })
    }, transport),
  )
  const saved = state.tickets.get(id).discussion?.[0]
  expect(saved?.status).toBe('unavailable')
  expect(saved?.held?.action).toBe('reconnect')
  expect(saved?.web?.history).toHaveLength(1)
  state.close()
  state = ProjectState.open(root)
  const group = discussion(
    state,
    runtimeRespond(async ({ prompt }) => {
      expect(JSON.parse(prompt).web_history).toMatchObject([
        { nativeWeb: fetchCall },
      ])
      return finalReply
    }, transport),
    () => {},
  )
  try {
    group.scan({ connectionId: 'fixture' })
    for (let i = 0; group.background() && i < 200; i++) await Bun.sleep(5)
    expect(group.background()).toBe(false)
  } finally {
    await group.close()
  }
  expect(sends).toEqual(['/'])
  const latest = state.tickets.get(id)
  expect(latest.ticket.discussionTurns).toBe(1)
  const calls = state.usage.executionCalls('exec')
  expect(calls).toHaveLength(3)
  expect(
    calls.filter(({ requestId }) => requestId === saved?.web?.requestId),
  ).toHaveLength(2)
})

test.each([
  ['pending offline', false],
  ['reconnect held', false],
  ['pending offline', true],
  ['reconnect held', true],
] as const)(
  'a %s job with stale result evidence requests answerable guidance (newer drift: %s)',
  async (mode, drift) => {
    const { id, source } = await managedDiscussion({ result: true })
    const { transport, sends, dns } = webRuntime(id)
    const held = mode === 'reconnect held'
    let calls = 0
    const respond = runtimeRespond(
      async () => {
        calls++
        if (held) throw new ModelFailure('auth')
        return finalReply
      },
      held ? transport : undefined,
    )
    if (held) {
      await runDiscussion(id, respond)
      expect(state.tickets.get(id).discussion?.[0]).toMatchObject({
        status: 'unavailable',
        held: { action: 'reconnect', connectionId: 'fixture' },
        web: { phase: 'reply' },
      })
    }
    const original = state.tickets.get(id)
    const result = state.results.get(source.id)
    result.result.ref.revision = 'new-result'
    state.results.put(result)
    const group = discussion(state, respond, () => {})
    try {
      group.scan(held ? { connectionId: 'fixture' } : undefined)
      for (let i = 0; group.background() && i < 200; i++) await Bun.sleep(5)
      expect(group.background()).toBe(false)
    } finally {
      await group.close()
    }
    const latest = state.tickets.get(id)
    expect(latest.discussion).toBeUndefined()
    expect(latest.ticket.discussionTurns).toBe(0)
    expect(latest.ticket.escalation?.reason).toContain('before retrying')
    expect(latest.ticket.escalation?.actions).toBeUndefined()
    const guidance = latest.questions.find(
      (q) => q.id === latest.ticket.escalation?.questionId,
    )
    if (!guidance) throw Error('Missing stale discussion guidance')
    expect(guidance.context).toEqual({
      ...original.ticket.context,
      revision: 'new-result',
    })
    expect(guidance.evidence).toEqual([
      ...original.ticket.evidence,
      { kind: 'result', id: source.id, revision: 'new-result' },
    ])
    expect(guidance.content).toContain(
      `${original.ticket.context.revision} was superseded by new-result`,
    )
    expect(guidance.content).toContain('will not retry')
    if (drift) {
      result.result.ref.revision = 'newer-result'
      state.results.put(result)
    }
    const request: SubmitAnswerRequest = {
      content: 'Record that the old discussion should not be retried.',
      questions: [
        {
          questionId: guidance.id,
          workId: guidance.context.workId,
          revision: guidance.context.revision,
        },
      ],
    }
    const api = tickets(root, state)
    if (drift) {
      await expect(api.submitAnswer(request)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(state.tickets.get(id)).toEqual(latest)
    } else {
      const answer = await api.submitAnswer(request)
      expect(answer.author).toEqual(user)
      expect(answer.intervention).toBeUndefined()
      expect(answer.targets).toEqual([
        {
          ...request.questions[0],
          application: 'not_required',
          evidence: guidance.evidence,
        },
      ])
      const answered = state.tickets.get(id)
      expect(answered.ticket.escalation).toBeNull()
      expect(answered.questions.at(-1)).toMatchObject({
        status: 'answered',
        answer,
      })
    }
    await runDiscussion(id, respond)
    const saved = state.tickets.get(id)
    expect(saved.discussion).toBeUndefined()
    expect(saved.suspended).toBeUndefined()
    expect(saved.guidanceId).toBeUndefined()
    expect(saved.ticket.proposal).toBeUndefined()
    expect(saved.ticket.context).toEqual(original.ticket.context)
    expect(saved.ticket.evidence).toEqual(original.ticket.evidence)
    expect(saved.ticket.discussionTurns).toBe(original.ticket.discussionTurns)
    expect(saved.ticket.repairRounds).toBe(original.ticket.repairRounds)
    expect(saved.resolutions).toEqual(original.resolutions)
    expect(saved.messages.slice(0, original.messages.length)).toEqual(
      original.messages,
    )
    expect(
      state.results.get(source.id, original.ticket.context.revision).result
        .approval,
    ).toBeNull()
    expect(calls).toBe(held ? 1 : 0)
    expect(dns).toEqual([])
    expect(sends).toEqual([])
  },
)

test.each([
  'success',
  'hold',
  'failure',
  'closed failure',
  'request only',
  'inspection only',
] as const)(
  'late web %s leaves a replacement checkpoint intact for the same trigger',
  async (mode) => {
    const { id } = await managedDiscussion({ parent: true })
    const { transport, sends, dns } = webRuntime(id)
    let calls = 0
    let replacement: Thread['discussion']
    await runDiscussion(
      id,
      runtimeRespond(async ({ nativeWeb }) => {
        calls++
        expect(nativeWeb).toBe(true)
        const updated = state.tickets.get(id)
        const head = updated.discussion?.[0]
        if (!head?.web) throw Error('Missing web claim')
        expect(head.web.phase).toBe('parent')
        if (mode === 'request only') {
          head.web.requestId = crypto.randomUUID()
        } else {
          head.inspection = {
            invocation: 'inspect',
            requestId: crypto.randomUUID(),
            resumeId: crypto.randomUUID(),
            scope: 'replacement inspection',
            result: 'replacement result',
          }
          if (mode !== 'inspection only')
            head.web = {
              phase: 'resumed-parent',
              invocationId: crypto.randomUUID(),
              requestId: crypto.randomUUID(),
              scopeDigest: 'f'.repeat(64),
              history: [],
            }
        }
        if (mode === 'closed failure') updated.ticket.status = 'resolved'
        state.tickets.put(updated)
        replacement = structuredClone(updated.discussion)
        if (mode === 'hold') throw new ModelFailure('auth')
        if (mode !== 'success' && mode !== 'request only')
          throw Error('Old request failed')
        return finalReply
      }, transport),
    )
    expect(calls).toBe(1)
    expect(sends).toEqual([])
    expect(dns).toEqual([])
    const latest = state.tickets.get(id)
    expect(replacement).toBeDefined()
    expect(latest.discussion).toEqual(replacement)
    expect(latest.ticket.discussionTurns).toBe(0)
    expect(latest.ticket.escalation).toBeNull()
  },
)

test.each(['publish', 'inspection transition', 'hold'] as const)(
  'a stale offline %s cannot mutate a newly web-bound head',
  async (mode) => {
    const { id } = await managedDiscussion()
    let calls = 0
    let replacement: Thread['discussion']
    await runDiscussion(
      id,
      async (_thread, _message, _actor, _context, _signal, checkpoint) => {
        calls++
        const updated = state.tickets.get(id)
        const head = updated.discussion?.[0]
        if (!head) throw Error('Missing running head')
        head.web = {
          phase: 'reply',
          invocationId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          scopeDigest: 'e'.repeat(64),
          history: [],
        }
        state.tickets.put(updated)
        replacement = structuredClone(updated.discussion)
        if (mode === 'inspection transition')
          checkpoint(undefined, {
            invocation: 'inspect',
            requestId: crypto.randomUUID(),
            resumeId: crypto.randomUUID(),
            scope: 'stale inspection',
          })
        if (mode === 'hold')
          throw new Hold({
            action: 'reconnect',
            requestId: 'stale model',
            model: 'fixture/model',
            connectionId: 'fixture',
            reason: 'Reconnect',
          })
        return { content: 'Stale offline reply' }
      },
    )
    expect(calls).toBe(1)
    const latest = state.tickets.get(id)
    expect(replacement).toBeDefined()
    expect(latest.discussion).toEqual(replacement)
    expect(latest.ticket.discussionTurns).toBe(0)
    expect(latest.ticket.escalation).toBeNull()
  },
)

test('a budget hold blocks the next physical model call and resumes with its one saved result', async () => {
  const { id } = await managedDiscussion()
  const { transport, sends } = webRuntime(id)
  state.usage.setBudget('exec', {
    limit: { currency: 'USD', amount: 1 },
    revision: 'initial',
  })
  let requests = 0
  const model = runtimeRespond(async () => {
    requests++
    return requests === 1
      ? { ...propose, charge: { currency: 'USD', amount: 1 } }
      : finalReply
  }, transport)
  await runDiscussion(id, model)
  const saved = state.tickets.get(id).discussion?.[0]
  expect(saved?.status).toBe('budget')
  expect(saved?.web?.history).toHaveLength(1)
  expect(requests).toBe(1)
  const budget = state.usage.budget('exec')
  if (!budget?.ticketId) throw Error('Expected a budget hold ticket')
  await usage(state).increaseBudget({
    executionId: 'exec',
    ticketId: budget.ticketId,
    revision: budget.revision,
    newLimit: 2,
  })
  await runDiscussion(id, model)
  expect(requests).toBe(2)
  expect(sends).toEqual(['/'])
  expect(state.tickets.get(id).ticket.discussionTurns).toBe(1)
})

test('terminal recovery cannot reset the persisted web request ceiling', async () => {
  const { id } = await managedDiscussion()
  const { transport, sends } = webRuntime(id)
  const controller = new AbortController()
  const settle = state.stepWeb.settle.bind(state.stepWeb)
  state.stepWeb.settle = (...args) => {
    settle(...args)
    controller.abort()
  }
  await runDiscussion(
    id,
    runtimeRespond(async () => {
      const call = state.usage.executionCalls('exec')[0]
      if (!call) throw Error('Missing in-flight usage')
      // Seed distinct previously metered requests, including across parent
      // phases, without creating dozens of identical socket fixtures.
      for (let i = 0; i < 31; i++)
        state.usage.put({
          ...call,
          id: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
        })
      return propose
    }, transport),
    controller.signal,
  )
  expect(sends).toEqual(['/'])
  expect(state.usage.executionCalls('exec')).toHaveLength(32)
  state.close()
  state = ProjectState.open(root)
  let resumed = false
  await runDiscussion(
    id,
    runtimeRespond(async () => {
      resumed = true
      return finalReply
    }, transport),
  )
  expect(resumed).toBe(false)
  expect(sends).toEqual(['/'])
  const latest = state.tickets.get(id)
  expect(latest.ticket.discussionTurns).toBe(0)
  expect(latest.ticket.escalation?.reason).toContain('interrupted')
})

test('Assistant and answer classification never opt in even with an injected transport', async () => {
  const { id, source } = await managedDiscussion()
  const { transport, dns } = webRuntime(id)
  writeFileSync(join(root, 'config.yaml'), 'llm: {model: fixture/model}\n')
  await runDiscussion(
    id,
    runtimeRespond(async () => finalReply, transport),
  )
  await send([assistant], id)
  const q = askQuestion(state, id, {
    asker: step('dv'),
    recipient: user,
    blocking: true,
    content: 'Which reset?',
  })
  submitAnswer(state, {
    content: 'The existing reset.',
    questions: [
      { questionId: q.id, revision: source.revision, workId: source.workId },
    ],
  })
  const requests: string[] = []
  await runDiscussion(
    id,
    runtimeRespond(async (input) => {
      expect(input.nativeWeb).toBeUndefined()
      const body = JSON.parse(input.prompt)
      requests.push(body.discussion.actor)
      return body.discussion.application
        ? {
            text: '{"content":"No change.","application":{"kind":"information"}}',
            tokens: {},
          }
        : finalReply
    }, transport),
  )
  expect(requests).toEqual(['Assistant', 'chip.dv'])
  expect(dns).toEqual([])
  expect(state.tickets.get(id).ticket.discussionTurns).toBe(3)
})

test('discussion web reopens and rebuilds ordered success and error feedback without modifying discussion', () => {
  const scope = webFixture()
  const authorize = (fresh: Thread, prompt: string) =>
    fresh.ticket.id === 'a' &&
    fresh.messages[0]?.id === scope.head.messageId &&
    prompt === webPrompt
  let web = discussionWeb(state, scope, authorize)
  const start = web.begin()
  const first = web.save(start, start.requestId, webPrompt, searchCall)
  const firstEffect = first.proposal
  expect(state.stepWeb.requestIds(start.invocationId)).toEqual([
    start.requestId,
  ])
  expect(web.read(first)).toEqual({
    status: 'unstarted',
    proposal: firstEffect,
  })
  state.close()
  state = ProjectState.open(root)
  web = discussionWeb(state, scope, authorize)
  expect(web.read(first)).toEqual({
    status: 'unstarted',
    proposal: firstEffect,
  })
  const { binding } = firstEffect
  const token = state.stepWeb.reserve(binding, { provider: 'tavily' })
  expect(web.authorizeEffect(first, binding)).toBe(true)
  expect(web.authorizeEffect(first, { ...binding, callId: 'other' })).toBe(
    false,
  )
  state.stepWeb.settle(binding, token, {
    kind: 'result',
    text: 'Untrusted result',
  })
  expect(web.read(first)).toEqual({ status: 'terminal' })
  const second = web.advance(first)
  expect(second.requestId).not.toBe(first.requestId)
  expect(second.invocationId).toBe(first.invocationId)
  expect(() => web.advance(first)).toThrow(webConflict)
  const pair = {
    nativeWeb: searchCall,
    feedback: { result: 'Untrusted result' },
  }
  const continuation = web.read(second)
  if (continuation.status !== 'model') throw new Error('Missing continuation')
  expect(JSON.parse(continuation.prompt)).toEqual({
    ...JSON.parse(webPrompt),
    web_history: [pair],
  })
  expect(() =>
    web.save(second, second.requestId, webPrompt, fetchCall),
  ).toThrow(denied)
  expect(() =>
    web.save(second, first.requestId, continuation.prompt, fetchCall),
  ).toThrow(denied)
  expect(() =>
    web.save(second, second.requestId, continuation.prompt, searchCall),
  ).toThrow(denied)
  expect(() =>
    web.save(second, second.requestId, continuation.prompt, {
      ...fetchCall,
      url: 'http://example.org',
    }),
  ).toThrow(denied)
  const saved = web.save(
    second,
    second.requestId,
    continuation.prompt,
    fetchCall,
  )
  const fetch = saved.proposal.binding
  const hop = state.stepWeb.reserve(fetch, { hop: 0 })
  state.stepWeb.settle(fetch, hop, { kind: 'error', code: 'timeout' })
  const done = web.advance(saved)
  expect(JSON.stringify(done)).not.toContain('Untrusted result')
  expect(JSON.stringify(done)).not.toContain('timeout')
  expect(JSON.stringify(done)).not.toContain(webPrompt)
  state.close()
  state = ProjectState.open(root)
  web = discussionWeb(state, scope, authorize)
  const outcome = web.read(done)
  if (outcome.status !== 'model') throw new Error('Missing replay')
  expect(JSON.parse(outcome.prompt)).toEqual({
    ...JSON.parse(webPrompt),
    web_history: [
      pair,
      { nativeWeb: fetchCall, feedback: { error: 'timeout' } },
    ],
  })
  expect(state.tickets.get('a').ticket.discussionTurns).toBe(0)
  expect(state.tickets.get('a').messages.map(({ content }) => content)).toEqual(
    ['Explain this result.'],
  )
  replaceWeb({ ...done, history: done.history.toReversed() })
  expect(() =>
    web.read({ ...done, history: done.history.toReversed() }),
  ).toThrow(denied)
  const extra = { ...fetch, requestId: crypto.randomUUID() }
  state.stepWeb.bind(extra)
  replaceWeb(done)
  expect(() => web.read(done)).toThrow(denied)
})

test('discussion web rejects changed assignment, phase, prompt and authority without committing', () => {
  const scope = webFixture()
  let permitted = true
  const web = discussionWeb(state, scope, () => permitted)
  const start = web.begin()
  const saved = web.save(start, start.requestId, webPrompt, searchCall)
  const binding = saved.proposal.binding
  state.stepWeb.finish(binding, 0, 'blocked')
  permitted = false
  expect(() => web.advance(saved)).toThrow(denied)
  expect(() => web.authorizeEffect(saved, binding)).toThrow(denied)
  const truthy = () => 1 as unknown as boolean
  const asynchronous = (async () => true) as unknown as () => boolean
  expect(() => discussionWeb(state, scope, truthy).read(saved)).toThrow(denied)
  expect(() => discussionWeb(state, scope, asynchronous).read(saved)).toThrow(
    denied,
  )
  expect(() =>
    discussionWeb(state, { ...scope, phase: 'parent' }, () => true).read(saved),
  ).toThrow(denied)
  expect(() =>
    discussionWeb(
      state,
      { ...scope, basePrompt: `${webPrompt} ` },
      () => true,
    ).read(saved),
  ).toThrow(denied)
  expect(() =>
    discussionWeb(
      state,
      { ...scope, source: { ...scope.source, workId: 'other' } },
      () => true,
    ).read(saved),
  ).toThrow(denied)
  expect(() =>
    discussionWeb(
      state,
      { ...scope, assignmentScope: 'other' },
      () => true,
    ).read(saved),
  ).toThrow(denied)
  const actor = { type: 'step', stepId: 'chip.rtl' } as const
  expect(() =>
    discussionWeb(
      state,
      { ...scope, head: { ...scope.head, actor } },
      () => true,
    ).read(saved),
  ).toThrow(webConflict)
  expect(state.tickets.get('a').discussion?.[0]?.web).toEqual(saved)
  permitted = true
  const advanced = web.advance(saved)
  // A syntactically valid but absent receipt is not historical feedback.
  const changed = {
    ...advanced,
    history: [
      {
        ...saved.proposal,
        binding: { ...binding, requestId: crypto.randomUUID() },
      },
    ],
  }
  replaceWeb(changed)
  expect(() => web.read(changed)).toThrow(denied)
  const omitted = { ...advanced, history: [] }
  replaceWeb(omitted)
  expect(() => web.read(omitted)).toThrow(denied)
  const malformed = { ...advanced, history: [saved.proposal, saved.proposal] }
  replaceWeb(malformed)
  expect(() => web.read(malformed)).toThrow(denied)
})

test('discussion web never returns an existing nonterminal effect for restart after reopen', () => {
  const scope = webFixture()
  let web = discussionWeb(state, scope, () => true)
  const start = web.begin()
  const saved = web.save(start, start.requestId, webPrompt, searchCall)
  const { binding } = saved.proposal
  expect(() => web.advance(saved)).toThrow(denied)
  const token = state.stepWeb.reserve(binding, { provider: 'tavily' })
  state.close()
  state = ProjectState.open(root)
  web = discussionWeb(state, scope, () => true)
  expect(web.read(saved)).toEqual({ status: 'blocked' })
  expect(() => web.advance(saved)).toThrow(denied)
  // Simulate settlement by the original reservation owner.
  state.stepWeb.settle(binding, token, 'rate_limited')
  state.close()
  state = ProjectState.open(root)
  web = discussionWeb(state, scope, () => true)
  expect(web.read(saved)).toEqual({ status: 'blocked' })
  expect(() => web.advance(saved)).toThrow(denied)
  expect(() => web.save(saved, saved.requestId, webPrompt, fetchCall)).toThrow(
    denied,
  )
  expect(state.tickets.get('a').discussion?.[0]?.web).toEqual(saved)
})

test('discussion web does not recreate a missing intent on reopen', () => {
  const scope = webFixture()
  const web = discussionWeb(state, scope, () => true)
  const start = web.begin()
  const saved = web.save(start, start.requestId, webPrompt, searchCall)
  state.close()
  const db = new Database(join(root, '.q3studio', 'state', 'project.sqlite'))
  try {
    db.run(
      'DELETE FROM step_web_intents WHERE invocation_id = ? AND request_id = ?',
      [start.invocationId, start.requestId],
    )
  } finally {
    db.close()
  }
  state = ProjectState.open(root)
  const reopened = discussionWeb(state, scope, () => true)
  expect(() => reopened.read(saved)).toThrow(denied)
  expect(() => reopened.advance(saved)).toThrow(denied)
  expect(() => reopened.authorizeEffect(saved, saved.proposal.binding)).toThrow(
    denied,
  )
  expect(state.stepWeb.requestIds(start.invocationId)).toEqual([])
})

test('resumed parent starts a fresh web lineage only after a completed inspection', () => {
  const scope = webFixture(true)
  const web = discussionWeb(state, scope, () => true)
  const start = web.begin()
  const saved = web.save(start, start.requestId, webPrompt, searchCall)
  state.stepWeb.finish(saved.proposal.binding, 0, 'blocked')
  const previous = web.advance(saved)
  const latest = state.tickets.get('a')
  const inspection = {
    invocation: 'check',
    scope: 'read-scope',
    requestId: 'child',
    resumeId: 'resume',
  }
  const head = latest.discussion?.[0]
  if (!head) throw new Error('Missing fixture head')
  head.inspection = inspection
  state.tickets.put(latest)
  const resumedScope = {
    ...scope,
    phase: 'resumed-parent' as const,
    basePrompt: JSON.stringify({
      instructions: 'Explain',
      inspection: { invocation: 'check', result: 'data' },
    }),
  }
  const child = discussionWeb(
    state,
    { ...resumedScope, head: { ...scope.head, inspection } },
    () => true,
  )
  expect(() => child.begin(previous)).toThrow(denied)
  const completed = { ...inspection, result: 'data' }
  head.inspection = completed
  state.tickets.put(latest)
  expect(() => web.read(previous)).toThrow(webConflict)
  const resumed = discussionWeb(
    state,
    { ...resumedScope, head: { ...scope.head, inspection: completed } },
    () => true,
  )
  const next = resumed.begin(previous)
  expect(next.invocationId).not.toBe(previous.invocationId)
  expect(next.requestId).not.toBe(previous.requestId)
  expect(next.history).toEqual([])
  expect(resumed.read(next)).toEqual({
    status: 'model',
    requestId: next.requestId,
    prompt: resumedScope.basePrompt,
  })
  expect(state.tickets.get('a').discussion?.[0]?.inspection).toEqual(completed)
})

const discussionCharge = {
  owner: 'step',
  executionId: 'exec',
  flow,
  stepId: 'chip.dv',
  stepRunId: 'dv',
  taskInvocationId: 'discussion:reply',
} as const
const discussionPrompt = {
  instructions: 'Reply with findings.',
  step_session_id: 'session',
  discussion: {
    actor: 'chip.dv',
    replyTo: 'message',
    ticket: { id: 'a' },
  },
}
const proposal = {
  callId: 'proposal',
  kind: 'search',
  query: 'Reset timing',
} as const
const billed = {
  tokens: { input: 4, output: 2 },
  charge: { currency: 'USD', amount: 0.5 },
}

test('explicit STEP discussion dispatch returns text or an unexecuted proposal and preserves ordered history', async () => {
  const prompt = JSON.stringify({
    ...discussionPrompt,
    web_history: [
      {
        nativeWeb: { callId: 'earlier', kind: 'search', query: 'Reset checks' },
        feedback: { result: 'External evidence.' },
      },
      {
        nativeWeb: {
          callId: 'next',
          kind: 'fetch',
          url: 'https://example.com/',
        },
        feedback: { error: 'Unavailable' },
      },
    ],
  })
  const text = '{"content":"Reset findings."}'
  let sends = 0
  const dispatch = ticketStepDispatch(
    state,
    usage(state),
    async (input) => {
      expect(input).toMatchObject({
        prompt,
        promptKind: 'ticket-step',
        nativeWeb: true,
        connectionId: 'team',
        modelId: 'vendor/model',
      })
      expect(input).not.toHaveProperty('nativeRead')
      return ++sends === 1
        ? { ...billed, text }
        : { ...billed, text: '', nativeWeb: proposal }
    },
    () => {},
  )
  const signal = new AbortController().signal
  const options = { authorize: (candidate: string) => candidate === prompt }
  expect(
    await dispatch(
      discussionCharge,
      'team/vendor/model',
      prompt,
      signal,
      'text',
      options,
    ),
  ).toEqual({ kind: 'text', text })
  expect(
    await dispatch(
      discussionCharge,
      'team/vendor/model',
      prompt,
      signal,
      'web',
      options,
    ),
  ).toEqual({ kind: 'proposal', nativeWeb: proposal })
  const calls = state.usage.calls()
  expect(calls).toHaveLength(2)
  for (const requestId of ['text', 'web']) {
    expect(calls).toContainEqual(
      expect.objectContaining({
        ...discussionCharge,
        requestId,
        sessionId: state.session.id,
        tokens: billed.tokens,
        cost: { kind: 'reported', charge: billed.charge },
      }),
    )
  }
})

test('malformed, mixed, streamed, read and duplicate ticket replies are rejected but billed', async () => {
  const prompt = JSON.stringify({
    ...discussionPrompt,
    web_history: [
      {
        nativeWeb: { ...proposal, callId: 'used' },
        feedback: { result: 'prior' },
      },
    ],
  })
  const nativeRead = { callId: 'read', path: 'artifact' }
  const attempts = [
    { nativeWeb: { ...proposal, query: 123 } },
    { nativeWeb: [proposal, proposal] },
    { nativeWeb: proposal, text: ' ' },
    { nativeWeb: proposal, chunk: 'Provisional text.' },
    { nativeWeb: proposal, nativeRead },
    { nativeRead },
    { nativeWeb: { ...proposal, callId: 'used' } },
  ]
  for (const [index, { chunk, ...response }] of attempts.entries()) {
    const dispatch = ticketStepDispatch(
      state,
      usage(state),
      async ({ onText }) => {
        if (chunk) onText(chunk)
        return { ...billed, text: '', ...response } as Awaited<
          ReturnType<ModelSend>
        >
      },
      () => {},
    )
    await expect(
      dispatch(
        discussionCharge,
        'team/model',
        prompt,
        new AbortController().signal,
        `invalid-${index}`,
        { authorize: () => true },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  }
  expect(state.usage.calls()).toHaveLength(attempts.length)
  for (const call of state.usage.calls()) {
    expect(call.tokens).toEqual(billed.tokens)
    expect(call.cost).toEqual({ kind: 'reported', charge: billed.charge })
  }
})

test('ticket prompt bytes do not opt in, and explicit dispatch fails closed without exact synchronous authorization', async () => {
  const prompt = JSON.stringify(discussionPrompt)
  const signal = new AbortController().signal
  const dispatch = ticketStepDispatch(
    state,
    usage(state),
    async () => {
      throw new Error('Unauthorized send.')
    },
    () => {},
  )
  for (const authorize of [undefined, () => false, () => 1, async () => true]) {
    await expect(
      dispatch(discussionCharge, 'team/model', prompt, signal, 'denied', {
        authorize: authorize as () => boolean,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  }
  for (const id of ['ordinary-invocation', 'discussion:', 'discussion: ']) {
    await expect(
      dispatch(
        { ...discussionCharge, taskInvocationId: id as `discussion:${string}` },
        'team/model',
        prompt,
        signal,
        'wrong-attribution',
        { authorize: () => true },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  }
  expect(state.usage.calls()).toHaveLength(0)

  const legacy = modelDispatch(
    state,
    usage(state),
    async (input) => {
      expect(input.prompt).toBe(prompt)
      expect(input).not.toHaveProperty('promptKind')
      expect(input).not.toHaveProperty('nativeWeb')
      expect(input).not.toHaveProperty('nativeRead')
      return { ...billed, text: '', nativeWeb: proposal }
    },
    () => {},
  )
  await expect(
    legacy(discussionCharge, 'team/model', prompt, signal, 'legacy'),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(state.usage.calls()).toMatchObject([
    { ...discussionCharge, requestId: 'legacy', tokens: billed.tokens },
  ])
})

test('ticket result is withheld after late assignment revocation or in-flight cancellation without losing usage', async () => {
  for (const cancel of [false, true]) {
    const reply = Promise.withResolvers<Awaited<ReturnType<ModelSend>>>()
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    let assigned = true
    const dispatch = ticketStepDispatch(
      state,
      usage(state),
      () => {
        started.resolve()
        return reply.promise
      },
      () => {},
    )
    const pending = dispatch(
      discussionCharge,
      'team/model',
      JSON.stringify(discussionPrompt),
      controller.signal,
      cancel ? 'cancelled' : 'revoked',
      { authorize: () => assigned },
    )
    await started.promise
    const reason = new Error('Cancelled during send.')
    if (cancel) controller.abort(reason)
    else assigned = false
    reply.resolve({ ...billed, text: '', nativeWeb: proposal })
    if (cancel) await expect(pending).rejects.toBe(reason)
    else
      await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  }
  expect(state.usage.calls()).toHaveLength(2)
  for (const call of state.usage.calls()) {
    expect(call.tokens).toEqual(billed.tokens)
    expect(call.cost).toEqual({ kind: 'reported', charge: billed.charge })
  }
})

test('recipients and quoted text do not trigger models, plain User mentions never ask questions', async () => {
  thread()
  await tickets(root, state).sendMessage({
    ticketId: 'a',
    content: 'Quoted @Assistant',
    recipients: [assistant],
  })
  await send([user])
  expect(state.tickets.pendingDiscussions()).toEqual([])
  const trigger = await send([assistant, assistant])
  let calls = 0
  await drain(async () => {
    calls++
    return { content: 'FYI @User', mentions: ['User'] }
  })
  expect(calls).toBe(1)
  const t = state.tickets.get('a')
  expect(t.ticket.needsUserReply).toBe(false)
  expect(t.messages.at(-1)).toMatchObject({
    sender: assistant,
    replyTo: trigger.id,
    mentions: [{ participant: user }],
  })
})

test('an assigned STEP reply receives only its compacted private findings after reopen', async () => {
  thread()
  const record = state.executions.get('exec')
  record.flow.stages = [
    {
      id: 'chip',
      definition: { ...flow, kind: 'stage' },
      displayName: 'Chip',
      parameters: {},
      steps: ['dv', 'rtl'].map((id) => ({
        id: `chip.${id}`,
        definition: { ...flow, id, kind: 'step' },
        path: '',
        displayName: id,
        parameters: {},
        inputs: [],
        outputs: [],
        modifies: [],
        checks: [],
        gate: 'manual',
        model: 'fixture/model',
        tasks: [
          {
            id: 'review',
            type: 'llm',
            outputFormat: 'text',
            read: ['old-input'],
            write: [],
            arguments: {},
            assets: [],
            skills: [],
          },
        ],
        taskFlow: {
          runner: 'builtin',
          invocations: [
            { id: 'review', taskId: 'review', arguments: {}, next: null },
          ],
        },
      })),
    },
  ]
  state.executions.save(record)
  const source = state.executions.run('dv')
  const response = 'Prior choice: keep reset sequencing deterministic.'
  const origin = {
    step_session_id: state.models.stepSession(flow, source.stepId),
    step: source.stepId,
    flow_execution_id: source.executionId,
    step_run_id: source.id,
    invocation_id: 'ordinary',
    task_id: 'review',
    run_entry: 'review',
    worktree_id: source.workId,
    origin_head_revision: source.revision,
    completed_at: time,
  }
  function seed(invocationId: string, text: string) {
    const finding = { ...origin, invocation_id: invocationId }
    state.tools.putInvocation({
      id: invocationId,
      toolCallIds: [],
      stepRunId: source.id,
      taskId: origin.task_id,
      declarationId: origin.run_entry,
      type: 'llm',
      status: 'completed',
      startedAt: time,
      finishedAt: time,
    })
    const checkpoint: ModelCheckpoint = {
      invocationId,
      requestId: invocationId,
      stepRunId: source.id,
      connectionId: 'fixture',
      modelId: 'model',
      retries: 0,
      prompt: JSON.stringify({
        ...finding,
        kind: 'invocation',
        work_id: source.workId,
        workspace: {
          worktree_id: source.workId,
          head_revision: source.revision,
        },
        assignment: finding,
        access: { read: ['old-input'] },
        evidence: [{ content: 'OLD_RAW_FILE_CANARY' }],
      }),
      text,
    }
    checkpoint.responseBinding = responseBinding(checkpoint)
    state.models.put(checkpoint)
    state.models.rememberFinding(finding, text, text)
    expect(state.models.get(invocationId)?.completedFinding).toBeDefined()
    return { ...finding, response: text }
  }
  const older = seed('distinct', 'Prior choice: document the clock boundary.')
  seed('ordinary', response)
  const latest = seed('ordinary-repeat', response)
  state.models.setStepSelection('exec', 'chip.dv', {
    model: 'other/vendor/reply',
    variant: 'medium',
  })
  state.close()
  state = ProjectState.open(root)

  writeFileSync(join(root, 'config.yaml'), 'llm: {model: fixture/model}\n')
  const config = settings(root, root, state)
  const prompts: string[] = []
  const models: string[][] = []
  const respond = discussionModel(
    state,
    config,
    usage(state, config),
    async ({ prompt, connectionId, modelId, variant }) => {
      prompts.push(prompt)
      models.push([connectionId, modelId, variant ?? 'Default'])
      const decision = JSON.parse(prompt).discussion.application
      return {
        text: JSON.stringify({
          content: 'Reset timing needs current evidence.',
          ...(decision && { application: { kind: 'information' } }),
        }),
        tokens: {},
      }
    },
    () => {},
  )
  await tickets(root, state).sendMessage({
    ticketId: 'a',
    content: 'Not assigned',
    recipients: [step('dv')],
  })
  await drain(respond)
  expect(prompts).toEqual([])
  await send([step('dv'), step('rtl'), assistant])
  await drain(respond)
  expect(prompts.map((prompt) => JSON.parse(prompt).discussion.actor)).toEqual([
    'chip.dv',
    'chip.rtl',
    'Assistant',
  ])
  expect(models).toEqual([
    ['other', 'vendor/reply', 'medium'],
    ['fixture', 'model', 'Default'],
    ['fixture', 'model', 'Default'],
  ])
  const [assigned, ...others] = prompts.map((prompt) => JSON.parse(prompt))
  expect(assigned.historical_findings.items).toEqual([latest, older])
  expect(assigned.discussion).not.toHaveProperty('historical_findings')
  for (const other of others)
    expect(other).not.toHaveProperty('historical_findings')
  expect(prompts[0]).not.toContain('OLD_RAW_FILE_CANARY')
  expect(prompts[0]).not.toContain('old-input')
  const q = askQuestion(state, 'a', {
    asker: step('dv'),
    recipient: user,
    content: 'Which clock?',
    blocking: false,
  })
  submitAnswer(state, {
    content: 'Use clk',
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
  })
  await drain(respond)
  expect(prompts).toHaveLength(4)
  const classification = JSON.parse(prompts[3] ?? '{}')
  expect(classification.discussion.application).toBeDefined()
  expect(classification).not.toHaveProperty('historical_findings')
  const saved = state.tickets.get('a')
  expect(JSON.stringify(saved)).not.toContain(response)
  expect(saved.ticket.proposal).toBeUndefined()
  expect(saved.ticket.repairRounds).toBe(0)
})
test('a step can consult the Assistant once through both a mention and a question', async () => {
  thread()
  await send([step('rtl')])
  const calls: Participant[] = []
  await drain(async (_t, _m, actor) => {
    calls.push(actor)
    return actor.type === 'step'
      ? {
          content: 'Which reset?',
          question: { to: 'Assistant', blocking: false },
          mentions: ['Assistant'],
        }
      : { content: 'Active low' }
  })
  expect(calls).toEqual([step('rtl'), assistant])
  const t = state.tickets.get('a')
  expect(t.ticket.discussionTurns).toBe(2)
  expect(t.questions[0]).toMatchObject({
    status: 'answered',
    answer: { kind: 'information', author: assistant },
  })
  expect(t.ticket.openQuestions).toEqual([])
})
test('a shared limit stops concurrent mentions before the next dispatch and escalates in unattended mode', async () => {
  thread('a', 2)
  await send([step('rtl'), assistant, step('dv')])
  let calls = 0
  await drain(async () => {
    calls++
    return { content: 'Investigating' }
  })
  expect(calls).toBe(2)
  const t = state.tickets.get('a')
  expect(t.ticket.discussionTurns).toBe(2)
  expect(t.ticket.needsUserReply).toBe(true)
  expect(t.ticket.escalation?.reason).toContain('limit')
  expect(state.tickets.pendingDiscussions()).toEqual([])
})
test('Assistant questions wait for the user until explicitly answered', async () => {
  thread()
  await send([assistant])
  await drain(async () => ({
    content: 'Confirm reset?',
    question: { to: 'User', blocking: true },
  }))
  const t = state.tickets.get('a')
  const q = t.questions[0]
  if (!q) throw Error('Missing question')
  expect(t.ticket.needsUserReply).toBe(true)
  expect(q.asker).toEqual(assistant)
  submitAnswer(state, {
    content: 'Yes',
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
  })
  expect(state.tickets.get('a').ticket.needsUserReply).toBe(false)
})
test('direct questions trigger the addressed agent and stay scoped to the chosen worktree', async () => {
  thread()
  askQuestion(state, 'a', {
    asker: user,
    recipient: step('dv'),
    content: 'Ready?',
    blocking: false,
  })
  await tickets(root, state).sendMessage({
    ticketId: 'a',
    content: 'Lint?',
    mentions: [{ participant: step('lint'), workId: 'other' }],
  })
  const contexts: TicketContext[] = []
  await drain(async (_t, _m, _a, c) => {
    contexts.push(c)
    return { content: 'Ready' }
  })
  expect(contexts.map((c) => c.workId)).toEqual(['work', 'other'])
  expect(state.tickets.get('a').questions[0]?.status).toBe('answered')
})
test('a budget hold does not consume a turn or block unrelated tickets', async () => {
  thread()
  thread('b')
  await send([step('dv')])
  await send([assistant], 'b')
  await drain(async (t) => {
    if (t.ticket.id === 'a') throw new DiscussionBudgetHold()
    return { content: 'OK' }
  })
  expect(state.tickets.get('a').ticket.discussionTurns).toBe(0)
  expect(state.tickets.get('a').discussion?.[0]?.status).toBe('budget')
  expect(state.tickets.get('b').ticket.discussionTurns).toBe(1)
  await drain(async () => ({ content: 'Resumed' }))
  expect(state.tickets.get('a').ticket.discussionTurns).toBe(1)
})
test('interrupted dispatch asks for guidance without repeating a possibly paid call', async () => {
  thread()
  await send([assistant])
  const group = discussion(
    state,
    async (_t, _m, _a, _c, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      return { content: 'Too late' }
    },
    () => {},
  )
  group.scan()
  await Bun.sleep(5)
  await group.close()
  state.close()
  state = ProjectState.open(root)
  let called = false
  await drain(async () => {
    called = true
    return { content: 'duplicate' }
  })
  expect(called).toBe(false)
  expect(state.tickets.get('a').ticket.escalation?.reason).toContain(
    'interrupted',
  )
})

test('a late reply for a changed worktree cannot be published', async () => {
  thread()
  await tickets(root, state).sendMessage({
    ticketId: 'a',
    content: 'Lint?',
    mentions: [{ participant: step('lint'), workId: 'other' }],
  })
  await drain(async () => {
    const record = state.executions.get('exec')
    const run = record.runs.find((r) => r.id === 'lint')
    if (!run) throw Error('Missing worktree')
    run.revision = 'replaced'
    state.executions.save(record)
    return { content: 'Obsolete answer' }
  })
  const saved = state.tickets.get('a')
  expect(saved.ticket.discussionTurns).toBe(0)
  expect(saved.messages.some((m) => m.content === 'Obsolete answer')).toBe(
    false,
  )
  expect(saved.ticket.needsUserReply).toBe(true)
})
test('a missing model does not manufacture a question and reconnect only retries the right connection', async () => {
  thread()
  await send([assistant])
  await drain(async () => {
    throw new Hold({
      requestId: 'request',
      connectionId: 'team',
      model: 'team/model',
      reason: 'Reconnect',
      action: 'reconnect',
    })
  })
  expect(state.tickets.get('a').ticket.openQuestions).toEqual([])
  expect(state.tickets.get('a').discussion?.[0]?.held?.connectionId).toBe(
    'team',
  )
  let calls = 0
  const group = discussion(
    state,
    async () => {
      calls++
      return { content: 'OK' }
    },
    () => {},
  )
  try {
    group.scan({ connectionId: 'different' })
    await Bun.sleep(15)
    expect(calls).toBe(0)
    group.scan({ connectionId: 'team' })
    await Bun.sleep(15)
    expect(calls).toBe(1)
    expect(state.tickets.get('a').ticket.discussionTurns).toBe(1)
  } finally {
    await group.close()
  }
})
test('a waiting step and the Assistant cannot create a circular blocking question', () => {
  thread()
  askQuestion(state, 'a', {
    asker: step('rtl'),
    recipient: assistant,
    content: 'Which clock?',
    blocking: true,
  })
  expect(() =>
    askQuestion(state, 'a', {
      asker: assistant,
      recipient: step('rtl'),
      content: 'You decide?',
      blocking: true,
    }),
  ).toThrow(expect.objectContaining({ code: 'BLOCKED' }))
})

test('a human clarification resumes the original question once, without granting Assistant authority', async () => {
  thread()
  const parent = askQuestion(state, 'a', {
    asker: step('rtl'),
    recipient: assistant,
    content: 'Which clock?',
    blocking: true,
  })
  await drain(async () => ({
    content: 'Use system clock?',
    question: { to: 'User', blocking: true },
  }))
  const child = state.tickets.get('a').questions[1]
  if (!child) throw Error('Missing clarification')
  const request: SubmitAnswerRequest = {
    content: 'Yes',
    questions: [
      {
        questionId: child.id,
        workId: child.context.workId,
        revision: child.context.revision,
      },
    ],
  }
  expect(() =>
    submitAnswer(state, request, { kind: 'delegation', id: 'grant' }),
  ).toThrow(expect.objectContaining({ code: 'PERMISSION_DENIED' }))
  submitAnswer(state, request)
  const ids: string[] = []
  await drain(async (_t, m) => {
    ids.push(m.id)
    return { content: 'Use the system clock.' }
  })
  expect(ids).toEqual([parent.messageId])
  const t = state.tickets.get('a')
  expect(t.ticket.openQuestions).toEqual([])
  expect(t.questions[0]?.answer?.author).toEqual(assistant)
  expect(t.questions[1]?.answer?.author).toEqual(user)
})

test('the asking step classifies a clarification without authorizing a repair', async () => {
  thread()
  const q = askQuestion(state, 'a', {
    asker: step('dv'),
    recipient: user,
    content: 'Which clock?',
    blocking: false,
  })
  const answer = submitAnswer(state, {
    content: 'Use clk',
    questions: [
      {
        questionId: q.id,
        workId: q.context.workId,
        revision: q.context.revision,
      },
    ],
  })
  expect(answer.targets[0]?.application).toBe('pending')
  await drain(async (t, m, actor, context) => {
    expect(t.discussion?.[0]?.answerId).toBe(answer.id)
    expect(m.id).toBe(q.messageId)
    expect(actor).toEqual(q.asker)
    expect(context).toEqual(q.context)
    return { content: 'Understood', application: { kind: 'information' } }
  })
  const saved = state.tickets.get('a')
  expect(saved.questions[0]?.answer?.targets[0]?.application).toBe(
    'not_required',
  )
  expect(saved.messages[0]?.answers[0]?.targets[0]?.application).toBe(
    'not_required',
  )
  expect(saved.ticket.repairRounds).toBe(0)
  expect(saved.applications).toBeUndefined()
})

for (const recipient of [assistant, step('lint')])
  test(`task question to ${recipient.type} records the answer in the original thread`, async () => {
    const record = state.executions.get('exec')
    const current = record.state.steps['chip.dv']
    if (!current) throw Error('Missing step')
    current.status = 'running'
    state.executions.save(record)
    const q = askDuringTask(state, state.executions.run('dv'), 'invocation', {
      recipient,
      content: 'Which reset?',
      blocking: true,
    })
    await drain(async (_t, m, actor) => {
      expect(m.questionId).toBe(q.id)
      expect(actor).toEqual(recipient)
      return { content: 'Active low.' }
    })
    const saved = state.tickets.get(q.ticketId)
    expect(saved.questions[0]?.answer).toMatchObject({
      author: recipient,
      content: 'Active low.',
    })
    expect(saved.ticket.blocking).toBe(false)
    expect(saved.ticket.openQuestions).toEqual([])
  })

function stepIssue() {
  thread()
  const initial = state.tickets.get('a')
  initial.ticket.evidence.unshift({
    kind: 'step_ticket',
    id: 'inv',
    revision: 'base',
  })
  initial.ticket.requester = step('dv')
  initial.ticket.recipient = step('rtl')
  // Use a new ticket so the requester remains immutable.
  initial.ticket.id = 'report'
  initial.ticket.status = 'open'
  state.tickets.put(initial)
  const issue = askQuestion(state, 'report', {
    asker: step('dv'),
    recipient: step('rtl'),
    blocking: true,
    content: 'Why did reset fail?',
    evidence: [{ kind: 'model_question', id: 'inv', revision: 'base' }],
  })
  return issue
}

test('a paused ticket needs scheduler dispatch and never repeats an interrupted request automatically', async () => {
  const issue = stepIssue()
  let attempts = 0
  let scans = 0
  const group = discussion(
    state,
    async (_t, _m, _a, _c, signal) => {
      attempts++
      if (attempts === 1)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      return { content: 'Explanation' }
    },
    () => {},
    () => {
      scans++
    },
  )
  try {
    group.scan()
    expect(scans).toBe(1)
    expect(attempts).toBe(0)
    const controller = new AbortController()
    const work = group.runTicket(issue.ticketId, controller.signal)
    expect(attempts).toBe(1)
    controller.abort()
    await work
    const signal = new AbortController().signal
    await group.runTicket(issue.ticketId, signal)
    expect(attempts).toBe(1)
    const thread = state.tickets.get(issue.ticketId)
    const q = thread.questions.find(
      (q) => q.id === thread.ticket.escalation?.questionId,
    )
    if (!q) throw Error('Missing interruption guidance')
    expect(state.tickets.stepQueue('exec')[0]?.status).toBeNull()
    submitAnswer(state, {
      content: 'Retry the investigation',
      questions: [
        {
          questionId: q.id,
          revision: q.context.revision,
          workId: q.context.workId,
        },
      ],
    })
    expect(state.tickets.stepQueue('exec')[0]?.status).toBe('pending')
    await group.runTicket(issue.ticketId, signal)
    expect(attempts).toBe(2)
    expect(state.tickets.stepQueue('exec')).toEqual([])
  } finally {
    await group.close()
  }
})

test('a step investigation retains its original question while the recipient asks for clarification', async () => {
  const issue = stepIssue()
  await drain(async (t) => {
    expect(t.ticket.status).toBe('in-progress')
    return { content: 'Active low?', question: { to: 'User', blocking: true } }
  })
  const clarification = state.tickets.get('report').questions[1]
  if (!clarification) throw Error('Missing clarification')
  submitAnswer(state, {
    content: 'Yes',
    questions: [
      {
        questionId: clarification.id,
        workId: clarification.context.workId,
        revision: clarification.context.revision,
      },
    ],
  })
  await drain(async (_t, m, actor) => {
    expect(actor).toEqual(step('rtl'))
    expect(m.questionId).toBe(issue.id)
    return { content: 'The test uses the wrong polarity.' }
  })
  const saved = state.tickets.get('report')
  expect(saved.ticket.status).toBe('resolved')
  const answer = saved.questions[0]?.answer
  if (!answer) throw Error('Missing investigation answer')
  expect(saved.resolutions[0]?.answerIds).toEqual([answer.id])
  expect(saved.ticket.repairRounds).toBe(0)
})

test('extending a discussion after restart resumes only the queued participant and preserves the count', async () => {
  thread('a', 2)
  await send([step('rtl'), assistant, step('dv')])
  const responders: Participant[] = []
  const respond: Parameters<typeof discussion>[1] = async (
    _thread,
    _message,
    actor,
  ) => {
    responders.push(actor)
    return { content: 'Checking' }
  }
  await drain(respond)
  const escalation = state.tickets.get('a').ticket.escalation
  if (!escalation) throw Error('Expected escalation')
  expect(escalation.actions).toEqual(['extend'])
  state.close()
  state = ProjectState.open(root)
  const q = await tickets(root, state).getQuestion(escalation.questionId)
  const target = {
    questionId: q.id,
    workId: q.context.workId,
    revision: q.context.revision,
  }
  const content = 'Continue investigation'
  expect(() =>
    submitAnswer(state, {
      content,
      questions: [target],
      intervention: { kind: 'extend', attempts: 0 },
    }),
  ).toThrow()
  expect(() =>
    submitAnswer(state, {
      content,
      questions: [target],
      intervention: { kind: 'verify' },
    }),
  ).toThrow()
  expect(() =>
    submitAnswer(
      state,
      {
        content,
        questions: [target],
        intervention: { kind: 'extend', attempts: 2 },
      },
      { kind: 'delegation', id: 'grant' },
    ),
  ).toThrow()
  submitAnswer(state, {
    content,
    questions: [target],
    intervention: { kind: 'extend', attempts: 2 },
  })
  await drain(respond)
  expect(responders).toEqual([step('rtl'), assistant, step('dv')])
  expect(state.tickets.get('a').ticket).toMatchObject({
    discussionTurns: 3,
    repairRounds: 0,
    escalation: null,
  })
  await send([assistant])
  await drain(respond)
  expect(state.tickets.get('a').ticket.discussionTurns).toBe(4)
  expect(state.tickets.get('a').ticket.escalation?.actions).toEqual(['extend'])
})
