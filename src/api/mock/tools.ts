import type { ProblemApi } from '../problems'
import type { ToolApi, WorkspaceApi } from '../tools'
import { refresh, setRun, startCall } from './execution'
import { now } from './fixtures/uart'
import { fail, need, page, type State, same } from './state'

export function tools(s: State): ToolApi {
  const get = (id: string) => need(s.calls.find((c) => c.id === id))
  const run = (id: string) =>
    need(
      s.runs.find(
        (r) =>
          r.id ===
          need(s.tasks.find((t) => t.id === get(id).taskInvocationId))
            .stepRunId,
      ),
    )
  return {
    check: async () => {
      if (!s.selected) fail('BLOCKED', 'Select a flow')
      return s.fixture.resolved.stages.flatMap((stage) =>
        stage.steps.flatMap((step) =>
          step.tasks.flatMap((t) =>
            t.type === 'tool'
              ? [{ tool: t.tool, stepIds: [step.id], status: 'ready' as const }]
              : [],
          ),
        ),
      )
    },
    listCalls: async () => s.activeTools,
    listHistory: async (p) =>
      page(
        s.calls.filter((c) => c.endedAt),
        p,
      ),
    getCall: async (id) => get(id),
    readLog: async (id, r = { tail: 200 }) => {
      const lines = need(s.logs.get(id))
      const cursor = (n: number) => `${id}:${n}`
      const pos = (v: string) => {
        const n = Number(v.split(':')[1])
        if (
          !Number.isInteger(n) ||
          n < 0 ||
          n > lines.length ||
          cursor(n) !== v
        )
          fail('VALIDATION_ERROR', 'Invalid log position')
        return n
      }
      const end = r.before !== undefined ? pos(r.before) : lines.length
      const start =
        r.after !== undefined
          ? pos(r.after)
          : Math.max(0, end - Math.min(r.tail ?? 200, 200))
      const next = Math.min(end, start + 200)
      return {
        text: lines
          .slice(start, next)
          .map((line) => `${line}\n`)
          .join(''),
        previous: start ? cursor(start) : null,
        next: cursor(next),
      }
    },
    interrupt: async (id) => {
      const call = get(id)
      if (call.endedAt) return call
      if (!call.actions.includes('interrupt')) fail('BLOCKED', 'Not running')
      const target = run(id)
      setRun(s, target, 'waiting')
      Object.assign(call, {
        status: 'interrupted',
        endedAt: now,
        actions: ['retry'],
      })
      need(s.tasks.find((t) => t.id === call.taskInvocationId)).status =
        'interrupted'
      refresh(s)
      return call
    },
    retry: async (id) => {
      const call = get(id),
        current = need(s.current).execution
      if (
        !call.actions.includes('retry') ||
        call.executionId !== current.id ||
        !['running', 'waiting', 'blocked'].includes(current.status)
      )
        fail('BLOCKED', 'Retry unavailable')
      call.actions = []
      const target = run(id)
      const next = startCall(s, target, id)
      setRun(s, target, 'running')
      refresh(s)
      return next
    },
  }
}
export function workspace(s: State): WorkspaceApi {
  function find(source: string, revision: string) {
    return (
      s.issues.find(
        (p) =>
          p.target.kind === 'source' &&
          p.target.source === source &&
          p.target.revision === revision,
      ) ?? fail('CONFLICT', 'Source changed')
    )
  }
  function updateSource(id: string, reason: string) {
    if (id === 'formal-source' && s.current?.steps['dv.formal'])
      s.current.steps['dv.formal'].reason = reason
    s.change('tools', 'workflow', 'execution')
  }
  return {
    trustExternalSource: async (a, b) => {
      const problem = find(a, b)
      s.clear(problem.id)
      updateSource(problem.id, 'Waiting for verification inputs')
    },
    denyExternalSource: async (a, b) => {
      const problem = find(a, b)
      problem.message = 'Source denied'
      problem.actions = ['trust']
      s.emit({ type: 'problems.updated', problem, counts: s.counts })
      updateSource(problem.id, problem.message)
    },
  }
}
export function problems(s: State): ProblemApi {
  return {
    get: async (id) => need(s.issues.find((p) => p.id === id)),
    list: async (f = {}) =>
      page(
        s.issues.filter(
          (p) =>
            (!f.flow || (p.scope.flow && same(f.flow, p.scope.flow))) &&
            (!f.executionId || p.scope.executionId === f.executionId) &&
            (!f.severity || p.severity === f.severity),
        ),
        f,
      ),
  }
}
