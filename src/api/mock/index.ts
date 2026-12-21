import type { ProjectClient, ProjectLauncher } from '../client'
import type { ApiErrorCode } from '../error'
import type { ProblemDetails } from '../problems'
import type { ClientEvent, ConnectionState, ProjectSnapshot } from '../sync'
import type { StepInstanceId } from '../workflow'
import { assistant, respond, tickets } from './conversations'
import { begin, execution, refresh, seed, setRun } from './execution'
import { now } from './fixtures/uart'
import { artifacts, review } from './review'
import { clearSessionSettings, connections, settings } from './settings'
import { fail, need, type Scenario, State, same } from './state'
import { problems, tools, workspace } from './tools'
import { summary, usage } from './usage'
import { summaries, workflow } from './workflow'

export type { Scenario } from './state'

const info = (s: State) => ({
  id: s.root,
  path: s.root,
  name: s.root.split('/').at(-1) || 'demo',
})
function snapshot(
  s: State,
  access: ProjectSnapshot['access'],
): ProjectSnapshot {
  const selected = s.selected
  return {
    revision: s.revision,
    project: info(s),
    session: s.session,
    access,
    selectedFlow: selected
      ? {
          flow: need(summaries(s).find((f) => same(f.key, selected))),
          validation: { valid: true, diagnostics: [] },
        }
      : null,
    hasExecutionHistory: !!s.executions.length,
    execution: s.current ?? null,
    pendingTickets: s.tickets
      .filter((t) => (t.needsUserReply || t.blocking) && t.status !== 'done')
      .map(
        ({
          id,
          title,
          flow,
          executionId,
          status,
          blocking,
          needsUserReply,
        }) => ({
          id,
          title,
          flow,
          executionId,
          status,
          blocking,
          needsUserReply,
        }),
      ),
    pendingApprovals: s.results
      .filter((r) => !r.approval && !r.repairStarted)
      .map(({ ref, stepId, gate, canApprove, outputs }) => ({
        ref,
        stepId,
        gate,
        canApprove: canApprove && access === 'manager',
        flow: need(outputs[0]).flow,
      })),
    tools: s.activeTools.map((c) => ({
      ...c,
      flow: need(s.executions.find((e) => e.execution.id === c.executionId))
        .execution.flow,
    })),
    assistantSessionId: s.conversation.id,
    usage: summary(s),
    problems: s.counts,
  }
}

