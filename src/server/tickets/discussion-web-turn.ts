import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DetailRef } from '../../api/common'
import type { Message, TicketContext } from '../../api/tickets'
import { validateTicketCheckout } from '../artifacts/manual'
import type { ticketStepDispatch } from '../assistant/model'
import { admittedStep } from '../engine/selective-plan'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import {
  type DiscussionWebCheckpoint,
  type DiscussionWebPhase,
  repairQuestion,
  type Thread,
} from '../persistence/ticket-store'
import { capturedStepWebAccess, sameFlow } from '../runtime/models/step-session'
import {
  runStepWebEffect,
  type StepWebTransportDependencies,
} from '../runtime/models/step-web-effects'
import { worktreeIsCurrent } from '../workspace/worktrees'
import { type DiscussionClaim, discussionWeb } from './discussion-web'
import {
  checkLimits,
  validateContext,
  validateDiscussionRoute,
} from './questions'

export class DiscussionInterrupted extends Error {}

const maxWebRequests = 32

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function assignment(
  state: ProjectState,
  thread: Thread,
  phase: DiscussionWebPhase,
  source: TicketContext,
) {
  const { ticket } = thread
  const head = thread.discussion?.[0]
  const actor = head?.actor
  const message = thread.messages.find(({ id }) => id === head?.messageId)
  const record = state.executions.latest()
  if (
    head?.status !== 'running' ||
    head.answerId !== undefined ||
    actor?.type !== 'step' ||
    message?.ticketId !== ticket.id ||
    record?.state.execution.id !== ticket.executionId ||
    !sameFlow(record.flow.key, ticket.flow) ||
    !sameFlow(record.state.execution.flow, ticket.flow) ||
    !['running', 'waiting', 'blocked'].includes(
      record.state.execution.status,
    ) ||
    !admittedStep(record, actor.stepId) ||
    !record.state.steps[actor.stepId] ||
    record.state.steps[actor.stepId]?.status === 'skipped' ||
    ticket.status === 'done' ||
    ticket.status === 'resolved' ||
    ticket.action ||
    ticket.escalation
  )
    throw new DiscussionInterrupted()

  const limits = structuredClone(thread)
  checkLimits(state, limits, ticket.context)
  if (limits.ticket.escalation) throw new DiscussionInterrupted()

  const report = ticket.evidence[0]?.kind === 'step_ticket'
  const parent =
    report &&
    ticket.recipient.type === 'step' &&
    ticket.recipient.stepId === actor.stepId
  const issue = parent ? repairQuestion(thread) : undefined
  const question = thread.questions.find(({ id }) => id === message.questionId)
  const context = head.context ?? message.context ?? ticket.context
  const routed =
    (question?.status === 'open' &&
      question.messageId === message.id &&
      isDeepStrictEqual(question.recipient, actor) &&
      isDeepStrictEqual(question.context, context)) ||
    message.mentions.some(
      (mention) =>
        isDeepStrictEqual(mention.participant, actor) &&
        mention.workId === context.workId,
    )
  if (
    phase !==
      (parent ? (head.inspection ? 'resumed-parent' : 'parent') : 'reply') ||
    !routed ||
    (parent &&
      (issue?.status !== 'open' ||
        issue.messageId !== message.id ||
        !isDeepStrictEqual(issue.recipient, actor) ||
        ticket.status !== 'in-progress')) ||
    (report &&
      (!record.ticketPasses?.some(
        (pass) =>
          pass.id === ticket.id &&
          pass.stepId === actor.stepId &&
          pass.workId === source.workId,
      ) ||
        ticket.recipient.type !== 'step' ||
        !admittedStep(record, ticket.recipient.stepId))) ||
    !isDeepStrictEqual(
      source,
      issue && (phase === 'resumed-parent' || issue !== thread.questions[0])
        ? issue.context
        : context,
    ) ||
    capturedStepWebAccess(state, record, actor.stepId) !== 'allowed'
  )
    throw new DiscussionInterrupted()

  function validateResult(context: TicketContext, evidence: DetailRef[]) {
    const result = evidence.find(
      (ref) => ref.kind === 'result' && ref.id === context.stepRunId,
    )
    if (result) {
      const current = state.results.get(context.stepRunId)
      if (
        current.executionId !== ticket.executionId ||
        current.workId !== context.workId ||
        current.result.ref.revision !== result.revision
      )
        throw new DiscussionInterrupted()
    }
  }
  validateDiscussionRoute(state, ticket, head, message, context)
  validateResult(context, ticket.evidence)
  if (issue) {
    validateContext(state, ticket, source, issue.evidence, true)
    validateResult(source, issue.evidence)
  }
  const run = record.runs.find(({ id }) => id === source.stepRunId)
  if (
    !run ||
    run.executionId !== ticket.executionId ||
    run.workId !== source.workId
  )
    throw new DiscussionInterrupted()
  // The ticket may cite a result revision; Git must match the checkout revision.
  validateTicketCheckout(state.root, run.workId, run.worktree, run.revision)
  return {
    record,
    run,
    context,
    message,
    scope: digest([
      ticket.flow,
      ticket.id,
      ticket.status,
      ticket.requester,
      ticket.recipient,
      ticket.context,
      ticket.evidence,
      ticket.feedback,
      ticket.proposal,
      ticket.repairRounds,
      ticket.discussionTurns,
      thread.allowance,
      thread.guidanceId,
      message,
      issue,
      question,
      run.id,
      run.stepId,
      run.worktree,
      run.revision,
      record.state.steps[run.stepId]?.currentRunId,
      record.state.steps[actor.stepId]?.currentRunId,
    ]),
  }
}

