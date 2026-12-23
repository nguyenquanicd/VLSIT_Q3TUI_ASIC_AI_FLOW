import { createHash } from 'node:crypto'
import { ApiError } from '../../../api/error'
import type { StepRun } from '../../../api/execution'
import type { ResolvedInvocation, ResolvedStep } from '../../../api/workflow'
import type { TaskResult } from '../../../sdk'
import { allowLoop } from '../../engine/loop-limit'
import type { Dispatch } from '../../engine/scheduler'
import type {
  ExecutionRecord,
  ExtensionOperation,
} from '../../persistence/execution-store'
import type { ProjectState } from '../../persistence/project-state'
import type { Binding } from '../tools/environment'
import { artifactOperation } from './artifacts'
import { invokeAddon } from './host'
import { type AddonSource, needsAddon, trustedAddon } from './source'
import { ticketOperation } from './tickets'

type Outcome = Awaited<ReturnType<Dispatch>>
interface Context {
  state: ProjectState
  record: ExecutionRecord
  run: StepRun
  step: ResolvedStep
  signal: AbortSignal
  addon: AddonSource
  supplied: string[]
  execute: (
    entry: ResolvedInvocation,
    id: string,
    signal: AbortSignal,
  ) => Promise<Outcome | undefined>
  notify: (questionPosted?: boolean) => void
}

function blocked(reason: string): never {
  throw new ApiError('BLOCKED', reason)
}

function checkTaskWrite(
  step: ResolvedStep,
  supplied: string[],
  taskId: string | undefined,
  saved = false,
) {
  if (!supplied.length) return
  const task = step.tasks.find(({ id }) => id === taskId)
  if (!task) blocked('The saved runner task has no declared scope.')
  const replaced = task.write.find(({ artifactId }) =>
    supplied.includes(artifactId),
  )
  if (replaced)
    blocked(
      `${step.id} ${saved ? 'saved task' : 'task'} ${task.id}: Cannot write supplied artifact ${replaced.artifactId}.`,
    )
}

export function checkSuppliedCheckpoint(
  record: ExecutionRecord,
  run: StepRun,
  step: ResolvedStep,
  supplied: string[],
) {
  // A cursor can bypass replay of completed operations, but not authorization.
  if (!supplied.length) return
  for (const operation of record.extensions?.[run.id]?.operations ?? [])
    if (operation.method === 'task')
      checkTaskWrite(step, supplied, operation.taskId, true)
}

export async function prepareAddon(
  state: ProjectState,
  record: ExecutionRecord,
  run: StepRun,
  step: ResolvedStep,
  configs: Record<string, Binding>,
  signal: AbortSignal,
) {
  if (!needsAddon(step, configs)) return
  const previous = record.extensions?.[run.id]
  const addon = await trustedAddon(state.tools, step, previous?.revision)
  const registered = (await invokeAddon(
    addon,
    { kind: 'inspect' },
    signal,
  )) as { runner: boolean; parsers: string[]; checks: string[] }
  if (step.taskFlow.runner === 'extension' && !registered.runner)
    blocked('The step addon has no runner.')
  for (const task of step.tasks) {
    if (task.type !== 'tool') continue
    const parser = configs[task.tool]?.parser
    if (parser && !registered.parsers.includes(parser))
      blocked(`Missing parser ${parser} for ${step.id}.`)
  }
  for (const check of step.checks)
    if (check.kind === 'extension' && !registered.checks.includes(check.check))
      blocked(`Missing check ${check.check} for ${step.id}.`)
  signal.throwIfAborted()
  if (!previous) {
    const current = state.executions.get(run.executionId)
    current.extensions ??= {}
    current.extensions[run.id] = { revision: addon.revision, operations: [] }
    state.executions.save(current)
  }
  return addon
}

function taskRequest(step: ResolvedStep, args: unknown[]): ResolvedInvocation {
  const [id, options] = args
  if (
    typeof id !== 'string' ||
    !step.tasks.some((t) => t.id === id) ||
    args.length > 2
  )
    blocked('The runner must select a declared task.')
  if (
    options !== undefined &&
    (!options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      Object.keys(options).some((k) => k !== 'as' && k !== 'with'))
  )
    blocked('Invalid task options.')
  const opts = options as
    | { as?: string; with?: ResolvedInvocation['arguments'] }
    | undefined
  const name = opts?.as ?? id
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.trim() !== name ||
    name === 'finish' ||
    (opts?.with !== undefined &&
      (!opts.with || typeof opts.with !== 'object' || Array.isArray(opts.with)))
  )
    blocked('Invalid task invocation.')
  return { id: name, taskId: id, arguments: opts?.with ?? {}, next: null }
}