// Only queries are available to observers. Validate before invoking a fixture.
const query = /^(get|list|validate|preview|read|resolveFlow$)/
function attach(s: State): ProjectClient {
  const sessionId = s.session.id
  let terminal: Extract<ClientEvent, { type: 'session.ended' }> | undefined
  const id = s.id('client')
  const access =
    s.manager || s.scenario === 'read-only' || s.scenario === 'review-read-only'
      ? 'read_only'
      : 'manager'
  if (access === 'manager') s.manager = id
  let closed = false
  const listeners = new Set<(e: ClientEvent) => void>()
  function close() {
    closed = true
    listeners.clear()
    s.listeners.delete(deliver)
    if (s.manager === id) s.manager = null
  }
  function deliver(e: ClientEvent) {
    if (closed) return
    if (terminal) {
      if (e.type !== 'connection.changed' || e.state !== 'connected') return
      e = terminal
      terminal = undefined
    }
    if (e.type === 'session.ended') {
      if (e.sessionId !== sessionId) return
      if (s.connection !== 'connected') {
        terminal = e
        return
      }
    } else if (sessionId !== s.session.id) return
    for (const fn of [...listeners]) {
      try {
        fn(structuredClone(e))
      } catch {
        // A broken subscriber cannot abort a command or silence other clients.
      }
    }
    if (e.type === 'session.ended') close()
  }
  s.listeners.add(deliver)
  function check(write = false) {
    if (closed || sessionId !== s.session.id || s.connection !== 'connected')
      fail('UNAVAILABLE', 'Client disconnected')
    if (write && s.ending) fail('CONFLICT', 'Session is ending')
    if (write && access === 'read_only')
      fail('PERMISSION_DENIED', 'Read-only client')
    if (write && s.reject) {
      const code = s.reject
      s.reject = null
      fail(code, 'Simulated rejection')
    }
  }
  // Clone at the client boundary so callers cannot mutate the shared project.
  function api<T extends object>(target: T): T {
    return new Proxy(target, {
      get(obj, key) {
        const method = Reflect.get(obj, key)
        if (typeof method !== 'function') return method
        return async (...args: unknown[]) => {
          check(!query.test(String(key)))
          const last = args.at(-1)
          if (
            last &&
            typeof last === 'object' &&
            'signal' in last &&
            last.signal instanceof AbortSignal
          ) {
            last.signal.throwIfAborted()
            args.pop()
          }
          const result = await Reflect.apply(method, obj, structuredClone(args))
          return structuredClone(result)
        }
      },
    })
  }
  return {
    info: { id, access },
    project: {
      info: info(s),
      session: structuredClone(s.session),
      async endSession(r) {
        check(true)
        if (r.sessionId !== s.session.id) fail('CONFLICT', 'Session changed')
        s.ending = true
        try {
          const current = s.current?.execution
          if (
            current &&
            ['running', 'waiting', 'blocked'].includes(current.status)
          ) {
            if (current.id !== r.pauseExecutionId)
              fail('CONFLICT', 'Confirm Pause and Exit')
            await execution(s).pause(current.id)
          } else if (r.pauseExecutionId) fail('CONFLICT', 'Execution changed')
          clearSessionSettings(s)
          s.previews.clear()
          s.manager = null
          s.session = { id: s.id('session'), startedAt: now }
          s.emit({ type: 'session.ended', sessionId })
        } finally {
          s.ending = false
        }
      },
    },
    workflow: api(workflow(s)),
    execution: api(execution(s)),
    review: api(review(s)),
    artifacts: api(artifacts(s)),
    assistant: api(assistant(s)),
    tickets: api(tickets(s)),
    settings: api(settings(s)),
    connections: api(connections(s)),
    usage: api(usage(s)),
    tools: api(tools(s)),
    problems: api(problems(s)),
    workspace: api(workspace(s)),
    get connectionState() {
      return closed ? 'disconnected' : s.connection
    },
    getSnapshot: async () => {
      check()
      return structuredClone(snapshot(s, access))
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close: async () => close(),
  }
}

export function createMockLauncher(scenario: Scenario = 'active') {
  const projects = new Map<string, State>()
  function create(root: string, mode: Scenario) {
    const state = new State(root, mode)
    const user = projects.values().next().value
    if (user) {
      state.layers.user = user.layers.user
      state.configs = user.configs
      state.connections = user.connections
    }
    state.settingsPeers = () => projects.values()
    seed(state)
    projects.set(root, state)
    return state
  }
  function reset(mode: Scenario = scenario) {
    for (const s of projects.values()) {
      s.connection = 'disconnected'
      s.publish({ type: 'connection.changed', state: 'disconnected' })
      s.listeners.clear()
    }
    projects.clear()
    create('/demo', mode)
  }
  reset()
  function normalize(path: string) {
    const parts: string[] = []
    for (const item of (path.startsWith('/') ? path : `/demo/${path}`).split(
      '/',
    )) {
      if (item === '..') parts.pop()
      else if (item && item !== '.') parts.push(item)
    }
    return `/${parts.join('/')}`
  }
  function find(path: string) {
    const key = normalize(path)
    return need(
      [...projects.values()]
        .filter((s) => s.root === key || key.startsWith(`${s.root}/`))
        .sort((a, b) => b.root.length - a.root.length)[0],
    )
  }
  const launcher: ProjectLauncher = {
    initializeProject: async (path) => {
      const key = normalize(path)
      return info(projects.get(key) ?? create(key, 'empty'))
    },
    discoverProject: async (path) => info(find(path)),
    openProject: async (path) => attach(find(path)),
  }
  // Controls stay with the fixture owner. Screens receive ProjectLauncher only.
  function control(path = '/demo') {
    const s = find(path)
    return {
      delayEvents() {
        s.pending ??= []
      },
      flushEvents() {
        const pending = s.pending ?? []
        s.pending = null
        if (s.connection === 'connected')
          for (const event of pending) s.publish(event)
      },
      rejectNext(code: ApiErrorCode = 'BLOCKED') {
        s.reject = code
      },
      setConnection(state: ConnectionState) {
        if (state !== 'connected') s.pending = null
        s.connection = state
        s.publish({ type: 'connection.changed', state })
      },
      respond(text: string, done = true, sessionId?: string) {
        respond(s, text, done, sessionId)
      },
      appendLog(id: string, text: string) {
        s.append(id, text)
      },
      startStep(stepId: StepInstanceId) {
        const state = need(s.current)
        if (
          state.execution.status !== 'running' ||
          state.steps[stepId]?.status !== 'pending'
        )
          fail('CONFLICT', 'Step is not pending in an active execution')
        const run = begin(s, state, stepId, 'running')
        refresh(s)
        return run.id
      },
      finishRun(id: string, status: 'completed' | 'failed' = 'completed') {
        const run = need(s.runs.find((r) => r.id === id))
        if (run.status !== 'running') fail('CONFLICT', 'Run is not active')
        setRun(s, run, status)
        if (status === 'completed')
          need(need(s.current).steps[run.stepId]).status = 'waiting'
        refresh(s)
      },
      problem(p: ProblemDetails) {
        s.issues = s.issues.filter((x) => x.id !== p.id)
        s.issues.push(structuredClone(p))
        s.emit({ type: 'problems.updated', problem: p, counts: s.counts })
      },
      holdBudget() {
        const state = need(s.current),
          run = need(s.runs.find((r) => r.executionId === state.execution.id))
        const id = s.id('budget-ticket'),
          executionId = state.execution.id
        s.tickets.push({
          id,
          executionId,
          flow: state.execution.flow,
          title: 'Execution budget reached',
          action: 'increase_budget',
          context: {
            stepRunId: run.id,
            workId: run.workId,
            revision: run.revision,
          },
          requester: { type: 'step', stepId: run.stepId },
          recipient: { type: 'user' },
          description: 'Increase the execution budget',
          blocking: true,
          needsUserReply: true,
          status: 'open',
          createdAt: now,
          updatedAt: now,
          evidence: [],
          openQuestions: [],
          queuedAt: null,
          discussionTurns: 0,
          repairRounds: 0,
          escalation: null,
        })
        s.budgets.set(executionId, {
          owner: 'execution',
          executionId,
          revision: s.id('budget'),
          held: true,
          ticketId: id,
          limit: { amount: 0.01, currency: 'USD' },
          spent: 0.018,
          incomplete: false,
        })
        s.change('usage', 'tickets')
      },
    }
  }
  return { ...launcher, reset, control }
}