type Rebuild = (
  current: Thread,
  record: ExecutionRecord,
  message: Message,
  context: TicketContext,
) => string
type Charge = Parameters<ReturnType<typeof ticketStepDispatch>>[0]

/** The only bridge from a ticket discussion proposal to a physical web effect. */
export function discussionWebTurn({
  state,
  thread,
  phase,
  source,
  basePrompt,
  rebuild,
  signal,
  transport,
  validatePrevious,
  claim,
}: {
  state: ProjectState
  thread: Thread
  phase: DiscussionWebPhase
  source: TicketContext
  basePrompt: string
  rebuild: Rebuild
  signal: AbortSignal
  transport: StepWebTransportDependencies | undefined
  validatePrevious?: (thread: Thread) => void
  claim?: DiscussionClaim
}) {
  if (
    typeof transport?.resolve !== 'function' ||
    typeof transport.send !== 'function'
  )
    return
  const { ticket } = thread
  const head = thread.discussion?.[0]
  const actor = head?.actor
  if (!head || actor?.type !== 'step' || head.answerId !== undefined) return

  const fresh = (current: Thread) => {
    signal.throwIfAborted()
    return assignment(state, current, phase, source)
  }
  let initial: ReturnType<typeof fresh>
  try {
    initial = fresh(thread)
  } catch {
    signal.throwIfAborted()
    if (head.web) throw new DiscussionInterrupted()
    // A fresh ineligible turn still has its original non-web route.
    return
  }
  const journal = discussionWeb(
    state,
    {
      ticketId: ticket.id,
      executionId: ticket.executionId,
      phase,
      source,
      head,
      assignmentScope: initial.scope,
      basePrompt,
    },
    (latest, expected) => {
      const current = fresh(latest)
      if (
        phase === 'resumed-parent' &&
        latest.discussion?.[0]?.web?.phase === 'parent'
      ) {
        if (!validatePrevious) throw new DiscussionInterrupted()
        validatePrevious(latest)
      }
      return (
        current.scope === initial.scope &&
        rebuild(latest, current.record, current.message, current.context) ===
          expected
      )
    },
    claim,
  )
  const invocationId = `discussion:web-${digest([
    ticket.id,
    head.messageId,
    actor.stepId,
    ticket.discussionTurns,
    thread.guidanceId,
  ])}` as const
  function verifyCheckout() {
    signal.throwIfAborted()
    return worktreeIsCurrent(state.root, initial.run)
  }

  return {
    verifyCheckout,
    validate(current: Thread, expected: DiscussionWebCheckpoint) {
      journal.validate(current, expected)
    },
    async run(
      dispatch: ReturnType<typeof ticketStepDispatch>,
      charge: Omit<Charge, 'taskInvocationId'>,
      model: unknown,
      interrupted: boolean,
    ) {
      if (!(await verifyCheckout())) throw new DiscussionInterrupted()
      const previous = head.web
      let saved = previous?.phase === phase ? previous : journal.begin(previous)
      for (;;) {
        signal.throwIfAborted()
        const next = journal.read(saved)
        switch (next.status) {
          case 'blocked':
            throw new DiscussionInterrupted()
          case 'terminal':
            if (!(await verifyCheckout())) throw new DiscussionInterrupted()
            saved = journal.advance(saved)
            interrupted = false
            break
          case 'unstarted': {
            const expected = saved
            const { binding, nativeWeb } = next.proposal
            const { callId: _, ...operation } = nativeWeb
            let rejected = false
            await runStepWebEffect(state, binding, operation, {
              resolve: transport.resolve,
              send: transport.send,
              signal,
              authorize(current) {
                if (rejected) return false
                try {
                  if (journal.authorizeEffect(expected, current)) return true
                } catch {
                  // Do not accept even terminal feedback after a revocation.
                }
                rejected = true
                return false
              },
              async verifyCheckout() {
                if (!(await verifyCheckout())) rejected = true
                return !rejected
              },
            })
            signal.throwIfAborted()
            if (rejected || !(await verifyCheckout()))
              throw new DiscussionInterrupted()
            saved = journal.advance(saved)
            interrupted = false
            break
          }
          case 'model': {
            const requests = new Set(
              state.usage
                .executionCalls(ticket.executionId)
                .filter(
                  (call) =>
                    call.owner === 'step' &&
                    call.taskInvocationId === invocationId,
                )
                .map(({ requestId }) => requestId),
            )
            if (
              (interrupted && requests.has(next.requestId)) ||
              (requests.size >= maxWebRequests && !requests.has(next.requestId))
            )
              throw new DiscussionInterrupted()
            if (!(await verifyCheckout())) throw new DiscussionInterrupted()
            const expected = saved
            const authorize = (prompt: string) => {
              const current = journal.read(expected)
              return (
                current.status === 'model' &&
                current.requestId === next.requestId &&
                current.prompt === prompt
              )
            }
            const reply = await dispatch(
              { ...charge, taskInvocationId: invocationId },
              model,
              next.prompt,
              signal,
              next.requestId,
              { authorize },
            ).catch((error) => {
              if (!authorize(next.prompt)) throw new DiscussionInterrupted()
              throw error
            })
            if (!(await verifyCheckout())) throw new DiscussionInterrupted()
            if (reply.kind === 'proposal') {
              saved = journal.save(
                expected,
                next.requestId,
                next.prompt,
                reply.nativeWeb,
              )
              break
            }
            return {
              text: reply.text,
              saved,
              validate(latest: Thread) {
                try {
                  if (journal.validate(latest, expected) === next.prompt) return
                } catch {
                  // Publication has no lawful fallback to the old reply.
                }
                throw new DiscussionInterrupted()
              },
            }
          }
        }
      }
    },
  }
}
