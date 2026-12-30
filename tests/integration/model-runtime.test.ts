import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import type {
  ConnectionConfig,
  ConnectionInfo,
  SettingPath,
} from '../../src/api/settings'
import type { SubmitAnswerRequest } from '../../src/api/tickets'
import { connectProject } from '../../src/api/transport/project-client'
import { recoverIntegration } from '../../src/server/artifacts/service'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import type { StepWebBinding } from '../../src/server/persistence/step-web-store'
import {
  decideStepWebAccess,
  stepWebAccess,
} from '../../src/server/runtime/models/step-web-consent'
import type { StepWebTransportDependencies } from '../../src/server/runtime/models/step-web-effects'
import {
  ModelFailure,
  type ModelSend,
} from '../../src/server/runtime/models/types'
import * as agentModule from '../../src/server/runtime/opencode/agent'
import { connectionKey } from '../../src/server/runtime/opencode/hosts'
import { modelSender } from '../../src/server/runtime/opencode/model'
import type { SearchProvider } from '../../src/server/runtime/opencode/step-search-wire'
import * as subscriptions from '../../src/server/runtime/opencode/subscription-worker'
import { discoverProject } from '../../src/server/workspace/project'
import { settings } from '../../src/server/workspace/settings'
import { q3, replyingAgent } from '../fixtures/agent'
import { restoreUserHome } from '../fixtures/home'
import { expectedOutbound, providerReply } from '../fixtures/step-search-worker'
import { flow, setup, until } from './runtime-fixture'

const linux = test.skipIf(process.platform !== 'linux')
const step = `---
schema_version: 1
version: "1.0.0"
description: Verify model integration
gate: manual
model: team/vendor/model
outputs:
  report:
    paths: [report.md]
tasks:
  - draft:
      type: llm
      output_format: markdown
      write:
        - report: {from: response}
pass:
  - kind: exists
    artifact: report
---
<!-- draft -->
Generate the report.
<!-- /draft -->
<!-- inspect -->
Review the task.
<!-- /inspect -->
`
const reply = {
  text: '# Report\n',
  tokens: { input: 20, output: 3 },
  charge: { amount: 1, currency: 'USD' },
}

function webFixture() {
  const dns: string[] = []
  const sends: string[] = []
  const result = (name: string) => `Fixture public reference: ${name}.`
  const call = (name: string) => ({
    kind: 'fetch' as const,
    callId: `call_${name}`,
    url: `https://reference.example.com/${name}`,
  })
  const transport: StepWebTransportDependencies = {
    async resolve(host) {
      dns.push(host)
      return ['93.184.216.34']
    },
    send(options, receive) {
      return Object.assign(new EventEmitter(), {
        end() {
          expect(options.hostname).toBe('93.184.216.34')
          const name = String(options.path).slice(1)
          sends.push(name)
          receive(
            Object.assign(Readable.from([Buffer.from(result(name))]), {
              statusCode: 200,
              rawHeaders: ['content-type', 'text/plain'],
              complete: true,
            }) as unknown as IncomingMessage,
          )
        },
        destroy() {},
      }) as unknown as ClientRequest
    },
  }
  return {
    dns,
    sends,
    transport,
    result,
    propose: (name: string) => ({ ...reply, text: '', nativeWeb: call(name) }),
    history: (name: string) => [
      { nativeWeb: call(name), feedback: { result: result(name) } },
    ],
    receipts(root: string, state: ProjectState, names: string[]) {
      using db = new Database(
        join(root, '.q3studio', 'state', 'project.sqlite'),
        { readonly: true },
      )
      const bindings = db
        .query<StepWebBinding, []>(
          `SELECT invocation_id AS invocationId, request_id AS requestId,
            step_run_id AS stepRunId, call_id AS callId, kind,
            argument_digest AS argumentDigest, scope_digest AS scopeDigest
           FROM step_web_intents ORDER BY call_id`,
        )
        .all()
      expect(bindings.map(({ callId }) => callId)).toEqual(
        names.toSorted().map((name) => call(name).callId),
      )
      return bindings.map((binding) => {
        const name = binding.callId.slice('call_'.length)
        expect(state.stepWeb.existing(binding)).toEqual({
          status: 'terminal',
          attempts: 1,
          feedback: { kind: 'result', text: result(name) },
        })
        return binding
      })
    },
  }
}

for (const valid of [true, false]) {
  linux(
    `resumed native read ${valid ? 'records the validated branch and response' : 'rejects an invalid response without branching'}`,
    async () => {
      const nativeRead = { callId: 'call_recovery', path: 'evidence.txt' }
      const evidence = 'Reviewed fixture evidence.\n'
      const priorBytes = 'EARLIER_ASSIGNMENT_ONLY'
      const finding = 'Keep the independent reset check.'
      const history = [{ nativeRead, feedback: { result: evidence } }]
      const original = '{"count":0}\n'
      const response = { count: valid ? 1 : 'one' }
      const turns: Parameters<ModelSend>[0][] = []
      const send: ModelSend = async (input) => {
        turns.push(input)
        switch (turns.length) {
          case 1:
            return {
              ...reply,
              text: finding,
              tokens: { input: 9, output: 5 },
              charge: { amount: 0.5, currency: 'USD' },
            }
          case 2:
            return { ...reply, text: '', nativeRead }
          case 3:
            return new Promise((_, reject) => {
              const interrupt = () =>
                reject(
                  new ModelFailure('interrupted', undefined, {
                    tokens: { input: 11 },
                    charge: { amount: 2, currency: 'USD' },
                  }),
                )
              if (input.signal.aborted) interrupt()
              else
                input.signal.addEventListener('abort', interrupt, {
                  once: true,
                })
            })
          case 4:
            return {
              ...reply,
              text: JSON.stringify({ next: 'accept', response }),
              charge: { amount: 3, currency: 'USD' },
            }
          default:
            throw Error('Unexpected model dispatch.')
        }
      }
      const t = await setup(
        `/bin/sh -c 'case "$1" in prepare) printf "Reviewed fixture evidence.\\n" >> evidence.txt; printf "%s\\n" "${priorBytes}" >> private.txt;; *) printf "%s\\n" "$1" >> branch.txt;; esac' fixture {action}`,
        '    cwd: .\n',
        `---
schema_version: 1
version: "1.0.0"
description: Recover an ordinary native read
gate: manual
model: team/vendor/model
outputs:
  evidence: {paths: [evidence.txt]}
  private: {paths: [private.txt]}
  report: {paths: [report.json]}
  branch: {paths: [branch.txt]}
tasks:
  - prepare: {type: tool, tool: lint, write: [evidence, private], with: {action: prepare}}
  - inspect: {type: llm, read: [private], output_format: text}
  - route:
      type: llm
      read: [evidence]
      output_format: json
      output_schema: response.json
      write: [{report: {from: response}}]
  - reject: {type: tool, tool: lint, write: [branch], with: {action: reject}}
  - accept: {type: tool, tool: lint, write: [branch], with: {action: accept}}
run:
  - prepare
  - inspect
  - route: {next: [reject, accept]}
  - reject: {next: accept}
  - accept
pass: [{kind: exists, artifact: report}]
---
<!-- inspect -->
Record a finding with the private artifact in scope.
<!-- /inspect -->
<!-- route -->
Read the evidence, report a count, and select the next task.
<!-- /route -->
`,
      )
      try {
        if (valid) {
          for (const [kind, declaration] of [
            ['flow', 'stages: [{chip: {as: "design review"}}]'],
            ['stage', 'steps: [{chip: {as: "lint pass"}}]'],
          ] as const) {
            const key = { ...flow, kind }
            const { revision } = await t.c.workflow.getDefinition(key)
            await t.c.workflow.saveDefinition({
              key,
              revision,
              content: `---
schema_version: 1
version: "1.0.0"
description: Preserve qualified aliases
${declaration}
---
${kind === 'stage' ? '<!-- SYSTEM PROMPT -->\nFollow the task instructions.\n<!-- /SYSTEM PROMPT -->\n' : ''}
`,
            })
          }
        }
        const definition = await t.c.workflow.getDefinition({
          ...flow,
          kind: 'step',
        })
        writeFileSync(
          join(dirname(definition.path), 'response.json'),
          JSON.stringify({
            type: 'object',
            required: ['count'],
            properties: { count: { type: 'integer' } },
            additionalProperties: false,
          }),
        )
        const home = join(t.root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          `llm:
  connections:
    team: {provider: openai, models: {vendor/model: {}}}
    alternate: {provider: chatgpt}
`,
        )
        writeFileSync(join(t.root, 'report.json'), original)
        writeFileSync(
          join(t.root, 'untouched.txt'),
          'Outside the task grants.\n',
        )
        t.git('add', 'report.json', 'untouched.txt')
        t.git('commit', '-qm', 'fixture baseline')
        await t.trust()
        await Promise.all([t.c.close(), t.observer.close()])

        const project = await discoverProject(t.root)
        async function withServer<T>(
          suffix: string,
          check: (
            client: Awaited<ReturnType<typeof connectProject>>,
            state: ProjectState,
            observer: Awaited<ReturnType<typeof connectProject>>,
          ) => Promise<T>,
        ) {
          const state = ProjectState.open(t.root)
          const socket = join(t.root, `${suffix}.sock`)
          const server = serveProject(
            socket,
            project,
            state,
            () => {},
            15000,
            send,
          )
          try {
            const client = await connectProject(socket)
            try {
              const observer = await connectProject(socket)
              try {
                return await check(client, state, observer)
              } finally {
                await observer.close()
              }
            } finally {
              await client.close()
            }
          } finally {
            await server.stop(true)
            state.close()
          }
        }

        const selected = { model: 'alternate/vendor/selected', variant: 'high' }
        const { executionId, run, invocationId, savedHistory } =
          await withServer('initial', async (client, state, observer) => {
            state.assistantCatalog.write(
              connectionKey('alternate', { provider: 'chatgpt' }),
              [['vendor/selected', ['high']]],
            )
            const preview = await client.execution.preview({ flow })
            const { executionId } = await client.execution.execute({
              previewId: preview.id,
            })
            await until(() => turns.length === 3)
            const [run] = state.executions.get(executionId).runs
            if (!run) throw Error('Missing native recovery step run.')
            const route = state.tools
              .invocations(run.id)
              .find(({ taskId }) => taskId === 'route')
            if (!route) throw Error('Missing native recovery invocation.')
            const prior = JSON.parse(turns[0]?.prompt ?? '{}')
            expect(prior.access.read).toEqual(['private'])
            expect(turns[1]?.nativeRead).toBe(true)
            expect(turns[1]?.prompt).not.toContain(evidence.trim())
            const continuation = JSON.parse(turns[2]?.prompt ?? '{}')
            expect(continuation.history).toEqual(history)
            if (valid) {
              const target = { executionId, stepId: run.stepId }
              expect(run.stepId).toBe('design review.lint pass')
              const before = await client.execution.getStepModel(target)
              expect(before).toEqual({
                ...target,
                capturedModel: 'team/vendor/model',
                selection: null,
                editable: true,
              })
              expect(await observer.execution.getStepModel(target)).toEqual({
                ...before,
                editable: false,
              })
              expect(
                await client.execution.getStepModelVariants({
                  ...target,
                  model: selected.model,
                }),
              ).toEqual(['high'])
              const request = { ...target, selection: selected, expected: null }
              await expect(
                observer.execution.setStepModel(request),
              ).rejects.toMatchObject({
                code: 'PERMISSION_DENIED',
              })
              await expect(
                client.execution.setStepModel({
                  ...request,
                  selection: { ...selected, variant: 'low' },
                }),
              ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
              expect(await client.execution.getStepModel(target)).toEqual(
                before,
              )
              const chat = await client.assistant.getSession()
              const changes = Promise.withResolvers<void>()
              const unsubscribe = observer.subscribe((event) => {
                if (
                  event.type === 'project.changed' &&
                  event.areas.includes('execution')
                )
                  changes.resolve()
              })
              try {
                await client.execution.setStepModel(request)
                await changes.promise
              } finally {
                unsubscribe()
              }
              await expect(
                client.execution.setStepModel({
                  ...request,
                  selection: null,
                }),
              ).rejects.toMatchObject({ code: 'CONFLICT' })
              expect(await observer.execution.getStepModel(target)).toEqual({
                ...before,
                editable: false,
                selection: selected,
              })
              expect(await client.assistant.getSession()).toEqual(chat)
              expect(
                (await client.execution.getState(executionId)).execution.status,
              ).toBe('running')
              expect(turns).toHaveLength(3)
              expect(turns[2]?.signal.aborted).toBe(false)
            }
            await client.execution.pause(executionId)
            const savedHistory = state.models.history(route.id)
            expect(savedHistory).toMatchObject(history)
            expect(state.usage.executionCalls(executionId)).toHaveLength(3)
            return { executionId, run, invocationId: route.id, savedHistory }
          })

        await withServer('reopened', async (client, state) => {
          expect(
            (await client.execution.getState(executionId)).execution.status,
          ).toBe('paused')
          expect(turns).toHaveLength(3)
          expect(state.models.history(invocationId)).toEqual(savedHistory)
          const target = { executionId, stepId: run.stepId }
          if (valid) {
            expect(await client.execution.getStepModel(target)).toEqual({
              ...target,
              capturedModel: 'team/vendor/model',
              selection: selected,
              editable: true,
            })
          }
          await client.execution.resume(executionId)
          const current = () => state.executions.get(executionId)
          await until(() => current().state.execution.status !== 'running')
          expect(current().state.steps[run.stepId]).toMatchObject(
            valid
              ? { status: 'waiting' }
              : {
                  status: 'failed',
                  reason: 'Model response does not match the output schema.',
                },
          )
          expect(turns).toHaveLength(4)
          expect(turns[3]).toMatchObject(
            valid
              ? {
                  connectionId: 'alternate',
                  modelId: 'vendor/selected',
                  variant: 'high',
                }
              : { connectionId: 'team', modelId: 'vendor/model' },
          )
          expect(turns[3]?.nativeRead).toBe(true)
          expect(turns[3]?.prompt).toBe(turns[2]?.prompt)
          const prior = JSON.parse(turns[0]?.prompt ?? '{}')
          const resumedPrompt = JSON.parse(turns[3]?.prompt ?? '{}')
          expect(prior.step_session_id).toEqual(expect.any(String))
          expect(resumedPrompt).toMatchObject({
            step_session_id: prior.step_session_id,
            step: run.stepId,
            flow_execution_id: executionId,
            assignment: { step_run_id: run.id, invocation_id: invocationId },
            access: { read: ['evidence'] },
            historical_findings: {
              items: [
                {
                  step_session_id: prior.step_session_id,
                  invocation_id: prior.assignment.invocation_id,
                  task_id: 'inspect',
                  response: finding,
                },
              ],
            },
          })
          expect(turns[3]?.prompt).not.toContain('private.txt')
          expect(turns[3]?.prompt).not.toContain(priorBytes)
          expect(state.models.history(invocationId)).toEqual(savedHistory)
          const calls = state.usage.executionCalls(executionId).reverse()
          expect(calls).toHaveLength(4)
          expect(new Set(calls.map(({ id }) => id)).size).toBe(4)
          const [previous, initial, interrupted, resumed] = calls
          expect(previous?.requestId).not.toBe(initial?.requestId)
          expect(initial?.requestId).not.toBe(resumed?.requestId)
          expect(interrupted?.requestId).toBe(resumed?.requestId)
          expect(
            calls.map(({ connectionId, modelId, tokens }) => [
              connectionId,
              modelId,
              tokens,
            ]),
          ).toEqual([
            ['team', 'vendor/model', { input: 9, output: 5 }],
            ['team', 'vendor/model', reply.tokens],
            ['team', 'vendor/model', { input: 11 }],
            valid
              ? ['alternate', 'vendor/selected', reply.tokens]
              : ['team', 'vendor/model', reply.tokens],
          ])
          expect(calls.map(({ cost }) => cost)).toEqual(
            [0.5, 1, 2, 3].map((amount) => ({
              kind: 'reported',
              charge: { amount, currency: 'USD' },
            })),
          )
          expect(calls).toMatchObject(
            [
              prior.assignment.invocation_id,
              invocationId,
              invocationId,
              invocationId,
            ].map((taskInvocationId) => ({
              executionId,
              stepRunId: run.id,
              taskInvocationId,
            })),
          )

          const invocations = state.tools.invocations(run.id)
          expect(invocations.map(({ taskId }) => taskId).sort()).toEqual(
            valid
              ? ['accept', 'inspect', 'prepare', 'route']
              : ['inspect', 'prepare', 'route'],
          )
          expect(
            invocations.find(({ id }) => id === invocationId)?.status,
          ).toBe(valid ? 'completed' : 'failed')
          expect(state.models.choice(invocationId)).toBe(
            valid ? 'accept' : undefined,
          )
          expect(readFileSync(join(run.worktree, 'evidence.txt'), 'utf8')).toBe(
            evidence,
          )
          expect(readFileSync(join(run.worktree, 'private.txt'), 'utf8')).toBe(
            `${priorBytes}\n`,
          )
          expect(
            readFileSync(join(run.worktree, 'untouched.txt'), 'utf8'),
          ).toBe('Outside the task grants.\n')
          expect(readFileSync(join(run.worktree, 'report.json'), 'utf8')).toBe(
            valid ? JSON.stringify(response) : original,
          )
          const branch = join(run.worktree, 'branch.txt')
          if (valid) {
            expect(readFileSync(branch, 'utf8')).toBe('accept\n')
            await client.execution.setStepModel({
              ...target,
              expected: selected,
              selection: { ...selected, variant: null },
            })
            expect(
              (await client.execution.getStepModel(target)).selection,
            ).toEqual({
              ...selected,
              variant: null,
            })
            await client.execution.setStepModel({
              ...target,
              expected: { ...selected, variant: null },
              selection: null,
            })
            expect(await client.execution.getStepModel(target)).toMatchObject({
              capturedModel: 'team/vendor/model',
              selection: null,
            })
            expect(turns).toHaveLength(4)
          } else expect(existsSync(branch)).toBe(false)
        })
      } finally {
        await t.close()
      }
    },
    30000,
  )
}

linux(
  'selective STEP native reads deny omitted bytes and project only scoped results',
  async () => {
    const requests: string[] = []
    const otherPaths = Array.from(
      { length: 48 },
      (_, i) => `fixtures/input-${String(i).padStart(2, '0')}.txt`,
    )
    const canary = 'NEVER_REQUESTED_MANIFEST_CANARY'
    const send: ModelSend = async ({ prompt, nativeRead, promptKind }) => {
      expect(nativeRead).toBe(true)
      expect(promptKind).toBe('ordinary-step')
      requests.push(prompt)
      if (requests.length === 1)
        return { ...reply, text: 'Q3_TOOL {"tool":"list"}' }
      const path = ['optional.txt', 'valid.txt'][requests.length - 2]
      return path
        ? {
            ...reply,
            text: '',
            nativeRead: { callId: `call_${requests.length}`, path },
          }
        : reply
    }
    const t = await setup(
      '/bin/true',
      '    cwd: .\nexecution:\n  llm_budget: {amount: 3, currency: USD}\n',
      `---
schema_version: 1
version: "1.0.0"
description: Producer
outputs: {draft: {paths: [optional.txt]}}
tasks:
  - lint: {type: tool, tool: lint, write: [draft]}
---
`,
      step
        .replace('tasks:', 'inputs: [{draft: {required: false}}]\ntasks:')
        .replace('      type: llm', '      type: llm\n      read: [draft]'),
      '',
      send,
    )
    try {
      const flowDoc = await t.c.workflow.getDefinition({
        ...flow,
        kind: 'flow',
      })
      writeFileSync(
        flowDoc.path,
        flowDoc.content.replace(
          '\n---\n',
          '\nsources: {valid: {paths: [valid.txt, "fixtures/*.txt"]}}\n---\n',
        ),
      )
      const consumer = await t.c.workflow.getDefinition({
        ...flow,
        kind: 'step',
        id: 'verify',
      })
      writeFileSync(
        consumer.path,
        consumer.content
          .replace(
            '[{draft: {required: false}}]',
            '[{draft: {required: false}}, {valid: {required: false}}, {unsourced: {required: false}}]',
          )
          .replace('read: [draft]', 'read: [draft, valid, unsourced]'),
      )
      writeFileSync(join(t.root, 'optional.txt'), 'unapproved test marker')
      writeFileSync(join(t.root, 'valid.txt'), 'valid test marker')
      mkdirSync(join(t.root, 'fixtures'))
      for (const path of otherPaths)
        writeFileSync(join(t.root, path), `${canary}:${path}\n`.repeat(100))
      t.git('add', 'optional.txt', 'valid.txt', 'fixtures')
      t.git('commit', '-qm', 'fixture inputs')
      mkdirSync(join(t.root, 'user'), { recursive: true })
      writeFileSync(
        join(t.root, 'user', 'config.yaml'),
        `llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
      )
      const plan = await t.c.execution.preview({
        flow,
        scope: { type: 'selected', stepIds: ['verify.verify'] },
      })
      const { executionId } = await t.c.execution.execute({
        previewId: plan.id,
      })
      await until(
        () =>
          t.state.executions.get(executionId).state.execution.status !==
          'running',
      )
      const budget = await t.c.usage.getBudget({
        owner: 'execution',
        executionId,
      })
      if (budget?.owner !== 'execution' || !budget.held)
        throw Error('Missing native continuation budget hold.')
      expect(requests).toHaveLength(3)
      expect(t.state.usage.calls()).toHaveLength(3)
      await t.c.usage.increaseBudget({
        executionId,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: 5,
      })
      await until(() => requests.length === 4)
      await until(
        () =>
          t.state.executions.get(executionId).state.execution.status !==
          'running',
      )
      expect(t.state.executions.get(executionId).state.execution.status).toBe(
        'waiting',
      )
      expect(requests).toHaveLength(4)
      expect(requests.join('\n')).not.toContain('unapproved test marker')
      expect(requests.join('\n')).not.toContain(canary)
      expect(requests.slice(0, 3).join('\n')).not.toContain('valid test marker')
      const paths = [...otherPaths, 'valid.txt']
      const last = JSON.parse(requests[3] ?? '{}')
      expect(last.assignment?.inputs).toEqual([
        { artifact_id: 'draft', files: [] },
        {
          artifact_id: 'valid',
          files: paths.map((path) => ({ path })),
        },
        { artifact_id: 'unsourced', files: [] },
      ])
      expect(last.history).toEqual([
        { text: 'Q3_TOOL {"tool":"list"}', feedback: { result: paths } },
        {
          nativeRead: { callId: 'call_2', path: 'optional.txt' },
          feedback: { error: 'Invalid or unauthorized tool request.' },
        },
        {
          nativeRead: { callId: 'call_3', path: 'valid.txt' },
          feedback: { result: 'valid test marker' },
        },
      ])
      const usage = t.state.usage.calls()
      expect(usage).toHaveLength(4)
      expect(new Set(usage.map(({ requestId }) => requestId)).size).toBe(4)
    } finally {
      await t.close()
    }
  },
  30000,
)

async function start(
  send: ModelSend,
  definition = step,
  extra = '',
  consumer: boolean | string = false,
  userConfig = '',
  priorReport: boolean | 'different tree' = false,
  beforeStart?: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const t = await setup(
    '/bin/true',
    `    cwd: .\n${extra}`,
    definition,
    consumer,
    '',
    send,
  )
  try {
    const home = join(t.root, 'user')
    mkdirSync(home, { recursive: true })
    writeFileSync(
      join(home, 'config.yaml'),
      `${userConfig}llm:
  model: team/vendor/model
  connections:
    team:
      provider: openai
      models:
        vendor/model: {}
`,
    )
    if (definition.includes('type: tool')) await t.trust()
    if (priorReport) {
      writeFileSync(join(t.root, 'report.md'), 'Earlier reviewed version')
      t.git('add', 'report.md')
      t.git('commit', '-qm', 'previous report')
      if (priorReport === 'different tree') {
        writeFileSync(join(t.root, 'keep.txt'), 'new baseline')
        t.git('add', 'keep.txt')
        t.git('commit', '-qm', 'unrelated baseline change')
      }
    }
    await beforeStart?.(t)
    const id = await t.start()
    const current = () => t.state.executions.get(id)
    const run = current().runs[0]
    if (!run) throw Error('No reserved work.')
    const history = () => t.state.tools.invocations(run.id)
    const settled = async () => {
      await until(() => current().state.execution.status !== 'running')
      return current().state.steps[run.stepId]
    }
    return { ...t, id, run, current, history, settled }
  } catch (error) {
    await t.close()
    throw error
  }
}

linux(
  'manual STEP approval publishes a reviewed native-read response to main',
  async () => {
    const marker = `sample-${randomUUID()}`
    const nativeRead = { callId: 'call_sample', path: 'sample.txt' }
    const turns: Parameters<ModelSend>[0][] = []
    const t = await start(
      async (input) => {
        turns.push(input)
        expect(input.promptKind).toBe('ordinary-step')
        expect(input.nativeWeb).toBeUndefined()
        if (turns.length === 1) {
          expect(input.nativeRead).toBe(true)
          expect(input.prompt).not.toContain(marker)
          return { ...reply, text: '', nativeRead }
        }
        expect(turns).toHaveLength(2)
        expect(JSON.parse(input.prompt).history).toEqual([
          { nativeRead, feedback: { result: marker } },
        ])
        return { ...reply, text: marker }
      },
      step,
      '',
      false,
      '',
      false,
      async ({ c, root, git }) => {
        git('config', '--local', 'user.name', 'Trial')
        git('config', '--local', 'user.email', 'trial@example.invalid')
        writeFileSync(join(root, 'sample.txt'), marker)
        git('add', 'sample.txt')
        git('commit', '-qm', 'Add trial sample')
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'trial' },
          content: `---
schema_version: 1
version: "1.0.0"
description: Inspect the trial sample
model: team/vendor/model
gate: manual
inputs: [sample]
outputs:
  result: {paths: [result.txt]}
tasks:
  - inspect:
      type: llm
      output_format: text
      read: [sample]
      write: [{result: {from: response}}]
pass: [{kind: exists, artifact: result}]
---
<!-- inspect -->
Read sample.txt and return its exact contents.
<!-- /inspect -->
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'trial' },
          content: `---
schema_version: 1
version: "1.0.0"
description: Trial stage
steps: [trial]
---
<!-- SYSTEM PROMPT -->
Follow the task instructions.
<!-- /SYSTEM PROMPT -->
`,
        })
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: `---
schema_version: 1
version: "1.0.0"
description: Manual approval trial
stages: [trial]
sources:
  sample: {paths: [sample.txt]}
---
`,
        })
      },
    )
    try {
      const { c, git, id, root, run } = t
      const base = git('rev-parse', 'main').toString().trim()
      await t.settled()
      expect(turns).toHaveLength(2)
      expect(await c.execution.getStepRun(run.id)).toMatchObject({
        stepId: 'trial.trial',
        status: 'waiting',
      })
      expect(existsSync(join(root, 'result.txt'))).toBe(false)
      const result = await c.review.getResult({ stepRunId: run.id })
      expect(result).toMatchObject({
        gate: 'manual',
        approval: null,
        canApprove: true,
        review: { total: 0, remaining: 0 },
        blockingTickets: [],
      })
      expect(await c.review.getChecks(result.ref)).toMatchObject([
        { check: { kind: 'exists', artifact: 'result' }, status: 'passed' },
      ])
      expect(result.outputs).toHaveLength(1)
      const [output] = result.outputs
      if (!output) throw Error('Missing trial output.')
      expect(
        await c.artifacts.getOutputView({
          ...output,
          stepRunId: run.id,
        }),
      ).toMatchObject({
        kind: 'document',
        file: { path: 'result.txt', binary: false },
      })
      expect(
        await c.artifacts.getFileContent({
          ...output,
          path: 'result.txt',
        }),
      ).toEqual({ encoding: 'utf8', content: marker })
      await expect(
        c.review.approve({ ...result.ref, revision: base }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect((await c.review.getResult(result.ref)).approval).toBeNull()
      expect(git('rev-parse', 'main').toString().trim()).toBe(base)

      const approval = await c.review.approve(result.ref)
      expect(approval).toMatchObject({ actor: 'user', result: result.ref })
      expect((await c.review.getResult(result.ref)).approval).toEqual(approval)
      expect((await c.execution.getState(id)).execution.status).toBe(
        'completed',
      )
      expect((await c.execution.getStepRun(run.id)).status).toBe('completed')
      expect(git('rev-parse', 'main^').toString().trim()).toBe(base)
      expect(git('show', 'main:result.txt').toString()).toBe(marker)
      expect(readFileSync(join(root, 'result.txt'), 'utf8')).toBe(marker)
      expect(git('diff', '--name-only', base, 'main').toString()).toBe(
        'result.txt\n',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'project server isolates ordinary, reply and built-in repair STEP web effects across consent and reopen',
  async () => {
    const web = webFixture()
    const turns: Parameters<ModelSend>[0][] = []
    const repaired = '# Revised fixture report\n'
    const discussed = 'Reviewed the report with public reference material.'
    const send: ModelSend = async (input) => {
      turns.push(input)
      const prompt = JSON.parse(input.prompt)
      expect(input.nativeRead).toBeUndefined()
      if (prompt.discussion?.actor === 'Assistant') {
        expect(input.nativeWeb).toBeUndefined()
        expect(prompt).not.toHaveProperty('web_history')
        return {
          ...reply,
          text: '{"content":"Assistant reply stays offline."}',
        }
      }
      const lane =
        input.promptKind === 'repair-step'
          ? 'repair'
          : prompt.discussion
            ? 'reply'
            : 'ordinary'
      const history = prompt.discussion ? prompt.web_history : prompt.history
      if (input.nativeWeb !== true) {
        expect(history ?? []).toEqual([])
        return prompt.discussion
          ? { ...reply, text: '{"content":"STEP reply stays offline."}' }
          : reply
      }
      if (!history?.length) return web.propose(lane)
      expect(history).toEqual(web.history(lane))
      for (const other of ['ordinary', 'reply', 'repair'])
        if (other !== lane)
          expect(input.prompt).not.toContain(web.result(other))
      return {
        ...reply,
        text:
          lane === 'repair'
            ? repaired
            : lane === 'reply'
              ? JSON.stringify({ content: discussed })
              : reply.text,
      }
    }
    const t = await start(send)
    const stepId = t.run.stepId
    const target = (executionId: string) => ({ executionId, stepId })
    type Client = typeof t.c
    async function waiting(state: ProjectState, executionId: string) {
      const [run] = state.executions.get(executionId).runs
      if (!run) throw Error('Missing web fixture run.')
      await until(() => state.executions.run(run.id).status === 'waiting')
      return run
    }
    async function execute(c: Client, state: ProjectState) {
      const preview = await c.execution.preview({ flow, force: true })
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const run = await waiting(state, executionId)
      return { executionId, run }
    }
    async function withServer(
      phase: string,
      check: (c: Client, state: ProjectState) => Promise<void>,
    ) {
      const project = await discoverProject(t.root)
      const state = ProjectState.open(t.root)
      const socket = join(t.root, `${phase}.sock`)
      const server = serveProject(
        socket,
        project,
        state,
        () => {},
        15000,
        send,
        undefined,
        web.transport,
      )
      let c: Client | undefined
      try {
        c = await connectProject(socket)
        await check(c, state)
      } finally {
        await c?.close()
        await server.stop(true)
        state.close()
      }
    }
    async function approve(
      c: Client,
      state: ProjectState,
      runId: string,
      id: string,
    ) {
      await c.review.approve(
        (await c.review.getResult({ stepRunId: runId })).ref,
      )
      await until(
        () => state.executions.get(id).state.execution.status === 'completed',
      )
    }
    async function discuss(
      c: Client,
      state: ProjectState,
      context: { stepRunId: string; workId: string; revision: string },
      expected: string,
      withAssistant = false,
    ) {
      const ticket = await c.tickets.createFeedback({
        context,
        target: { kind: 'step' },
        intent: 'discuss',
        content: 'Discuss the fixture result.',
      })
      for (const [participant, content] of [
        [{ type: 'step', stepId } as const, expected] as const,
        ...(withAssistant
          ? [[{ type: 'assistant' }, 'Assistant reply stays offline.'] as const]
          : []),
      ]) {
        const sent = await c.tickets.sendMessage({
          ticketId: ticket.id,
          content: 'Please review.',
          mentions: [{ participant }],
        })
        await until(() =>
          state.tickets
            .get(ticket.id)
            .messages.some((m) => m.replyTo === sent.id),
        )
        const transcript = await c.tickets.listMessages({ ticketId: ticket.id })
        expect(
          transcript.items.filter((m) => m.replyTo === sent.id),
        ).toMatchObject([{ sender: participant, content }])
        for (const name of ['ordinary', 'reply', 'repair'])
          expect(JSON.stringify(transcript)).not.toContain(web.result(name))
      }
      expect((await c.tickets.getTicket(ticket.id)).discussionTurns).toBe(
        withAssistant ? 2 : 1,
      )
    }
    const context = ({ id, workId, revision }: typeof t.run) => ({
      stepRunId: id,
      workId,
      revision,
    })
    try {
      await waiting(t.state, t.id)
      await approve(t.c, t.state, t.run.id, t.id)
      const key = { ...flow, kind: 'step' } as const
      const { revision } = await t.c.workflow.getDefinition(key)
      await t.c.workflow.saveDefinition({
        key,
        revision,
        content: step.replace(
          'gate: manual',
          'gate: manual\ninternet_access: true',
        ),
      })
      await t.c.project.endSession({ sessionId: t.c.project.session.id })

      await withServer('consent', async (c, state) => {
        const denied = await execute(c, state)
        const deniedTarget = target(denied.executionId)
        expect(await c.execution.getStepWebAccess(deniedTarget)).toMatchObject({
          status: 'confirmation-required',
        })
        await c.execution.decideStepWebAccess({
          ...deniedTarget,
          decision: 'offline',
        })
        expect(await c.execution.getStepWebAccess(deniedTarget)).toMatchObject({
          status: 'offline',
        })
        await discuss(
          c,
          state,
          context(denied.run),
          'STEP reply stays offline.',
        )
        await approve(c, state, denied.run.id, denied.executionId)
        const next = await execute(c, state)
        const nextTarget = target(next.executionId)
        expect(await c.execution.getStepWebAccess(nextTarget)).toMatchObject({
          status: 'confirmation-required',
        })
        await c.execution.decideStepWebAccess({
          ...nextTarget,
          decision: 'allow',
        })
        expect(turns.map(({ nativeWeb }) => nativeWeb)).toEqual(
          Array(4).fill(undefined),
        )
        expect(web.dns).toEqual([])
        expect(web.sends).toEqual([])
        web.receipts(t.root, state, [])
        await approve(c, state, next.run.id, next.executionId)
      })

      await withServer('allowed', async (c, state) => {
        const { executionId, run } = await execute(c, state)
        expect(
          await c.execution.getStepWebAccess(target(executionId)),
        ).toMatchObject({
          status: 'allowed',
        })
        expect(
          state.executions.get(executionId).flow.stages[0]?.steps[0]
            ?.internetAccess,
        ).toBe(true)
        expect(readFileSync(join(run.worktree, 'report.md'), 'utf8')).toBe(
          reply.text,
        )
        await discuss(c, state, context(run), discussed, true)
        const ticket = await c.tickets.createFeedback({
          context: context(run),
          target: { kind: 'step' },
          intent: 'request_changes',
          content: 'Revise the fixture report.',
        })
        await c.tickets.decideFeedback({
          ticketId: ticket.id,
          context: context(run),
          outcome: 'repair',
          reason: 'Authorize the revised report.',
        })
        const preview = await c.review.previewRepair(ticket.id)
        const repair = await c.review.confirmRepair({ previewId: preview.id })
        await until(
          () => state.tickets.get(ticket.id).ticket.repairRounds === 1,
        )
        const repairRun = state.executions.run(repair.stepRunId)
        expect(
          readFileSync(join(repairRun.worktree, 'report.md'), 'utf8'),
        ).toBe(repaired)
        const result = await c.review.getResult({ stepRunId: repair.stepRunId })
        expect(await c.review.getChecks(result.ref)).toMatchObject([
          { status: 'passed' },
        ])
        expect(
          (await c.tickets.getResolution(ticket.id))?.verification?.outcome,
        ).toBe('passed')
        expect(
          turns
            .slice(4)
            .map(({ nativeWeb, promptKind }) => [nativeWeb, promptKind]),
        ).toEqual([
          [true, 'ordinary-step'],
          [true, 'ordinary-step'],
          [true, 'ticket-step'],
          [true, 'ticket-step'],
          [undefined, undefined],
          [true, 'repair-step'],
          [true, 'repair-step'],
        ])
        const names = ['ordinary', 'reply', 'repair']
        expect(web.sends).toEqual(names)
        expect(web.dns).toEqual(names.map(() => 'reference.example.com'))
        const calls = state.usage.executionCalls(executionId)
        expect(calls).toHaveLength(6)
        expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(6)
        for (const call of calls)
          expect(call.cost).toEqual({ kind: 'reported', charge: reply.charge })
        for (const binding of web.receipts(t.root, state, names)) {
          const proposal = calls.find(
            ({ requestId }) => requestId === binding.requestId,
          )
          if (proposal?.owner !== 'step') throw Error('Missing proposal usage.')
          expect(proposal.stepRunId).toBe(binding.stepRunId)
          const related = calls.filter(
            (call) =>
              call.owner === 'step' &&
              call.taskInvocationId === proposal.taskInvocationId,
          )
          expect(related).toHaveLength(2)
          if (binding.callId === 'call_reply')
            expect(proposal.taskInvocationId).toMatch(/^discussion:web-/)
          else expect(proposal.taskInvocationId).toBe(binding.invocationId)
        }
        expect(
          state.usage.calls().filter(({ owner }) => owner === 'assistant'),
        ).toHaveLength(1)
      })
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const firstStatus of [429, 503]) {
  const failover = firstStatus === 429
  linux(
    `project server STEP search ${failover ? 'switches providers once after 429' : 'returns bounded feedback without fallback after 503'}`,
    async () => {
      const query = '  µm-scale clock skew under thermal gradients?  '
      const nativeWeb = {
        kind: 'search' as const,
        callId: 'call_search',
        query,
      }
      const privateContext = 'Private fixture context: unreleased timing notes.'
      const report = failover
        ? '# Public timing reference\n'
        : '# No reference\n'
      const output = {
        ...reply,
        text: report,
        tokens: { input: 25, output: 5 },
      }
      const turns: Parameters<ModelSend>[0][] = []
      const send: ModelSend = async (input) => {
        turns.push(input)
        if (turns.length === 1) return { ...reply, text: '', nativeWeb }
        if (turns.length === 2) return output
        throw Error('Unexpected model dispatch.')
      }

      const publicIP = '93.184.216.34'
      const dns: string[] = []
      const providers: SearchProvider[] = []
      const posts: unknown[] = []
      const bodies = {
        tavily: await providerReply('tavily').text(),
        tinyfish: await providerReply('tinyfish').text(),
      }
      const transport: StepWebTransportDependencies = {
        async resolve(host) {
          dns.push(host)
          return [publicIP]
        },
        send(options, receive) {
          return Object.assign(new EventEmitter(), {
            end(body?: string) {
              const provider =
                options.path === '/search' ? 'tavily' : 'tinyfish'
              const statusCode = posts.length === 0 ? firstStatus : 200
              providers.push(provider)
              const {
                protocol,
                hostname,
                port,
                servername,
                method,
                path,
                headers,
              } = options
              posts.push({
                protocol,
                hostname,
                port,
                servername,
                method,
                path,
                headers,
                body,
              })
              const text =
                statusCode === 200
                  ? bodies[provider]
                  : 'Synthetic provider diagnostics. '.repeat(1024)
              receive(
                Object.assign(Readable.from([Buffer.from(text)]), {
                  statusCode,
                  rawHeaders: ['content-type', 'application/json'],
                  complete: true,
                }) as unknown as IncomingMessage,
              )
            },
            destroy() {},
          }) as unknown as ClientRequest
        },
      }
      const t = await setup(
        '/bin/true',
        '    cwd: .\n',
        step
          .replace('gate: manual', 'gate: manual\ninternet_access: true')
          .replace('Generate the report.', privateContext),
        false,
        '',
        send,
        transport,
      )
      try {
        const home = join(t.root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
        )
        const executionId = await t.start()
        const current = () => t.state.executions.get(executionId)
        await until(() => current().state.execution.status !== 'running')
        expect(current().state.execution.status).toBe('waiting')
        const [run] = current().runs
        if (!run) throw Error('Missing search fixture run.')
        const [invocation] = t.state.tools.invocations(run.id)
        if (!invocation) throw Error('Missing search fixture invocation.')
        expect(
          await t.c.execution.getStepWebAccess({
            executionId,
            stepId: run.stepId,
          }),
        ).toMatchObject({ status: 'allowed' })
        expect(readFileSync(join(run.worktree, 'report.md'), 'utf8')).toBe(
          report,
        )

        const [first] = providers
        if (!first) throw Error('Missing keyless search POST.')
        const other = first === 'tavily' ? 'tinyfish' : 'tavily'
        const expectedProviders: SearchProvider[] = failover
          ? [first, other]
          : [first]
        expect(providers).toEqual(expectedProviders)
        const expected = expectedProviders.map((provider) => {
          const outbound = expectedOutbound(provider, query)
          const url = new URL(outbound.url)
          return {
            protocol: url.protocol,
            hostname: publicIP,
            port: 443,
            servername: url.hostname,
            method: outbound.method,
            path: url.pathname,
            headers: {
              ...outbound.headers,
              Host: url.host,
              'Content-Length': Buffer.byteLength(outbound.body),
              Connection: 'close',
            },
            body: outbound.body,
          }
        })
        expect(dns).toEqual(expected.map(({ servername }) => servername))
        // Exact header and body equality excludes credentials and model context.
        expect(posts).toStrictEqual(expected)

        const result = JSON.stringify({
          provider: other,
          results: [
            {
              title: 'Setup time',
              excerpt: 'Stable input before the clock edge.',
              url: `https://${other}.example.invalid/setup`,
            },
          ],
        })
        const error = 'invalid_response'
        expect(
          turns.map(({ nativeWeb, promptKind }) => [nativeWeb, promptKind]),
        ).toEqual([
          [true, 'ordinary-step'],
          [true, 'ordinary-step'],
        ])
        expect(turns[0]?.prompt).toContain(privateContext)
        expect(JSON.parse(turns[1]?.prompt ?? '{}').history).toEqual([
          { nativeWeb, feedback: failover ? { result } : { error } },
        ])

        using db = new Database(
          join(t.root, '.q3studio', 'state', 'project.sqlite'),
          { readonly: true },
        )
        const bindings = db
          .query<StepWebBinding, []>(
            `SELECT invocation_id AS invocationId, request_id AS requestId,
              step_run_id AS stepRunId, call_id AS callId, kind,
              argument_digest AS argumentDigest, scope_digest AS scopeDigest
             FROM step_web_intents`,
          )
          .all()
        expect(bindings).toHaveLength(1)
        const [binding] = bindings
        if (!binding) throw Error('Missing search journal binding.')
        expect(binding).toMatchObject({
          invocationId: invocation.id,
          stepRunId: run.id,
          callId: nativeWeb.callId,
          kind: 'search',
        })
        expect(
          db
            .query(
              'SELECT ordinal, route, outcome FROM step_web_attempts ORDER BY ordinal',
            )
            .all(),
        ).toEqual(
          failover
            ? [
                { ordinal: 1, route: first, outcome: 'rate_limited' },
                { ordinal: 2, route: other, outcome: 'succeeded' },
              ]
            : [{ ordinal: 1, route: first, outcome: 'failed' }],
        )
        expect(t.state.stepWeb.existing(binding)).toEqual({
          status: 'terminal',
          attempts: expectedProviders.length,
          feedback: failover
            ? { kind: 'result', text: result }
            : { kind: 'error', code: error },
        })

        const calls = t.state.usage.calls()
        expect(calls).toHaveLength(2)
        expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(2)
        for (const call of calls) {
          expect(call).toMatchObject({
            owner: 'step',
            executionId,
            stepRunId: run.id,
            taskInvocationId: invocation.id,
            connectionId: 'team',
            modelId: 'vendor/model',
            cost: { kind: 'reported', charge: reply.charge },
          })
        }
        expect(
          calls.find(({ requestId }) => requestId === binding.requestId)
            ?.tokens,
        ).toEqual(reply.tokens)
        expect(
          calls.find(({ requestId }) => requestId !== binding.requestId)
            ?.tokens,
        ).toEqual(output.tokens)
      } finally {
        await t.close()
      }
    },
    20000,
  )
}

linux(
  'STEP web consent distinguishes fresh and offline findings and persists only explicit decisions',
  async () => {
    const turns: Parameters<ModelSend>[0][] = []
    const release = Promise.withResolvers<void>()
    const webStep = step.replace(
      'gate: manual',
      'gate: manual\ninternet_access: true',
    )
    const t = await start(async (request) => {
      turns.push(request)
      expect(request.nativeWeb).toBeUndefined()
      if (turns.length === 1) await release.promise
      return reply
    }, webStep)
    const { c, state } = t
    const actor = t.run.stepId
    const read = (id: string) => state.executions.get(id)
    const access = (id: string) => stepWebAccess(state, read(id), actor)
    const define = async (content: string) => {
      const key = { ...flow, kind: 'step' } as const
      const { revision } = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({ key, revision, content })
    }
    const execute = async () => {
      const preview = await c.execution.preview({ flow, force: true })
      return (await c.execution.execute({ previewId: preview.id })).executionId
    }
    const waiting = async (id: string) => {
      await until(() => read(id).state.execution.status !== 'running')
      expect(read(id).state.execution.status).toBe('waiting')
    }
    const approve = async (id: string) => {
      const [run] = read(id).runs
      if (!run) throw Error('Missing run.')
      await c.review.approve(state.results.get(run.id).result.ref)
      await until(() => read(id).state.execution.status === 'completed')
    }
    const completedFinding = (id: string) => {
      const [run] = read(id).runs
      if (!run) throw Error('Missing run.')
      const [invocation] = state.tools.invocations(run.id)
      if (!invocation) throw Error('Missing invocation.')
      return state.models.get(invocation.id)?.completedFinding
    }
    const conflict = expect.objectContaining({ code: 'CONFLICT' })
    try {
      await until(() => turns.length === 1)
      expect(state.models.findStepSession(flow, actor)).toBeDefined()
      expect(access(t.id)).toBe('allowed')
      release.resolve()
      await waiting(t.id)
      expect(access(t.id)).toBe('allowed')
      expect(completedFinding(t.id)).toHaveProperty('webEligible', true)
      expect(() =>
        decideStepWebAccess(state, read(t.id), actor, 'allow'),
      ).toThrow(conflict)
      await approve(t.id)

      const freshAgain = await execute()
      await waiting(freshAgain)
      expect(access(freshAgain)).toBe('allowed')
      const freshPrompt = JSON.parse(turns.at(-1)?.prompt ?? '{}')
      expect(freshPrompt.historical_findings.items[0]).toMatchObject({
        response: reply.text,
      })
      expect(freshPrompt.historical_findings.items[0]).not.toHaveProperty(
        'webEligible',
      )
      await approve(freshAgain)

      await define(step)
      const offline = await execute()
      await waiting(offline)
      expect(access(offline)).toBe('offline')
      expect(completedFinding(offline)).toBeDefined()
      expect(completedFinding(offline)).not.toHaveProperty('webEligible')
      const legacy = read(offline)
      const captured = legacy.flow.stages[0]?.steps[0]
      if (!captured) throw Error('Missing captured STEP.')
      captured.internetAccess = true
      expect(stepWebAccess(state, legacy, actor)).toBe('offline')
      expect(() => decideStepWebAccess(state, legacy, actor, 'allow')).toThrow(
        conflict,
      )
      await approve(offline)
      // A pre-upgrade finding could have declared web without ever enabling it.
      const historical = read(offline)
      const historicalStep = historical.flow.stages[0]?.steps[0]
      if (!historicalStep) throw Error('Missing historical STEP.')
      historicalStep.internetAccess = true
      state.executions.save(historical)

      await define(webStep)
      const declined = await execute()
      await waiting(declined)
      expect(access(declined)).toBe('confirmation-required')
      const pending = read(declined)
      const otherStep = ` ${actor} ` as typeof actor
      const otherFlow = read(declined)
      otherFlow.flow.key = { ...flow, source: { kind: 'site', siteId: 'site' } }
      expect(stepWebAccess(state, otherFlow, actor)).toBe('offline')
      expect(() =>
        decideStepWebAccess(state, otherFlow, actor, 'allow'),
      ).toThrow(conflict)
      expect(() =>
        decideStepWebAccess(state, pending, otherStep, 'allow'),
      ).toThrow(conflict)
      expect(() =>
        decideStepWebAccess(state, pending, actor, 'invalid' as 'allow'),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
      expect(access(declined)).toBe('confirmation-required')
      decideStepWebAccess(state, pending, actor, 'offline')
      expect(() => decideStepWebAccess(state, pending, actor, 'allow')).toThrow(
        conflict,
      )
      expect(access(declined)).toBe('offline')
      await c.execution.pause(declined)
      const reopened = ProjectState.open(t.root)
      try {
        expect(read(declined).state.execution.status).toBe('paused')
        expect(stepWebAccess(reopened, pending, actor)).toBe('offline')
        await c.execution.resume(declined)
        await waiting(declined)
        expect(access(declined)).toBe('offline')
        await approve(declined)

        const allowed = await execute()
        await waiting(allowed)
        expect(access(allowed)).toBe('confirmation-required')
        expect(() =>
          decideStepWebAccess(reopened, pending, actor, 'allow'),
        ).toThrow(conflict)
        expect(access(allowed)).toBe('confirmation-required')
        decideStepWebAccess(reopened, read(allowed), actor, 'allow')
        expect(access(allowed)).toBe('allowed')
        expect(access(declined)).toBe('offline')
        expect(() =>
          decideStepWebAccess(state, read(allowed), actor, 'allow'),
        ).toThrow(conflict)
        await approve(allowed)

        const next = await execute()
        await waiting(next)
        expect(stepWebAccess(reopened, read(next), actor)).toBe('allowed')
        expect(completedFinding(next)).toHaveProperty('webEligible', true)
        await approve(next)

        for (const declaration of ['internet_access: false', '']) {
          await define(
            step.replace('gate: manual', `gate: manual\n${declaration}`),
          )
          const disabled = await execute()
          await waiting(disabled)
          expect(access(disabled)).toBe('offline')
          await approve(disabled)
        }
        webFixture().receipts(t.root, reopened, [])
      } finally {
        reopened.close()
      }
    } finally {
      release.resolve()
      await t.close()
    }
  },
  30000,
)

linux(
  'STEP web consent IPC validates pending decisions and preserves their scope across reopen',
  async () => {
    let sends = 0
    const send: ModelSend = async () => {
      sends++
      return { ...reply, text: '# Private fixture finding\n' }
    }
    const stepId = 'design review.lint pass'
    const t = await start(send, step, '', false, '', false, async ({ c }) => {
      for (const [kind, declaration] of [
        ['flow', 'stages: [{chip: {as: "design review"}}]'],
        ['stage', 'steps: [{chip: {as: "lint pass"}}]'],
      ] as const) {
        const key = { ...flow, kind }
        const { revision } = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision,
          content: `---
schema_version: 1
version: "1.0.0"
description: STEP consent fixture
${declaration}
---
${kind === 'stage' ? '<!-- SYSTEM PROMPT -->\nFollow the task instructions.\n<!-- /SYSTEM PROMPT -->' : ''}
`,
        })
      }
    })
    type Client = Awaited<ReturnType<typeof connectProject>>
    const ref = (executionId: string) => ({ executionId, stepId }) as const
    const waiting = async (state: ProjectState, id: string) => {
      const status = () => state.executions.get(id).state.execution.status
      await until(() => status() !== 'running')
      expect(status()).toBe('waiting')
    }
    const approve = async (client: Client, state: ProjectState, id: string) => {
      const [run] = state.executions.get(id).runs
      if (!run) throw Error('Missing consent fixture run.')
      await client.review.approve(state.results.get(run.id).result.ref)
      await until(
        () => state.executions.get(id).state.execution.status === 'completed',
      )
    }
    const execute = async (client: Client, state: ProjectState) => {
      const preview = await client.execution.preview({ flow, force: true })
      const { executionId } = await client.execution.execute({
        previewId: preview.id,
      })
      await waiting(state, executionId)
      return executionId
    }
    const conflict = { code: 'CONFLICT' }
    const invalid = { code: 'VALIDATION_ERROR' }
    try {
      await waiting(t.state, t.id)
      expect(t.run.stepId).toBe(stepId)
      expect(await t.c.execution.getStepWebAccess(ref(t.id))).toEqual({
        ...ref(t.id),
        status: 'offline',
        editable: false,
      })
      await approve(t.c, t.state, t.id)
      const key = { ...flow, kind: 'step' } as const
      const { revision } = await t.c.workflow.getDefinition(key)
      await t.c.workflow.saveDefinition({
        key,
        revision,
        content: step.replace(
          'gate: manual',
          'gate: manual\ninternet_access: true',
        ),
      })
      await t.c.project.endSession({ sessionId: t.c.project.session.id })

      const project = await discoverProject(t.root)
      async function withServer<T>(
        phase: string,
        check: (
          client: Client,
          state: ProjectState,
          observer: Client,
          proxy: {
            connect: () => Promise<Client>
            replyWith: (body: unknown) => void
            replay: (input: unknown) => Promise<Response>
          },
        ) => Promise<T>,
      ) {
        const state = ProjectState.open(t.root)
        const socket = join(t.root, `${phase}.sock`)
        const server = serveProject(
          socket,
          project,
          state,
          () => {},
          15000,
          send,
        )
        const unix = join(t.root, `${phase}-proxy.sock`)
        let headers: Headers | undefined
        let forged: unknown
        const proxy = Bun.serve({
          unix,
          fetch(request) {
            const path = new URL(request.url).pathname
            if (path === '/execution/getStepWebAccess') {
              headers = new Headers(request.headers)
              if (forged !== undefined) return Response.json(forged)
            }
            return fetch(request, { unix: socket })
          },
        })
        const clients: Client[] = []
        const connect = async (path: string) => {
          const client = await connectProject(path)
          clients.push(client)
          return client
        }
        try {
          const client = await connect(unix)
          const observer = await connect(socket)
          return await check(client, state, observer, {
            connect: () => connect(unix),
            replyWith: (body) => {
              forged = body
            },
            replay: (input) => {
              if (!headers) throw Error('Missing fixture request headers.')
              headers.set('content-type', 'application/json')
              return fetch('http://localhost/execution/decideStepWebAccess', {
                unix: socket,
                method: 'POST',
                headers,
                body: JSON.stringify(input),
              })
            },
          })
        } finally {
          await Promise.allSettled(clients.map((client) => client.close()))
          await proxy.stop(true)
          await server.stop(true)
          state.close()
        }
      }

      const declined = await withServer(
        'decision',
        async (client, state, observer, proxy) => {
          const historical = await execute(client, state)
          await approve(client, state, historical)
          const id = await execute(client, state)
          const target = ref(id)
          const pending = {
            ...target,
            status: 'confirmation-required',
            editable: true,
          } as const
          const allow = { ...target, decision: 'allow' } as const
          const get = client.execution.getStepWebAccess
          const decide = client.execution.decideStepWebAccess
          expect(client.info.access).toBe('manager')
          expect(observer.info.access).toBe('read_only')
          expect(await get(target)).toEqual(pending)
          expect(await observer.execution.getStepWebAccess(target)).toEqual({
            ...pending,
            editable: false,
          })
          expect(await get(ref(historical))).toEqual({
            ...ref(historical),
            status: 'confirmation-required',
            editable: false,
          })
          await client.execution.pause(id)
          const paused = state.executions.get(id)
          expect(paused.state.execution.status).toBe('paused')
          const atPause = sends
          const usage = state.usage.executionCalls(id)
          const chat = await observer.assistant.getSession()

          await expect(
            observer.execution.decideStepWebAccess(allow),
          ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          await expect(
            decide({ ...allow, executionId: historical }),
          ).rejects.toMatchObject(conflict)
          const unknownStep = {
            ...target,
            stepId: 'design review.lint pass ',
          } as const
          const notFound = { code: 'NOT_FOUND' }
          for (const missing of [unknownStep, ref('missing-execution')]) {
            await expect(get(missing)).rejects.toMatchObject(notFound)
            await expect(
              decide({ ...missing, decision: 'allow' }),
            ).rejects.toMatchObject(notFound)
          }
          for (const malformed of [
            { ...target, executionId: '' },
            { ...target, stepId: 'unqualified' as typeof stepId },
            { ...target, extra: true },
          ]) {
            await expect(get(malformed)).rejects.toMatchObject(invalid)
          }
          for (const malformed of [
            { ...allow, decision: 'invalid' as 'allow' },
            { ...allow, extra: true },
          ]) {
            await expect(decide(malformed)).rejects.toMatchObject(invalid)
          }
          for (const malformed of [
            { ...pending, findings: [] },
            { ...pending, status: 'unknown' },
            { ...pending, status: 'allowed' },
            { ...pending, stepId: 'wrong.step' },
          ]) {
            proxy.replyWith(malformed)
            await expect(get(target)).rejects.toMatchObject({
              code: 'UNAVAILABLE',
            })
          }
          proxy.replyWith(undefined)
          expect(await get(target)).toEqual(pending)

          await client.close()
          const detached = await proxy.replay(allow)
          expect(detached.status).toBe(401)
          expect(await detached.json()).toMatchObject({
            code: 'PERMISSION_DENIED',
          })
          const manager = await proxy.connect()
          expect(await manager.execution.getStepWebAccess(target)).toEqual(
            pending,
          )
          const change = Promise.withResolvers<void>()
          const unsubscribe = observer.subscribe((event) => {
            if (
              event.type === 'project.changed' &&
              event.areas.includes('execution')
            )
              change.resolve()
          })
          try {
            const saved = await manager.execution.decideStepWebAccess({
              ...target,
              decision: 'offline',
            })
            expect(saved).toBeUndefined()
            await change.promise
          } finally {
            unsubscribe()
          }
          expect(await observer.execution.getStepWebAccess(target)).toEqual({
            ...target,
            status: 'offline',
            editable: false,
          })
          await expect(
            manager.execution.decideStepWebAccess(allow),
          ).rejects.toMatchObject(conflict)
          expect(state.executions.get(id)).toEqual(paused)
          expect(state.usage.executionCalls(id)).toEqual(usage)
          expect(await observer.assistant.getSession()).toEqual(chat)
          expect(sends).toBe(atPause)
          return id
        },
      )

      const allowed = await withServer('approval', async (client, state) => {
        const prior = {
          ...ref(declined),
          status: 'offline',
          editable: false,
        } as const
        const get = client.execution.getStepWebAccess
        const decide = client.execution.decideStepWebAccess
        expect(await get(ref(declined))).toEqual(prior)
        const { execution } = await client.execution.getState(declined)
        expect(execution.status).toBe('paused')
        await client.execution.resume(declined)
        await waiting(state, declined)
        expect(await get(ref(declined))).toEqual(prior)
        await approve(client, state, declined)

        const id = await execute(client, state)
        const target = ref(id)
        expect(await get(target)).toEqual({
          ...target,
          status: 'confirmation-required',
          editable: true,
        })
        await expect(
          decide({ ...ref(declined), decision: 'allow' }),
        ).rejects.toMatchObject(conflict)
        const before = state.executions.get(id)
        const calls = sends
        const request = { ...target, decision: 'allow' } as const
        const decisions = await Promise.allSettled([
          decide(request),
          decide(request),
        ])
        expect(decisions).toContainEqual({
          status: 'fulfilled',
          value: undefined,
        })
        expect(decisions).toContainEqual({
          status: 'rejected',
          reason: expect.objectContaining(conflict),
        })
        expect(await get(target)).toEqual({
          ...target,
          status: 'allowed',
          editable: false,
        })
        expect(state.executions.get(id)).toEqual(before)
        expect(sends).toBe(calls)
        await approve(client, state, id)
        return id
      })

      await withServer('reopened', async (client, state) => {
        const next = await execute(client, state)
        for (const id of [allowed, next])
          expect(await client.execution.getStepWebAccess(ref(id))).toEqual({
            ...ref(id),
            status: 'allowed',
            editable: false,
          })
        expect(await client.execution.getStepWebAccess(ref(declined))).toEqual({
          ...ref(declined),
          status: 'offline',
          editable: false,
        })
        await approve(client, state, next)
      })
    } finally {
      await t.close()
    }
  },
  30000,
)

linux(
  'ordinary tasks share final findings but not native read bytes or grants across tasks and Executes',
  async () => {
    const privatePath = 'private-input.txt'
    const canaries = ['FIRST_PRIVATE_FILE_CANARY', 'SECOND_PRIVATE_FILE_CANARY']
    const marker = 'Keep the independent reset check.'
    const turns: Parameters<ModelSend>[0][] = []
    const releaseFirst = Promise.withResolvers<void>()
    const definition = `---
schema_version: 1
version: "1.0.0"
description: Remember a conclusion without replaying artifact bytes
gate: manual
inputs: [{private_input: {required: false}}]
outputs: {report: {paths: [report.md]}}
tasks:
  - inspect: {type: llm, output_format: text, read: [private_input]}
  - summarize:
      type: llm
      output_format: markdown
      write: [{report: {from: response}}]
run:
  - inspect: {next: [summarize]}
  - summarize
pass: [{kind: exists, artifact: report}]
---
<!-- inspect -->
Investigate the private input.
<!-- /inspect -->
<!-- summarize -->
Summarize conclusions without opening the input.
<!-- /summarize -->
`
    const t = await start(
      async (request) => {
        turns.push(request)
        if (turns.length === 1) await releaseFirst.promise
        switch ((turns.length - 1) % 4) {
          case 0:
            return {
              ...reply,
              text: '',
              nativeRead: { callId: `call_${turns.length}`, path: privatePath },
            }
          case 1:
            return {
              ...reply,
              text: JSON.stringify({ next: 'summarize', response: marker }),
            }
          case 2:
            return {
              ...reply,
              text: `Q3_TOOL ${JSON.stringify({ tool: 'read', path: privatePath })}`,
            }
          default:
            return reply
        }
      },
      definition,
      '',
      false,
      '',
      false,
      async ({ c, git, root }) => {
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            `\nsources: {private_input: {paths: [${privatePath}]}}\n---\n`,
          ),
        })
        writeFileSync(join(root, privatePath), canaries[0] ?? '')
        git('add', privatePath)
        git('commit', '-qm', 'first input revision')
      },
    )
    try {
      await until(() => turns.length === 1)
      t.state.models.setStepSelection(t.id, t.run.stepId, {
        model: 'next/vendor/other',
        variant: 'medium',
      })
      releaseFirst.resolve()
      expect((await t.settled())?.status).toBe('waiting')
      const first = t.current().runs[0]
      if (!first) throw Error('Missing first result.')
      await t.c.review.approve(t.state.results.get(first.id).result.ref)

      writeFileSync(join(t.root, privatePath), canaries[1] ?? '')
      t.git('add', privatePath)
      t.git('commit', '-qm', 'change input revision')
      const preview = await t.c.execution.preview({ flow, force: true })
      const { executionId } = await t.c.execution.execute({
        previewId: preview.id,
      })
      const second = () => t.state.executions.get(executionId)
      await until(() => second().state.execution.status !== 'running')
      expect(second().state.execution.status).toBe('waiting')
      expect(turns).toHaveLength(8)
      expect(turns[0]).toMatchObject({
        connectionId: 'team',
        modelId: 'vendor/model',
      })
      for (const turn of turns.slice(1, 4))
        expect(turn).toMatchObject({
          connectionId: 'next',
          modelId: 'vendor/other',
          variant: 'medium',
        })
      for (const turn of turns.slice(4)) {
        expect(turn).toMatchObject({
          connectionId: 'team',
          modelId: 'vendor/model',
        })
        expect(turn).not.toHaveProperty('variant')
      }
      const contexts = turns.map(({ prompt }) => JSON.parse(prompt))
      for (const [index, canary] of canaries.entries()) {
        const offset = index * 4
        const [initial, read, narrow, denied] = contexts.slice(
          offset,
          offset + 4,
        )
        expect(turns[offset]?.nativeRead).toBe(true)
        expect(turns[offset + 2]?.nativeRead).toBeUndefined()
        expect(turns[offset]?.prompt).not.toContain(canary)
        expect(read.history).toMatchObject([{ feedback: { result: canary } }])
        expect(narrow.access.read).toEqual([])
        expect(narrow.evidence).toEqual([])
        expect(narrow.historical_findings.items[0]).toMatchObject({
          step_session_id: initial.step_session_id,
          invocation_id: initial.assignment.invocation_id,
          origin_head_revision: initial.workspace.head_revision,
          response: marker,
        })
        for (const { prompt } of turns.slice(offset + 2, offset + 4))
          for (const bytes of canaries) expect(prompt).not.toContain(bytes)
        expect(denied.history).toMatchObject([
          { feedback: { error: 'Invalid or unauthorized tool request.' } },
        ])
        expect(denied.historical_findings).toEqual(narrow.historical_findings)
      }
      const later = contexts[4]
      expect(later.step_session_id).toBe(contexts[0].step_session_id)
      expect(later.work_id).not.toBe(contexts[0].work_id)
      expect(later.workspace.head_revision).not.toBe(first.revision)
      expect(later.evidence).toEqual([])
      expect(later.historical_findings.items).toContainEqual(
        expect.objectContaining({
          step_run_id: first.id,
          origin_head_revision: first.revision,
          response: marker,
        }),
      )
      expect(contexts[5].historical_findings).toEqual(later.historical_findings)
    } finally {
      releaseFirst.resolve()
      await t.close()
    }
  },
  30000,
)

for (const mode of [
  'paused',
  'changed input',
  'changed HEAD',
  'changed assignment',
] as const) {
  linux(
    `native STEP read rechecks authority after transport: ${mode}`,
    async () => {
      const prompts: string[] = []
      const gate = Promise.withResolvers<void>()
      const canceled = Promise.withResolvers<void>()
      const nativeRead = { callId: 'call_delayed', path: 'report.md' }
      const t = await start(
        async ({ prompt, nativeRead: enabled, signal }) => {
          expect(enabled).toBe(true)
          prompts.push(prompt)
          if (prompts.length > 1) return reply
          signal.addEventListener('abort', () => canceled.resolve(), {
            once: true,
          })
          await gate.promise
          return { ...reply, text: '', nativeRead }
        },
        step.replace('      write:', '      read: [report]\n      write:'),
        '',
        false,
        '',
        true,
      )
      try {
        await until(() => prompts.length === 1)
        const invocation = t.history()[0]
        if (!invocation) throw Error('Missing native fixture invocation.')
        const checkpoint = () => t.state.models.get(invocation.id)
        const pause = mode === 'paused' ? t.c.execution.pause(t.id) : undefined
        if (pause) await canceled.promise
        if (mode === 'changed input')
          writeFileSync(join(t.run.worktree, nativeRead.path), 'changed input')
        if (mode === 'changed HEAD')
          t.git(
            '-C',
            t.run.worktree,
            'commit',
            '--allow-empty',
            '-qm',
            'changed',
          )
        if (mode === 'changed assignment')
          t.state.tools.putInvocation({
            ...invocation,
            declarationId: 'replaced',
          })
        gate.resolve()
        await pause
        if (mode === 'paused') {
          await until(() => checkpoint()?.nativeRead !== undefined)
          expect(t.history()[0]?.status).toBe('paused')
          expect(checkpoint()?.history).toBeUndefined()
          expect(prompts).toHaveLength(1)
          await t.c.execution.resume(t.id)
          await until(() => prompts.length === 2)
          await t.settled()
          expect(JSON.parse(prompts[1] ?? '{}').history).toEqual([
            { nativeRead, feedback: { result: 'Earlier reviewed version' } },
          ])
        } else {
          await t.settled()
          if (mode === 'changed assignment') {
            expect(checkpoint()?.history).toBeUndefined()
            expect(checkpoint()?.nativeRead).toBeUndefined()
            expect(t.history()[0]?.declarationId).toBe('replaced')
          } else {
            expect(checkpoint()?.history).toMatchObject([
              {
                nativeRead,
                feedback: { error: 'Invalid or unauthorized tool request.' },
              },
            ])
          }
          expect(prompts).toHaveLength(1)
        }
      } finally {
        gate.resolve()
        await t.close()
      }
    },
    30000,
  )
}

linux(
  'a completed native read cannot resume model dispatch after revocation',
  async () => {
    const nativeRead = { callId: 'call_recorded', path: 'report.md' }
    const prompts: string[] = []
    const t = await start(
      async ({ prompt, nativeRead: enabled }) => {
        prompts.push(prompt)
        if (prompts.length !== 1) return reply
        expect(enabled).toBe(true)
        return { ...reply, text: '', nativeRead }
      },
      step.replace('      write:', '      read: [report]\n      write:'),
      'execution:\n  llm_budget: {amount: 1, currency: USD}\n',
      false,
      '',
      true,
    )
    try {
      await t.settled()
      const budget = await t.c.usage.getBudget({
        owner: 'execution',
        executionId: t.id,
      })
      const invocation = t.history()[0]
      if (budget?.owner !== 'execution' || !budget.held || !invocation)
        throw Error('Missing completed native read and budget hold.')
      expect(t.state.models.history(invocation.id)).toMatchObject([
        { nativeRead, feedback: { result: 'Earlier reviewed version' } },
      ])
      const record = t.current()
      const task = record.flow.stages
        .flatMap(({ steps }) => steps)
        .find(({ id }) => id === t.run.stepId)
        ?.tasks.find(({ id }) => id === invocation.taskId)
      if (task?.type !== 'llm') throw Error('Missing native fixture task.')
      task.read = []
      t.state.executions.save(record)
      await t.c.usage.increaseBudget({
        executionId: t.id,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: 3,
      })
      expect(await t.settled()).toMatchObject({ status: 'failed' })
      expect(prompts).toHaveLength(1)
      expect(t.state.usage.calls()).toHaveLength(1)
      expect(readFileSync(join(t.run.worktree, nativeRead.path), 'utf8')).toBe(
        'Earlier reviewed version',
      )
    } finally {
      await t.close()
    }
  },
  30000,
)

for (const mode of [
  'revoked grant',
  'changed HEAD',
  'changed content',
  'unchanged',
  'duplicate ID',
] as const) {
  linux(
    `immediate provider retry rebuilds native history: ${mode}`,
    async () => {
      const prompts: string[] = []
      const gate = Promise.withResolvers<void>()
      const nativeRead = { callId: 'call_before_retry', path: 'report.md' }
      const t = await start(
        async ({ prompt }) => {
          prompts.push(prompt)
          if (prompts.length === 1) return { ...reply, text: '', nativeRead }
          if (prompts.length === 2) {
            await gate.promise
            throw new ModelFailure('retry', '2000-01-01T00:00:00Z', {
              tokens: { input: 11 },
            })
          }
          if (mode === 'duplicate ID') return { ...reply, text: '', nativeRead }
          return reply
        },
        step.replace('      write:', '      read: [report]\n      write:'),
        '',
        false,
        '',
        true,
      )
      try {
        await until(() => prompts.length === 2)
        const [invocation] = t.history()
        if (!invocation) throw Error('Missing native fixture invocation.')
        const prior = {
          nativeRead,
          feedback: { result: 'Earlier reviewed version' },
        }
        expect(JSON.parse(prompts[1] ?? '{}').history).toEqual([prior])
        if (mode === 'revoked grant') {
          const record = t.current()
          const task = record.flow.stages
            .flatMap(({ steps }) => steps)
            .find(({ id }) => id === t.run.stepId)
            ?.tasks.find(({ id }) => id === invocation.taskId)
          if (task?.type !== 'llm') throw Error('Missing native fixture task.')
          task.read = []
          t.state.executions.save(record)
        }
        if (mode === 'changed HEAD')
          t.git(
            '-C',
            t.run.worktree,
            'commit',
            '--allow-empty',
            '-qm',
            'changed',
          )
        if (mode === 'changed content')
          writeFileSync(join(t.run.worktree, nativeRead.path), 'changed input')
        gate.resolve()
        const settled = await t.settled()
        const calls = t.state.usage.calls()
        const failedAttempt = calls.find(({ tokens }) => tokens.input === 11)
        if (!failedAttempt) throw Error('Missing metered provider failure.')
        if (mode === 'revoked grant' || mode === 'changed HEAD') {
          expect(settled).toMatchObject({ status: 'failed' })
          expect(prompts).toHaveLength(2)
          expect(calls).toHaveLength(2)
        } else {
          expect(prompts).toHaveLength(3)
          expect(calls).toHaveLength(3)
          expect(
            calls.filter((c) => c.requestId === failedAttempt.requestId),
          ).toHaveLength(2)
          expect(JSON.parse(prompts[2] ?? '{}').history).toEqual(
            mode === 'changed content' ? [] : [prior],
          )
          if (mode === 'changed content')
            expect(prompts[2]).not.toContain('Earlier reviewed version')
        }
        expect(t.state.models.get(invocation.id)?.turnWindow?.completed).toBe(1)
        expect(t.state.models.history(invocation.id)).toHaveLength(1)
        expect(t.history()[0]?.status).toBe(
          mode === 'unchanged' || mode === 'changed content'
            ? 'completed'
            : 'failed',
        )
      } finally {
        gate.resolve()
        await t.close()
      }
    },
    30000,
  )
}

linux(
  'STEP analysis opens scoped lint evidence from each overwritten report',
  async () => {
    const requests: string[] = []
    let logRef = ''
    let held = false
    const request = (fields: Record<string, unknown>) => ({
      text: `Q3_TOOL ${JSON.stringify({ tool: 'read_evidence', ...fields })}`,
      tokens: {},
    })
    const send: ModelSend = async ({ prompt, signal }) => {
      const turn = JSON.parse(prompt)
      requests.push(prompt)
      if (turn.assignment.task_id === 'narrow')
        return turn.history?.length ? reply : request({ ref: logRef })
      const [first, second] = turn.evidence.filter(
        (e: { kind: string }) => e.kind === 'tool',
      )
      if (!first?.report_refs?.[0] || !second?.report_refs?.[0])
        throw Error('Missing per-call lint report references.')
      const a = first.report_refs[0]
      const b = second.report_refs[0]
      logRef = first.log_ref
      if (turn.history?.length === 6 && !held) {
        held = true
        if (!signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        throw new ModelFailure('interrupted')
      }
      return (
        [
          request({ ref: a }),
          request({ ref: a, file: 0 }),
          request({
            ref: a,
            file: 0,
            cursor: turn.history?.[1]?.feedback?.result?.next_cursor,
          }),
          request({ ref: b, file: 0 }),
          request({ ref: logRef }),
          request({ ref: second.log_ref }),
          request({ ref: logRef, path: 'report.md' }),
          request({ ref: a, file: 1 }),
          request({
            ref: b,
            file: 0,
            cursor: turn.history?.[1]?.feedback?.result?.next_cursor,
          }),
          reply,
        ][turn.history?.length ?? 0] ?? reply
      )
    }
    const lintDefinition = `---
schema_version: 1
version: "1.0.0"
description: Analyze lint evidence
gate: manual
model: team/vendor/model
inputs: [rtl]
outputs:
  report: {paths: [report.md]}
tasks:
  - lint:
      type: tool
      tool: lint
      read: [rtl]
      write: [report]
      with: {source: {artifact: rtl}, report: {artifact: report}}
  - analyze: {type: llm, output_format: text, read: [rtl, report]}
  - narrow: {type: llm, output_format: text, read: [report]}
run:
  - lint: {as: first, with: {label: first}}
  - lint: {as: second, with: {label: second}}
  - analyze
  - narrow
---
<!-- analyze -->
Inspect the lint calls.
<!-- /analyze -->
<!-- narrow -->
Summarize the current report.
<!-- /narrow -->
`
    const t = await start(
      send,
      step,
      '',
      false,
      '',
      false,
      async ({ c, git, root }) => {
        const key = { ...flow, kind: 'flow' } as const
        const definition = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: definition.revision,
          content: definition.content.replace(
            '\n---\n',
            '\nsources: {rtl: {paths: [chip.v]}}\n---\n',
          ),
        })
        const stepKey = { ...flow, kind: 'step' } as const
        await c.workflow.saveDefinition({
          key: stepKey,
          revision: (await c.workflow.getDefinition(stepKey)).revision,
          content: lintDefinition,
        })
        writeFileSync(join(root, 'chip.v'), 'module chip; endmodule\n')
        git('add', 'chip.v')
        git('commit', '-qm', 'fixture RTL')
        const cmd =
          '/bin/sh -c \'test -s "$1" || exit 1; : > "$2"; if test "$3" = first; then printf "%8192s" "" >> "$2"; fi; echo "$3 report" >> "$2"; echo "$3 detailed diagnostics"\' fixture {source} {report} {label}'
        writeFileSync(
          join(root, '.q3studio', 'config.yaml'),
          `tools:\n  lint:\n    cmd: ${JSON.stringify(cmd)}\n    parse: lint-log\n`,
        )
        writeFileSync(
          join(root, '.q3studio', 'steps', 'chip', 'addons.ts'),
          `export default {parsers: {async 'lint-log'({lines, diagnostic}) {
            for await (const line of lines) {
              diagnostic({severity: 'warning', message: line})
              if (line.startsWith('second'))
                diagnostic({severity: 'warning', message: 'another finding'})
            }
          }}}`,
        )
        for (let i = 0; i < 2; i++) {
          const [check] = await c.tools.check()
          if (check?.status !== 'untrusted')
            throw Error('Missing fixture trust.')
          await c.workspace.trustExternalSource(check.source, check.revision)
        }
      },
    )
    try {
      await until(() => held)
      await t.c.execution.pause(t.id)
      expect((await t.observer.execution.getState(t.id)).execution.status).toBe(
        'paused',
      )
      await t.c.execution.resume(t.id)
      expect(await t.settled()).toMatchObject({ status: 'waiting' })
      const prompts = requests.map((prompt) => JSON.parse(prompt))
      const replay = prompts.filter(
        (p) => p.assignment.task_id === 'analyze' && p.history?.length === 6,
      )
      expect(replay).toHaveLength(2)
      expect(replay[1]).toEqual(replay[0])
      const { items } = await t.observer.execution.listInvocations({
        stepRunId: t.run.id,
      })
      const calls = ['first', 'second'].map((id) => {
        const i = items.find(({ declarationId }) => declarationId === id)
        const call = i?.toolCallIds[0]
        if (!i || !call) throw Error(`Missing ${id} lint call.`)
        return { invocation: i.id, call }
      })
      const [firstTurn] = prompts
      if (!firstTurn) throw Error('Missing analysis turn.')
      expect(firstTurn.access.tools).toContain('read_evidence')
      expect(firstTurn.evidence).toMatchObject(
        calls.map(({ invocation, call }, index) => ({
          kind: 'tool',
          ref: call,
          tool_call_id: call,
          invocation_id: invocation,
          worktree_id: t.run.workId,
          revision: t.run.revision,
          exit_code: 0,
          errors: 0,
          warnings: index + 1,
          report_refs: [expect.any(String)],
          log_ref: expect.any(String),
        })),
      )
      const [first, second] = firstTurn.evidence
      expect(first.report_refs).not.toEqual(second.report_refs)
      expect(first.log_ref).not.toBe(second.log_ref)
      expect(JSON.stringify(firstTurn)).not.toContain('detailed diagnostics')
      expect(JSON.stringify(firstTurn)).not.toContain('first report')
      const denied = { error: 'Invalid or unauthorized tool request.' }
      const late = prompts.find(
        (p) => p.assignment.task_id === 'analyze' && p.history?.length === 9,
      )
      expect(
        late?.history.map((turn: { feedback: unknown }) => turn.feedback),
      ).toMatchObject([
        {
          result: {
            artifact_id: 'report',
            files: [{ file: 0, path: 'report.md' }],
          },
        },
        { result: { text: ' '.repeat(8192), next_cursor: expect.any(String) } },
        { result: { text: 'first report\n' } },
        { result: { text: 'second report\n' } },
        { result: { text: 'first detailed diagnostics\n' } },
        { result: { text: 'second detailed diagnostics\n' } },
        denied,
        denied,
        denied,
      ])
      const narrow = prompts.filter((p) => p.assignment.task_id === 'narrow')
      expect(narrow).toHaveLength(2)
      expect(narrow[0]?.access.tools).not.toContain('read_evidence')
      expect(narrow[0]?.evidence).toEqual([])
      expect(narrow[1]?.history[0].feedback).toEqual(denied)
      expect(JSON.stringify(narrow)).not.toContain('first detailed diagnostics')
      for (const { call } of calls) {
        expect(await t.observer.tools.getCall(call)).not.toHaveProperty(
          'reports',
        )
        expect(await t.observer.tools.getCall(call)).not.toHaveProperty('log')
      }
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const json of ['{"errors":[]}', '{}']) {
  linux(
    `named lint check and aliased analysis retain mapped arguments (${json})`,
    async () => {
      const prompts: string[] = []
      const definition = `---
schema_version: 1
version: "1.0.0"
description: Mapped lint
gate: manual
model: team/vendor/model
inputs: [rtl]
outputs:
  lint_report: {paths: [lint report.json]}
tasks:
  - lint:
      type: tool
      tool: lint
      read: [rtl]
      write: [lint_report]
      with:
        sources: {artifact: rtl}
        report: {artifact: lint_report}
        profile: quick
        format: json
  - inspect: {type: llm, output_format: text, read: [lint_report]}
run:
  - lint: {as: full_lint, with: {profile: thorough}}
  - inspect: {as: inspect_result}
pass:
  - {kind: tool, call: full_lint, select: $.exit_code, operator: eq, value: 0}
  - {kind: json, artifact: lint_report, select: $.errors, measure: length, operator: eq, value: 0}
---
<!-- inspect -->
Inspect the lint report using the task prompt.
<!-- /inspect -->
`
      const t = await start(
        async ({ prompt }) => {
          prompts.push(prompt)
          return reply
        },
        step,
        '',
        false,
        '',
        false,
        async ({ c, git, root, trust }) => {
          const key = { ...flow, kind: 'flow' } as const
          const doc = await c.workflow.getDefinition(key)
          await c.workflow.saveDefinition({
            key,
            revision: doc.revision,
            content: doc.content.replace(
              '\n---\n',
              '\nsources: {rtl: {paths: [a chip.v, b chip.v]}}\n---\n',
            ),
          })
          const stepKey = { ...flow, kind: 'step' } as const
          await c.workflow.saveDefinition({
            key: stepKey,
            revision: (await c.workflow.getDefinition(stepKey)).revision,
            content: definition,
          })
          for (const path of ['a chip.v', 'b chip.v'])
            writeFileSync(join(root, path), '// fixture RTL\n')
          git('add', 'a chip.v', 'b chip.v')
          git('commit', '-qm', 'fixture lint sources')
          const content = json === '{}' ? '' : '\\"errors\\":[]'
          const cmd = `/bin/sh -c 'printf "<%s>\\n" "$@"; printf "\\173%s\\175\\n" "${content}" > "$5"' fixture {profile} {format} {sources} {report}`
          writeFileSync(
            join(root, '.q3studio', 'config.yaml'),
            `tools:\n  lint:\n    cmd: ${JSON.stringify(cmd)}\n`,
          )
          await trust()
        },
      )
      try {
        const passed = json !== '{}'
        expect(await t.settled()).toMatchObject({
          status: passed ? 'waiting' : 'failed',
        })
        const { observer, run } = t
        const { items } = await observer.execution.listInvocations({
          stepRunId: run.id,
        })
        expect(items).toMatchObject([
          { taskId: 'lint', declarationId: 'full_lint', status: 'completed' },
          {
            taskId: 'inspect',
            declarationId: 'inspect_result',
            status: 'completed',
          },
        ])
        const callId = items[0]?.toolCallIds[0]
        if (!callId) throw Error('Missing named lint tool call.')
        expect((await observer.tools.readLog(callId)).text).toBe(
          [
            'thorough',
            'json',
            join(run.worktree, 'a chip.v'),
            join(run.worktree, 'b chip.v'),
            join(run.worktree, 'lint report.json'),
          ]
            .map((arg) => `<${arg}>\n`)
            .join(''),
        )
        expect(prompts).toHaveLength(1)
        expect(JSON.parse(prompts[0] ?? '')).toMatchObject({
          assignment: {
            invocation_id: items[1]?.id,
            task_id: 'inspect',
            run_entry: 'inspect_result',
            prompt: 'Inspect the lint report using the task prompt.',
            inputs: [
              {
                artifact_id: 'lint_report',
                files: [{ path: 'lint report.json' }],
              },
            ],
          },
        })
        const result = await observer.review.getResult({ stepRunId: run.id })
        expect(result.canApprove).toBe(passed)
        expect(await observer.review.getChecks(result.ref)).toMatchObject([
          {
            check: { kind: 'tool', call: 'full_lint' },
            status: 'passed',
            evidence: [{ kind: 'tool_call', id: callId }],
          },
          {
            check: {
              kind: 'json',
              artifact: 'lint_report',
              measure: 'length',
              select: '$.errors',
            },
            ...(passed
              ? { status: 'passed' }
              : { status: 'failed', reason: 'Missing evidence.' }),
          },
        ])
      } finally {
        await t.close()
      }
    },
    45000,
  )
}

linux(
  'scoped report inspection selects a separate declared Lint tool invocation',
  async () => {
    const reportPath = 'previous-lint.txt'
    const reportBytes = 'fixture warning: reset needs review\n'
    const privatePath = 'dv-testbench.v'
    const privateToken = 'PRIVATE_DV_FIXTURE_SENTINEL'
    const libraryName = 'fixture-lint-library.txt'
    const libraryBytes = 'fixture lint library: reset checks enabled\n'
    const prompts: string[] = []
    const select = Promise.withResolvers<void>()
    const actions = [
      { tool: 'list' },
      { tool: 'search', query: 'reset needs review' },
      { tool: 'read', path: reportPath },
      { tool: 'search', query: privateToken },
      { tool: 'read', path: privatePath },
      { tool: 'read', path: 'absent.v' },
    ]
    const definition = `---
schema_version: 1
version: "1.0.0"
description: Choose a scoped lint pass
gate: manual
model: team/vendor/model
inputs: [previous_lint, rtl, rules, dv]
outputs:
  lint_report: {paths: [new-lint.txt]}
tasks:
  - inspect: {type: llm, output_format: text, read: [previous_lint]}
  - lint:
      type: tool
      tool: lint
      read: [rtl, rules]
      write: [lint_report]
      with:
        rtl: {artifact: rtl}
        rules: {artifact: rules}
        report: {artifact: lint_report}
  - alternate: {type: tool, tool: alternate}
run:
  - inspect: {next: [run_lint, run_alternate]}
  - alternate: {as: run_alternate}
  - lint: {as: run_lint}
pass:
  - {kind: tool, call: run_lint, select: $.exit_code, operator: eq, value: 0}
---
<!-- inspect -->
Read the existing lint report, then choose a successor.
<!-- /inspect -->
`
    const t = await start(
      async ({ prompt, signal }) => {
        const turn = JSON.parse(prompt)
        prompts.push(prompt)
        const action = actions[turn.history?.length ?? 0]
        if (action)
          return { ...reply, text: `Q3_TOOL ${JSON.stringify(action)}` }
        if (prompts.length !== actions.length + 1)
          throw Error('Unexpected analysis dispatch.')
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(new ModelFailure('interrupted'))
          if (signal.aborted) return abort()
          signal.addEventListener('abort', abort, { once: true })
          void select.promise.then(() => {
            signal.removeEventListener('abort', abort)
            resolve()
          })
        })
        return {
          ...reply,
          text: JSON.stringify({
            response: 'Recheck reset.',
            next: 'run_lint',
          }),
        }
      },
      step,
      '',
      false,
      '',
      false,
      async ({ c, git, root }) => {
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            `\nsources:
  previous_lint: {paths: [${reportPath}]}
  rtl: {paths: [design.v]}
  rules: {paths: [lint.rules]}
  dv: {paths: [${privatePath}]}
---\n`,
          ),
        })
        const stepKey = { ...flow, kind: 'step' } as const
        await c.workflow.saveDefinition({
          key: stepKey,
          revision: (await c.workflow.getDefinition(stepKey)).revision,
          content: definition,
        })
        for (const [path, bytes] of [
          [reportPath, reportBytes],
          ['design.v', 'module design; endmodule\n'],
          ['lint.rules', 'check reset\n'],
          [privatePath, `${privateToken}\n`],
        ] as const)
          writeFileSync(join(root, path), bytes)
        git('add', reportPath, 'design.v', 'lint.rules', privatePath)
        git('commit', '-qm', 'fixture lint and DV inputs')
        const library = join(root, 'user', libraryName)
        writeFileSync(library, libraryBytes)
        writeFileSync(
          join(root, '.q3studio', 'lint-env.sh'),
          `export FIXTURE_LINT_LIBRARY=${JSON.stringify(library)}\n`,
        )
        const command = `/bin/sh -c 'set -e; printf "<%s>\\n" "$1" "$2" "$3"; cat "$1" "$2" "$FIXTURE_LINT_LIBRARY"; printf "reset checked\\n" > "$3"' fixture {rtl} {rules} {report}`
        writeFileSync(
          join(root, '.q3studio', 'config.yaml'),
          `tools:\n  lint:\n    cmd: ${JSON.stringify(command)}\n    setup_script: lint-env.sh\n  alternate:\n    cmd: /bin/echo alternate\n`,
        )
        const granted = []
        for (let i = 0; i < 3; i++) {
          const check = (await c.tools.check()).find(
            (item) => item.status === 'untrusted',
          )
          if (!check) throw Error('Missing fixture trust.')
          granted.push(check.source)
          await c.workspace.trustExternalSource(check.source, check.revision)
        }
        expect(granted.sort()).toEqual(
          [
            join(root, '.q3studio', 'lint-env.sh'),
            'tool:alternate',
            'tool:lint',
          ].sort(),
        )
      },
    )
    try {
      const { observer, run } = t
      await until(() => prompts.length === actions.length + 1)
      expect(readFileSync(join(run.worktree, privatePath), 'utf8')).toBe(
        `${privateToken}\n`,
      )
      const invocations = () =>
        observer.execution.listInvocations({ stepRunId: run.id })
      const [analysis] = (await invocations()).items
      if (!analysis) throw Error('Missing active analysis invocation.')
      expect((await invocations()).items).toMatchObject([
        {
          id: analysis.id,
          taskId: 'inspect',
          type: 'llm',
          status: 'running',
          toolCallIds: [],
        },
      ])
      expect(await observer.tools.listCalls()).toEqual([])
      expect((await observer.tools.listHistory()).items).toEqual([])
      const [initial] = prompts
      expect(JSON.parse(initial ?? '')).toMatchObject({
        access: { read: ['previous_lint'], write: [] },
        assignment: {
          next: ['run_lint', 'run_alternate'],
          invocation_id: analysis.id,
          inputs: [
            {
              artifact_id: 'previous_lint',
              files: [{ path: reportPath }],
            },
          ],
        },
      })
      expect(initial).not.toContain(privatePath)
      expect(initial).not.toContain(privateToken)
      expect(initial).not.toContain(libraryName)
      expect(initial).not.toContain(libraryBytes.trim())
      expect(initial).not.toContain(reportBytes.trim())
      const denied = { error: 'Invalid or unauthorized tool request.' }
      const feedback = [
        { result: [reportPath] },
        {
          result: [{ path: reportPath, line: 1, text: reportBytes.trimEnd() }],
        },
        { result: reportBytes },
        { result: [] },
        denied,
        denied,
      ]
      const checkpoint = JSON.parse(prompts.at(-1) ?? '{}')
      expect(checkpoint.history).toEqual(
        actions.map((action, index) => ({
          text: `Q3_TOOL ${JSON.stringify(action)}`,
          feedback: feedback[index],
        })),
      )
      select.resolve()
      expect(await t.settled()).toMatchObject({ status: 'waiting' })
      expect(prompts).toHaveLength(actions.length + 1)
      const { items } = await invocations()
      const tool = items[1]
      const callId = tool?.toolCallIds[0]
      if (!tool || !callId) throw Error('Missing selected Lint tool call.')
      expect(tool.id).not.toBe(analysis.id)
      expect(items).toMatchObject([
        { id: analysis.id, status: 'completed', toolCallIds: [] },
        {
          stepRunId: run.id,
          declarationId: 'run_lint',
          taskId: 'lint',
          type: 'tool',
          status: 'completed',
          toolCallIds: [callId],
        },
      ])
      expect(
        (await observer.tools.listHistory()).items.map(({ id }) => id),
      ).toEqual([callId])
      expect(await observer.tools.getCall(callId)).toMatchObject({
        executionId: t.id,
        stepId: run.stepId,
        worktree: run.worktree,
        taskInvocationId: tool.id,
        tool: 'lint',
        status: 'completed',
        exitCode: 0,
      })
      expect((await observer.tools.readLog(callId)).text).toBe(
        `<${join(run.worktree, 'design.v')}>\n<${join(run.worktree, 'lint.rules')}>\n<${join(run.worktree, 'new-lint.txt')}>\nmodule design; endmodule\ncheck reset\n${libraryBytes}`,
      )
      const result = await observer.review.getResult({ stepRunId: run.id })
      expect(result.canApprove).toBe(true)
      expect(await observer.review.getChecks(result.ref)).toMatchObject([
        {
          check: { kind: 'tool', call: 'run_lint' },
          status: 'passed',
          evidence: [{ kind: 'tool_call', id: callId }],
        },
      ])
      const [output] = result.outputs
      if (!output) throw Error('Missing Lint output.')
      expect(output.artifactId).toBe('lint_report')
      expect(
        (
          await observer.artifacts.getFileContent({
            ...output,
            path: 'new-lint.txt',
          })
        ).content,
      ).toBe('reset checked\n')
    } finally {
      select.resolve()
      await t.close()
    }
  },
  45000,
)

linux(
  'model dispatch records a streamed turn, preserves slash IDs and passes its response through the ordinary gate',
  async () => {
    const calls: string[] = []
    const t = await start(
      async (input) => {
        calls.push(`${input.connectionId}/${input.modelId}`)
        input.onText('# Rep')
        input.onText('ort\n')
        return reply
      },
      step.replace(
        '  - draft:',
        '  - lint:\n      type: tool\n      tool: lint\n  - draft:',
      ),
    )
    try {
      expect(await t.settled()).toMatchObject({ status: 'waiting' })
      expect(calls).toEqual(['team/vendor/model'])
      expect(t.history().map((i) => [i.type, i.status])).toEqual([
        ['tool', 'completed'],
        ['llm', 'completed'],
      ])
      const result = await t.c.review.getResult({ stepRunId: t.run.id })
      expect(result.canApprove).toBe(true)
      const usage = await t.observer.usage.listCalls({
        scope: 'project',
        executionId: t.id,
      })
      expect(usage.items).toHaveLength(1)
      expect(usage.items[0]).toMatchObject({
        taskInvocationId: t.history()[1]?.id,
        modelId: 'vendor/model',
        cost: { kind: 'reported', charge: reply.charge },
      })
      expect(
        (await t.observer.getSnapshot()).usage.session.byCurrency[0]?.amount,
      ).toBe(1)
      await t.c.review.approve(result.ref)
      expect(t.git('show', 'HEAD:report.md').toString().trim()).toBe('# Report')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a model validates its selected supplied output and publishes only the report',
  async () => {
    const selected = 'module supplied;\nendmodule\n'
    const excluded = 'module excluded;\nendmodule\n'
    const report = '# Validated supplied RTL\n'
    const prompts: string[] = []
    const t = await setup(
      '/bin/true',
      '',
      step
        .replace('outputs:\n', 'outputs:\n  rtl: {paths: [generated.sv]}\n')
        .replace('      write:\n', '      read: [rtl]\n      write:\n')
        .replace('pass:\n', 'pass:\n  - {kind: exists, artifact: rtl}\n'),
      false,
      '',
      async ({ prompt }) => {
        prompts.push(prompt)
        return { ...reply, text: report }
      },
    )
    try {
      const { c, git, root, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      mkdirSync(join(root, 'selected'))
      writeFileSync(join(root, 'selected', 'chip.sv'), selected)
      writeFileSync(join(root, 'selected', 'excluded.sv'), excluded)
      git('add', 'selected')
      git('commit', '-qm', 'Supply selected RTL')
      const head = git('rev-parse', 'HEAD').toString()
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          '\nsources:\n  rtl: {paths: ["selected/*.sv"], excludes: [selected/excluded.sv]}\n---\n',
        ),
      })

      const id = await t.start()
      const current = () => state.executions.get(id)
      await until(() => current().state.execution.status !== 'running')
      const [run] = current().runs
      if (!run) throw Error('Missing validation run.')
      expect(run.status).toBe('waiting')
      const [effective] = current().flow.stages.flatMap(({ steps }) => steps)
      expect(effective).toMatchObject({
        inputs: [],
        outputs: ['rtl', 'report'],
      })
      const calls = state.tools.invocations(run.id)
      expect(calls).toMatchObject([
        { taskId: 'draft', type: 'llm', status: 'completed', toolCallIds: [] },
      ])
      expect(prompts).toHaveLength(1)
      const [prompt] = prompts
      if (!prompt) throw Error('Missing model validation prompt.')
      expect(JSON.parse(prompt)).toMatchObject({
        access: { read: ['rtl'] },
        assignment: {
          invocation_id: calls[0]?.id,
          inputs: [
            {
              artifact_id: 'rtl',
              files: [{ path: 'selected/chip.sv' }],
            },
          ],
        },
      })
      expect(prompt).not.toContain('excluded.sv')
      expect(prompt).not.toContain('generated.sv')
      expect(prompt).not.toContain(selected.trimEnd())
      expect(git('rev-parse', 'HEAD').toString()).toBe(head)
      expect(existsSync(join(root, 'report.md'))).toBe(false)
      expect(readFileSync(join(run.worktree, 'report.md'), 'utf8')).toBe(report)
      expect(readFileSync(join(run.worktree, 'selected/chip.sv'), 'utf8')).toBe(
        selected,
      )
      const { ref, canApprove } = await c.review.getResult({
        stepRunId: run.id,
      })
      expect(canApprove).toBe(true)
      expect(await c.review.getChecks(ref)).toMatchObject([
        { status: 'passed', evidence: [{ kind: 'artifact', id: 'rtl' }] },
        { status: 'passed', evidence: [{ kind: 'artifact', id: 'report' }] },
      ])
      expect((await c.review.approve(ref)).actor).toBe('user')
      expect(
        git(
          'diff-tree',
          '--no-commit-id',
          '--name-only',
          '-r',
          'HEAD',
        ).toString(),
      ).toBe('report.md\n')
      expect(readFileSync(join(root, 'report.md'), 'utf8')).toBe(report)
      expect(readFileSync(join(root, 'selected', 'chip.sv'), 'utf8')).toBe(
        selected,
      )
      expect(readFileSync(join(root, 'selected', 'excluded.sv'), 'utf8')).toBe(
        excluded,
      )
      expect(existsSync(join(root, 'generated.sv'))).toBe(false)
      expect(existsSync(join(run.worktree, 'generated.sv'))).toBe(false)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'reconnecting while paused waits for Resume and never authorizes a quota Retry',
  async () => {
    let attempts = 0
    const t = await start(async () => {
      attempts++
      if (attempts === 1) throw new ModelFailure('auth')
      if (attempts === 2) throw new ModelFailure('quota')
      return reply
    })
    try {
      await t.settled()
      const work = t.history()[0]
      const request = work?.heldRequest
      if (!request) throw Error('Expected a held request')
      await t.c.execution.pause(t.id)
      const connection = await t.c.connections.authenticate({
        connectionId: 'team',
        method: 'api_key',
        apiKey: crypto.randomUUID(),
      })
      expect(connection.status).toBe('connected')
      expect(t.current().state.execution.status).toBe('paused')
      expect(attempts).toBe(1)
      await t.c.execution.resume(t.id)
      await t.settled()
      expect(t.history()[0]?.heldRequest).toMatchObject({
        action: 'retry',
        requestId: request.requestId,
      })
      await t.c.connections.reconnect('team')
      expect(t.current().state.execution.status).toBe('waiting')
      expect(attempts).toBe(2)
      await t.c.connections.retryRequest(request.requestId)
      await t.settled()
      expect(attempts).toBe(3)
      expect(t.history()).toMatchObject([{ id: work?.id, status: 'completed' }])
    } finally {
      await t.close()
    }
  },
  120000,
)

linux(
  'connection estimates keep their dispatch rates after a pricing edit',
  async () => {
    const modelId = 'vendor/shared/model'
    const tokens = { input: 10000, output: 2000 }
    const low = { currency: 'USD', input: 1, output: 4 }
    const high = { currency: 'USD', input: 3, output: 5 }
    const revised = { currency: 'USD', input: 2, output: 6 }
    const config = (pricing: typeof low): ConnectionConfig => ({
      provider: 'openai',
      models: { [modelId]: { pricing } },
    })
    let userSettings: Awaited<ReturnType<typeof setup>>['observer']['settings']
    const t = await setup(
      '/bin/true',
      '    cwd: .\nexecution: {max_parallel_worktrees: 2}\n',
      step.replace('team/vendor/model', `primary/${modelId}`),
      step
        .replace('team/vendor/model', `alternate/${modelId}`)
        .replaceAll('report', 'independent'),
      '',
      async ({ connectionId, modelId: requested }) => {
        if (requested !== modelId) throw Error('Unexpected model ID.')
        const settings = await userSettings.get('user')
        if (settings.layer !== 'user') throw Error('Missing user settings.')
        const rates =
          settings.connections[connectionId]?.models?.[requested]?.pricing
        if (!rates) throw Error('Missing fixture price.')
        return { text: `# ${connectionId}\n`, tokens, rates }
      },
    )
    try {
      const { c, observer } = t
      userSettings = observer.settings
      const saveRates = async (connections: Record<string, typeof low>) => {
        await c.settings.apply({
          layer: 'user',
          revision: (await c.settings.get('user')).revision,
          edits: Object.entries(connections).map(([id, rates]) => ({
            op: 'set',
            path: ['llm', 'connections', id],
            value: config(rates),
          })),
        })
      }
      await saveRates({ primary: low, alternate: high })
      const first = await t.start()
      const wait = (id: string) =>
        until(
          () => t.state.executions.get(id).state.execution.status !== 'running',
        )
      await wait(first)
      const list = async (executionId: string) =>
        (await observer.usage.listCalls({ scope: 'project', executionId }))
          .items
      const before = await list(first)
      const expected = [
        {
          connectionId: 'primary',
          stepId: 'chip.chip',
          rates: low,
          amount: 0.018,
        },
        {
          connectionId: 'alternate',
          stepId: 'verify.verify',
          rates: high,
          amount: 0.04,
        },
      ]
      const estimate = (rates: typeof low, amount: number) => ({
        kind: 'estimated' as const,
        basis: 'connection' as const,
        source: 'Connection model prices',
        rates,
        amount,
      })
      expect(before).toHaveLength(2)
      expect(new Set(before.map(({ id }) => id)).size).toBe(2)
      expect(new Set(before.map(({ requestId }) => requestId)).size).toBe(2)
      for (const { connectionId, stepId, rates, amount } of expected) {
        const call = before.find((item) => item.connectionId === connectionId)
        if (call?.owner !== 'step') throw Error('Missing STEP cost.')
        expect(call).toMatchObject({
          executionId: first,
          stepId,
          modelId,
          tokens,
        })
        expect(call.cost).toEqual(estimate(rates, amount))
        expect(
          await observer.execution.getStepRun(call.stepRunId),
        ).toMatchObject({
          executionId: first,
          stepId,
        })
        const { items } = await observer.execution.listInvocations({
          stepRunId: call.stepRunId,
        })
        expect(items).toMatchObject([
          { id: call.taskInvocationId, type: 'llm' },
        ])
        const result = await observer.review.getResult({
          stepRunId: call.stepRunId,
        })
        await c.review.approve(result.ref)
      }
      await saveRates({ primary: revised })
      const settings = await userSettings.get('user')
      if (settings.layer !== 'user') throw Error('Missing updated settings.')
      expect(settings.connections).toEqual({
        primary: config(revised),
        alternate: config(high),
      })
      expect(await list(first)).toEqual(before)
      const preview = await c.execution.preview({
        flow,
        force: true,
        scope: { type: 'to', to: 'chip.chip' },
      })
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      await wait(executionId)
      const updated = await list(executionId)
      const [fresh] = updated
      const previous = before.find(
        ({ connectionId }) => connectionId === 'primary',
      )
      if (!fresh || !previous) throw Error('Missing new and historical costs.')
      expect(fresh.id).not.toBe(previous.id)
      expect(fresh.requestId).not.toBe(previous.requestId)
      expect(updated).toMatchObject([
        {
          owner: 'step',
          executionId,
          stepId: 'chip.chip',
          connectionId: 'primary',
          modelId,
          tokens,
        },
      ])
      expect(fresh.cost).toEqual(estimate(revised, 0.032))
      expect(await list(first)).toEqual(before)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'recorded costs distinguish gateway charges, subscription estimates and missing prices',
  async () => {
    const modelId = 'vendor/shared/model'
    const tokens = { input: 10000, output: 2000 }
    const rates = { currency: 'USD', input: 1, output: 4 }
    const charge = { currency: 'EUR', amount: 0.07 }
    const t = await setup(
      '/bin/true',
      '    cwd: .\nexecution: {llm_budget: {amount: 1, currency: USD}}\n',
      step.replace(/^model: .+\n/m, ''),
      false,
      '',
      async ({ connectionId, modelId: requested }) => {
        if (requested !== modelId) throw Error('Unexpected model ID.')
        const response = { text: `# ${connectionId}\n`, tokens }
        switch (connectionId) {
          case 'gateway':
            return { ...response, rates, charge }
          case 'priced_subscription':
            return { ...response, rates, subscription: true }
          case 'unpriced_subscription':
            return { ...response, subscription: true }
          default:
            throw Error('Unexpected fixture connection.')
        }
      },
    )
    try {
      const { c, observer, root } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  connections:
    gateway: {provider: openai-compatible, base_url: "https://fixture.example.invalid/v1/"}
    priced_subscription: {provider: chatgpt}
    unpriced_subscription: {provider: chatgpt}
`,
      )
      const run = async (connectionId: string) => {
        await c.settings.apply({
          layer: 'session',
          revision: (await c.settings.get('session')).revision,
          edits: [
            {
              op: 'set',
              path: ['llm', 'model'],
              value: `${connectionId}/${modelId}`,
            },
          ],
        })
        const preview = await c.execution.preview({ flow, force: true })
        const { executionId } = await c.execution.execute({
          previewId: preview.id,
        })
        await until(
          () =>
            t.state.executions.get(executionId).state.execution.status !==
            'running',
        )
        const { items } = await observer.usage.listCalls({
          scope: 'project',
          executionId,
        })
        expect(items).toMatchObject([
          {
            owner: 'step',
            executionId,
            stepId: 'chip.chip',
            connectionId,
            modelId,
            tokens,
          },
        ])
        const [call] = items
        if (call?.owner !== 'step') throw Error('Missing cost record.')
        const result = await observer.review.getResult({
          stepRunId: call.stepRunId,
        })
        await c.review.approve(result.ref)
        return call
      }
      expect((await run('gateway')).cost).toEqual({ kind: 'reported', charge })
      expect((await run('priced_subscription')).cost).toEqual({
        kind: 'estimated',
        amount: 0.018,
        basis: 'subscription_api',
        source: 'Reference API prices',
        rates,
      })
      const unpriced = await run('unpriced_subscription')
      expect(unpriced.cost).toEqual({ kind: 'unknown' })
      expect(
        await observer.usage.getBudget({
          owner: 'execution',
          executionId: unpriced.executionId,
        }),
      ).toMatchObject({ spent: 0, incomplete: true, held: false })
      const totals = {
        byCurrency: [
          { ...charge, estimated: false, includesSubscriptionEstimate: false },
          {
            currency: 'USD',
            amount: 0.018,
            estimated: true,
            includesSubscriptionEstimate: true,
          },
        ],
        unknownCalls: 1,
      }
      const summary = await observer.usage.getSummary()
      for (const scope of [summary.session, summary.project])
        expect({
          ...scope,
          byCurrency: scope.byCurrency.toSorted((a, b) =>
            a.currency.localeCompare(b.currency),
          ),
        }).toEqual(totals)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'two STEPs dispatch distinct connections and nested model IDs in one execution',
  async () => {
    const choices = [
      {
        stepId: 'chip.chip',
        connectionId: 'team',
        modelId: 'vendor/lint',
        artifactId: 'report',
        amount: 1,
        bytes: '# Lint result\n',
      },
      {
        stepId: 'verify.verify',
        connectionId: 'other',
        modelId: 'sim/deep/model',
        artifactId: 'independent',
        amount: 2,
        bytes: '# Simulation result\n',
      },
    ] as const
    const requests: {
      connectionId: string
      modelId: string
      prompt: string
    }[] = []
    const t = await start(
      async ({ connectionId, modelId, prompt }) => {
        requests.push({ connectionId, modelId, prompt })
        const { step: requestedStep } = JSON.parse(prompt)
        const choice = choices.find(({ stepId }) => stepId === requestedStep)
        if (!choice) throw Error('Unexpected STEP dispatch.')
        return {
          text: choice.bytes,
          charge: { amount: choice.amount, currency: 'USD' },
          tokens: { input: choice.amount * 10, output: 1 },
        }
      },
      step.replace('team/vendor/model', 'team/vendor/lint'),
      'execution:\n  max_parallel_worktrees: 2\n',
      step
        .replace('team/vendor/model', 'other/sim/deep/model')
        .replaceAll('report', 'independent'),
      '',
      false,
      async ({ root }) => {
        writeFileSync(
          join(root, 'user', 'config.yaml'),
          `llm:
  connections:
    team: {provider: openai, models: {vendor/lint: {}}}
    other: {provider: openai, models: {sim/deep/model: {}}}
`,
        )
      },
    )
    try {
      expect((await t.settled())?.status).toBe('waiting')
      const { observer, id: executionId } = t
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      expect(runs).toHaveLength(2)
      expect(new Set(runs.map(({ workId }) => workId)).size).toBe(2)
      expect(new Set(runs.map(({ worktree }) => worktree)).size).toBe(2)
      expect(requests).toHaveLength(2)
      const turns = requests.map(({ prompt, ...request }) => ({
        ...request,
        context: JSON.parse(prompt),
      }))
      const sessions = turns.map(({ context }) => context.step_session_id)
      expect(sessions).toEqual([expect.any(String), expect.any(String)])
      expect(new Set(sessions).size).toBe(2)
      const { items: usage } = await observer.usage.listCalls({
        scope: 'session',
        executionId,
      })
      expect(usage).toHaveLength(2)
      expect(new Set(usage.map(({ id }) => id)).size).toBe(2)
      expect(new Set(usage.map(({ requestId }) => requestId)).size).toBe(2)
      for (const choice of choices) {
        const { stepId, connectionId, modelId, artifactId, amount, bytes } =
          choice
        const run = runs.find((item) => item.stepId === stepId)
        const turn = turns.find(({ context }) => context.step === stepId)
        if (!run || !turn) throw Error(`Missing ${stepId} dispatch.`)
        expect(run.status).toBe('waiting')
        const { items } = await observer.execution.listInvocations({
          stepRunId: run.id,
        })
        expect(items).toHaveLength(1)
        const [invocation] = items
        if (!invocation) throw Error(`Missing ${stepId} invocation.`)
        expect(invocation).toMatchObject({ type: 'llm', status: 'completed' })
        expect(turn).toMatchObject({
          connectionId,
          modelId,
          context: {
            flow_execution_id: executionId,
            work_id: run.workId,
            step: stepId,
            assignment: {
              step_run_id: run.id,
              invocation_id: invocation.id,
            },
          },
        })
        expect(
          usage.find((item) => item.connectionId === connectionId),
        ).toMatchObject({
          owner: 'step',
          flow,
          executionId,
          stepId,
          stepRunId: run.id,
          taskInvocationId: invocation.id,
          connectionId,
          modelId,
          tokens: { input: amount * 10, output: 1 },
          cost: { kind: 'reported', charge: { amount, currency: 'USD' } },
        })
        const result = await observer.review.getResult({ stepRunId: run.id })
        const output = result.outputs.find(
          (item) => item.artifactId === artifactId,
        )
        if (!output) throw Error(`Missing ${stepId} output.`)
        expect(
          (
            await observer.artifacts.getFileContent({
              ...output,
              path: `${artifactId}.md`,
            })
          ).content,
        ).toBe(bytes)
      }
    } finally {
      await t.close()
    }
  },
  45000,
)

async function setModelOverride(
  c: Awaited<ReturnType<typeof setup>>['c'],
  model?: string,
) {
  const key = { ...flow, kind: 'flow' } as const
  const doc = await c.workflow.getDefinition(key)
  await c.workflow.saveDefinition({
    key,
    revision: doc.revision,
    content: `---
schema_version: 1
version: "1.0.0"
description: Test STEP model selection
stages: [${model ? `{chip: {overrides: {chip: {model: ${model}}}}}` : 'chip'}]
---
`,
  })
}

const modelPrecedenceConfig = `llm:
  model: defaults/vendor/default
  connections:
    defaults:
      provider: openai-compatible
      base_url: http://127.0.0.1:1/v1/
      models: {vendor/default: {}}
    team:
      provider: openai-compatible
      base_url: http://127.0.0.1:1/v1/
      models: {vendor/model: {}}
    team_gateway:
      provider: openai-compatible
      base_url: http://127.0.0.1:1/v1/
      models: {vendor/model-id: {}}
`

linux(
  'removing a FLOW model override reveals the STEP model and then the default',
  async () => {
    const calls: { connectionId: string; modelId: string }[] = []
    const t = await setup('/bin/true', '', step, false, '', async (input) => {
      const { connectionId, modelId } = input
      calls.push({ connectionId, modelId })
      return { ...reply, text: `# ${connectionId}/${modelId}\n` }
    })
    try {
      const { c, observer, root } = t
      mkdirSync(join(root, 'user'), { recursive: true })
      writeFileSync(join(root, 'user', 'config.yaml'), modelPrecedenceConfig)
      const choices = [
        { connectionId: 'team_gateway', modelId: 'vendor/model-id' },
        { connectionId: 'team', modelId: 'vendor/model' },
        { connectionId: 'defaults', modelId: 'vendor/default' },
      ] as const
      await setModelOverride(c, 'team_gateway/vendor/model-id')
      const run = async (choice: (typeof choices)[number]) => {
        const executionId = await t.start()
        await until(
          () =>
            t.state.executions.get(executionId).state.execution.status !==
            'running',
        )
        const { items: runs } = await observer.execution.listStepRuns({
          executionId,
        })
        const [work] = runs
        if (!work) throw Error('Missing STEP run.')
        expect(runs).toMatchObject([{ stepId: 'chip.chip', status: 'waiting' }])
        const { items: invocations } = await observer.execution.listInvocations(
          { stepRunId: work.id },
        )
        const [invocation] = invocations
        if (!invocation) throw Error('Missing STEP invocation.')
        expect(invocations).toMatchObject([
          { type: 'llm', status: 'completed' },
        ])
        const usage = await observer.usage.listCalls({
          scope: 'project',
          executionId,
        })
        expect(usage.items).toMatchObject([
          {
            ...choice,
            owner: 'step',
            stepId: work.stepId,
            stepRunId: work.id,
            executionId,
            taskInvocationId: invocation.id,
            cost: { kind: 'reported', charge: reply.charge },
          },
        ])
        const result = await observer.review.getResult({ stepRunId: work.id })
        const [output] = result.outputs
        if (!output) throw Error('Missing STEP output.')
        expect(output.artifactId).toBe('report')
        const bytes = await observer.artifacts.getFileContent({
          ...output,
          path: 'report.md',
        })
        expect(bytes.content).toBe(
          `# ${choice.connectionId}/${choice.modelId}\n`,
        )
        await c.review.approve(result.ref)
        expect(
          (await observer.execution.getState(executionId)).execution.status,
        ).toBe('completed')
      }
      const [override, defined, fallback] = choices
      await run(override)
      await setModelOverride(c)
      await run(defined)
      const key = { ...flow, kind: 'step' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: doc.content.replace(/^model: .+\n/m, ''),
      })
      await run(fallback)
      expect(calls).toEqual([...choices])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'an unconfigured FLOW model override blocks its STEP without falling back',
  async () => {
    const connectionId = 'missing_override'
    const model = `${connectionId}/vendor/unused`
    const attempts: string[] = []
    let sender: ReturnType<typeof modelSender> | undefined
    const t = await setup('/bin/true', '', step, false, '', async (input) => {
      attempts.push(`${input.connectionId}/${input.modelId}`)
      // Any erroneous fallback is caught here and cannot open a provider host.
      if (input.connectionId !== connectionId) return reply
      if (!sender) throw Error('Missing local model sender.')
      return sender(input)
    })
    try {
      const { c, observer, root } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'config.yaml'), modelPrecedenceConfig)
      sender = modelSender(home, settings(root, home, t.state))
      await setModelOverride(c, model)
      const assertProblem = async (message: string, actions: string[]) => {
        const { items } = await observer.problems.list({ flow })
        const matches = items.filter(
          (item) => item.target.kind === 'connection',
        )
        const [summary] = matches
        if (!summary) throw Error('Missing override diagnostic.')
        expect(matches).toHaveLength(1)
        expect(await observer.problems.get(summary.id)).toMatchObject({
          code: 'CONNECTION_UNAVAILABLE',
          target: { kind: 'connection', connectionId },
          scope: { flow, stepIds: ['chip.chip'] },
          message,
          actions,
        })
      }
      await assertProblem('The selected model or connection is unavailable.', [
        'select_model',
        'open_settings',
      ])
      const executionId = await t.start()
      await until(
        () =>
          t.state.executions.get(executionId).state.execution.status !==
          'running',
      )
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      const [work] = runs
      if (!work) throw Error('Missing held STEP run.')
      expect(runs).toMatchObject([{ stepId: 'chip.chip', status: 'waiting' }])
      const { items: invocations } = await observer.execution.listInvocations({
        stepRunId: work.id,
      })
      const [invocation] = invocations
      if (!invocation?.heldRequest) throw Error('Missing held model request.')
      expect(invocations).toMatchObject([
        {
          type: 'llm',
          status: 'waiting',
          heldRequest: {
            connectionId,
            model,
            action: 'reconnect',
            reason: `Reconnect ${connectionId} to continue.`,
          },
        },
      ])
      await assertProblem('Reconnect the model connection.', [
        'reconnect',
        'open_settings',
      ])
      // The local sender rejects the missing connection before opening a host,
      // but the invocation still records its failed dispatch attempt.
      expect(attempts).toEqual([model])
      const usage = await observer.usage.listCalls({
        scope: 'project',
        executionId,
      })
      expect(usage.items).toMatchObject([
        {
          owner: 'step',
          stepRunId: work.id,
          taskInvocationId: invocation.id,
          requestId: invocation.heldRequest.requestId,
          connectionId,
          modelId: 'vendor/unused',
          cost: { kind: 'unknown' },
        },
      ])
      expect(usage.items[0]?.tokens).toEqual({})
      expect(existsSync(join(work.worktree, 'report.md'))).toBe(false)
    } finally {
      await sender?.close()
      await t.close()
    }
  },
  45000,
)

linux(
  'identical shared definitions select a user-local connection in isolated homes',
  async () => {
    const model = 'team_gateway/model-x'
    async function runUser(label: 'first' | 'second') {
      const calls: string[] = []
      const outputBytes = `# Result from ${label}\n`
      const t = await setup(
        '/bin/true',
        '',
        step.replace('team/vendor/model', model),
        false,
        '',
        async ({ connectionId, modelId }) => {
          calls.push(`${connectionId}/${modelId}`)
          return { ...reply, text: outputBytes }
        },
      )
      try {
        const { observer, root } = t
        const home = join(root, 'user')
        const baseUrl = `https://${label}.example.invalid/v1/`
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          `llm:
  connections:
    team_gateway:
      provider: openai-compatible
      base_url: ${baseUrl}
      models: {model-x: {}}
`,
        )
        const local = await observer.settings.get('user')
        if (local.layer !== 'user') throw Error('Missing user settings.')
        expect(local.connections).toEqual({
          team_gateway: {
            provider: 'openai-compatible',
            base_url: baseUrl,
            models: { 'model-x': {} },
          },
        })
        const definitions = await Promise.all(
          (['flow', 'stage', 'step'] as const).map(async (kind) => {
            const doc = await observer.workflow.getDefinition({ ...flow, kind })
            return doc.content
          }),
        )
        const executionId = await t.start()
        await until(
          () =>
            t.state.executions.get(executionId).state.execution.status !==
            'running',
        )
        const { items } = await observer.execution.listStepRuns({ executionId })
        const [work] = items
        if (!work) throw Error('Missing user STEP run.')
        expect(items).toMatchObject([
          { stepId: 'chip.chip', status: 'waiting' },
        ])
        expect(calls).toEqual([model])
        const usage = await observer.usage.listCalls({ scope: 'project' })
        expect(usage.items).toMatchObject([
          {
            owner: 'step',
            executionId,
            stepRunId: work.id,
            connectionId: 'team_gateway',
            modelId: 'model-x',
          },
        ])
        const result = await observer.review.getResult({ stepRunId: work.id })
        const [output] = result.outputs
        if (!output) throw Error('Missing user STEP output.')
        const bytes = await observer.artifacts.getFileContent({
          ...output,
          path: 'report.md',
        })
        expect(bytes.content).toBe(outputBytes)
        return { home, definitions, executionId }
      } finally {
        await t.close()
      }
    }
    const first = await runUser('first')
    const second = await runUser('second')
    expect(second.definitions).toEqual(first.definitions)
    expect(second.home).not.toBe(first.home)
    expect(second.executionId).not.toBe(first.executionId)
  },
  45000,
)

linux(
  'shared STEP delivers each isolated user credential to the same loopback gateway',
  async () => {
    const users = [
      { id: 'first', key: randomUUID(), input: 8 },
      { id: 'second', key: randomUUID(), input: 13 },
    ] as const
    const credentialEnv = 'Q3_TEST_SHARED_STEP_KEY'
    const previousKey = process.env[credentialEnv]
    const previousHome = process.env.Q3STUDIO_HOME
    const model = 'model-x'
    const report = (id: string) => `# Result from ${id}\n`
    const requests: { user: string; route: boolean; model: boolean }[] = []
    const gateway = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const user = users.find(
          ({ key }) => request.headers.get('authorization') === `Bearer ${key}`,
        )
        const route =
          request.method === 'POST' &&
          new URL(request.url).pathname === '/v1/chat/completions'
        const body = route ? await request.json().catch(() => null) : null
        const selected = body?.model === model
        // Keep only safe identifiers and booleans, even for a failed assertion.
        requests.push({ user: user?.id ?? 'unknown', route, model: selected })
        if (!user) return new Response(null, { status: 401 })
        if (!route || !selected) return new Response(null, { status: 400 })
        const frames = [
          {
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: report(user.id) },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: user.input,
              completion_tokens: 3,
              total_tokens: user.input + 3,
            },
          },
        ]
        return new Response(
          frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const config = `llm:
  connections:
    team_gateway:
      provider: openai-compatible
      base_url: http://127.0.0.1:${gateway.port}/v1/
      credential_env: ${credentialEnv}
      stream_usage: true
      models: {model-x: {}}
`
    async function runUser(user: (typeof users)[number]) {
      process.env[credentialEnv] = user.key
      // No injected model sender: IPC dispatches through the default worker.
      const t = await setup(
        '/bin/true',
        '',
        step.replace('team/vendor/model', `team_gateway/${model}`),
      )
      const home = join(t.root, 'user')
      try {
        mkdirSync(home, { recursive: true })
        writeFileSync(join(home, 'config.yaml'), config)
        const definitions = await Promise.all(
          (['flow', 'stage', 'step'] as const).map(async (kind) => {
            const doc = await t.observer.workflow.getDefinition({
              ...flow,
              kind,
            })
            return doc.content
          }),
        )
        const before = requests.length
        const executionId = await t.start()
        await until(
          () =>
            t.state.executions.get(executionId).state.execution.status !==
            'running',
        )
        expect(requests.slice(before)).toEqual([
          { user: user.id, route: true, model: true },
        ])
        const { items } = await t.observer.execution.listStepRuns({
          executionId,
        })
        expect(items).toMatchObject([
          { stepId: 'chip.chip', status: 'waiting' },
        ])
        const [work] = items
        if (!work) throw Error('Missing shared STEP run.')
        const result = await t.observer.review.getResult({ stepRunId: work.id })
        const [output] = result.outputs
        if (!output) throw Error('Missing shared STEP output.')
        expect(
          await t.observer.artifacts.getFileContent({
            ...output,
            path: 'report.md',
          }),
        ).toMatchObject({ content: report(user.id) })
        const usage = await t.observer.usage.listCalls({ scope: 'project' })
        expect(usage.items).toMatchObject([
          {
            owner: 'step',
            executionId,
            stepRunId: work.id,
            connectionId: 'team_gateway',
            modelId: model,
            tokens: { input: user.input, output: 3 },
          },
        ])
        return { home, definitions, executionId }
      } finally {
        await t.close()
        expect(existsSync(t.root)).toBe(false)
      }
    }
    try {
      const first = await runUser(users[0])
      const second = await runUser(users[1])
      expect(second.definitions).toEqual(first.definitions)
      expect(second.home).not.toBe(first.home)
      expect(second.executionId).not.toBe(first.executionId)
      expect(requests).toHaveLength(2)
    } finally {
      gateway.stop(true)
      restoreUserHome(previousHome)
      if (previousKey === undefined) delete process.env[credentialEnv]
      else process.env[credentialEnv] = previousKey
    }
  },
  45000,
)

linux(
  'a different provider receives completed findings and scoped tool evidence in the same STEP session',
  async () => {
    const decisions = [
      JSON.stringify({ response: 'Keep the reset check.', next: 'lint' }),
      JSON.stringify({ response: 'Confirm the reset check.', next: 'lint' }),
    ]
    const rawLog = '13\ntool-only fixture bytes\n'
    const earlier = { connectionId: 'primary_fixture', modelId: 'prior/model' }
    const later = { connectionId: 'alternate_fixture', modelId: 'later/model' }
    const turns: (typeof earlier & { prompt: string })[] = []
    const definition = `---
schema_version: 1
version: "1.0.0"
description: Verify reusable STEP history
gate: manual
inputs: [input]
tasks:
  - inspect: {type: llm, output_format: text, read: [input]}
  - lint:
      type: tool
      tool: lint
      read: [input]
      with: {source: {artifact: input}}
run:
  - inspect: {next: [lint]}
  - lint
pass:
  - {kind: tool, call: lint, select: $.exit_code, operator: eq, value: 0}
---
<!-- inspect -->
Decide whether to run the reset check.
<!-- /inspect -->
`
    const t = await setup(
      `/bin/sh -c 'set -e; wc -c < "$1"; echo tool-only fixture bytes' fixture {source}`,
      '',
      step,
      false,
      '',
      async ({ connectionId, modelId, prompt }) => {
        const text = decisions[turns.length]
        if (!text) throw Error('Unexpected STEP model dispatch.')
        turns.push({ connectionId, modelId, prompt })
        return { ...reply, text }
      },
    )
    try {
      const { c, observer, root } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  connections:
    primary_fixture: {provider: openai, models: {prior/model: {}}}
    alternate_fixture: {provider: anthropic, models: {later/model: {}}}
`,
      )
      writeFileSync(join(root, 'lint-input.txt'), 'reset active\n')
      t.git('add', 'lint-input.txt')
      t.git('commit', '-qm', 'seed lint input')
      const flowKey = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: doc.revision,
        content: doc.content.replace(
          '\n---\n',
          '\nsources:\n  input: {paths: [lint-input.txt]}\n---\n',
        ),
      })
      const stepKey = { ...flow, kind: 'step' } as const
      await c.workflow.saveDefinition({
        key: stepKey,
        revision: (await c.workflow.getDefinition(stepKey)).revision,
        content: definition,
      })
      await t.trust()
      const run = async ({ connectionId, modelId }: typeof earlier) => {
        await c.settings.apply({
          layer: 'session',
          revision: (await c.settings.get('session')).revision,
          edits: [
            {
              op: 'set',
              path: ['llm', 'model'],
              value: `${connectionId}/${modelId}`,
            },
          ],
        })
        const preview = await c.execution.preview({ flow, force: true })
        const { executionId } = await c.execution.execute({
          previewId: preview.id,
        })
        await until(
          () =>
            t.state.executions.get(executionId).state.execution.status !==
            'running',
        )
        const { items: runs } = await observer.execution.listStepRuns({
          executionId,
        })
        const [work] = runs
        if (!work) throw Error('Missing STEP run.')
        const { items } = await observer.execution.listInvocations({
          stepRunId: work.id,
        })
        expect(items).toMatchObject([
          { type: 'llm', taskId: 'inspect', status: 'completed' },
          { type: 'tool', taskId: 'lint', status: 'completed' },
        ])
        const [model, lint] = items
        const callId = lint?.toolCallIds[0]
        if (!model || !lint || !callId) throw Error('Missing STEP evidence.')
        const result = await observer.review.getResult({ stepRunId: work.id })
        expect(result.canApprove).toBe(true)
        await c.review.approve(result.ref)
        expect(
          (await observer.execution.getState(executionId)).execution.status,
        ).toBe('completed')
        return { executionId, work, model, lint, callId }
      }
      const first = await run(earlier)
      const second = await run(later)
      expect(
        turns.map(({ connectionId, modelId }) => ({ connectionId, modelId })),
      ).toEqual([earlier, later])
      const firstPrompt = JSON.parse(turns[0]?.prompt ?? '{}')
      const laterText = turns[1]?.prompt ?? '{}'
      const nextPrompt = JSON.parse(laterText)
      expect(firstPrompt.evidence).toEqual([])
      expect(firstPrompt.step_session_id).toEqual(expect.any(String))
      expect(second.executionId).not.toBe(first.executionId)
      expect(second.work.id).not.toBe(first.work.id)
      expect(second.work.workId).not.toBe(first.work.workId)
      expect(second.work.revision).toBe(first.work.revision)
      expect(nextPrompt).toMatchObject({
        step_session_id: firstPrompt.step_session_id,
        step: first.work.stepId,
        flow_execution_id: second.executionId,
        assignment: {
          step_run_id: second.work.id,
          invocation_id: second.model.id,
        },
      })
      const call = await observer.tools.getCall(first.callId)
      expect((await observer.tools.readLog(first.callId)).text).toBe(rawLog)
      const origin = {
        flow_execution_id: first.executionId,
        step_run_id: first.work.id,
        worktree_id: first.work.workId,
        revision: first.work.revision,
      }
      expect(nextPrompt.historical_findings.items).toEqual([
        {
          step_session_id: firstPrompt.step_session_id,
          step: first.work.stepId,
          flow_execution_id: first.executionId,
          step_run_id: first.work.id,
          worktree_id: first.work.workId,
          origin_head_revision: first.work.revision,
          task_id: 'inspect',
          invocation_id: first.model.id,
          run_entry: 'inspect',
          completed_at: first.model.finishedAt,
          response: 'Keep the reset check.',
        },
      ])
      expect(nextPrompt.evidence).toEqual([
        {
          ...origin,
          kind: 'tool',
          task_id: 'lint',
          invocation_id: first.lint.id,
          tool_call_id: first.callId,
          tool: 'lint',
          exit_code: 0,
          errors: call.errors,
          warnings: call.warnings,
          input_fingerprints: call.inputRevisions,
        },
      ])
      expect(nextPrompt.access.tools).not.toContain('read_evidence')
      expect(nextPrompt).not.toHaveProperty('continuation')
      expect(nextPrompt).not.toHaveProperty('history')
      expect(laterText).not.toContain(earlier.connectionId)
      expect(laterText).not.toContain(earlier.modelId)
      expect(laterText).not.toContain('tool-only fixture bytes')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'only an effective default model change stales paused STEP model work',
  async () => {
    const original = 'team/vendor/model'
    const replacement = 'other/vendor/replacement'
    const turns: { target: string; prompt: string }[] = []
    const t = await setup(
      '/bin/true',
      '',
      step.replace(/^model: .+\n/m, ''),
      false,
      '',
      async ({ connectionId, modelId, prompt, signal }) => {
        const attempt = turns.length
        turns.push({ target: `${connectionId}/${modelId}`, prompt })
        if (attempt === 0 || attempt === 2)
          await new Promise<never>((_, reject) => {
            const abort = () => reject(new ModelFailure('interrupted'))
            if (signal.aborted) abort()
            else signal.addEventListener('abort', abort, { once: true })
          })
        return { ...reply, text: `# Attempt ${attempt}\n` }
      },
    )
    try {
      const { c, observer, root } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        `llm:
  model: ${original}
  connections:
    team: {provider: openai, models: {vendor/model: {}}}
    other: {provider: anthropic, models: {vendor/replacement: {}}}
`,
      )
      const edit = async <Layer extends 'user' | 'project'>(
        layer: Layer,
        value: string,
      ) => {
        const path: SettingPath = ['llm', 'model']
        return {
          layer,
          revision: (await c.settings.get(layer)).revision,
          edits: [{ op: 'set' as const, path, value }],
        }
      }
      await c.settings.apply(await edit('project', original))
      const startRun = async () => {
        const preview = await c.execution.preview({ flow, force: true })
        const { executionId } = await c.execution.execute({
          previewId: preview.id,
        })
        return executionId
      }
      const status = (id: string) =>
        t.state.executions.get(id).state.execution.status
      const first = await startRun()
      await until(() => turns.length === 1)
      await c.execution.pause(first)
      const shadowed = await edit('user', replacement)
      expect((await c.settings.validate(shadowed)).staleExecutions).toEqual([])
      const { settings: user } = await c.settings.apply(shadowed)
      expect(
        user.fields.find(({ path }) => path.join('.') === 'llm.model'),
      ).toMatchObject({
        value: replacement,
        effective: { source: 'project', value: original },
      })
      expect((await observer.execution.getState(first)).execution.status).toBe(
        'paused',
      )
      expect(turns).toHaveLength(1)
      await c.execution.resume(first)
      await until(() => turns.length === 2 && status(first) !== 'running')
      const context = JSON.parse(turns[0]?.prompt ?? '{}')
      expect(JSON.parse(turns[1]?.prompt ?? '{}')).toMatchObject({
        flow_execution_id: first,
        step_session_id: context.step_session_id,
        work_id: context.work_id,
        assignment: {
          step_run_id: context.assignment.step_run_id,
          invocation_id: context.assignment.invocation_id,
        },
      })
      const usage = await observer.usage.listCalls({
        scope: 'project',
        executionId: first,
      })
      const [attempt] = usage.items
      if (!attempt) throw Error('Missing recorded model request.')
      expect(usage.items).toMatchObject(
        Array.from({ length: 2 }, () => ({
          connectionId: 'team',
          modelId: 'vendor/model',
          stepRunId: context.assignment.step_run_id,
          taskInvocationId: context.assignment.invocation_id,
          requestId: attempt.requestId,
        })),
      )
      expect(new Set(usage.items.map(({ id }) => id)).size).toBe(2)
      const result = await observer.review.getResult({
        stepRunId: context.assignment.step_run_id,
      })
      await c.review.approve(result.ref)
      const second = await startRun()
      await until(() => turns.length === 3)
      await c.execution.pause(second)
      const before = await observer.execution.listStepRuns({
        executionId: second,
      })
      const changed = await edit('project', replacement)
      expect((await c.settings.validate(changed)).staleExecutions).toEqual([
        { executionId: second, changed: [['llm', 'model']] },
      ])
      await c.settings.apply(changed)
      await until(() => status(second) === 'stale')
      expect(
        (await observer.execution.getState(second)).execution,
      ).toMatchObject({
        status: 'stale',
        reason: 'Settings changed: llm.model',
      })
      await expect(c.execution.resume(second)).rejects.toMatchObject({
        code: 'CONFLICT',
      })
      expect(turns.map(({ target }) => target)).toEqual([
        original,
        original,
        original,
      ])
      expect(
        await observer.execution.listStepRuns({ executionId: second }),
      ).toEqual(before)
      const third = await startRun()
      await until(() => turns.length === 4 && status(third) !== 'running')
      expect(turns[3]?.target).toBe(replacement)
      expect((await observer.execution.getState(third)).execution.status).toBe(
        'waiting',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'reauthentication resumes only the STEP using that subscription connection',
  async () => {
    const modelId = 'vendor/model'
    const otherStep = step
      .replace('team/vendor/model', 'other/vendor/model')
      .replaceAll('report', 'independent')
    const connection = (id: string): ConnectionInfo => ({
      id,
      provider: 'chatgpt',
      method: 'chatgpt',
      status: 'connected',
    })
    const sessions = new Map<
      string,
      { info: ConnectionInfo; models: string[]; cancel(): Promise<void> }
    >()
    function connect(id: string) {
      const info = connection(id)
      sessions.set(id, { info, models: [modelId], async cancel() {} })
      return info
    }
    let complete: ((info: ConnectionInfo) => void) | undefined
    const worker = spyOn(
      subscriptions,
      'subscriptionSessions',
    ).mockImplementation((_home, settled) => {
      complete = settled
      return {
        async begin() {
          throw Error('Unexpected subscription sign-in')
        },
        async discover() {
          throw Error('Unexpected passive subscription discovery')
        },
        state(info) {
          const session = sessions.get(info.id)
          if (session?.info.provider !== info.provider) return
          return {
            ...session,
            reasoning: [],
            get attemptId(): never {
              throw Error('Unexpected exact subscription status request')
            },
          }
        },
        async cancel(_id, exact) {
          if (exact) throw Error('Unexpected exact subscription cancellation')
        },
        async close() {},
      }
    })
    let fixture: Awaited<ReturnType<typeof setup>> | undefined
    try {
      const calls: string[] = []
      const identities: { connection: string; stepSession: string }[] = []
      let reauthenticated = false
      const t = await setup(
        '/bin/true',
        '    cwd: .\n',
        step,
        otherStep,
        '',
        async ({ connectionId, modelId, prompt }) => {
          calls.push(`${connectionId}/${modelId}`)
          identities.push({
            connection: connectionId,
            stepSession: JSON.parse(prompt).step_session_id,
          })
          if (connectionId === 'team' && !reauthenticated)
            throw new ModelFailure('auth')
          if (connectionId !== 'team' && connectionId !== 'other')
            throw Error('Unexpected connection.')
          return { ...reply, text: `# ${connectionId}\n`, subscription: true }
        },
      )
      fixture = t
      const user = join(t.root, 'user')
      mkdirSync(user, { recursive: true })
      writeFileSync(
        join(user, 'config.yaml'),
        'llm: {connections: {team: {provider: chatgpt}, other: {provider: chatgpt}}}',
      )
      const id = await t.start()
      const current = () => t.state.executions.get(id)
      const runFor = (stepId: 'chip.chip' | 'verify.verify') => {
        const run = current().runs.find((run) => run.stepId === stepId)
        if (!run) throw Error(`Missing ${stepId} run.`)
        return run
      }
      await until(
        () =>
          current().state.steps['chip.chip']?.status === 'waiting' &&
          current().state.steps['verify.verify']?.status === 'waiting',
      )
      const a = runFor('chip.chip')
      const b = runFor('verify.verify')
      const invocations = (run: typeof a) => t.state.tools.invocations(run.id)
      const [held] = invocations(a)
      const request = held?.heldRequest
      const [finished] = invocations(b)
      if (!held || !request || !finished) throw Error('Missing invocations.')
      expect(request).toMatchObject({
        action: 'reconnect',
        connectionId: 'team',
        model: 'team/vendor/model',
      })
      const publicInvocations = async (stepRunId: string) =>
        (await t.observer.execution.listInvocations({ stepRunId })).items
      const beforeRecovery = await publicInvocations(a.id)
      expect(beforeRecovery).toMatchObject([
        {
          id: held.id,
          stepRunId: a.id,
          status: 'waiting',
          heldRequest: request,
        },
      ])
      expect(await publicInvocations(b.id)).toMatchObject([
        { id: finished.id, stepRunId: b.id, status: 'completed' },
      ])
      expect(finished.status).toBe('completed')
      expect(calls.toSorted()).toEqual([
        'other/vendor/model',
        'team/vendor/model',
      ])
      const problems = (await t.observer.problems.list()).items.filter(
        (problem) => problem.target.kind === 'connection',
      )
      expect(problems).toMatchObject([{ target: { connectionId: 'team' } }])
      const [problem] = problems
      if (!problem || !complete) throw Error('Missing recovery fixture.')

      const independent = await t.c.review.getResult({ stepRunId: b.id })
      await t.c.review.approve(independent.ref)
      expect(current().state.steps['verify.verify']?.status).toBe('completed')
      expect(current().state.steps['chip.chip']?.status).toBe('waiting')
      expect(t.git('show', 'HEAD:independent.md').toString()).toBe('# other\n')

      const problemDetails = await t.observer.problems.get(problem.id)
      expect(problemDetails).toMatchObject({
        code: 'CONNECTION_UNAVAILABLE',
        target: { kind: 'connection', connectionId: 'team' },
        scope: { flow, stepIds: [a.stepId] },
        actions: ['reconnect', 'open_settings'],
      })
      const activities = async () =>
        (await t.observer.execution.listActivities({ executionId: id })).items
      const reconnectActivity = (await activities()).find(
        ({ message, stepRunId }) =>
          stepRunId === a.id && message === request.reason,
      )
      if (!reconnectActivity) throw Error('Missing reconnect activity.')
      const { revision } = await t.observer.getSnapshot()
      let invalidated = false
      const unsubscribe = t.observer.subscribe((event) => {
        if (
          event.type === 'project.changed' &&
          event.revision > revision &&
          event.areas.length === 1 &&
          event.areas[0] === 'connections'
        )
          invalidated = true
      })
      try {
        complete(connect('other'))
        await until(() => invalidated)
      } finally {
        unsubscribe()
      }
      expect(invocations(a)).toEqual([held])
      expect(await publicInvocations(a.id)).toEqual(beforeRecovery)
      expect(await t.observer.problems.get(problem.id)).toEqual(problemDetails)
      expect(calls).toHaveLength(2)

      reauthenticated = true
      const connected = connect('team')
      complete(connected)
      complete(connected)
      await until(() => invocations(a)[0]?.status === 'completed')
      await until(
        () => current().state.steps['chip.chip']?.status === 'waiting',
      )
      expect(invocations(a)).toMatchObject([
        { id: held.id, status: 'completed' },
      ])
      const continued = await publicInvocations(a.id)
      expect(continued).toMatchObject([
        { id: held.id, stepRunId: a.id, status: 'completed' },
      ])
      expect(continued[0]?.heldRequest).toBeUndefined()
      expect(invocations(b)).toEqual([finished])
      expect(runFor('chip.chip')).toMatchObject({
        id: a.id,
        workId: a.workId,
        worktree: a.worktree,
      })
      expect(calls.slice(2)).toEqual(['team/vendor/model'])
      const owner = identities.filter(({ connection }) => connection === 'team')
      expect(owner).toHaveLength(2)
      expect(owner[0]?.stepSession).toBeTruthy()
      expect(owner[1]?.stepSession).toBe(owner[0]?.stepSession)
      expect(
        identities.find(({ connection }) => connection === 'other')
          ?.stepSession,
      ).not.toBe(owner[0]?.stepSession)
      const usage = (
        await t.observer.usage.listCalls({ scope: 'project', executionId: id })
      ).items
      expect(
        usage.filter((call) => call.connectionId === 'team'),
      ).toMatchObject(
        [0, 1].map(() => ({
          taskInvocationId: held.id,
          requestId: request.requestId,
          modelId,
        })),
      )
      expect(
        usage.filter((call) => call.connectionId === 'other'),
      ).toHaveLength(1)
      await expect(t.observer.problems.get(problem.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      expect(await activities()).toContainEqual(reconnectActivity)
      const recovered = await t.c.review.getResult({ stepRunId: a.id })
      await t.c.review.approve(recovered.ref)
      expect(current().state.execution.status).toBe('completed')
      expect(t.git('show', 'HEAD:report.md').toString()).toBe('# team\n')
      expect(t.git('show', 'HEAD:independent.md').toString()).toBe('# other\n')
    } finally {
      try {
        await fixture?.close()
      } finally {
        worker.mockRestore()
      }
    }
  },
  45000,
)

linux(
  'authentication resumes only its held invocation and clears the connection problem',
  async () => {
    let attempts = 0
    const t = await start(async () => {
      if (!attempts++) throw new ModelFailure('auth')
      return reply
    })
    try {
      await t.settled()
      const held = t.history()[0]
      const request = held?.heldRequest
      if (!request) throw Error(JSON.stringify(t.current().state.steps))
      expect(request.action).toBe('reconnect')
      await expect(
        t.observer.connections.retryRequest(request.requestId),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(
        t.c.connections.retryRequest(request.requestId),
      ).rejects.toMatchObject({ code: 'BLOCKED' })
      const problem = (await t.c.problems.list()).items.find(
        (p) =>
          p.target.kind === 'connection' && p.target.connectionId === 'team',
      )
      if (!problem) throw Error('Missing connection problem')
      await expect(
        t.observer.connections.reconnect('team'),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect((await t.c.connections.reconnect('team')).status).toBe(
        'unauthenticated',
      )
      expect(attempts).toBe(1)
      expect(
        (
          await t.c.connections.authenticate({
            connectionId: 'team',
            method: 'api_key',
            apiKey: crypto.randomUUID(),
          })
        ).status,
      ).toBe('connected')
      await t.settled()
      await t.c.connections.reconnect('team')
      expect(attempts).toBe(2)
      await expect(t.c.problems.get(problem.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      expect(t.history()).toMatchObject([{ id: held?.id, status: 'completed' }])
      await expect(
        t.c.connections.retryRequest(request.requestId),
      ).rejects.toThrow()
      expect(
        (await t.c.usage.listCalls({ scope: 'project' })).items.map(
          (c) => c.requestId,
        ),
      ).toEqual([request.requestId, request.requestId])
    } finally {
      await t.close()
    }
  },
  120000,
)

linux(
  'budget release while paused waits for Resume without repeating paid work',
  async () => {
    let calls = 0
    const t = await start(
      async () => {
        calls++
        return reply
      },
      step.replace(
        '  - draft:',
        '  - inspect:\n      type: llm\n      output_format: text\n  - draft:',
      ),
      'execution:\n  llm_budget: {amount: 1, currency: USD}\n',
    )
    try {
      await t.settled()
      expect(calls).toBe(1)
      const budget = await t.c.usage.getBudget({
        owner: 'execution',
        executionId: t.id,
      })
      if (budget?.owner !== 'execution' || !budget.held)
        throw Error(JSON.stringify(budget))
      expect(budget.spent).toBe(1)
      expect(t.history()[1]?.heldRequest?.action).toBe('wait')
      const increase = {
        executionId: t.id,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: 3,
      }
      await expect(
        t.observer.usage.increaseBudget(increase),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await t.c.execution.pause(t.id)
      expect((await t.c.usage.increaseBudget(increase)).held).toBe(false)
      expect(calls).toBe(1)
      expect(t.current().state.execution.status).toBe('paused')
      await t.c.execution.resume(t.id)
      await t.settled()
      expect(calls).toBe(2)
      expect(t.history().map((i) => i.status)).toEqual([
        'completed',
        'completed',
      ])
      expect((await t.c.tickets.getTicket(budget.ticketId)).status).toBe('done')
    } finally {
      await t.close()
    }
  },
  45000,
)

linux.each(['reported overshoot', 'subscription equality'] as const)(
  'execution budget blocks the next model but not independent tools (%s)',
  async (mode) => {
    const subscription = mode === 'subscription equality'
    const limit = subscription ? 0.018 : 2
    const spent = subscription ? 0.018 : 2.03
    const pendingTask = 'draft'
    const attempts: string[] = []
    const refs = subscription ? ['inspect'] : ['inspect', 'verify']
    const tokens = { input: 10000, output: 2000 }
    const rates = { currency: 'USD', input: 1, output: 4 }
    const reported = (amount: number) => ({
      kind: 'reported',
      charge: { amount, currency: 'USD' },
    })
    const definition = step
      .replace(
        '  - draft:',
        `  - inspect: {type: llm, output_format: text}\n${
          subscription ? '' : '  - verify: {type: llm, output_format: text}\n'
        }  - draft:`,
      )
      .replace(
        '<!-- /inspect -->',
        '<!-- /inspect -->\n<!-- verify -->\nConfirm the inspection.\n<!-- /verify -->',
      )
    const toolStep = `---
schema_version: 1
version: "1.0.0"
description: Independent tool work
gate: manual
tasks:
  - check: {type: tool, tool: lint}
---
`
    const t = await setup(
      '/bin/echo independent-tool',
      `    cwd: .\nexecution:
  max_parallel_worktrees: 1
  llm_budget: {amount: ${limit}, currency: USD}
`,
      definition,
      toolStep,
      '',
      async ({ prompt }) => {
        const task = JSON.parse(prompt).assignment.task_id
        attempts.push(task)
        if (task === 'inspect')
          return subscription
            ? { text: 'Inspected.', tokens, rates, subscription: true }
            : { ...reply, charge: reported(1.98).charge }
        if (task === 'verify')
          return { ...reply, charge: reported(0.05).charge }
        if (task === pendingTask)
          return { ...reply, charge: reported(0).charge }
        throw Error('Unexpected model invocation.')
      },
    )
    try {
      const { c, observer } = t
      await t.trust()
      const executionId = await t.start()
      await until(() => {
        const { steps } = t.state.executions.get(executionId).state
        return (
          steps['chip.chip']?.status === 'waiting' &&
          steps['verify.verify']?.status === 'waiting'
        )
      })
      expect(attempts).toEqual(refs)
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      const model = runs.find(({ stepId }) => stepId === 'chip.chip')
      const tool = runs.find(({ stepId }) => stepId === 'verify.verify')
      if (!model || !tool) throw Error('Missing execution runs.')
      const invocations = async (stepRunId: string) =>
        (await observer.execution.listInvocations({ stepRunId })).items
      const before = await invocations(model.id)
      const pending = before.at(-1)
      if (!pending?.heldRequest) throw Error('Missing held model request.')
      const { requestId } = pending.heldRequest
      expect(before).toMatchObject([
        ...refs.map((taskId) => ({ taskId, status: 'completed' })),
        {
          taskId: pendingTask,
          status: 'waiting',
          heldRequest: {
            requestId,
            action: 'wait',
            reason: 'Execution budget reached.',
            connectionId: 'team',
            model: 'team/vendor/model',
          },
        },
      ])
      const budgetScope = { owner: 'execution', executionId } as const
      const budget = await observer.usage.getBudget(budgetScope)
      if (budget?.owner !== 'execution' || !budget.held)
        throw Error('Missing execution budget hold.')
      expect(budget).toMatchObject({
        limit: { amount: limit, currency: 'USD' },
        spent,
        incomplete: false,
      })
      const ticket = await observer.tickets.getTicket(budget.ticketId)
      expect(ticket).toMatchObject({
        executionId,
        action: 'increase_budget',
        blocking: true,
        status: 'open',
        recipient: { type: 'user' },
        context: { stepRunId: model.id, workId: model.workId },
      })
      const listUsage = async () =>
        (await observer.usage.listCalls({ scope: 'project', executionId }))
          .items
      const paid = await listUsage()
      expect(paid).toHaveLength(refs.length)
      for (const [index, invocation] of before.slice(0, -1).entries()) {
        expect(
          paid.find(
            (call) =>
              call.owner === 'step' && call.taskInvocationId === invocation.id,
          ),
        ).toMatchObject({
          owner: 'step',
          executionId,
          stepRunId: model.id,
          stepId: model.stepId,
          connectionId: 'team',
          modelId: 'vendor/model',
          cost: subscription
            ? {
                kind: 'estimated',
                basis: 'subscription_api',
                source: 'Reference API prices',
                rates,
                amount: spent,
              }
            : reported(index === 0 ? 1.98 : 0.05),
          ...(subscription ? { tokens } : {}),
        })
      }
      const toolHistory = await invocations(tool.id)
      expect(toolHistory).toMatchObject([
        { taskId: 'check', type: 'tool', status: 'completed' },
      ])
      const callId = toolHistory[0]?.toolCallIds[0]
      if (!callId) throw Error('Missing independent tool call.')
      expect(await observer.tools.getCall(callId)).toMatchObject({
        executionId,
        stepId: tool.stepId,
        taskInvocationId: toolHistory[0]?.id,
        status: 'completed',
        exitCode: 0,
      })
      expect((await observer.tools.readLog(callId)).text).toBe(
        'independent-tool\n',
      )
      const { items: activities } = await observer.execution.listActivities({
        executionId,
      })
      const holdActivity = activities.findIndex(
        ({ stepRunId, message }) =>
          stepRunId === model.id && message === pending.heldRequest?.reason,
      )
      const toolReservation = activities.findIndex(
        ({ stepRunId, message }) =>
          stepRunId === tool.id && message === 'Worktree reserved.',
      )
      expect(toolReservation).toBeGreaterThanOrEqual(0)
      expect(holdActivity).toBeGreaterThan(toolReservation)
      const toolResult = await observer.review.getResult({ stepRunId: tool.id })
      await c.review.approve(toolResult.ref)
      expect(await observer.usage.getBudget(budgetScope)).toEqual(budget)
      expect(await invocations(model.id)).toEqual(before)
      const increase = {
        executionId,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: 3,
      }
      await expect(
        observer.usage.increaseBudget(increase),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(attempts).toEqual(refs)
      expect(await c.usage.increaseBudget(increase)).toMatchObject({
        executionId,
        limit: { amount: 3, currency: 'USD' },
        spent,
        held: false,
      })
      await until(
        () =>
          t.state.tools.invocations(model.id).at(-1)?.status === 'completed' &&
          t.state.executions.get(executionId).state.steps['chip.chip']
            ?.status === 'waiting',
      )
      expect(attempts).toEqual([...refs, pendingTask])
      const after = await invocations(model.id)
      expect(after.slice(0, -1)).toEqual(before.slice(0, -1))
      expect(after.at(-1)).toMatchObject({
        id: pending.id,
        stepRunId: model.id,
        status: 'completed',
      })
      expect(after.at(-1)?.heldRequest).toBeUndefined()
      expect(await observer.execution.getStepRun(model.id)).toMatchObject({
        executionId,
        workId: model.workId,
        worktree: model.worktree,
      })
      const usage = await listUsage()
      expect(
        usage.filter(({ id }) => paid.some((call) => call.id === id)),
      ).toEqual(paid)
      expect(
        usage.filter(({ id }) => paid.every((call) => call.id !== id)),
      ).toMatchObject([
        {
          executionId,
          owner: 'step',
          stepRunId: model.id,
          taskInvocationId: pending.id,
          requestId,
          cost: reported(0),
        },
      ])
      expect(await invocations(tool.id)).toEqual(toolHistory)
      expect(
        (await observer.tools.listHistory()).items.map(({ id }) => id),
      ).toEqual([callId])
      expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
        executionId,
        status: 'done',
        blocking: false,
      })
      const result = await observer.review.getResult({ stepRunId: model.id })
      await c.review.approve(result.ref)
      expect(
        (await observer.execution.getState(executionId)).execution.status,
      ).toBe('completed')
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const mode of ['blocking', 'paused', 'nonblocking'] as const)
  linux(
    `model ask continues the same invocation without a classification call (${mode})`,
    async () => {
      const blocking = mode !== 'nonblocking'
      const ask = blocking
        ? 'Q3_TOOL {"tool":"ask","recipient":"User","content":"Reset?"}'
        : 'Q3_TOOL {"tool":"ask","recipient":"User","content":"Reset?","blocking":false}'
      const prompts: string[] = []
      const t = await start(async ({ prompt }) => {
        prompts.push(prompt)
        if (prompts.length === 1) return { ...reply, text: ask }
        if (prompts.length === 2) return reply
        throw Error('Unexpected model request')
      })
      try {
        await t.settled()
        const [invocation] = t.history()
        const [thread] = t.state.tickets.all()
        const question = thread?.questions[0]
        if (!invocation || !thread || !question)
          throw Error('Missing model invocation or question')
        const { id: questionId, ticketId, context } = question
        expect(await t.observer.tickets.getQuestion(questionId)).toEqual(
          question,
        )
        expect(
          (await t.observer.tickets.listMessages({ ticketId })).items,
        ).toMatchObject([
          {
            id: question.messageId,
            ticketId,
            questionId,
            context,
            sender: question.asker,
          },
        ])
        expect(question).toMatchObject({
          ticketId: thread.ticket.id,
          asker: { type: 'step', stepId: t.run.stepId },
          recipient: { type: 'user' },
          content: 'Reset?',
          blocking,
          status: 'open',
          context: {
            stepRunId: t.run.id,
            workId: t.run.workId,
            revision: t.run.revision,
          },
        })
        const content = 'Active low.'
        if (blocking) {
          expect(invocation).toMatchObject({
            status: 'waiting',
            waitingQuestion: { questionId, ticketId },
          })
          expect(prompts).toHaveLength(1)
          if (mode === 'paused') await t.c.execution.pause(t.id)
          const target = {
            questionId,
            workId: context.workId,
            revision: context.revision,
          }
          await expect(
            t.observer.tickets.submitAnswer({ questions: [target], content }),
          ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
          expect(await t.observer.tickets.getQuestion(questionId)).toEqual(
            question,
          )
          expect(prompts).toHaveLength(1)
          const answer = await t.c.tickets.submitAnswer({
            questions: [target],
            content,
          })
          expect(answer).toMatchObject({
            author: { type: 'user' },
            content,
            targets: [target],
          })
          expect(
            await t.observer.tickets.getQuestion(questionId),
          ).toMatchObject({
            status: 'answered',
            answer: { id: answer.id },
          })
          if (mode === 'paused') {
            expect(t.current().state.execution.status).toBe('paused')
            expect(prompts).toHaveLength(1)
            await t.c.execution.resume(t.id)
          }
          await until(() => prompts.length >= 2)
          await t.settled()
        }
        expect(prompts).toHaveLength(2)
        const { history } = JSON.parse(prompts[1] ?? '{}')
        const initial = JSON.parse(prompts[0] ?? '{}')
        expect(JSON.parse(prompts[1] ?? '{}')).toMatchObject({
          kind: 'invocation',
          step: t.run.stepId,
          work_id: t.run.workId,
          flow_execution_id: t.id,
          step_session_id: initial.step_session_id,
          assignment: {
            step_run_id: t.run.id,
            invocation_id: invocation.id,
            task_id: invocation.taskId,
          },
        })
        expect(history).toHaveLength(1)
        expect(history[0].text).toBe(ask)
        if (blocking) expect(history[0].feedback.result.answer).toBe(content)
        else {
          expect(history[0].feedback.result).toMatchObject({
            questionId,
            ticketId,
            status: 'open',
          })
          expect((await t.c.tickets.getQuestion(questionId)).status).toBe(
            'open',
          )
        }
        expect(t.history()).toHaveLength(1)
        expect(t.history()[0]).toMatchObject({
          id: invocation.id,
          status: 'completed',
        })
        expect(t.history()[0]).not.toHaveProperty('waitingQuestion')
        expect(
          t.state.tickets
            .all()
            .flatMap((ticket) => ticket.questions.map((q) => q.id)),
        ).toEqual([questionId])
        const calls = (await t.c.usage.listCalls({ scope: 'project' })).items
        expect(calls).toHaveLength(2)
        for (const call of calls)
          expect(call).toMatchObject({ taskInvocationId: invocation.id })
        expect(new Set(calls.map((call) => call.requestId)).size).toBe(2)
        expect(
          (await t.c.review.getResult({ stepRunId: t.run.id })).canApprove,
        ).toBe(true)
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux(
  'a model can correct unavailable questions and self-directed reports',
  async () => {
    const directive = (request: object) => `Q3_TOOL ${JSON.stringify(request)}`
    const ask = (recipient: string) =>
      directive({ tool: 'ask', recipient, content: 'Which reset?' })
    const report = (recipient: string) =>
      directive({
        tool: 'create_ticket',
        recipient,
        title: 'Check reset',
        content: 'Which reset?',
        artifacts: [],
      })
    const unavailable = 'Question participant is unavailable.'
    const attempts = [
      { text: ask('missing.step'), error: unavailable },
      { text: ask('verify.verify'), error: unavailable },
      { text: report('chip.chip'), error: 'Choose another active step.' },
      { text: report('verify.verify'), error: unavailable },
    ]
    const prompts: string[] = []
    let exercise = false
    const t = await start(
      async ({ prompt }) => {
        if (!exercise) return reply
        prompts.push(prompt)
        const next = attempts[prompts.length - 1]
        return next ? { ...reply, text: next.text } : reply
      },
      step,
      '',
      step.replaceAll('report', 'independent'),
    )
    try {
      const { c, state } = t
      for (const stepId of ['chip.chip', 'verify.verify'] as const) {
        const active = () =>
          t
            .current()
            .runs.find(
              (run) => run.stepId === stepId && run.status === 'waiting',
            )
        await until(() => !!active())
        const run = active()
        if (!run) throw Error(`Missing initial ${stepId} result.`)
        await c.review.approve(state.results.get(run.id).result.ref)
      }
      expect(t.current().state.execution.status).toBe('completed')
      const key = { ...flow, kind: 'step' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: doc.content.replace('Generate the report.', 'Recheck reset.'),
      })
      const preview = await c.execution.preview({ flow })
      expect(
        preview.steps.map(({ stepId, action }) => [stepId, action]),
      ).toEqual([
        ['chip.chip', 'run'],
        ['verify.verify', 'reuse'],
      ])
      exercise = true
      const { executionId } = await c.execution.execute({
        previewId: preview.id,
      })
      const current = () => state.executions.get(executionId)
      await until(
        () => current().state.steps['chip.chip']?.status === 'waiting',
      )
      expect(current().state.steps['verify.verify']?.status).toBe('skipped')
      expect(state.tickets.all()).toEqual([])
      expect(prompts).toHaveLength(attempts.length + 1)
      for (const [index, prompt] of prompts.entries()) {
        const history = JSON.parse(prompt).history ?? []
        expect(history).toEqual(
          attempts.slice(0, index).map(({ text, error }) => ({
            text,
            feedback: { error },
          })),
        )
      }
      const [resumed] = current().runs
      if (!resumed) throw Error('Missing corrected run.')
      expect(state.tools.invocations(resumed.id)).toMatchObject([
        { status: 'completed' },
      ])
      expect(state.results.get(resumed.id).result.canApprove).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'direct writes stay scoped and an unauthorized read returns no path evidence',
  async () => {
    const prompts: string[] = []
    const t = await start(
      async ({ prompt }) => {
        prompts.push(prompt)
        const text = [
          'Q3_TOOL {"tool":"read","path":".git/config"}',
          'Q3_TOOL {"tool":"write","path":"report.md","content":"Scoped result"}',
          'Finished.',
        ][prompts.length - 1]
        if (!text) throw Error('Unexpected request')
        return { ...reply, text }
      },
      step.replace('report: {from: response}', 'report'),
    )
    try {
      await t.settled()
      expect(prompts).toHaveLength(3)
      expect(JSON.parse(prompts[1] ?? '{}').history[0].feedback).toEqual({
        error: 'Invalid or unauthorized tool request.',
      })
      expect(JSON.parse(prompts[2] ?? '{}').history[1].feedback).toEqual({
        result: 'Written.',
      })
      expect(t.history()).toHaveLength(1)
      const calls = (await t.c.usage.listCalls({ scope: 'project' })).items
      expect(new Set(calls.map((i) => i.requestId)).size).toBe(3)
      await t.c.review.approve(t.state.results.get(t.run.id).result.ref)
      expect(t.git('show', 'HEAD:report.md').toString()).toBe('Scoped result')
    } finally {
      await t.close()
    }
  },
  45000,
)

const branchStep = step
  .replace(
    '  - draft:',
    '  - inspect:\n      type: llm\n      output_format: text\n  - draft:',
  )
  .replace('pass:', 'run:\n  - inspect:\n      next: [draft]\n  - draft\npass:')

linux(
  'invalid branch is corrected in place before dispatching only the selected task',
  async () => {
    const prompts: string[] = []
    const t = await start(async ({ prompt }) => {
      prompts.push(prompt)
      const text = [
        '{"response":"analysis","next":"bad"}',
        '{"response":"analysis","next":"draft"}',
        '# Report',
      ][prompts.length - 1]
      if (!text) throw Error('Unexpected request')
      return { ...reply, text }
    }, branchStep)
    try {
      await t.settled()
      expect(prompts).toHaveLength(3)
      expect(prompts[1]).toContain('Invalid branch')
      expect(t.history().map((i) => i.taskId)).toEqual(['inspect', 'draft'])
      expect(t.state.models.choice(t.history()[0]?.id ?? '')).toBe('draft')
      expect(t.state.results.get(t.run.id).result.canApprove).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'STEP turn limit preserves a blocking answer, usage and completed writes for explicit continuation',
  async () => {
    const prompts: string[] = []
    const t = await start(
      async ({ prompt }) => {
        prompts.push(prompt)
        switch (prompts.length) {
          case 1:
            return {
              ...reply,
              text: 'Q3_TOOL {"tool":"write","path":"report.md","content":"First write"}',
            }
          case 32:
            return {
              ...reply,
              text: 'Q3_TOOL {"tool":"ask","recipient":"User","content":"Continue?"}',
            }
          case 34:
            return reply
          default:
            if (prompts.length <= 33)
              return { ...reply, text: 'Q3_TOOL {"tool":"list"}' }
            throw Error('Unexpected model dispatch.')
        }
      },
      step.replace('report: {from: response}', 'report'),
      'execution:\n  llm_budget: {amount: 16, currency: USD}\n',
    )
    try {
      const { c, observer, id, run } = t
      const invocations = async () =>
        (await observer.execution.listInvocations({ stepRunId: run.id })).items
      const usage = async () =>
        (await observer.usage.listCalls({ scope: 'project', executionId: id }))
          .items
      await t.settled()
      const budget = await c.usage.getBudget({
        owner: 'execution',
        executionId: id,
      })
      if (budget?.owner !== 'execution' || !budget.held)
        throw Error('Missing budget hold.')
      expect(prompts).toHaveLength(16)
      await c.usage.increaseBudget({
        executionId: id,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: 50,
      })
      await until(() => !!t.history()[0]?.waitingQuestion)
      await t.settled()
      const [asking] = await invocations()
      if (!asking?.waitingQuestion) throw Error('Missing blocking question.')
      expect(asking.heldRequest).toBeUndefined()
      expect(prompts).toHaveLength(32)
      const { questionId } = asking.waitingQuestion
      await c.tickets.submitAnswer({
        questions: [{ questionId, workId: run.workId, revision: run.revision }],
        content: 'Use the recorded write.',
      })
      await until(() => !!t.history()[0]?.heldRequest)
      expect(await t.settled()).toMatchObject({ status: 'waiting' })
      const [invocation] = await invocations()
      const hold = invocation?.heldRequest
      if (!hold || !invocation) throw Error('Missing turn limit hold.')
      expect(invocation.id).toBe(asking.id)
      expect(invocation.waitingQuestion).toBeUndefined()
      expect(hold).toMatchObject({
        action: 'retry',
        model: 'team/vendor/model',
        reason: expect.stringContaining('32-turn limit'),
      })
      expect(hold.retryAt).toBeUndefined()
      const before = await usage()
      expect(before).toHaveLength(32)
      await expect(
        observer.connections.retryRequest(hold.requestId),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await c.execution.pause(id)
      await expect(c.connections.retryRequest(hold.requestId)).rejects.toThrow()
      await c.execution.resume(id)
      await t.settled()
      expect(await invocations()).toEqual([invocation])
      expect(await usage()).toEqual(before)
      expect(prompts).toHaveLength(32)

      const path = join(run.worktree, 'report.md')
      expect(readFileSync(path, 'utf8')).toBe('First write')
      writeFileSync(path, 'Changed by test after the write')
      await c.connections.retryRequest(hold.requestId)
      await until(() => t.history()[0]?.status === 'completed')
      await t.settled()
      expect(prompts).toHaveLength(34)
      const continuation = JSON.parse(prompts[32] ?? '{}')
      expect(continuation).toMatchObject({
        step_session_id: JSON.parse(prompts[0] ?? '{}').step_session_id,
        assignment: { step_run_id: run.id, invocation_id: invocation.id },
      })
      expect(continuation.history).toHaveLength(32)
      expect(continuation.history[0]?.feedback).toEqual({ result: 'Written.' })
      expect(continuation.history[31]?.feedback?.result).toMatchObject({
        questionId,
        answer: 'Use the recorded write.',
      })
      expect(readFileSync(path, 'utf8')).toBe('Changed by test after the write')
      expect(await invocations()).toMatchObject([
        { id: invocation.id, status: 'completed' },
      ])
      const calls = await usage()
      expect(calls).toHaveLength(34)
      expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(34)
      expect(
        calls.every(
          (call) =>
            call.owner === 'step' && call.taskInvocationId === invocation.id,
        ),
      ).toBe(true)
      expect(calls.some((call) => call.requestId === hold.requestId)).toBe(
        false,
      )
      expect(t.state.results.get(run.id).result.canApprove).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a valid branch on the 32nd turn completes and starts only the selected task',
  async () => {
    const tasks: string[] = []
    const t = await start(async ({ prompt }) => {
      tasks.push(JSON.parse(prompt).assignment.task_id)
      if (tasks.length < 32)
        return { ...reply, text: 'Q3_TOOL {"tool":"list"}' }
      if (tasks.length === 32)
        return { ...reply, text: '{"response":"analysis","next":"draft"}' }
      return reply
    }, branchStep)
    try {
      await t.settled()
      expect(tasks).toEqual([...Array(32).fill('inspect'), 'draft'])
      expect(t.history()).toMatchObject([
        { taskId: 'inspect', status: 'completed' },
        { taskId: 'draft', status: 'completed' },
      ])
      expect(t.history().every((work) => !work.heldRequest)).toBe(true)
      expect(t.state.results.get(t.run.id).result.canApprove).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a STEP branch limit counts consecutive replies across provider Retry and rejects stale authorization',
  async () => {
    const prompts: string[] = []
    const t = await start(async ({ prompt }) => {
      prompts.push(prompt)
      switch (prompts.length) {
        case 3:
          return { ...reply, text: 'Q3_TOOL {"tool":"list"}' }
        case 6:
        case 8:
          throw new ModelFailure('quota')
        case 9:
          return { ...reply, text: '{"response":"analysis","next":"draft"}' }
        case 10:
          return reply
        default:
          return { ...reply, text: '{"response":"analysis","next":"bad"}' }
      }
    }, branchStep)
    try {
      const { c, id } = t
      const request = () => {
        const hold = t.history()[0]?.heldRequest
        if (!hold) throw Error('Missing held request.')
        return hold
      }
      await t.settled()
      expect(prompts).toHaveLength(6)
      const provider = request()
      expect(provider).toMatchObject({
        action: 'retry',
        reason: 'Subscription quota exhausted.',
      })
      await c.connections.retryRequest(provider.requestId)
      await t.settled()
      expect(prompts).toHaveLength(7)
      expect(prompts[6]).toBe(prompts[5])
      const limit = request()
      expect(limit).toMatchObject({
        action: 'retry',
        reason: expect.stringContaining('3 invalid branch choices in a row'),
      })
      expect(limit.requestId).not.toBe(provider.requestId)
      // The API-key catalog worker is offline; this is a connection recovery
      // notification, not a live provider authentication or inference check.
      expect(
        await c.connections.authenticate({
          connectionId: 'team',
          method: 'api_key',
          apiKey: randomUUID(),
        }),
      ).toMatchObject({ status: 'connected' })
      expect(await c.connections.reconnect('team')).toMatchObject({
        status: 'connected',
      })
      expect(request()).toEqual(limit)
      expect(prompts).toHaveLength(7)
      await c.execution.pause(id)
      await c.execution.resume(id)
      await t.settled()
      expect(request()).toEqual(limit)
      expect(prompts).toHaveLength(7)
      await c.connections.retryRequest(limit.requestId)
      await t.settled()
      expect(prompts).toHaveLength(8)
      const nextProvider = request()
      expect(nextProvider.reason).toBe(provider.reason)
      expect(nextProvider.requestId).not.toBe(limit.requestId)
      await expect(
        c.connections.retryRequest(limit.requestId),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(request()).toEqual(nextProvider)
      expect(prompts).toHaveLength(8)
      await c.connections.retryRequest(nextProvider.requestId)
      await t.settled()
      expect(prompts).toHaveLength(10)
      expect(prompts[8]).toBe(prompts[7])
      expect(JSON.parse(prompts[8] ?? '{}').history).toHaveLength(6)
      expect(t.history()).toMatchObject([
        { taskId: 'inspect', status: 'completed' },
        { taskId: 'draft', status: 'completed' },
      ])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'scheduled rate limits preserve the retry allowance through Pause and Resume',
  async () => {
    const turns: { at: number; prompt: string; target: string }[] = []
    let due = 0
    const t = await start(async ({ connectionId, modelId, prompt }) => {
      const at = Date.now()
      turns.push({ at, prompt, target: `${connectionId}/${modelId}` })
      if (turns.length === 1) due = at + 2500
      if (turns.length <= 4)
        throw new ModelFailure(
          'retry',
          new Date(turns.length === 1 ? due : at).toISOString(),
        )
      return reply
    })
    try {
      const { c, observer, id, run } = t
      const invocations = async () =>
        (await observer.execution.listInvocations({ stepRunId: run.id })).items
      const usage = async () =>
        (await observer.usage.listCalls({ scope: 'project', executionId: id }))
          .items
      await t.settled()
      const [invocation] = await invocations()
      const waiting = invocation?.heldRequest
      if (!invocation || !waiting) throw Error('Missing scheduled retry.')
      const retryAt = new Date(due).toISOString()
      expect(waiting).toMatchObject({
        action: 'wait',
        connectionId: 'team',
        model: 'team/vendor/model',
        reason: 'Model request rate limited.',
        retryAt,
      })
      expect(waiting.quotaResetAt).toBeUndefined()
      expect(await observer.usage.getQuota('team')).toEqual({
        status: 'rate_limited',
        retryAt,
      })
      await c.execution.pause(id)
      expect(turns).toHaveLength(1)
      await Bun.sleep(Math.max(0, due - Date.now() + 20))
      expect(await usage()).toHaveLength(1)
      await c.execution.resume(id)
      await until(
        () =>
          t.history()[0]?.heldRequest?.action === 'retry' &&
          t.current().state.execution.status === 'waiting',
      )
      expect(turns).toHaveLength(4)
      expect(turns[1]?.at).toBeGreaterThanOrEqual(due)
      expect(await invocations()).toMatchObject([
        {
          id: invocation.id,
          status: 'waiting',
          heldRequest: {
            requestId: waiting.requestId,
            action: 'retry',
            reason: waiting.reason,
          },
        },
      ])
      const { items: activities } = await observer.execution.listActivities({
        executionId: id,
      })
      const retries = activities.filter(({ message }) =>
        message.startsWith(`${waiting.reason} ${waiting.model}, invocation `),
      )
      expect(retries).toHaveLength(3)
      for (const n of [1, 2, 3]) {
        const attemptAt = turns[n - 1]?.at
        if (attemptAt === undefined) throw Error('Missing dispatch time.')
        const at = new Date(n === 1 ? due : attemptAt).toISOString()
        expect(retries).toContainEqual(
          expect.objectContaining({
            stepRunId: run.id,
            message: `${waiting.reason} ${waiting.model}, invocation ${invocation.id}, retry ${n} of 3 at ${at}`,
          }),
        )
      }
      const before = await usage()
      await c.execution.pause(id)
      await c.execution.resume(id)
      await t.settled()
      expect(await usage()).toEqual(before)
      await expect(
        observer.connections.retryRequest(waiting.requestId),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await c.connections.retryRequest(waiting.requestId)
      await until(() => t.history()[0]?.status === 'completed')
      await t.settled()
      expect(await invocations()).toMatchObject([
        { id: invocation.id, status: 'completed' },
      ])
      const calls = await usage()
      expect(calls).toHaveLength(5)
      expect(new Set(calls.map(({ id }) => id)).size).toBe(5)
      for (const call of calls)
        expect(call).toMatchObject({
          owner: 'step',
          requestId: waiting.requestId,
          connectionId: 'team',
          modelId: 'vendor/model',
          stepRunId: run.id,
          taskInvocationId: invocation.id,
        })
      const initial = JSON.parse(turns[0]?.prompt ?? '{}')
      expect(initial.step_session_id).toEqual(expect.any(String))
      expect(turns).toHaveLength(5)
      for (const turn of turns) {
        expect(turn.target).toBe(waiting.model)
        expect(JSON.parse(turn.prompt)).toMatchObject({
          step_session_id: initial.step_session_id,
          assignment: { step_run_id: run.id, invocation_id: invocation.id },
        })
      }
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'an active quota reset retries once and a repeated elapsed reset requires Retry',
  async () => {
    const dispatches: number[] = []
    let reset = ''
    const t = await start(async () => {
      dispatches.push(Date.now())
      if (dispatches.length === 1)
        reset = new Date(Date.now() + 2000).toISOString()
      if (dispatches.length <= 2) throw new ModelFailure('quota', reset)
      return reply
    })
    try {
      const { observer, id, run } = t
      const status = async () =>
        (await observer.execution.listInvocations({ stepRunId: run.id }))
          .items[0]
      await t.settled()
      const waiting = await status()
      if (!waiting?.heldRequest) throw Error('Missing scheduled quota reset.')
      const { requestId } = waiting.heldRequest
      expect(waiting.heldRequest).toMatchObject({
        action: 'wait',
        reason: 'Subscription quota exhausted.',
        quotaResetAt: reset,
        retryAt: reset,
      })
      expect(Date.now()).toBeLessThan(Date.parse(reset))
      expect(await observer.usage.getQuota('team')).toEqual({
        status: 'exhausted',
        resetAt: reset,
      })
      await until(() => t.history()[0]?.heldRequest?.action === 'retry')
      await t.settled()
      const held = await status()
      expect(held).toMatchObject({
        id: waiting.id,
        heldRequest: {
          requestId,
          action: 'retry',
          quotaResetAt: reset,
        },
      })
      expect(held?.heldRequest?.retryAt).toBeUndefined()
      expect(dispatches).toHaveLength(2)
      expect(dispatches[1]).toBeGreaterThanOrEqual(Date.parse(reset))
      const { items } = await observer.usage.listCalls({
        scope: 'project',
        executionId: id,
      })
      expect(new Set(items.map(({ id }) => id)).size).toBe(2)
      expect(items.map(({ requestId }) => requestId)).toEqual([
        requestId,
        requestId,
      ])
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'quota backoff releases a slot and Resume rechecks the persisted request',
  async () => {
    let count = 0
    let due = 0
    const t = await start(async () => {
      if (!count++) {
        due = Date.now() + 1500
        throw new ModelFailure('quota', new Date(due).toISOString())
      }
      expect(Date.now()).toBeGreaterThanOrEqual(due)
      return reply
    })
    try {
      await t.settled()
      const held = t.history()[0]?.heldRequest
      if (!held) throw Error('Missing quota hold')
      expect(held.quotaResetAt).toBe(new Date(due).toISOString())
      await expect(
        t.c.connections.retryRequest(held.requestId),
      ).rejects.toMatchObject({
        code: 'BLOCKED',
      })
      expect((await t.c.getSnapshot()).problems).toEqual({
        errors: 0,
        warnings: 0,
      })
      expect(t.current().state.execution.progress.running).toBe(0)
      await t.c.execution.pause(t.id)
      await Bun.sleep(Math.max(0, due - Date.now() + 30))
      expect(count).toBe(1)
      await t.c.execution.resume(t.id)
      await until(() => count === 2)
      await t.settled()
      expect(t.history()).toHaveLength(1)
      expect(t.history()[0]?.status).toBe('completed')
      const calls = await t.c.usage.listCalls({ scope: 'project' })
      expect(calls.items).toHaveLength(2)
      expect(calls.items[0]?.requestId).toBe(calls.items[1]?.requestId)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'loop ticket authorizes a single additional return from the saved branch',
  async () => {
    let calls = 0
    const t = await start(
      async () => {
        const next = ['inspect', 'inspect', 'draft'][calls++]
        return {
          ...reply,
          text: next
            ? JSON.stringify({ next, response: 'Assess' })
            : 'Complete',
        }
      },
      step
        .replace(
          '  - draft:',
          '  - inspect:\n      type: llm\n      output_format: text\n  - draft:',
        )
        .replace(
          'pass:',
          'run:\n  - inspect:\n      next: [inspect, draft]\n  - draft\npass:',
        ),
      'execution:\n  max_step_loops: 1\n',
    )
    try {
      await t.settled()
      expect(calls).toBe(2)
      const ticket = (await t.c.getSnapshot()).pendingTickets[0]
      if (!ticket) throw Error('Missing loop ticket')
      const id = (await t.c.tickets.getTicket(ticket.id)).openQuestions[0]
      if (!id) throw Error('Missing authorization question')
      const q = await t.c.tickets.getQuestion(id)
      const questions: SubmitAnswerRequest['questions'] = [
        {
          questionId: id,
          workId: q.context.workId,
          revision: q.context.revision,
        },
      ]
      await expect(
        t.c.tickets.submitAnswer({ questions, content: 'Maybe' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      await t.c.tickets.submitAnswer({
        questions,
        content: q.options?.[0] ?? '',
      })
      await t.settled()
      expect(calls).toBe(4)
      expect(t.history().map((i) => i.taskId)).toEqual([
        'inspect',
        'inspect',
        'inspect',
        'draft',
      ])
      expect(t.state.results.get(t.run.id).result.canApprove).toBe(true)
    } finally {
      await t.close()
    }
  },
  45000,
)

linux(
  'a direct Assistant reply wakes only the asking model task and supports follow-ups',
  async () => {
    const prompts: string[] = []
    const t = await start(async ({ prompt }) => {
      prompts.push(prompt)
      const { history, discussion } = JSON.parse(prompt)
      if (discussion)
        return { ...reply, text: JSON.stringify({ content: 'Active low.' }) }
      if (!history?.length)
        return {
          ...reply,
          text: 'Q3_TOOL {"tool":"ask","recipient":"Assistant","content":"What polarity?"}',
        }
      if (history.length === 1)
        return {
          ...reply,
          text:
            'Q3_TOOL ' +
            JSON.stringify({
              tool: 'ask',
              recipient: 'Assistant',
              ticketId: history[0].feedback.result.ticketId,
              content: 'Confirm polarity?',
            }),
        }
      return reply
    })
    try {
      await until(() => t.history()[0]?.status === 'completed')
      await t.settled()
      expect(prompts).toHaveLength(5)
      const { history } = JSON.parse(prompts[4] ?? '{}')
      expect(
        history.map(
          (x: { feedback: { result: unknown } }) => x.feedback.result,
        ),
      ).toMatchObject([
        { answer: 'Active low.', author: { type: 'assistant' } },
        { answer: 'Active low.', author: { type: 'assistant' } },
      ])
      const threads = t.state.tickets.all()
      expect(threads).toHaveLength(1)
      expect(threads[0]?.ticket.status).toBe('done')
      expect(threads[0]?.questions).toHaveLength(2)
      expect(t.history()).toHaveLength(1)
    } finally {
      await t.close()
    }
  },
  45000,
)

const dv = step
  .replace('outputs:', 'inputs: [report]\noutputs:')
  .replace('  report:', '  summary:')
  .replace('[report.md]', '[summary.md]')
  .replace('      write:', '      read: [report]\n      write:')
  .replace('- report: {from:', '- summary: {from:')
  .replace('artifact: report', 'artifact: summary')

for (const outbound of [false, true])
  linux(
    `shared supplied ticket evidence uses the reporter checkout (${outbound ? 'outbound' : 'inbound'})`,
    async () => {
      const selected = '# Selected RTL report\n'
      const excluded = 'Excluded report content'
      const validator = 'chip.chip'
      const reader = 'verify.verify'
      const reporter = outbound ? validator : reader
      const receiver = outbound ? reader : validator
      const prompts: string[] = []
      const reports: string[] = []
      const investigations: string[] = []
      const directAsk = `Q3_TOOL ${JSON.stringify({
        tool: 'ask',
        recipient: receiver,
        content: 'Can the dependent reader confirm the report?',
        blocking: true,
      })}`
      const validatorStep = step.replace(
        '      write:\n        - report: {from: response}',
        '      read: [report]',
      )
      const t = await setup(
        '/bin/true',
        '',
        validatorStep,
        dv,
        '',
        async ({ prompt }) => {
          const request = JSON.parse(prompt)
          prompts.push(prompt)
          if (request.kind === 'ticket' && request.step === receiver) {
            investigations.push(prompt)
            return {
              ...reply,
              text: JSON.stringify({
                content: 'The selected report is valid.',
              }),
            }
          }
          if (request.kind !== 'invocation')
            throw Error('Unexpected discussion for supplied evidence.')
          if (request.step !== reporter) return reply
          reports.push(prompt)
          if (outbound && reports.length === 1)
            return { ...reply, text: directAsk }
          const turn = reports.length - (outbound ? 1 : 0)
          if (turn > 3) throw Error('Unexpected reporter request.')
          if (turn === 3) return reply
          return {
            ...reply,
            text:
              'Q3_TOOL ' +
              JSON.stringify({
                tool: 'create_ticket',
                recipient: receiver,
                title: 'Inspect selected report',
                content: 'Confirm the selected report.',
                blocking: !outbound || turn === 1,
                artifacts: !outbound && turn === 1 ? ['private'] : ['report'],
              }),
          }
        },
      )
      try {
        const { c, git, root, state } = t
        const home = join(root, 'user')
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'config.yaml'),
          'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
        )
        mkdirSync(join(root, 'selected'))
        writeFileSync(join(root, 'selected', 'report.md'), selected)
        writeFileSync(join(root, 'selected', 'excluded.md'), excluded)
        writeFileSync(join(root, 'private.md'), 'Unshared report content')
        git('add', 'selected', 'private.md')
        git('commit', '-qm', 'Supply ticket evidence')
        const key = { ...flow, kind: 'flow' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: doc.content.replace(
            '\n---\n',
            '\nsources:\n  report: {paths: ["selected/*.md"], excludes: [selected/excluded.md]}\n  private: {paths: [private.md]}\n---\n',
          ),
        })
        const id = await t.start()
        const current = () => state.executions.get(id)
        await until(() => current().state.execution.status !== 'running')
        const validatorRun = current().runs.find(
          (run) => run.stepId === validator,
        )
        if (!validatorRun) throw Error('Missing validator run.')
        const result = await c.review.getResult({ stepRunId: validatorRun.id })
        expect(validatorRun.status).toBe('waiting')
        expect(result.canApprove).toBe(true)
        expect(current().state.steps[reader]?.currentRunId).toBeNull()
        if (!outbound) await c.review.approve(result.ref)

        await until(() => {
          const ticket = state.tickets.all()[0]?.ticket
          return (
            !!ticket && (ticket.status === 'resolved' || !!ticket.escalation)
          )
        })
        const [thread] = state.tickets.all()
        if (!thread) throw Error('Missing shared report ticket.')
        const ticket = await c.tickets.getTicket(thread.ticket.id)
        expect(ticket.status).toBe('resolved')
        expect(ticket.proposal).toBeUndefined()
        expect(thread.resolutions.at(-1)?.repair).toBeNull()
        expect(thread.questions).toHaveLength(1)
        expect(state.tickets.all()).toHaveLength(1)
        await until(() => current().state.execution.status !== 'running')
        const reportingRun = current().runs.find(
          (run) => run.stepId === reporter,
        )
        if (!reportingRun) throw Error('Missing report origin.')
        const [invocation] = state.tools.invocations(reportingRun.id)
        if (!invocation) throw Error('Missing report invocation.')
        expect(state.tools.invocations(reportingRun.id)).toHaveLength(1)
        expect(invocation.status).toBe('completed')
        expect(reportingRun.status).toBe('waiting')
        const revision = current().inputs?.[reportingRun.id]?.report
        if (!revision) throw Error('Missing recorded supplied fingerprint.')
        expect(ticket).toMatchObject({
          requester: { type: 'step', stepId: reporter },
          recipient: { type: 'step', stepId: receiver },
          blocking: !outbound,
          context: {
            stepRunId: reportingRun.id,
            workId: reportingRun.workId,
            revision: reportingRun.revision,
          },
          evidence: [
            {
              kind: 'step_ticket',
              id: invocation.id,
              revision: reportingRun.revision,
            },
            { kind: 'artifact', id: 'report', revision },
          ],
        })
        expect(investigations).toHaveLength(1)
        const investigation = investigations[0] ?? ''
        const request = JSON.parse(investigation)
        expect(request).toMatchObject({
          kind: 'ticket',
          work_id: reportingRun.workId,
          workspace: {
            worktree_id: reportingRun.workId,
            head_revision: reportingRun.revision,
            input_fingerprints: { report: revision },
          },
          access: { read: ['report'], write: [] },
          discussion: {
            investigation: {
              inputs: [
                {
                  artifactId: 'report',
                  revision,
                  path: 'selected/report.md',
                  content: selected,
                },
              ],
            },
          },
        })
        expect(request.access.tools).toEqual(
          outbound ? ['ask'] : ['ask', 'run_task'],
        )
        if (outbound)
          expect(request.assignment).not.toHaveProperty('available_tasks')
        else
          expect(request.assignment.available_tasks).toEqual([
            { invocation: 'draft', task_id: 'draft' },
          ])
        expect(investigation).not.toContain('excluded.md')
        expect(investigation).not.toContain(excluded)
        expect(investigation).not.toContain('Unshared report content')
        expect(reports).toHaveLength(outbound ? 4 : 3)
        if (outbound) {
          const recovered = JSON.parse(reports[2] ?? '{}')
          expect(recovered).toMatchObject({
            step: reporter,
            work_id: reportingRun.workId,
            assignment: {
              step_run_id: reportingRun.id,
              invocation_id: invocation.id,
            },
            history: [
              {
                text: directAsk,
                feedback: { error: 'Question would create a wait cycle.' },
              },
              {
                text: expect.stringContaining('"tool":"create_ticket"'),
                feedback: { error: 'Question would create a wait cycle.' },
              },
            ],
          })
          expect(current().state.steps[reader]?.currentRunId).toBeNull()
          expect(current().runs).toHaveLength(1)
        } else {
          expect(JSON.parse(reports[1] ?? '{}').history[0].feedback.error).toBe(
            'Evidence must be a recorded input shared with the receiving step.',
          )
          expect(reportingRun.workId).toBe(validatorRun.workId)
          expect(reportingRun.worktree).toBe(validatorRun.worktree)
          expect(reportingRun.id).not.toBe(validatorRun.id)
          expect(
            JSON.parse(reports[2] ?? '{}').history[1].feedback.result,
          ).toMatchObject({
            ticketId: ticket.id,
            answer: 'The selected report is valid.',
          })
          expect(current().runs).toHaveLength(2)
        }
        expect(prompts).toHaveLength(5)
        expect(readFileSync(join(root, 'selected/report.md'), 'utf8')).toBe(
          selected,
        )
      } finally {
        await t.close()
      }
    },
    45000,
  )

linux(
  'DV reports an input finding to its producer and resumes with the investigation in the same checkout',
  async () => {
    const prompts: string[] = []
    const t = await start(
      async ({ prompt }) => {
        prompts.push(prompt)
        if (prompts.length === 1) return reply
        if (prompts.length === 2 || prompts.length === 3)
          return {
            ...reply,
            text:
              'Q3_TOOL ' +
              JSON.stringify({
                tool: 'create_ticket',
                recipient: 'chip.chip',
                title: 'Report mismatch',
                content: 'Investigate missing reset polarity.',
                artifacts: prompts.length === 2 ? ['private'] : ['report'],
              }),
          }
        if (prompts.length === 4)
          return {
            ...reply,
            text: JSON.stringify({
              content: 'Which reset polarity?',
              question: { to: 'User', blocking: true },
            }),
          }
        if (prompts.length === 5)
          return {
            ...reply,
            text: JSON.stringify({
              content: 'The report contains only a heading.',
            }),
          }
        if (prompts.length === 6) return reply
        throw Error('Unexpected model request.')
      },
      step,
      '',
      dv,
    )
    try {
      await t.settled()
      await t.c.review.approve(t.state.results.get(t.run.id).result.ref)
      await until(() => !!t.state.tickets.all()[0]?.ticket.needsUserReply)
      const issue = t.state.tickets.all()[0]
      const clarification = issue?.questions[1]
      if (!issue || !clarification)
        throw Error('Missing investigation question')
      expect(issue.ticket.status).toBe('in-progress')
      expect(prompts).toHaveLength(4)
      await t.c.tickets.submitAnswer({
        content: 'Active low',
        questions: [
          {
            questionId: clarification.id,
            revision: clarification.context.revision,
            workId: clarification.context.workId,
          },
        ],
      })
      await until(
        () =>
          prompts.length >= 6 || !!t.state.tickets.all()[0]?.ticket.escalation,
      )
      await t.settled()
      const threads = t.state.tickets.all()
      expect(threads).toHaveLength(1)
      const ticket = threads[0]?.ticket
      const reporter = t.current().runs.find((r) => r.id !== t.run.id)
      if (!ticket || !reporter) throw Error('Missing step ticket')
      expect(ticket).toMatchObject({
        status: 'resolved',
        requester: { stepId: reporter.stepId },
        recipient: { stepId: t.run.stepId },
        context: {
          workId: reporter.workId,
          stepRunId: reporter.id,
          revision: reporter.revision,
        },
      })
      expect(ticket.context.workId).toBe(t.run.workId)
      expect(reporter.worktree).toBe(t.run.worktree)
      expect(reporter.id).not.toBe(t.run.id)
      expect(
        JSON.parse(prompts[2] ?? '{}').history[0].feedback.error,
      ).toContain('recorded input')
      const first = JSON.parse(prompts[3] ?? '{}')
      expect(first).toMatchObject({
        kind: 'ticket',
        step: t.run.stepId,
        work_id: reporter.workId,
        assignment: { ticket_id: ticket.id },
        access: { write: [] },
      })
      const resumed = JSON.parse(prompts[4] ?? '{}')
      expect(resumed.continuation.new_answers[0]).toMatchObject({
        question_id: clarification.id,
        content: 'Active low',
      })
      expect(JSON.parse(prompts[5] ?? '{}').kind).toBe('invocation')
      expect(prompts[5]).not.toContain('Active low')
      const investigation = first.discussion
      expect(investigation.actor).toBe(t.run.stepId)
      expect(investigation.investigation.inputs).toMatchObject([
        { artifactId: 'report', content: reply.text },
      ])
      expect(
        JSON.parse(prompts[5] ?? '{}').history[1].feedback.result,
      ).toMatchObject({
        ticketId: ticket.id,
        answer: 'The report contains only a heading.',
      })
      expect(threads[0]?.resolutions[0]?.repair).toBeNull()
      expect(t.state.tools.invocations(reporter.id)).toHaveLength(1)
      expect(t.current().runs).toHaveLength(2)
      expect(prompts).toHaveLength(6)
    } finally {
      await t.close()
    }
  },
  45000,
)

for (const scenario of [
  'manual',
  'auto',
  'unattended',
  'invalid',
  'unchanged',
  'stale',
] as const)
  linux(
    `DV requests a producer repair in its own checkout (${scenario})`,
    async () => {
      const mode =
        scenario === 'stale'
          ? 'manual'
          : scenario === 'invalid' || scenario === 'unchanged'
            ? 'auto'
            : scenario
      const recipient = 'chip.chip'
      const change = 'Add polarity.'
      const reason = 'Missing polarity'
      const finishDV = Promise.withResolvers<void>()
      const prompts: string[] = []
      const producerGates: string[] = []
      const t = await start(
        async ({ prompt }) => {
          const request = JSON.parse(prompt)
          if (
            mode !== 'manual' &&
            request.delegation?.stepId === recipient &&
            request.target?.kind === 'result'
          ) {
            producerGates.push(request.target.id)
            // Accept the original input locally; auto demonstrates user fallback.
            const decision =
              producerGates.length === 1 || mode === 'unattended'
                ? 'approve'
                : 'ask_user'
            return { ...reply, text: JSON.stringify({ decision }) }
          }
          prompts.push(prompt)
          const retry = scenario === 'unchanged' && prompts.length > 4
          switch (retry ? prompts.length - 2 : prompts.length) {
            case 1:
              return reply
            case 2:
              return {
                ...reply,
                text:
                  'Q3_TOOL ' +
                  JSON.stringify({
                    tool: 'create_ticket',
                    recipient,
                    title: 'Report mismatch',
                    content: 'Investigate missing reset polarity.',
                    artifacts: ['report'],
                  }),
              }
            case 3:
              return {
                ...reply,
                text: JSON.stringify({
                  tool: 'propose_repair',
                  artifact: scenario === 'invalid' ? 'summary' : 'report',
                  recipient,
                  reason,
                  change,
                }),
              }
            case 4:
              if (scenario === 'unchanged' && !retry)
                return { ...reply, text: 'Fixed' }
              return {
                ...reply,
                text: 'Q3_TOOL {"tool":"write","path":"report.md","content":"Active low."}',
              }
            case 5:
              return { ...reply, text: 'Fixed' }
            case 6:
              await finishDV.promise
              return reply
            default:
              throw Error('Unexpected model request')
          }
        },
        step.replace('gate: manual', `gate: ${mode}`),
        '',
        dv,
      )
      try {
        if (mode === 'manual') {
          await t.settled()
          await t.c.review.approve(t.state.results.get(t.run.id).result.ref)
        }
        const issue = () => t.state.tickets.all()[0]?.ticket
        await until(() => !!issue()?.proposal || !!issue()?.escalation)
        const ticket = issue()
        if (!ticket) throw Error('Missing DV ticket')
        const reporter = t.state.executions.run(ticket.context.stepRunId)
        const report = () =>
          readFileSync(join(reporter.worktree, 'report.md'), 'utf8')
        const prompt = (index: number) => JSON.parse(prompts[index] ?? '{}')
        expect(prompt(0)).toMatchObject({ kind: 'invocation', step: recipient })
        expect(prompt(1)).toMatchObject({
          kind: 'invocation',
          step: reporter.stepId,
          work_id: reporter.workId,
          assignment: { step_run_id: reporter.id },
        })
        expect(prompt(2)).toMatchObject({
          kind: 'ticket',
          step: recipient,
          work_id: reporter.workId,
          access: { write: [] },
          historical_findings: {
            items: [
              {
                step: recipient,
                step_run_id: t.run.id,
                invocation_id: prompt(0).assignment.invocation_id,
                response: reply.text,
              },
            ],
          },
        })
        expect(prompt(1)).not.toHaveProperty('historical_findings')
        expect(prompt(2).discussion.investigation.inputs).toMatchObject([
          { artifactId: 'report', content: reply.text },
        ])
        if (scenario === 'invalid') {
          expect(ticket.escalation).toBeTruthy()
          expect(ticket.proposal).toBeUndefined()
          expect(prompts).toHaveLength(3)
          expect(t.current().runs).toHaveLength(2)
          expect(report()).toBe(reply.text)
          return
        }
        expect(ticket.proposal).toMatchObject({
          artifactId: 'report',
          recipient,
          reason,
          change,
          mode,
          revision: ticket.evidence.find(
            (ref) => ref.kind === 'artifact' && ref.id === 'report',
          )?.revision,
        })
        if (mode === 'manual') {
          await until(
            () => t.state.executions.run(reporter.id).status === 'waiting',
          )
          const preview = await t.c.review.previewRepair(ticket.id)
          expect(preview).toMatchObject({
            source: 'invocation',
            result: { stepRunId: reporter.id },
          })
          expect(issue()?.proposal?.runId).toBeUndefined()
          expect(prompts).toHaveLength(3)
          expect(report()).toBe(reply.text)
          if (scenario === 'stale') {
            writeFileSync(
              join(reporter.worktree, 'report.md'),
              'Edited after preview',
            )
            await expect(
              t.c.review.confirmRepair({ previewId: preview.id }),
            ).rejects.toThrow()
            expect(issue()?.proposal?.runId).toBeUndefined()
            expect(t.current().runs).toHaveLength(2)
            return
          }
          const repair = await t.c.review.confirmRepair({
            previewId: preview.id,
          })
          expect(issue()?.proposal?.runId).toBe(repair.stepRunId)
        }
        if (scenario === 'unchanged') {
          await until(() => !!issue()?.escalation)
          expect(issue()?.status).not.toBe('done')
          expect(issue()?.proposal?.runId).toBeDefined()
          expect(report()).toBe(reply.text)
          expect(prompts).toHaveLength(4)
          const id = issue()?.escalation?.questionId
          if (!id) throw Error('Missing escalation')
          const { context } = await t.c.tickets.getQuestion(id)
          await t.c.tickets.submitAnswer({
            questions: [
              {
                questionId: id,
                workId: context.workId,
                revision: context.revision,
              },
            ],
            content: 'Write the actual reset polarity in the report.',
          })
          finishDV.resolve()
          await until(() => issue()?.status === 'done' || !!issue()?.escalation)
          expect(issue()?.escalation).toBeNull()
          expect(issue()?.status).toBe('done')
          expect(
            t.state.tickets
              .all()[0]
              ?.resolutions.map((r) => r.verification?.outcome),
          ).toEqual(['failed', 'passed'])
          expect(report()).toBe('Active low.')
          return
        }
        await until(() => prompts.length >= 6 || !!issue()?.escalation)
        const repairId = issue()?.proposal?.runId
        if (!repairId) throw Error('Missing repair run')
        const repair = t.state.executions.run(repairId)
        expect(repair).toMatchObject({
          stepId: recipient,
          executionId: t.id,
          workId: reporter.workId,
          worktree: reporter.worktree,
        })
        expect(repair.workId).toBe(t.run.workId)
        expect(repair.id).not.toBe(t.run.id)
        const repaired = await t.c.review.getResult({ stepRunId: repairId })
        expect(await t.c.review.getChecks(repaired.ref)).toMatchObject([
          { status: 'passed' },
        ])
        for (const index of [3, 4])
          expect(prompt(index)).toMatchObject({
            kind: 'ticket',
            step: recipient,
            work_id: reporter.workId,
            assignment: { ticket_id: ticket.id, change },
            historical_findings: prompt(2).historical_findings,
          })
        expect(
          t.state.tools
            .invocations(repairId)
            .every(({ id }) => !t.state.models.get(id)?.completedFinding),
        ).toBe(true)
        expect(report()).toBe('Active low.')
        expect(prompt(5)).toMatchObject({
          kind: 'invocation',
          work_id: reporter.workId,
          assignment: {
            step_run_id: reporter.id,
            invocation_id: prompt(1).assignment.invocation_id,
          },
        })
        expect(prompt(5)).not.toHaveProperty('historical_findings')
        const answer = t.state.tickets.get(ticket.id).questions[0]?.answer
        expect(answer?.content).toBeTruthy()
        expect(prompt(5).history[0].feedback.result).toMatchObject({
          ticketId: ticket.id,
          answer: answer?.content,
        })
        expect(prompt(5).history[0]).not.toHaveProperty('text')
        const resolution = () => t.c.tickets.getResolution(ticket.id)
        expect(issue()?.status).toBe('resolved')
        expect((await resolution())?.verification?.outcome).toBe('pending')
        finishDV.resolve()
        await t.settled()
        expect((await resolution())?.verification?.outcome).toBe('passed')
        expect(issue()?.status).toBe('done')
        if (mode !== 'manual') await until(() => producerGates.length >= 2)
        expect(producerGates).toEqual(
          mode === 'manual' ? [] : [t.run.id, repairId],
        )
        const result = await t.c.review.getResult({ stepRunId: reporter.id })
        expect(result.approval).toBeNull()
        expect(result.canApprove).toBe(true)
        expect(t.state.tools.invocations(reporter.id)).toHaveLength(1)
        expect(t.current().runs).toHaveLength(3)
        expect(prompts).toHaveLength(6)
        const retained = t.current().workChains?.[reporter.workId]
        if (!retained) throw Error('Missing local handback work.')
        const start = retained.base
        const head = () => t.git('rev-parse', 'main').toString().trim()
        expect(head()).toBe(start)
        expect(existsSync(join(t.root, 'report.md'))).toBe(false)
        const first = retained.entries[0]
        if (!first) throw Error('Missing original STEP commit.')
        expect(first.ref.stepRunId).toBe(t.run.id)
        expect(reporter.revision).toBe(first.head)
        if (mode === 'manual')
          await expect(t.c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'BLOCKED',
            message:
              'Approve the repaired output before the verification result.',
          })
        if (mode === 'unattended')
          await until(() => !!t.state.results.get(repairId).result.approval)
        if (mode === 'auto')
          await until(() =>
            t
              .current()
              .activities.some(
                (a) => a.stepRunId === repairId && /-review-/.test(a.id),
              ),
          )
        const acceptedRepair =
          mode === 'unattended'
            ? t.state.results.get(repairId).result.approval
            : await t.c.review.approve(repaired.ref)
        const beforeGoal = t.current().workChains?.[reporter.workId]
        const repairEntry = beforeGoal?.entries.at(-1)
        if (!acceptedRepair || !repairEntry)
          throw Error('Missing exact local repair approval.')
        expect(repairEntry).toMatchObject({
          ref: repaired.ref,
          approval: acceptedRepair,
        })
        expect(head()).toBe(start)
        if (mode === 'manual') {
          const path = join(reporter.worktree, 'report.md')
          writeFileSync(path, 'draft after verification')
          await expect(t.c.review.approve(result.ref)).rejects.toMatchObject({
            code: 'CONFLICT',
          })
          expect(head()).toBe(start)
          expect(readFileSync(path, 'utf8')).toBe('draft after verification')
          writeFileSync(path, 'Active low.')
          const db = new Database(
            join(t.root, '.q3studio', 'state', 'project.sqlite'),
          )
          try {
            db.run(`CREATE TRIGGER hold_handback_publication
              BEFORE DELETE ON integration_intent
              WHEN json_extract(OLD.record, '$.work.phase') = 'publish'
              BEGIN SELECT RAISE(FAIL, 'interrupted handback publication'); END`)
            await expect(t.c.review.approve(result.ref)).rejects.toMatchObject({
              code: 'INTERNAL_ERROR',
            })
            expect(t.state.integration.pending()?.ref).toEqual(result.ref)
          } finally {
            db.run('DROP TRIGGER IF EXISTS hold_handback_publication')
            db.close()
          }
          const reopened = ProjectState.open(t.root)
          try {
            expect(recoverIntegration(t.root, reopened)).toBe(true)
            expect(reopened.integration.pending()).toBeNull()
          } finally {
            reopened.close()
          }
        } else await t.c.review.approve(result.ref)
        const reporterApproval = t.state.results.get(reporter.id).result
          .approval
        expect(reporterApproval?.result).toEqual(result.ref)
        const published = t.current().workChains?.[reporter.workId]
        expect(published).toMatchObject({
          published: true,
          steps: [recipient, recipient, reporter.stepId],
        })
        expect(published?.entries.map(({ ref }) => ref.stepRunId)).toEqual([
          t.run.id,
          repairId,
          reporter.id,
        ])
        expect(published?.entries.at(-1)).toMatchObject({
          parent: repairEntry.head,
          approval: reporterApproval,
        })
        const commits = published?.entries.map(({ head }) => head) ?? []
        for (const [i, commit] of commits.entries()) {
          const parent = commits[i - 1] ?? start
          expect(t.git('rev-parse', `${commit}^`).toString().trim()).toBe(
            parent,
          )
          expect(
            t.git('diff', '--name-only', parent, commit).toString().trim(),
          ).toBe(i < 2 ? 'report.md' : 'summary.md')
        }
        expect(commits).toHaveLength(3)
        expect(commits.at(-1)).toBe(head())
        expect(t.state.results.get(t.run.id).result.approval).toEqual(
          first.approval,
        )
        expect(t.git('show', 'main:report.md').toString()).toBe('Active low.')
        expect(t.state.executions.run(reporter.id).revision).toBe(first.head)
      } finally {
        finishDV.resolve()
        await t.close()
      }
    },
    45000,
  )

for (const mode of [
  'manual',
  'auto',
  'unattended',
  'limit',
  'edit',
  'commit',
  'commit with unrelated history',
  'commit across pause and resume',
  'explanation',
  'stale',
] as const)
  linux(
    `failed DV verification reopens the same ticket (${mode})`,
    async () => {
      const manual = mode === 'manual' || mode === 'stale'
      const differentTree = mode === 'commit with unrelated history'
      const pausedCommit = mode === 'commit across pause and resume'
      const priorCommit = mode === 'commit' || differentTree || pausedCommit
      const intervention = priorCommit || mode === 'edit'
      const gate = manual
        ? 'manual'
        : mode === 'limit' || intervention || mode === 'explanation'
          ? 'unattended'
          : mode
      const recipient = 'chip.chip'
      const requests: string[] = []
      const atLimit = mode === 'limit' || pausedCommit
      const control = 'control.control'
      const controlRelease = Promise.withResolvers<void>()
      const retryRelease = Promise.withResolvers<void>()
      const proposal = JSON.stringify({
        tool: 'propose_repair',
        artifact: 'report',
        recipient,
        reason: 'Mismatch',
        change: 'Fix polarity',
      })
      const write = (content: string) =>
        `Q3_TOOL ${JSON.stringify({ tool: 'write', path: 'report.md', content })}`
      const replies = [
        reply.text,
        'Q3_TOOL ' +
          JSON.stringify({
            tool: 'create_ticket',
            recipient,
            title: 'Mismatch',
            content: 'Check polarity',
            artifacts: ['report'],
          }),
        proposal,
        write('First'),
        'Fixed',
        '{"errors":["wrong"]}',
        mode === 'explanation' ? '{"content":"No change needed"}' : proposal,
        write('Second'),
        'Fixed',
        ...(mode === 'auto'
          ? ['{"errors":["still wrong"]}', proposal, write('Third'), 'Fixed']
          : []),
        '{"errors":[]}',
      ]
      const t = await start(
        async ({ prompt }) => {
          const request = JSON.parse(prompt)
          if (atLimit && request.step === control) {
            await controlRelease.promise
            return { ...reply, text: 'Independent task completed.' }
          }
          if (
            request.target?.kind === 'result' &&
            request.delegation?.stepId === recipient
          )
            return {
              ...reply,
              text: JSON.stringify({
                decision: requests.length === 1 ? 'approve' : 'ask_user',
              }),
            }
          const text = replies[requests.length]
          requests.push(prompt)
          if (atLimit && requests.length === 7) await retryRelease.promise
          if (!text) throw Error('Unexpected model request')
          return { ...reply, text }
        },
        step.replace('gate: manual', `gate: ${gate}`),
        '',
        dv.replace(
          'kind: exists\n    artifact: summary',
          'kind: json\n    artifact: summary\n    select: $.errors\n    measure: length\n    operator: eq\n    value: 0',
        ),
        mode === 'limit' || intervention
          ? 'tickets:\n  max_repair_rounds: 1\n'
          : '',
        differentTree ? 'different tree' : priorCommit,
        atLimit
          ? async ({ c }) => {
              const header =
                '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Independent work\n'
              await c.workflow.createDefinition({
                key: { ...flow, kind: 'step', id: 'control' },
                content: step.replaceAll('report', 'control'),
              })
              await c.workflow.createDefinition({
                key: { ...flow, kind: 'stage', id: 'control' },
                content: `${header}steps: [control]
---
<!-- SYSTEM PROMPT -->
Run the independent check.
<!-- /SYSTEM PROMPT -->
`,
              })
              const key = { ...flow, kind: 'flow' } as const
              const doc = await c.workflow.getDefinition(key)
              await c.workflow.saveDefinition({
                key,
                revision: doc.revision,
                content: doc.content.replace('\n---\n', '\n  - control\n---\n'),
              })
            }
          : undefined,
      )
      try {
        if (manual) {
          await t.settled()
          await t.c.review.approve(t.state.results.get(t.run.id).result.ref)
        }
        const thread = () => t.state.tickets.all()[0]
        if (manual)
          for (const round of [0, 1]) {
            await until(() => {
              const ticket = thread()?.ticket
              return (
                !!ticket?.escalation ||
                (!!ticket?.proposal &&
                  !ticket.proposal.runId &&
                  ticket.repairRounds === round &&
                  t.current().state.execution.status === 'waiting')
              )
            })
            const ticket = thread()?.ticket
            if (!ticket) throw Error('No ticket')
            expect(ticket.escalation).toBeNull()
            expect(requests).toHaveLength(round === 0 ? 3 : 7)
            if (round === 1) {
              expect(thread()?.resolutions[0]?.verification?.outcome).toBe(
                'failed',
              )
              const prompt = JSON.parse(requests[6] ?? '{}')
              expect(prompt.discussion.investigation.inputs).toMatchObject([
                { content: 'First' },
              ])
              expect(prompt.failed_checks.length).toBeGreaterThan(0)
            }
            const preview = await t.c.review.previewRepair(ticket.id)
            if (mode === 'stale' && round === 1) {
              const source = t.state.executions.run(preview.result.stepRunId)
              writeFileSync(join(source.worktree, 'report.md'), 'Changed again')
              await expect(
                t.c.review.confirmRepair({ previewId: preview.id }),
              ).rejects.toThrow()
              expect(thread()?.resolutions).toHaveLength(1)
              return
            }
            const result = await t.c.review.confirmRepair({
              previewId: preview.id,
            })
            expect(t.state.executions.run(result.stepRunId).workId).toBe(
              ticket.context.workId,
            )
          }
        await until(
          () =>
            thread()?.ticket.status === 'done' || !!thread()?.ticket.escalation,
        )
        expect(t.state.tickets.all()).toHaveLength(1)
        if (mode === 'explanation') {
          expect(thread()?.ticket.escalation?.reason).toContain(
            'no further repair',
          )
          expect(thread()?.ticket.needsUserReply).toBe(true)
          return
        }
        if (mode === 'auto') {
          const retry = JSON.parse(requests[10] ?? '{}')
          expect(retry.discussion.investigation.inputs).toMatchObject([
            { content: 'Second' },
          ])
          expect(retry.assignment.step_run_id).toBe(
            thread()?.resolutions[1]?.verification?.context.stepRunId,
          )
        }
        if (mode === 'limit' || intervention) {
          expect(thread()?.ticket).toMatchObject({
            repairRounds: 1,
            needsUserReply: true,
          })
          expect(thread()?.ticket.escalation?.reason).toContain('Repair limit')
          expect(requests).toHaveLength(6)
          const escalation = thread()?.ticket.escalation
          if (!escalation) throw Error('Missing escalation')
          expect(escalation.actions).toEqual(['extend', 'verify'])
          const question = await t.c.tickets.getQuestion(escalation.questionId)
          const { workId, revision, stepRunId } = question.context
          const checkout = t.state.executions.run(stepRunId).worktree
          async function checkHeldLimit() {
            const original = thread()
            if (!original) throw Error('Missing rejected repair history.')
            const {
              id: ticketId,
              discussionTurns,
              repairRounds,
            } = original.ticket
            const counts = { discussionTurns, repairRounds }
            const checkoutHead = () =>
              t.git('-C', checkout, 'rev-parse', 'HEAD').toString().trim()
            const beforeHead = checkoutHead()
            const controlRun = t
              .current()
              .runs.find((run) => run.stepId === control)
            if (!controlRun) throw Error('Missing independent work.')
            expect(controlRun.workId).not.toBe(workId)
            expect(controlRun.status).toBe('running')
            controlRelease.resolve()
            await until(
              () => t.state.executions.run(controlRun.id).status === 'waiting',
            )
            expect(requests).toHaveLength(6)
            const publicTicket = () => t.observer.tickets.getTicket(ticketId)
            const before = await publicTicket()
            expect(before).toMatchObject({
              ...counts,
              status: 're-open',
              queuedAt: expect.any(String),
              escalation: { questionId: question.id },
            })
            expect(question).toMatchObject({
              status: 'open',
              recipient: { type: 'user' },
            })
            const resolution = await t.observer.tickets.getResolution(ticketId)
            expect(resolution?.reopenReason).toBe('Comparison failed.')
            const messages = () => t.observer.tickets.listMessages({ ticketId })
            const originalMessages = await messages()
            await t.c.execution.pause(t.id)
            expect(
              (await t.observer.execution.getState(t.id)).execution.status,
            ).toBe('paused')
            await t.c.execution.resume(t.id)
            expect(await publicTicket()).toMatchObject({
              ...counts,
              context: before.context,
              status: 're-open',
              escalation: before.escalation,
            })
            expect(await t.observer.tickets.getQuestion(question.id)).toEqual(
              question,
            )
            expect(await t.observer.tickets.getResolution(ticketId)).toEqual(
              resolution,
            )
            expect(await messages()).toEqual(originalMessages)
            expect(
              (await t.observer.execution.getStepRun(stepRunId)).worktree,
            ).toBe(checkout)
            expect(checkoutHead()).toBe(beforeHead)
            expect(requests).toHaveLength(6)
            return {
              counts,
              before,
              resolution,
              messages,
              originalMessages,
              checkoutHead,
              ticketId,
              publicTicket,
            }
          }
          const held = atLimit ? await checkHeldLimit() : undefined
          const commit = priorCommit
            ? t
                .git(
                  '-C',
                  checkout,
                  'rev-parse',
                  differentTree ? 'HEAD~2' : 'HEAD^',
                )
                .toString()
                .trim()
            : undefined
          const request: SubmitAnswerRequest = {
            questions: [{ questionId: question.id, workId, revision }],
            content: 'Recheck polarity',
            intervention: intervention
              ? { kind: 'verify', ...(commit ? { commit } : {}) }
              : { kind: 'extend', attempts: 1 },
          }
          if (intervention) {
            await expect(t.c.tickets.submitAnswer(request)).rejects.toThrow()
            expect(thread()?.ticket.escalation?.questionId).toBe(question.id)
            const path = join(
              t.state.executions.run(stepRunId).worktree,
              'report.md',
            )
            expect(readFileSync(path, 'utf8')).toBe('First')
            if (commit) {
              // Revert only the two generated fixture files before switching.
              t.git('-C', checkout, 'restore', 'report.md')
              unlinkSync(join(checkout, 'summary.md'))
            } else writeFileSync(path, 'Manually fixed')
            replies.splice(6, 3)
          }
          const answer = await t.c.tickets.submitAnswer(request)
          expect(answer.intervention).toEqual(request.intervention)
          await expect(t.c.tickets.submitAnswer(request)).rejects.toThrow()
          if (held) {
            await until(() => requests.length === 7)
            const {
              counts,
              before,
              resolution,
              messages,
              originalMessages,
              checkoutHead,
              ticketId,
              publicTicket,
            } = held
            const handling = await publicTicket()
            expect(handling).toMatchObject({
              ...counts,
              context: before.context,
              recipient: before.recipient,
            })
            if (commit) expect(checkoutHead()).toBe(commit)
            if (!intervention) {
              expect(handling.status).toBe('in-progress')
              expect(await t.observer.tickets.getResolution(ticketId)).toEqual(
                resolution,
              )
              expect(JSON.parse(requests[6] ?? '{}')).toMatchObject({
                step: recipient,
                work_id: workId,
                assignment: { ticket_id: ticketId },
              })
            }
            const savedMessages = (await messages()).items
            for (const { answers, ...message } of originalMessages.items) {
              const current = savedMessages.find(({ id }) => id === message.id)
              expect(current).toMatchObject(message)
              expect(current?.answers.slice(0, answers.length)).toEqual(answers)
              if (message.id === question.messageId)
                expect(current?.answers).toEqual([answer])
            }
            retryRelease.resolve()
          }
          await until(
            () =>
              thread()?.ticket.status === 'done' ||
              !!thread()?.ticket.escalation,
          )
          if (intervention) {
            if (commit) {
              expect(
                t.git('-C', checkout, 'rev-parse', 'HEAD').toString().trim(),
              ).toBe(commit)
              expect(readFileSync(join(checkout, 'report.md'), 'utf8')).toBe(
                'Earlier reviewed version',
              )
            }
            expect(requests).toHaveLength(7)
            expect(JSON.parse(requests[6] ?? '{}').kind).toBe('invocation')
          } else
            expect(JSON.parse(requests[6] ?? '{}').user_guidance).toMatchObject(
              [{ content: 'Recheck polarity' }],
            )
        }
        expect(thread()?.ticket).toMatchObject({
          status: 'done',
          repairRounds: mode === 'auto' ? 3 : 2,
        })
        expect(
          thread()?.resolutions.map((r) => r.verification?.outcome),
        ).toEqual(
          mode === 'auto'
            ? ['failed', 'failed', 'passed']
            : ['failed', 'passed'],
        )
        if (manual || intervention) {
          const ticket = thread()?.ticket
          const passed = thread()?.resolutions.at(-1)?.verification
          const successfulRepair = ticket?.proposal?.runId
          if (!ticket || !passed || !successfulRepair)
            throw Error('Missing successful retry lineage.')
          const work = t.current().workChains?.[ticket.context.workId]
          if (!work) throw Error('Missing retry work.')
          const originalRunId = JSON.parse(requests[0] ?? '{}').assignment
            ?.step_run_id
          const producer = t
            .current()
            .runs.find(
              ({ id, stepId }) => id === originalRunId && stepId === recipient,
            )
          if (!producer) throw Error('Missing original producer assignment.')
          expect(work.entries).toHaveLength(1)
          const goal = t.state.results.get(passed.context.stepRunId).result.ref
          const verifier = t.state.executions.run(goal.stepRunId)
          const repairResult = t.state.results.get(successfulRepair).result.ref
          await expect(t.c.review.approve(goal)).rejects.toMatchObject({
            code: 'BLOCKED',
          })
          if (intervention)
            await until(() =>
              t
                .current()
                .activities.some(
                  (a) =>
                    a.stepRunId === successfulRepair && /-review-/.test(a.id),
                ),
            )
          if (priorCommit) {
            const selected = verifier.revision
            const head = () =>
              t
                .git('-C', verifier.worktree, 'rev-parse', 'HEAD')
                .toString()
                .trim()
            expect(head()).toBe(selected)
            expect(selected).not.toBe(work.head)
            if (pausedCommit) {
              expect(work.entries[0]?.ref.stepRunId).toBe(producer.id)
              expect(t.state.executions.run(successfulRepair)).toMatchObject({
                stepId: recipient,
                workId: ticket.context.workId,
                worktree: verifier.worktree,
                revision: selected,
              })
              expect(verifier).toMatchObject({
                stepId: 'verify.verify',
                workId: ticket.context.workId,
                revision: selected,
              })
            }
            if (differentTree) {
              await expect(
                t.c.review.approve(repairResult),
              ).rejects.toMatchObject({
                code: 'CONFLICT',
                message: expect.stringContaining(
                  'Selected commit changes unapproved path: keep.txt. Keep this work unpublished',
                ),
              })
              expect(head()).toBe(selected)
              expect(t.git('rev-parse', 'main').toString().trim()).toBe(
                work.base,
              )
              expect(t.state.integration.pending()).toBeNull()
              expect(t.current().workChains?.[ticket.context.workId]).toEqual(
                work,
              )
              expect(
                t.state.results.get(successfulRepair).result,
              ).toMatchObject({
                ref: repairResult,
                approval: null,
              })
              expect(thread()?.resolutions.at(-1)?.verification).toEqual(passed)
              expect(
                readFileSync(join(verifier.worktree, 'report.md'), 'utf8'),
              ).toBe('Earlier reviewed version')
              expect(readFileSync(join(t.root, 'keep.txt'), 'utf8')).toBe(
                'new baseline',
              )
              return
            }
          }
          if (priorCommit && !pausedCommit) {
            const selected = verifier.revision
            const head = () =>
              t
                .git('-C', verifier.worktree, 'rev-parse', 'HEAD')
                .toString()
                .trim()
            const draft = join(verifier.worktree, 'unrelated-draft.txt')
            writeFileSync(draft, 'keep this draft')
            await expect(
              t.c.review.approve(repairResult),
            ).rejects.toMatchObject({
              code: 'CONFLICT',
              message: expect.stringContaining(
                'Preserve unrelated checkout changes',
              ),
            })
            expect(head()).toBe(selected)
            expect(readFileSync(draft, 'utf8')).toBe('keep this draft')
            expect(t.state.integration.pending()).toBeNull()
            unlinkSync(draft)
            const db = new Database(
              join(t.root, '.q3studio', 'state', 'project.sqlite'),
            )
            try {
              db.run(`CREATE TRIGGER hold_selected_acceptance
                BEFORE DELETE ON integration_intent
                WHEN json_extract(OLD.record, '$.work.phase') = 'accept'
                BEGIN SELECT RAISE(FAIL, 'interrupted selected repair'); END`)
              await expect(
                t.c.review.approve(repairResult),
              ).rejects.toMatchObject({
                code: 'INTERNAL_ERROR',
              })
              expect(t.state.integration.pending()?.ref).toEqual(repairResult)
              expect(head()).not.toBe(selected)
            } finally {
              db.run('DROP TRIGGER IF EXISTS hold_selected_acceptance')
              db.close()
            }
            const reopened = ProjectState.open(t.root)
            try {
              const proof = join(verifier.worktree, 'summary.md')
              const bytes = readFileSync(proof)
              writeFileSync(proof, 'draft after repair checkpoint')
              expect(recoverIntegration(t.root, reopened)).toBe(false)
              expect(reopened.integration.pending()?.ref).toEqual(repairResult)
              expect(readFileSync(proof, 'utf8')).toBe(
                'draft after repair checkpoint',
              )
              writeFileSync(proof, bytes)
              expect(recoverIntegration(t.root, reopened)).toBe(true)
              expect(reopened.integration.pending()).toBeNull()
            } finally {
              reopened.close()
            }
          } else await t.c.review.approve(repairResult)
          expect(t.git('rev-parse', 'main').toString().trim()).toBe(work.base)
          await t.c.review.approve(goal)
          const published = t.current().workChains?.[ticket.context.workId]
          expect(published?.published).toBe(true)
          expect(published?.entries.map(({ ref }) => ref.stepRunId)).toEqual([
            producer.id,
            successfulRepair,
            goal.stepRunId,
          ])
          if (mode === 'commit' || pausedCommit) {
            const repair = published?.entries[1]
            if (!repair) throw Error('Missing selected repair commit.')
            expect(repair.parent).toBe(work.head)
            expect(
              t
                .git('diff', '--name-only', work.head, repair.head)
                .toString()
                .trim(),
            ).toBe('report.md')
            expect(t.state.executions.run(successfulRepair).revision).toBe(
              verifier.revision,
            )
            expect(
              t.state.executions.run(ticket.context.stepRunId).revision,
            ).toBe(ticket.context.revision)
          }
          expect(t.git('show', 'main:report.md').toString()).toBe(
            priorCommit
              ? 'Earlier reviewed version'
              : mode === 'edit'
                ? 'Manually fixed'
                : 'Second',
          )
          if (pausedCommit) {
            if (!published) throw Error('Missing published selected lineage.')
            expect(t.git('rev-parse', 'main').toString().trim()).toBe(
              published.head,
            )
            expect(
              published.entries.map(({ ref }) => {
                const { id, stepId, workId } = t.state.executions.run(
                  ref.stepRunId,
                )
                return { id, stepId, workId }
              }),
            ).toEqual([
              { id: producer.id, stepId: recipient, workId: producer.workId },
              {
                id: successfulRepair,
                stepId: recipient,
                workId: ticket.context.workId,
              },
              {
                id: goal.stepRunId,
                stepId: 'verify.verify',
                workId: ticket.context.workId,
              },
            ])
          }
          expect(t.state.executions.run(verifier.id).revision).toBe(
            verifier.revision,
          )
        }
      } finally {
        controlRelease.resolve()
        retryRelease.resolve()
        await t.close()
      }
    },
    45000,
  )

linux.each(['unattended', 'manual'] as const)(
  'a report to an earlier supplied-artifact modifier requires intervention without publishing (%s)',
  async (gate) => {
    const recipient = 'chip.chip'
    const middle = 'middle.middle'
    const reporter = 'verify.verify'
    const toolStep = (task: string) => `---
schema_version: 1
version: "1.0.0"
description: Prepare the shared artifact
${task}
---
`
    const original = toolStep(`gate: ${gate}
outputs:
  report: {paths: [report.md]}
tasks:
  - write:
      type: tool
      tool: lint
      with: {role: first}
      write: [report]`)
    const t = await setup(
      `/bin/sh -c 'if test "$1" = first; then echo first > shared.txt; echo report > report.md; else echo second > shared.txt; fi' sh {role}`,
      '    cwd: .\n',
      original,
      dv,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (request.delegation)
          return {
            ...reply,
            text:
              request.target?.kind === 'result'
                ? '{"decision":"approve"}'
                : '{"decision":"ask_user"}',
          }
        if (request.kind === 'ticket')
          return {
            ...reply,
            text: JSON.stringify({
              tool: 'propose_repair',
              recipient,
              artifact: 'shared',
              reason: 'Review the first modification',
              change:
                'Correct the value before applying the second modification',
            }),
          }
        return {
          ...reply,
          text: `Q3_TOOL ${JSON.stringify({
            tool: 'create_ticket',
            recipient,
            title: 'Review shared input',
            content: 'The shared artifact needs an upstream correction.',
            artifacts: ['shared'],
          })}`,
        }
      },
    )
    try {
      const { root, git, c, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm:\n  model: team/vendor/model\n  connections:\n    team:\n      provider: openai\n      models:\n        vendor/model: {}\n',
      )
      const save = async (
        key: Parameters<typeof c.workflow.saveDefinition>[0]['key'],
        content: string,
      ) => {
        const previous = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: previous.revision,
          content,
        })
      }
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'middle' },
        content: toolStep(`gate: manual
inputs: [report]
tasks:
  - write: {type: tool, tool: lint, with: {role: second}, read: [report]}`),
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'middle' },
        content: toolStep('steps: [middle]'),
      })
      await save(
        { ...flow, kind: 'flow' },
        toolStep(`stages: [chip, middle, verify]
sources:
  shared: {paths: [shared.txt], writable: true}`),
      )
      await save(
        { ...flow, kind: 'step' },
        original
          .replace('outputs:', 'modifies: [shared]\noutputs:')
          .replace('write: [report]', 'write: [report, shared]'),
      )
      await save(
        { ...flow, kind: 'step', id: 'middle' },
        toolStep(`gate: manual
inputs: [report]
modifies: [shared]
tasks:
  - write: {type: tool, tool: lint, with: {role: second}, read: [report], write: [shared]}`),
      )
      await save(
        { ...flow, kind: 'step', id: 'verify' },
        dv.replaceAll('[report]', '[shared]'),
      )
      writeFileSync(join(root, 'shared.txt'), 'base\n')
      git('add', 'shared.txt')
      git('commit', '-qm', 'fix(flow): seed shared artifact')
      await t.trust()
      const id = await t.start()
      const current = () => state.executions.get(id)
      const run = (stepId: string) =>
        current().runs.find((item) => item.stepId === stepId)
      if (gate === 'manual') {
        await until(() => run(recipient)?.status === 'waiting')
        const first = run(recipient)
        if (!first) throw Error('Missing first modifier.')
        await c.review.approve(state.results.get(first.id).result.ref)
      }
      await until(() => run(middle)?.status === 'waiting')
      const intermediate = run(middle)
      if (!intermediate) throw Error('Missing intermediate step.')
      await c.review.approve(state.results.get(intermediate.id).result.ref)
      const issue = () => state.tickets.all()[0]?.ticket
      await until(() => !!issue()?.escalation)
      const ticket = issue()
      const reader = run(reporter)
      if (!ticket?.escalation || !reader)
        throw Error('Missing exact intervention context.')
      expect(reader.workId).toBe(intermediate.workId)
      expect(ticket.context).toEqual({
        stepRunId: reader.id,
        workId: reader.workId,
        revision: reader.revision,
      })
      const evidence = {
        kind: 'artifact',
        id: 'shared',
        revision: current().inputs?.[reader.id]?.shared,
      }
      expect(evidence.revision).toBeTruthy()
      expect(ticket.evidence).toContainEqual(evidence)
      expect(ticket.proposal).toBeUndefined()
      const question = await c.tickets.getQuestion(ticket.escalation.questionId)
      expect(question).toMatchObject({
        status: 'open',
        blocking: true,
        context: ticket.context,
        content: expect.stringContaining('rerun the affected steps'),
      })
      expect(question.evidence).toContainEqual(evidence)
      const chain = current().workChains?.[reader.workId]
      const first = run(recipient)
      if (!chain || !first) throw Error('Missing accepted work.')
      expect(chain.steps).toEqual([recipient, middle, reporter])
      expect(chain.entries.map(({ ref }) => ref.stepRunId)).toEqual([
        first.id,
        intermediate.id,
      ])
      expect(current().repairs).toBeUndefined()
      expect(chain.published).not.toBe(true)
      expect(chain.base).toBe(git('rev-parse', 'main').toString().trim())
      expect(git('show', 'main:shared.txt').toString()).toBe('base\n')
      expect(
        git('-C', reader.worktree, 'rev-parse', 'HEAD').toString().trim(),
      ).toBe(reader.revision)
      expect(readFileSync(join(reader.worktree, 'shared.txt'), 'utf8')).toBe(
        'second\n',
      )
    } finally {
      await t.close()
    }
  },
  45000,
)

linux.each([
  'both verified',
  'Lint hands over before RTL takes DV work',
  'public discussion routing and authorized answer',
  'DV first',
  'Lint first',
  'merge now with competing verifier held',
  'merge now with target draft',
  'merge now dispatches a new dependent after publication',
  'Lint continuation',
  'independent progress',
  'narrowed STEP session during repair',
] as const)(
  'Lint can start its own RTL repair while DV verifies the earlier handback (%s)',
  async (firstReview) => {
    const lintFirst = firstReview === 'Lint first'
    const lintHandoff =
      firstReview === 'Lint hands over before RTL takes DV work'
    const discussionRouting =
      firstReview === 'public discussion routing and authorized answer'
    const discussionPrompts: string[] = []
    const routingMessages = [
      'RTL, inspect the assigned DV work.',
      'RTL, inspect the alternate Lint work.',
      'DV, ask the user for a reset decision.',
    ]
    const questionContent = 'Should DV expect active-low reset?'
    const answerContent = 'Yes, expect active-low reset.'
    const userRequest = `Assistant, answer the DV question: ${answerContent}`
    let answerQuestionId: string | undefined
    const continuation = firstReview === 'Lint continuation'
    const independent = firstReview === 'independent progress'
    const nested = firstReview === 'narrowed STEP session during repair'
    const draft = firstReview === 'merge now with target draft'
    const postPublication =
      firstReview === 'merge now dispatches a new dependent after publication'
    const mergeNow =
      draft ||
      postPublication ||
      firstReview === 'merge now with competing verifier held'
    const comparesPending = lintFirst || firstReview === 'DV first' || mergeNow
    const rtl = 'chip.chip'
    const lanes = ['dv', 'lint'] as const
    const initial = reply.text
    const open = {
      dv: Promise.withResolvers<void>(),
      lint: Promise.withResolvers<void>(),
    }
    const reportDV = Promise.withResolvers<void>()
    const reportLint = Promise.withResolvers<void>()
    const control = 'control.control'
    const consumer = 'consume.consume'
    const consume = Promise.withResolvers<void>()
    const consumerCalls: { prompt: string; head: string }[] = []
    const controlBarriers = {
      prepare: Promise.withResolvers<void>(),
      inspect: Promise.withResolvers<void>(),
    }
    const controlTurns = new Map<
      string,
      {
        executionId: string
        runId: string
        workId: string
        invocationId: string
      }
    >()
    const finish = {
      dv: Promise.withResolvers<void>(),
      lint: Promise.withResolvers<void>(),
    }
    const initialHeads = new Map<string, string>()
    const reporterCalls = new Map<string, number>()
    const rtlCalls = new Map<string, number>()
    const work = new Map<string, (typeof lanes)[number]>()
    const turns: string[] = []
    const sessions = new Map<string, Set<string>>()
    const rtlPrompts: string[] = []
    let rtlActive = 0
    let rtlPeak = 0
    const checked = new Map<
      string,
      {
        workId: string
        runId: string
        head: string
        input: string
        bytes: string
      }
    >()
    const bytesFor = (lane: string) => `Repair for ${lane}.\n`
    const clarify = 'Which Lint finding should RTL investigate?'
    const direction = 'Investigate the selected Lint report.'
    const approveCheck = 'Should RTL use the completed read-only check?'
    const proceed = 'Use the check already completed in this checkout.'
    const selectedInput = 'scope-marker nested lint evidence'
    const scopedLintPath = 'scoped-lint-input.txt'
    const derived = 'Coordinator finding from repaired Lint bytes'
    const requestTool = (call: object) => `Q3_TOOL ${JSON.stringify(call)}`
    const nestedActions = [
      requestTool({ tool: 'list' }),
      requestTool({ tool: 'search', query: 'scope-marker' }),
      requestTool({ tool: 'read', path: 'report.md' }),
      'Finished the scoped Lint check.',
    ]
    let targetHead: () => string
    const assistantAgent = replyingAgent(async ({ prompt }) => {
      const request = JSON.parse(prompt)
      if (!discussionRouting || request.user !== userRequest)
        throw Error('Unexpected Assistant request.')
      if (request.observations.length)
        return { ...reply, text: 'The answer was recorded.' }
      if (!answerQuestionId) throw Error('Missing DV question to answer.')
      return {
        ...reply,
        text: q3('q3_answer_question', {
          questionId: answerQuestionId,
          content: answerContent,
        }),
      }
    })
    const runtime = spyOn(agentModule, 'agentRuntime').mockImplementation(
      () => ({ ...assistantAgent, close: async () => {} }),
    )
    const t = await setup(
      '/bin/true',
      `    cwd: .
${continuation ? '  inspect:\n    cwd: .\n    cmd: /bin/cat report.md\n' : ''}execution:
  max_parallel_worktrees: ${independent ? 4 : 3}
`,
      continuation
        ? step.replace(
            '\npass:',
            '\n  - inspect: {type: tool, tool: inspect, read: [report]}\npass:',
          )
        : step,
      false,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (postPublication && request.step === consumer) {
          consumerCalls.push({ prompt, head: targetHead() })
          if (consumerCalls.length === 1) {
            await consume.promise
            return {
              ...reply,
              text: requestTool({ tool: 'read', path: 'dv.txt' }),
            }
          }
          if (consumerCalls.length !== 2)
            throw Error('Unexpected post-publication consumer turn.')
          return { ...reply, text: 'Accepted published DV proof.\n' }
        }
        if (discussionRouting && request.discussion?.application)
          return {
            ...reply,
            text: JSON.stringify({
              content: 'DV recorded the convention.',
              application: { kind: 'information' },
            }),
          }
        if (discussionRouting && request.discussion?.messages?.length) {
          const trigger = request.discussion.messages.find(
            ({ id }: { id: string }) => id === request.discussion.replyTo,
          )
          if (routingMessages.includes(trigger?.content)) {
            discussionPrompts.push(prompt)
            return {
              ...reply,
              text: JSON.stringify(
                trigger.content === routingMessages[2]
                  ? {
                      content: questionContent,
                      question: { to: 'User', blocking: false },
                    }
                  : {
                      content: `Inspected ${request.discussion.context.workId}.`,
                    },
              ),
            }
          }
        }
        const identities = sessions.get(request.step) ?? new Set<string>()
        identities.add(request.step_session_id)
        sessions.set(request.step, identities)
        if (independent && request.step === control) {
          const task: unknown = request.assignment.task_id
          if (
            (task !== 'prepare' && task !== 'inspect' && task !== 'draft') ||
            controlTurns.has(task)
          )
            throw Error('Unexpected independent control turn.')
          controlTurns.set(task, {
            executionId: request.flow_execution_id,
            runId: request.assignment.step_run_id,
            workId: request.work_id,
            invocationId: request.assignment.invocation_id,
          })
          if (task !== 'draft') await controlBarriers[task].promise
          return { ...reply, text: `Control ${task}\n` }
        }
        if (request.step === rtl) {
          rtlPrompts.push(prompt)
          rtlPeak = Math.max(rtlPeak, ++rtlActive)
          try {
            if (request.kind === 'invocation')
              return request.assignment.task_id === 'inspect' && nested
                ? { ...reply, text: 'Ordinary Lint check.' }
                : reply
            const lane = work.get(request.work_id)
            if (!lane) throw Error('RTL received an unknown checkout.')
            const turn = (rtlCalls.get(lane) ?? 0) + 1
            rtlCalls.set(lane, turn)
            turns.push(`${lane}:${turn}`)
            const resumeLint = continuation && lane === 'lint'
            const narrowLint = nested && lane === 'lint'
            if (resumeLint && turn === 1)
              return {
                ...reply,
                text: JSON.stringify({
                  content: clarify,
                  question: { to: 'User', blocking: true },
                }),
              }
            if (turn === (resumeLint ? 2 : 1))
              return {
                ...reply,
                text: JSON.stringify({
                  tool: 'propose_repair',
                  artifact: 'report',
                  recipient: rtl,
                  reason: `Incorrect ${lane} input`,
                  change: `Repair the report for ${lane}.`,
                }),
              }
            if (turn === (resumeLint ? 3 : 2)) {
              if (lane === 'dv' && !lintHandoff) await reportDV.promise
              if (independent && lane === 'lint') await reportLint.promise
              return {
                ...reply,
                text:
                  'Q3_TOOL ' +
                  JSON.stringify({
                    tool: 'write',
                    path: 'report.md',
                    content: bytesFor(lane),
                  }),
              }
            }
            if (narrowLint && turn === 3)
              return {
                ...reply,
                text: requestTool({
                  tool: 'search',
                  query: `${derived}: ${bytesFor(lane).trim()}`,
                }),
              }
            if (narrowLint && turn === 4)
              return {
                ...reply,
                text: JSON.stringify({
                  tool: 'run_task',
                  invocation: 'inspect',
                }),
              }
            if (narrowLint && turn >= 5 && turn <= 8) {
              const text = nestedActions[turn - 5]
              if (text === undefined) throw Error('Missing scoped action.')
              return { ...reply, text }
            }
            if (narrowLint && turn === 9)
              return { ...reply, text: `Fixed for ${lane}.` }
            if (resumeLint && turn === 4)
              return {
                ...reply,
                text: JSON.stringify({
                  tool: 'run_task',
                  invocation: 'inspect',
                }),
              }
            if (resumeLint && turn === 5)
              return {
                ...reply,
                text: `Q3_TOOL ${JSON.stringify({
                  tool: 'ask',
                  recipient: 'User',
                  content: approveCheck,
                })}`,
              }
            if (resumeLint && turn === 6)
              return { ...reply, text: 'Q3_TOOL {"tool":"list"}' }
            if (!narrowLint && turn === (resumeLint ? 7 : 3))
              return { ...reply, text: `Fixed for ${lane}.` }
            throw Error('Unexpected RTL repair turn.')
          } finally {
            rtlActive--
          }
        }
        const lane = lanes.find((id) => request.step === `${id}.${id}`)
        if (!lane) throw Error('Unexpected reporter.')
        const turn = (reporterCalls.get(lane) ?? 0) + 1
        reporterCalls.set(lane, turn)
        if (turn === 1) {
          work.set(request.work_id, lane)
          initialHeads.set(lane, targetHead())
          await open[lane].promise
          return {
            ...reply,
            text:
              'Q3_TOOL ' +
              JSON.stringify({
                tool: 'create_ticket',
                recipient: rtl,
                title: `${lane} input mismatch`,
                content: 'Investigate the report in this checkout.',
                artifacts: ['report'],
              }),
          }
        }
        if (turn === 2) {
          expect(request.assignment.inputs).toEqual([
            { artifact_id: 'report', files: [{ path: 'report.md' }] },
          ])
          return {
            ...reply,
            text: requestTool({ tool: 'read', path: 'report.md' }),
          }
        }
        if (turn !== 3) throw Error('Unexpected reporter verification turn.')
        const input = request.workspace.input_fingerprints.report
        const bytes = request.history?.at(-1)?.feedback?.result
        checked.set(lane, {
          workId: request.work_id,
          runId: request.assignment.step_run_id,
          head: request.workspace.head_revision,
          input,
          bytes,
        })
        await finish[lane].promise
        return {
          ...reply,
          text: bytes === bytesFor(lane) ? bytes : '',
        }
      },
    )
    const { c, git, observer, root, state } = t
    const gitText = (...args: string[]) =>
      git(...args)
        .toString()
        .trim()
    const thread = (lane: (typeof lanes)[number]) =>
      state.tickets
        .all()
        .find(({ ticket }) => ticket.title === `${lane} input mismatch`)
    try {
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Parallel handback fixture\n'
      for (const lane of lanes) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: lane },
          content: dv
            .replaceAll('summary:', `${lane}_proof:`)
            .replaceAll('summary.md', `${lane}.txt`)
            .replaceAll('artifact: summary', `artifact: ${lane}_proof`),
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: lane },
          content: `${header}steps: [${lane}]
---
<!-- SYSTEM PROMPT -->
Check the report in this checkout.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      if (independent) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'control' },
          content: step
            .replaceAll('report', 'control')
            .replace(
              '  - draft:',
              '  - prepare: {type: llm, output_format: text}\n  - inspect: {type: llm, output_format: text}\n  - draft:',
            )
            .replace(
              '<!-- draft -->',
              '<!-- prepare -->\nPrepare.\n<!-- /prepare -->\n<!-- draft -->',
            ),
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'control' },
          content: `${header}steps: [control]
---
<!-- SYSTEM PROMPT -->
Work only on the independent control output.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      if (postPublication) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: 'consume' },
          content: step
            .replace('outputs:', 'inputs: [dv_proof]\noutputs:')
            .replaceAll('report:', 'audit:')
            .replaceAll('report.md', 'audit.md')
            .replace('      write:', '      read: [dv_proof]\n      write:')
            .replace('artifact: report', 'artifact: audit'),
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: 'consume' },
          content: `${header}steps: [consume]
---
<!-- SYSTEM PROMPT -->
Read only the published DV proof.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: `${header}stages: [chip, dv, lint${independent ? ', control' : ''}${postPublication ? ', consume' : ''}]
${nested ? `sources:\n  lint_report: {paths: [${scopedLintPath}]}\n` : ''}---
`,
      })
      if (nested) {
        writeFileSync(join(root, scopedLintPath), `${selectedInput}\n`)
        git('add', scopedLintPath)
        git('commit', '-qm', 'Scoped Lint fixture input')
        const chipKey = { ...flow, kind: 'step' } as const
        const chipDoc = await c.workflow.getDefinition(chipKey)
        await c.workflow.saveDefinition({
          key: chipKey,
          revision: chipDoc.revision,
          content: step
            .replace('outputs:', 'inputs: [lint_report]\noutputs:')
            .replace(
              '\npass:',
              '\n  - inspect: {type: llm, output_format: text, read: [lint_report]}\npass:',
            ),
        })
      }
      if (continuation)
        for (const check of await c.tools.check())
          if (check.status === 'untrusted')
            await c.workspace.trustExternalSource(check.source, check.revision)
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      const consumerRuns = async () =>
        (
          await observer.execution.listStepRuns({
            executionId,
            stepId: consumer,
          })
        ).items
      const expectConsumerPending = async () => {
        const snapshot = await observer.execution.getState(executionId)
        expect(snapshot.steps[consumer]).toMatchObject({
          status: 'pending',
          currentRunId: null,
        })
        expect(
          snapshot.delegation.find(({ stepId }) => stepId === consumer),
        ).toMatchObject({
          gate: 'manual',
          approval: false,
        })
        expect(await consumerRuns()).toEqual([])
        expect(consumerCalls).toEqual([])
      }
      const target = `refs/heads/${current().target.branch}`
      targetHead = () => gitText('rev-parse', target)
      const base = targetHead()
      await until(() => current().state.steps[rtl]?.status === 'waiting')
      const producer = current().runs.find((run) => run.stepId === rtl)
      if (!producer) throw Error('Missing producer.')
      await c.review.approve(state.results.get(producer.id).result.ref)
      await until(() => initialHeads.size === 2)
      const fork = current().forks?.[producer.id]
      if (!fork) throw Error('Missing retained RTL fork.')
      const revision = fork.revision
      expect(revision).not.toBe(base)
      expect(lanes.map((lane) => initialHeads.get(lane))).toEqual([base, base])
      const reporters = lanes.map((lane) => {
        const run = current().runs.find(
          (run) => run.stepId === `${lane}.${lane}`,
        )
        if (!run) throw Error(`Missing ${lane} reporter.`)
        expect(run.revision).toBe(revision)
        expect(gitText('-C', run.worktree, 'rev-parse', 'HEAD')).toBe(revision)
        expect(readFileSync(join(run.worktree, 'report.md'), 'utf8')).toBe(
          initial,
        )
        return run
      })
      const controlRun = independent
        ? current().runs.find((run) => run.stepId === control)
        : undefined
      if (independent && !controlRun) throw Error('Missing independent run.')
      async function advanceControl(
        task: keyof typeof controlBarriers,
        next: 'inspect' | 'draft',
      ) {
        if (!controlRun) throw Error('Missing independent run.')
        const run = controlRun
        await until(() => controlTurns.has(task))
        const call = controlTurns.get(task)
        const invocations = () => state.tools.invocations(run.id)
        expect(controlTurns.has(next)).toBe(false)
        expect(invocations()).toContainEqual(
          expect.objectContaining({
            id: call?.invocationId,
            taskId: task,
            status: 'running',
          }),
        )
        controlBarriers[task].resolve()
        await until(() => controlTurns.has(next))
        for (const id of [task, next]) {
          expect(controlTurns.get(id)).toMatchObject({
            executionId,
            runId: run.id,
            workId: run.workId,
          })
        }
        expect(invocations()).toContainEqual(
          expect.objectContaining({
            id: call?.invocationId,
            taskId: task,
            status: 'completed',
          }),
        )
        expect(controlTurns.get(next)?.invocationId).not.toBe(
          call?.invocationId,
        )
      }
      if (controlRun) {
        await until(() => controlTurns.has('prepare'))
        for (const other of [producer, ...reporters]) {
          expect(controlRun.workId).not.toBe(other.workId)
          expect(controlRun.worktree).not.toBe(other.worktree)
        }
        expect(gitText('-C', controlRun.worktree, 'rev-parse', 'HEAD')).toBe(
          controlRun.revision,
        )
      }
      async function confirm(lane: (typeof lanes)[number]) {
        await until(() => !!thread(lane)?.ticket.proposal)
        const issue = thread(lane)?.ticket
        if (!issue) throw Error('Missing proposal ticket.')
        const preview = await c.review.previewRepair(issue.id)
        expect(preview).toMatchObject({
          source: 'invocation',
          result: { stepRunId: issue.context.stepRunId },
        })
        return c.review.confirmRepair({ previewId: preview.id })
      }
      if (lintHandoff) {
        open.lint.resolve()
        await until(() => current().forks?.[producer.id]?.merged === true)
        const lintRepair = await confirm('lint')
        await until(() => checked.has('lint'))
        const lintThread = thread('lint')
        const report = checked.get('lint')
        if (!lintThread || !report) throw Error('Missing Lint handback.')
        const id = lintThread.ticket.id
        const handoff = await observer.tickets.getResolution(id)
        const result = await observer.review.getResult({
          stepRunId: lintRepair.stepRunId,
        })
        expect(await observer.tickets.getTicket(id)).toMatchObject({
          status: 'resolved',
        })
        expect(handoff?.verification?.outcome).toBe('pending')
        expect(report).toMatchObject({
          workId: lintThread.ticket.context.workId,
          input: result.outputs[0]?.revision,
          bytes: bytesFor('lint'),
        })
        open.dv.resolve()
        const dvRepair = await confirm('dv')
        await until(() => checked.has('dv'))
        expect(turns).toEqual([
          'lint:1',
          'lint:2',
          'lint:3',
          'dv:1',
          'dv:2',
          'dv:3',
        ])
        expect(dvRepair.stepRunId).not.toBe(lintRepair.stepRunId)
        expect(await observer.tickets.getResolution(id)).toEqual(handoff)
        finish.lint.resolve()
        await until(() => thread('lint')?.ticket.status === 'done')
        const verified = await observer.review.getResult({
          stepRunId: report.runId,
        })
        expect(await observer.tickets.getResolution(id)).toMatchObject({
          verification: {
            outcome: 'passed',
            context: {
              stepRunId: report.runId,
              workId: report.workId,
              revision: verified.ref.revision,
            },
          },
        })
        expect(verified.approval).toBeNull()
        expect(targetHead()).toBe(revision)
        return
      }
      open.dv.resolve()
      await until(() => current().forks?.[producer.id]?.merged === true)
      const first = await confirm('dv')
      await until(() => turns.includes('dv:2'))
      open.lint.resolve()
      await until(() => !!thread('lint')?.ticket.queuedAt)
      expect(turns).toEqual(['dv:1', 'dv:2'])
      expect(thread('lint')?.ticket.proposal).toBeUndefined()
      if (controlRun) {
        await advanceControl('prepare', 'inspect')
        expect(turns).toEqual(['dv:1', 'dv:2'])
        expect(state.executions.run(first.stepRunId).status).toBe('running')
        expect(thread('lint')?.ticket.queuedAt).toBeDefined()
        expect(thread('lint')?.ticket.proposal).toBeUndefined()
      }
      reportDV.resolve()
      await until(() => checked.has('dv'))
      expect(thread('dv')?.ticket.status).toBe('resolved')
      expect(thread('dv')?.resolutions.at(-1)?.verification?.outcome).toBe(
        'pending',
      )
      const firstResult = await observer.review.getResult({
        stepRunId: first.stepRunId,
      })
      await expect(c.review.approve(firstResult.ref)).rejects.toThrow()
      expect(targetHead()).toBe(revision)
      expect(git('show', `${target}:report.md`).toString()).toBe(initial)

      // The first RTL turn is over, but its reporter is still held in verification.
      async function answer(content: string, text: string) {
        const question = () =>
          state.tickets
            .all()
            .flatMap((item) => item.questions)
            .find((q) => q.content === content && q.status === 'open')
        await until(() => !!question())
        const q = question()
        if (!q) throw Error('Missing Lint continuation question.')
        const result = await c.tickets.submitAnswer({
          questions: [
            {
              questionId: q.id,
              workId: q.context.workId,
              revision: q.context.revision,
            },
          ],
          content: text,
        })
        return { q, result }
      }
      const clarification = continuation
        ? await answer(clarify, direction)
        : undefined
      const second = await confirm('lint')
      if (controlRun) {
        await until(() => turns.includes('lint:2'))
        await advanceControl('inspect', 'draft')
        expect(turns).toEqual(['dv:1', 'dv:2', 'dv:3', 'lint:1', 'lint:2'])
        expect(state.executions.run(second.stepRunId).status).toBe('running')
        expect(thread('dv')?.ticket.status).toBe('resolved')
        expect(thread('dv')?.resolutions.at(-1)?.verification?.outcome).toBe(
          'pending',
        )
        reportLint.resolve()
      }
      if (clarification) {
        const lint = reporters[1]
        const lintThread = thread('lint')
        if (!lint || !lintThread) throw Error('Missing Lint report.')
        const { ticket, questions, messages } = lintThread
        const issue = questions.find((q) =>
          q.evidence.some((ref) => ref.kind === 'step_ticket'),
        )
        if (!issue) throw Error('Missing original Lint issue.')
        const originalMessage = messages.find((m) => m.id === issue.messageId)
        expect(originalMessage?.questionId).toBe(issue.id)
        expect(clarification.q.messageId).not.toBe(issue.messageId)
        const clarificationMessage = messages.find(
          (m) => m.id === clarification.q.messageId,
        )
        expect(clarificationMessage).toMatchObject({
          questionId: clarification.q.id,
          replyTo: issue.messageId,
        })
        const prompts = () =>
          rtlPrompts
            .map((prompt) => JSON.parse(prompt))
            .filter((prompt) => prompt.work_id === lint.workId)
        const [original, resumed] = prompts()
        expect(resumed).toMatchObject({
          step_session_id: original.step_session_id,
          assignment: { ticket_id: ticket.id, step_run_id: lint.id },
          discussion: { replyTo: issue.messageId },
          workspace: {
            head_revision: revision,
            input_fingerprint: original.workspace.input_fingerprint,
          },
          continuation: {
            checkpoint: {
              ticket_id: ticket.id,
              message_id: issue.messageId,
              question_id: clarification.q.id,
            },
            completed_tool_calls: [],
            new_answers: [
              {
                question_id: clarification.q.id,
                answer_id: clarification.result.id,
                content: direction,
              },
            ],
          },
        })
        const report = ticket.evidence[0]
        expect(report?.kind).toBe('step_ticket')
        expect(original.evidence).toContainEqual({
          kind: 'step_ticket',
          ref: report?.id,
          worktree_id: lint.workId,
          revision: report?.revision,
        })
        const decision = await answer(approveCheck, proceed)
        await until(() => checked.has('lint'))
        const callInvocations = () =>
          state.tools
            .invocations(second.stepRunId)
            .filter((invocation) => invocation.taskId === 'inspect')
        const [inspect] = callInvocations()
        const callId = inspect?.toolCallIds[0]
        if (!inspect || !callId)
          throw Error('Missing completed Lint tool call.')
        expect(callInvocations()).toHaveLength(1)
        expect(inspect.toolCallIds).toEqual([callId])
        const call = await observer.tools.getCall(callId)
        expect(call).toMatchObject({
          stepId: rtl,
          worktree: lint.worktree,
          taskInvocationId: inspect.id,
          status: 'completed',
          exitCode: 0,
        })
        expect((await observer.tools.readLog(callId)).text).toBe(
          bytesFor('lint'),
        )
        const finished = prompts().at(-2)
        const asked = prompts().at(-3)
        const next = prompts().at(-1)
        expect(finished).toMatchObject({
          step_session_id: original.step_session_id,
          work_id: lint.workId,
          assignment: {
            ticket_id: ticket.id,
            step_run_id: second.stepRunId,
            invocation_id: asked.assignment.invocation_id,
            revision: ticket.proposal?.revision,
            inputs: [
              { artifact_id: 'report', files: [{ content: bytesFor('lint') }] },
            ],
          },
          workspace: { head_revision: report?.revision },
          continuation: {
            checkpoint: {
              ticket_id: ticket.id,
              question_ticket_id: decision.q.ticketId,
              step_run_id: second.stepRunId,
              worktree_id: lint.workId,
              head_revision: revision,
              invocation_id: asked.assignment.invocation_id,
              question_id: decision.q.id,
              message_id: decision.q.messageId,
            },
            new_answers: [
              {
                question_id: decision.q.id,
                answer_id: decision.result.id,
                author: { type: 'user' },
                content: proceed,
              },
            ],
            completed_tool_calls: [
              {
                kind: 'tool',
                tool_call_id: callId,
                invocation_id: inspect.id,
                step_run_id: second.stepRunId,
                worktree_id: lint.workId,
                revision,
                input_fingerprints: call.inputRevisions,
                exit_code: 0,
              },
            ],
          },
          history: [
            {
              feedback: {
                result: {
                  questionId: decision.q.id,
                  answer: proceed,
                },
              },
            },
          ],
          evidence: expect.arrayContaining([
            expect.objectContaining({
              kind: 'tool',
              tool_call_id: callId,
              invocation_id: inspect.id,
              step_run_id: second.stepRunId,
              worktree_id: lint.workId,
              revision,
              input_fingerprints: call.inputRevisions,
              exit_code: 0,
            }),
          ]),
        })
        expect(decision.q.ticketId).toBe(ticket.id)
        expect(decision.q.id).not.toBe(clarification.q.id)
        expect(next.continuation).toEqual(finished.continuation)
        expect(next.history).toEqual([
          ...finished.history,
          {
            text: 'Q3_TOOL {"tool":"list"}',
            feedback: { result: ['report.md'] },
          },
        ])
        expect(call.inputRevisions?.report).toBe(checked.get('lint')?.input)
        expect(call.inputRevisions?.report).not.toBe(ticket.proposal?.revision)
        expect(decision.q.context).toMatchObject({
          stepRunId: second.stepRunId,
          workId: lint.workId,
          revision,
        })
        expect(finished.workspace.input_fingerprint).not.toBe(
          original.workspace.input_fingerprint,
        )
      }
      await until(() => checked.has('lint'))
      expect(turns).toEqual([
        'dv:1',
        'dv:2',
        'dv:3',
        'lint:1',
        'lint:2',
        'lint:3',
        ...(continuation ? ['lint:4', 'lint:5', 'lint:6', 'lint:7'] : []),
        ...(nested
          ? ['lint:4', 'lint:5', 'lint:6', 'lint:7', 'lint:8', 'lint:9']
          : []),
      ])
      expect(first.stepRunId).not.toBe(second.stepRunId)
      expect(rtlPeak).toBe(1)
      const stepSessions = [rtl, ...lanes.map((lane) => `${lane}.${lane}`)].map(
        (id) => {
          const identities = sessions.get(id)
          expect(identities?.size).toBe(1)
          const identity = identities?.values().next().value
          expect(identity).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
          )
          return identity
        },
      )
      expect(new Set(stepSessions).size).toBe(3)
      const lintWork = reporters[1]?.workId
      const lintPrompts = rtlPrompts.filter(
        (prompt) => JSON.parse(prompt).work_id === lintWork,
      )
      expect(lintPrompts).toHaveLength(nested ? 9 : continuation ? 7 : 3)
      for (const prompt of lintPrompts) {
        expect(prompt).not.toContain('dv input mismatch')
        expect(prompt).not.toContain('Repair for dv.')
      }
      if (nested) {
        const [, , , startTask, ...afterStart] = lintPrompts
        const coordinator = JSON.parse(startTask ?? '{}')
        const resumed = JSON.parse(afterStart.at(-1) ?? '{}')
        const nestedPrompts = afterStart.slice(0, -1)
        const { assignment } = coordinator
        expect(coordinator).toMatchObject({
          access: { read: ['lint_report', 'report'] },
          assignment: {
            task_id: '$repair',
            available_tasks: expect.arrayContaining([
              { invocation: 'inspect', task_id: 'inspect' },
            ]),
            inputs: expect.arrayContaining([
              {
                artifact_id: 'report',
                files: [{ path: 'report.md', content: bytesFor('lint') }],
              },
            ]),
          },
        })
        expect(startTask).toContain(derived)
        expect(nestedPrompts).toHaveLength(nestedActions.length)
        const child = JSON.parse(nestedPrompts[0] ?? '{}')
        expect(child.assignment.invocation_id).not.toBe(
          assignment.invocation_id,
        )
        const feedback = [
          { result: [scopedLintPath] },
          { result: [{ path: scopedLintPath, line: 1, text: selectedInput }] },
          { error: 'Invalid or unauthorized tool request.' },
        ]
        for (const [index, prompt] of nestedPrompts.entries()) {
          const request = JSON.parse(prompt)
          expect(request).toMatchObject({
            step_session_id: coordinator.step_session_id,
            flow_execution_id: executionId,
            work_id: lintWork,
            workspace: { head_revision: revision },
            access: { read: ['lint_report'], write: [] },
            assignment: {
              step_run_id: second.stepRunId,
              ticket_id: assignment.ticket_id,
              invocation_id: child.assignment.invocation_id,
              task_id: 'inspect',
              inputs: [
                {
                  artifact_id: 'lint_report',
                  files: [
                    { path: scopedLintPath, content: `${selectedInput}\n` },
                  ],
                },
              ],
            },
          })
          expect(prompt).not.toContain(bytesFor('lint').trim())
          expect(prompt).not.toContain(derived)
          expect(request.history ?? []).toEqual(
            feedback.slice(0, index).map((result, i) => ({
              text: nestedActions[i],
              feedback: result,
            })),
          )
        }
        expect(resumed).toMatchObject({
          step_session_id: coordinator.step_session_id,
          work_id: lintWork,
          access: { read: ['lint_report', 'report'] },
          assignment: {
            task_id: '$repair',
            ticket_id: assignment.ticket_id,
            step_run_id: second.stepRunId,
            completed_tasks: ['inspect'],
          },
        })
        // Returning to the coordinator creates a new invocation in the
        // same repair assignment, after the selected invocation completes.
        const resumedId = resumed.assignment.invocation_id
        expect(
          new Set([
            assignment.invocation_id,
            child.assignment.invocation_id,
            resumedId,
          ]).size,
        ).toBe(3)
        expect(state.tools.invocations(second.stepRunId)).toMatchObject([
          { id: assignment.invocation_id, status: 'completed' },
          { id: child.assignment.invocation_id, status: 'completed' },
          { id: resumedId, status: 'completed' },
        ])
      }
      const source = state.results.get(producer.id)
      expect(JSON.parse(lintPrompts[0] ?? '{}').evidence).toContainEqual({
        kind: 'approved_output',
        artifact_id: 'report',
        input_fingerprint: source.result.outputs[0]?.revision,
        flow_execution_id: executionId,
        step_run_id: producer.id,
        worktree_id: producer.workId,
        origin_head_revision: base,
        result_revision: source.result.ref.revision,
        revision,
        merge_status: 'merged',
      })
      expect(current().state.steps[rtl]?.currentRunId).toBe(second.stepRunId)
      const secondResult = await observer.review.getResult({
        stepRunId: second.stepRunId,
      })
      expect(secondResult.ref.revision).not.toBe(firstResult.ref.revision)
      expect(
        (await observer.review.getResult({ stepRunId: first.stepRunId }))
          .canApprove,
      ).toBe(false)
      await expect(c.review.approve(firstResult.ref)).rejects.toThrow()
      expect(new Set(reporters.map((run) => run.workId)).size).toBe(2)
      const fingerprints = new Set<string>()
      for (const [i, assigned] of [first, second].entries()) {
        const lane = lanes[i]
        const reporter = reporters[i]
        if (!lane || !reporter) throw Error('Missing reporter lane.')
        const repair = state.executions.run(assigned.stepRunId)
        const result = state.results.get(repair.id).result
        const input = result.outputs.find(
          (item) => item.artifactId === 'report',
        )
        if (!input) throw Error('Missing repaired output.')
        fingerprints.add(input.revision)
        expect(repair).toMatchObject({
          stepId: rtl,
          workId: reporter.workId,
          worktree: reporter.worktree,
          revision,
        })
        const scopedTurns = rtlPrompts
          .map((prompt) => JSON.parse(prompt))
          .filter((prompt) => prompt.assignment.step_run_id === repair.id)
        expect(scopedTurns).toHaveLength(
          lane === 'lint' ? (nested ? 8 : continuation ? 5 : 2) : 2,
        )
        const [before, after] = scopedTurns
        const supplied = nested
          ? [
              {
                artifact_id: 'lint_report',
                files: [
                  { path: scopedLintPath, content: `${selectedInput}\n` },
                ],
              },
            ]
          : []
        expect(before.assignment.inputs).toMatchObject([
          ...supplied,
          { artifact_id: 'report', files: [{ content: initial }] },
        ])
        expect(after.assignment.inputs).toMatchObject([
          ...supplied,
          { artifact_id: 'report', files: [{ content: bytesFor(lane) }] },
        ])
        expect(after.assignment.invocation_id).toBe(
          before.assignment.invocation_id,
        )
        expect(after.workspace.input_fingerprint).not.toBe(
          before.workspace.input_fingerprint,
        )
        expect(after.history).toEqual([])
        expect(checked.get(lane)).toEqual({
          runId: reporter.id,
          workId: reporter.workId,
          head: revision,
          input: input.revision,
          bytes: bytesFor(lane),
        })
        expect(readFileSync(join(reporter.worktree, 'report.md'), 'utf8')).toBe(
          bytesFor(lane),
        )
        expect(thread(lane)?.ticket.status).toBe('resolved')
        expect(thread(lane)?.resolutions.at(-1)?.verification?.outcome).toBe(
          'pending',
        )
        expect(result.approval).toBeNull()
      }
      expect(fingerprints.size).toBe(2)
      expect(targetHead()).toBe(revision)
      if (discussionRouting) {
        const [dvRun, lintRun] = reporters
        if (!dvRun || !lintRun)
          throw Error('Missing real discussion worktrees.')
        finish.dv.resolve()
        finish.lint.resolve()
        await until(() =>
          [dvRun, lintRun].every(
            ({ id }) => state.executions.run(id).status === 'waiting',
          ),
        )
        const dvResult = await observer.review.getResult({
          stepRunId: dvRun.id,
        })
        const dvContext = {
          stepRunId: dvRun.id,
          workId: dvRun.workId,
          revision: dvRun.revision,
        }
        const ticket = await c.tickets.createFeedback({
          context: dvContext,
          target: { kind: 'step' },
          intent: 'discuss',
          content: 'Discuss the verified DV report.',
        })
        const otherTicket = await c.tickets.createFeedback({
          context: {
            stepRunId: secondResult.ref.stepRunId,
            workId: lintRun.workId,
            revision,
          },
          target: { kind: 'step' },
          intent: 'discuss',
          content: 'Keep Lint discussion separate.',
        })
        const messages = () =>
          observer.tickets.listMessages({ ticketId: ticket.id })
        const original = await messages()
        const [opening] = original.items
        if (!opening) throw Error('Missing DV opening message.')
        const rtlParticipant = { type: 'step', stepId: rtl } as const
        const candidates = await observer.tickets.listParticipants(ticket.id)
        expect(
          candidates.find(
            ({ participant }) =>
              participant.type === 'step' && participant.stepId === rtl,
          )?.worktrees,
        ).toEqual(
          expect.arrayContaining([
            {
              workId: dvRun.workId,
              path: dvRun.worktree,
              revision: dvContext.revision,
            },
            { workId: lintRun.workId, path: lintRun.worktree, revision },
          ]),
        )
        const before = current().runs
        const beforeInvocations = before.map(({ id }) =>
          state.tools.invocations(id),
        )
        const ticketIds = () =>
          state.tickets
            .all()
            .map(({ ticket }) => ticket.id)
            .sort()
        const beforeTickets = ticketIds()
        const notice = { ticketId: ticket.id, replyTo: opening.id }
        await expect(
          c.tickets.sendMessage({
            ...notice,
            content: 'Invalid Work.',
            mentions: [{ participant: rtlParticipant, workId: 'unknown-work' }],
          }),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'Select an available worktree.',
        })
        await expect(
          c.tickets.sendMessage({
            ticketId: otherTicket.id,
            replyTo: opening.id,
            content: 'Wrong thread.',
          }),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
        expect(await messages()).toEqual(original)
        expect(discussionPrompts).toEqual([])
        for (const [i, candidate] of [dvRun, lintRun, dvRun].entries()) {
          const content = routingMessages[i]
          if (!content) throw Error('Missing discussion request.')
          const participant =
            i === 2
              ? { type: 'step' as const, stepId: dvRun.stepId }
              : rtlParticipant
          const sent = await c.tickets.sendMessage({
            ...notice,
            content,
            mentions: [
              i === 1
                ? { participant, workId: candidate.workId }
                : { participant },
            ],
          })
          expect(sent.mentions).toEqual([
            { participant, workId: candidate.workId },
          ])
          await until(
            () => state.tickets.get(ticket.id).ticket.discussionTurns === i + 1,
          )
          const transcript = (await messages()).items
          expect(transcript.at(-1)).toMatchObject({
            ticketId: ticket.id,
            replyTo: sent.id,
            sender: participant,
          })
          const request = JSON.parse(discussionPrompts[i] ?? '{}')
          const selected = i === 1 ? secondResult.ref : dvResult.ref
          expect(request).toMatchObject({
            discussion: {
              actor: participant.stepId,
              context: {
                stepRunId: selected.stepRunId,
                workId: candidate.workId,
                revision: i === 1 ? revision : dvContext.revision,
              },
              ticket: { id: ticket.id, context: dvContext },
              replyTo: sent.id,
            },
          })
          if (i === 1) {
            expect(request.discussion.result).toBeUndefined()
            expect(discussionPrompts[i]).not.toContain(
              secondResult.ref.revision,
            )
          } else {
            expect(request.discussion.result).toMatchObject({
              ref: dvResult.ref,
              outputs: dvResult.outputs,
            })
          }
        }
        const waiting = await observer.tickets.getTicket(ticket.id)
        expect(waiting.needsUserReply).toBe(true)
        const [questionId] = waiting.openQuestions
        if (!questionId) throw Error('Missing explicit DV question.')
        answerQuestionId = questionId
        const question = await observer.tickets.getQuestion(questionId)
        expect(question).toMatchObject({
          status: 'open',
          asker: { type: 'step', stepId: dvRun.stepId },
          recipient: { type: 'user' },
          context: dvContext,
          content: questionContent,
        })
        const api = c.assistant
        const { id: sessionId } = await api.setModel('team/vendor/model')
        const { turnId } = await api.send({
          sessionId,
          message: userRequest,
          context: { workbench: 'home' },
        })
        const pending = () =>
          state.assistant.messages(sessionId).find((m) => m.turnId === turnId)
            ?.state
        // The explicit request authorizes the answer without a confirmation.
        await until(() => pending()?.status === 'completed')
        await until(
          () => state.tickets.get(ticket.id).ticket.discussionTurns === 4,
        )
        const answered = await observer.tickets.getQuestion(questionId)
        expect(answered).toMatchObject({
          status: 'answered',
          answer: {
            content: answerContent,
            author: { type: 'assistant' },
            authorization: {
              kind: 'assistant_request',
              id: turnId,
              revision: sessionId,
            },
            targets: [
              {
                questionId,
                workId: dvContext.workId,
                revision: dvContext.revision,
                application: 'not_required',
              },
            ],
          },
        })
        if (!answered.answer) throw Error('Missing persisted DV answer.')
        expect(
          (await messages()).items.find(({ id }) => id === question.messageId)
            ?.answers,
        ).toEqual([answered.answer])
        expect(await observer.tickets.getTicket(ticket.id)).toMatchObject({
          needsUserReply: false,
          openQuestions: [],
          repairRounds: 0,
        })
        expect(await observer.tickets.getTicket(otherTicket.id)).toMatchObject({
          openQuestions: [],
          discussionTurns: 0,
        })
        expect(current().runs).toEqual(before)
        expect(before.map(({ id }) => state.tools.invocations(id))).toEqual(
          beforeInvocations,
        )
        expect(ticketIds()).toEqual(beforeTickets)
        expect(targetHead()).toBe(revision)
        return
      }
      const incoming = lintFirst ? second : first
      const other = lintFirst ? first : second
      const incomingLane = lintFirst ? 'lint' : 'dv'
      const otherLane = lintFirst ? 'dv' : 'lint'
      const otherResult = lintFirst ? firstResult : secondResult
      const comparisonForIncoming = () =>
        state.tickets
          .all()
          .find(
            ({ ticket }) =>
              ticket.context.stepRunId === incoming.stepRunId &&
              ticket.evidence[0]?.kind === 'merge_decision',
          )
      let initialQuestionId: string | undefined
      let comparisonId: string | undefined
      if (comparesPending) {
        finish[incomingLane].resolve()
        await until(() => thread(incomingLane)?.ticket.status === 'done')
        const incomingResult = await observer.review.getResult({
          stepRunId: incoming.stepRunId,
        })
        expect(incomingResult).toMatchObject({ gate: 'manual', approval: null })
        const approval = await c.review.approve(incomingResult.ref)
        expect(approval).toMatchObject({
          actor: 'user',
          result: incomingResult.ref,
        })
        expect(state.results.get(incoming.stepRunId).mergeState).toBe('pending')
        expect(targetHead()).toBe(revision)
        const comparison = comparisonForIncoming()
        const q = comparison?.questions.at(-1)
        if (!comparison || !q) throw Error('Missing merge comparison.')
        expect(comparison.ticket.blocking).toBe(true)
        expect(q).toMatchObject({
          context: {
            stepRunId: incoming.stepRunId,
            workId: state.executions.run(incoming.stepRunId).workId,
            revision: incomingResult.ref.revision,
          },
          blocking: true,
          status: 'open',
          options: ['Merge current', 'Wait'],
        })
        expect(q.evidence).toEqual(
          expect.arrayContaining([
            { kind: 'merge_target', id: current().target.branch, revision },
            { kind: 'merge_competitor', id: other.stepRunId, revision },
            {
              kind: 'work',
              id: state.executions.run(other.stepRunId).workId,
              revision,
            },
            {
              kind: 'merge_status',
              id: other.stepRunId,
              revision: 'in progress',
            },
            {
              kind: 'result',
              id: other.stepRunId,
              revision: otherResult.ref.revision,
            },
          ]),
        )
        await expect(c.review.approve(otherResult.ref)).rejects.toThrow()
        expect(thread(otherLane)?.ticket.status).toBe('resolved')
        const decision: SubmitAnswerRequest = {
          questions: [
            {
              questionId: q.id,
              workId: q.context.workId,
              revision: q.context.revision,
            },
          ],
          content: mergeNow ? 'Merge current' : 'Wait',
        }
        const winningReporter = reporters.find(
          ({ stepId }) => stepId === `${incomingLane}.${incomingLane}`,
        )
        if (!winningReporter) throw Error('Missing winning reporter.')
        const goal = await observer.review.getResult({
          stepRunId: winningReporter.id,
        })
        if (mergeNow) {
          expect(goal).toMatchObject({ approval: null, gate: 'manual' })
          await expect(c.review.approve(goal.ref)).rejects.toMatchObject({
            code: 'BLOCKED',
          })
        }
        const targetPath = join(root, 'report.md')
        if (postPublication) await expectConsumerPending()
        if (draft) {
          writeFileSync(targetPath, 'Staged target draft.\n')
          git('add', 'report.md')
          writeFileSync(targetPath, 'Working target draft.\n')
        }
        const answer = await c.tickets.submitAnswer(decision)
        expect(answer).toMatchObject({
          author: { type: 'user' },
          content: decision.content,
          targets: [
            {
              questionId: q.id,
              workId: q.context.workId,
              revision: q.context.revision,
              evidence: q.evidence,
            },
          ],
        })
        if (mergeNow) {
          expect(thread(otherLane)?.ticket.status).toBe('resolved')
          if (draft) {
            expect(targetHead()).toBe(revision)
            expect(state.results.get(incoming.stepRunId)).toMatchObject({
              mergeState: 'pending',
              result: { approval },
            })
            expect(git('show', ':report.md').toString()).toBe(
              'Staged target draft.\n',
            )
            expect(readFileSync(targetPath, 'utf8')).toBe(
              'Working target draft.\n',
            )
            await expect(c.review.approve(goal.ref)).rejects.toMatchObject({
              code: 'BLOCKED',
            })
            // Explicitly restore only the test fixture path and retry the exact
            // already approved result, not the branch or the losing work.
            git(
              'restore',
              '--source=HEAD',
              '--staged',
              '--worktree',
              '--',
              'report.md',
            )
            expect(await c.review.approve(incomingResult.ref)).toEqual(approval)
          }
          await until(() => !!state.results.get(incoming.stepRunId).commit)
          if (postPublication) await expectConsumerPending()
          expect(git('show', `${target}:report.md`).toString()).toBe(
            bytesFor(incomingLane),
          )
          expect(state.results.get(other.stepRunId).commit).toBeUndefined()
          expect(thread(otherLane)?.ticket.status).toBe('resolved')
          expect(gitText('ls-tree', target, '--', `${incomingLane}.txt`)).toBe(
            '',
          )
          expect(
            (await observer.review.getResult(goal.ref)).approval,
          ).toBeNull()
          const winnerHead = targetHead()
          const goalApproval = await c.review.approve(goal.ref)
          expect(goalApproval).toMatchObject({
            actor: 'user',
            result: goal.ref,
          })
          expect(targetHead()).toBe(winnerHead)
          const goalComparison = state.tickets
            .all()
            .find(
              ({ ticket }) =>
                ticket.context.stepRunId === winningReporter.id &&
                ticket.evidence[0]?.kind === 'merge_decision',
            )
          const questionId = goalComparison?.ticket.openQuestions[0]
          if (!questionId) throw Error('Missing dependent merge decision.')
          const goalQuestion = await observer.tickets.getQuestion(questionId)
          expect(goalQuestion).toMatchObject({
            status: 'open',
            blocking: true,
            context: {
              stepRunId: winningReporter.id,
              workId: winningReporter.workId,
              revision: goal.ref.revision,
            },
            options: ['Merge current', 'Wait'],
          })
          expect(goalQuestion.evidence).toEqual(
            expect.arrayContaining([
              {
                kind: 'merge_target',
                id: current().target.branch,
                revision: winnerHead,
              },
              {
                kind: 'result',
                id: goal.ref.stepRunId,
                revision: goal.ref.revision,
              },
              { kind: 'merge_competitor', id: other.stepRunId, revision },
              {
                kind: 'result',
                id: other.stepRunId,
                revision: otherResult.ref.revision,
              },
            ]),
          )
          if (postPublication) await expectConsumerPending()
          await c.tickets.submitAnswer({
            questions: [
              {
                questionId,
                workId: goalQuestion.context.workId,
                revision: goalQuestion.context.revision,
              },
            ],
            content: 'Merge current',
          })
          await until(() => !!state.results.get(winningReporter.id).commit)
          expect(
            git('show', `${target}:${incomingLane}.txt`).toString().trimEnd(),
          ).toBe(bytesFor(incomingLane).trimEnd())
          expect(gitText('ls-tree', target, '--', `${otherLane}.txt`)).toBe('')
          expect(state.results.get(other.stepRunId).commit).toBeUndefined()
          expect(gitText('diff', '--name-only', revision, target)).toBe(
            `${incomingLane}.txt\nreport.md`,
          )
          expect(state.results.get(incoming.stepRunId).result.approval).toEqual(
            approval,
          )
          expect(state.results.get(winningReporter.id).result.approval).toEqual(
            goalApproval,
          )
          if (postPublication) {
            const proofCommit = state.results.get(winningReporter.id).commit
            if (!proofCommit) throw Error('Missing published DV proof.')
            expect(targetHead()).toBe(proofCommit)
            expect(gitText('rev-parse', `${proofCommit}^`)).toBe(winnerHead)
            expect(
              gitText('diff', '--name-only', winnerHead, proofCommit),
            ).toBe('dv.txt')
            const proofBytes = git('show', `${proofCommit}:dv.txt`).toString()
            const [proof] = goal.outputs
            if (proof?.artifactId !== 'dv_proof')
              throw Error('Missing reviewed DV proof output.')
            await until(() => consumerCalls.length > 0)
            expect(consumerCalls).toHaveLength(1)
            expect(consumerCalls[0]?.head).toBe(proofCommit)
            const runs = await consumerRuns()
            expect(runs).toHaveLength(1)
            const [run] = runs
            if (!run) throw Error('Missing new consumer run.')
            expect(run).toMatchObject({
              executionId,
              stepId: consumer,
              revision: proofCommit,
              status: 'running',
            })
            const priorRuns = [
              ...reporters,
              producer,
              state.executions.run(incoming.stepRunId),
              state.executions.run(other.stepRunId),
            ]
            expect(priorRuns.map((item) => item.workId)).not.toContain(
              run.workId,
            )
            expect(priorRuns.map((item) => item.id)).not.toContain(run.id)
            expect(
              (await observer.execution.getState(executionId)).steps[consumer]
                ?.currentRunId,
            ).toBe(run.id)
            const invocations = async () =>
              (await observer.execution.listInvocations({ stepRunId: run.id }))
                .items
            const active = await invocations()
            expect(active).toHaveLength(1)
            const [invocation] = active
            if (!invocation) throw Error('Missing consumer invocation.')
            expect(invocation.status).toBe('running')
            const prompt = consumerCalls[0]?.prompt ?? ''
            const proofDigest = createHash('sha256')
              .update(proofBytes)
              .digest('hex')
            const proofFingerprint = createHash('sha256')
              .update(JSON.stringify([['dv.txt', proofDigest]]))
              .digest('hex')
            expect(JSON.parse(prompt)).toMatchObject({
              kind: 'invocation',
              step: consumer,
              flow_execution_id: executionId,
              work_id: run.workId,
              workspace: {
                head_revision: proofCommit,
                input_fingerprints: { dv_proof: proofFingerprint },
              },
              access: {
                read: ['dv_proof'],
                write: [{ artifact_id: 'audit', paths: ['audit.md'] }],
              },
              assignment: {
                step_run_id: run.id,
                invocation_id: invocation.id,
                inputs: [
                  {
                    artifact_id: 'dv_proof',
                    files: [{ path: 'dv.txt' }],
                  },
                ],
              },
            })
            expect(state.executions.get(executionId).inputs?.[run.id]).toEqual({
              dv_proof: proof.revision,
            })
            expect(prompt).not.toContain(proofBytes.trimEnd())
            for (const marker of [
              bytesFor('lint'),
              'lint.txt',
              'lint_proof',
              'report.md',
            ])
              expect(prompt).not.toContain(marker.trimEnd())
            consume.resolve()
            await until(
              () => current().state.steps[consumer]?.status === 'waiting',
            )
            const result = await observer.review.getResult({
              stepRunId: run.id,
            })
            expect(result).toMatchObject({
              gate: 'manual',
              approval: null,
              canApprove: true,
            })
            expect(await observer.review.getChecks(result.ref)).toMatchObject([
              { status: 'passed' },
            ])
            expect(targetHead()).toBe(proofCommit)
            expect(gitText('ls-tree', target, '--', 'audit.md')).toBe('')
            const accepted = await c.review.approve(result.ref)
            expect(accepted).toMatchObject({
              actor: 'user',
              result: result.ref,
            })
            const published = targetHead()
            expect(gitText('rev-list', '--parents', '-n1', published)).toBe(
              `${published} ${proofCommit}`,
            )
            expect(gitText('diff', '--name-only', proofCommit, published)).toBe(
              'audit.md',
            )
            expect(git('show', `${target}:audit.md`).toString()).toBe(
              'Accepted published DV proof.\n',
            )
            expect(
              (await observer.review.getResult(result.ref)).approval,
            ).toEqual(accepted)
            expect(await invocations()).toMatchObject([
              { id: invocation.id, status: 'completed' },
            ])
            expect(consumerCalls).toHaveLength(2)
            expect(
              JSON.parse(consumerCalls[1]?.prompt ?? '{}').history,
            ).toEqual([
              {
                text: requestTool({ tool: 'read', path: 'dv.txt' }),
                feedback: { result: proofBytes },
              },
            ])
            expect(state.results.get(winningReporter.id)).toMatchObject({
              commit: proofCommit,
              result: { approval: goalApproval },
            })
            expect(state.results.get(other.stepRunId).commit).toBeUndefined()
            expect(thread(otherLane)?.ticket.status).toBe('resolved')
            expect(gitText('ls-tree', target, '--', 'lint.txt')).toBe('')
          }
          return
        }
        // The public answer awaits the pending-merge pass while the verifier
        // is still held, so an early follow-up cannot hide behind timing.
        const held = state.tickets.get(comparison.ticket.id)
        expect(
          held.questions.map(({ id, status }) => ({ id, status })),
        ).toEqual([{ id: q.id, status: 'answered' }])
        expect(held.ticket.blocking).toBe(true)
        expect(thread(otherLane)?.ticket.status).toBe('resolved')
        expect(targetHead()).toBe(revision)
        initialQuestionId = q.id
        comparisonId = comparison.ticket.id
      }
      finish.dv.resolve()
      finish.lint.resolve()
      await until(() =>
        lanes.every((lane) => {
          const result = thread(lane)
          return (
            result?.ticket.status === 'done' ||
            (nested &&
              result?.resolutions.at(-1)?.verification?.outcome === 'failed')
          )
        }),
      )
      for (const [i, reporter] of reporters.entries()) {
        const lane = lanes[i]
        if (!lane) throw Error('Missing verification lane.')
        if (nested) {
          expect(
            readFileSync(join(reporter.worktree, scopedLintPath), 'utf8'),
          ).toBe(`${selectedInput}\n`)
          const saved = thread(lane)
          if (saved?.resolutions.at(-1)?.verification?.outcome !== 'passed') {
            const last = saved?.messages.findLast(
              (m) =>
                m.sender.type === 'step' && m.sender.stepId === reporter.stepId,
            )
            throw Error(`${lane} verification: ${last?.content}`)
          }
          expect(saved.ticket.status).toBe('done')
        }
        expect(thread(lane)?.resolutions.at(-1)?.verification?.outcome).toBe(
          'passed',
        )
        expect(state.results.get(reporter.id).inputs.report).toBe(
          checked.get(lane)?.input,
        )
        const verified = state.results.get(reporter.id).result
        expect(await observer.review.getChecks(verified.ref)).toMatchObject([
          { status: 'passed' },
        ])
        expect(
          readFileSync(
            join(reporter.worktree, `${lane}.txt`),
            'utf8',
          ).trimEnd(),
        ).toBe(bytesFor(lane).trimEnd())
      }
      expect(targetHead()).toBe(revision)
      if (comparesPending) {
        if (!comparisonId) throw Error('Missing original comparison.')
        await until(() => {
          const next = state.tickets.get(comparisonId).questions.at(-1)
          return (
            !!next && next.id !== initialQuestionId && next.status === 'open'
          )
        })
        const followUp = state.tickets.get(comparisonId).questions.at(-1)
        if (!followUp || !initialQuestionId) throw Error('Missing follow-up.')
        expect(followUp.options).toContain(`Merge ${rtl} (${other.stepRunId})`)
        expect(followUp.evidence).toContainEqual({
          kind: 'merge_status',
          id: other.stepRunId,
          revision: 'available',
        })
        await expect(
          c.tickets.submitAnswer({
            questions: [
              {
                questionId: initialQuestionId,
                workId: followUp.context.workId,
                revision: followUp.context.revision,
              },
            ],
            content: 'Merge current',
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        expect(targetHead()).toBe(revision)
        await c.tickets.submitAnswer({
          questions: [
            {
              questionId: followUp.id,
              workId: followUp.context.workId,
              revision: followUp.context.revision,
            },
          ],
          content: 'Merge current',
        })
        await until(() => !!state.results.get(incoming.stepRunId).commit)
        expect(git('show', `${target}:report.md`).toString()).toBe(
          bytesFor(incomingLane),
        )
        expect(state.results.get(other.stepRunId).commit).toBeUndefined()
        expect(current().state.steps[rtl]?.currentRunId).toBe(second.stepRunId)
        expect(current().state.execution.status).not.toBe('completed')
        return
      }
      const laterBefore = state.executions.run(second.stepRunId)
      const earlier = await observer.review.getResult({
        stepRunId: first.stepRunId,
      })
      expect(earlier.canApprove).toBe(true)
      await expect(
        c.review.approve({
          stepRunId: first.stepRunId,
          revision: secondResult.ref.revision,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const firstRun = state.executions.run(first.stepRunId)
      const firstPath = join(firstRun.worktree, 'report.md')
      writeFileSync(firstPath, 'Changed after verification.')
      try {
        await expect(c.review.approve(earlier.ref)).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'Review evidence changed. Run the step again.',
        })
        expect(targetHead()).toBe(revision)
      } finally {
        writeFileSync(firstPath, bytesFor('dv'))
      }
      const approval = await c.review.approve(earlier.ref)
      expect(approval).toMatchObject({ actor: 'user', result: earlier.ref })
      expect(current().state.steps[rtl]?.currentRunId).toBe(second.stepRunId)
      expect(state.executions.run(second.stepRunId)).toEqual(laterBefore)
      if (targetHead() === revision) {
        expect(state.results.get(first.stepRunId).mergeState).toBe('pending')
        const comparison = state.tickets
          .all()
          .find(
            ({ ticket }) =>
              ticket.context.stepRunId === first.stepRunId &&
              ticket.evidence[0]?.kind === 'merge_decision',
          )
        expect(comparison?.ticket.context).toEqual({
          stepRunId: first.stepRunId,
          workId: firstRun.workId,
          revision: earlier.ref.revision,
        })
        const question = comparison?.questions.at(-1)
        expect(question?.status).toBe('open')
        expect(question?.evidence).toEqual(
          expect.arrayContaining([
            { kind: 'merge_target', id: current().target.branch, revision },
            {
              kind: 'work',
              id: firstRun.workId,
              revision,
            },
            {
              kind: 'merge_competitor',
              id: second.stepRunId,
              revision,
            },
            {
              kind: 'work',
              id: laterBefore.workId,
              revision,
            },
            {
              kind: 'result',
              id: second.stepRunId,
              revision: secondResult.ref.revision,
            },
          ]),
        )
        expect(git('show', `${target}:report.md`).toString()).toBe(initial)
      } else {
        expect(git('show', `${target}:report.md`).toString()).toBe(
          bytesFor('dv'),
        )
        const later = await observer.review.getResult({
          stepRunId: second.stepRunId,
        })
        await expect(c.review.approve(later.ref)).rejects.toThrow()
        expect(git('show', `${target}:report.md`).toString()).toBe(
          bytesFor('dv'),
        )
      }
      if (controlRun) {
        await until(() => current().state.steps[control]?.status === 'waiting')
        expect([...controlTurns.keys()]).toEqual([
          'prepare',
          'inspect',
          'draft',
        ])
        const result = await observer.review.getResult({
          stepRunId: controlRun.id,
        })
        expect(result.approval).toBeNull()
        expect(
          readFileSync(join(controlRun.worktree, 'control.md'), 'utf8'),
        ).toBe('Control draft\n')
        expect(gitText('ls-tree', target, '--', 'control.md')).toBe('')
      }
    } finally {
      open.dv.resolve()
      open.lint.resolve()
      reportDV.resolve()
      reportLint.resolve()
      controlBarriers.prepare.resolve()
      controlBarriers.inspect.resolve()
      finish.dv.resolve()
      finish.lint.resolve()
      consume.resolve()
      await t.close()
      runtime.mockRestore()
    }
  },
  45000,
)

linux(
  'ready DV and Lint readers fork from the same approved RTL commit before target publication',
  async () => {
    const header =
      '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Fork fixture\n'
    const rtl = 'chip.chip'
    const readers = ['dv.check', 'lint.check'] as const
    const design = 'module generated_rtl; endmodule\n'
    const releaseDV = Promise.withResolvers<void>()
    const releaseLint = Promise.withResolvers<void>()
    const entered: { step: string; revision: string; target: string }[] = []
    let targetAtEntry: () => string
    const t = await setup(
      '/bin/sh -c \'echo "module generated_rtl; endmodule" > design.sv\'',
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
      `${header}gate: manual
outputs: {rtl: {paths: [design.sv]}}
tasks:
  - generate: {type: tool, tool: lint, write: [rtl]}
pass: [{kind: exists, artifact: rtl}]
---
`,
      false,
      '',
      async ({ prompt }) => {
        const input = JSON.parse(prompt)
        if (!readers.some((reader) => reader === input.step))
          throw Error('Unexpected fork fixture model call.')
        entered.push({
          step: input.step,
          revision: input.workspace.head_revision,
          target: targetAtEntry(),
        })
        const dv = input.step === readers[0]
        await (dv ? releaseDV.promise : releaseLint.promise)
        return {
          ...reply,
          text: JSON.stringify({ errors: dv ? ['DV failed'] : [] }),
        }
      },
    )
    const { c, observer, git, root, state } = t
    const gitText = (...args: string[]) =>
      git(...args)
        .toString()
        .trim()
    try {
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      for (const id of ['dv', 'lint']) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: `${id}-check` },
          content: `${header}gate: manual
model: team/vendor/model
inputs: [rtl]
outputs: {${id}_report: {paths: [${id}.json]}}
tasks:
  - inspect:
      type: llm
      output_format: text
      read: [rtl]
      write: [{${id}_report: {from: response}}]
pass:
  - {kind: json, artifact: ${id}_report, select: $.errors, measure: length, operator: eq, value: 0}
---
<!-- inspect -->
Inspect the generated RTL.
<!-- /inspect -->
`,
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id },
          content: `${header}steps: [{${id}-check: {as: check}}]
---
<!-- SYSTEM PROMPT -->
Read the RTL assigned to this worktree.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: `${header}stages: [chip, dv, lint]\n---\n`,
      })
      await t.trust()
      const base = gitText('rev-parse', 'HEAD')
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      await until(() => current().state.steps[rtl]?.status === 'waiting')
      const { items: initial } = await observer.execution.listStepRuns({
        executionId,
      })
      expect(initial.map(({ stepId }) => stepId)).toEqual([rtl])
      const [producer] = initial
      if (!producer) throw Error('Missing waiting RTL result.')
      const { branch } = current().target
      const targetRef = `refs/heads/${branch}`
      targetAtEntry = () => gitText('rev-parse', targetRef)
      expect(gitText('rev-parse', targetRef)).toBe(base)
      expect(existsSync(join(root, 'design.sv'))).toBe(false)
      expect(entered).toEqual([])
      const result = await observer.review.getResult({
        stepRunId: producer.id,
      })
      expect(result).toMatchObject({ canApprove: true, approval: null })
      expect(await observer.review.getChecks(result.ref)).toMatchObject([
        { check: { kind: 'exists', artifact: 'rtl' }, status: 'passed' },
      ])
      const approval = await c.review.approve(result.ref)
      expect(approval).toMatchObject({ actor: 'user', result: result.ref })
      expect((await observer.review.getResult(result.ref)).approval).toEqual(
        approval,
      )
      const staged = current().forks?.[producer.id]
      if (!staged) throw Error('Approved RTL has no retained fork commit.')
      const { revision } = staged
      expect(staged).toMatchObject({
        base,
        workId: producer.workId,
        result: result.ref,
      })
      expect(state.results.get(producer.id).commit).toBeUndefined()
      expect(revision).not.toBe(base)
      expect(gitText('rev-parse', `${revision}^{commit}`)).toBe(revision)
      expect(git('show', `${revision}:design.sv`).toString()).toBe(design)

      // Both readers stay in their first call until their fork is inspected.
      await until(() =>
        readers.every((id) => entered.some((p) => p.step === id)),
      )
      const execution = await observer.execution.getState(executionId)
      const { items: runs } = await observer.execution.listStepRuns({
        executionId,
      })
      const resolved = await observer.execution.getResolvedFlow(executionId)
      expect(resolved.dependencies).toHaveLength(2)
      expect(resolved.dependencies).toEqual(
        expect.arrayContaining(
          readers.map((to) => expect.objectContaining({ from: rtl, to })),
        ),
      )
      const fork = runs.filter((run) =>
        readers.some((reader) => reader === run.stepId),
      )
      expect(fork).toHaveLength(2)
      expect(new Set(fork.map(({ id }) => id)).size).toBe(2)
      expect(new Set(fork.map(({ workId }) => workId)).size).toBe(2)
      expect(new Set(fork.map(({ worktree }) => worktree)).size).toBe(2)
      for (const run of fork) {
        expect(execution.steps[run.stepId]?.status).toBe('running')
        expect(run.workId).not.toBe(producer.workId)
        expect(run.revision).toBe(revision)
        expect(current().forks?.[producer.id]?.children[run.stepId]).toEqual({
          runId: run.id,
          workId: run.workId,
          prepared: true,
        })
        expect(gitText('-C', run.worktree, 'rev-parse', 'HEAD')).toBe(revision)
        expect(readFileSync(join(run.worktree, 'design.sv'), 'utf8')).toBe(
          design,
        )
      }
      expect(entered.toSorted((a, b) => a.step.localeCompare(b.step))).toEqual(
        readers.map((step) => ({ step, revision, target: base })),
      )
      const targetAtFork = gitText('rev-parse', targetRef)
      expect(gitText('rev-list', targetAtFork).split('\n')).not.toContain(
        revision,
      )
      writeFileSync(join(root, 'unrelated.txt'), 'unrelated advance\n')
      git('add', 'unrelated.txt')
      git('commit', '-qm', 'test: advance the target independently')
      const advance = gitText('rev-parse', targetRef)
      releaseDV.resolve()
      await until(() => current().forks?.[producer.id]?.merged === true)
      expect(current().state.steps[readers[0]]?.status).toBe('failed')
      const dvRun = fork.find((run) => run.stepId === readers[0])
      if (!dvRun) throw Error('Missing DV fork run.')
      const dv = await observer.review.getResult({ stepRunId: dvRun.id })
      expect(await observer.review.getChecks(dv.ref)).toMatchObject([
        {
          check: { kind: 'json', artifact: 'dv_report', select: '$.errors' },
          status: 'failed',
          reason: 'Comparison failed.',
        },
      ])
      expect(current().state.steps[readers[1]]?.status).toBe('running')
      const merged = gitText('rev-parse', targetRef)
      expect(gitText('rev-list', '--parents', '--no-walk', merged)).toBe(
        `${merged} ${advance} ${revision}`,
      )
      expect(git('show', `${merged}:design.sv`).toString()).toBe(design)
      expect(gitText('show', `${merged}:unrelated.txt`)).toBe(
        'unrelated advance',
      )
      expect(existsSync(join(root, 'dv.json'))).toBe(false)
      expect(existsSync(join(root, 'lint.json'))).toBe(false)
      expect(state.results.get(producer.id).commit).toBe(merged)
      expect((await observer.review.getResult(result.ref)).approval).toEqual(
        approval,
      )
      releaseLint.resolve()
      await until(() => current().state.steps[readers[1]]?.status === 'waiting')
      const lintRun = fork.find((run) => run.stepId === readers[1])
      if (!lintRun) throw Error('Missing Lint fork run.')
      const lint = await observer.review.getResult({ stepRunId: lintRun.id })
      expect(await observer.review.getChecks(lint.ref)).toMatchObject([
        {
          check: { kind: 'json', artifact: 'lint_report', select: '$.errors' },
          status: 'passed',
        },
      ])
      await c.review.approve(lint.ref)
      expect(gitText('rev-parse', `${targetRef}^`)).toBe(merged)
      expect(existsSync(join(root, 'lint.json'))).toBe(true)
      expect(existsSync(join(root, 'dv.json'))).toBe(false)
      expect(current().state.execution.status).not.toBe('completed')
    } finally {
      releaseDV.resolve()
      releaseLint.resolve()
      await t.close()
    }
  },
  45000,
)

linux.each(['FIFO', 'waiting question'] as const)(
  'real RTL tool dispatches queued reports before ordinary work (%s)',
  async (mode) => {
    const waiting = mode === 'waiting question'
    const lanes = ['dv', 'lint'] as const
    const rtl = 'chip.chip'
    const clarification = 'Which reference should DV use?'
    const answer = 'Use the committed reference.'
    const reference = 'Committed queue probe input.\n'
    const report = {
      dv: Promise.withResolvers<void>(),
      lint: Promise.withResolvers<void>(),
    }
    const handle = {
      dv: Promise.withResolvers<void>(),
      lint: Promise.withResolvers<void>(),
    }
    const resume = Promise.withResolvers<void>()
    const opened = new Set<string>()
    const trace: string[] = []
    const prompts: string[] = []
    let inspectToolBoundary: () => void = () => {
      throw Error('RTL dispatched before the running tool was observed.')
    }
    let active = 0
    let peak = 0
    let connections = 0
    let release = () => {}
    // The supervised tool blocks on a local socket, not on timing or a
    // mocked tool reply. EOF or its own deadline also unblocks cleanup.
    const barrier = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          connections++
          release = () => {
            socket.write('release\n')
          }
        },
        data() {},
      },
    })
    const command = `/bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/${barrier.port} || exit 1; echo queue-probe-ready; read -r -t 30 permit <&3 || exit 2; test "$permit" = release || exit 3; echo queue-probe-completed'`
    const t = await setup(
      command,
      '    cwd: .\nexecution:\n  max_parallel_worktrees: 3\n',
      step,
      false,
      '',
      async ({ prompt }) => {
        const request = JSON.parse(prompt)
        if (request.step !== rtl) {
          const lane = lanes.find((id) => request.step === `${id}.${id}`)
          if (!lane) throw Error('Unexpected reporting step.')
          if (opened.has(lane)) return reply
          opened.add(lane)
          await report[lane].promise
          return {
            ...reply,
            text: `Q3_TOOL ${JSON.stringify({
              tool: 'create_ticket',
              recipient: rtl,
              title: `${lane} queue probe`,
              content: `Investigate the ${lane} finding.`,
              artifacts: ['reference'],
            })}`,
          }
        }
        inspectToolBoundary()
        peak = Math.max(peak, ++active)
        try {
          if (request.kind === 'invocation') {
            expect(request.assignment.task_id).toBe('draft')
            trace.push('ordinary')
            return reply
          }
          const lane = lanes.find(
            (id) => request.assignment.requester === `${id}.${id}`,
          )
          if (!lane) throw Error('Missing queue assignment.')
          prompts.push(prompt)
          if (trace.includes(lane)) {
            if (!waiting || lane !== 'dv' || trace.includes('dv-resumed'))
              throw Error('Unexpected repeated ticket dispatch.')
            trace.push('dv-resumed')
            await resume.promise
          } else {
            trace.push(lane)
            await handle[lane].promise
            if (waiting && lane === 'dv')
              return {
                ...reply,
                text: JSON.stringify({
                  content: clarification,
                  question: { to: 'User', blocking: true },
                }),
              }
          }
          return {
            ...reply,
            text: JSON.stringify({ content: `Reviewed ${lane} reference.` }),
          }
        } finally {
          active--
        }
      },
    ).catch((error) => {
      barrier.stop(true)
      throw error
    })
    try {
      const { c, observer, root, git, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      writeFileSync(join(root, 'reference.txt'), reference)
      git('add', 'reference.txt')
      git('commit', '-qm', 'Queue probe reference')
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Real tool queue fixture\n'
      for (const lane of lanes) {
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'step', id: lane },
          content: step
            .replaceAll('report', `${lane}_proof`)
            .replace('outputs:', 'inputs: [reference]\noutputs:')
            .replace('      write:', '      read: [reference]\n      write:'),
        })
        await c.workflow.createDefinition({
          key: { ...flow, kind: 'stage', id: lane },
          content: `${header}steps: [${lane}]
---
<!-- SYSTEM PROMPT -->
Report the finding from this checkout.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      const key = { ...flow, kind: 'flow' } as const
      const doc = await c.workflow.getDefinition(key)
      await c.workflow.saveDefinition({
        key,
        revision: doc.revision,
        content: `${header}stages: [chip, dv, lint]
sources:
  reference: {paths: [reference.txt]}
---
`,
      })
      const ownerKey = { ...flow, kind: 'step' } as const
      const ownerDoc = await c.workflow.getDefinition(ownerKey)
      await c.workflow.saveDefinition({
        key: ownerKey,
        revision: ownerDoc.revision,
        content: step
          .replace('outputs:', 'inputs: [reference]\noutputs:')
          .replace(
            '  - draft:',
            '  - hold: {type: tool, tool: lint, read: [reference]}\n  - draft:',
          ),
      })
      await t.trust()
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      const liveTool = () =>
        state.tools.live().find((call) => call.executionId === executionId)
      await until(() => opened.size === 2 && connections === 1 && !!liveTool())
      const call = liveTool()
      const owner = current().runs.find((run) => run.stepId === rtl)
      if (!call || !owner) throw Error('Missing running RTL tool.')
      expect(call).toMatchObject({ stepId: rtl, worktree: owner.worktree })
      const invocations = () => state.tools.invocations(owner.id)
      const hold = {
        id: call.taskInvocationId,
        taskId: 'hold',
        toolCallIds: [call.id],
      }
      const ordinaryHeld = () =>
        expect(invocations().map(({ taskId }) => taskId)).toEqual(['hold'])
      inspectToolBoundary = () => {
        expect(state.tools.call(call.id).status).toBe('completed')
        expect(invocations()[0]).toMatchObject({ ...hold, status: 'completed' })
      }
      const thread = (lane: (typeof lanes)[number]) =>
        state.tickets
          .all()
          .find(({ ticket }) => ticket.title === `${lane} queue probe`)
      for (const lane of lanes) {
        report[lane].resolve()
        await until(() => !!thread(lane)?.ticket.queuedAt)
        expect(liveTool()?.id).toBe(call.id)
        expect(invocations()).toMatchObject([{ ...hold, status: 'running' }])
        expect(trace).toEqual([])
        ordinaryHeld()
      }
      const first = thread('dv')
      const second = thread('lint')
      const issue = first?.questions[0]
      if (!first || !second || !issue) throw Error('Missing queued reports.')
      const reporterWorktrees = new Set([owner.worktree])
      for (const [lane, { ticket }] of [
        ['dv', first],
        ['lint', second],
      ] as const) {
        const reporter = state.executions.run(ticket.context.stepRunId)
        expect(reporter).toMatchObject({
          stepId: `${lane}.${lane}`,
          executionId,
          workId: ticket.context.workId,
          revision: ticket.context.revision,
        })
        reporterWorktrees.add(reporter.worktree)
        expect(
          git('-C', reporter.worktree, 'rev-parse', 'HEAD').toString().trim(),
        ).toBe(reporter.revision)
      }
      expect(reporterWorktrees.size).toBe(3)
      expect(state.tickets.stepQueue(executionId)).toMatchObject([
        { id: first.ticket.id, stepId: rtl, status: 'pending' },
        { id: second.ticket.id, stepId: rtl, status: 'pending' },
      ])
      release()
      await until(() => trace.includes('dv'))
      expect(trace).toEqual(['dv'])
      ordinaryHeld()
      handle.dv.resolve()
      await until(() => trace.includes('lint'))
      expect(trace).toEqual(['dv', 'lint'])
      const question = thread('dv')?.questions.find(
        (q) => q.content === clarification,
      )
      if (waiting) {
        expect(question).toMatchObject({ status: 'open', blocking: true })
        expect(thread('dv')?.ticket.status).toBe('in-progress')
      } else {
        expect(thread('dv')?.ticket.status).toBe('resolved')
      }
      ordinaryHeld()
      handle.lint.resolve()
      await until(() => thread('lint')?.ticket.status === 'resolved')
      if (waiting) {
        if (!question) throw Error('Missing blocking clarification.')
        expect(trace).toEqual(['dv', 'lint'])
        expect(thread('dv')?.ticket.needsUserReply).toBe(true)
        ordinaryHeld()
        const { id: answerId } = await c.tickets.submitAnswer({
          questions: [
            {
              questionId: question.id,
              workId: question.context.workId,
              revision: question.context.revision,
            },
          ],
          content: answer,
        })
        await until(() => trace.includes('dv-resumed'))
        expect(trace).toEqual(['dv', 'lint', 'dv-resumed'])
        ordinaryHeld()
        expect(JSON.parse(prompts[2] ?? '{}')).toMatchObject({
          discussion: { replyTo: issue.messageId },
          continuation: {
            checkpoint: {
              ticket_id: first.ticket.id,
              message_id: issue.messageId,
              question_id: question.id,
            },
            completed_tool_calls: [],
            new_answers: [
              {
                question_id: question.id,
                answer_id: answerId,
                content: answer,
              },
            ],
          },
        })
        resume.resolve()
      }
      await until(() => current().state.steps[rtl]?.status === 'waiting')
      expect(trace).toEqual([
        'dv',
        'lint',
        ...(waiting ? ['dv-resumed'] : []),
        'ordinary',
      ])
      expect(thread('dv')?.ticket.status).toBe('resolved')
      expect(peak).toBe(1)
      for (const [index, prompt] of prompts.entries()) {
        const { ticket } = index === 1 ? second : first
        expect(JSON.parse(prompt)).toMatchObject({
          flow_execution_id: executionId,
          work_id: ticket.context.workId,
          assignment: {
            ticket_id: ticket.id,
            step_run_id: ticket.context.stepRunId,
          },
          workspace: { head_revision: ticket.context.revision },
          discussion: {
            investigation: {
              inputs: [{ artifactId: 'reference', content: reference }],
            },
          },
        })
      }
      expect(connections).toBe(1)
      expect(invocations()).toMatchObject([
        { ...hold, status: 'completed' },
        { taskId: 'draft', status: 'completed' },
      ])
      expect((await observer.tools.readLog(call.id)).text).toBe(
        'queue-probe-ready\nqueue-probe-completed\n',
      )
    } finally {
      for (const lane of lanes) {
        report[lane].resolve()
        handle[lane].resolve()
      }
      resume.resolve()
      barrier.stop(true)
      await t.close()
    }
  },
  45000,
)

type InspectionCase =
  | 'ordinary'
  | 'nested'
  | 'web'
  | 'unknown'
  | 'writable'
  | 'script'
  | 'uncited'
  | 'child-action'
  | 'recursive'
  | 'oversize'
  | 'json'
  | 'json-hold'
  | 'json-invalid'
  | 'json-expansion'
  | 'hold'
  | 'hold-return'
  | 'drift'
  | 'interrupt'

const inspectionCases: [string, InspectionCase][] = [
  [
    'narrowed STEP session restores a waiting task after a wider ticket pass',
    'ordinary',
  ],
  [
    'STEP investigation child restores the waiting ordinary invocation without history leaks',
    'nested',
  ],
  [
    'project server isolates STEP web history across parent and child investigation phases',
    'web',
  ],
  ['STEP investigation holds resume only the pending child phase', 'hold'],
  [
    'STEP investigation holds resume only the pending child phase (return)',
    'hold-return',
  ],
  ['STEP investigation interruption does not replay the child', 'interrupt'],
  ['STEP investigation rejects input drift while held', 'drift'],
  ['STEP investigation returns sanitized schema-valid JSON unchanged', 'json'],
  ['STEP investigation resumes with sanitized schema-valid JSON', 'json-hold'],
  ['STEP investigation rejects invalid child JSON schema', 'json-invalid'],
  [
    'STEP investigation rejects redacted JSON over the byte limit',
    'json-expansion',
  ],
]
for (const mode of [
  'unknown',
  'writable',
  'script',
  'uncited',
  'child-action',
  'recursive',
  'oversize',
] as const)
  inspectionCases.push([
    `STEP investigation rejects unsafe or recursive child requests (${mode})`,
    mode,
  ])

linux.each(inspectionCases)(
  '%s',
  async (_title, mode) => {
    const rtl = 'chip.chip'
    const source = 'scope-marker RTL_ONLY_PAYLOAD'
    const lint = 'scope-marker LINT_REPORT_PAYLOAD'
    const summary = 'RTL_DERIVED_SUMMARY: reset requires review.'
    const finding = 'RTL_DERIVED_REPLY: the reset path is suspect.'
    const decision = 'Continue with the lint report only.'
    const pending = 'May I continue reviewing the lint report?'
    const ticketTitle = 'Review RTL from the reporter checkout'
    const nested = mode !== 'ordinary'
    const withMemory = mode === 'nested'
    const web = mode === 'web' ? webFixture() : undefined
    const continuations: string[] = []
    const rationale = 'The previous reset design favored predictable startup.'
    const held = mode === 'hold' || mode === 'drift'
    const holdReturn = mode === 'hold-return' || mode === 'json-hold'
    const jsonChild = mode.startsWith('json')
    const childSchema = {
      type: 'object',
      required: ['note'],
      properties: { note: { type: 'string' } },
      additionalProperties: false,
    }
    const rawJson = '{"note":"token=x"}'
    const sanitizedJson = '{"note":"token=[redacted]"}'
    const expansionJson = JSON.stringify({ note: 'token=x '.repeat(650) })
    const stagePrompt = 'Apply the role: captured inspection reviewer.'
    const stageProse = 'HUMAN_ONLY_STAGE_PROSE'
    const childFinding =
      'CHILD_RESULT: lint report mentions no reset violation.'
    const childDerived = 'CHILD_DERIVED_SUMMARY: no lint finding.'
    const childPrompt = 'Inspect the lint report with your own instructions.'
    const available = [
      { invocation: 'inspect', task_id: 'inspect' },
      { invocation: 'finish', task_id: 'inspect' },
    ]
    const tool = (call: object) => `Q3_TOOL ${JSON.stringify(call)}`
    const readLint = tool({ tool: 'read', path: 'lint.txt' })
    const ask = tool({ tool: 'ask', recipient: 'User', content: pending })
    const list = tool({ tool: 'list' })
    const search = tool({ tool: 'search', query: 'scope-marker' })
    const readRTL = tool({ tool: 'read', path: 'rtl.sv' })
    const replies = [readLint, ask, list, search, readRTL, reply.text]
    const narrow: string[] = []
    const wide: string[] = []
    const children: string[] = []
    const resumed: string[] = []
    const ticketModels: string[][] = []
    const sendReport = Promise.withResolvers<void>()
    const finishPass = Promise.withResolvers<void>()
    const finishChild = Promise.withResolvers<void>()
    const finishParent = Promise.withResolvers<void>()
    let childAborted = false
    let reported = false
    let rationaleReads = 0
    const t = await setup(
      '/bin/true',
      `    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n${
        held || holdReturn
          ? `  llm_budget: {amount: ${held ? 4 : 5}, currency: USD}\n`
          : ''
      }`,
      step,
      false,
      '',
      async ({
        prompt,
        signal,
        connectionId,
        modelId,
        variant,
        nativeRead,
        nativeWeb,
        promptKind,
      }) => {
        const context = JSON.parse(prompt)
        if (context.step === 'dv.dv') {
          if (reported) return reply
          reported = true
          await sendReport.promise
          return {
            ...reply,
            text: tool({
              tool: 'create_ticket',
              recipient: rtl,
              title: ticketTitle,
              content: 'Investigate the shared RTL input.',
              artifacts: nested ? ['rtl', 'lint_report'] : ['rtl'],
            }),
          }
        }
        if (context.step !== rtl) throw Error('Unexpected model actor.')
        if (
          context.kind === 'invocation' &&
          context.assignment.run_entry === 'recall'
        )
          return {
            ...reply,
            text:
              rationaleReads++ === 0
                ? tool({ tool: 'read', path: 'uncited.txt' })
                : rationale,
          }
        if (context.kind === 'ticket') {
          ticketModels.push([connectionId, modelId, variant ?? 'Default'])
          if (context.assignment.task_id === 'inspect') {
            if (web) {
              expect(nativeWeb).toBeUndefined()
              expect(nativeRead).toBeUndefined()
              expect(promptKind).toBeUndefined()
              expect(context).not.toHaveProperty('web_history')
              expect(prompt).not.toContain(web.result('parent'))
            }
            children.push(prompt)
            if (mode === 'interrupt') {
              signal.addEventListener(
                'abort',
                () => {
                  childAborted = true
                  finishChild.resolve()
                },
                { once: true },
              )
            }
            await finishChild.promise
            return {
              ...reply,
              text:
                mode === 'child-action'
                  ? tool({ tool: 'write', path: 'rtl.sv', content: 'No write' })
                  : mode === 'oversize'
                    ? 'x'.repeat(8193)
                    : mode === 'json-invalid'
                      ? '{"note":42}'
                      : mode === 'json-expansion'
                        ? expansionJson
                        : jsonChild
                          ? rawJson
                          : childFinding,
            }
          }
          if (web) {
            expect(nativeWeb).toBe(true)
            expect(promptKind).toBe('ticket-step')
            const phase = context.inspection ? 'resumed' : 'parent'
            if (context.web_history) {
              expect(context.web_history).toEqual(web.history(phase))
              expect(prompt).not.toContain(
                web.result(phase === 'parent' ? 'resumed' : 'parent'),
              )
              continuations.push(phase)
              return {
                ...reply,
                text: JSON.stringify(
                  context.inspection
                    ? { content: `${summary}\n${finding}\n${childDerived}` }
                    : { tool: 'run_task', invocation: 'inspect' },
                ),
              }
            }
            expect(prompt).not.toContain(web.result('parent'))
            expect(prompt).not.toContain(web.result('resumed'))
          }
          if (context.inspection) {
            resumed.push(prompt)
            await finishParent.promise
            if (web) return web.propose('resumed')
            return {
              ...reply,
              text:
                mode === 'recursive'
                  ? JSON.stringify({ tool: 'run_task', invocation: 'inspect' })
                  : JSON.stringify({
                      content: `${summary}\n${finding}\n${childDerived}`,
                    }),
            }
          }
          wide.push(prompt)
          if (wide.length !== 1) throw Error('Unexpected ticket redispatch.')
          await finishPass.promise
          if (web) return web.propose('parent')
          return {
            ...reply,
            text: nested
              ? JSON.stringify({
                  tool: 'run_task',
                  invocation:
                    mode === 'unknown'
                      ? 'unlisted'
                      : mode === 'writable'
                        ? 'draft'
                        : mode === 'script' || mode === 'uncited'
                          ? mode
                          : 'inspect',
                })
              : JSON.stringify({ content: `${summary}\n${finding}` }),
          }
        }
        if (context.assignment.run_entry === 'finish') {
          expect(prompt).not.toContain(source)
          expect(prompt).not.toContain(summary)
          expect(prompt).not.toContain(childFinding)
          return jsonChild ? { ...reply, text: '{"note":"done"}' } : reply
        }
        const text = replies[narrow.length]
        if (text === undefined) throw Error('Unexpected narrow turn.')
        narrow.push(prompt)
        return { ...reply, text }
      },
      web?.transport,
    )
    const resultsSaved: string[] = []
    const persist = t.state.tickets.put.bind(t.state.tickets)
    const ticketWrites = jsonChild
      ? spyOn(t.state.tickets, 'put').mockImplementation((thread) => {
          const result = thread.discussion?.[0]?.inspection?.result
          if (result !== undefined) resultsSaved.push(result)
          persist(thread)
        })
      : undefined
    try {
      const { c, observer, root, git, state } = t
      const home = join(root, 'user')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'config.yaml'),
        'llm: {connections: {team: {provider: openai, models: {vendor/model: {}}}}}',
      )
      writeFileSync(join(root, 'rtl.sv'), `${source}\n`)
      writeFileSync(join(root, 'lint.txt'), `${lint}\n`)
      if (nested) {
        writeFileSync(join(root, 'uncited.txt'), 'UNCITED_INPUT\n')
        git('add', 'uncited.txt')
      }
      git('add', 'rtl.sv', 'lint.txt')
      git('commit', '-qm', 'Scope fixture inputs')
      const header =
        '---\nschema_version: 1\nversion: "1.0.0"\ndescription: Narrow session fixture\n'
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'step', id: 'dv' },
        content: step.replaceAll('report', 'proof'),
      })
      await c.workflow.createDefinition({
        key: { ...flow, kind: 'stage', id: 'dv' },
        content: `${header}steps: [dv]
---
<!-- SYSTEM PROMPT -->
Report the finding in this checkout.
<!-- /SYSTEM PROMPT -->
`,
      })
      if (nested) {
        const key = { ...flow, kind: 'stage' } as const
        const doc = await c.workflow.getDefinition(key)
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content: `${header}steps: [chip]
params:
  role: {type: string, default: captured inspection reviewer}
---
${stageProse}
<!-- SYSTEM PROMPT -->
Apply the role: {{role}}.
<!-- /SYSTEM PROMPT -->
`,
        })
      }
      const flowKey = { ...flow, kind: 'flow' } as const
      const flowDoc = await c.workflow.getDefinition(flowKey)
      await c.workflow.saveDefinition({
        key: flowKey,
        revision: flowDoc.revision,
        content: `${header}stages: [chip, dv]
sources:
  rtl: {paths: [rtl.sv]}
  lint_report: {paths: [lint.txt]}
${nested ? '  uncited: {paths: [uncited.txt]}\n' : ''}---
`,
      })
      for (const [id, inputs, read] of [
        [
          'chip',
          nested ? 'rtl, lint_report, uncited' : 'rtl, lint_report',
          'lint_report',
        ],
        [
          'dv',
          nested ? 'rtl, lint_report' : 'rtl',
          nested ? 'rtl, lint_report' : 'rtl',
        ],
      ] as const) {
        const key =
          id === 'chip'
            ? ({ ...flow, kind: 'step' } as const)
            : ({ ...flow, kind: 'step', id } as const)
        const doc = await c.workflow.getDefinition(key)
        let content = doc.content
          .replace('outputs:', `inputs: [${inputs}]\noutputs:`)
          .replace('      write:', `      read: [${read}]\n      write:`)
        if (nested && id === 'chip') {
          if (web)
            content = content.replace(
              'gate: manual',
              'gate: manual\ninternet_access: true',
            )
          if (jsonChild)
            writeFileSync(
              join(dirname(doc.path), 'inspection.json'),
              JSON.stringify(childSchema),
            )
          content = content
            .replace(
              '\npass:',
              `\n  - inspect: {type: llm, output_format: ${jsonChild ? 'json, output_schema: inspection.json' : 'text'}, read: [lint_report]}
  - uncited: {type: llm, output_format: text, read: [uncited]}
  - script: {type: tool, tool: lint, read: [lint_report]}
run:
${withMemory ? '  - uncited: {as: recall, next: draft}\n' : ''}  - draft: {next: finish}
  - inspect
  - uncited
  - script
  - inspect: {as: finish}
pass:`,
            )
            .replace('Review the task.', childPrompt)
            .concat(
              '<!-- uncited -->\nInspect the uncited input.\n<!-- /uncited -->\n',
            )
        }
        await c.workflow.saveDefinition({
          key,
          revision: doc.revision,
          content,
        })
      }
      if (nested)
        for (const check of await c.tools.check())
          if (check.status === 'untrusted')
            await c.workspace.trustExternalSource(check.source, check.revision)
      const executionId = await t.start()
      const current = () => state.executions.get(executionId)
      const taskThread = () =>
        state.tickets
          .all()
          .find(({ questions }) => questions.some((q) => q.content === pending))
      const investigation = () =>
        state.tickets.all().find(({ ticket }) => ticket.title === ticketTitle)
      await until(() => reported && !!taskThread()?.questions[0])
      const question = taskThread()?.questions[0]
      if (!question) throw Error('Missing waiting invocation question.')
      const run = state.executions.run(question.context.stepRunId)
      const notRecall = ({ declarationId }: { declarationId: string | null }) =>
        declarationId !== 'recall'
      const invocations = () =>
        state.tools.invocations(run.id).filter(notRecall)
      await until(() => invocations()[0]?.status === 'waiting')
      const [invocation] = invocations()
      if (!invocation) throw Error('Missing waiting invocation.')
      expect(invocation.waitingQuestion).toMatchObject({
        questionId: question.id,
        ticketId: question.ticketId,
      })
      expect(narrow).toHaveLength(2)
      if (withMemory)
        state.models.setStepSelection(executionId, run.stepId, {
          model: 'alternate/parent',
          variant: 'high',
        })
      sendReport.resolve()
      await until(() => wide.length === 1)
      const assignment = investigation()?.ticket
      if (!assignment) throw Error('Missing persisted report.')
      const reporter = state.executions.run(assignment.context.stepRunId)
      expect(reporter.worktree).not.toBe(run.worktree)
      expect(invocations()[0]?.status).toBe('waiting')
      expect((await observer.tickets.getQuestion(question.id)).status).toBe(
        'open',
      )
      expect(narrow).toHaveLength(2)
      const first = JSON.parse(narrow[0] ?? '{}')
      expect(first.step_session_id).toMatch(/^[a-f0-9-]{36}$/)
      expect(JSON.parse(wide[0] ?? '{}')).toMatchObject({
        step: rtl,
        kind: 'ticket',
        flow_execution_id: executionId,
        step_session_id: first.step_session_id,
        work_id: reporter.workId,
        workspace: { head_revision: reporter.revision },
        access: { read: nested ? ['rtl', 'lint_report'] : ['rtl'], write: [] },
        assignment: { ticket_id: assignment.id, step_run_id: reporter.id },
        discussion: {
          investigation: {
            inputs: expect.arrayContaining([
              expect.objectContaining({
                artifactId: 'rtl',
                content: `${source}\n`,
              }),
            ]),
          },
        },
      })
      const invocationsOverIPC = async () =>
        (
          await observer.execution.listInvocations({ stepRunId: run.id })
        ).items.filter(notRecall)
      if (withMemory) {
        const origin = state.tools
          .invocations(run.id)
          .find(({ declarationId }) => declarationId === 'recall')
        expect(rationaleReads).toBe(2)
        expect(origin?.status).toBe('completed')
        const parent = JSON.parse(wide[0] ?? '{}')
        expect(parent.historical_findings.items).toMatchObject([
          {
            step: rtl,
            invocation_id: origin?.id,
            origin_head_revision: run.revision,
            response: rationale,
          },
        ])
        expect(wide[0]).not.toContain('UNCITED_INPUT')
        expect(parent.access.read).not.toContain('uncited')
      }
      if (nested) {
        const parent = JSON.parse(wide[0] ?? '{}')
        expect(parent.assignment.available_tasks).toEqual(available)
        expect(parent.access.tools).toEqual(['ask', 'run_task'])
        expect(parent.discussion.investigation.inputs).toMatchObject([
          { artifactId: 'rtl', content: `${source}\n` },
          { artifactId: 'lint_report', content: `${lint}\n` },
        ])
      }
      if (withMemory)
        state.models.setStepSelection(executionId, run.stepId, {
          model: 'alternate/child',
          variant: null,
        })
      finishPass.resolve()
      async function releaseBudget(expectedChildren: number) {
        await until(() => investigation()?.discussion?.[0]?.status === 'budget')
        expect(children).toHaveLength(expectedChildren)
        expect(resumed).toHaveLength(0)
        const budget = await observer.usage.getBudget({
          owner: 'execution',
          executionId,
        })
        if (budget?.owner !== 'execution' || !budget.held)
          throw Error('Expected an execution budget hold.')
        if (mode === 'drift')
          writeFileSync(
            join(reporter.worktree, 'lint.txt'),
            'Changed while held\n',
          )
        await c.usage.increaseBudget({
          executionId,
          ticketId: budget.ticketId,
          revision: budget.revision,
          newLimit: 100,
        })
      }
      if (held) await releaseBudget(0)
      if (
        mode === 'nested' ||
        web ||
        mode === 'hold' ||
        mode === 'hold-return' ||
        mode === 'interrupt' ||
        mode === 'recursive' ||
        mode === 'child-action' ||
        mode === 'oversize' ||
        jsonChild
      ) {
        await until(() => children.length === 1)
        const child = JSON.parse(children[0] ?? '{}')
        expect(child).toMatchObject({
          kind: 'ticket',
          step: rtl,
          step_session_id: first.step_session_id,
          flow_execution_id: executionId,
          work_id: reporter.workId,
          workspace: { head_revision: reporter.revision },
          access: { read: ['lint_report'], write: [], tools: [], contacts: [] },
          assignment: {
            step_run_id: reporter.id,
            ticket_id: assignment.id,
            task_id: 'inspect',
            run_entry: 'inspect',
            system_prompt: stagePrompt,
            prompt: childPrompt,
            output_format: jsonChild ? 'json' : 'text',
            inputs: [
              {
                artifact_id: 'lint_report',
                files: [{ path: 'lint.txt', content: `${lint}\n` }],
              },
            ],
          },
        })
        expect(Object.keys(child.workspace.input_fingerprints)).toEqual([
          'lint_report',
        ])
        expect(child.assignment.invocation_id).not.toBe(invocation.id)
        expect(child.history).toBeUndefined()
        expect(child.discussion).toBeUndefined()
        expect(child.evidence).toBeUndefined()
        expect(child.historical_findings).toBeUndefined()
        for (const marker of [
          source,
          'rtl.sv',
          'UNCITED_INPUT',
          ticketTitle,
          pending,
          summary,
          rationale,
          stageProse,
          '{{role}}',
        ])
          expect(children[0]).not.toContain(marker)
        if (jsonChild)
          expect(child.assignment.output_schema).toEqual(childSchema)
        expect(await invocationsOverIPC()).toMatchObject([
          { id: invocation.id, status: 'waiting' },
        ])
        if (withMemory)
          state.models.setStepSelection(executionId, run.stepId, null)
        if (mode === 'interrupt') {
          await c.execution.pause(executionId)
          expect(childAborted).toBe(true)
          await c.execution.resume(executionId)
        } else finishChild.resolve()
      }
      if (holdReturn) await releaseBudget(1)
      const completedChild =
        mode === 'nested' ||
        !!web ||
        mode === 'hold' ||
        holdReturn ||
        mode === 'json'
      if (completedChild || mode === 'recursive') {
        await until(() => resumed.length === 1)
        if (withMemory)
          expect(ticketModels).toEqual([
            ['alternate', 'parent', 'high'],
            ['alternate', 'child', 'Default'],
            ['team', 'vendor/model', 'Default'],
          ])
        const active = await observer.tickets.getTicket(assignment.id)
        expect(active.discussionTurns).toBe(0)
        expect(active.status).toBe('in-progress')
        for (const exposed of [
          active,
          await observer.tickets.getQuestion(assignment.openQuestions[0] ?? ''),
          await observer.tickets.listMessages({ ticketId: assignment.id }),
        ])
          expect(JSON.stringify(exposed)).not.toContain(
            jsonChild ? 'token=[redacted]' : childFinding,
          )
        if (jsonChild) {
          const result = JSON.parse(resumed[0] ?? '{}').inspection.result
          expect(result).toBe(sanitizedJson)
          expect(JSON.parse(result)).toEqual({ note: 'token=[redacted]' })
          expect(resultsSaved.length).toBeGreaterThan(0)
          expect(new Set(resultsSaved)).toEqual(new Set([sanitizedJson]))
          expect(resumed[0]).not.toContain('token=x')
        }
        finishParent.resolve()
      }
      if (nested && !completedChild) {
        await until(() => !!investigation()?.ticket.escalation)
        const failed = await observer.tickets.getTicket(assignment.id)
        const transcript = await observer.tickets.listMessages({
          ticketId: assignment.id,
        })
        expect(failed.discussionTurns).toBe(0)
        expect(failed.proposal).toBeUndefined()
        if (mode === 'interrupt')
          expect(failed.escalation?.reason).toContain('interrupted')
        expect(JSON.stringify(transcript)).not.toContain(childFinding)
        expect(JSON.stringify(failed)).not.toContain('inspection')
        expect(wide).toHaveLength(1)
        expect(resumed).toHaveLength(mode === 'recursive' ? 1 : 0)
        expect(children).toHaveLength(
          jsonChild ||
            ['interrupt', 'recursive', 'child-action', 'oversize'].includes(
              mode,
            )
            ? 1
            : 0,
        )
        expect(await invocationsOverIPC()).toMatchObject([
          { id: invocation.id, status: 'waiting' },
        ])
        expect((await observer.tickets.getQuestion(question.id)).status).toBe(
          'open',
        )
        expect(narrow).toHaveLength(2)
        expect(
          (await observer.execution.listStepRuns({ executionId })).items,
        ).toHaveLength(2)
        expect(readFileSync(join(reporter.worktree, 'rtl.sv'), 'utf8')).toBe(
          `${source}\n`,
        )
        if (jsonChild) expect(resultsSaved).toEqual([])
        if (mode === 'json-expansion') {
          expect(Buffer.byteLength(expansionJson)).toBeLessThanOrEqual(8192)
          expect(
            Buffer.byteLength(
              expansionJson.replaceAll('token=x', 'token=[redacted]'),
            ),
          ).toBeGreaterThan(8192)
        }
        return
      }
      await until(() => investigation()?.ticket.status === 'resolved')
      expect(JSON.stringify(investigation()?.messages)).toContain(finding)
      expect(JSON.stringify(investigation()?.resolutions)).toContain(summary)
      expect(invocations()[0]?.status).toBe('waiting')
      if (nested) {
        expect(wide).toHaveLength(1)
        expect(children).toHaveLength(1)
        expect(resumed).toHaveLength(1)
        expect(JSON.parse(resumed[0] ?? '{}')).toMatchObject({
          step_session_id: first.step_session_id,
          work_id: reporter.workId,
          access: { read: ['rtl', 'lint_report'], tools: ['ask'], write: [] },
          inspection: {
            invocation: 'inspect',
            result: jsonChild ? sanitizedJson : childFinding,
          },
        })
        expect(resumed[0]).toContain(source)
        if (withMemory)
          expect(JSON.parse(resumed[0] ?? '{}').historical_findings).toEqual(
            JSON.parse(wide[0] ?? '{}').historical_findings,
          )
        const published = await observer.tickets.getTicket(assignment.id)
        expect(published.discussionTurns).toBe(1)
        expect(published.proposal).toBeUndefined()
        expect(JSON.stringify(published)).not.toContain(childFinding)
        const transcript = JSON.stringify(
          await observer.tickets.listMessages({ ticketId: assignment.id }),
        )
        expect(transcript).not.toContain(childFinding)
        expect(transcript).not.toContain(rationale)
        expect(transcript).not.toContain('token=[redacted]')
        expect(transcript).toContain(childDerived)
        const calls = (
          await observer.usage.listCalls({ scope: 'project', executionId })
        ).items.filter(
          (call) =>
            call.owner === 'step' &&
            call.stepId === rtl &&
            call.stepRunId === reporter.id &&
            call.taskInvocationId.startsWith('discussion:'),
        )
        const count = web ? 5 : 3
        expect(calls).toHaveLength(count)
        expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(
          count,
        )
        expect(calls).toContainEqual(
          expect.objectContaining({
            taskInvocationId: `discussion:${JSON.parse(children[0] ?? '{}').assignment.invocation_id}`,
          }),
        )
        if (web) {
          const names = ['parent', 'resumed']
          expect(continuations).toEqual(names)
          expect(web.sends).toEqual(names)
          expect(web.dns).toEqual(names.map(() => 'reference.example.com'))
          for (const binding of web.receipts(root, state, names)) {
            expect(transcript).not.toContain(
              web.result(binding.callId.slice('call_'.length)),
            )
            expect(calls).toContainEqual(
              expect.objectContaining({
                requestId: binding.requestId,
                stepRunId: binding.stepRunId,
              }),
            )
          }
        }
      }
      await c.tickets.submitAnswer({
        questions: [
          {
            questionId: question.id,
            workId: run.workId,
            revision: run.revision,
          },
        ],
        content: decision,
      })
      await until(() => current().state.steps[rtl]?.status === 'waiting')
      expect(narrow).toHaveLength(replies.length)
      expect(invocations()[0]).toMatchObject({
        id: invocation.id,
        status: 'completed',
      })
      expect(
        invocations()
          .slice(1)
          .map(({ declarationId, status }) => ({ declarationId, status })),
      ).toEqual(
        nested ? [{ declarationId: 'finish', status: 'completed' }] : [],
      )
      const history = [
        { text: readLint, feedback: { result: `${lint}\n` } },
        {
          text: ask,
          feedback: {
            result: {
              questionId: question.id,
              ticketId: question.ticketId,
              status: 'answered',
              answer: decision,
              author: { type: 'user' },
            },
          },
        },
        { text: list, feedback: { result: ['lint.txt'] } },
        {
          text: search,
          feedback: { result: [{ path: 'lint.txt', line: 1, text: lint }] },
        },
        {
          text: readRTL,
          feedback: { error: 'Invalid or unauthorized tool request.' },
        },
      ]
      for (const [index, prompt] of narrow.entries()) {
        const context = JSON.parse(prompt)
        expect(context).toMatchObject({
          kind: 'invocation',
          step: rtl,
          step_session_id: first.step_session_id,
          flow_execution_id: executionId,
          work_id: run.workId,
          workspace: { head_revision: run.revision },
          access: { read: ['lint_report'] },
          assignment: { step_run_id: run.id, invocation_id: invocation.id },
        })
        for (const text of [
          source,
          summary,
          finding,
          childFinding,
          childDerived,
          'token=[redacted]',
          assignment.id,
        ])
          expect(prompt).not.toContain(text)
        if (index >= 2) expect(context.history).toEqual(history.slice(0, index))
      }
    } finally {
      sendReport.resolve()
      finishPass.resolve()
      finishChild.resolve()
      finishParent.resolve()
      try {
        await t.close()
      } finally {
        ticketWrites?.mockRestore()
      }
    }
  },
  45000,
)
