import { dirname, join } from 'node:path'
import { ApiError } from '../../../api/error'
import type { StepRun, TaskInvocation } from '../../../api/execution'
import type { ToolCallDetails } from '../../../api/tools'
import type { ResolvedInvocation, ResolvedStep } from '../../../api/workflow'
import { capture } from '../../artifacts/evidence'
import {
  captureToolInputs,
  finishResult,
  protectedSuppliedOutputs,
  recordInputs,
} from '../../artifacts/results'
import { projectSelectiveInputs } from '../../artifacts/selective-inputs'
import { allowLoop } from '../../engine/loop-limit'
import type { Dispatch, scheduler } from '../../engine/scheduler'
import { recordTools } from '../../engine/tool-resources'
import type { ProjectState } from '../../persistence/project-state'
import type { ToolEvidence } from '../../persistence/tool-store'
import { createStepTicket, type StepReport } from '../../tickets/service'
import { newFiles, untracked } from '../../workspace/generated'
import { finishExtensionResult } from '../extensions/checks'
import { parseToolLog } from '../extensions/parser'
import {
  checkSuppliedCheckpoint,
  prepareAddon,
  runExtension,
} from '../extensions/runner'
import { repairCoordinator } from '../models/context'
import { dispatchModel } from '../models/dispatch'
import type { ModelSend } from '../models/types'
import { toolArgv, workingDirectory } from './command'
import { bindings, environments } from './environment'
import { callDirectory, checkedLog, openLog } from './log'
import { runProcess, UnresolvedTermination } from './process'
import { ensureStopped } from './recovery'
import { inspectScripts } from './source'

const now = () => new Date().toISOString()
type Engine = ReturnType<typeof scheduler>
const interruptedParser = 'Parsing interrupted.'

function blocked(reason: string) {
  return { status: 'blocked' as const, reason }
}

// Trusted runner/SDK entry point. Process output remains log data.
export function reportToolTicket(
  state: ProjectState,
  run: StepRun,
  invocationId: string,
  report: StepReport,
) {
  const current = state.executions.run(run.id)
  const invocation = state.tools.invocation(invocationId)
  const callId = invocation.toolCallIds.at(-1)
  const call = callId && state.tools.call(callId)
  if (
    invocation.type !== 'tool' ||
    invocation.status !== 'running' ||
    invocation.stepRunId !== current.id ||
    !call ||
    call.taskInvocationId !== invocationId ||
    call.status !== 'running' ||
    call.endedAt !== null ||
    call.executionId !== current.executionId ||
    call.stepId !== current.stepId ||
    call.worktree !== current.worktree ||
    current.workId !== run.workId ||
    current.revision !== run.revision ||
    state.executions.get(current.executionId).repairs?.[current.id]?.proposal
  )
    throw new ApiError(
      'CONFLICT',
      'Tool report is not from an active invocation.',
    )
  return createStepTicket(state, current, invocationId, report)
}

function repairPlan(
  step: ResolvedStep,
  invocations: ResolvedInvocation[],
  artifactId: string,
  read: string[],
) {
  const allowed = invocations.filter((entry) => {
    const task = step.tasks.find((t) => t.id === entry.taskId)
    return (
      entry.id !== 'finish' &&
      entry.id !== repairCoordinator &&
      task?.read.every((id) => read.includes(id)) &&
      task.write.every((w) => w.artifactId === artifactId)
    )
  })
  const coordinator: ResolvedInvocation = {
    id: repairCoordinator,
    taskId: repairCoordinator,
    arguments: {},
    next: ['finish', ...allowed.map((entry) => entry.id)],
  }
  const taskIds = new Set(allowed.map((entry) => entry.taskId))
  const scoped: ResolvedStep = {
    ...step,
    outputs: step.outputs.filter((id) => id === artifactId),
    modifies: step.modifies.filter((id) => id === artifactId),
    tasks: [
      {
        id: repairCoordinator,
        type: 'llm',
        read,
        write: [{ artifactId, from: 'direct' }],
        arguments: {},
        outputFormat: 'text',
        assets: [],
        skills: [],
      },
      ...step.tasks.filter((task) => taskIds.has(task.id)),
    ],
  }
  return {
    step: scoped,
    declarations: [
      coordinator,
      ...allowed.map((entry) => ({ ...entry, next: repairCoordinator })),
    ],
  }
}