function taskResult(
  state: ProjectState,
  step: ResolvedStep,
  id: string,
): TaskResult {
  const task = state.tools.invocation(id)
  if (task.status !== 'completed')
    blocked('The invocation has no completed result.')
  if (task.type === 'llm') {
    const text = state.models.get(id)?.text
    if (text === undefined) blocked('Missing model response.')
    const declaration = step.tasks.find((t) => t.id === task.taskId)
    return {
      type: 'llm',
      invocationId: id,
      response:
        declaration?.type === 'llm' && declaration.outputFormat === 'json'
          ? JSON.parse(text)
          : text,
    }
  }
  const callId = task.toolCallIds.at(-1)
  if (!callId) blocked('Missing tool call.')
  const call = state.tools.call(callId)
  if (call.status !== 'completed' || call.exitCode === null)
    blocked('Tool did not complete.')
  return {
    type: 'tool',
    invocationId: id,
    callId,
    exitCode: call.exitCode,
    errors: call.errors,
    warnings: call.warnings,
    diagnostics: call.diagnostics ?? null,
  }
}

export async function runExtension(ctx: Context): Promise<Outcome | undefined> {
  const { state, run, record, step, signal, addon } = ctx
  const repair = record.repairs?.[run.id]
  const assignment = repair
    ? {
        kind: 'ticket',
        ticketId: repair.ticketId,
        request:
          repair.proposal?.change ??
          state.tickets.get(repair.ticketId).ticket.description,
      }
    : { kind: 'invocation' }
  const settings = Object.fromEntries(
    (record.settings ?? []).flatMap(([, field]) =>
      ['execution', 'tickets'].includes(field.path[0])
        ? [[field.path.join('.'), field.value]]
        : [],
    ),
  )
  const stop = new AbortController()
  const active = AbortSignal.any([signal, stop.signal])
  let runningTask: Promise<Outcome | undefined> | undefined
  let outcome: Outcome | undefined
  let failure: unknown
  let position = 0
  let first = true
  function pause(result: Outcome): never {
    outcome = result
    stop.abort()
    throw new Error('Runner suspended.')
  }
  function current() {
    active.throwIfAborted()
    const execution = state.executions.get(run.executionId)
    const checkpoint = execution.extensions?.[run.id]
    const owner = execution.state.steps[step.id]
    if (
      !checkpoint ||
      checkpoint.revision !== addon.revision ||
      owner?.currentRunId !== run.id ||
      owner.status !== 'running'
    )
      blocked('The active runner checkpoint changed.')
    return { execution, checkpoint }
  }
  async function dispatch(method: string, args: unknown[]) {
    const { execution, checkpoint } = current()
    const initial = first
    first = false
    if (method === 'checkpoint.load') {
      // Loading at entry opts into the saved cursor. Otherwise replay from the start.
      if (initial) position = checkpoint.saved?.position ?? 0
      return checkpoint.operations
        .slice(0, position)
        .findLast((o) => o.method === 'checkpoint.save')?.result
    }
    const entry = method === 'task' ? taskRequest(step, args) : undefined
    if (entry) checkTaskWrite(step, ctx.supplied, entry.taskId)
    const serialized = JSON.stringify([method, args], (_, value) => {
      if (
        value === undefined ||
        typeof value === 'bigint' ||
        (typeof value === 'number' && !Number.isFinite(value)) ||
        (value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.getPrototypeOf(value) !== Object.prototype)
      )
        blocked('Runner operations require JSON data.')
      return value
    })
    const key = createHash('sha256').update(serialized).digest('hex')
    const index = position++
    const previous = checkpoint.operations[index]
    if (previous && previous.key !== key)
      blocked('Runner operation differs from the saved checkpoint.')
    if (previous?.done)
      return method === 'checkpoint.save' ? undefined : previous.result
    const operation: ExtensionOperation = previous ?? { method, key }
    const save = (value: unknown) => {
      const latest = current()
      const pending = latest.checkpoint.operations[index]
      if (
        (pending && pending.key !== key) ||
        latest.checkpoint.operations.length < index
      )
        blocked('Runner position changed.')
      latest.checkpoint.operations[index] = {
        ...operation,
        done: true,
        result: value,
        pending: undefined,
      }
      if (method === 'checkpoint.save') latest.checkpoint.saved = { position }
      state.executions.save(latest.execution)
      return method === 'checkpoint.save' ? undefined : value
    }
    if (entry) {
      if (!previous) {
        const tasks = checkpoint.operations
          .filter((o) => o.taskId)
          .map((o) => o.taskId)
        const loops = tasks.length + 1 - new Set([...tasks, entry.taskId]).size
        if (
          !allowLoop(
            state,
            run,
            loops,
            Number(settings['execution.max_step_loops'] ?? 5),
          )
        )
          pause({
            status: 'waiting',
            reason: 'Step loop limit reached. Awaiting authorization.',
          })
        operation.invocationId = crypto.randomUUID()
        operation.taskId = entry.taskId
        checkpoint.operations.push(operation)
        state.executions.save(execution)
      }
      if (!operation.invocationId) blocked('Missing invocation checkpoint.')
      runningTask = ctx.execute(entry, operation.invocationId, active)
      const result = await runningTask
      runningTask = undefined
      if (result) pause(result)
      return save(taskResult(state, step, operation.invocationId))
    }
    if (method === 'checkpoint.save') {
      if (args.length !== 1 || args[0] === undefined)
        blocked('Expected JSON checkpoint data.')
      return save(args[0])
    }
    if (method === 'log') {
      const [message, level = 'info'] = args
      if (
        typeof message !== 'string' ||
        !message.trim() ||
        (level !== 'info' && level !== 'warning' && level !== 'error')
      )
        blocked('Invalid runner log.')
      execution.activities.unshift({
        id: crypto.randomUUID(),
        executionId: run.executionId,
        stepId: run.stepId,
        stepRunId: run.id,
        timestamp: new Date().toISOString(),
        level,
        message,
      })
      checkpoint.operations.push({ ...operation, done: true })
      state.executions.save(execution)
      ctx.notify()
      return
    }
    if (method.startsWith('ticket.')) {
      const waiting = state.tickets.atomic(() => {
        const reply = ticketOperation(
          state,
          execution,
          run,
          step,
          method,
          args,
          operation.pending,
        )
        if (reply) {
          const q = state.tickets
            .get(reply.ticketId)
            .questions.find((item) => item.id === reply.questionId)
          if (q?.blocking && q.status === 'open') {
            const latest = current()
            latest.checkpoint.operations[index] = {
              ...operation,
              pending: {
                ticketId: reply.ticketId,
                questionId: reply.questionId,
              },
            }
            state.executions.save(latest.execution)
            return true
          }
        }
        save(reply)
        return false
      })
      ctx.notify(true)
      if (waiting) pause({ status: 'waiting', reason: 'Waiting for answer.' })
      return current().checkpoint.operations[index]?.result
    }
    if (method.startsWith('artifacts.')) {
      const changes =
        method === 'artifacts.write' || method === 'artifacts.remove'
      if (changes) {
        if (previous)
          blocked('An interrupted artifact edit requires reconciliation.')
        checkpoint.operations.push(operation)
        state.executions.save(execution)
      }
      return save(
        await artifactOperation(step, record.flow, run, method, args, changes),
      )
    }
    blocked('Unknown runner operation.')
  }
  try {
    await invokeAddon(
      addon,
      {
        kind: 'runner',
        context: {
          executionId: run.executionId,
          stepId: step.id,
          stepRunId: run.id,
          workId: run.workId,
          revision: run.revision,
          assignment,
          inputs: step.parameters,
          settings,
        },
      },
      active,
      async (method, args) => {
        try {
          return await dispatch(method, args)
        } catch (error) {
          if (!outcome) {
            failure = error
            stop.abort()
          }
          throw error
        }
      },
    )
    if (position !== current().checkpoint.operations.length)
      blocked('Runner exited before its saved checkpoint.')
  } catch (error) {
    stop.abort()
    await runningTask?.catch(() => undefined)
    signal.throwIfAborted()
    if (outcome) return outcome
    throw failure ?? error
  }
}
