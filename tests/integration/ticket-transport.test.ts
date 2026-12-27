import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubmitAnswerRequest, Ticket } from '../../src/api/tickets'
import { connectProject } from '../../src/api/transport/project-client'
import { ticketRequest } from '../../src/server/application/ticket-requests'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  askQuestion,
  checkLimits,
  save,
} from '../../src/server/tickets/questions'
import { initializeProject } from '../../src/server/workspace/project'
import { restoreUserHome } from '../fixtures/home'
import { flow as fixtureFlow, setup, until } from './runtime-fixture'

const flow = { id: 'test', source: { kind: 'project' as const } }
const context = { stepRunId: 'run', workId: 'work', revision: 'rev' }
const feedback = {
  context,
  target: { kind: 'step' as const },
  intent: 'discuss' as const,
  content: 'Check the reset.',
}
const ticketId = 'ticket+1'
const target = { questionId: 'question', workId: 'work', revision: 'rev' }

function unexpected(): never {
  throw Error('Unexpected service call')
}

test('ticket requests validate the complete decision before dispatch', async () => {
  const service = {
    tickets: {
      listTickets: unexpected,
      getTicket: unexpected,
      createFeedback: unexpected,
      decideFeedback: unexpected,
      listParticipants: unexpected,
      listMessages: unexpected,
      sendMessage: unexpected,
      getQuestion: unexpected,
      getResolution: unexpected,
      submitAnswer: unexpected,
    },
    review: { previewRepair: unexpected, confirmRepair: unexpected },
  }
  const cases: [string, unknown][] = [
    ['GET /tickets/listMessages', { flow, ticketId }],
    ['GET /tickets/listMessages', {}],
    ['GET /tickets/listTickets', { flow, limit: 501 }],
    ['GET /tickets/listTickets', { flow, status: 'closed' }],
    [
      'POST /tickets/createFeedback',
      { ...feedback, selection: { kind: 'lines', first: 2, last: 1 } },
    ],
    ['POST /tickets/createFeedback', { ...feedback, target: { kind: 'log' } }],
    [
      'POST /tickets/createFeedback',
      {
        ...feedback,
        target: {
          kind: 'output',
          artifactId: 'a',
          artifactRevision: 'v',
          path: '../x',
        },
      },
    ],
    [
      'POST /tickets/decideFeedback',
      { ticketId, context, outcome: 'repair', reason: ' ' },
    ],
    [
      'POST /tickets/sendMessage',
      { ticketId, content: 'reply', sender: { type: 'assistant' } },
    ],
    [
      'POST /tickets/sendMessage',
      {
        ticketId,
        content: 'reply',
        mentions: [{ participant: { type: 'step', stepId: 'short' } }],
      },
    ],
    ['POST /tickets/submitAnswer', { content: 'yes', questions: [] }],
    [
      'POST /tickets/submitAnswer',
      { content: 'yes', questions: [target, target] },
    ],
    [
      'POST /tickets/submitAnswer',
      { content: 'yes', questions: [target, { questionId: 'other' }] },
    ],
    [
      'POST /tickets/submitAnswer',
      {
        content: 'yes',
        questions: [target],
        authorization: { kind: 'step', id: 'other' },
      },
    ],
    ['GET /review/previewRepair', {}],
    [
      'POST /review/confirmRepair',
      { previewId: 'plan', affectedRuns: 'continue' },
    ],
  ]
  const route = 'POST /tickets/submitAnswer'
  const request = { content: 'Authorize another attempt.', questions: [target] }
  for (const intervention of [
    null,
    { kind: 'retry' },
    { kind: 'extend' },
    ...[0, 101, 1.5, '1'].map((attempts) => ({ kind: 'extend', attempts })),
    { kind: 'extend', attempts: 1, commit: 'a'.repeat(40) },
    { kind: 'verify', attempts: 1 },
    ...[
      null,
      'HEAD',
      'a'.repeat(39),
      'a'.repeat(41),
      'g'.repeat(40),
      'a'.repeat(63),
      'a'.repeat(65),
    ].map((commit) => ({ kind: 'verify', commit })),
  ])
    cases.push([route, { ...request, intervention }])
  const verify = { kind: 'verify' }
  cases.push(
    [route, { ...request, intervention: verify, content: ' ' }],
    [
      route,
      {
        ...request,
        intervention: verify,
        questions: [target, { ...target, questionId: 'other' }],
      },
    ],
  )
  for (const [route, input] of cases)
    await expect(ticketRequest(route, input, service)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
  for (const intervention of [
    { kind: 'extend', attempts: 1 },
    { kind: 'extend', attempts: 100 },
    { kind: 'verify' },
    { kind: 'verify', commit: 'A'.repeat(40) },
    { kind: 'verify', commit: 'b'.repeat(64) },
  ] as const) {
    const input = { ...request, intervention }
    await ticketRequest(route, input, {
      ...service,
      tickets: {
        ...service.tickets,
        async submitAnswer(parsed: SubmitAnswerRequest) {
          expect(parsed).toMatchObject(input)
          return {
            id: 'answer',
            author: { type: 'user' },
            authorization: null,
            kind: 'decision',
            content: parsed.content,
            createdAt: new Date().toISOString(),
            targets: [{ ...target, application: 'not_required' }],
            intervention: parsed.intervention,
          }
        },
      },
    })
  }
})

function seedExecution(state: ProjectState, root: string, now: string) {
  const scope = { type: 'all' as const }
  const stepId = 'rtl.lint'
  const grant = {
    stepId,
    gate: 'manual',
    approval: false,
    questions: false,
  } as const
  state.executions.start({
    flow: {
      key: flow,
      displayName: 'Test',
      stages: [],
      dependencies: [],
      artifacts: [],
    },
    target: { branch: 'main', commit: context.revision },
    settingsHash: 'settings',
    definitionsHash: 'definitions',
    capacity: 1,
    version: 0,
    activities: [],
    preview: {
      id: 'preview',
      mode: 'default',
      flow,
      scope,
      force: false,
      blockers: [],
      steps: [{ ...grant, action: 'run' }],
    },
    state: {
      execution: {
        id: 'execution',
        flow,
        scope,
        mode: 'default',
        status: 'waiting',
        startedAt: now,
        finishedAt: null,
        progress: {
          total: 1,
          waiting: 1,
          completed: 0,
          running: 0,
          blocked: 0,
          failed: 0,
          pending: 0,
          paused: 0,
          skipped: 0,
        },
      },
      steps: {
        [stepId]: {
          status: 'waiting',
          freshness: 'missing',
          currentRunId: context.stepRunId,
          reused: false,
        },
      },
      delegation: [grant],
    },
    runs: [
      {
        id: context.stepRunId,
        executionId: 'execution',
        stepId,
        workId: context.workId,
        revision: context.revision,
        worktree: root,
        status: 'waiting',
        freshness: 'missing',
        startedAt: now,
        finishedAt: null,
      },
    ],
  })
}

test.skipIf(process.platform !== 'linux')(
  'ticket snapshots omit thread data and observers can only inspect discussions',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'q3-ticket-ipc-'))
    const previous = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = join(root, 'home')
    try {
      const project = await initializeProject(root)
      const state = ProjectState.open(root)
      const socket = join(root, 'server.sock')
      const server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        unexpected,
      )
      const clients: Awaited<ReturnType<typeof connectProject>>[] = []
      try {
        const now = new Date().toISOString()
        const ticket: Ticket = {
          id: ticketId,
          title: 'Reset review',
          description: 'Discussion details',
          flow,
          executionId: 'execution',
          context,
          status: 'open',
          requester: { type: 'user' },
          recipient: { type: 'step', stepId: 'rtl.lint' },
          createdAt: '2020-01-02T00:00:00.000Z',
          updatedAt: '2020-01-02T00:00:00.000Z',
          blocking: true,
          needsUserReply: false,
          queuedAt: null,
          discussionTurns: 0,
          repairRounds: 0,
          openQuestions: [],
          evidence: [],
          escalation: null,
        }
        for (const entry of [
          { ...ticket, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: now },
          { ...ticket, id: 'done', status: 'done' as const },
          { ...ticket, id: 'optional', blocking: false },
        ]) {
          state.tickets.put({
            ticket: entry,
            messages: [],
            questions: [],
            resolutions: [],
          })
        }
        const manager = await connectProject(socket)
        clients.push(manager)
        const observer = await connectProject(socket)
        clients.push(observer)
        seedExecution(state, root, now)
        expect((await observer.getSnapshot()).pendingTickets).toEqual([
          {
            id: ticketId,
            title: ticket.title,
            flow,
            executionId: ticket.executionId,
            status: 'open',
            blocking: true,
            needsUserReply: false,
          },
        ])
        expect((await observer.tickets.getTicket(ticketId)).description).toBe(
          ticket.description,
        )
        const first = await observer.tickets.listTickets({ flow, limit: 2 })
        expect(first.items.map((t) => t.id)).toEqual([ticketId, 'optional'])
        expect(first.nextCursor).toBe('optional')
        const last = await observer.tickets.listTickets({
          flow,
          cursor: first.nextCursor,
          limit: 2,
        })
        expect(last.items.map((t) => t.id)).toEqual(['done'])
        expect(last.nextCursor).toBeUndefined()
        const open = await observer.tickets.listTickets({
          flow,
          status: 'open',
        })
        expect(open.items.map((t) => t.id)).toEqual([ticketId, 'optional'])
        expect(
          (await observer.tickets.listMessages({ ticketId })).items,
        ).toEqual([])
        expect(await observer.tickets.getResolution(ticketId)).toBeNull()
        const denied = { code: 'PERMISSION_DENIED' }
        await expect(
          observer.tickets.createFeedback(feedback),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.tickets.sendMessage({ ticketId, content: 'reply' }),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.tickets.submitAnswer({
            content: 'yes',
            questions: [target],
          }),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.tickets.decideFeedback({
            ticketId,
            context,
            outcome: 'repair',
            reason: 'fix',
          }),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.review.previewRepair(ticketId),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.review.confirmRepair({ previewId: 'plan' }),
        ).rejects.toMatchObject(denied)
        expect(state.tickets.get(ticketId).messages).toEqual([])

        const { id, recipient, requester } =
          state.tickets.get('optional').ticket
        const question = askQuestion(state, id, {
          asker: recipient,
          recipient: requester,
          content: 'Confirm reset polarity?',
          blocking: true,
        })
        const selected = { ...target, questionId: question.id }
        const worktree = {
          workId: context.workId,
          path: root,
          revision: context.revision,
        }
        expect(await observer.tickets.listParticipants(id)).toEqual([
          { participant: requester, worktrees: [] },
          { participant: { type: 'assistant' }, worktrees: [] },
          { participant: recipient, worktrees: [worktree] },
        ])
        const reply = {
          ticketId: id,
          replyTo: question.messageId,
          content: 'Please check the reset waveform.',
          recipients: [recipient],
        }
        await expect(
          manager.tickets.sendMessage({ ...reply, ticketId }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
        await expect(
          manager.tickets.sendMessage({
            ...reply,
            mentions: [{ participant: recipient, workId: 'missing' }],
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        const sent = await manager.tickets.sendMessage(reply)
        expect(sent).toMatchObject({
          ...reply,
          sender: requester,
          context,
          mentions: [],
          answers: [],
        })
        expect((await observer.tickets.getQuestion(question.id)).status).toBe(
          'open',
        )
        expect(
          (await observer.getSnapshot()).pendingTickets.some(
            (t) => t.id === id,
          ),
        ).toBe(true)
        const updates: string[][] = []
        const unsubscribe = observer.subscribe((event) => {
          if (event.type === 'project.changed') updates.push(event.areas)
        })
        const answer = await manager.tickets.submitAnswer({
          content: 'Active low',
          questions: [selected],
        })
        expect(answer.author).toEqual({ type: 'user' })
        expect(answer.targets).toMatchObject([
          { ...selected, application: 'pending' },
        ])
        for (let n = 0; !updates.length && n < 100; n++) await Bun.sleep(10)
        unsubscribe()
        expect(updates.flat()).toContain('tickets')
        expect(
          (await observer.tickets.getQuestion(question.id)).answer?.id,
        ).toBe(answer.id)
        const thread = await observer.tickets.listMessages({ ticketId: id })
        expect(thread.items).toHaveLength(2)
        expect(thread.items[1]).toEqual(sent)
        expect(thread.items[0]?.answers[0]?.id).toBe(answer.id)
        const feed = await observer.tickets.listMessages({ flow })
        expect(feed.items).toEqual(thread.items)
        await expect(
          observer.tickets.listMessages({ ticketId: 'missing' }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })
        expect(
          (await observer.getSnapshot()).pendingTickets.some(
            (t) => t.id === id,
          ),
        ).toBe(false)
        await expect(
          manager.tickets.submitAnswer({
            content: 'Changed',
            questions: [selected],
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        const limited = state.tickets.get(ticketId)
        limited.ticket.repairRounds = 5
        checkLimits(state, limited, context)
        save(state, limited)
        const { escalation } = await observer.tickets.getTicket(ticketId)
        if (!escalation) throw Error('Missing limit escalation')
        expect(escalation.actions).toEqual(['extend'])
        const request: SubmitAnswerRequest = {
          questions: [{ ...target, questionId: escalation.questionId }],
          content: 'Authorize one more attempt.',
          intervention: { kind: 'extend', attempts: 1 },
        }
        await expect(
          observer.tickets.submitAnswer(request),
        ).rejects.toMatchObject(denied)
        const granted = await manager.tickets.submitAnswer(request)
        expect(granted.intervention).toEqual(request.intervention)
        expect(
          (await observer.tickets.getQuestion(escalation.questionId)).answer,
        ).toEqual(granted)
        const done = state.tickets.get('done')
        const resolution = {
          ticketId: 'done',
          answerIds: [],
          summary: 'Accepted',
          evidence: [{ kind: 'check', id: 'reset' }],
          repair: null,
          verification: null,
        }
        done.resolutions.push(resolution)
        state.tickets.put(done)
        expect(await observer.tickets.getResolution('done')).toEqual(resolution)
        done.resolutions.push({
          ...resolution,
          evidence: [{ kind: 'check', id: '' }],
        })
        state.tickets.put(done)
        await expect(
          observer.tickets.getResolution('done'),
        ).rejects.toMatchObject({
          code: 'UNAVAILABLE',
        })
      } finally {
        await Promise.allSettled(clients.map((c) => c.close()))
        await server.stop(true)
        state.close()
      }
    } finally {
      restoreUserHome(previous)
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'an implicit STEP mention uses the original retained Work until its discussion is done',
  async () => {
    const requests: { modelId: string; prompt: string }[] = []
    const reply = 'The original reset report is available for review.'
    const scratchMarker = 'fixture-scratch-not-thread-evidence'
    const t = await setup(
      `/bin/sh -c 'printf "%s\\n" active-low > "$1"; echo ${scratchMarker} > scratch.txt; echo reset-checked' sh {out}`,
      '',
      `---
schema_version: 1
version: "1.0.0"
description: Check reset
gate: manual
model: team/vendor/model
outputs: {report: {paths: [report.md]}}
tasks:
  - verify:
      type: tool
      tool: lint
      with: {out: {artifact: report}}
      write: [report]
pass:
  - kind: exists
    artifact: report
---
`,
      false,
      '',
      async ({ modelId, prompt }) => {
        requests.push({ modelId, prompt })
        if (requests.length !== 1)
          throw Error('Unexpected additional discussion turn.')
        return { text: JSON.stringify({ content: reply }), tokens: {} }
      },
    )
    try {
      const { c, observer, state, git } = t
      const home = join(t.root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const targetHead = () => git('rev-parse', 'main').toString()
      const base = targetHead()
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [ready] = current().runs
      if (!ready) throw Error('Missing STEP run.')
      const { id: stepRunId, stepId, workId, revision, worktree } = ready
      const context = { stepRunId, workId, revision }
      const step = { type: 'step' as const, stepId }
      const { ref, outputs } = await c.review.getResult({ stepRunId })
      const [output] = outputs
      if (!output) throw Error('Missing reset output.')
      const opened = await c.tickets.createFeedback({ ...feedback, context })
      const { id: ticketId } = opened
      expect(opened).toMatchObject({ context, status: 'open', blocking: false })
      expect(opened.evidence).toEqual([
        { kind: 'result', id: stepRunId, revision: ref.revision },
      ])
      expect(targetHead()).toBe(base)
      expect(requests).toEqual([])

      const approval = await c.review.approve(ref)
      expect(
        (await observer.execution.getState(executionId)).execution.status,
      ).toBe('completed')
      const run = await observer.execution.getStepRun(stepRunId)
      expect(run).toMatchObject({
        id: stepRunId,
        workId,
        revision,
        status: 'completed',
      })
      const merged = targetHead()
      expect(merged).not.toBe(base)
      const result = await observer.review.getResult(ref)
      const invocations = await observer.execution.listInvocations({
        stepRunId,
      })
      const call = invocations.items[0]?.toolCallIds[0]
      if (!call) throw Error('Missing original tool call.')
      const scratch = join(
        t.root,
        '.q3studio',
        'state',
        'executions',
        executionId,
        'tools',
        call,
        'work',
      )
      const log = await observer.tools.readLog(call)
      const worktreeStatus = () =>
        git('-C', worktree, 'status', '--porcelain').toString()
      const retainedStatus = worktreeStatus()
      expect(log.text).toBe('reset-checked\n')
      expect(invocations.items).toHaveLength(1)
      expect(existsSync(worktree)).toBe(true)
      expect(existsSync(join(scratch, 'scratch.txt'))).toBe(true)
      const candidates = await observer.tickets.listParticipants(ticketId)
      expect(
        candidates.find(({ participant }) => participant.type === 'step'),
      ).toEqual({
        participant: step,
        worktrees: [{ workId, path: worktree, revision }],
      })

      const scope = { flow: current().state.execution.flow }
      const { items: feed } = await observer.tickets.listMessages(scope)
      const opening = feed.find((message) => message.ticketId === ticketId)
      if (!opening) throw Error('Missing original ticket opening.')
      const sent = await c.tickets.sendMessage({
        ticketId: opening.ticketId,
        replyTo: opening.id,
        content: 'Please review the permitted reset result.',
        mentions: [{ participant: step }],
      })
      expect(sent.mentions).toEqual([{ participant: step, workId }])
      await until(
        () => state.tickets.get(ticketId).ticket.discussionTurns === 1,
      )
      expect(requests).toHaveLength(1)
      const [request] = requests
      if (!request) throw Error('Missing STEP discussion request.')
      expect(request.modelId).toBe('vendor/model')
      expect(request.prompt).not.toContain(scratchMarker)
      expect(JSON.parse(request.prompt).discussion).toMatchObject({
        actor: stepId,
        context,
        replyTo: sent.id,
        ticket: { id: ticketId, context, evidence: opened.evidence },
        messages: expect.arrayContaining([
          expect.objectContaining({ id: opening.id, content: opening.content }),
        ]),
        result: { ref, stepId, outputs, checks: [{ status: 'passed' }] },
      })
      const thread = await observer.tickets.listMessages({ ticketId })
      expect(thread.items).toHaveLength(3)
      expect(thread.items).toContainEqual(
        expect.objectContaining({
          ticketId,
          sender: step,
          replyTo: sent.id,
          context,
          content: reply,
        }),
      )
      expect(await observer.tickets.getTicket(ticketId)).toMatchObject({
        context,
        status: 'open',
        repairRounds: 0,
        discussionTurns: 1,
      })
      const tickets = await observer.tickets.listTickets(scope)
      expect(tickets.items.map(({ id }) => id)).toEqual([ticketId])
      expect(
        (await observer.tickets.getTicket(ticketId)).proposal,
      ).toBeUndefined()
      expect(await observer.review.getResult(ref)).toEqual(result)
      expect(
        (await observer.execution.listInvocations({ stepRunId })).items,
      ).toEqual(invocations.items)
      expect(worktreeStatus()).toBe(retainedStatus)
      expect(readFileSync(join(worktree, 'report.md'), 'utf8')).toBe(
        'active-low\n',
      )
      expect(existsSync(worktree)).toBe(true)
      expect(existsSync(scratch)).toBe(true)

      const closed = await c.tickets.decideFeedback({
        ticketId,
        context,
        outcome: 'no_change',
        reason: 'The published report is correct.',
      })
      expect(closed.status).toBe('done')
      await until(() => current().cleanup?.[workId]?.status === 'done')
      expect(existsSync(worktree)).toBe(false)
      expect(existsSync(scratch)).toBe(false)
      expect(await observer.tickets.getTicket(ticketId)).toMatchObject({
        context,
        status: 'done',
      })
      expect((await observer.tickets.listMessages({ ticketId })).items).toEqual(
        expect.arrayContaining(thread.items),
      )
      expect((await observer.review.getResult(ref)).approval).toEqual(approval)
      expect(await observer.execution.getStepRun(stepRunId)).toEqual(run)
      expect(
        (await observer.execution.listStepRuns({ executionId })).items,
      ).toEqual([run])
      expect(await observer.execution.listInvocations({ stepRunId })).toEqual(
        invocations,
      )
      expect(await observer.tools.readLog(call)).toEqual(log)
      expect(
        (
          await observer.artifacts.getFileContent({
            ...output,
            path: 'report.md',
          })
        ).content,
      ).toBe('active-low\n')
      expect(targetHead()).toBe(merged)
      expect(git('show', 'main:report.md').toString()).toBe('active-low\n')
      expect(requests).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  30000,
)

test
  .skipIf(process.platform !== 'linux')
  .each(['plain mention', 'question'] as const)(
  'a finished step consults the Assistant in the original thread (%s)',
  async (mode) => {
    const stepReply = {
      content: 'Please confirm the reset convention.',
      mentions: ['Assistant'],
    }
    const assistantReply =
      mode === 'plain mention'
        ? { content: 'FYI @User: reset is active low.', mentions: ['User'] }
        : {
            content: 'Should reset be active low?',
            question: { to: 'User', blocking: true },
          }
    const replies = [stepReply, assistantReply, { content: 'Confirmed.' }]
    const estimate = 0.018
    const rates = { currency: 'USD', input: 1, output: 4 }
    let calls = 0
    const stepResponse = Promise.withResolvers<void>()
    const assistantResponse = Promise.withResolvers<void>()
    const requests: { modelId: string; prompt: string }[] = []
    const t = await setup(
      `/bin/sh -c 'echo active-low > report.md'`,
      `    cwd: .
execution:
  llm_budget: {amount: 1, currency: USD}
assistant:
  llm_budget: {amount: ${estimate}, currency: USD}
`,
      `---
schema_version: 1
version: "1.0.0"
description: Check reset
gate: manual
model: team/vendor/model
outputs: {report: {paths: [report.md]}}
tasks:
  - verify:
      type: tool
      tool: lint
      write: [report]
---
`,
      false,
      '',
      async ({ modelId, prompt }) => {
        requests.push({ modelId, prompt })
        const reply = replies[calls++]
        if (!reply) throw Error('Unexpected additional discussion turn')
        if (reply === stepReply) await stepResponse.promise
        if (reply === assistantReply) {
          await assistantResponse.promise
          return {
            text: JSON.stringify(reply),
            tokens: { input: 10000, output: 2000 },
            rates,
            subscription: true,
          }
        }
        return {
          text: JSON.stringify(reply),
          charge: { amount: 1, currency: 'USD' },
          tokens: { input: 1, output: 1 },
        }
      },
    )
    try {
      const home = join(t.root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        `llm:
  model: team/vendor/public
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
        vendor/public: {}
`,
      )
      await t.c.assistant.setModel('team/vendor/model')
      await t.trust()
      const executionId = await t.start()
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const stepRunId = current().runs[0]?.id
      if (!stepRunId) throw Error('Missing step run')
      const { ref } = await t.c.review.getResult({ stepRunId })
      await t.c.review.approve(ref)
      await until(() => current().state.execution.status === 'completed')
      const [run] = current().runs
      if (!run?.finishedAt) throw Error('Expected a finished step')
      const { stepId, workId, revision } = run
      const context = { stepRunId, workId, revision }
      const result = await t.observer.review.getResult(ref)
      const invocations = t.state.tools.invocations(stepRunId)
      const toolHistory = await t.observer.tools.listHistory()
      const head = t.git('rev-parse', 'main').toString()
      const bytes = t.git('show', 'main:report.md').toString()
      expect(bytes).toBe('active-low\n')
      expect(invocations).toHaveLength(1)
      const { tickets } = t.c
      const { id } = await tickets.createFeedback({ ...feedback, context })
      expect(calls).toBe(0)
      const scope = { flow: current().state.execution.flow }
      const shared = await t.observer.tickets.listMessages(scope)
      const opening = shared.items.find((message) => message.ticketId === id)
      if (!opening) throw Error('Missing original ticket message in flow feed.')
      expect((await tickets.listMessages({ ticketId: id })).items).toEqual([
        opening,
      ])
      const step = { type: 'step' as const, stepId }
      const sent = await tickets.sendMessage({
        ticketId: id,
        replyTo: opening.id,
        content:
          'Ask the Assistant to confirm reset polarity. token=fixture-private-value',
        mentions: [{ participant: step }],
      })
      expect(sent.mentions).toEqual([{ participant: step, workId }])
      await until(() => calls === 1)
      const running = { actor: step, status: 'running', queued: 0 } as const
      expect((await t.observer.tickets.getTicket(id)).agentActivity).toEqual(
        running,
      )
      const rows = await t.observer.tickets.listTickets({
        flow: current().state.execution.flow,
      })
      expect(rows.items.find((row) => row.id === id)?.agentActivity).toEqual(
        running,
      )
      let changed = false
      const unsubscribe = t.observer.subscribe((event) => {
        if (event.type === 'project.changed' && event.areas.includes('tickets'))
          changed = true
      })
      try {
        stepResponse.resolve()
        await until(() => calls === 2 && changed)
      } finally {
        unsubscribe()
      }
      expect((await t.observer.tickets.getTicket(id)).agentActivity).toEqual({
        actor: { type: 'assistant' },
        status: 'running',
        queued: 0,
      })
      assistantResponse.resolve()
      await until(() => t.state.tickets.get(id).ticket.discussionTurns === 2)
      const ticket = await tickets.getTicket(id)
      expect(calls).toBe(2)
      for (const r of requests) {
        expect(r.prompt).not.toContain('fixture-private-value')
        expect(JSON.parse(r.prompt).discussion.result.ref).toEqual(ref)
      }
      expect(requests.map((r) => r.modelId)).toEqual([
        'vendor/model',
        'vendor/public',
      ])
      expect(
        requests.map((r) => JSON.parse(r.prompt).discussion.actor),
      ).toEqual([stepId, 'Assistant'])
      expect(
        t.state.usage
          .calls(t.state.session.id)
          .map((c) => c.owner)
          .sort(),
      ).toEqual(['assistant', 'step'])
      const accounting = t.observer.usage
      const executionBudget = { owner: 'execution', executionId } as const
      const assistantBudget = { owner: 'assistant' } as const
      const listUsage = () =>
        accounting.listCalls({ scope: 'session', executionId })
      const { items: initialCalls } = await listUsage()
      expect(initialCalls).toHaveLength(2)
      expect(new Set(initialCalls.map((call) => call.id)).size).toBe(2)
      expect(new Set(initialCalls.map((call) => call.requestId)).size).toBe(2)
      expect(initialCalls.find((call) => call.owner === 'step')).toMatchObject({
        executionId,
        stepId,
        stepRunId,
        connectionId: 'team',
        modelId: 'vendor/model',
        cost: { kind: 'reported', charge: { amount: 1, currency: 'USD' } },
      })
      expect(
        initialCalls.find((call) => call.owner === 'assistant'),
      ).toMatchObject({
        executionId,
        connectionId: 'team',
        modelId: 'vendor/public',
        tokens: { input: 10000, output: 2000 },
        cost: {
          kind: 'estimated',
          amount: estimate,
          basis: 'subscription_api',
        },
      })
      expect(await accounting.getBudget(executionBudget)).toMatchObject({
        owner: 'execution',
        executionId,
        spent: 1,
        incomplete: false,
      })
      const assistantSpend = await accounting.getBudget(assistantBudget)
      expect(assistantSpend).toMatchObject({
        owner: 'assistant',
        limit: { amount: estimate, currency: 'USD' },
        spent: estimate,
        held: true,
        incomplete: false,
      })
      function totals(amount: number) {
        return {
          byCurrency: [
            {
              currency: 'USD',
              amount,
              estimated: true,
              includesSubscriptionEstimate: true,
            },
          ],
          unknownCalls: 0,
        }
      }
      const initialTotals = totals(1.018)
      expect(await accounting.getSummary()).toEqual({
        session: initialTotals,
        project: initialTotals,
      })
      expect(ticket.agentActivity).toBeUndefined()
      const messages = await tickets.listMessages({ ticketId: id })
      expect(messages.items).toHaveLength(4)
      const [, direct, consultation, response] = messages.items
      const user = { type: 'user' }
      const assistant = { type: 'assistant' } as const
      expect(direct).toMatchObject({
        ...sent,
        ticketId: id,
        replyTo: opening.id,
      })
      expect(consultation).toMatchObject({
        ticketId: id,
        sender: step,
        replyTo: sent.id,
        mentions: [{ participant: assistant }],
      })
      expect(response).toMatchObject({
        ticketId: id,
        sender: assistant,
        replyTo: consultation?.id,
      })
      const feed = await t.observer.tickets.listMessages(scope)
      expect(feed.items.filter((message) => message.ticketId === id)).toEqual(
        messages.items,
      )
      expect(current().runs).toEqual([run])
      expect(t.state.tools.invocations(stepRunId)).toEqual(invocations)
      expect(await t.observer.tools.listHistory()).toEqual(toolHistory)
      expect(await t.observer.review.getResult(ref)).toEqual(result)
      expect(t.git('rev-parse', 'main').toString()).toBe(head)
      expect(t.git('show', 'main:report.md').toString()).toBe(bytes)
      expect(
        t.state.tickets.all().filter(({ ticket }) => ticket.feedback),
      ).toHaveLength(1)
      expect(ticket.proposal).toBeUndefined()
      expect(ticket.repairRounds).toBe(0)
      const replyQueue = () =>
        t.observer.tickets.listTickets({ ...scope, needsUserReply: true })
      expect((await replyQueue()).items.some((row) => row.id === id)).toBe(
        mode === 'question',
      )
      if (mode === 'plain mention') {
        expect(response).toMatchObject({
          content: assistantReply.content,
          mentions: [{ participant: user }],
        })
        expect(ticket).toMatchObject({
          needsUserReply: false,
          openQuestions: [],
        })
        return
      }
      expect(ticket).toMatchObject({ discussionTurns: 2, needsUserReply: true })
      expect(ticket.openQuestions).toHaveLength(1)
      const [questionId] = ticket.openQuestions
      if (!questionId) throw Error('Missing Assistant question')
      const question = await tickets.getQuestion(questionId)
      expect(question).toMatchObject({
        context,
        asker: assistant,
        recipient: user,
        status: 'open',
        blocking: true,
        content: assistantReply.content,
      })
      expect(messages.items).toMatchObject([
        { sender: user, content: feedback.content },
        sent,
        {
          sender: step,
          replyTo: sent.id,
          content: stepReply.content,
          mentions: [{ participant: assistant }],
        },
        {
          id: question.messageId,
          replyTo: messages.items[2]?.id,
          sender: assistant,
          recipients: [user],
          content: assistantReply.content,
        },
      ])
      const selected = { questionId, workId, revision }
      const answer = await tickets.submitAnswer({
        content: 'Yes, active low.',
        questions: [selected],
      })
      expect(answer).toMatchObject({ author: user, targets: [selected] })
      expect(await t.observer.tickets.getQuestion(questionId)).toMatchObject({
        status: 'answered',
        answer,
      })
      expect(await tickets.getTicket(id)).toMatchObject({
        needsUserReply: false,
        openQuestions: [],
      })
      expect((await replyQueue()).items.some((row) => row.id === id)).toBe(
        false,
      )
      expect(current().state.execution.status).toBe('completed')
      const followUp = await tickets.sendMessage({
        ticketId: id,
        content: 'Confirm.',
        mentions: [{ participant: step }],
      })
      await until(
        () => t.state.tickets.get(id).discussion?.[0]?.status === 'budget',
      )
      expect(calls).toBe(2)
      expect((await tickets.getTicket(id)).agentActivity).toEqual({
        actor: step,
        status: 'budget',
        queued: 0,
      })
      const budget = await t.c.usage.getBudget({
        owner: 'execution',
        executionId,
      })
      if (budget?.owner !== 'execution' || !budget.held)
        throw Error('Missing execution budget hold')
      expect(budget.spent).toBe(1)
      await t.c.usage.increaseBudget({
        executionId,
        revision: budget.revision,
        ticketId: budget.ticketId,
        newLimit: 3,
      })
      await until(() => t.state.tickets.get(id).ticket.discussionTurns === 3)
      expect(calls).toBe(3)
      expect((await tickets.getTicket(id)).agentActivity).toBeUndefined()
      expect(
        (await tickets.listMessages({ ticketId: id })).items.at(-1),
      ).toMatchObject({ replyTo: followUp.id, content: 'Confirmed.' })
      expect(current().runs).toEqual([run])
      expect((await t.c.review.getResult(ref)).ref).toEqual(ref)

      const afterIncrease = await listUsage()
      expect(afterIncrease.items).toHaveLength(3)
      expect(
        afterIncrease.items.filter((call) => call.owner === 'assistant'),
      ).toEqual(initialCalls.filter((call) => call.owner === 'assistant'))
      const assistantFollowUp = await tickets.sendMessage({
        ticketId: id,
        content: 'Assistant, please review the confirmation.',
        mentions: [{ participant: assistant }],
      })
      await until(() => {
        const next = t.state.tickets.get(id).discussion?.[0]
        return (
          next?.messageId === assistantFollowUp.id && next.status === 'budget'
        )
      })
      expect((await t.observer.tickets.getTicket(id)).agentActivity).toEqual({
        actor: assistant,
        status: 'budget',
        queued: 0,
      })
      expect(calls).toBe(3)
      expect(await listUsage()).toEqual(afterIncrease)
      expect(await accounting.getBudget(executionBudget)).toMatchObject({
        owner: 'execution',
        executionId,
        spent: 2,
        held: false,
      })
      expect(await accounting.getBudget(assistantBudget)).toEqual(
        assistantSpend,
      )
      const finalTotals = totals(2.018)
      expect(await accounting.getSummary()).toEqual({
        session: finalTotals,
        project: finalTotals,
      })
    } finally {
      stepResponse.resolve()
      assistantResponse.resolve()
      await t.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux').each(['limit', 'question'] as const)(
  'unattended discussion waits for user direction (%s)',
  async (kind) => {
    const assistant = { type: 'assistant' } as const
    const user = { type: 'user' } as const
    const statement = 'The reset convention is still unresolved.'
    const questionText = 'Which reset convention should this use?'
    const gate = Promise.withResolvers<void>()
    const independent = Promise.withResolvers<void>()
    const actors: string[] = []
    const decisionTargets: string[] = []
    const t = await setup(
      '/bin/true',
      `    cwd: .\nexecution:\n  max_parallel_worktrees: 2\ntickets:\n  max_discussion_turns: ${kind === 'limit' ? 2 : 4}\n`,
      `---
schema_version: 1
version: "1.0.0"
description: Check reset
gate: unattended
model: team/vendor/model
tasks:
  - verify: {type: tool, tool: lint}
---
`,
      kind === 'limit' &&
        `---
schema_version: 1
version: "1.0.0"
description: Independent task
gate: manual
model: team/vendor/model
tasks:
  - examine: {type: llm, output_format: text}
---
<!-- examine -->
Complete independently of the reset ticket.
<!-- /examine -->
`,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (request.kind === 'invocation' && request.step === 'verify.verify') {
          await independent.promise
          return { text: 'Independent check complete.', tokens: {} }
        }
        if (request.delegation) {
          decisionTargets.push(request.target.kind)
          await gate.promise
          return { text: '{"decision":"approve"}', tokens: {} }
        }
        const actor = request.discussion.actor
        actors.push(actor)
        return {
          text: JSON.stringify(
            actor !== 'Assistant'
              ? {
                  content: 'Please investigate reset.',
                  mentions: ['Assistant'],
                }
              : kind === 'limit'
                ? { content: statement }
                : {
                    content: questionText,
                    question: { to: 'User', blocking: true },
                  },
          ),
          tokens: {},
        }
      },
    )
    try {
      const { c, git, observer, root, state } = t
      const home = join(root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        `llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      await c.assistant.setModel('team/vendor/model')
      await t.trust()
      const preview = await c.execution.preview({
        flow: fixtureFlow,
        mode: 'unattended',
      })
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      await until(() => decisionTargets.length > 0)
      const runs = () => state.executions.get(executionId).runs
      const run = runs().find(({ stepId }) => stepId === 'chip.chip')
      if (!run) throw Error('Missing unattended step.')
      const scope = await observer.execution.getState(executionId)
      expect(scope.execution.mode).toBe('unattended')
      const expectedSteps: (typeof run.stepId)[] = ['chip.chip']
      if (kind === 'limit') expectedSteps.push('verify.verify')
      expect(
        scope.delegation.toSorted((a, b) => a.stepId.localeCompare(b.stepId)),
      ).toEqual(
        expectedSteps.map((stepId) => ({
          stepId,
          gate: 'unattended' as const,
          approval: true,
          questions: true,
        })),
      )
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const step = { type: 'step', stepId: run.stepId } as const
      const ticket = await c.tickets.createFeedback({ ...feedback, context })
      const post = await c.tickets.sendMessage({
        ticketId: ticket.id,
        content: 'Discuss reset.',
        mentions: [{ participant: step }],
      })
      await until(() => {
        const saved = state.tickets.get(ticket.id).ticket
        return saved.discussionTurns === 2 && saved.needsUserReply
      })
      const waiting = await observer.tickets.getTicket(ticket.id)
      expect(waiting.openQuestions).toHaveLength(1)
      const [id] = waiting.openQuestions
      if (!id) throw Error('Missing user direction question.')
      const q = await observer.tickets.getQuestion(id)
      expect(q).toMatchObject({ context, recipient: user, status: 'open' })
      const { items } = await observer.tickets.listMessages({
        ticketId: ticket.id,
      })
      expect(items[2]).toMatchObject({ sender: step, replyTo: post.id })
      expect(items[3]).toMatchObject({
        sender: assistant,
        replyTo: items[2]?.id,
        content: kind === 'limit' ? statement : questionText,
      })
      if (kind === 'limit') {
        expect(waiting.escalation).toMatchObject({
          questionId: id,
          reason: 'Automated discussion limit reached.',
        })
        const further = await c.tickets.sendMessage({
          ticketId: ticket.id,
          content: 'Please investigate further.',
          mentions: [{ participant: step }],
        })
        expect(further.mentions).toEqual([
          { participant: step, workId: run.workId },
        ])
        expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
          discussionTurns: 2,
          openQuestions: [id],
        })
        expect(state.tickets.pendingDiscussions()).toEqual([])
        await until(() =>
          runs().some(
            ({ stepId, status }) =>
              stepId === 'verify.verify' && status === 'running',
          ),
        )
        const other = runs().find(({ stepId }) => stepId === 'verify.verify')
        if (!other) throw Error('Missing independent run.')
        expect(other.workId).not.toBe(run.workId)
        independent.resolve()
        await until(() => state.executions.run(other.id).status === 'waiting')
        expect(actors).toEqual([run.stepId, 'Assistant'])
        const original = await observer.tickets.getTicket(ticket.id)
        const history = () =>
          observer.tickets.listMessages({ ticketId: ticket.id })
        const before = await history()
        const head = () =>
          git('-C', run.worktree, 'rev-parse', 'HEAD').toString()
        const originalHead = head()
        await c.execution.pause(executionId)
        expect(
          (await observer.execution.getState(executionId)).execution.status,
        ).toBe('paused')
        await c.execution.resume(executionId)
        expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
          context,
          escalation: original.escalation,
          discussionTurns: 2,
          repairRounds: 0,
        })
        expect(await observer.tickets.getQuestion(id)).toEqual(q)
        expect(await history()).toEqual(before)
        expect((await observer.execution.getStepRun(run.id)).worktree).toBe(
          run.worktree,
        )
        expect(head()).toBe(originalHead)
        expect(state.tickets.pendingDiscussions()).toEqual([])
      } else {
        expect(waiting.escalation).toBeNull()
        expect(q).toMatchObject({ asker: assistant, content: questionText })
        await c.tickets.sendMessage({
          ticketId: ticket.id,
          content: 'Unrelated note, not an answer.',
        })
        const reopened = await connectProject(join(root, 'test.sock'))
        try {
          expect(await reopened.tickets.getQuestion(id)).toEqual(q)
          const target = {
            questionId: id,
            workId: run.workId,
            revision: run.revision,
          }
          await expect(
            reopened.tickets.submitAnswer({
              questions: [target],
              content: 'Active low.',
            }),
          ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          const answer = await c.tickets.submitAnswer({
            questions: [target],
            content: 'Active low.',
          })
          expect(await reopened.tickets.getQuestion(id)).toMatchObject({
            status: 'answered',
            answer: { id: answer.id, author: user, targets: [target] },
          })
        } finally {
          await reopened.close()
        }
      }
      expect(actors).toEqual([run.stepId, 'Assistant'])
      expect(decisionTargets.every((target) => target === 'result')).toBe(true)
    } finally {
      gate.resolve()
      independent.resolve()
      await t.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'a blocking discussion question holds the gate only until its answer and never approves it',
  async () => {
    const t = await setup(
      '/bin/true',
      '    cwd: .\n',
      undefined,
      false,
      '',
      async () => ({
        text: JSON.stringify({
          content: 'Which clock?',
          question: { to: 'User', blocking: true },
        }),
        tokens: { input: 1, output: 1 },
      }),
    )
    try {
      const home = join(t.root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        `llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      await t.trust()
      const executionId = await t.start()
      const current = () => t.state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('No step')
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const { tickets, review } = t.c
      const { id } = await tickets.createFeedback({ ...feedback, context })
      const { ref } = await review.getResult({ stepRunId: run.id })
      expect((await review.getResult(ref)).canApprove).toBe(true)
      await tickets.sendMessage({
        ticketId: id,
        content: 'Confirm clock',
        mentions: [{ participant: { type: 'assistant' } }],
      })
      await until(() => t.state.tickets.get(id).ticket.needsUserReply)
      const [questionId] = (await tickets.getTicket(id)).openQuestions
      if (!questionId) throw Error('No user question')
      expect((await review.getResult(ref)).blockingTickets).toEqual([id])
      await expect(review.approve(ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await tickets.submitAnswer({
        content: 'System clock',
        questions: [{ questionId, workId: run.workId, revision: run.revision }],
      })
      expect(await review.getResult(ref)).toMatchObject({
        approval: null,
        blockingTickets: [],
        canApprove: true,
      })
      expect(current().state.execution.status).toBe('waiting')
    } finally {
      await t.close()
    }
  },
  45000,
)

test
  .skipIf(process.platform !== 'linux')
  .each([
    'blocking Discuss',
    'nonblocking selected lines Request Changes',
  ] as const)(
  'accepting an explanation never starts repair or approves (%s)',
  async (mode) => {
    const blocking = mode === 'blocking Discuss'
    const report = '<!-- section: reset -->\n# Reset\nUse the system clock.\n'
    const explanation = 'The requirement uses the approved system clock.'
    const t = await setup(
      `/bin/sh -c 'printf "%s" "${report}" > report.md'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Review the reset requirement.
gate: manual
outputs:
  report:
    paths: [report.md]
    view: {kind: sections, review: true}
tasks:
  - verify: {type: tool, tool: lint, write: [report]}
pass:
  - {kind: exists, artifact: report}
---
`,
      false,
      '',
      async () => ({
        text: JSON.stringify({ content: explanation }),
        tokens: { input: 1, output: 1 },
      }),
    )
    try {
      const { c, git, observer, state } = t
      const home = join(t.root, 'user')
      await mkdir(home, { recursive: true })
      await writeFile(
        join(home, 'config.yaml'),
        `llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('Missing discussion target.')
      const { ref } = await observer.review.getResult({ stepRunId: run.id })
      const unblocked = await c.review.confirmAll(ref)
      expect(unblocked).toMatchObject({
        approval: null,
        canApprove: true,
        review: { total: 1, remaining: 0 },
      })
      const checks = await observer.review.getChecks(ref)
      expect(checks).toMatchObject([{ status: 'passed' }])
      const head = () => git('rev-parse', 'main').toString().trim()
      const originalHead = head()
      const invocations = state.tools.invocations(run.id)
      const listItems = () => observer.review.getReviewItems({ result: ref })
      const items = await listItems()
      const history = await observer.tools.listHistory()
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const [output] = unblocked.outputs
      if (!output) throw Error('Missing selected output.')
      const selection = { kind: 'lines', first: 2, last: 3 } as const
      const target = {
        kind: 'output',
        artifactId: output.artifactId,
        artifactRevision: output.revision,
        path: 'report.md',
      } as const
      const participant = blocking
        ? { type: 'assistant' as const }
        : { type: 'step' as const, stepId: run.stepId }
      const ticket = await c.tickets.createFeedback({
        ...feedback,
        context,
        blocking,
        ...(blocking
          ? {}
          : { target, selection, intent: 'request_changes' as const }),
      })
      expect(ticket).toMatchObject({
        blocking,
        context,
        feedback: blocking
          ? { intent: 'discuss' }
          : { intent: 'request_changes', target, selection },
      })
      const {
        items: [opening],
      } = await observer.tickets.listMessages({
        ticketId: ticket.id,
      })
      if (!opening) throw Error('Missing discussion opening.')
      const request = await c.tickets.sendMessage({
        ticketId: ticket.id,
        replyTo: opening.id,
        content: 'Explain the clock selection.',
        mentions: [{ participant }],
      })
      await until(
        () => state.tickets.get(ticket.id).ticket.discussionTurns === 1,
      )
      expect(
        (await observer.tickets.listMessages({ ticketId: ticket.id })).items.at(
          -1,
        ),
      ).toMatchObject({
        ticketId: ticket.id,
        sender: participant,
        replyTo: request.id,
        content: explanation,
      })
      expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
        needsUserReply: false,
        openQuestions: [],
        repairRounds: 0,
      })
      if (blocking) {
        expect(await observer.review.getResult(ref)).toEqual({
          ...unblocked,
          canApprove: false,
          blockingTickets: [ticket.id],
        })
        await expect(c.review.approve(ref)).rejects.toMatchObject({
          code: 'BLOCKED',
        })
      } else {
        expect(await observer.review.getResult(ref)).toEqual(unblocked)
        const { content } = await observer.artifacts.getFileContent({
          ...output,
          path: target.path,
        })
        expect(
          content.split('\n').slice(selection.first - 1, selection.last),
        ).toEqual(['# Reset', 'Use the system clock.'])
      }
      await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const decision = {
        ticketId: ticket.id,
        context,
        outcome: 'no_change',
        reason: `Accepted explanation: ${explanation}`,
      } as const
      await expect(
        observer.tickets.decideFeedback(decision),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      expect(await c.tickets.decideFeedback(decision)).toMatchObject({
        status: 'done',
        repairRounds: 0,
        ...(blocking ? {} : { context, feedback: { target, selection } }),
      })
      expect(await observer.tickets.getResolution(ticket.id)).toMatchObject({
        summary: decision.reason,
        repair: null,
      })
      expect(await observer.review.getResult(ref)).toEqual(unblocked)
      expect(await listItems()).toEqual(items)
      expect(await observer.review.getChecks(ref)).toEqual(checks)
      expect(await observer.tools.listHistory()).toEqual(history)
      expect(state.tools.invocations(run.id)).toEqual(invocations)
      expect(current().runs).toEqual([run])
      expect(current().state.execution.status).toBe('waiting')
      expect(head()).toBe(originalHead)
      expect(git('ls-tree', 'main', '--', 'report.md').toString()).toBe('')
      expect(await c.review.approve(ref)).toMatchObject({
        actor: 'user',
        result: ref,
      })
      expect(git('show', 'main:report.md').toString()).toBe(report)
    } finally {
      await t.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'blocking item feedback preserves the run and gates approval until a no-change decision',
  async () => {
    const t = await setup(
      `/bin/sh -c 'printf "%s\\n" "# Checks" "<!-- section: reset -->" "## Reset" "Keep reset." "<!-- section: clock -->" "## Clock" "Check clock." "<!-- section: io -->" "## IO" "Check pins." > report.md'`,
      '    cwd: .\n',
      `---
schema_version: 1
version: "1.0.0"
description: Produce a reviewable report.
gate: manual
outputs:
  report:
    paths: [report.md]
    view: {kind: sections, review: true}
tasks:
  - verify:
      type: tool
      tool: lint
      write: [report]
---
`,
    )
    try {
      const { c, observer, state } = t
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('Missing report run')
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const result = await c.review.getResult({ stepRunId: run.id })
      const page = await c.review.getReviewItems({
        result: result.ref,
        limit: 1,
      })
      const [item] = page.items
      const [output] = result.outputs
      if (!item || !output) throw Error('Missing report review evidence')
      expect(page.nextCursor).toBeDefined()
      const artifact = {
        flow: output.flow,
        artifactId: output.artifactId,
        revision: output.revision,
        stepRunId: run.id,
      }
      const headings = await c.artifacts.getOutputView({
        ...artifact,
        limit: 1,
      })
      if (headings.kind !== 'sections') throw Error('Missing report headings')
      expect(headings.sections.items).toMatchObject([
        { title: 'Checks', level: 1, content: '' },
      ])
      const next = await c.artifacts.getOutputView({
        ...artifact,
        limit: 1,
        cursor: headings.sections.nextCursor,
      })
      if (next.kind !== 'sections') throw Error('Missing report sections')
      expect(next.sections.items[0]).toMatchObject({
        id: item.itemId,
        revision: item.itemRevision,
        title: 'Reset',
      })

      const request = {
        context,
        target: {
          kind: 'output',
          artifactId: item.artifactId,
          artifactRevision: output.revision,
          path: item.path,
          item: { itemId: item.itemId, itemRevision: item.itemRevision },
        },
        intent: 'request_changes',
        content: 'Check reset.',
      } as const
      const selection = { kind: 'lines', first: 2, last: 2 } as const
      const discussion = await c.tickets.createFeedback({
        ...request,
        target: {
          kind: 'output',
          artifactId: item.artifactId,
          artifactRevision: output.revision,
          path: item.path,
        },
        selection,
        intent: 'discuss',
      })
      expect(discussion.blocking).toBe(false)
      expect(discussion.feedback?.selection).toEqual(selection)
      await expect(
        observer.tickets.createFeedback(request),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(
        observer.review.confirmAll(result.ref),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
      await expect(
        c.review.confirmAll({ ...result.ref, revision: 'stale' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const ticket = await c.tickets.createFeedback(request)
      expect(ticket.blocking).toBe(true)
      expect(
        (await c.review.getReviewItems({ result: result.ref })).items[0]
          ?.tickets,
      ).toEqual([ticket.id])
      await c.review.confirmItem({
        result: result.ref,
        artifactId: item.artifactId,
        itemId: item.itemId,
        itemRevision: item.itemRevision,
      })
      expect(
        (
          await c.review.getReviewItems({
            result: result.ref,
            pendingOnly: true,
          })
        ).items,
      ).toHaveLength(2)
      const all = await c.review.confirmAll(result.ref)
      expect(all.review.byArtifact).toEqual([
        { artifactId: 'report', total: 3, remaining: 0 },
      ])
      expect(all.approval).toBeNull()
      await expect(c.review.approve(result.ref)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      const decision = {
        ticketId: ticket.id,
        context,
        outcome: 'no_change',
        reason: 'The report matches the specification.',
      } as const
      expect((await c.tickets.decideFeedback(decision)).status).toBe('done')
      expect((await c.tickets.getResolution(ticket.id))?.summary).toBe(
        decision.reason,
      )
      expect(
        (await c.tickets.listMessages({ ticketId: ticket.id })).items.map(
          (message) => message.content,
        ),
      ).toEqual([request.content, decision.reason])
      expect(current().state.steps[run.stepId]?.currentRunId).toBe(run.id)
      expect((await c.review.approve(result.ref)).actor).toBe('user')
    } finally {
      await t.close()
    }
  },
  45000,
)

test.skipIf(process.platform !== 'linux')(
  'only the manager can decide feedback, dismiss and reopen a repair preview, then confirm over IPC',
  async () => {
    const t = await setup('/bin/true')
    try {
      const { c, observer, state } = t
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.execution.status === 'waiting')
      const [run] = current().runs
      if (!run) throw Error('Missing original run')
      const context = {
        stepRunId: run.id,
        workId: run.workId,
        revision: run.revision,
      }
      const { ref } = await c.review.getResult({ stepRunId: run.id })
      const { id } = await c.tickets.createFeedback({
        ...feedback,
        context,
        intent: 'request_changes',
      })
      const decision = {
        ticketId: id,
        context,
        outcome: 'repair' as const,
        reason: 'Recheck reset polarity.',
      }
      const denied = { code: 'PERMISSION_DENIED' }
      await expect(
        observer.tickets.decideFeedback(decision),
      ).rejects.toMatchObject(denied)
      await expect(c.review.previewRepair(id)).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      await c.tickets.decideFeedback(decision)
      const decided = await observer.tickets.getTicket(id)
      expect(decided).toMatchObject({
        status: 'in-progress',
        feedback: { decision },
        repairRounds: 0,
      })
      await expect(observer.review.previewRepair(id)).rejects.toMatchObject(
        denied,
      )

      // Cancel dismisses the preview without sending a confirmation.
      const dismissed = await c.review.previewRepair(id)
      expect(dismissed).toMatchObject({
        ticketId: id,
        result: ref,
        repair: { kind: 'active', executionId },
        affectedRuns: [],
      })
      const reopened = await c.review.previewRepair(id)
      expect(reopened.id).not.toBe(dismissed.id)
      expect(reopened).toEqual({ ...dismissed, id: reopened.id })
      const request = { previewId: reopened.id }
      await expect(
        observer.review.confirmRepair(request),
      ).rejects.toMatchObject(denied)
      expect(await observer.tickets.getTicket(id)).toEqual(decided)
      expect(current().runs).toEqual([run])
      expect((await c.review.getResult(ref)).repairStarted).toBe(false)

      const repair = await c.review.confirmRepair(request)
      expect(repair).toMatchObject({ ticketId: id, original: ref, executionId })
      expect(repair.stepRunId).not.toBe(run.id)
      await until(
        () => state.executions.run(repair.stepRunId).status === 'waiting',
      )
      expect((await c.execution.getStepRun(repair.stepRunId)).workId).toBe(
        run.workId,
      )
      expect((await observer.review.getResult(ref)).repairStarted).toBe(true)
      expect((await observer.tickets.getTicket(id)).repairRounds).toBe(1)
      await expect(c.review.confirmRepair(request)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
    } finally {
      await t.close()
    }
  },
  45000,
)