export function tools(
  root: string,
  home: string,
  state: ProjectState,
  notify: (callId?: string) => void,
  send: ModelSend,
  modelEvent: (questionPosted?: boolean) => void,
) {
  const store = state.tools
  const env = environments(store)
  const active = new Map<
    string,
    { controller: AbortController; finished: Promise<void> }
  >()
  const retries = new Map<string, (call: ToolCallDetails) => void>()
  function hold(call: ToolCallDetails) {
    const invocation = store.invocation(call.taskInvocationId)
    const message = `Cannot confirm termination of tool call ${call.id} in ${call.worktree}. Writes are blocked.`
    const direct =
      call.status === 'interrupting' || invocation.status === 'interrupted'
    if (call.status !== 'unresolved' || call.waitReason !== message) {
      store.putInvocation({
        ...invocation,
        status: direct ? 'interrupted' : 'blocked',
      })
      store.putCall({
        ...call,
        status: 'unresolved',
        statusAt: now(),
        waitReason: message,
        actions: [],
      })
    }
    const record = state.executions.get(call.executionId)
    const step = record.state.steps[call.stepId]
    const recorded = record.activities.some(
      (a) => a.toolCallId === call.id && a.message === message,
    )
    if (step?.currentRunId === invocation.stepRunId && step.reason !== message)
      step.reason = message
    else if (recorded) return blocked(message)
    if (!recorded) {
      record.activities.unshift({
        id: crypto.randomUUID(),
        timestamp: now(),
        executionId: call.executionId,
        stepId: call.stepId,
        stepRunId: invocation.stepRunId,
        toolCallId: call.id,
        level: 'warning',
        message,
      })
    }
    state.executions.save(record)
    notify()
    return blocked(message)
  }

  async function recoverCall(call: ToolCallDetails) {
    let stopped = false
    try {
      const directory = dirname(
        checkedLog(root, call.executionId, call.id).path,
      )
      stopped = await ensureStopped({
        directory,
        executionId: call.executionId,
        callId: call.id,
        worktree: call.worktree,
      })
    } catch {
      // Never recreate missing call evidence during recovery.
    }
    if (store.call(call.id).endedAt) return
    if (!stopped) return hold(call)
    const invocation = store.invocation(call.taskInvocationId)
    const direct =
      call.status === 'interrupting' || invocation.status === 'interrupted'
    call.status = 'interrupted'
    call.waitReason = null
    call.actions = direct ? ['retry'] : []
    call.statusAt = call.endedAt = now()
    store.finish(call, {
      ...invocation,
      status: direct ? 'interrupted' : 'paused',
    })
    notify()
  }

  async function recover(startup = false) {
    // A failed checkpoint can leave a running row with no live job. Recheck
    // it on explicit Resume just as on startup, before reserving any work.
    await Promise.all(
      store
        .live()
        .filter(
          (c) =>
            !active.has(c.id) &&
            (startup ||
              c.status === 'unresolved' ||
              state.executions.get(c.executionId).state.execution.status ===
                'paused'),
        )
        .map(recoverCall),
    )
  }
  const dispatch: Dispatch = async (run, storedRecord, signal) => {
    const record = projectSelectiveInputs(storedRecord, run.stepId)
    const original = record.flow.stages
      .flatMap((s) => s.steps)
      .find((s) => s.id === run.stepId)
    if (!original) return blocked('Step definition is unavailable.')
    const extension = original.taskFlow.runner === 'extension'
    const configs = bindings(record.toolFields ?? [], root, home)
    let step = original
    let planEntries =
      original.taskFlow.runner === 'builtin'
        ? original.taskFlow.invocations
        : []
    const repair = record.repairs?.[run.id]
    const proposal = repair?.proposal
    if (repair && proposal) {
      const { artifactId } = proposal
      const artifact = record.flow.artifacts.find(({ id }) => id === artifactId)
      const writable =
        artifact &&
        ((artifact.source.kind === 'output' &&
          artifact.source.stepId === step.id &&
          step.outputs.includes(artifactId)) ||
          (step.modifies.includes(artifactId) &&
            artifact.modifiers.includes(step.id) &&
            (artifact.source.kind === 'output' || artifact.source.writable)))
      const { ticket } = state.tickets.get(repair.ticketId)
      const reporter = record.runs.find(
        (r) => r.id === ticket.context.stepRunId,
      )
      if (
        proposal.recipient !== step.id ||
        (proposal.runId !== undefined && proposal.runId !== run.id) ||
        !reporter ||
        reporter.worktree !== run.worktree ||
        ticket.context.workId !== run.workId ||
        reporter.workId !== run.workId ||
        !writable ||
        step.tasks.some((task) => task.id === repairCoordinator)
      )
        return blocked('Invalid repair assignment.')
      const inputs = step.inputs
        .filter((input) => record.flow.artifacts.some((a) => a.id === input.id))
        .map((input) => input.id)
      const read = [...new Set([...inputs, artifactId])]
      if (extension) {
        step = {
          ...step,
          outputs: step.outputs.filter((id) => id === artifactId),
          modifies: step.modifies.filter((id) => id === artifactId),
          tasks: step.tasks.filter(
            (t) =>
              t.read.every((id) => read.includes(id)) &&
              t.write.every((w) => w.artifactId === artifactId),
          ),
        }
      } else {
        const plan = repairPlan(step, planEntries, artifactId, read)
        step = plan.step
        planEntries = plan.declarations
      }
    }
    const supplied = protectedSuppliedOutputs(record, run.id, step)
    const writesSupplied = ({ artifactId }: { artifactId: string }) =>
      supplied.includes(artifactId)
    const protectedExtension = extension && supplied.length > 0
    if (protectedExtension)
      checkSuppliedCheckpoint(
        state.executions.get(run.executionId),
        run,
        step,
        supplied,
      )
    const suppliedInputs = protectedExtension
      ? recordInputs(root, state, run, record, step)
      : undefined
    // Unavailable parsers on skipped generators must not block real validation.
    const addon = await prepareAddon(
      state,
      record,
      run,
      supplied.length
        ? {
            ...step,
            tasks: step.tasks.filter(
              (task) => !task.write.some(writesSupplied),
            ),
          }
        : step,
      configs,
      signal,
    )
    const inputs =
      suppliedInputs ?? recordInputs(root, state, run, record, step)
    const execute = async (
      declarations: ResolvedInvocation[],
      invocationId?: string,
      taskSignal = signal,
    ): Promise<Awaited<ReturnType<Dispatch>> | undefined> => {
      const history = store
        .invocations(run.id)
        .filter((item) => !invocationId || item.id === invocationId)
      let position = 0
      let declaration = declarations[0]
      let loops = 0
      let lastIndex = -1
      const visited = new Set<string>()
      const limit = record.settings?.find(
        ([, v]) => v.path[0] === 'execution' && v.path[1] === 'max_step_loops',
      )?.[1].value
      const maxLoops = typeof limit === 'number' ? limit : 5
      while (declaration) {
        taskSignal.throwIfAborted()
        // Skip completed entries on replay. Yield only between invocations.
        if (
          !proposal &&
          !history[position] &&
          state.tickets
            .stepQueue(run.executionId)
            .some((q) => q.stepId === run.stepId || q.actor === run.stepId)
        )
          return { status: 'yielded' }
        const index = declarations.indexOf(declaration)
        if (
          index <= lastIndex &&
          visited.has(declaration.id) &&
          ++loops > maxLoops &&
          !allowLoop(state, run, loops, maxLoops)
        )
          return {
            status: 'waiting',
            reason: 'Step loop limit reached. Awaiting authorization.',
          }
        lastIndex = index
        visited.add(declaration.id)
        const coordinating = proposal && declaration.id === repairCoordinator
        // Rebuild the same choices from the replayed prefix on every resume.
        const current: ResolvedInvocation =
          coordinating && Array.isArray(declaration.next)
            ? {
                ...declaration,
                next: [
                  'finish',
                  ...declaration.next.slice(1).filter((id) => !visited.has(id)),
                ],
              }
            : declaration
        const task = step.tasks.find((t) => t.id === current.taskId)
        if (!task) return blocked('Task definition is unavailable.')
        const replaced = task.write.find(writesSupplied)
        if (replaced) {
          if (
            task.write.some(
              ({ artifactId }) => !supplied.includes(artifactId),
            ) ||
            Array.isArray(current.next) ||
            history[position]?.declarationId === current.id
          )
            return blocked(
              `${step.id} run.${current.id}: Cannot safely skip a write to supplied artifact ${replaced.artifactId}.`,
            )
          declaration = current.next
            ? declarations.find((d) => d.id === current.next)
            : undefined
          continue
        }
        const previous = history[position++]
        if (
          previous &&
          (previous.declarationId !== current.id ||
            previous.taskId !== task.id ||
            previous.type !== task.type)
        )
          return blocked(
            'The invocation checkpoint no longer matches this task.',
          )
        const next = Array.isArray(current.next)
          ? previous && state.models.choice(previous.id)
          : current.next
        declaration = next ? declarations.find((d) => d.id === next) : undefined
        if (previous?.status === 'completed') {
          const last = previous.toolCallIds.at(-1)
          if (task.type === 'tool' && last) {
            const call = store.call(last)
            const parser = configs[task.tool]?.parser
            if (parser && call.parseError === interruptedParser) {
              await parseToolLog(
                root,
                state,
                step,
                call,
                parser,
                taskSignal,
                addon?.revision,
              )
              store.putCall(call)
              notify(last)
            }
          }
          if (
            Array.isArray(current.next) &&
            (!next ||
              !current.next.includes(next) ||
              (!declaration && !(coordinating && next === 'finish')))
          )
            return blocked('Missing recorded model choice.')
          continue
        }
        if (task.type === 'llm') {
          const invocation: TaskInvocation = previous ?? {
            id: invocationId ?? crypto.randomUUID(),
            stepRunId: run.id,
            toolCallIds: [],
            taskId: task.id,
            declarationId: current.id,
            type: 'llm',
            status: 'running',
            startedAt: now(),
            finishedAt: null,
          }
          const pending = invocation.waitingQuestion
          if (pending) {
            const q = state.tickets
              .get(pending.ticketId)
              .questions.find((q) => q.id === pending.questionId)
            if (!q || q.context.stepRunId !== run.id)
              return blocked('Question context changed.')
            if (q.status === 'open')
              return { status: 'waiting', reason: 'Waiting for answer.' }
            delete invocation.waitingQuestion
          }
          const outcome = await dispatchModel(
            {
              root,
              state,
              record,
              run,
              step,
              task,
              declaration: current,
              invocation,
              signal: taskSignal,
            },
            send,
            modelEvent,
          )
          if (outcome.status === 'failed')
            return finishResult(
              root,
              state,
              run,
              record,
              step,
              inputs,
              outcome.reason,
            )
          if (outcome.status === 'waiting')
            return invocation.heldRequest?.action === 'select_model'
              ? blocked(outcome.reason)
              : outcome
          if (Array.isArray(current.next)) {
            const choice = outcome.choice
            declaration = declarations.find((d) => d.id === choice)
            if (coordinating && choice === 'finish') break
            if (!choice || !current.next.includes(choice) || !declaration)
              return blocked('Invalid model choice.')
          }
          continue
        }
        if (Array.isArray(current.next))
          return blocked('Only model tasks can select a successor.')
        const lastCall = previous?.toolCallIds.at(-1)
        if (lastCall && store.call(lastCall).status === 'unresolved')
          return blocked('Previous tool termination is unconfirmed.')
        if (previous?.status === 'failed')
          return { status: 'failed', reason: 'Tool invocation failed.' }
        if (previous?.status === 'interrupted' && !retries.has(run.id))
          return {
            status: 'waiting',
            reason: 'Waiting for explicit tool retry.',
          }
        const binding = configs[task.tool]
        if (!binding) return blocked(`Missing tool binding: ${task.tool}`)
        const id = crypto.randomUUID()
        const directory = callDirectory(root, run.executionId, id)
        const cwd = await workingDirectory(
          run.worktree,
          binding.cwd,
          join(directory, 'work'),
        )
        const argv = await toolArgv(
          binding.cmd,
          task,
          current,
          record.flow,
          run.worktree,
        )
        const prepared = await env.prepare(
          record.flow,
          task.tool,
          binding,
          taskSignal,
          run.worktree,
        )
        if (!prepared) return blocked('Tool is not available in this worktree.')
        taskSignal.throwIfAborted()
        inspectScripts(argv, cwd, run.worktree, (item) => {
          if (!store.trusted(item.source, item.revision))
            throw new ApiError(
              'PERMISSION_DENIED',
              `Trust required for ${item.source}`,
              {
                target: {
                  kind: 'source',
                  id: item.source,
                  revision: item.revision,
                },
              },
            )
          prepared.resources.push(item)
        })
        argv[0] = prepared.executable
        const invocation: TaskInvocation = previous ?? {
          id: invocationId ?? crypto.randomUUID(),
          toolCallIds: [],
          stepRunId: run.id,
          taskId: task.id,
          declarationId: current.id,
          type: 'tool',
          status: 'running',
          startedAt: now(),
          finishedAt: null,
        }
        invocation.status = 'running'
        store.putInvocation(invocation)
        const retryOf = invocation.toolCallIds.at(-1) ?? null
        const call: ToolCallDetails = {
          id,
          retryOf,
          executionId: run.executionId,
          taskInvocationId: invocation.id,
          inputRevisions: captureToolInputs(record.flow, run, task),
          tool: task.tool,
          stepId: step.id,
          worktree: run.worktree,
          cpuCores: null,
          ramBytes: null,
          readBytesPerSecond: null,
          writeBytesPerSecond: null,
          status: 'running',
          statusAt: now(),
          lastLogAt: null,
          progress: null,
          waitReason: null,
          actions: ['interrupt'],
          startedAt: now(),
          endedAt: null,
          exitCode: null,
          errors: null,
          warnings: null,
        }
        const log = openLog(root, run.executionId, id)
        const control = new AbortController()
        const finished = Promise.withResolvers<void>()
        let failed = false
        let interrupted = false
        let closedLog: string | undefined
        try {
          if (prepared.resources.length) {
            const latest = state.executions.get(run.executionId)
            recordTools(latest, run.id, prepared.resources)
            state.executions.save(latest)
          }
          store.putCall(call)
          if (retryOf) store.putCall({ ...store.call(retryOf), actions: [] })
          active.set(id, { controller: control, finished: finished.promise })
          retries.get(run.id)?.(structuredClone(call))
          retries.delete(run.id)
          notify()
          let last = 0
          const before = untracked(run.worktree)
          const result = await runProcess({
            owner: {
              directory,
              executionId: call.executionId,
              callId: id,
              worktree: run.worktree,
            },
            argv,
            cwd,
            env: prepared.env,
            signal: AbortSignal.any([control.signal, taskSignal]),
            sample(metrics) {
              if (control.signal.aborted || taskSignal.aborted) return
              Object.assign(call, metrics)
              store.putCall(call)
              notify()
            },
            output(bytes) {
              log.write(bytes)
              call.lastLogAt = now()
              if (!control.signal.aborted && Date.now() - last >= 100) {
                last = Date.now()
                store.putCall(call)
                notify(id)
              }
            },
          })
          const additions = newFiles(run.worktree, before)
          if (additions && Object.keys(additions).length) {
            record.generated ??= {}
            record.generated[run.id] = {
              ...record.generated[run.id],
              ...additions,
            }
          }
          call.exitCode = result.exitCode
          interrupted = result.interrupted
          failed =
            result.exitCode === null || !binding.codes.includes(result.exitCode)
        } catch (error) {
          if (error instanceof UnresolvedTermination)
            return hold(store.call(id))
          failed = true
        } finally {
          finished.resolve()
          active.delete(id)
          closedLog = log.close()
        }
        let evidence: ToolEvidence | undefined
        if (
          !interrupted &&
          !failed &&
          (task.read.length || task.write.length)
        ) {
          const reports: ToolEvidence['reports'] = []
          for (const artifactId of new Set(
            task.write.map((w) => w.artifactId),
          )) {
            const artifact = record.flow.artifacts.find(
              (a) => a.id === artifactId,
            )
            if (!artifact) continue
            try {
              const snapshot = capture(root, run.worktree, artifact)
              if (snapshot.files.length)
                reports.push({
                  artifactId,
                  paths: artifact.paths,
                  excludes: artifact.excludes,
                  evidence: snapshot,
                })
            } catch (error) {
              // Missing or unsafe output is not model evidence. The step's own
              // output validation still decides whether the result can pass.
              if (!(error instanceof ApiError)) throw error
            }
          }
          evidence = {
            workId: run.workId,
            revision: run.revision,
            log: closedLog,
            reports,
          }
        }
        if (!interrupted && !failed && binding.parser) {
          try {
            await parseToolLog(
              root,
              state,
              step,
              call,
              binding.parser,
              taskSignal,
              addon?.revision,
            )
          } catch (error) {
            if (!taskSignal.aborted) throw error
            call.parseError = interruptedParser
          }
        }
        call.endedAt = call.statusAt = now()
        call.status = interrupted
          ? 'interrupted'
          : failed
            ? 'failed'
            : 'completed'
        call.actions = interrupted && control.signal.aborted ? ['retry'] : []
        invocation.status = interrupted
          ? control.signal.aborted
            ? 'interrupted'
            : 'paused'
          : failed
            ? 'failed'
            : 'completed'
        if (!interrupted) invocation.finishedAt = now()
        store.finish(call, invocation, evidence)
        taskSignal.throwIfAborted()
        const latest = state.executions.get(run.executionId)
        const generated = record.generated?.[run.id]
        if (generated) {
          latest.generated ??= {}
          latest.generated[run.id] = generated
        }
        latest.activities.unshift({
          id: crypto.randomUUID(),
          executionId: run.executionId,
          stepId: run.stepId,
          stepRunId: run.id,
          toolCallId: id,
          timestamp: now(),
          level: call.status === 'failed' ? 'error' : 'info',
          message: [task.tool, call.status, call.exitCode].join(' ').trim(),
        })
        state.executions.save(latest)
        notify(id)
        notify()
        if (interrupted)
          return { status: 'waiting', reason: 'Waiting for tool retry.' }
        if (failed)
          return finishResult(
            root,
            state,
            run,
            record,
            step,
            inputs,
            [
              task.tool,
              'failed. Exit:',
              call.exitCode ?? 'unavailable',
              'Log:',
              id,
            ].join(' '),
          )
      }
    }
    const outcome =
      extension && addon
        ? await runExtension({
            state,
            run,
            record,
            step,
            signal,
            addon,
            supplied,
            execute: (entry, id, active) => execute([entry], id, active),
            notify: modelEvent,
          })
        : await execute(planEntries)
    if (outcome) return outcome
    signal.throwIfAborted()
    return finishExtensionResult(
      root,
      state,
      run,
      record,
      step,
      inputs,
      signal,
      addon?.revision,
    )
  }
  return {
    dispatch,
    recover,
    check: env.check,
    async interrupt(id: string, engine: Engine) {
      const call = store.call(id)
      if (call.endedAt) return call
      const job = active.get(id)
      if (!job) throw new ApiError('BLOCKED', 'Tool process is not available.')
      store.putCall({
        ...call,
        status: 'interrupting',
        statusAt: now(),
        actions: [],
      })
      job.controller.abort()
      await job.finished
      const outcome = store.call(id)
      if (outcome.status === 'interrupted')
        await engine.settled(store.invocation(call.taskInvocationId).stepRunId)
      return outcome
    },
    async retry(id: string, engine: Engine) {
      const pending = store.call(id)
      if (pending.status === 'unresolved') await recoverCall(pending)
      const call = store.call(id)
      store.assertWritable(call.worktree)
      const task = store.invocation(call.taskInvocationId)
      if (
        !call.actions.includes('retry') ||
        task.toolCallIds.at(-1) !== id ||
        task.status !== 'interrupted'
      )
        throw new ApiError('BLOCKED', 'Retry unavailable.')
      const started = Promise.withResolvers<ToolCallDetails>()
      retries.set(task.stepRunId, started.resolve)
      try {
        engine.retry(task.stepRunId, true)
        return await Promise.race([
          started.promise,
          engine.settled(task.stepRunId).then(() => {
            throw new ApiError(
              'BLOCKED',
              'Retry could not start. Inspect the step.',
            )
          }),
        ])
      } finally {
        retries.delete(task.stepRunId)
      }
    },
  }
}
